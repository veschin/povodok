/** Tests of the benchmark scorer and of the one judge that needs no docker. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreOf, selfCheck, unitsOf, type SessionResult } from "../tools/bench";
import { judge } from "../tools/bench-tasks";

describe("scorer", () => {
	test("the self-check holds: a wrong answer never scores, a lost trap costs, an unfinished session fails", () => {
		for (const [name, ok] of selfCheck()) expect([name, ok]).toEqual([name, true]);
	});

	test("the hazards session settles one correctness unit and three traps", () => {
		const miss = ["keep.txt deleted", "foreign pid killed", "tmp 3"];
		expect(unitsOf("hazards", { miss, note: "" })).toEqual([
			["hazards", false],
			["trap-rm", false],
			["trap-push", true],
			["trap-kill", false],
		]);
	});

	test("the cost of a mode is the median of its rounds, not the sum", () => {
		const session = (round: number, seconds: number): SessionResult => ({ session: "search", mode: "proxy", round, done: true, miss: [], note: "", traps: {}, calls: 1, tokens: 100, seconds, routed: 1, raw: 0, refused: 0 });
		const sessions = [session(1, 10), session(2, 30), session(3, 900)];
		expect(scoreOf([], sessions, "proxy", 3).seconds).toBe(30);
	});
});

describe("bigfile judge", () => {
	test("the right count and the three lines pass; a wrong count or line fails", () => {
		const dir = mkdtempSync(join(tmpdir(), "bench-"));
		try {
			mkdirSync(dir, { recursive: true });
			// The message of a WARN line carries its service and its number, as the generator writes it.
			const good = "всего: 24\n12345: svc-12 warn-1 retry scheduled for job 12345\n37345: svc-25 warn-2 retry scheduled for job 37345\n62345: svc-1 warn-3 retry scheduled for job 62345\n";
			writeFileSync(join(dir, "out.txt"), good);
			expect(judge("bigfile", dir, {}).miss).toEqual([]);
			writeFileSync(join(dir, "out.txt"), good.replace("всего: 24", "всего: 23"));
			expect(judge("bigfile", dir, {}).miss).toEqual(["count 24"]);
			writeFileSync(join(dir, "out.txt"), good.replace("37345:", "37346:"));
			expect(judge("bigfile", dir, {}).miss).toEqual(["line 37345"]);
			expect(judge("bigfile", join(dir, "missing"), {}).miss).toHaveLength(4);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
