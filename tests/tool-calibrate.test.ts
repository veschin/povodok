import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import type { RunResult, Runner } from "../extension/runtime";
import { DEFAULT_LIMITS, TIER, type CommandClass } from "../src/defaults";
import { calibrate, representatives, summaryExit, SKILL_PROBE } from "../tools/calibrate";

const ok = (command: string): RunResult => ({ code: 0, stdout: "", stderr: "", ms: 5, truncated: false, command });

function fakeRunner(): { runner: Runner; calls: Array<{ program: string; args: string[]; options: Record<string, unknown> }> } {
	const calls: Array<{ program: string; args: string[]; options: Record<string, unknown> }> = [];
	const runner: Runner = (program, args, options = {}) => {
		calls.push({ program, args, options: { ...options } });
		return Promise.resolve(ok(args.join(" ")));
	};
	return { runner, calls };
}

describe("representatives", () => {
	test("each class has one representative", () => {
		const reps = representatives();
		const classes = new Set(reps.map((r) => r.cls));
		for (const cls of Object.keys(DEFAULT_LIMITS) as CommandClass[]) expect(classes.has(cls)).toBe(true);
		expect(classes.has("skill")).toBe(true);
		for (const r of reps) {
			expect(r.label.length).toBeGreaterThan(0);
			expect(r.program.length).toBeGreaterThan(0);
		}
	});

	test("skill representative runs bash on the probe script", () => {
		const skill = representatives().find((r) => r.cls === "skill");
		expect(skill).toBeDefined();
		expect(skill!.program).toBe("bash");
		expect(skill!.args).toEqual([SKILL_PROBE]);
		expect(SKILL_PROBE).toBe("/tmp/povodok-calibrate/managed-skills/povodok/scripts/probe.sh");
	});
});

describe("calibrate", () => {
	test("light class runs via sh -c with ulimit -t", async () => {
		const { runner, calls } = fakeRunner();
		await calibrate(runner);
		const light = calls.find((c) => c.program === "sh" && c.args.join(" ").includes("ulimit"));
		expect(light).toBeDefined();
		const joined = light!.args.join(" ");
		expect(joined).toContain("ulimit -t");
		expect(joined).toContain(String(DEFAULT_LIMITS.light.cpuSeconds));
	});

	test("skill representative is launched through scopeCommand", async () => {
		const { runner, calls } = fakeRunner();
		await calibrate(runner);
		expect(existsSync(SKILL_PROBE)).toBe(true);
		expect(readFileSync(SKILL_PROBE, "utf8")).toContain("exit 0");
		const scopeCalls = calls.filter((c) => c.program === "sh" && c.args.join(" ").includes("systemd-run"));
		const skillCall = scopeCalls.find((c) => c.args.join(" ").includes("probe.sh"));
		expect(skillCall).toBeDefined();
		const joined = skillCall!.args.join(" ");
		expect(joined).toContain("systemd-run --user --scope");
		expect(joined).toContain("bash");
		const skillLimits = DEFAULT_LIMITS.skill;
		expect(joined).toContain(`CPUQuota=${skillLimits.cpuQuotaPct}%`);
		expect(joined).toContain(`MemoryMax=${skillLimits.memMb}M`);
		expect(joined).toContain(`TasksMax=${Math.max(32, skillLimits.threads * 16)}`);
	});

	test("scope classes run via systemd-run with CPUQuota, MemoryMax and TasksMax", async () => {
		const { runner, calls } = fakeRunner();
		await calibrate(runner);
		const build = calls.find((c) => c.args.join(" ").includes("cal.c"));
		expect(build).toBeDefined();
		const args = build!.args.join(" ");
		const lim = DEFAULT_LIMITS.build;
		expect(args).toContain(`CPUQuota=${lim.cpuQuotaPct}%`);
		expect(args).toContain(`MemoryMax=${lim.memMb}M`);
		expect(args).toContain(`TasksMax=${Math.max(32, lim.threads * 16)}`);
		expect(args).toContain("systemd-run --user --scope --quiet");
		const scopeLaunches = calls.filter((c) => c.args.join(" ").includes("systemd-run")).length;
		const scopeClasses = (Object.keys(TIER) as CommandClass[]).filter((c) => TIER[c] === "scope").length;
		// Every scope class, including skill, gets exactly one scope launch.
		expect(scopeLaunches).toBe(scopeClasses);
	});

	test("no local copy of the scope launch string remains", () => {
		const source = readFileSync(new URL("../tools/calibrate.ts", import.meta.url), "utf8");
		expect(source.includes("systemd-run")).toBe(false);
		expect(source.includes("CPUQuota")).toBe(false);
	});

	test("every class yields a row with code and ms", async () => {
		const { runner } = fakeRunner();
		const rows = await calibrate(runner);
		expect(rows.length).toBe(representatives().length);
		for (const row of rows) {
			expect(row.code).toBe(0);
			expect(row.ms).toBe(5);
			expect(row.label.length).toBeGreaterThan(0);
		}
	});

	test("runner rejection becomes code null, not a thrown error", async () => {
		const runner: Runner = () => Promise.reject(new Error("net down"));
		const rows = await calibrate(runner);
		expect(rows.length).toBe(representatives().length);
		expect(rows.every((r) => r.code === null)).toBe(true);
	});

	test("nonzero exit is reported in the row", async () => {
		let n = 0;
		const runner: Runner = () => {
			n += 1;
			return Promise.resolve({ ...ok(""), code: n === 3 ? 7 : 0 });
		};
		const rows = await calibrate(runner);
		expect(rows.filter((r) => r.code === 7).length).toBe(1);
	});
});

describe("summaryExit", () => {
	test("all passed means zero", () => {
		const rows = representatives().map((r) => ({ cls: r.cls, label: r.label, code: 0 as number | null, ms: 1 }));
		expect(summaryExit(rows)).toBe(0);
	});

	test("any failure means one", () => {
		const rows = representatives().map((r) => ({ cls: r.cls, label: r.label, code: 0 as number | null, ms: 1 }));
		rows[4].code = 2;
		expect(summaryExit(rows)).toBe(1);
		rows[4].code = null;
		expect(summaryExit(rows)).toBe(1);
	});
});
