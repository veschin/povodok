import { describe, expect, test } from "bun:test";
import { METATEXT, checkOut, renderOut } from "../src/format";
import type { OutDoc, OutOptions } from "../src/format";

describe("renderOut: line order per kind", () => {
  test("brief: lead, risks, assumptions, MVP, check, question last", () => {
    const doc: OutDoc = {
      kind: "brief",
      lead: "Задача выполнена.",
      assumptions: ["Считаем нагрузку типовой."],
      risks: ["Возможен рост времени сборки."],
      check: "make check",
      mvp: "Минимальный вариант готов.",
      question: "Нужен ли второй этап?",
    };
    const r = renderOut(doc);
    expect(r.ok).toBe(true);
    expect(r.text.split("\n")).toEqual([
      "Задача выполнена.",
      "- Риск: Возможен рост времени сборки.",
      "- Допущение: Считаем нагрузку типовой.",
      "- MVP: Минимальный вариант готов.",
      "- Проверка: make check",
      "- Вопрос: Нужен ли второй этап?",
    ]);
  });

  test("report: lead, changed, confirmed, left", () => {
    const doc: OutDoc = {
      kind: "report",
      lead: "Работа завершена.",
      left: ["Документация."],
      changed: ["src/format.ts"],
      confirmed: ["Тесты проходят."],
    };
    const r = renderOut(doc);
    expect(r.text.split("\n")).toEqual([
      "Работа завершена.",
      "- Изменено: src/format.ts",
      "- Подтверждено: Тесты проходят.",
      "- Осталось: Документация.",
    ]);
  });

  test("progress: lead and at most four facts", () => {
    const doc: OutDoc = {
      kind: "progress",
      lead: "Ход работы.",
      facts: ["Один.", "Два.", "Три.", "Четыре.", "Пять."],
    };
    const r = renderOut(doc);
    const lines = r.text.split("\n");
    expect(lines.length).toBe(5);
    expect(lines[0]).toBe("Ход работы.");
    expect(lines[1]).toBe("- Один.");
    expect(lines[4]).toBe("- Четыре.");
  });

  test("refusal: reason, facts, allowed command in backticks", () => {
    const doc: OutDoc = {
      kind: "refusal",
      lead: "Отказ.",
      reason: "Недостаточно бюджета.",
      facts: ["Ресурсы заняты."],
      command: "make check",
    };
    const r = renderOut(doc);
    expect(r.text.split("\n")).toEqual([
      "- Причина: Недостаточно бюджета.",
      "- Факт: Ресурсы заняты.",
      "- Допустимая команда: `make check`",
    ]);
  });

  test("answer: lead, facts, risks, table, checklist, tree, question last", () => {
    const doc: OutDoc = {
      kind: "answer",
      lead: "Результат готов.",
      facts: ["Найдено два модуля."],
      risks: ["Изменения затрагивают тесты."],
      table: { columns: ["Файл", "Строк"], rows: [["a.ts", "10"]] },
      checklist: ["Обновить справку."],
      tree: "src/\n  format.ts",
      question: "Продолжать ли?",
    };
    const r = renderOut(doc);
    expect(r.text.split("\n")).toEqual([
      "Результат готов.",
      "- Найдено два модуля.",
      "- Риск: Изменения затрагивают тесты.",
      "| Файл | Строк |",
      "| --- | --- |",
      "| a.ts | 10 |",
      "☐ Обновить справку.",
      "```text",
      "src/",
      "  format.ts",
      "```",
      "- Вопрос: Продолжать ли?",
    ]);
  });
});

