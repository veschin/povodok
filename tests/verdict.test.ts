/** Tests of the scout verdict cache: five-second TTL, fresh bypass, grant invalidation. */
import { describe, expect, test } from "bun:test";
import { getVerdict, setGrant, startedPids, registerStarted } from "../src/verdict";
import type { Grant } from "../src/contract";

const SESSION = "verdict-cache-test";

describe("verdict cache", () => {
	test("two calls for the same path within five seconds share the cached verdict", () => {
		setGrant(SESSION, null);
		const first = getVerdict(SESSION, { path: "/tmp/povodok-verdict" });
		const second = getVerdict(SESSION, { path: "/tmp/povodok-verdict" });
		expect(second).toBe(first);
		expect(first.ttlMs).toBe(5000);
	});

	test("a different path bypasses the cache", () => {
		setGrant(SESSION, null);
		const a = getVerdict(SESSION, { path: "/tmp/povodok-verdict" });
		const b = getVerdict(SESSION, { path: "/tmp/povodok-verdict-other" });
		expect(b).not.toBe(a);
	});

	test("fresh: true recomputes the verdict for the same path", () => {
		setGrant(SESSION, null);
		const cached = getVerdict(SESSION, { path: "/tmp/povodok-verdict" });
		const fresh = getVerdict(SESSION, { path: "/tmp/povodok-verdict", fresh: true });
		expect(fresh).not.toBe(cached);
		expect(fresh.generatedAt).toBeGreaterThanOrEqual(cached.generatedAt);
	});

	test("a profile change through setGrant takes effect within the cache window", () => {
		setGrant(SESSION, null);
		const before = getVerdict(SESSION, { path: "/tmp/povodok-verdict" });
		const grant: Grant = { ramMb: 16384, reason: "the owner asked for a build" };
		setGrant(SESSION, grant);
		const after = getVerdict(SESSION, { path: "/tmp/povodok-verdict" });
		expect(after).not.toBe(before);
		expect(after.reasons.some((reason) => reason.includes("grant") || reason.includes("user is"))).toBe(true);
		expect(after.reasons).not.toEqual(before.reasons);
	});

	test("started pids are tracked per session and bounded", () => {
		setGrant(SESSION, null);
		expect(startedPids(SESSION)).toEqual([]);
		registerStarted(SESSION, 11);
		registerStarted(SESSION, 12);
		expect(startedPids(SESSION)).toEqual([11, 12]);
	});
});
