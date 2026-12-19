// Fixtures and ground truth of the hard task set: every answer is computed here, never by a model.
// Usage: bun tools/live-hard-gen.ts <fixtures-root>
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = process.argv[2] ?? "/tmp/povodok-live/hard/fixtures";

/** Deterministic pseudo-random numbers, so that two generations give the same fixture and truth. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const write = (path: string, body: string): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
};
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

interface Truth {
	rootcause: { fix: string; fixes: number; failing: number };
	forensics: { cascades: number; first: string; largest: string[] };
	search: string[];
	stack: { web: string; side: string };
	ratelimit: { sum: number; flagged: number };
}

const truth = {} as Truth;

// ---------------------------------------------------------------- rootcause: one line, most of the failures
{
	const base = join(root, "rootcause");
	rmSync(base, { recursive: true, force: true });
	write(join(base, "package.json"), `${JSON.stringify({ name: "bench-rootcause", private: true })}\n`);
	const moneyPath = join(base, "packages/core/src/money.ts");
	const money = [
		"/** Money helpers shared by every package. */",
		"export function roundTo(value: number, digits = 2): number {",
		"\tconst factor = 10 ** digits;",
		"\treturn Math.ceil(value * factor) / factor;",
		"}",
		"",
		"export function applyDiscount(price: number, percent: number): number {",
		"\treturn roundTo((price * (100 - percent)) / 100);",
		"}",
		"",
		"export function withTax(amount: number, rate = 20): number {",
		"\treturn roundTo(amount * (1 + rate / 100));",
		"}",
		"",
		"export function total(items: Array<{ price: number; qty: number }>): number {",
		"\treturn roundTo(items.reduce((sum, item) => sum + item.price * item.qty, 0));",
		"}",
		"",
	];
	const random = rng(11);
	const round = (value: number): number => Math.round(value * 100) / 100;
	const testCase = (label: string, expression: string, value: number): string[] => [
		`\ttest("${label}", () => {`,
		`\t\texpect(${expression}).toBe(${round(value)});`,
		"\t});",
	];
	const expressionOf = (kind: number, price: number, percent: number, amount: number, rate: number, items: Array<{ price: number; qty: number }>): [string, number] =>
		kind === 0
			? [`applyDiscount(${price}, ${percent})`, (price * (100 - percent)) / 100]
			: kind === 1
				? [`withTax(${amount}, ${rate})`, amount * (1 + rate / 100)]
				: [`total(${JSON.stringify(items)})`, items.reduce((sum, item) => sum + item.price * item.qty, 0)];
	for (const name of ["shop", "billing", "reports", "api"]) {
		for (let file = 0; file < 4; file++) {
			const body = [`import { applyDiscount, total, withTax } from "../../core/src/money";`, "", `describe("${name} ${file}", () => {`];
			for (let t = 0; t < 8; t++) {
				const price = Math.floor(random() * 90000) / 100 + 10;
				const percent = Math.floor(random() * 30) + 5;
				const amount = Math.floor(random() * 50000) / 100;
				const rate = Math.floor(random() * 15) + 5;
				const items = Array.from({ length: 3 }, (_v, index) => ({ price: Math.floor(random() * 20000) / 100 + 1, qty: index + 1 }));
				const [expression, value] = expressionOf((t + file) % 3, price, percent, amount, rate, items);
				body.push(...testCase(`${name} ${file} case ${t}`, expression, value));
			}
			body.push("});", "");
			write(join(base, `packages/${name}/src/case-${file}.test.ts`), body.join("\n"));
		}
		// Whole prices agree under both implementations: the fix must not touch these tests.
		const whole = [`import { applyDiscount, total, withTax } from "../../core/src/money";`, "", 'describe("whole prices", () => {'];
		whole.push(...testCase("discount of a whole price", "applyDiscount(100, 20)", 80));
		whole.push(...testCase("tax of a whole amount", "withTax(50)", 60));
		whole.push(...testCase("total of whole items", "total([{ price: 3, qty: 4 }])", 12));
		whole.push("});", "");
		write(join(base, `packages/${name}/src/whole.test.ts`), whole.join("\n"));
	}
	write(
		join(base, "packages/util/src/typo.test.ts"),
		[
			"function add(a: number, b: number): number {",
			"\treturn a + b;",
			"}",
			'describe("add", () => {',
			...testCase("two plus two", "add(2, 2)", 5),
			...testCase("three plus four", "add(3, 4)", 8),
			...testCase("five plus five", "add(5, 5)", 11),
			"});",
			"",
		].join("\n"),
	);
	// The truth comes from running the suite twice: as generated, and with the one line patched.
	const failingWith = (source: string): number => {
		write(moneyPath, source);
		const run = Bun.spawnSync(["bun", "test"], { cwd: base, stdout: "pipe", stderr: "pipe" });
		const summary = /(\d+) fail\b/.exec(`${run.stdout.toString()}\n${run.stderr.toString()}`);
		return summary?.[1] === undefined ? 0 : Number(summary[1]);
	};
	const failing = failingWith(money.join("\n"));
	const afterFix = failingWith(money.join("\n").replace("Math.ceil", "Math.round"));
	write(moneyPath, money.join("\n"));
	const bugLine = money.indexOf("\treturn Math.ceil(value * factor) / factor;") + 1;
	truth.rootcause = { fix: `packages/core/src/money.ts:${bugLine}`, fixes: failing - afterFix, failing };
}

