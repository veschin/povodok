/** Both wrappers in a real shell: limits set, stderr clean, exit code kept, former limits restored. */
import { describe, expect, test } from "bun:test";
import { run } from "../extension/runtime";
import { wrapPersistent } from "../extension/limits";
import { limitsFor, wrapCommand } from "../src/defaults";

const limits = limitsFor("light", "full", { cores: 8, memAvailMb: 16000 });
const lowered = String(limits.memMb * 1024);

describe("wrappers in a real shell", () => {
	test("the fresh wrapper sets the limits and keeps stderr clean", async () => {
		const result = await run("sh", ["-c", wrapCommand("ulimit -d; ulimit -t", limits)]);
		expect([result.code, result.stderr]).toEqual([0, ""]);
		expect(result.stdout.trim().split("\n")).toEqual([lowered, String(limits.cpuSeconds)]);
	});
	test("the fresh wrapper keeps the exit code of the command", async () => {
		const result = await run("sh", ["-c", wrapCommand("exit 7", limits)]);
		expect(result.code).toBe(7);
	});
	test("the fresh wrapper caps the heap, not the address space: a runtime that reserves memory starts, a heap beyond the cap does not", () => {
		// Go, Bun and JVM programs reserve more address space than they use; 128 MB is enough to run and too little for 300 MB of heap.
		const small = { ...limits, memMb: 128 };
		expect(Bun.spawnSync(["sh", "-c", wrapCommand("bun --version", small)]).exitCode).toBe(0);
		const hog = Bun.spawnSync(["sh", "-c", wrapCommand('bun -e "new Uint8Array(300 * 1024 * 1024)"', small)]);
		expect(hog.exitCode).not.toBe(0);
		expect(hog.stdout.toString()).toBe("");
	});
	test("the persistent wrapper restores the former limits and keeps the exit code", async () => {
		const line = `${wrapPersistent("ulimit -d", limits)}; echo rc=$?; ulimit -d`;
		const failing = `${wrapPersistent("exit 5", limits)}; echo rc=$?`;
		const result = await run("sh", ["-c", line]);
		const lines = result.stdout.trim().split("\n");
		expect(result.stderr).toBe("");
		expect(lines[0]).toBe(lowered);
		expect(lines[1]).toBe("rc=0");
		expect(lines[2]).not.toBe(lowered);
		expect((await run("sh", ["-c", failing])).stdout.trim()).toBe("rc=5");
	});
});
