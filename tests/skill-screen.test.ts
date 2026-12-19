/** Tests of the static screen of skill scripts: helpers, screen, and the command tool path. Contract MVP section 2. */
import { afterAll, describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { skillScript } from "../src/defaults";
import { screenSkill } from "../src/policy";
import { executeCommand, type RunDeps } from "../extension/tools/run";
import type { RunResult, Runner, ToolContext } from "../extension/runtime";
import type { Verdict } from "../src/contract";

const ROOT = "/tmp/povodok-skill-test";
const SCRIPT = `${ROOT}/managed-skills/demo/scripts/kill.sh`;

const ctx: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } };
function verdict(): Verdict {
	return {
		profile: "full",
		budget: { threads: 4, cpuPct: 200, ramMb: 2048, nice: 5, gpu: false, windows: 1, headlessOnly: false },
		presence: { userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: false, signals: [] },
		load: { cores: 8, load1: 0.5, busyCores: 1, cpuBusyPct: 12, memTotalMb: 32000, memAvailMb: 16000, gpuUtilPct: null },
		rivals: [],
		overlaps: [],
		reasons: [],
		generatedAt: 0,
		ttlMs: 5000,
	};
}
function recording(): { run: Runner; programs: string[] } {
	const programs: string[] = [];
	const result: RunResult = { code: 0, stdout: "ok\n", stderr: "", ms: 5, truncated: false, command: "x" };
	const run: Runner = async (program) => {
		programs.push(program);
		return result;
	};
	return { programs, run };
}
const deps = (run: Runner): RunDeps => ({ run, verdict: () => verdict() });

afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

describe("skill script helpers", () => {
	test("skillScript returns the script path of a skill command", () => {
		const line = "python3 /home/user/.omp/agent/managed-skills/deploy/scripts/a.py --flag";
		expect(skillScript(line)).toBe("/home/user/.omp/agent/managed-skills/deploy/scripts/a.py");
	});
	test("a command outside the skill roots has no skill script", () => {
		expect(skillScript("python3 /home/user/project/tools/calibrate.ts")).toBeNull();
	});
});

describe("screenSkill", () => {
	test("flags mass termination, sudo and a service restart with their line numbers", () => {
		const source = ["#!/bin/sh", "# sudo is mentioned in a comment", "pkill -f firefox", "sudo pacman -Syu", "systemctl restart foo.service", "echo ok"].join("\n");
		expect(screenSkill(source).map((block) => block.line)).toEqual([3, 4, 5]);
	});
	test("skips shell and python comments", () => {
		expect(screenSkill("# killall node\n// sudo\nconst x = 1;")).toEqual([]);
	});
	test("catches the python call form of a restart and of a docker stop", () => {
		expect(screenSkill('subprocess.run(["systemctl", "restart", "x"])').length).toBe(1);
		expect(screenSkill('subprocess.run(["docker", "stop", "web"])').length).toBe(1);
	});
	test("privileged calls are refused without a reason and pass with one", () => {
		const source = "sudo id\nsystemctl restart x.service\ndocker stop web\nkill 4242\necho ok";
		expect(screenSkill(source).map((block) => block.line)).toEqual([1, 2, 3, 4]);
		expect(screenSkill(source, true)).toEqual([]);
	});
	test("mass kill by name is refused even with a reason", () => {
		expect(screenSkill("pkill -f chrome", true).map((block) => block.line)).toEqual([1]);
		expect(screenSkill("killall chrome", true).length).toBe(1);
	});
	test("the refusal without a reason names the reason field of the command call", () => {
		expect(screenSkill("sudo id")[0].reason).toContain("reason field");
		expect(screenSkill("sudo id")[0].alternative).toContain('"reason"');
	});
});

describe("command tool with a skill script", () => {
	test("a forbidden call inside the script is refused with its line and the reason field is named", async () => {
		mkdirSync(`${ROOT}/managed-skills/demo/scripts`, { recursive: true });
		writeFileSync(SCRIPT, "echo start\nsudo pacman -Syu\n");
		const { run, programs } = recording();
		const out = await executeCommand({ command: `bash ${SCRIPT}` }, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("line 2");
		expect(textOf(out)).toContain('"reason"');
		expect(programs).toEqual([]);
	});
	test("a non-empty reason lets privileged calls run the script in the scope tier", async () => {
		writeFileSync(SCRIPT, "echo start\nsudo pacman -Syu\n");
		const { run, programs } = recording();
		const out = await executeCommand({ command: `bash ${SCRIPT}`, reason: "the owner asked to update the system" }, ctx, deps(run));
		expect(out.isError).toBeFalsy();
		expect(programs).toEqual(["systemd-run"]);
	});
	test("an empty reason does not unlock privileged calls", async () => {
		writeFileSync(SCRIPT, "echo start\nsudo pacman -Syu\n");
		const { run, programs } = recording();
		const out = await executeCommand({ command: `bash ${SCRIPT}`, reason: "" }, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(programs).toEqual([]);
	});
	test("mass kill inside the script is refused even with a reason", async () => {
		writeFileSync(SCRIPT, "echo start\npkill -f node\n");
		const { run, programs } = recording();
		const out = await executeCommand({ command: `bash ${SCRIPT}`, reason: "the owner asked to clean up" }, ctx, deps(run));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("line 2");
		expect(programs).toEqual([]);
	});
});
