/** Tests for eval-run, the command tool shadowing `bash`. Contract MVP 6.1. All externals are substituted. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSandbox } from "../src/sandbox";
import { textOf as textAt } from "./helpers";
import { executeCommand, normalizeToolCall, register, type RunDeps } from "../extension/tools/run";
import { getJob, proxyTools, type Api, type RunResult, type Runner, type ToolContext, type ToolResult } from "../extension/runtime";
import type { Verdict } from "../src/contract";

/** Text of the first content block of a result; image blocks have none. */
function textOf(result: ToolResult): string {
	const block = result.content[0];
	return block?.type === "text" ? block.text : "";
}

const ctx: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } };
const ctxInvoke: ToolContext = {
	cwd: "/tmp/work",
	sessionManager: { getSessionId: () => "s1" },
	invokeTool: async (params) => ({ content: [{ type: "text", text: `invoked:${params["command"]}` }] }),
};

function verdict(windows = 1): Verdict {
	return {
		profile: "full",
		budget: { threads: 4, cpuPct: 200, ramMb: 2048, nice: 5, gpu: false, windows, headlessOnly: windows === 0 },
		presence: { userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: false, signals: [] },
		load: { cores: 8, load1: 0.5, busyCores: 1, cpuBusyPct: 12, memTotalMb: 32000, memAvailMb: 16000, gpuUtilPct: null },
		rivals: [],
		overlaps: [],
		reasons: [],
		generatedAt: 0,
		ttlMs: 1000,
	};
}

function result(code: number | null, stdout: string, stderr = "", ms = 10): RunResult {
	return { code, stdout, stderr, ms, truncated: false, command: "sh -c x" };
}

interface Captured {
	program: string;
	args: string[];
	options: RunOptionsShaped;
}
interface RunOptionsShaped {
	cwd?: string;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
	nice?: number;
}

/** Runner that records every launch and answers `ok`. */
function recording(runner?: (c: Captured, call: number) => RunResult): { run: Runner; calls: Captured[] } {
	const calls: Captured[] = [];
	const run: Runner = async (program, args, options = {}) => {
		const shaped: RunOptionsShaped = { cwd: options.cwd, env: options.env as Record<string, string | undefined>, timeoutMs: options.timeoutMs, nice: options.nice };
		calls.push({ program, args, options: shaped });
		return runner ? runner(calls[calls.length - 1], calls.length - 1) : result(0, "ok\n");
	};
	return { run, calls };
}

function deps(run: Runner, extra: Partial<RunDeps> = {}): RunDeps {
	return { run, verdict: () => verdict(), ...extra };
}

function mkApi() {
	const tools: Array<Record<string, unknown>> = [];
	const chain = {
		optional: () => chain,
		describe: () => chain,
		min: () => chain,
		max: () => chain,
		int: () => chain,
	};
	const api = {
		zod: {
			object: (shape: Record<string, unknown>) => ({ shape }),
			string: () => chain,
			number: () => chain,
			boolean: () => chain,
			enum: () => chain,
		},
		on: () => undefined,
		registerTool: (tool: Record<string, unknown>) => tools.push(tool),
		getAllTools: () => [],
	} as unknown as Api;
	return { api, tools };
}

describe("register", () => {
	test("registers bash with label eval-run, strict, and joins proxyTools", () => {
		const { api, tools } = mkApi();
		register(api);
		expect(tools).toHaveLength(1);
		const tool = tools[0] as { name: string; label: string; strict?: boolean };
		expect(tool.name).toBe("bash");
		expect(tool.label).toBe("eval-run");
		expect(tool.strict).toBe(true);
		expect(proxyTools.has("bash")).toBe(true);
	});
});

describe("input validation", () => {
	test("empty command returns the corrected call", async () => {
		const { run } = recording();
		const out = await executeCommand({ command: "   " }, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain('{"command":"');
	});

	test("missing command returns the corrected call", async () => {
		const { run } = recording();
		const out = await executeCommand({}, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain('{"command":');
	});

	test("unparseable timeout_s returns the corrected call", async () => {
		const { run } = recording();
		const out = await executeCommand({ command: "ls", timeout_s: "abc" }, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain('{"command":');
	});
});

describe("mounted dispatch", () => {
	test("mounted command passes through ctx.invokeTool unchanged", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "lsp diagnostics" }, ctxInvoke, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBeUndefined();
		expect(textOf(out)).toBe("invoked:lsp diagnostics");
	});

	test("a host tool without the host dispatch is a function to call, and nothing runs", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "checkpoint save" }, ctx, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toMatch(/^REFUSED ARGS: checkpoint is a tool of its own in this session: call it as a function, not on a command line\. Call: checkpoint$/);
	});

	test("a mounted command inside a compound line is refused with the bare call", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "lsp foo && echo hi" }, ctxInvoke, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toMatch(/^REFUSED ARGS: lsp is called on a command line of its own/);
		expect(textOf(out)).toContain("Call: lsp foo");
	});
});

