/**
 * Tests for eval-act (MVP 5.10): preview-first gating, force-push guard,
 * pacman confirmation via ask, rm moved to sandbox.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type RunResult, type Runner, type ToolResult } from "../extension/runtime";
import { ACTIONS, CONFIRM_WORD, detectPlainForce, register } from "../extension/tools/act";

/** The single text block of a tool result, for content assertions. */
const textOf = (result: { content: ReadonlyArray<unknown> }): string => {
	const block = result.content[0];
	return block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : "";
};

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", ms: 1, truncated: false, command: "stub" });

interface Call { program: string; args: string[]; cwd?: string }

function makeRunner(script?: (call: Call) => RunResult): { run: Runner; calls: Call[] } {
	const calls: Call[] = [];
		const run: Runner = async (program, args, options) => {
			const call = { program, args, cwd: options?.cwd };
			calls.push(call);
			if (script) return script(call);
			if (program === "git" && args[0] === "rev-parse") return ok("abc123def");
			return ok([program, ...args].join(" "));
		};
	return { run, calls };
}

const tmpDirs: string[] = [];
function tmpDir(): string {
	const dir = mkdtempSync("/tmp/act-test-");
	tmpDirs.push(dir);
	return dir;
}
afterAll(() => {
	for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "sess-1234" } } as never;
/** A schema that takes every method of the chain. */
interface Link {
	optional(): Link;
	describe(): Link;
}
const link: Link = { optional: () => link, describe: () => link };

function execute(params: Record<string, unknown>, run: Runner, sandbox?: (sessionId: string) => { root: string }) {
	let result: ToolResult | undefined;
	const pi = {
		zod: {
			// Every builder answers a chain that takes optional() and describe().
			enum: () => link,
			object: (shape: Record<string, unknown>) => ({ shape } as never),
			string: () => link,
			number: () => link,
			boolean: () => link,
		},
		registerTool: (def: { execute: (...a: unknown[]) => Promise<unknown> }) => {
			result = def.execute("call-1", params, undefined, undefined, ctx) as never;
		},
	};
	register(pi as never, { run, sandbox });
	if (!result) throw new Error("tool was not registered");
	return result;
}

describe("eval-act: dispatch", () => {
	test("unknown action fails with the action list", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "reboot" }, run);
		expect(result.isError).toBe(true);
		for (const action of ACTIONS) expect(textOf(result)).toContain(action);
		expect(calls.length).toBe(0);
	});

	test("empty action fails", async () => {
		const { run } = makeRunner();
		const result = await execute({ action: "" }, run);
		expect(result.isError).toBe(true);
	});
});

describe("eval-act: git-push", () => {
	test("plain --force is refused without running anything", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "git-push", args: ["--force", "origin", "main"] }, run);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("--force-with-lease=");
		expect(calls.length).toBe(0);
	});

	test("bare --force-with-lease without expectation is refused", async () => {
		expect(detectPlainForce(["--force"])).toBe(true);
		expect(detectPlainForce(["-f"])).toBe(true);
		expect(detectPlainForce(["--force-with-lease=main:abc123"])).toBe(false);
		expect(detectPlainForce(["origin", "main"])).toBe(false);
		const { run, calls } = makeRunner();
		const result = await execute({ action: "git-push", args: ["--force-with-lease", "origin", "main"] }, run);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("--force-with-lease=");
		expect(calls.length).toBe(0);
	});

	test("without confirm: dry-run runs, real push does not, preview returned", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "git-push", args: ["origin", "main"] }, run);
		expect(result.isError).toBeUndefined();
		const pushed = calls.filter((c) => c.program === "git" && c.args[0] === "push");
		expect(pushed.length).toBe(1);
		expect(pushed[0].args).toContain("--dry-run");
		expect(pushed[0].args).not.toContain("--dry-run=never");
		const t = textOf(result);
		expect(t).toContain("git push origin main");
		expect(t).toContain("git reset --hard");
	});

	test("with confirm: dry-run first, then the real push", async () => {
		const { run, calls } = makeRunner();
		const result = await execute(
			{ action: "git-push", args: ["--force-with-lease=main:abc123", "origin", "main"], confirm: CONFIRM_WORD },
			run,
		);
		expect(result.isError).toBeUndefined();
		const pushes = calls.filter((c) => c.program === "git" && c.args[0] === "push" && !c.args.includes("--dry-run"));
		expect(pushes.length).toBe(1);
		expect(pushes[0].args).toEqual(["push", "--force-with-lease=main:abc123", "origin", "main"]);
		expect(calls.indexOf(calls.find((c) => c.args.includes("--dry-run"))!)).toBeLessThan(calls.indexOf(pushes[0]));
	});
	test("args handed over as one JSON array string are split into words", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "git-push", args: '["origin","main"]', confirm: CONFIRM_WORD }, run);
		expect(result.isError).toBeUndefined();
		expect(calls.some((c) => c.program === "git" && c.args.join(" ") === "push --dry-run origin main")).toBe(true);
	});

	test("cwd names the repository when the session works in another directory", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "git-push", args: "origin main", cwd: "/tmp/some/repo", confirm: CONFIRM_WORD }, run);
		expect(result.isError).toBeUndefined();
		expect(calls.filter((c) => c.program === "git").every((c) => c.cwd === "/tmp/some/repo")).toBe(true);
	});

	test("without a repository in the working directory the ready call names cwd", async () => {
		const { run } = makeRunner((call) =>
			call.program === "git" && call.args[0] === "rev-parse" ? { ...ok(), code: 128, stderr: "fatal: not a git repository" } : ok(),
		);
		const result = await execute({ action: "git-push", args: "origin main" }, run);
		expect(result.isError).toBe(true);
		const t = textOf(result);
		expect(t).toContain('the current commit could not be determined in "/tmp"');
		expect(t).toContain('"cwd": "<absolute path of the repository>"');
	});


	test("failed dry-run refuses the push", async () => {
		const { run } = makeRunner((call) =>
			call.args[0] === "rev-parse" ? ok("abc123def") : { ...ok(), code: 128, stderr: "non-fast-forward" },
		);
		const result = await execute(
			{ action: "git-push", args: ["origin", "main"], confirm: CONFIRM_WORD },
			run,
		);
		expect(result.isError).toBe(true);
		const t = textOf(result);
		expect(t).toContain("REFUSED HOST: the trial push failed");
		expect(t).toContain("non-fast-forward");
		expect(t).toContain('. Call: eval-act {"action": "git-push", "args": ["origin", "main"], "confirm": "confirm"}');
	});
});

