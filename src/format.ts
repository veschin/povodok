/** Rendering the agent output: an output doc -> ready text, plus checking text for format violations. Pure module, no dependencies. */

export type OutKind = "brief" | "report" | "progress" | "refusal" | "answer";

export interface OutDoc {
  kind: OutKind;
  lead: string;
  facts?: string[];
  risks?: string[];
  assumptions?: string[];
  mvp?: string;
  check?: string;
  changed?: string[];
  confirmed?: string[];
  left?: string[];
  reason?: string;
  command?: string;
  question?: string;
  table?: { columns: string[]; rows: string[][] };
  checklist?: string[];
  tree?: string;
}

export interface OutOptions {
  maxLines?: number;
  wordsPerSentence?: number;
  charsPerLine?: number;
}

export interface OutResult {
  ok: boolean;
  text: string;
  violations: string[];
}

export const METATEXT: RegExp =
  /(я проверил|я запустил|я выполнил|я добавил|я установил|я изменил|проверил командой|jev_[a-z]+|result-[0-9a-z]+|инструмент|скилл|промпт)/i;

const DEFAULT_MAX_LINES = 15;
const DEFAULT_WORDS_PER_SENTENCE = 15;
const DEFAULT_CHARS_PER_LINE = 100;

/** Non-empty list items. */
function clean(items: string[] | undefined): string[] {
  if (!items) return [];
  return items.filter((s) => s.trim().length > 0);
}

/** A single non-empty scalar field, or undefined. */
function scalar(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
}

function tableLines(table: { columns: string[]; rows: string[][] }): string[] {
  const width = table.columns.length;
  const row = (cells: string[]): string =>
    "| " + cells.map((c) => c.trim()).join(" | ") + " |";
  const lines = [row(table.columns), row(new Array<string>(width).fill("---"))];
  for (const r of table.rows) {
    const cells: string[] = [];
    for (let i = 0; i < width; i++) cells.push(r[i] ?? "");
    lines.push(row(cells));
  }
  return lines;
}

/** Building the doc lines according to the ordering rules for each kind. */
function buildLines(doc: OutDoc): string[] {
  const lead = scalar(doc.lead);
  const facts = clean(doc.facts);
  const risks = clean(doc.risks);
  const assumptions = clean(doc.assumptions);
  const changed = clean(doc.changed);
  const confirmed = clean(doc.confirmed);
  const left = clean(doc.left);
  const checklist = clean(doc.checklist);
  const question = scalar(doc.question);
  const mvp = scalar(doc.mvp);
  const check = scalar(doc.check);
  const reason = scalar(doc.reason);
  const command = scalar(doc.command);

  const lines: string[] = [];

  switch (doc.kind) {
    case "brief": {
      if (lead !== undefined) lines.push(lead);
      for (const r of risks) lines.push("- Риск: " + r);
      for (const a of assumptions) lines.push("- Допущение: " + a);
      if (mvp !== undefined) lines.push("- MVP: " + mvp);
      if (check !== undefined) lines.push("- Проверка: " + check);
      if (question !== undefined) lines.push("- Вопрос: " + question);
      break;
    }
    case "report": {
      if (lead !== undefined) lines.push(lead);
      for (const c of changed) lines.push("- Изменено: " + c);
      for (const c of confirmed) lines.push("- Подтверждено: " + c);
      for (const l of left) lines.push("- Осталось: " + l);
      break;
    }
    case "progress": {
      if (lead !== undefined) lines.push(lead);
      for (const f of facts.slice(0, 4)) lines.push("- " + f);
      break;
    }
    case "refusal": {
      if (reason !== undefined) lines.push("- Причина: " + reason);
      for (const f of facts) lines.push("- Факт: " + f);
      if (command !== undefined) lines.push("- Допустимая команда: `" + command + "`");
      break;
    }
    case "answer": {
      if (lead !== undefined) lines.push(lead);
      for (const f of facts) lines.push("- " + f);
      for (const r of risks) lines.push("- Риск: " + r);
      if (doc.table && doc.table.columns.length > 0) {
        lines.push(...tableLines(doc.table));
      }
      for (const c of checklist) lines.push("☐ " + c);
      if (scalar(doc.tree) !== undefined) {
        lines.push("```text", doc.tree!.replace(/\s+$/, ""), "```");
      }
      if (question !== undefined) lines.push("- Вопрос: " + question);
      break;
    }
  }

  return lines;
}

/** URL scheme: a token starts with a scheme name followed by a colon and two slashes. */
function hasScheme(token: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(token);
}

function checkLines(lines: string[], options: OutOptions | undefined): string[] {
  const maxLines = options?.maxLines ?? DEFAULT_MAX_LINES;
  const wordsPerSentence = options?.wordsPerSentence ?? DEFAULT_WORDS_PER_SENTENCE;
  const charsPerLine = options?.charsPerLine ?? DEFAULT_CHARS_PER_LINE;

  const violations: string[] = [];

  let inFence = false;
  let counted = 0;
  let textLines: string[] = [];

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || line.startsWith("|")) continue;
    counted++;
    textLines.push(line);
  }

  for (const line of textLines) {
    if (line.length > charsPerLine) {
      violations.push(
        "Строка длиннее " + charsPerLine + " символов: сократите формулировку.",
      );
    }
    const sentences = line.split(/(?<=[.!?...])\s+/);
    for (const sentence of sentences) {
      const words = sentence.trim().split(/\s+/).filter((w) => w.length > 0);
      if (words.length > wordsPerSentence) {
        violations.push(
          "Предложение длиннее " +
            wordsPerSentence +
            " слов: разбейте его на несколько.",
        );
      }
    }
    for (const token of line.split(/\s+/)) {
      const t = token.replace(/^[("'`"]+/, "").replace(/[)"'`,.;:!?"]+$/, "");
      if (!t.includes("/")) continue;
      if (t.startsWith("/") || hasScheme(t)) continue;
      violations.push(
        "Путь " + t + " указан без префикса: начните его с / или укажите схему.",
      );
    }
  }

  if (METATEXT.test(textLines.join("\n"))) {
    violations.push("Обнаружен метатекст: описывайте результат, а не процесс работы.");
  }

  if (counted > maxLines) {
    violations.push(
      "Число строк превышает допустимые " + maxLines + ": сократите ответ.",
    );
  }

  if (counted <= maxLines) {
    for (const line of textLines) {
      if (/^#{1,6}\s/.test(line)) {
        violations.push("Заголовки с решёткой не используются: начните строку с текста.");
        break;
      }
    }
  }

  return violations;
}

/** Checking ready text: the list of format violations, in Russian by design. */
export function checkOut(text: string, options?: OutOptions): string[] {
  return checkLines(text.split("\n"), options);
}

/** Building the answer text from the doc; the check result comes back with the text. */
export function renderOut(doc: OutDoc, options?: OutOptions): OutResult {
  const text = buildLines(doc).join("\n");
  const violations = checkOut(text, options);
  return { ok: violations.length === 0, text, violations };
}