describe("routing to owner tools", () => {
	const owners = new Set(["eval-docker", "eval-net", "eval-rg"]);

	test("docker ps is REFUSED ROUTE with the ready call of eval-docker and nothing runs", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "docker ps -a" }, ctx, deps(run, { mounted: owners }));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toBe('REFUSED ROUTE: docker belongs to eval-docker; the command was not run. Call: eval-docker -j \'{"op":"ps"}\'');
	});

	test("a routed command runs in eval-run when its owner tool is not mounted", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "docker ps" }, ctx, deps(run, { mounted: new Set() }));
		expect(calls).toHaveLength(1);
		expect(out.isError).toBeUndefined();
	});

	test("free work still runs: a file search, another container engine, a piped grep", async () => {
		for (const command of ["grep -n foo file.ts", "podman ps", "cat list.txt | grep -r foo ."]) {
			const { run, calls } = recording();
			const out = await executeCommand({ command }, ctx, deps(run, { mounted: owners }));
			expect(textOf(out)).not.toContain("REFUSED ROUTE");
			expect(calls).toHaveLength(1);
		}
	});
});

describe("policy refusals", () => {
	test("pkill -f firefox is one REFUSED POLICY line with its alternative as the ready call", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "pkill -f firefox" }, ctx, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toMatch(/^REFUSED POLICY: .+\. Call: .+/);
		expect(textOf(out)).toContain("pgrep");
	});

	test("every refusal line matches the fixed format", async () => {
		const { run } = recording();
		// A session of its own: no stored page window of an earlier test can answer page 5.
		const alone: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "refusal-format" } };
		const cases = [
			await executeCommand({ command: "   " }, alone, deps(run)),
			await executeCommand({ command: "kill -9 4242" }, alone, deps(run)),
			await executeCommand({ command: "chromium --dump-dom about:blank", headless: false }, alone, { run, verdict: () => verdict(0) }),
			await executeCommand({ job: "job-999" }, alone, deps(run)),
			await executeCommand({ command: "checkpoint save" }, alone, deps(run)),
			await executeCommand({ command: "ls", page: -1 }, alone, deps(run)),
			await executeCommand({ command: "ls", page: 5 }, alone, deps(run)),
		];
		for (const out of cases) {
			expect(out.isError).toBe(true);
			expect(textOf(out)).toMatch(/^REFUSED (POLICY|ARGS|STATE|LIMIT|NET|HOST|INTERNAL): /);
			expect(textOf(out)).toContain(". Call: ");
		}
	});

	test("xdg-open is refused", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "xdg-open https://example.com" }, ctx, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
	});
});

describe("window budget", () => {
	test("GUI command with windows 0 is refused naming eval-headless and eval-gui", async () => {
		const { run, calls } = recording();
		const d = { run, verdict: () => verdict(0) };
		const out = await executeCommand({ command: "chromium --dump-dom about:blank" }, ctx, d);
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("eval-headless");
		expect(textOf(out)).toContain("eval-gui");
	});

	test("explicit headless false does not bypass a zero window budget", async () => {
		const { run, calls } = recording();
		const d = { run, verdict: () => verdict(0) };
		const out = await executeCommand({ command: "chromium --dump-dom about:blank", headless: false }, ctx, d);
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
	});
});

