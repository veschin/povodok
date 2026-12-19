import { describe, expect, test } from "bun:test";
import { computeBudget, type BudgetInput } from "../src/budget";
import type { Load, Presence } from "../src/contract";

const presence = (over: Partial<Presence> = {}): Presence => ({
  userState: "away",
  activeWindow: null,
  fullscreen: false,
  game: false,
  monitorsOn: true,
  signals: [],
  ...over,
});

const load = (over: Partial<Load> = {}): Load => ({
  cores: 8,
  load1: 1.5,
  busyCores: 2,
  cpuBusyPct: 30,
  memTotalMb: 32768,
  memAvailMb: 16384,
  gpuUtilPct: null,
  ...over,
});

const input = (over: Partial<BudgetInput> = {}): BudgetInput => ({
  presence: presence(),
  load: load(),
  grant: null,
  ...over,
});

describe("computeBudget: away state", () => {
  test("full profile and base resources", () => {
    const r = computeBudget(input());
    expect(r.profile).toBe("full");
    expect(r.budget).toEqual({
      threads: 5, // 8 - ceil(1.5) - 1 = 5
      cpuPct: 100,
      ramMb: 8192, // min(16384*0.5, 16384)
      nice: 5,
      gpu: true,
      windows: 1,
      headlessOnly: false,
    });
  });

  test("threads at least 1 under heavy load", () => {
    const r = computeBudget(input({ load: load({ load1: 20 }) }));
    expect(r.budget.threads).toBe(1);
  });

  test("threads at most cores - 1 under zero load", () => {
    const r = computeBudget(input({ load: load({ load1: 0 }) }));
    expect(r.budget.threads).toBe(7);
  });

  test("memory capped at half of available", () => {
    const r = computeBudget(input({ load: load({ memAvailMb: 100000 }) }));
    expect(r.budget.ramMb).toBe(16384);
  });

  test("gpu allowed when idle, but a game blocks it", () => {
    const r = computeBudget(
      input({ presence: presence({ userState: "away", game: true }) }),
    );
    expect(r.budget.gpu).toBe(false);
  });
});

describe("computeBudget: still state", () => {
  test("limited profile and half of free cores", () => {
    const r = computeBudget(input({ presence: presence({ userState: "still" }) }));
    expect(r.profile).toBe("limited");
    expect(r.budget).toEqual({
      threads: 3, // floor((8-2)/2)
      cpuPct: 50,
      ramMb: 4096, // min(16384*0.25, 8192)
      nice: 10,
      gpu: true,
      windows: 1,
      headlessOnly: false,
    });
  });

  test("threads at least 1 when all cores are busy", () => {
    const r = computeBudget(
      input({ presence: presence({ userState: "still" }), load: load({ busyCores: 8 }) }),
    );
    expect(r.budget.threads).toBe(1);
  });

  test("gpu blocked at high utilization", () => {
    const r = computeBudget(
      input({
        presence: presence({ userState: "still" }),
        load: load({ gpuUtilPct: 45 }),
      }),
    );
    expect(r.budget.gpu).toBe(false);
  });

  test("gpu allowed with null utilization and no game", () => {
    const r = computeBudget(
      input({ presence: presence({ userState: "still" }), load: load({ gpuUtilPct: null }) }),
    );
    expect(r.budget.gpu).toBe(true);
  });
});

describe("computeBudget: active state with a game or fullscreen", () => {
  test("a game gives minimal profile with one thread", () => {
    const r = computeBudget(
      input({ presence: presence({ userState: "active", game: true }) }),
    );
    expect(r.profile).toBe("minimal");
    expect(r.budget).toEqual({
      threads: 1,
      cpuPct: 20,
      ramMb: 2457, // floor(16384*0.15)
      nice: 19,
      gpu: false,
      windows: 0,
      headlessOnly: true,
    });
  });

  test("fullscreen without a game gives two threads", () => {
    const r = computeBudget(
      input({ presence: presence({ userState: "active", fullscreen: true }) }),
    );
    expect(r.profile).toBe("minimal");
    expect(r.budget.threads).toBe(2);
    expect(r.budget.gpu).toBe(false);
    expect(r.budget.windows).toBe(0);
    expect(r.budget.headlessOnly).toBe(true);
  });

  test("memory capped at 4096 with a large amount of available memory", () => {
    const r = computeBudget(
      input({
        presence: presence({ userState: "active", game: true }),
        load: load({ memAvailMb: 100000 }),
      }),
    );
    expect(r.budget.ramMb).toBe(4096);
  });
});

describe("computeBudget: active without fullscreen and game", () => {
  test("limited profile with a lowered priority", () => {
    const r = computeBudget(
      input({
        presence: presence({ userState: "active", signals: ["audio is playing"] }),
      }),
    );
    expect(r.profile).toBe("limited");
    expect(r.budget).toEqual({
      threads: 2, // floor((8-2-1)/2)
      cpuPct: 40,
      ramMb: 4096,
      nice: 15,
      gpu: false,
      windows: 0,
      headlessOnly: true,
    });
  });

  test("threads at least 1 when fully busy", () => {
    const r = computeBudget(
      input({ presence: presence({ userState: "active" }), load: load({ busyCores: 8 }) }),
    );
    expect(r.budget.threads).toBe(1);
  });
});