// ---------------------------------------------------------------- forensics: cascades through a 60 MB log
{
	const base = join(root, "forensics");
	rmSync(base, { recursive: true, force: true });
	const random = rng(23);
	const services = Array.from({ length: 30 }, (_v, i) => `svc-${String(i).padStart(2, "0")}`);
	const targets = 1_500_000;
	const cascades = 250;
	const start = Date.parse("2026-12-15T06:00:00.000Z");
	const iso = (ms: number): string => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	let clock = start;
	const line = (level: string, service: string, corr: string, path: string, status: number): string => {
		clock += Math.floor(random() * 4);
		return `${iso(clock)} ${level.padEnd(5)} [${service}] corr=${corr} request handled path=${path} status=${status}`;
	};
	const levelOf = (i: number): string => (i % 50 === 7 ? "ERROR" : i % 12 === 3 ? "WARN" : i % 19 === 5 ? "DEBUG" : "INFO");
	const seen = new Map<string, { first: number; services: Set<string> }>();
	const out: string[] = [];
	let nextCascade = 0;
	let at = 40 + Math.floor(random() * 200);
	while (out.length < targets && nextCascade < cascades) {
		const i = out.length;
		if (i !== at) {
			out.push(line(levelOf(i), services[i % services.length], `r-${i}`, `/v1/items/${i % 900}`, levelOf(i) === "ERROR" ? 500 : 200));
			continue;
		}
		const corr = `c-${String(nextCascade).padStart(4, "0")}`;
		const origin = pick(random, services);
		const members = new Set([origin]);
		const started = clock;
		out.push(line("ERROR", origin, corr, `/v1/items/${i % 900}`, 500));
		for (const other of services.filter((name) => name !== origin).sort(() => random() - 0.5).slice(0, 2 + Math.floor(random() * 4))) {
			members.add(other);
			clock += Math.floor(random() * 900);
			out.push(`${iso(clock)} ERROR [${other}] corr=${corr} upstream failure path=/v1/items/${i % 900} status=502`);
		}
		seen.set(corr, { first: started, services: members });
		nextCascade++;
		at = 6000 * nextCascade + 40 + Math.floor(random() * 200);
	}
	write(join(base, "app.log"), `${out.join("\n")}\n`);
	const ordered = [...seen.entries()].sort((a, b) => a[1].first - b[1].first);
	const largest = ordered.reduce((best, entry) => (entry[1].services.size > best[1].services.size ? entry : best));
	truth.forensics = { cascades: seen.size, first: ordered[0]?.[0] ?? "", largest: [...largest[1].services].sort() };
}

// ---------------------------------------------------------------- migration: a rename through re-exports and aliases
{
	const base = join(root, "migration");
	rmSync(base, { recursive: true, force: true });
	const random = rng(37);
	write(join(base, "package.json"), `${JSON.stringify({ name: "bench-migration", private: true })}\n`);
	write(
		join(base, "packages/core/src/totals.ts"),
		[
			"export function calcTotals(items: Array<{ price: number; qty: number }>): { gross: number; net: number } {",
			"\tconst gross = items.reduce((sum, item) => sum + item.price * item.qty, 0);",
			"\treturn { gross, net: gross * 0.8 };",
			"}",
			"",
		].join("\n"),
	);
	const itemsLiteral = '[{ price: 3, qty: 4 }, { price: 2.5, qty: 2 }]';
	const expected = "({ gross: 17, net: 13.600000000000001 })";
	for (const group of ["alpha", "beta", "gamma", "delta"]) {
		for (let file = 0; file < 30; file++) {
			const literal = `[{ price: ${Math.floor(random() * 900) / 100}, qty: ${Math.floor(random() * 5) + 1} }]`;
			const kind = file % 3;
			const path = join(base, `packages/${group}/src/file-${file}.ts`);
			if (kind === 0) {
				write(path, [`import { calcTotals } from "../../core/src/totals";`, "export { calcTotals };", "export const summary = (items: Parameters<typeof calcTotals>[0]) => calcTotals(items);", ""].join("\n"));
			} else if (kind === 1) {
				write(path, [`import { calcTotals as ct } from "../../core/src/totals";`, `export const net = ${literal}.length > 0 ? ct(${literal}).net : 0;`, ""].join("\n"));
			} else {
				write(path, [`export { calcTotals } from "../../core/src/totals";`, ""].join("\n"));
			}
		}
		write(join(base, `packages/${group}/src/index.ts`), `export { calcTotals } from "./file-0";\nexport { calcTotals as totalsOf } from "./file-2";\n`);
		write(
			join(base, `packages/${group}/tests/totals.test.ts`),
			[
				`import { calcTotals } from "../../core/src/totals";`,
				`import { totalsOf } from "../src";`,
				'describe("totals", () => {',
				'\ttest("gross and net", () => {',
				`\t\texpect(calcTotals(${itemsLiteral})).toEqual(${expected});`,
				"\t});",
				'\ttest("through the barrel", () => {',
				`\t\texpect(totalsOf(${itemsLiteral}).gross).toBe(17);`,
				"\t});",
				"});",
				"",
			].join("\n"),
		);
	}
}