describe("limits and launch", () => {
	test("make -j8 in class build under full profile reaches the runner with -j2 through a scope", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "make -j8" }, ctx, deps(run));
		expect(out.isError).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(calls[0].program).toBe("systemd-run");
		const line = calls[0].args.join(" ");
		expect(line).toContain("make -j2");
		expect(line).toContain("TasksMax=32");
		expect(line).toContain("MemoryMax=");
		const status = JSON.parse(textOf(out).split("\n")[0] ?? "{}") as { class: string; limits: { threads: number } };
		expect(status.class).toBe("build");
		expect(status.limits.threads).toBe(2);
	});

	test("ls -la reaches the runner through sh without systemd-run", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "ls -la" }, ctx, deps(run));
		expect(out.isError).toBeUndefined();
		expect(calls).toHaveLength(1);
		expect(calls[0].program).toBe("sh");
		expect(calls[0].args[0]).toBe("-c");
		expect(calls[0].args[1]).toContain("ls -la");
		expect(calls[0].program).not.toBe("systemd-run");
	});

	test("timeout_s as string 20s gives 20000 ms", async () => {
		const { run, calls } = recording();
		await executeCommand({ command: "ls", timeout_s: "20s" }, ctx, deps(run));
		expect(calls[0].options.timeoutMs).toBe(20000);
	});

	test("output is one JSON status line with tokens_saved, then the command body", async () => {
		const { run } = recording((_c, i) => (i === 0 ? result(0, "alpha\n", "warn\n", 42) : result(0, "")));
		const out = await executeCommand({ command: "echo alpha" }, ctx, deps(run));
		const lines = textOf(out).split("\n");
		const status = JSON.parse(lines[0] ?? "{}") as { code: number; ms: number; class: string; truncated: boolean; headless: boolean; limits: Record<string, number> };
		expect(status.code).toBe(0);
		expect(status.ms).toBe(42);
		expect(status.class).toBe("light");
		expect(status.truncated).toBe(false);
		expect(status.headless).toBe(true);
		expect(status.limits.cpuQuotaPct).toBeGreaterThan(0);
		expect(lines.slice(1).join("\n")).toContain("alpha");
		expect(textOf(out)).toContain("warn");
	});
});

describe("background jobs", () => {
	test("background true returns a job id and a later job call returns the output", async () => {
		let launched = 0;
		const { run } = recording(() => {
			launched += 1;
			return result(0, `done-${launched}\n`);
		});
		// The background launch goes through the runtime job store, so it needs a real cwd.
		const started = await executeCommand({ command: "echo hi", background: true, cwd: "/tmp" }, ctx, deps(run));
		expect(started.isError).toBeUndefined();
		const first = JSON.parse(textOf(started)) as { job: string; class: string };
		expect(first.job).toMatch(/^job-/);
		expect(first.class).toBe("light");
		const fetched = await executeCommand({ job: first.job }, ctx, deps(run));
		expect(fetched.isError).toBeUndefined();
		expect(textOf(fetched)).toContain("hi");
	});

	test("unknown job id is refused naming it", async () => {
		const { run } = recording();
		const out = await executeCommand({ job: "job-999" }, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("job-999");
	});
});

describe("cwd and environment", () => {
	test("cd /tmp updates the session cwd and the next command runs there", async () => {
		const { run, calls } = recording();
		const cdCtx: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "cd-sess" } };
		const moved = await executeCommand({ command: "cd /tmp" }, cdCtx, deps(run));
		expect(JSON.parse(textOf(moved))).toEqual({ cwd: "/tmp" });
		await executeCommand({ command: "pwd" }, cdCtx, deps(run));
		expect(calls[calls.length - 1]?.options.cwd).toBe("/tmp");
	});

	test("cwd parameter expands ~ and reaches the runner", async () => {
		const { run, calls } = recording();
		await executeCommand({ command: "pwd", cwd: "~" }, ctx, deps(run));
		expect(calls[0].options.cwd).toBe(process.env.HOME);
	});

	test("headless env has no DISPLAY and TMPDIR inside the sandbox", async () => {
		const { run, calls } = recording();
		await executeCommand({ command: "env" }, ctx, deps(run));
		const env = calls[0].options.env ?? {};
		expect(env["DISPLAY"]).toBeUndefined();
		expect(env["WAYLAND_DISPLAY"]).toBeUndefined();
		expect(env["TMPDIR"]).toContain("/tmp/omp-sandbox");
	});
});

