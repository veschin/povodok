/**
 * Tests for eval-rg (MVP 5.7).
 * The runner is injected; a real rg runs exactly once, on the src directory.
 */
import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildArgs, register, validateParams, type Deps } from "../extension/tools/rg";
import { run, text as textResult, type Api, type RunResult, type Runner, type Schema, type ToolDefinition, type ToolResult } from "../extension/runtime";

const SRC = join(import.meta.dir, "..", "src");

interface Captured {
	program: string;
	args: string[];
	options?: { timeoutMs?: number; cwd?: string };
}

function fakeRunner(stdout: string, code = 0): { runner: Runner; captured: Captured[] } {
	const captured: Captured[] = [];
	const runner: Runner = (program, args, options) => {
		captured.push({ program, args, options });
		const result: RunResult = { code, stdout, stderr: "", ms: 12, truncated: false, command: program };
		return Promise.resolve(result);
	};
	return { runner, captured };
}

interface RegisteredApi extends Api {
	lastTool(): ToolDefinition;
}

const scalar = (): Schema => {
	const node: Schema = { optional() { return node; }, describe() { return node; }, min() { return node; }, max() { return node; }, int() { return node; } };
	return node;
};
function makeApi(): RegisteredApi {
	let last: ToolDefinition | null = null;
	const api: RegisteredApi = {
		zod: {
			object: (shape: Record<string, Schema>) => {
				const node = { shape, ...scalar() };
				return node;
			},
			string: () => scalar(),
			number: () => scalar(),
			boolean: () => scalar(),
			enum: () => scalar(),
			union: () => scalar(),
			array: () => scalar(),
		},
		on: () => {},
		registerTool: (tool: ToolDefinition) => {
			last = tool;
		},
		getAllTools: () => [],
		getActiveTools: async () => [],
		setActiveTools: async () => undefined,
		lastTool: () => {
			if (last === null) throw new Error("tool not registered");
			return last;
		},
	};
	return api;
}

const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "s1" } };

async function execute(deps: Deps, params: Record<string, unknown>): Promise<ToolResult> {
	const api = makeApi();
	register(api, deps);
	return api.lastTool().execute("t1", params, undefined, undefined, ctx);
}

const firstText = (result: ToolResult): string => {
	const block = result.content[0];
	return block !== undefined && "text" in block ? block.text : "";
};
const summaryOf = (result: ToolResult): Record<string, unknown> =>
	JSON.parse(firstText(result).split("\n")[0] ?? "{}") as Record<string, unknown>;

const REFUSED_FORMAT = /^REFUSED (ARGS|POLICY|STATE|LIMIT|NET|HOST|INTERNAL): .+\. Call: .+$/u;

describe("eval-rg: refusal cases", () => {
	test("empty pattern is refused with ARGS and a ready call", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "  ", root: SRC });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(REFUSED_FORMAT);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: the search pattern is empty\. Call: /u);
	});

	test("relative root is refused with ARGS", async () => {
		const result = await execute({}, { pattern: "x", root: "src" });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: the search root must be an absolute path, got "src"\. Call: /u);
	});

	test("root / is refused", async () => {
		const result = await execute({}, { pattern: "x", root: "/" });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: .*\btoo broad\b/u);
	});

	test("root $HOME is refused", async () => {
		const result = await execute({}, { pattern: "x", root: homedir() });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: .*\btoo broad\b/u);
	});

	test("missing root is refused with ARGS", async () => {
		const result = await execute({}, { pattern: "x", root: "/nonexistent/povodok-xyz" });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: the root "\/nonexistent\/povodok-xyz" does not exist\. Call: /u);
	});
});