describe("renderOut: empty fields and preprocessing", () => {
  test("empty and whitespace-only fields are not rendered", () => {
    const doc: OutDoc = {
      kind: "brief",
      lead: "Только вводная.",
      risks: [],
      assumptions: ["   "],
      mvp: "",
      question: undefined,
    };
    const r = renderOut(doc);
    expect(r.text).toBe("Только вводная.");
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });

  test("empty list items are filtered out", () => {
    const doc: OutDoc = {
      kind: "answer",
      lead: "Итог.",
      facts: ["Полезный факт.", "", "  "],
      checklist: ["Пункт."],
    };
    const r = renderOut(doc);
    expect(r.text.split("\n")).toEqual(["Итог.", "- Полезный факт.", "☐ Пункт."]);
  });

  test("a table without columns is not rendered", () => {
    const doc: OutDoc = {
      kind: "answer",
      lead: "Итог.",
      table: { columns: [], rows: [["x"]] },
    };
    const r = renderOut(doc);
    expect(r.text).toBe("Итог.");
  });

  test("table rows are padded with empty cells", () => {
    const doc: OutDoc = {
      kind: "answer",
      lead: "Итог.",
      table: { columns: ["A", "B"], rows: [["x"]] },
    };
    const r = renderOut(doc);
    expect(r.text.split("\n")[3]).toBe("| x |  |");
  });
});

  describe("checkOut: violation rules", () => {
  const opt: OutOptions = { maxLines: 5, wordsPerSentence: 5, charsPerLine: 20 };
  const relax: OutOptions = { maxLines: 20, wordsPerSentence: 15, charsPerLine: 100 };

  test("long line", () => {
    const v = checkOut("Эта строка заметно длиннее двадцати символов целиком.", opt);
    expect(v.some((s) => s.includes("длиннее 20 символов"))).toBe(true);
  });

  test("long sentence", () => {
    const v = checkOut("одно два три четыре пять шесть семь слов подряд идут здесь", opt);
    expect(v.some((s) => s.includes("длиннее 5 слов"))).toBe(true);
  });

  test("a short sentence does not violate the rule", () => {
    expect(checkOut("один два три слова.", opt)).toEqual([]);
  });

  test("line count exceeded", () => {
    const v = checkOut("а\nб\nв\nг\nд\nе", opt);
    expect(v.some((s) => s.includes("превышает допустимые 5"))).toBe(true);
  });

  test("metatext is detected, case-insensitively", () => {
    expect(checkOut("Я проверил результат.", relax).length).toBeGreaterThan(0);
    expect(checkOut("Готово через jev_report.", relax).length).toBeGreaterThan(0);
    expect(checkOut("result-abc12 упомянут.", relax).length).toBeGreaterThan(0);
    expect(checkOut("Обычный спокойный текст.", relax)).toEqual([]);
  });

  test("METATEXT is a regex without flags, case-insensitive", () => {
    expect(METATEXT.test("СКИЛЛ")).toBe(true);
    expect(METATEXT.test("инструмент командной строки")).toBe(true);
    expect(METATEXT.test("спокойный текст")).toBe(false);
  });

  test("path-like token without a prefix", () => {
    expect(checkOut("Правка в src/format.ts готова.", relax).length).toBeGreaterThan(0);
    expect(checkOut("Правка в /home/user/project готова.", relax)).toEqual([]);
    expect(checkOut("Документ на https://example.com/page готов.", relax)).toEqual([]);
  });

  test("headings are forbidden while the line count is within the limit", () => {
    expect(checkOut("# Раздел\nТекст.", opt).length).toBeGreaterThan(0);
    const many = Array.from({ length: 25 }, (_, i) => `строка ${i + 1}`).join("\n");
    const v = checkOut("# Раздел\n" + many, relax);
    expect(v.some((s) => s.includes("решёткой"))).toBe(false);
  });

  test("fenced-block lines and tables are not counted towards the limits", () => {
    const v = checkOut(
      "Кратко.\n```text\nочень длинная строка внутри блока без ограничений длины\n```\n| очень длинная ячейка таблицы без каких либо ограничений на длину |",
      opt,
    );
    expect(v).toEqual([]);
  });

  test("a tree inside a fenced block is not a path violation", () => {
    const doc: OutDoc = {
      kind: "answer",
      lead: "Итог.",
      tree: "src/\n  format.ts",
    };
    const r = renderOut(doc);
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test("empty text has no violations", () => {
    expect(checkOut("", opt)).toEqual([]);
  });

  test("defaults apply without options", () => {
    const long = "слово ".repeat(16).trim();
    const v = checkOut(long, undefined);
    expect(v.some((s) => s.includes("длиннее 15 слов"))).toBe(true);
    const wide = "а".repeat(101);
    expect(checkOut(wide).length).toBeGreaterThan(0);
    expect(checkOut("а".repeat(100))).toEqual([]);
  });
});

describe("renderOut: relation to checkOut", () => {
  test("a violation gives ok: false, the text is still returned", () => {
    const doc: OutDoc = {
      kind: "brief",
      lead: "Путь к правке указан как src/format.ts без префикса.",
    };
    const r = renderOut(doc);
    expect(r.ok).toBe(false);
    expect(r.violations.length).toBeGreaterThan(0);
    expect(r.text).toContain("Путь к правке");
  });

  test("a document within the limits passes the check", () => {
    const r = renderOut({
      kind: "brief",
      lead: "Коротко и по существу.",
      risks: ["Незначительный риск."],
    });
    expect(r.ok).toBe(true);
    expect(r.violations).toEqual([]);
  });
});