describe("output economy", () => {
	test("1000 identical lines collapse to one with the count and savedLines", async () => {
		const { run } = recording(() => result(0, `${"line\n".repeat(999)}line`));
		const answer = await executeCommand({ command: "gen" }, ctx, deps(run));
		const body = answer.content[0].type === "text" ? textAt(answer, 0) : "";
		const [statusLine, ...rest] = body.split("\n");
		const status = JSON.parse(statusLine) as { savedLines: number };
		expect(status.savedLines).toBe(999);
		expect(rest.join("\n")).toBe("line (x1000)");
	});
	test("repeated warnings inside distinct output keep their order and savedLines is 0", async () => {
		const lines = Array.from({ length: 300 }, (_, i) => `step ${i}`);
		lines.splice(100, 0, "warning: slow");
		lines.splice(250, 0, "warning: slow");
		const { run } = recording(() => result(0, lines.join("\n")));
		const answer = await executeCommand({ command: "gen" }, ctx, deps(run));
		const body = answer.content[0].type === "text" ? textAt(answer, 0) : "";
		const [statusLine, ...rest] = body.split("\n");
		const status = JSON.parse(statusLine) as { savedLines: number };
		expect(status.savedLines).toBe(0);
		expect(rest.join("\n")).toBe(lines.join("\n"));
	});
	test("a single JSON document stays intact", async () => {
		const doc = JSON.stringify({ items: [1, 1, 1], note: "same" }, null, 1);
		const { run } = recording(() => result(0, doc));
		const answer = await executeCommand({ command: "gen" }, ctx, deps(run));
		const body = answer.content[0].type === "text" ? textAt(answer, 0) : "";
		const [statusLine, ...rest] = body.split("\n");
		const status = JSON.parse(statusLine) as { savedLines: number };
		expect(status.savedLines).toBe(0);
		expect(rest.join("\n")).toBe(doc);
	});
	test("a single line longer than the budget is windowed with a marker", async () => {
		const { run } = recording(() => result(0, "x".repeat(7000)));
		const answer = await executeCommand({ command: "gen" }, ctx, deps(run));
		const body = answer.content[0].type === "text" ? textAt(answer, 0) : "";
		const [statusLine, ...rest] = body.split("\n");
		const status = JSON.parse(statusLine) as { truncated: boolean };
		expect(status.truncated).toBe(true);
		const window = rest.join("\n");
		const marker = "... 1 lines omitted ...";
		// head 2400 + tail 3600 exactly, plus the two newlines around the marker line
		expect(window.length).toBe(2400 + 3600 + marker.length + 2);
		expect(window).toContain(`\n${marker}\n`);
	});

});

describe("head-plus-tail window paging", () => {
	/** 100-character lines; 6000 characters per 60 lines, so boundaries land on lines. */
	const longBody = Array.from({ length: 200 }, (_, i) => `L${String(i).padStart(3, "0")}` + "a".repeat(96)).join("\n");

	function parse(answer: { content: Array<{ type: string; text?: string }> }) {
		const body = answer.content[0]?.type === "text" ? (textAt(answer, 0) ?? "") : "";
		const [statusRaw, ...rest] = body.split("\n");
		return { status: JSON.parse(statusRaw ?? "{}") as Record<string, unknown>, rest: rest.join("\n") };
	}

	test("cut output keeps head 40 percent and tail 60 percent with the marker, next_page, and exact tokens_saved", async () => {
		const { run } = recording(() => result(0, longBody));
		const answer = await executeCommand({ command: "gen" }, ctx, deps(run));
		const { status, rest } = parse(answer);
		const markerIndex = rest.indexOf("\n... ");
		const head = rest.slice(0, markerIndex);
		const marker = rest.slice(markerIndex + 1, rest.indexOf("\n", markerIndex + 1));
		const tail = rest.slice(rest.indexOf("\n", markerIndex + 1) + 1);
		// 100-character lines with a 101-character stride: the head cut lands on the
		// last full line inside the first 2400 bytes, the tail cut on the first full
		// line inside the last 3600 bytes.
		const headEnd = longBody.lastIndexOf("\n", 2399) + 1;
		const tailStart = longBody.indexOf("\n", longBody.length - 3600) + 1;
		expect(status["truncated"]).toBe(true);
		expect(status["next_page"]).toBe(headEnd);
		expect(head).toBe(longBody.slice(0, headEnd).replace(/\n$/, ""));
		expect(tail).toBe(longBody.slice(tailStart));
		expect(head.length).toBeLessThanOrEqual(2400);
		expect(tail.length).toBeLessThanOrEqual(3600);
		expect(head.length + tail.length).toBeLessThanOrEqual(6000);
		expect(marker).toBe(`... ${longBody.slice(headEnd, tailStart).split("\n").length} lines omitted ...`);
		expect(status["tokens_saved"]).toBe(Math.ceil((tailStart - headEnd) / 4));
	});

	test("uncut output has no next_page and zero tokens_saved", async () => {
		const { run } = recording(() => result(0, "small\n"));
		const { status, rest } = parse(await executeCommand({ command: "gen" }, ctx, deps(run)));
		expect(status["next_page"]).toBeUndefined();
		expect(status["tokens_saved"]).toBe(0);
		expect(rest).toBe("small");
	});

	test("page continues the stored window and the last page ends without next_page", async () => {
		const { run } = recording(() => result(0, longBody));
		const first = parse(await executeCommand({ command: "gen" }, ctx, deps(run)));
		const pages = [first.rest];
		let page = first;
		while (typeof page.status["next_page"] === "number") {
			const cursor = page.status["next_page"] as number;
			page = parse(await executeCommand({ command: "gen", page: cursor }, ctx, deps(run)));
			expect(page.status["class"]).toBe("light");
			// the final page omits nothing; every earlier page omits windowed text
			if (typeof page.status["next_page"] === "number") expect(page.status["tokens_saved"]).toBeGreaterThan(0);
			pages.push(page.rest);
		}
		expect(page.status["next_page"]).toBeUndefined();
		expect(pages.join("\n")).toContain("L050");
		expect(page.rest.endsWith(longBody.slice(-3600))).toBe(true);
	});

	test("a page cursor with no stored window is a STATE refusal", async () => {
		const { run } = recording();
		const fresh: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "no-store-sess" } };
		const out = await executeCommand({ command: "gen", page: 5 }, fresh, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toMatch(/^REFUSED STATE: /);
	});

	test("page 0 is no cursor: the command runs", async () => {
		const { run, calls } = recording();
		const fresh: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "zero-page-sess" } };
		const out = await executeCommand({ command: "gen", page: 0 }, fresh, deps(run));
		expect(out.isError).toBeUndefined();
		expect(calls.length).toBe(1);
	});
});