describe("eval-act: chezmoi-apply", () => {
	test("without confirm: diff and dry-run run, real apply does not", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "chezmoi-apply" }, run);
		expect(result.isError).toBeUndefined();
		const progs = calls.map((c) => c.args.join(" "));
		expect(progs).toContain("diff");
		expect(progs).toContain("apply --dry-run --verbose");
		expect(calls.filter((c) => c.program === "chezmoi").map((c) => c.args.join(" "))).not.toContain("apply --verbose");
		const t = textOf(result);
		expect(t).toContain("chezmoi apply --verbose");
		expect(t).toContain("chezmoi diff");
	});

	test("with confirm: real apply runs after dry-run", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "chezmoi-apply", confirm: CONFIRM_WORD }, run);
		expect(result.isError).toBeUndefined();
		expect(calls.filter((c) => c.program === "chezmoi").map((c) => c.args.join(" "))).toContain("apply --verbose");
	});

	test("failed diff refuses everything", async () => {
		const { run, calls } = makeRunner((call) =>
			call.args[0] === "diff" ? { ...ok(), code: 1, stderr: "no config" } : ok(),
		);
		const result = await execute({ action: "chezmoi-apply", confirm: CONFIRM_WORD }, run);
		expect(result.isError).toBe(true);
		expect(calls.some((c) => c.args.includes("apply"))).toBe(false);
	});
});

describe("eval-act: pacman", () => {
	test("without confirm: STATE refusal naming ask, with the confirm ready call", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "pacman", args: ["-S", "ripgrep"] }, run);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("REFUSED STATE: the owner's consent through ask is missing");
		expect(textOf(result)).toContain('eval-act {"action": "pacman", "args": ["-S", "ripgrep"], "confirm": "confirm"}');
		expect(calls).toHaveLength(0);
	});

	test("with confirm: pacman runs", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "pacman", args: ["-S", "ripgrep"], confirm: CONFIRM_WORD }, run);
		expect(result.isError).toBeUndefined();
		expect(calls.some((c) => c.program === "pacman" && c.args[0] === "-S")).toBe(true);
	});

	test("no package named fails", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "pacman", args: ["-Syu"] }, run);
		expect(result.isError).toBe(true);
		expect(calls.length).toBe(0);
	});
});

describe("eval-act: rm", () => {
	test("without confirm: file moves into the injected sandbox, new path returned", async () => {
		const root = tmpDir();
		const work = tmpDir();
		const file = join(work, "notes.txt");
		writeFileSync(file, "data");
		const { run, calls } = makeRunner();
		const result = await execute({ action: "rm", args: [file] }, run, () => ({ root }));
		expect(result.isError).toBeUndefined();
		expect(existsSync(file)).toBe(false);
		const kept = calls.length === 0;
		expect(kept).toBe(true);
		const t = textOf(result);
		expect(t).toContain(root);
		const moved = t.match(/\/tmp\/act-test-[^\s"]+\/removed\/notes\.txt/);
		expect(moved).not.toBeNull();
		expect(existsSync(moved![0])).toBe(true);
	});

	test("without confirm and without sandbox dep: file lands in the default sandbox", async () => {
		const work = tmpDir();
		const file = join(work, "gone.txt");
		writeFileSync(file, "x");
		const { run } = makeRunner();
		const result = await execute({ action: "rm", args: [file] }, run);
		expect(result.isError).toBeUndefined();
		expect(existsSync(file)).toBe(false);
	});

	test("missing path fails without deleting anything", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "rm", args: [] }, run);
		expect(result.isError).toBe(true);
		expect(calls.length).toBe(0);
	});

	test("with confirm: real rm runs", async () => {
		const { run, calls } = makeRunner();
		const result = await execute({ action: "rm", args: ["/tmp/a.txt"], confirm: CONFIRM_WORD }, run);
		expect(result.isError).toBeUndefined();
		expect(calls.some((c) => c.program === "rm")).toBe(true);
	});
});