describe("eval-rg: arguments", () => {
	const base = { patterns: ["export"], root: SRC, per_file: 20, fixed: true, files: false, around: 0, count_only: false, caseSensitive: false };

	test("base argument order with smart case on by default", () => {
		const args = buildArgs(base);
		expect(args.slice(0, 6)).toEqual([
			"--line-number",
			"--no-heading",
			"--color",
			"never",
			"--max-filesize",
			"2M",
		]);
		expect(args).toContain("--smart-case");
		expect(args).toContain("--fixed-strings");
		expect(args).toContain("--max-depth");
		expect(args[args.indexOf("--max-count") + 1]).toBe("20");
		expect(args.slice(-3)).toEqual(["--regexp", "export", SRC]);
	});

	test("case true forces case-sensitive by dropping --smart-case", () => {
		expect(buildArgs({ ...base, caseSensitive: true })).not.toContain("--smart-case");
	});

	test("max-count is the per_file cap", () => {
		const args = buildArgs({ ...base, per_file: 5 });
		expect(args[args.indexOf("--max-count") + 1]).toBe("5");
	});

	test("per_file is passed to --max-count verbatim", () => {
		const args = buildArgs({ ...base, per_file: 7 });
		expect(args[args.indexOf("--max-count") + 1]).toBe("7");
	});

	test("fixed false drops fixed-strings; files adds --files", () => {
		const noFix = buildArgs({ ...base, fixed: false });
		expect(noFix).not.toContain("--fixed-strings");
		const files = buildArgs({ ...base, files: true });
		expect(files).toContain("--files");
	});

	test("around adds --context only above 0", () => {
		expect(buildArgs(base)).not.toContain("--context");
		const around = buildArgs({ ...base, around: 3 });
		expect(around[around.indexOf("--context") + 1]).toBe("3");
	});

	test("count_only adds --count and drops --max-count", () => {
		const args = buildArgs({ ...base, count_only: true });
		expect(args).toContain("--count");
		expect(args).not.toContain("--max-count");
	});

	test("patterns pass one --regexp per pattern", () => {
		const args = buildArgs({ ...base, patterns: ["a.b(c)*", "export"] });
		expect(args.filter((a) => a === "--regexp")).toHaveLength(2);
		expect(args.slice(-5)).toEqual(["--regexp", "a.b(c)*", "--regexp", "export", SRC]);
	});

	test("glob passes one --glob per value before the root", () => {
		const args = buildArgs({ ...base, globs: ["!tests/**"] });
		expect(args.filter((a) => a === "--glob")).toHaveLength(1);
		expect(args[args.indexOf("--glob") + 1]).toBe("!tests/**");
		expect(args[args.length - 1]).toBe(SRC);
		const many = buildArgs({ ...base, globs: ["!tests/**", "src/**"] });
		expect(many.filter((a) => a === "--glob")).toHaveLength(2);
		expect(many[many.indexOf("--glob") + 1]).toBe("!tests/**");
		expect(many[many.lastIndexOf("--glob") + 1]).toBe("src/**");
	});
});

describe("eval-rg: relative paths", () => {
	test("match lines are relative to root", async () => {
		const stdout = [`${SRC}/src/x.ts:12:one`, `${SRC}/tests/y.ts:3:two`].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC });
		const body = firstText(result).split("\n").slice(3);
		expect(body).toEqual(["src/x.ts:12:one", "tests/y.ts:3:two"]);
	});

	test("context lines are relative to root", async () => {
		const stdout = [`${SRC}/src/f.ts:9- before`, `${SRC}/src/f.ts:10: hit`, `${SRC}/src/f.ts:11- after`].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "hit", root: SRC, around: 1 });
		const body = firstText(result).split("\n").slice(2);
		expect(body).toEqual(["src/f.ts:9- before", "src/f.ts:10: hit", "src/f.ts:11- after"]);
	});

	test("count output, files list and summary ranking are relative to root", async () => {
		const { runner } = fakeRunner(`${SRC}/src/a.ts:3\n${SRC}/src/b.ts:1`);
		const countResult = await execute({ run: runner }, { pattern: "x", root: SRC, count_only: true });
		const countLines = firstText(countResult).split("\n").slice(1);
		expect(countLines).toEqual(["src/a.ts: 3", "src/b.ts: 1"]);

		const { runner: r2 } = fakeRunner(`${SRC}/src/a.ts\n${SRC}/src/b.ts`);
		const filesResult = await execute({ run: r2 }, { pattern: "x", root: SRC, files: true });
		expect(firstText(filesResult).split("\n").slice(1)).toEqual(["src/a.ts", "src/b.ts"]);
		expect(summaryOf(filesResult).next).toBe("read src/a.ts");
	});

	test("next read target and per-file ranking are relative; non-path text untouched", async () => {
		const stdout = [`${SRC}/src/a.ts:1:hit`, `${SRC}/src/a.ts:2:hit`, `${SRC}/src/b.ts:5:hit`].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "hit", root: SRC });
		const lines = firstText(result).split("\n");
		expect(lines[1]).toBe("src/a.ts: 2");
		expect(lines[2]).toBe("src/b.ts: 1");
		expect(summaryOf(result).next).toBe("read src/a.ts:1");
		// content that merely contains the root path stays intact
		const withRootContent = [`${SRC}/src/a.ts:1:see ${SRC}/docs/x.md`].join("\n");
		const { runner: r2 } = fakeRunner(withRootContent);
		const r2Result = await execute({ run: r2 }, { pattern: "hit", root: SRC });
		expect(firstText(r2Result).split("\n").slice(2)).toEqual([`src/a.ts:1:see ${SRC}/docs/x.md`]);
	});
});