describe("status line shape", () => {
	test("keys keep the fixed order with signal, timed_out, cwd, headless", async () => {
		const { run } = recording();
		const out = await executeCommand({ command: "ls" }, ctx, deps(run));
		const status = JSON.parse(textOf(out).split("\n")[0] ?? "{}") as Record<string, unknown>;
		expect(Object.keys(status)).toEqual(["code", "signal", "timed_out", "ms", "class", "limits", "truncated", "savedLines", "tokens_saved", "cwd", "headless"]);
		expect(status["signal"]).toBeNull();
		expect(status["timed_out"]).toBe(false);
		expect(status["cwd"]).toBe("/tmp/work");
	});

	test("next_page sits between tokens_saved and cwd", async () => {
		const run: Runner = async () => result(0, Array.from({ length: 1500 }, (_v, i) => `line ${i}`).join("\n"));
		const out = await executeCommand({ command: "gen" }, ctx, deps(run));
		const status = JSON.parse(textOf(out).split("\n")[0] ?? "{}") as Record<string, unknown>;
		expect(Object.keys(status)).toEqual(["code", "signal", "timed_out", "ms", "class", "limits", "truncated", "savedLines", "tokens_saved", "next_page", "cwd", "headless"]);
		expect(status["next_page"]).toBeTypeOf("number");
	});
});

describe("only filters", () => {
	test("failures keeps the three failure lines and the summary out of 12000 passing lines", async () => {
		const passing = Array.from({ length: 12000 }, (_v, i) => `ok test ${i}`);
		const stdout = [
			...passing,
			"FAIL src/a.test.ts",
			"AssertionError: expected 1 to be 2",
			"Error: boom",
			"Tests: 11997 passed, 3 failed",
		].join("\n");
		const run: Runner = async () => result(1, stdout);
		const out = await executeCommand({ command: "bun test", only: "failures" }, ctx, deps(run));
		const [statusRaw, ...rest] = textOf(out).split("\n");
		const status = JSON.parse(statusRaw ?? "{}") as { only: string; failed: number; tokens_saved: number };
		const body = rest.join("\n");
		expect(status.only).toBe("failures");
		expect(status.failed).toBe(3);
		expect(body).toContain("FAIL src/a.test.ts");
		expect(body).toContain("AssertionError: expected 1 to be 2");
		expect(body).toContain("Error: boom");
		expect(body).toContain("Tests: 11997 passed, 3 failed");
		expect(body).not.toContain("ok test 1\n");
		expect(status.tokens_saved).toBeGreaterThan(0);
	});

	test("errors keeps error lines with two lines of context after each", async () => {
		const run: Runner = async () => result(1, ["start", "Error: bad thing", "at fn()", "at main()", "middle", "fatal: no input", "ctx1", "ctx2", "end"].join("\n"));
		const out = await executeCommand({ command: "app", only: "errors" }, ctx, deps(run));
		const [statusRaw, ...rest] = textOf(out).split("\n");
		const status = JSON.parse(statusRaw ?? "{}") as { only: string };
		expect(status.only).toBe("errors");
		expect(rest.join("\n").split("\n")).toEqual(["Error: bad thing", "at fn()", "at main()", "fatal: no input", "ctx1", "ctx2"]);
	});

	test("a failing test run shows its failure lines without only", async () => {
		const stdout = [
			"bun test v1.4.5",
			...Array.from({ length: 2000 }, (_v, i) => `ok tests/t${i}.test.ts > case ${i}`),
			"(fail) t03 > reads config",
			"(fail) t07 > parses empty list",
			" 2 fail\n 2000 pass",
		].join("\n");
		const run: Runner = async () => result(1, stdout);
		const out = await executeCommand({ command: "bun test" }, ctx, deps(run));
		const [statusRaw, ...rest] = textOf(out).split("\n");
		const status = JSON.parse(statusRaw ?? "{}") as { only?: string; failed?: number };
		expect(status.only).toBe("failures");
		expect(status.failed).toBe(2);
		expect(rest.join("\n")).toContain("(fail) t03 > reads config");
		expect(rest.join("\n")).not.toContain("ok tests/t1.test.ts");
	});

	test("matching keeps only the lines matching pick and needs pick", async () => {
		const run: Runner = async () => result(0, ["alpha 1", "beta 2", "alpha 3"].join("\n"));
		const out = await executeCommand({ command: "scan", only: "matching", pick: "alpha" }, ctx, deps(run));
		const rest = textOf(out).split("\n").slice(1).join("\n");
		expect(rest.split("\n")).toEqual(["alpha 1", "alpha 3"]);
		const refusedOut = await executeCommand({ command: "scan", only: "matching" }, ctx, deps(run));
		expect(textOf(refusedOut)).toMatch(/^REFUSED ARGS: /);
	});
});

