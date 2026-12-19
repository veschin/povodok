/**
 * Tests for eval-code: map caps and skip list, outline line numbers,
 * def and callers on a two-file fixture, refusals in the fixed format.
 * The fixture tree is built in a temp directory.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { register, validateParams } from "../extension/tools/code";
import { textOf } from "./helpers";
import type { Api, Schema, ToolDefinition, ToolResult } from "../extension/runtime";

const scalar = (): Schema => {
	const node: Schema = { optional() { return node; }, describe() { return node; }, min() { return node; }, max() { return node; }, int() { return node; } };
	return node;
};
function makeApi(): { api: Api; lastTool(): ToolDefinition } {
	let last: ToolDefinition | null = null;
	const api: Api = {
		zod: {
			object: (shape: Record<string, Schema>) => ({ shape, ...scalar() }),
			string: scalar,
			number: scalar,
			boolean: scalar,
			enum: scalar,
			union: scalar,
			array: scalar,
		},
		on: () => {},
		registerTool: (tool: ToolDefinition) => {
			last = tool;
		},
		getAllTools: () => [],
		getActiveTools: async () => [],
		setActiveTools: async () => undefined,
	};
	return { api, lastTool: () => {
		if (last === null) throw new Error("tool not registered");
		return last;
	} };
}

async function execute(params: Record<string, unknown>): Promise<ToolResult> {
	const { api, lastTool } = makeApi();
	register(api);
	return lastTool().execute("t1", params, undefined, undefined, { cwd: "/tmp", sessionManager: { getSessionId: () => "s1" } });
}

// ---- fixture tree

const ROOT = mkdtempSync("/tmp/eval-code-");
const SRC = join(ROOT, "src");
const TESTS = join(ROOT, "tests");

const UTIL = [
	"export function helper(x: number): number {",
	"\treturn x + 1;",
	"}",
	"",
	"export class Cfg {",
	"\tname = 'cfg';",
	"}",
	"",
	"const limit = 10;",
	"export type Kind = 'a' | 'b';",
	"// helper( is mentioned in a comment",
].join("\n");
const APP = [
	"import { helper, Cfg } from './util';",
	"",
	"function main(): void {",
	"\tconst a = helper(1);",
	"\tconst c = new Cfg();",
	"\tconsole.log(a, c.name);",
	"}",
	"",
	"main();",
].join("\n");
const APP_TEST = [
	"import { helper } from '../src/util';",
	"",
	"test('helper adds one', () => {",
	"\texpect(helper(1)).toBe(2);",
	"});",
	"// helper( in a comment only",
].join("\n");

mkdirSync(SRC, { recursive: true });
mkdirSync(TESTS, { recursive: true });
mkdirSync(join(ROOT, "node_modules", "dep"), { recursive: true });
mkdirSync(join(ROOT, "dist"), { recursive: true });
writeFileSync(join(SRC, "util.ts"), UTIL);
writeFileSync(join(SRC, "app.ts"), APP);
writeFileSync(join(TESTS, "app.test.ts"), APP_TEST);
writeFileSync(join(ROOT, "node_modules", "dep", "index.js"), "function helper() {}\nhelper();\n");
writeFileSync(join(ROOT, "dist", "out.js"), "function bundle() {}\nbundle();\n");

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("eval-code map", () => {
	test("groups by extension with line counts and top-level symbols", async () => {
		const result = await execute({ op: "map", root: ROOT });
		const text = textOf(result);
		expect(text).toContain("ts:");
		expect(text).toContain("src/util.ts: 11 - helper, Cfg, limit");
		expect(text).toContain("tokens_saved ");
	});

	test("skips gitignored and vendored directories", async () => {
		const text = textOf(await execute({ op: "map", root: ROOT }));
		expect(text).not.toContain("node_modules");
		expect(text).not.toContain("dist/");
	});

	test("caps at 40 files with an and-N-more-files line", async () => {
		const big = mkdtempSync("/tmp/eval-code-big-");
		const dir = join(big, "src");
		mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 45; i++) writeFileSync(join(dir, `m${i}.ts`), "function f() {}\n");
		const text = textOf(await execute({ op: "map", root: big }));
		rmSync(big, { recursive: true, force: true });
		expect(text).toContain("40 files");
		expect(text).toContain("and 5 more files");
	});

	test("map body stays within the 300 token cap", async () => {
		const big = mkdtempSync("/tmp/eval-code-cap-");
		const dir = join(big, "src");
		mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 30; i++) writeFileSync(join(dir, `w${i}.ts`), `function fn${i}() {}\nexport const veryLongSymbolName${i} = ${i};\n`);
		const text = textOf(await execute({ op: "map", root: big }));
		rmSync(big, { recursive: true, force: true });
		const body = text.slice(text.indexOf("\n") + 1);
		expect(Math.ceil(body.length / 4)).toBeLessThanOrEqual(300);
	});
});

describe("eval-code outline", () => {
	test("lists declaration lines with 1-based line numbers", async () => {
		const text = textOf(await execute({ op: "outline", path: join(SRC, "util.ts") }));
		expect(text).toContain("1: export function helper(x: number): number {");
		expect(text).toContain("5: export class Cfg {");
		expect(text).toContain("9: const limit = 10;");
		expect(text).toContain("10: export type Kind = 'a' | 'b';");
		expect(text).not.toContain("return x + 1;");
	});
});

describe("eval-code def and callers", () => {
	test("def finds the declaration lines", async () => {
		const text = textOf(await execute({ op: "def", root: ROOT, symbol: "helper" }));
		expect(text).toContain("src/util.ts:1: export function helper(x: number): number {");
		expect(text).not.toContain("app.test.ts");
	});

	test("callers rank source files before tests and skip the declaration", async () => {
		const text = textOf(await execute({ op: "callers", root: ROOT, symbol: "helper" }));
		const appAt = text.indexOf("src/app.ts:4: const a = helper(1);");
		const testAt = text.indexOf("tests/app.test.ts:4:");
		expect(appAt).toBeGreaterThan(0);
		expect(testAt).toBeGreaterThan(appAt);
		expect(text).not.toContain("src/util.ts:1:");
	});

	test("an unknown symbol returns zero matches", async () => {
		const text = textOf(await execute({ op: "callers", root: ROOT, symbol: "nonexistent" }));
		expect(text).toContain('{"matches":0');
	});
});

describe("eval-code refusals", () => {
	test("root / is refused as too broad in the fixed format", () => {
		const result = validateParams("map", "/", "")!;
		expect(textOf(result)).toContain('REFUSED ARGS: the root "/" is too broad; name a project directory. Call: eval-code');
	});

	test("the home directory is refused as too broad", () => {
		const result = validateParams("map", homedir(), "")!;
		expect(textOf(result)).toContain(`REFUSED ARGS: the root "${homedir()}" is too broad`);
	});

	test("an unknown op is refused", async () => {
		const text = textOf(await execute({ op: "grep", root: ROOT }));
		expect(text).toContain('REFUSED ARGS: unknown op "grep"');
	});

	test("a relative root is refused", () => {
		expect(textOf(validateParams("map", "src", "")!)).toContain('the root must be an absolute path, got "src"');
	});

	test("a missing root is refused", () => {
		expect(textOf(validateParams("map", "/nonexistent/eval-code-xyz", "")!)).toContain('the root "/nonexistent/eval-code-xyz" does not exist');
	});

	test("outline needs an existing absolute path", () => {
		expect(textOf(validateParams("outline", "", "relative.ts")!)).toContain("the path must be absolute");
		expect(textOf(validateParams("outline", "", "/nonexistent/a.ts")!)).toContain("does not exist");
	});
});