describe("computeBudget: budget grant", () => {
  test("on the full profile raises threads and memory within limits", () => {
    const r = computeBudget(
      input({
        grant: { threads: 7, ramMb: 65536, gpu: true, reason: "project build" },
      }),
    );
    expect(r.budget.threads).toBe(7);
    expect(r.budget.ramMb).toBe(32768);
    expect(r.budget.gpu).toBe(true);
    expect(r.reasons).toContain("budget granted: project build");
  });

  test("on the full profile never lowers resources below the base", () => {
    const r = computeBudget(
      input({
        grant: { threads: 1, ramMb: 512, reason: "small task" },
      }),
    );
    expect(r.budget.threads).toBe(5);
    expect(r.budget.ramMb).toBe(8192);
  });

  test("gpu from the grant applies when it has no explicit value", () => {
    const r = computeBudget(
      input({ grant: { gpu: false, reason: "no acceleration" } }),
    );
    expect(r.budget.gpu).toBe(false);
  });

  test("on a limited profile the grant does not change resources", () => {
    const r = computeBudget(
      input({
        presence: presence({ userState: "still" }),
        grant: { threads: 8, ramMb: 65536, gpu: true, reason: "tests" },
      }),
    );
    expect(r.budget.threads).toBe(3);
    expect(r.budget.ramMb).toBe(4096);
    expect(r.budget.gpu).toBe(true); // base value is kept: gpu applies only on full
    expect(r.reasons).toContain(
      "full budget unavailable: user is still",
    );
  });

  test("gpu from the grant is not applied outside the full profile", () => {
    const r = computeBudget(
      input({
        presence: presence({ userState: "still" }),
        load: load({ gpuUtilPct: 80 }),
        grant: { gpu: true, reason: "rendering" },
      }),
    );
    expect(r.budget.gpu).toBe(false);
  });

  test("grant: undefined means no grant", () => {
    const r = computeBudget(input({ grant: undefined }));
    expect(r.reasons.every((s) => !s.startsWith("budget granted"))).toBe(true);
  });
});

describe("computeBudget: grant expiry", () => {
  // Away profile on 8 cores with 16384 MB available: base budget is 5 threads / 8192 MB.
  const expiring = (msLeft: number): BudgetInput["grant"] => ({
    threads: 7,
    ramMb: 16384,
    reason: "project build",
    expires_at: msLeft,
  });

  test("a grant applies before its expiry", () => {
    const r = computeBudget(input({ grant: expiring(600_000), now_ms: 0 }));
    expect(r.budget.threads).toBe(7);
    expect(r.budget.ramMb).toBe(16384);
    expect(r.reasons).toContain("budget granted: project build");
    expect(r.reasons).not.toContain("grant expired");
  });

  test("a grant applies at 1 ms before expiry", () => {
    const r = computeBudget(input({ grant: expiring(600_000), now_ms: 599_999 }));
    expect(r.budget.threads).toBe(7);
    expect(r.reasons).toContain("budget granted: project build");
    expect(r.reasons).not.toContain("grant expired");
  });

  test("a grant does not apply at its expiry timestamp", () => {
    const r = computeBudget(input({ grant: expiring(600_000), now_ms: 600_000 }));
    expect(r.budget.threads).toBe(5);
    expect(r.budget.ramMb).toBe(8192);
    expect(r.reasons).toContain("grant expired");
    expect(r.reasons.every((s) => !s.startsWith("budget granted"))).toBe(true);
  });

  test("a grant stays expired well past the deadline", () => {
    const r = computeBudget(input({ grant: expiring(600_000), now_ms: 1_200_000 }));
    expect(r.reasons).toContain("grant expired");
    expect(r.budget.ramMb).toBe(8192);
  });

  test("a grant without expires_at never expires", () => {
    const r = computeBudget(
      input({ grant: { threads: 7, reason: "old grant" }, now_ms: 99_999_999 }),
    );
    expect(r.budget.threads).toBe(7);
    expect(r.reasons).toContain("budget granted: old grant");
  });

  test("a null grant never reports expiry", () => {
    const r = computeBudget(input({ grant: null, now_ms: 600_000 }));
    expect(r.reasons).not.toContain("grant expired");
  });
});

describe("computeBudget: reasons and signals", () => {
  test("reasons contain the state, signals and load", () => {
    const r = computeBudget(
      input({
        presence: presence({
          userState: "still",
          signals: ["no input motion for 10 minutes", "monitors are on"],
        }),
        load: load({ load1: 2.34, cores: 8 }),
      }),
    );
    expect(r.reasons).toEqual([
      "user state: still",
      "no input motion for 10 minutes",
      "monitors are on",
      "load 2.3 on 8 cores",
    ]);
  });

  test("empty signals give the minimal set of reasons", () => {
    const r = computeBudget(input({ presence: presence({ signals: [] }) }));
    expect(r.reasons).toEqual([
      "user state: away",
      "load 1.5 on 8 cores",
    ]);
  });

  test("each grant reason lands in reasons", () => {
    const r = computeBudget(
      input({ grant: { reason: "long analysis" } }),
    );
    expect(r.reasons).toContain("budget granted: long analysis");
  });
});
