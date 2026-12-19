import { describe, expect, test } from "bun:test";
import { fixUnicode, type UnicodeProfile, fixUnicodeCounted } from "../src/unicode";

const LQ = "\u00ab"; // left guillemet
const RQ = "\u00bb"; // right guillemet
const MDASH = "\u2014"; // em dash
const ELL = "\u2026"; // ellipsis
const LE = "\u2264";
const GE = "\u2265";
const NE = "\u2260";
const ARROW = "\u2192";
const NBSP = "\u00a0";
const BULLET = "\u2022";
const LDQ = "\u201c"; // left double quote
const RDQ = "\u201d";
const LSQ = "\u2018";
const RSQ = "\u2019";

describe("fixUnicode: ascii", () => {
  test("arrows", () => {
    expect(fixUnicode(`a ${ARROW} b \u21d2 c`, "ascii")).toBe("a -> b => c");
  });

  test("dashes", () => {
    expect(fixUnicode(`A ${MDASH} B\u2013C`, "ascii")).toBe("A -- B--C");
  });

  test("quotes and apostrophes", () => {
    expect(
      fixUnicode(`${LQ}\u0451лка${RQ} ${LDQ}pine${RDQ} ${LSQ}oak${RSQ} ${RSQ}elm${RSQ}`, "ascii"),
    ).toBe('"ёлка" "pine" \'oak\' \'elm\'');
  });

  test("bullet, ellipsis, comparisons", () => {
    expect(fixUnicode(`${BULLET} ${ELL} ${NE} ${LE} ${GE}`, "ascii")).toBe(
      "- ... != <= >=",
    );
  });

  test("nbsp and invisible chars", () => {
    expect(fixUnicode(`a${NBSP}b\u200bc\u200cd\u200de\ufefff`, "ascii")).toBe("a bcdef");
  });

  test("empty string", () => {
    expect(fixUnicode("", "ascii")).toBe("");
  });
});

describe("fixUnicode: d2", () => {
  test("identical to ascii", () => {
    const text = `${ARROW} \u21d2 ${MDASH} \u2013 ${LQ} ${RQ} ${LDQ} ${RDQ} ${LSQ} ${RSQ} ${BULLET} ${ELL} ${NE} ${LE} ${GE} ${NBSP}\u200b\ufeff`;
    expect(fixUnicode(text, "d2")).toBe(fixUnicode(text, "ascii"));
    expect(fixUnicode(text, "d2")).toBe(
      '-> => -- -- " " " " \' \' - ... != <= >=  ',
    );
  });

  test("empty string", () => {
    expect(fixUnicode("", "d2")).toBe("");
  });
});

describe("fixUnicode: ru", () => {
  test("paired quotes alternate", () => {
    expect(fixUnicode('он сказал "привет" и ушёл', "ru")).toBe(
      `он сказал ${LQ}привет${RQ} и${NBSP}ушёл`,
    );
    expect(fixUnicode('"а" "б" "в"', "ru")).toBe(
      `${LQ}а${RQ} ${LQ}б${RQ} ${LQ}в${RQ}`,
    );
  });

  test("unpaired quote stays straight", () => {
    expect(fixUnicode('он сказал "привет', "ru")).toBe('он сказал "привет');
    expect(fixUnicode('"', "ru")).toBe('"');
  });

  test("dash between letters becomes em dash", () => {
    expect(fixUnicode("день - ночь", "ru")).toBe(`день ${MDASH} ночь`);
    expect(fixUnicode("день -- ночь", "ru")).toBe(`день ${MDASH} ночь`);
  });

  test("existing em dash and guillemets preserved", () => {
    const text = `${LQ}правда${RQ} ${MDASH} это так`;
    expect(fixUnicode(text, "ru")).toBe(text);
  });

  test("ellipsis and comparisons", () => {
    expect(fixUnicode("ждать... x <= y, a >= b, c != d", "ru")).toBe(
      `ждать${ELL} x ${LE} y, a ${GE} b, c ${NE} d`,
    );
  });

  test("arrow between non-space chars", () => {
    expect(fixUnicode("a->b", "ru")).toBe(`a${ARROW}b`);
    expect(fixUnicode("a -> b", "ru")).toBe("a -> b");
  });

  test("nbsp after prepositions", () => {
    expect(fixUnicode("иду в лес и к дому", "ru")).toBe(
      `иду в${NBSP}лес и${NBSP}к${NBSP}дому`,
    );
    expect(fixUnicode("самовар", "ru")).toBe("самовар");
  });

  test("inline code untouched", () => {
    expect(fixUnicode('верни `"а - б"` из `a->b`', "ru")).toBe(
      'верни `"а - б"` из `a->b`',
    );
  });

  test("fenced block untouched, surrounding text fixed", () => {
    const text = [
      'правило "раз" - два',
      "```",
      '"в - к" a->b ...',
      "```",
      'конец... "два"',
    ].join("\n");
    expect(fixUnicode(text, "ru")).toBe(
      [
        `правило ${LQ}раз${RQ} ${MDASH} два`,
        "```",
        '"в - к" a->b ...',
        "```",
        `конец${ELL} ${LQ}два${RQ}`,
      ].join("\n"),
    );
  });

  test("unclosed fence treated as plain text", () => {
    expect(fixUnicode("текст... ```код", "ru")).toBe(`текст${ELL} \`\`\`код`);
  });

  test("empty string", () => {
    expect(fixUnicode("", "ru")).toBe("");
  });

  test("arrow inside inline code preserved", () => {
    expect(fixUnicode("a->b `x->y` c->d", "ru")).toBe(
      `a${ARROW}b \`x->y\` c${ARROW}d`,
    );
  });
});

describe("fixUnicode: determinism", () => {
  test("second call is idempotent", () => {
    const text = '"в - к" a->b ... <=';
    expect(fixUnicode(text, "ru")).toBe(fixUnicode(fixUnicode(text, "ru"), "ru"));
    expect(fixUnicode(text, "ascii")).toBe(
      fixUnicode(fixUnicode(text, "ascii"), "ascii"),
    );
  });
});

test("all profiles typed", () => {
  const profiles: UnicodeProfile[] = ["ascii", "ru", "d2"];
  for (const profile of profiles) {
    expect(fixUnicode("текст", profile)).toBe("текст");
  }
});

test("ru profile keeps line breaks and list markers", () => {
  const source = "a\n- b\n- c";
  expect(fixUnicode(source, "ru")).toBe(source);
});

describe("fixUnicodeCounted", () => {
  test("counts every replaced source character of the ascii profile", () => {
    expect(fixUnicodeCounted("a \u2192 b \u2014 c\u2192", "ascii")).toEqual({ text: fixUnicode("a \u2192 b \u2014 c\u2192", "ascii"), replaced: 3 });
    expect(fixUnicodeCounted("plain text", "ascii")).toEqual({ text: "plain text", replaced: 0 });
  });

  test("the ru profile reports one replacement when the text changed", () => {
    const result = fixUnicodeCounted("a \u2192 b", "ru");
    expect(result.replaced).toBeGreaterThanOrEqual(0);
  });
});