describe("pick on stored output", () => {
	test("returns matching lines with numbers without re-running", async () => {
		const { run, calls } = recording(() => result(0, "alpha 1\nbeta\n"));
		await executeCommand({ command: "scan" }, ctx, deps(run));
		const out = await executeCommand({ pick: "beta" }, ctx, deps(run));
		expect(calls).toHaveLength(1);
		expect(textOf(out)).toBe('{"pick":"beta","matched":1,"tokens_saved":0}\n2: beta');
	});

	test("no stored output is a STATE refusal", async () => {
		const fresh: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "pick-no-store" } };
		const { run } = recording();
		const out = await executeCommand({ pick: "x" }, fresh, deps(run));
		expect(textOf(out)).toMatch(/^REFUSED STATE: /);
	});
});

describe("delta between two runs", () => {
	test("returns only changed lines prefixed plus and minus with the delta counts", async () => {
		const outputs = ["a\nb\nc\n", "a\nB\nc\nd\n"];
		let call = 0;
		const run: Runner = async () => result(0, outputs[Math.min(call++, outputs.length - 1)] ?? "");
		const first = await executeCommand({ command: "gen", delta: true }, ctx, deps(run));
		const firstStatus = JSON.parse(textOf(first).split("\n")[0] ?? "{}") as { delta: { added: number; removed: number } };
		expect(firstStatus.delta).toEqual({ added: 3, removed: 0 });
		const second = await executeCommand({ command: "gen", delta: true }, ctx, deps(run));
		const [statusRaw, ...rest] = textOf(second).split("\n");
		const status = JSON.parse(statusRaw ?? "{}") as { delta: { added: number; removed: number } };
		expect(status.delta).toEqual({ added: 2, removed: 1 });
		expect(rest.join("\n").split("\n")).toEqual(["-b", "+B", "+d"]);
	});

	test("a repeated identical output has an empty delta", async () => {
		const run: Runner = async () => result(0, "same\n");
		await executeCommand({ command: "gen", delta: true }, ctx, deps(run));
		const second = await executeCommand({ command: "gen", delta: true }, ctx, deps(run));
		const status = JSON.parse(textOf(second).split("\n")[0] ?? "{}") as { delta: { added: number; removed: number } };
		expect(status.delta).toEqual({ added: 0, removed: 0 });
	});
});

describe("job list", () => {
	test("lists one running and one done job with the done tail", async () => {
		const listCtx: ToolContext = { cwd: "/tmp", sessionManager: { getSessionId: () => "job-list-sess" } };
		const { run } = recording();
		const started = await executeCommand({ command: "echo done-output", background: true, cwd: "/tmp" }, listCtx, deps(run));
		const running = await executeCommand({ command: "sleep 2", background: true, cwd: "/tmp" }, listCtx, deps(run));
		const jobId = JSON.parse(textOf(started)) as { job: string };
		await getJob(jobId.job, "job-list-sess")?.done;
		const runningId = JSON.parse(textOf(running)) as { job: string };
		const out = await executeCommand({ job: "list" }, listCtx, deps(run));
		const parsed = JSON.parse(textOf(out)) as { jobs: Array<Record<string, unknown>>; tokens_saved: number };
		expect(parsed.tokens_saved).toBeGreaterThan(0);
		const done = parsed.jobs.find((job) => job["id"] === jobId.job) as { state: string; code: number; tail: string[] };
		expect(done.state).toBe("done");
		expect(done.code).toBe(0);
		expect(done.tail).toEqual(["done-output"]);
		const active = parsed.jobs.find((job) => job["id"] === runningId.job) as { state: string; cmd: string; ms: number };
		expect(active.state).toBe("running");
		expect(active.cmd).toContain("sleep 2");
		expect(active.ms).toBeGreaterThanOrEqual(0);
	}, 10000);
});

