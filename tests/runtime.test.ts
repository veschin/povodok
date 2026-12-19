import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { spawnSync, type ChildProcess } from "node:child_process";
import { DEDUPE_LINE_THRESHOLD, dedupeLines, jobsOf, run, scoped, startJob, tail, num, str, sessionIdOf, freeDisplay, ensureXvfb, stopXvfb } from "../extension/runtime";
import { startedPids } from "../src/verdict";

describe("runtime.run", () => {
	test("passes the program once with its arguments", async () => {
		const result = await run("printf", ["%s", "ok"]);
		expect([result.code, result.stdout, result.command]).toEqual([0, "ok", "printf %s ok"]);
	});
	test("prefixes nice when asked", async () => {
		const result = await run("printf", ["%s", "ok"], { nice: 10 });
		expect([result.code, result.stdout, result.command]).toEqual([0, "ok", "nice -n 10 printf %s ok"]);
	});
	test("reports a missing program instead of throwing", async () => {
		const result = await run("povodok-missing-program", []);
		expect(result.code).toBeNull();
		expect(result.stderr.length).toBeGreaterThan(0);
	});
	test("times out a sleeping command", async () => {
		const result = await run("sleep", ["5"], { timeoutMs: 200 });
		expect(result.code).not.toBe(0);
		expect(result.ms).toBeLessThan(4000);
		expect(result.timedOut).toBe(true);
		expect(result.signal).toBe("SIGTERM");
	});
	test("a normal exit has no signal and no timeout", async () => {
		const result = await run("true", []);
		expect([result.signal, result.timedOut]).toEqual([null, false]);
	});
	test("passes stdin and captures stderr", async () => {
		const result = await run("sh", ["-c", "read line; echo \"$line\"; echo err >&2"], { stdin: "in\n" });
		expect([result.code, result.stdout.trim(), result.stderr.trim()]).toEqual([0, "in", "err"]);
	});
	test("registers the child pid under the owning session", async () => {
		const owner = `s-owner-${Date.now()}-${Math.random()}`;
		const result = await run("sh", ["-c", "true"], { owner });
		expect(result.code).toBe(0);
		const pids = startedPids(owner);
		expect(pids.length).toBe(1);
		expect(pids[0]).toBeGreaterThan(0);
	});
	test("registers nothing without an owner", async () => {
		const owner = `s-bare-${Date.now()}-${Math.random()}`;
		await run("sh", ["-c", "true"]);
		expect(startedPids(owner)).toEqual([]);
	});
});

describe("runtime.scoped", () => {
	// A scope needs the user systemd manager; a container has none.
	const userSystemd = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--", "true"]).status === 0;
	test.skipIf(!userSystemd)("runs a command inside its own cgroup with the given ceiling", async () => {
		const result = await scoped("cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.max", { cpuQuotaPct: 150, memMb: 256, tasks: 32 }, { timeoutMs: 20000 });
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe("150000 100000");
	}, 30000);
});

describe("runtime helpers", () => {
	test("tail cuts and flags", () => {
		expect(tail("abcdef", 3)).toEqual({ body: "abc", truncated: true, savedLines: 0 });
		expect(tail("abc", 3)).toEqual({ body: "abc", truncated: false, savedLines: 0 });
	});
	test("dedupeLines collapses a run of identical lines with the count", () => {
		const deduped = dedupeLines(`${"line\n".repeat(999)}line`);
		expect(deduped.body).toBe("line (x1000)");
		expect(deduped.savedLines).toBe(999);
	});
	test("dedupeLines keeps order of repeated lines under the threshold", () => {
		const lines = Array.from({ length: 300 }, (_, i) => `step ${i}`);
		lines.splice(100, 0, "warning");
		const deduped = dedupeLines(lines.join("\n"));
		expect(deduped.body).toBe(lines.join("\n"));
		expect(deduped.savedLines).toBe(0);
	});
	test("dedupeLines collapses duplicates anywhere past the line threshold", () => {
		const lines = Array.from({ length: DEDUPE_LINE_THRESHOLD + 1 }, (_, i) => `row ${i}`);
		lines.splice(200, 0, "dup");
		lines.push("dup");
		const deduped = dedupeLines(lines.join("\n"));
		expect(deduped.body.split("\n")).toContain("dup (x2)");
		expect(deduped.savedLines).toBe(1);
	});
	test("dedupeLines collapses empty lines to one and leaves JSON whole", () => {
		expect(dedupeLines("a\n\n\n\nb")).toEqual({ body: "a\n\nb", savedLines: 2 });
		const doc = "{\n  \"a\": 1,\n  \"a\": 1,\n  \"a\": 1\n}";
		expect(dedupeLines(doc)).toEqual({ body: doc, savedLines: 0 });
		expect(dedupeLines("[1,\n1,\n1]")).toEqual({ body: "[1,\n1,\n1]", savedLines: 0 });
		expect(dedupeLines("{ not json\n{ not json").body).toBe("{ not json (x2)");
	});
	test("tail dedupes before the cut", () => {
		const value = `${"line\n".repeat(999)}line`;
		const cut = tail(value, 3);
		expect(cut).toEqual({ body: "lin", truncated: true, savedLines: 999 });
	});
	test("num falls back on junk and accepts numeric strings", () => {
		expect([num("4", 0), num("x", 7), num(undefined, 7), num(2.5, 0)]).toEqual([4, 7, 7, 2.5]);
	});
	test("str renders values", () => {
		expect([str("a"), str(3), str(null), str(undefined)]).toEqual(["a", "3", "", ""]);
	});
	test("sessionIdOf falls back without a session", () => {
		expect(sessionIdOf({ cwd: "/", sessionManager: { getSessionId: () => "" } })).toBe("nosession");
	});
	test("freeDisplay never returns the user's :1", () => {
		expect(freeDisplay()).toBeGreaterThanOrEqual(100);
	});
	test("freeDisplay on a host without X sockets still starts at 100", () => {
		expect(freeDisplay("/nonexistent/.X11-unix")).toBeGreaterThanOrEqual(100);
	});
});

