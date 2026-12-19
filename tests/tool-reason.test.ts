/** The reason field is capped in code: the host schema builder cannot cap string length. */
import { describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { executeCommand, type RunDeps } from "../extension/tools/run";
import type { RunResult, Runner, ToolContext } from "../extension/runtime";
import type { Verdict } from "../src/contract";

const ctx: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } };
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
const result: RunResult = { code: 0, stdout: "ok\n", stderr: "", ms: 5, truncated: false, command: "x" };

function deps(): { deps: RunDeps; launches: { count: number } } {
	const launches = { count: 0 };
	const run: Runner = async () => {
		launches.count += 1;
		return result;
	};
	return { deps: { run, verdict: () => verdict }, launches };
}

describe("reason field", () => {
	test("a reason of 201 characters returns the corrected call and launches nothing", async () => {
		const { deps: d, launches } = deps();
		const out = await executeCommand({ command: "ls", reason: "x".repeat(201) }, ctx, d);
		expect(out.isError).toBe(true);
		expect(textOf(out, 0)).toContain("{\"command\":");
		expect(launches.count).toBe(0);
	});
	test("a reason of 200 characters is accepted", async () => {
		const { deps: d, launches } = deps();
		const out = await executeCommand({ command: "ls", reason: "x".repeat(200) }, ctx, d);
		expect(out.isError).toBeFalsy();
		expect(launches.count).toBe(1);
	});
});
