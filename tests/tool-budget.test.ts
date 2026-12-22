import { afterAll, describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { register, type BudgetDeps } from "../extension/tools/budget";
import type { ToolContext } from "../extension/runtime";
import { computeBudget } from "../src/budget";
import type { Grant, Load, Presence, Verdict } from "../src/contract";
import { getVerdict, setGrant } from "../src/verdict";

// Grants are injected: the real verdict depends on user presence on the host.
const grants = new Map<string, Grant | null>();
const fakeSetGrant: BudgetDeps["setGrant"] = (sessionId, grant) => {
	grants.set(sessionId, grant);
};

// Presence away: profile full, the grant is applied in full.
const awayPresence: Presence = {
	userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: true, signals: [],
};
const load: Load = { cores: 8, load1: 1, busyCores: 1, cpuBusyPct: 15, memTotalMb: 32768, memAvailMb: 2048, gpuUtilPct: null };

const verdictFromGrant = (sessionId: string): Verdict => {
	const { profile, budget, reasons } = computeBudget({ presence: awayPresence, load, grant: grants.get(sessionId) ?? null });
	return {
		profile, budget, presence: awayPresence, load, rivals: [], overlaps: [], reasons, generatedAt: 0, ttlMs: 1000,
	};
};

const ctx: ToolContext = { cwd: "/tmp", sessionManager: { getSessionId: () => "sess-budget" } };

const registered: Array<{
	name: string;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: ToolContext,
	) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}> = [];
/** A schema that takes every method of the chain. */
interface Link {
	optional(): Link;
	describe(): Link;
}
const link: Link = { optional: () => link, describe: () => link };
const makeApi = () => ({
	zod: {
		object: (shape: Record<string, unknown>) => shape,
		string: () => link,
		number: () => link,
		boolean: () => link,
	},
	on: () => {},
	registerTool: (tool: { name: string; execute: unknown }) => {
		registered.push(tool as never);
	},
	getAllTools: () => [],
}) as never as Parameters<typeof register>[0];

// Injected clock for expiry checks.
let clockMs = 1_000_000;
// Tool with an injected store and verdict: deterministic checks.
register(makeApi(), { setGrant: fakeSetGrant, verdict: verdictFromGrant });
// Tool with an injected store, verdict and clock: deterministic expiry checks.
register(makeApi(), {
	setGrant: fakeSetGrant,
	verdict: verdictFromGrant,
	now_ms: () => clockMs,
});
// Tool with the real verdict: exercises the real path without substitutions.
register(makeApi(), {});
const withDeps = registered[registered.length - 3];
const withClock = registered[registered.length - 2];
const realPath = registered[registered.length - 1];
if (!withDeps || !realPath || withDeps.name !== "eval-budget" || realPath.name !== "eval-budget") {
	throw new Error("eval-budget was not registered");
}

const call = (tool: typeof withDeps, params: Record<string, unknown>) =>
	tool.execute("call-1", params, undefined, undefined, ctx);

afterAll(() => {
	setGrant("sess-budget", null);
});

describe("eval-budget: registration", () => {
	test("tool is registered under the name eval-budget", () => {
		expect(withDeps.name).toBe("eval-budget");
		expect(typeof withDeps.execute).toBe("function");
	});
});

describe("eval-budget: iteration 1", () => {
	test("an empty reason is refused with the cause", async () => {
		for (const reason of [undefined, ""]) {
			const r = await call(withDeps, { reason });
			expect(r.isError).toBe(true);
			expect(textOf(r, 0)).toMatch(/^REFUSED POLICY: no justification given\. Call: /);
			expect(textOf(r, 0)).toContain('eval-budget {"reason":');
		}
	});

	test("a non-empty reason sets the grant and returns the verdict as one JSON line", async () => {
		const r = await call(withDeps, { reason: "сборка крупного проекта" });
		expect(r.isError).toBeUndefined();
		const text = textOf(r, 0);
		expect(text.split("\n").length).toBe(1);
		const parsed = JSON.parse(text) as { profile: string; budget: unknown; reasons: string[] };
		expect(parsed.profile).toBe("full");
		expect(typeof parsed.budget).toBe("object");
		expect(Array.isArray(parsed.reasons)).toBe(true);
	});
});

