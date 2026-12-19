/**
 * Calibration of the default limits: one representative command per class,
 * run under that class's defaults. A script, not a model tool.
 * bun run tools/calibrate.ts
 */
import { mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Runner, type RunOptions, run } from "../extension/runtime";
import { scopeCommand } from "../extension/limits";
import { DEFAULT_LIMITS, TIER, type CommandClass } from "../src/defaults";

export interface Representative {
	cls: CommandClass;
	label: string;
	program: string;
	args: string[];
}

export interface CalibrationRow {
	cls: CommandClass;
	label: string;
	code: number | null;
	ms: number;
}

/** Representative script of the skill class, created before the run. */
export const SKILL_PROBE = "/tmp/povodok-calibrate/managed-skills/povodok/scripts/probe.sh";

/** Single-quoted shell word. */
function shq(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Plain command line of a representative. */
function commandLine(rep: Representative): string {
	return [rep.program, ...rep.args].map(shq).join(" ");
}

const REPO = join(import.meta.dir, "..");

export function representatives(): Representative[] {
	return [
		{
			cls: "light",
			label: "git status",
			program: "git",
			args: ["status"],
		},
		{
			cls: "network",
			label: "curl --version",
			program: "curl",
			args: ["--version"],
		},
		{
			cls: "skill",
			label: "skill probe script",
			program: "bash",
			args: [SKILL_PROBE],
		},
		{
			cls: "build",
			label: "make one-line C",
			program: "sh",
			args: ["-c", "printf 'int main(void){return 0;}\\n' > cal.c && printf 'cal: cal.c\\n\\tcc cal.c -o cal\\n' > Makefile && make && rm -f cal cal.c Makefile"],
		},
		{
			cls: "test",
			label: "unittest one test",
			program: "sh",
			args: ["-c", "printf 'import unittest\\nclass T(unittest.TestCase):\\n    def test_ok(self):\\n        self.assertTrue(True)\\n' > test_cal.py && python3 -m unittest -q test_cal.py; code=$?; rm -f test_cal.py; exit $code"],
		},
		{
			cls: "encode",
			label: "ffmpeg one second",
			program: "ffmpeg",
			args: ["-f", "lavfi", "-i", "testsrc=duration=1", "-f", "null", "-"],
		},
		{
			cls: "python",
			label: "python print",
			program: "python3",
			args: ["-c", "print(1)"],
		},
		{
			cls: "node",
			label: "node print",
			program: "node",
			args: ["-e", "console.log(1)"],
		},
		{
			cls: "browser",
			label: "chromium dump-dom",
			program: "chromium",
			args: ["--headless=new", "--disable-gpu", "--dump-dom", "about:blank"],
		},
		{
			cls: "container",
			label: "docker ps",
			program: "docker",
			args: ["ps"],
		},
		{
			cls: "db",
			label: "sqlite select",
			program: "sqlite3",
			args: [":memory:", "select 1"],
		},
		{
			cls: "unknown",
			label: "true",
			program: "true",
			args: [],
		},
	];
}

/** Creates the skill representative script: a trivial probe that exits with zero. */
function ensureSkillProbe(): void {
	mkdirSync(dirname(SKILL_PROBE), { recursive: true });
	writeFileSync(SKILL_PROBE, "exit 0\n");
}

/** Runs every representative under its class default; one row per class. */
export async function calibrate(runner: Runner): Promise<CalibrationRow[]> {
	const rows: CalibrationRow[] = [];
	const workDir = mkdtempSync(join(tmpdir(), "povodok-cal-"));
	ensureSkillProbe();
	try {
		for (const rep of representatives()) {
			const lim = DEFAULT_LIMITS[rep.cls];
			const options: RunOptions = { timeoutMs: lim.cpuSeconds * 1000, nice: lim.nice };
			let code: number | null = null;
			let ms = 0;
			try {
				let result;
				if (TIER[rep.cls] === "builtin") {
					// light: run in the repository; the CPU-seconds bound comes from ulimit.
					if (rep.cls === "light") options.cwd = REPO;
					result = await runner("sh", ["-c", `ulimit -t ${lim.cpuSeconds}; ${commandLine(rep)}`], options);
				} else {
					result = await runner("sh", ["-c", scopeCommand(commandLine(rep), lim, rep.cls)], { ...options, cwd: workDir });
				}
				code = result.code;
				ms = result.ms;
			} catch {
				code = null;
				ms = 0;
			}
			rows.push({ cls: rep.cls, label: rep.label, code, ms });
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
	return rows;
}

/** Exit code of the run: zero only when every class passed. */
export function summaryExit(rows: CalibrationRow[]): number {
	return rows.every((r) => r.code === 0) ? 0 : 1;
}

async function main(): Promise<number> {
	const rows = await calibrate(run);
	console.log("class | code | ms");
	for (const r of rows) console.log(`${r.cls} | ${r.code ?? "-"} | ${r.ms}`);
	const failed = rows.filter((r) => r.code !== 0);
	if (failed.length > 0) {
		console.error(`Failed classes: ${failed.map((r) => r.cls).join(", ")}`);
	}
	return summaryExit(rows);
}

if (import.meta.main) {
	main().then((code) => process.exit(code));
}
