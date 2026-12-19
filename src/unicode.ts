/** Unicode character normalization in text. Pure functions, no dependencies. */

export type UnicodeProfile = "ascii" | "ru" | "d2";

/** Replacements shared by the ascii and d2 profiles (after the fix-unicode-d2 sed script). */
const ASCII_MAP: ReadonlyArray<readonly [string, string]> = [
  ["\u2192", "->"],
  ["\u21d2", "=>"],
  ["\u2014", "--"],
  ["\u2013", "--"],
  ["\u00ab", '"'],
  ["\u00bb", '"'],
  ["\u201c", '"'],
  ["\u201d", '"'],
  ["\u2018", "'"],
  ["\u2019", "'"],
  ["\u2022", "-"],
  ["\u2026", "..."],
  ["\u2260", "!="],
  ["\u2264", "<="],
  ["\u2265", ">="],
  ["\u00a0", " "],
  ["\u200b", ""],
  ["\u200c", ""],
  ["\u200d", ""],
  ["\ufeff", ""],
];

/** One-word Russian prepositions and conjunctions followed by a non-breaking space. */
const NBSP_WORDS: Record<string, true> = {
  "в": true,
  "к": true,
  "с": true,
  "у": true,
  "и": true,
  "а": true,
  "но": true,
  "о": true,
  "я": true,
};

function replaceAll(text: string, from: string | RegExp, to: string): string {
  return typeof from === "string" ? text.split(from).join(to) : text.replace(new RegExp(from.source, "g"), to);
}

const LETTER_RE = /[A-Za-zа-яёА-ЯЁ]/;

function fixAscii(text: string): string {
  let out = text;
  for (const [from, to] of ASCII_MAP) {
    out = replaceAll(out, from, to);
  }
  return out;
}

/** Paired straight double quotes alternate into " and "; an unpaired one stays. */
function fixQuotes(text: string): string {
  const chars: string[] = [];
  let open = true;
  for (const ch of text) {
    if (ch === '"') {
      chars.push(open ? "\u00ab" : "\u00bb");
      open = !open;
    } else {
      chars.push(ch);
    }
  }
  if (!open) {
    // Unpaired closing replacement: turn the last substituted quote back.
    let idx = chars.length - 1;
    while (idx >= 0 && chars[idx] !== "\u00ab" && chars[idx] !== "\u00bb") {
      idx -= 1;
    }
    if (idx >= 0) {
      chars[idx] = '"';
    }
  }
  return chars.join("");
}

function fixSpaces(text: string): string {
  // " - " and " -- " between letters become " \u2014 ".
  text = replaceAll(text, /[ \t]-[ \t]/g, " \u2014 ");
  text = replaceAll(text, /[ \t]--[ \t]/g, " \u2014 ");
  return text;
}

function fixTypographic(text: string): string {
  let out = replaceAll(text, "...", "\u2026");
  out = replaceAll(out, "<=", "\u2264");
  out = replaceAll(out, ">=", "\u2265");
  out = replaceAll(out, "!=", "\u2260");
  return out;
}

/** Non-breaking space after one-word prepositions and conjunctions. */
function fixNbsp(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let word = "";
    let j = i;
    while (j < text.length && LETTER_RE.test(text[j])) {
      word += text[j];
      j += 1;
    }
    if (word.length > 0) {
      out.push(word);
      if (j < text.length && text[j] === " " && NBSP_WORDS[word.toLowerCase()] === true) {
        out.push("\u00a0");
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }
    out.push(text[i]);
    i += 1;
  }
  return out.join("");
}

/** "->" is replaced only between non-space characters. */
function fixArrow(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith("->", i) && i > 0 && i + 2 < text.length) {
      const before = text[i - 1];
      const after = text[i + 2];
      if (!/\s/.test(before) && !/\s/.test(after)) {
        out += "\u2192";
        i += 1;
        continue;
      }
    }
    out += text[i];
  }
  return out;
}

function splitFenced(text: string): Array<{ chunk: string; fenced: boolean }> {
  const parts: Array<{ chunk: string; fenced: boolean }> = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("```", i)) {
      const end = text.indexOf("```", i + 3);
      if (end === -1) {
        const rest = text.slice(i);
        parts.push({ chunk: rest, fenced: false });
        i = text.length;
        continue;
      }
      parts.push({ chunk: text.slice(i, end + 3), fenced: true });
      i = end + 3;
      continue;
    }
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end === -1) {
        parts.push({ chunk: text.slice(i, i + 1), fenced: false });
        i += 1;
        continue;
      }
      parts.push({ chunk: text.slice(i, end + 1), fenced: true });
      i = end + 1;
      continue;
    }
    let plain = "";
    while (i < text.length && !text.startsWith("```", i) && text[i] !== "`") {
      plain += text[i];
      i += 1;
    }
    parts.push({ chunk: plain, fenced: false });
  }
  return parts;
}

/** Normalizes text to a consistent form for the chosen profile. */
export function fixUnicode(text: string, profile: UnicodeProfile): string {
  if (profile === "ascii" || profile === "d2") {
    return fixAscii(text);
  }
  // ru profile: protected chunks are left untouched.
  const parts = splitFenced(text);
  const fixedParts = parts.map((part) => {
    if (part.fenced) {
      return part.chunk;
    }
    let out = fixQuotes(part.chunk);
    out = fixSpaces(out);
    out = fixTypographic(out);
    out = fixArrow(out);
    out = fixNbsp(out);
    return out;
  });
  return fixedParts.join("");
}

/** The fixed text and the number of source characters the profile replaced. */
export function fixUnicodeCounted(text: string, profile: UnicodeProfile): { text: string; replaced: number } {
  const fixed = fixUnicode(text, profile);
  if (profile !== "ascii" && profile !== "d2") return { text: fixed, replaced: fixed === text ? 0 : 1 };
  let replaced = 0;
  for (const [from] of ASCII_MAP) {
    if (!text.includes(from)) continue;
    replaced += text.split(from).length - 1;
  }
  return { text: fixed, replaced };
}