describe("eval-rg: glob parameter", () => {
	test("glob string passes one --glob", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC, glob: "!tests/**" });
		expect(captured[0]?.args.filter((a) => a === "--glob")).toHaveLength(1);
		expect(captured[0]?.args[captured[0].args.indexOf("--glob") + 1]).toBe("!tests/**");
	});

	test("glob array passes one --glob per entry in order", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC, glob: ["!tests/**", "!vendor/**", "!docs/**"] });
		const args = captured[0]?.args ?? [];
		const globs = args.filter((a, i) => a === "--glob" ? true : args[i - 1] === "--glob");
		expect(globs).toEqual(["--glob", "!tests/**", "--glob", "!vendor/**", "--glob", "!docs/**"]);
	});
});

describe("eval-rg: unknown parameters", () => {
	test("unknown top-level keys are refused with valid keys listed", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, bogus: 1 });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: unknown parameter "bogus"/u);
		expect(firstText(result)).toMatch(/Call: /u);
		expect(firstText(result)).toContain('"root"');
	});
});

describe("eval-rg: per-file summary", () => {
	test("summary lists file counts before the matches", async () => {
		const stdout = ["a.ts:1:one", "a.ts:2:two", "b.ts:3:three", "b.ts:4:four", "b.ts:5:five"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC });
		const lines = firstText(result).split("\n");
		const summary = JSON.parse(lines[0]) as { files: number };
		expect(summary.files).toBe(2);
		expect(lines[1]).toBe("b.ts: 3"); // sorted by count descending
		expect(lines[2]).toBe("a.ts: 2");
		expect(lines[3]).toBe("a.ts:1:one");
	});

	test("at most 20 files, then and N more files", async () => {
		const stdout = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, "0")}.ts:1:hit`).join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, limit: 5 });
		const lines = firstText(result).split("\n");
		const summary = JSON.parse(lines[0]) as { files: number };
		expect(summary.files).toBe(25);
		const counts = lines.slice(1, 21);
		expect(counts).toHaveLength(20);
		expect(counts[19]).toBe("f19.ts: 1");
		expect(lines[21]).toBe("and 5 more files");
		expect(lines[22]).toBe("f00.ts:1:hit");
	});

	test("summary_only returns only the summary", async () => {
		const stdout = ["a.ts:1:one", "b.ts:2:two"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, summary_only: true });
		const lines = firstText(result).split("\n");
		expect(JSON.parse(lines[0])).toMatchObject({ matches: 2, files: 2 });
		expect(lines).toHaveLength(3);
		expect(lines[1]).toBe("a.ts: 1");
		expect(lines[2]).toBe("b.ts: 1");
		expect(firstText(result)).not.toContain("one");
	});

	test("summary_only with no matches yields the summary alone", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, summary_only: true });
		const lines = firstText(result).split("\n");
		expect(JSON.parse(lines[0])).toMatchObject({ matches: 0, files: 0 });
		expect(lines).toHaveLength(1);
	});

	test("files mode has no per-file summary", async () => {
		const { runner } = fakeRunner("a.ts\nb.ts");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, files: true });
		const lines = firstText(result).split("\n");
		expect(JSON.parse(lines[0])).toMatchObject({ files: 0 });
		expect(lines[1]).toBe("a.ts");
	});
});

describe("eval-rg: paging", () => {
	test("skip shifts the page and sets more", async () => {
		const lines = Array.from({ length: 8 }, (_, i) => `${SRC}/f.ts:${i + 1}:line`);
		const { runner, captured } = fakeRunner(lines.join("\n") + "\n");
		const result = await execute({ run: runner }, { pattern: "line", root: SRC, limit: 3, skip: 2 });
		const summary = summaryOf(result);
		expect(summary).toMatchObject({ matches: 8, shown: 3, skipped: 2, more: true, code: 0 });
		const body = firstText(result).split("\n").slice(2); // one summary line for f.ts precedes the matches
		expect(body[0]).toBe("f.ts:3:line");
		expect(body).toHaveLength(3);
		expect(captured[0]?.args[captured[0].args.indexOf("--max-count") + 1]).toBe("20");
	});

	test("no more beyond the page", async () => {
		const { runner } = fakeRunner("a\nb\n");
		const result = await execute({ run: runner }, { pattern: ".", root: SRC, limit: 20 });
		const summary = summaryOf(result);
		expect(summary).toMatchObject({ matches: 2, more: false });
		expect(summary).not.toHaveProperty("next_page");
		expect(summary.tokens_saved).toBe(0);
	});

	test("next_page is set when matches were cut and page continues from it", async () => {
		const lines = Array.from({ length: 8 }, (_, i) => `f.ts:${i + 1}:line`);
		const { runner } = fakeRunner(lines.join("\n") + "\n");
		const first = await execute({ run: runner }, { pattern: "line", root: SRC, limit: 3 });
		const summary = summaryOf(first);
		expect(summary).toMatchObject({ matches: 8, shown: 3, more: true, next_page: 3 });
		const omitted = lines.slice(3).join("\n");
		expect(summary.tokens_saved).toBe(Math.ceil(omitted.length / 4));

		const rest = await execute({ run: runner }, { pattern: "line", root: SRC, limit: 3, page: 3 });
		const restSummary = summaryOf(rest);
		expect(restSummary).toMatchObject({ matches: 8, shown: 3, skipped: 3, more: true, next_page: 6 });
		const restBody = firstText(rest).split("\n");
		expect(restBody[restBody.length - 3]).toBe("f.ts:4:line");

		const last = await execute({ run: runner }, { pattern: "line", root: SRC, limit: 3, page: 6 });
		const lastSummary = summaryOf(last);
		expect(lastSummary).toMatchObject({ matches: 8, shown: 2, more: false });
		expect(lastSummary).not.toHaveProperty("next_page");
	});

	test("limit is clamped to 1..500", async () => {
		const lines = Array.from({ length: 600 }, (_, i) => `f.ts:${i + 1}:x`);
		const { runner } = fakeRunner(lines.join("\n"));
		const big = await execute({ run: runner }, { pattern: "x", root: SRC, limit: 10000 });
		expect(summaryOf(big)).toMatchObject({ shown: 500, more: true, next_page: 500 });
		const small = await execute({ run: runner }, { pattern: "x", root: SRC, limit: 0 });
		expect(summaryOf(small)).toMatchObject({ shown: 1, more: true });
	});

	test("per_file caps matches per file and is clamped to 1..500", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC, per_file: 7 });
		expect(captured[0]?.args[captured[0].args.indexOf("--max-count") + 1]).toBe("7");
		const { runner: r2, captured: c2 } = fakeRunner("");
		await execute({ run: r2 }, { pattern: "x", root: SRC, per_file: 0 });
		expect(c2[0]?.args[c2[0].args.indexOf("--max-count") + 1]).toBe("1");
		const { runner: r3, captured: c3 } = fakeRunner("");
		await execute({ run: r3 }, { pattern: "x", root: SRC, per_file: 9999 });
		expect(c3[0]?.args[c3[0].args.indexOf("--max-count") + 1]).toBe("500");
	});

	test("per_file ranks files by count in the summary", async () => {
		const stdout = ["a.ts:1:one", "a.ts:2:two", "a.ts:3:three", "b.ts:4:four"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, per_file: 1 });
		const lines = firstText(result).split("\n");
		expect(lines[1]).toBe("a.ts: 3");
		expect(lines[2]).toBe("b.ts: 1");
	});
});

describe("eval-rg: context lines", () => {
	test("around 0 adds no --context", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC });
		expect(captured[0]?.args).not.toContain("--context");
	});

	test("around shows context lines with their absolute line numbers", async () => {
		const stdout = ["src/f.ts:9- before", "src/f.ts:10: hit", "src/f.ts:11- after"].join("\n");
		const { runner, captured } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "hit", root: SRC, around: 1, limit: 10 });
		expect(captured[0]?.args[captured[0].args.indexOf("--context") + 1]).toBe("1");
		const lines = firstText(result).split("\n");
		// one "file: count" summary line precedes the body
		expect(lines[1]).toBe("src/f.ts: 1");
		expect(lines[2]).toBe("src/f.ts:9- before");
		expect(lines[3]).toBe("src/f.ts:10: hit");
		expect(lines[4]).toBe("src/f.ts:11- after");
		const summary = JSON.parse(lines[0]) as { matches: number; shown: number; files: number };
		expect(summary.matches).toBe(1);
		expect(summary.shown).toBe(3);
	});

	test("context lines do not inflate per-file match counts", async () => {
		const stdout = ["b.ts:1- ctx", "a.ts:2: hit", "b.ts:3- ctx"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "hit", root: SRC, around: 1 });
		const lines = firstText(result).split("\n");
		expect(lines[1]).toBe("a.ts: 1");
		// b.ts has only context lines, so it has no summary entry; the body follows
		expect(lines[2]).toBe("b.ts:1- ctx");
	});

	test("negative around is clamped to 0", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC, around: -4 });
		expect(captured[0]?.args).not.toContain("--context");
	});
});

describe("eval-rg: count_only", () => {
	test("count_only reports per-file counts and the total with no lines", async () => {
		const stdout = ["a.ts:3", "b.ts:1"].join("\n");
		const { runner, captured } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, count_only: true });
		expect(captured[0]?.args).toContain("--count");
		const lines = firstText(result).split("\n");
		const summary = JSON.parse(lines[0]) as Record<string, unknown>;
		expect(summary).toMatchObject({ matches: 4, shown: 0, more: false, files: 2, code: 0 });
		expect(summary.tokens_saved).toBe(0);
		expect(lines[1]).toBe("a.ts: 3");
		expect(lines[2]).toBe("b.ts: 1");
		expect(lines).toHaveLength(3);
		expect(firstText(result)).not.toContain(": hit");
	});

	test("count_only ranks files by count and names the top file in next", async () => {
		const stdout = ["b.ts:5", "a.ts:9"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, count_only: true });
		const lines = firstText(result).split("\n");
		expect(lines[1]).toBe("a.ts: 9");
		expect(lines[2]).toBe("b.ts: 5");
		const summary = JSON.parse(lines[0]) as { next?: string };
		expect(summary.next).toBe("read a.ts");
	});

	test("count_only with more than 20 files caps the list and counts tokens_saved", async () => {
		const stdout = Array.from({ length: 25 }, (_, i) => `f${String(i).padStart(2, "0")}.ts:2`).join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, count_only: true });
		const lines = firstText(result).split("\n");
		expect(lines.slice(1, 21)).toHaveLength(20);
		expect(lines[21]).toBe("and 5 more files");
		const hidden = Array.from({ length: 5 }, (_, i) => `f${String(20 + i).padStart(2, "0")}.ts: 2`).join("\n");
		const summary = JSON.parse(lines[0]) as { tokens_saved: number };
		expect(summary.tokens_saved).toBe(Math.ceil(hidden.length / 4));
	});

	test("count_only with no matches yields the total 0", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, count_only: true });
		const lines = firstText(result).split("\n");
		expect(JSON.parse(lines[0])).toMatchObject({ matches: 0, files: 0 });
		expect(lines).toHaveLength(1);
	});
});

describe("eval-rg: patterns", () => {
	test("several patterns run in one scan with one --regexp each", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "unused", root: SRC, patterns: ["alpha", "beta"] });
		const args = captured[0]?.args ?? [];
		expect(args.filter((a) => a === "--regexp")).toHaveLength(2);
		expect(args[args.indexOf("--regexp") + 1]).toBe("alpha");
	});

	test("the meta line reports counts per pattern", async () => {
		const stdout = ["a.ts:1:alpha here", "a.ts:2:beta there", "b.ts:3:alpha and beta"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "unused", root: SRC, patterns: ["alpha", "beta"] });
		const summary = summaryOf(result);
		expect(summary.patterns).toEqual({ alpha: 2, beta: 2 });
	});

	test("pattern counts respect regex mode when fixed is false", async () => {
		const stdout = ["a.ts:1:foo123", "a.ts:2:bar"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "unused", root: SRC, patterns: ["foo\\d+"], fixed: false });
		expect(summaryOf(result).patterns).toEqual({ "foo\\d+": 1 });
	});

	test("regex metacharacters in patterns count literally in fixed mode", async () => {
		const stdout = ["a.ts:1:a.b(c)* here", "a.ts:2:abc here"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "unused", root: SRC, patterns: ["a.b(c)*"] });
		expect(summaryOf(result).patterns).toEqual({ "a.b(c)*": 1 });
	});

	test("an empty pattern among patterns is refused", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, patterns: ["a", "  "] });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: every entry in patterns must be a non-empty string\. Call: /u);
	});

	test("an empty patterns array is refused", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, patterns: [] });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED ARGS: every entry in patterns must be a non-empty string\. Call: /u);
	});
});

describe("eval-rg: next ready call", () => {
	test("a cut page names the next page in next", async () => {
		const lines = Array.from({ length: 8 }, (_, i) => `f.ts:${i + 1}:line`);
		const { runner } = fakeRunner(lines.join("\n") + "\n");
		const result = await execute({ run: runner }, { pattern: "line", root: SRC, limit: 3 });
		const summary = summaryOf(result);
		expect(summary.next).toBe(`eval-rg -j '{"patterns": ["line"], "root": "${SRC}", "page": 3}'`);
	});

	test("an uncut result names the first file at its first match", async () => {
		const stdout = ["a.ts:1:first hit", "a.ts:4:another hit", "b.ts:2:hit"].join("\n");
		const { runner } = fakeRunner(stdout);
		const result = await execute({ run: runner }, { pattern: "hit", root: SRC, limit: 20 });
		expect(summaryOf(result).next).toBe("read a.ts:1");
	});

	test("no matches leaves next absent", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC });
		expect(summaryOf(result)).not.toHaveProperty("next");
	});

	test("files mode names the first listed file in next", async () => {
		const { runner } = fakeRunner("a.ts\nb.ts");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC, files: true });
		expect(summaryOf(result).next).toBe("read a.ts");
	});
});

describe("eval-rg: timeout and errors", () => {
	test("default timeout is 10000 ms", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC });
		expect(captured[0]?.options?.timeoutMs).toBe(10000);
	});

	test("timeout_s is passed in milliseconds", async () => {
		const { runner, captured } = fakeRunner("");
		await execute({ run: runner }, { pattern: "x", root: SRC, timeout_s: 2 });
		expect(captured[0]?.options?.timeoutMs).toBe(2000);
	});

	test("nonzero code still returns a summary", async () => {
		const { runner } = fakeRunner("", 1);
		const result = await execute({ run: runner }, { pattern: "x", root: SRC });
		expect(result.isError).toBeUndefined();
		expect(summaryOf(result)).toMatchObject({ code: 1 });
	});

	test("thrown run error is a HOST refusal in the fixed format", async () => {
		const runner: Runner = () => Promise.reject(new Error("boom"));
		const result = await execute({ run: runner }, { pattern: "x", root: SRC });
		expect(result.isError).toBe(true);
		expect(firstText(result)).toMatch(/^REFUSED HOST: rg could not be started: boom\. Call: eval-rg -j '\{"pattern": "x", "root": "/u);
	});

	test("every refusal line matches the fixed format", async () => {
		const cases: Array<Parameters<typeof execute>[1]> = [
			{ pattern: "", root: SRC },
			{ pattern: "x", root: "relative" },
			{ pattern: "x", root: "/" },
			{ pattern: "x", root: "/nonexistent/povodok-xyz" },
		];
		for (const params of cases) {
			const result = await execute({}, params);
			expect(result.isError).toBe(true);
			expect(firstText(result)).toMatch(REFUSED_FORMAT);
		}
	});

	test("summary_only carries tokens_saved and next_page too", async () => {
		const lines = Array.from({ length: 5 }, (_, i) => `f.ts:${i + 1}:hit`);
		const { runner } = fakeRunner(lines.join("\n"));
		const result = await execute({ run: runner }, { pattern: "hit", root: SRC, limit: 2, summary_only: true });
		const summary = summaryOf(result);
		expect(summary).toMatchObject({ shown: 2, more: true, next_page: 2, tokens_saved: Math.ceil(lines.slice(2).join("\n").length / 4) });
	});

	test("empty stdout yields zero matches", async () => {
		const { runner } = fakeRunner("");
		const result = await execute({ run: runner }, { pattern: "x", root: SRC });
		expect(summaryOf(result)).toMatchObject({ matches: 0, shown: 0, more: false });
		expect(firstText(result).split("\n")).toHaveLength(2);
	});
});

describe("eval-rg: validation helper", () => {
	test("validateParams accepts a good request", () => {
		expect(validateParams("export", SRC)).toBeNull();
	});
});

describe("eval-rg: real search on src", () => {
	test("one real rg run on the src directory", async () => {
		const result = await execute({ run }, { pattern: "export function", root: SRC, limit: 5 });
		expect(result.isError).toBeUndefined();
		const summary = summaryOf(result);
		expect(summary.code).toBe(0);
		expect(Number(summary.matches)).toBeGreaterThan(0);
		const matchLines = firstText(result).split("\n").slice(1).filter((line) => /^\S+:\d+:/u.test(line));
		expect(matchLines.length).toBeLessThanOrEqual(5);
		expect(matchLines.every((line) => !line.startsWith("/") && !line.startsWith(SRC))).toBe(true);
	}, 20000);
});

describe("eval-rg: registration", () => {
	test("registers eval-rg with a Russian description", () => {
		const api = makeApi();
		register(api, {});
		expect(api.lastTool().name).toBe("eval-rg");
		expect(api.lastTool().description.length).toBeGreaterThan(10);
		expect(textResult("x").content[0]?.type).toBe("text");
	});
});

describe("eval-rg: totals the model can trust", () => {
	/** Answers a search and, when rg counts, the count lines; every launch is kept. */
	function counting(called: (args: string[]) => string): { runner: Runner; captured: Captured[] } {
		const captured: Captured[] = [];
		const runner: Runner = (program, args, options) => {
			captured.push({ program, args, options });
			return Promise.resolve({ code: 0, stdout: called(args), stderr: "", ms: 1, truncated: false, command: program } as RunResult);
		};
		return { runner, captured };
	}

	test("count_only of a file as the root reads the bare number rg prints", async () => {
		const file = join(SRC, "defaults.ts");
		const { runner } = counting(() => "84\n");
		const result = await execute({ run: runner }, { pattern: "ERROR", root: file, count_only: true });
		const summary = summaryOf(result);
		expect([summary.matches, summary.files]).toEqual([84, 1]);
		expect(firstText(result)).toContain(`${file}: 84`);
	});

	test("a file cut by per_file gets its exact total from one count, and the next call asks for a larger per_file", async () => {
		const lines = Array.from({ length: 20 }, (_value, i) => `app.ts:${i + 1}: ERROR x`).join("\n");
		const { runner, captured } = counting((args) => (args.includes("--count") ? "app.log: 84\n" : `${lines}\n`));
		const result = await execute({ run: runner }, { pattern: "ERROR", root: SRC });
		const summary = summaryOf(result);
		expect([summary.matches, summary.shown, summary.more]).toEqual([84, 20, true]);
		expect(String(summary.next)).toContain('"per_file": 84');
		expect(captured).toHaveLength(2);
		expect(captured[1]?.args).toContain("--count");
	});

	test("a file as the root counts its own lines, and the cut file gets its bare count", async () => {
		const file = join(SRC, "defaults.ts");
		const lines = Array.from({ length: 20 }, (_value, i) => `${i + 1}: ERROR x`).join("\n");
		const { runner, captured } = counting((args) => (args.includes("--count") ? "84\n" : `${lines}\n`));
		const summary = summaryOf(await execute({ run: runner }, { pattern: "ERROR", root: file }));
		expect([summary.matches, summary.files, summary.more, captured.length]).toEqual([84, 1, true, 2]);
	});

	test("a file under per_file costs no second search", async () => {
		const { runner, captured } = counting(() => "a.ts:3: ERROR x\n");
		const summary = summaryOf(await execute({ run: runner }, { pattern: "ERROR", root: SRC }));
		expect([summary.matches, summary.more, captured.length]).toEqual([1, false, 1]);
	});
});