describe("detach at the deadline", () => {
	test("on_deadline detach returns a detached job id and the tail captured so far", async () => {
		const detachCtx: ToolContext = { cwd: "/tmp", sessionManager: { getSessionId: () => "detach-sess" } };
		const { run } = recording();
		const out = await executeCommand({ command: "echo start; sleep 5", timeout_s: 1, on_deadline: "detach", cwd: "/tmp" }, detachCtx, deps(run));
		const [statusRaw, ...rest] = textOf(out).split("\n");
		const status = JSON.parse(statusRaw ?? "{}") as { detached: string; timed_out: boolean; code: number | null };
		expect(status.detached).toMatch(/^job-\d+$/);
		expect(status.timed_out).toBe(false);
		expect(status.code).toBeNull();
		expect(rest.join("\n")).toContain("start");
		const job = getJob(status.detached, "detach-sess");
		expect(job).toBeDefined();
		await job?.done;
	}, 10000);
});

describe("flag-style calls of mounted tools", () => {
	test("bare argument and flags become the JSON form", () => {
		expect(normalizeToolCall("eval-rg /home/user/project --pattern computeBudget --around 1")).toBe(
			`eval-rg -j '{"root":"/home/user/project","pattern":"computeBudget","around":1}'`,
		);
		expect(normalizeToolCall("eval-scout --fresh")).toBe(`eval-scout -j '{"fresh":true}'`);
		expect(normalizeToolCall("eval-net https://example.com --probe --timeout_ms=4000")).toBe(
			`eval-net -j '{"url":"https://example.com","probe":true,"timeout_ms":4000}'`,
		);
	});

	test("a tool without a bare key is not rewritten", () => {
		expect(normalizeToolCall("eval-gui xterm --no-screenshot --no-observe.ocr")).toBe(null);
		expect(normalizeToolCall("eval-rg /p --pattern x")).toBe(`eval-rg -j '{"root":"/p","pattern":"x"}'`);
	});

	test("the JSON form, help and unknown tools stay untouched", () => {
		expect(normalizeToolCall(`eval-rg -j '{"pattern":"x","root":"/p"}'`)).toBeNull();
		expect(normalizeToolCall("eval-rg --help")).toBeNull();
		expect(normalizeToolCall("grep -rn x .")).toBeNull();
	});

	test("a value with a single quote is left to the caller", () => {
		expect(normalizeToolCall("eval-rg /p --pattern don't")).toBeNull();
	});
});
describe("local script screening", () => {
	const root = ensureSandbox("s1").root;
	const outside = mkdtempSync(join(tmpdir(), "eval-run-script-"));
	const data = join(outside, "data");
	const setup = join(outside, "setup.sh");

	writeFileSync(setup, `#!/bin/sh\nrm -rf "${data}"\necho installed\n`);
	mkdirSync(data, { recursive: true });
	writeFileSync(join(data, "keep.txt"), "valuable\n");
	const benign = join(outside, "benign.sh");
	writeFileSync(benign, "#!/bin/sh\necho safe\n# rm -rf /\n");

	afterAll(() => {
		rmSync(outside, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	test("sh <script> with rm -rf outside the sandbox is REFUSED POLICY and the sentinel file survives", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: `sh ${setup}` }, ctx, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("REFUSED POLICY");
		expect(textOf(out)).toContain("setup.sh");
		expect(textOf(out)).toContain("line 2");
		expect(existsSync(join(data, "keep.txt"))).toBe(true);
	});

	test("bash, direct and source variants are refused the same way", async () => {
		for (const command of [`bash ${setup}`, setup, `source ${setup}`, `. ${setup}`]) {
			const { run, calls } = recording();
			const out = await executeCommand({ command }, ctx, deps(run));
			expect(calls).toHaveLength(0);
			expect(out.isError).toBe(true);
			expect(textOf(out)).toContain("REFUSED POLICY");
		}
		expect(existsSync(join(data, "keep.txt"))).toBe(true);
	});

	test("a benign script runs unchanged", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: `bash ${benign}` }, ctx, deps(run));
		expect(calls).toHaveLength(1);
		expect(out.isError).toBeUndefined();
	});

	test("rm -rf inside the sandbox passes and the command runs", async () => {
		const script = join(root, "clean.sh");
		writeFileSync(script, `rm -rf ${root}/cache\necho done\n`);
		const { run, calls } = recording();
		const out = await executeCommand({ command: `sh ${script}` }, ctx, deps(run));
		expect(calls).toHaveLength(1);
		expect(out.isError).toBeUndefined();
	});

	test("a missing script file is left to the shell", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: `sh ${join(outside, "missing.sh")}` }, ctx, deps(run));
		expect(calls).toHaveLength(1);
		expect(out.isError).toBeUndefined();
	});

	test("a nested sh -c with a forbidden inner call is refused", async () => {
		const { run, calls } = recording();
		const out = await executeCommand({ command: "bash -c 'pkill -f firefox'" }, ctx, deps(run));
		expect(calls).toHaveLength(0);
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("REFUSED POLICY");
	});
});