describe("runtime jobs", () => {
	test("jobsOf lists running and done jobs of the session", async () => {
		const sessionId = `jobs-of-${Date.now()}`;
		const job = startJob(sessionId, "echo done-output", { cwd: "/tmp" });
		const list1 = jobsOf(sessionId);
		expect(list1.map((entry) => entry.id)).toEqual([job.id]);
		await job.done;
		const list2 = jobsOf(sessionId);
		expect(list2).toHaveLength(1);
		expect(list2[0]?.result?.stdout.trim()).toBe("done-output");
		expect(jobsOf(`${sessionId}-other`)).toEqual([]);
	});
});

describe("runtime.ensureXvfb", () => {
	/** A stand-in for the X server: the fields the runtime reads; no process is spawned. */
	const fakeChild = (state: { exitCode?: number | null; pid?: number } = {}): ChildProcess & { display: string } =>
		Object.assign(new EventEmitter(), { exitCode: null, pid: 4242, display: "", unref: () => undefined, kill: () => true, ...state }) as unknown as ChildProcess & {
			display: string;
		};

	test("resolves only after the display accepts connections", async () => {
		try {
			const child = fakeChild();
			let attempts = 0;
			const handle = await ensureXvfb(`xvfb-wait-${Date.now()}`, {
				spawn: () => child,
				connect: async (display) => {
					attempts += 1;
					expect(display).toMatch(/^:1\d\d$/);
					if (attempts < 3) throw new Error("ECONNREFUSED");
				},
				timeoutMs: 1000,
			});
			expect(handle.display).toBe(child.display);
			expect(attempts).toBe(3);
		} finally {
			stopXvfb();
		}
	});

	test("a server that exits at once moves the session to the next display", async () => {
		try {
			const dead = fakeChild({ exitCode: 1 });
			const alive = fakeChild();
			const spawned = [dead, alive];
			const handle = await ensureXvfb(`xvfb-retry-${Date.now()}`, { spawn: () => spawned.shift()!, connect: async () => undefined, timeoutMs: 1000 });
			expect(spawned).toHaveLength(0);
			expect(handle.display).toBe(alive.display);
		} finally {
			stopXvfb();
		}
	});

	test("a display that never accepts connections is an error that names it", async () => {
		try {
			await expect(
				ensureXvfb(`xvfb-none-${Date.now()}`, {
					spawn: () => fakeChild(),
					connect: async () => {
						throw new Error("ECONNREFUSED");
					},
					timeoutMs: 40,
				}),
			).rejects.toThrow(/is not ready/);
		} finally {
			stopXvfb();
		}
	});

	test("a server that cannot be started is reported at once", async () => {
		try {
			const unstarted = fakeChild({ pid: undefined });
			await expect(ensureXvfb(`xvfb-nostart-${Date.now()}`, { spawn: () => unstarted, connect: async () => undefined, timeoutMs: 1000 })).rejects.toThrow(
				/could not be started/,
			);
		} finally {
			stopXvfb();
		}
	});
});