describe("eval-budget: iteration 2", () => {
	test("ram_gb is converted to ramMb", async () => {
		grants.clear();
		const r = await call(withDeps, { ram_gb: 4, reason: "память для сборки" });
		const parsed = JSON.parse(textOf(r, 0)) as { budget: { ramMb: number } };
		expect(parsed.budget.ramMb).toBe(4096);
	});

	test("strings in numeric fields are accepted", async () => {
		grants.clear();
		const r = await call(withDeps, { threads: "4", ram_gb: "2", reason: "строки вместо чисел" });
		expect(r.isError).toBeUndefined();
		const parsed = JSON.parse(textOf(r, 0)) as { budget: { ramMb: number; threads: number } };
		expect(parsed.budget.ramMb).toBe(2048);
		// 4 threads is below the profile default (6 under this load), so it is clamped to the default.
		expect(parsed.budget.threads).toBe(6);
	});

	test("a repeated call overwrites the previous request", async () => {
		grants.clear();
		await call(withDeps, { ram_gb: 4, reason: "первый запрос" });
		const r = await call(withDeps, { ram_gb: 1, reason: "второй запрос" });
		const parsed = JSON.parse(textOf(r, 0)) as { budget: { ramMb: number } };
		// 1 GB is below this profile's default (1024 MB with 2048 MB available), so it is clamped to the default.
		expect(parsed.budget.ramMb).toBe(1024);
		expect(grants.get("sess-budget")?.reason).toBe("второй запрос");
	});

	test("the session verdict contains the request reason", async () => {
		grants.clear();
		const r = await call(withDeps, { ram_gb: 2, reason: "особая причина запроса" });
		const parsed = JSON.parse(textOf(r, 0)) as { reasons: string[] };
		expect(parsed.reasons.join("\n")).toContain("особая причина запроса");
	});

	test("gpu is accepted as a boolean value", async () => {
		grants.clear();
		const r = await call(withDeps, { gpu: true, reason: "обработка изображений" });
		const parsed = JSON.parse(textOf(r, 0)) as { budget: { gpu: boolean } };
		expect(parsed.budget.gpu).toBe(true);
	});

	test("the real verdict without substitutions answers one JSON line", async () => {
		setGrant("sess-budget", null);
		const r = await call(realPath, { reason: "проверка реального пути" });
		expect(r.isError).toBeUndefined();
		const text = textOf(r, 0);
		expect(text.split("\n").length).toBe(1);
		const parsed = JSON.parse(text) as { profile: string; budget: { ramMb: number }; reasons: string[] };
		expect(["full", "limited", "minimal"]).toContain(parsed.profile);
		expect(parsed.budget.ramMb).toBeGreaterThan(0);
		setGrant("sess-budget", null);
	});

	test("the real verdict of this session contains the grant after the call", async () => {
		setGrant("sess-budget", null);
		await call(realPath, { reason: "грант сохранён в вердикте" });
		const v = getVerdict("sess-budget");
		expect(v.budget).toBeDefined();
		setGrant("sess-budget", null);
	});
});

describe("eval-budget: grant expiry", () => {
	test("a fresh grant expires 600 s after it was issued", async () => {
		grants.clear();
		// Real epoch: the grant stays valid while the verdict is recomputed.
		clockMs = Date.now();
		await call(withClock, { ram_gb: 2, reason: "сборка" });
		expect(grants.get("sess-budget")?.expires_at).toBe(clockMs + 600_000);
	});

	test("a re-issued grant refreshes the expiry from the new time", async () => {
		grants.clear();
		clockMs = Date.now();
		await call(withClock, { ram_gb: 2, reason: "первый запрос" });
		clockMs += 500_000;
		const r = await call(withClock, { ram_gb: 2, reason: "второй запрос" });
		const stored = grants.get("sess-budget");
		expect(stored?.expires_at).toBe(clockMs + 600_000);
		expect(stored?.reason).toBe("второй запрос");
		const parsed = JSON.parse(textOf(r, 0)) as { reasons: string[] };
		expect(parsed.reasons.join("\n")).toContain("второй запрос");
		expect(parsed.reasons.join("\n")).not.toContain("grant expired");
	});

	test("an expired grant no longer lifts the budget", async () => {
		grants.clear();
		clockMs = Date.now() - 700_000;
		await call(withClock, { ram_gb: 8, reason: "большая сборка" });
		expect(grants.get("sess-budget")?.expires_at).toBe(clockMs + 600_000);
		// The verdict is computed at call time with the current grant.
		const fresh = verdictFromGrant("sess-budget");
		expect(fresh.budget.ramMb).toBe(1024);
		expect(fresh.reasons).toContain("grant expired");
	});
});