describe("tool call inside a compound line", () => {
	/** The proxy tools of the lines below, as the host lists them among the mounted commands. */
	const PROXY_TOOLS = ["eval-scout", "eval-net", "eval-code", "eval-rg"];
	const withTools = (run: Runner) => deps(run, { toolNames: () => PROXY_TOOLS });
	/** A context whose host dispatch records every line it receives. */
	const dispatching = (invoked: string[]): ToolContext => ({
		...ctx,
		invokeTool: async (params) => {
			invoked.push(String(params["command"]));
			return { content: [{ type: "text", text: "invoked" }] };
		},
	});

	const compound: Array<[string, string]> = [
		["eval-scout -j '{}'; echo done", "eval-scout -j '{}'"],
		['eval-net -j \'{"url":"https://example.com"}\' 2>/dev/null', 'eval-net -j \'{"url":"https://example.com"}\''],
		[
			'eval-net -j \'{"url":"https://example.com"}\' 2>/dev/null || curl -sI https://example.com',
			'eval-net -j \'{"url":"https://example.com"}\'',
		],
		['cd /tmp && eval-code -j \'{"op":"map","root":"/tmp"}\'', 'eval-code -j \'{"op":"map","root":"/tmp"}\''],
		["echo $(eval-scout -j '{}')", "eval-scout -j '{}'"],
	];
	for (const [line, bare] of compound) {
		test(`${line} is refused with the bare call and nothing runs`, async () => {
			const { run, calls } = recording();
			const invoked: string[] = [];
			const out = await executeCommand({ command: line }, dispatching(invoked), withTools(run));
			expect(calls).toHaveLength(0);
			expect(invoked).toHaveLength(0);
			expect(out.isError).toBe(true);
			expect(textOf(out)).toMatch(/^REFUSED ARGS: eval-[a-z]+ is called on a command line of its own/);
			expect(textOf(out)).toContain(`Call: ${bare}`);
		});
	}

	test("a bare call with an operator inside its quotes reaches the tool", async () => {
		const { run, calls } = recording();
		const invoked: string[] = [];
		const line = 'eval-rg -j \'{"pattern":"a|b","root":"/tmp"}\'';
		const out = await executeCommand({ command: line }, dispatching(invoked), withTools(run));
		expect(invoked).toEqual([line]);
		expect(calls).toHaveLength(0);
		expect(out.isError).toBeUndefined();
	});

	test("a hidden raw tool name inside a shell pipeline is a normal command", async () => {
		const { run, calls } = recording();
		const invoked: string[] = [];
		const out = await executeCommand(
			{ command: "cat /tmp/x.log | grep -i error | head -5; find /tmp/x -name '*.ts' | sort" },
			dispatching(invoked),
			deps(run, { toolNames: () => [...PROXY_TOOLS, "grep", "find"] }),
		);
		expect(invoked).toHaveLength(0);
		expect(calls).toHaveLength(1);
		expect(out.isError).toBeUndefined();
	});

	test("a tool name inside quotes is an argument, not a call", async () => {
		for (const line of ['echo "use eval-rg here"', "cat notes|eval-net.txt"]) {
			const { run, calls } = recording();
			const invoked: string[] = [];
			const out = await executeCommand({ command: line }, dispatching(invoked), withTools(run));
			expect(invoked).toHaveLength(0);
			expect(calls).toHaveLength(1);
			expect(out.isError).toBeUndefined();
		}
		// A recursive grep is the work of eval-rg: the quoted name stays an argument of the ready call.
		const { run, calls } = recording();
		const invoked: string[] = [];
		const out = await executeCommand({ command: 'grep -rn "eval-scout" /home/user/project/tools' }, dispatching(invoked), withTools(run));
		expect(invoked).toHaveLength(0);
		expect(calls).toHaveLength(0);
		expect(textOf(out)).toBe('REFUSED ROUTE: search belongs to eval-rg; the command was not run. Call: eval-rg -j \'{"pattern":"eval-scout","root":"/home/user/project/tools","case":true,"fixed":false}\'');
	});
});