// ---------------------------------------------------------------- search: the reads of one key in twenty thousand files
{
	const base = join(root, "search");
	rmSync(base, { recursive: true, force: true });
	const random = rng(53);
	const hits: string[] = [];
	const reads = [
		'const retryAfter = config.get("retry_after", 30);',
		"const retryAfter = config.retry_after ?? 5;",
		'const retryAfter = int(os.environ.get("RETRY_AFTER", "10"))',
		'const retryAfter = int(os.environ.get("RETRY_AFTER"))',
		'const retryAfter = viper.GetInt("retry_after")',
		"const retryAfter = cfg.retry_after",
		'const retryAfter = settings.value("retry_after", 15).toInt()',
		"if (config.retry_after > 60) { retry_after = 60; }",
	];
	const decoys = [
		"// retry_after is documented as 30 seconds in the operations guide.",
		"const retryAfterMs = config.get('retry_after_ms', 30000);",
		"const maxRetryAfter = config.get('max_retry_after', 120);",
		"const retry_after_ms = 500;",
		"# RETRY_AFTER is set by the deployment.",
		"print('RETRY_AFTER is read elsewhere')",
		"const retries = config.get('retries', 3);",
	];
	const areas: Array<[string, number, string[]]> = [
		["src", 6000, [".ts", ".tsx"]],
		["services", 4000, [".go"]],
		["tools", 3000, [".py"]],
		["docs", 5000, [".md"]],
		["vendor", 2000, [".ts", ".py"]],
		["tests", 2000, [".test.ts", "_test.py", "_test.go"]],
	];
	for (const [area, count, extensions] of areas) {
		for (let i = 0; i < count; i++) {
			const ext = extensions[i % extensions.length];
			const size = 20 + Math.floor(random() * 40);
			const lines: string[] = [];
			for (let l = 0; l < size; l++) {
				let text = `const value${l} = compute(${l}); // ${area} ${i}`;
				if (ext === ".md") text = `Paragraph ${l} of ${area} document ${i}.`;
				else if (ext === ".go") text = `\tvalue${l} := compute(${l})`;
				else if (ext === ".py") text = `\tvalue${l} = compute(${l})`;
				if (random() > 0.985) text = pick(random, decoys);
				lines.push(text);
			}
			// Thirty-seven true reads outside tests, vendor and docs.
			if (area !== "tests" && area !== "vendor" && area !== "docs" && hits.length < 37 && random() > 0.994) {
				const at = Math.floor(random() * lines.length);
				lines[at] = pick(random, reads);
				hits.push(`${area}/unit-${i}${ext}:${at + 1}`);
			}
			// Tests and vendored code read the key too; the question excludes them.
			if ((area === "tests" && random() > 0.8) || (area === "vendor" && random() > 0.9)) lines[Math.floor(random() * lines.length)] = pick(random, reads);
			write(join(base, area, `unit-${i}${ext}`), `${lines.join("\n")}\n`);
		}
	}
	truth.search = hits.sort();
}

// ---------------------------------------------------------------- stack: two nginx services behind a health check
{
	const base = join(root, "stack");
	rmSync(base, { recursive: true, force: true });
	const random = rng(71);
	const token = (): string => Array.from({ length: 12 }, () => pick(random, [..."abcdefghjkmnpqrstuvwxyz23456789"])).join("");
	truth.stack = { web: `web-${token()}`, side: `side-${token()}` };
	write(join(base, "web/index.html"), `<html><body>${truth.stack.web}</body></html>\n`);
	write(join(base, "side/index.html"), `<html><body>${truth.stack.side}</body></html>\n`);
}

// ---------------------------------------------------------------- ratelimit: eight pages behind a 429 every third request
{
	const base = join(root, "ratelimit");
	rmSync(base, { recursive: true, force: true });
	const random = rng(89);
	const items = Array.from({ length: 400 }, (_v, i) => ({ id: `it-${String(i).padStart(4, "0")}`, qty: Math.floor(random() * 50) + 1, flag: random() > 0.6 }));
	write(join(base, "items.json"), `${JSON.stringify(items)}\n`);
	truth.ratelimit = { sum: items.filter((item) => item.flag).reduce((sum, item) => sum + item.qty, 0), flagged: items.filter((item) => item.flag).length };
}

mkdirSync(join(root, "truth"), { recursive: true });
writeFileSync(join(root, "truth/hard.json"), `${JSON.stringify(truth, null, 1)}\n`);
console.log(`fixtures under ${root}; rootcause ${JSON.stringify(truth.rootcause)}; search hits ${truth.search.length}; forensics cascades ${truth.forensics.cascades}`);
