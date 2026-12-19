/** Every host tool mounted as a command passes to the host untouched: the host dispatches it, no local limit applies. */
import { describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { executeCommand, type RunDeps } from "../extension/tools/run";
import type { RunResult, Runner, ToolContext } from "../extension/runtime";
import type { Verdict } from "../src/contract";

const invoked: string[] = [];
const ctx: ToolContext = {
	cwd: "/tmp/work",
	sessionManager: { getSessionId: (): string => "s1" },
	invokeTool: async (params) => {
		invoked.push(String(params["command"]));
		return { content: [{ type: "text", text: "dispatched by the host" }] };
	},
};
const verdict: Verdict = {
	profile: "full",
	budget: { threads: 4, cpuPct: 200, ramMb: 2048, nice: 5, gpu: false, windows: 1, headlessOnly: false },
	presence: { userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: false, signals: [] },
	load: { cores: 8, load1: 0.5, busyCores: 1, cpuBusyPct: 12, memTotalMb: 32000, memAvailMb: 16000, gpuUtilPct: null },
	rivals: [],
	overlaps: [],
	reasons: [],
	generatedAt: 0,
	ttlMs: 1000,
};
const result: RunResult = { code: 0, stdout: "ran locally\n", stderr: "", ms: 5, truncated: false, command: "x" };

function deps(): RunDeps {
	const run: Runner = async () => result;
	return { run, verdict: () => verdict, toolNames: () => ["read", "eval-out", "eval-scout", "lsp"] };
}

describe("host-mounted commands", () => {
	test("a tool mounted by name goes to the host, not to a local launch", async () => {
		invoked.length = 0;
		const out = await executeCommand({ command: `eval-out -j '{"docs":{"kind":"answer","lead":"x"}}'` }, ctx, deps());
		expect(textOf(out)).toBe("dispatched by the host");
		expect(invoked).toEqual([`eval-out -j '{"docs":{"kind":"answer","lead":"x"}}'`]);
	});
	test("a command that only starts like a tool name runs locally", async () => {
		invoked.length = 0;
		const out = await executeCommand({ command: "eval-outside --flag" }, ctx, deps());
		expect(invoked).toEqual([]);
		expect(textOf(out)).toContain("ran locally");
	});
	test("a shell line that merely mentions a tool name runs locally", async () => {
		invoked.length = 0;
		const out = await executeCommand({ command: "echo eval-out" }, ctx, deps());
		expect(invoked).toEqual([]);
		expect(textOf(out)).toContain("ran locally");
	});
});
