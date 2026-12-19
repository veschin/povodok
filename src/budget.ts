import type { Budget, Grant, Load, Presence, Profile } from "./contract";

export interface BudgetInput {
  presence: Presence;
  load: Load;
  grant?: Grant | null;
  /** Current time in epoch milliseconds; defaults to Date.now(). */
  now_ms?: number;
}

export interface BudgetResult {
  profile: Profile;
  budget: Budget;
  reasons: string[];
}

const clamp = (v: number, lo: number, hi: number): number =>
  Math.min(Math.max(v, lo), hi);

const gpuAllowed = (load: Load, presence: Presence): boolean =>
  !presence.game && (load.gpuUtilPct ?? 0) < 30;

const budgetOf = (
  threads: number,
  cpuPct: number,
  ramMb: number,
  nice: number,
  gpu: boolean,
  windows: number,
  headlessOnly: boolean,
): Budget => ({ threads, cpuPct, ramMb, nice, gpu, windows, headlessOnly });

export function computeBudget(input: BudgetInput): BudgetResult {
  const { presence, load } = input;
  const reasons: string[] = [];
  reasons.push(`user state: ${presence.userState}`);
  for (const s of presence.signals) reasons.push(s);
  reasons.push(`load ${load.load1.toFixed(1)} on ${load.cores} cores`);

  const game = presence.game;
  let profile: Profile;
  let budget: Budget;

  if (presence.userState === "away") {
    profile = "full";
    const threads = clamp(
      load.cores - Math.ceil(load.load1) - 1,
      1,
      load.cores - 1,
    );
    budget = budgetOf(
      threads,
      100,
      Math.min(Math.floor(load.memAvailMb * 0.5), 16384),
      5,
      gpuAllowed(load, presence),
      1,
      false,
    );
  } else if (presence.userState === "still") {
    profile = "limited";
    budget = budgetOf(
      Math.max(1, Math.floor((load.cores - load.busyCores) / 2)),
      50,
      Math.min(Math.floor(load.memAvailMb * 0.25), 8192),
      10,
      gpuAllowed(load, presence),
      1,
      false,
    );
  } else if (presence.fullscreen || game) {
    profile = "minimal";
    budget = budgetOf(
      game ? 1 : 2,
      20,
      Math.min(Math.floor(load.memAvailMb * 0.15), 4096),
      19,
      false,
      0,
      true,
    );
  } else {
    profile = "limited";
    budget = budgetOf(
      Math.max(1, Math.floor((load.cores - load.busyCores - 1) / 2)),
      40,
      Math.min(Math.floor(load.memAvailMb * 0.25), 8192),
      15,
      false,
      0,
      true,
    );
  }

  const nowMs = input.now_ms ?? Date.now();
  const grant = input.grant;
  const expired =
    grant !== undefined &&
    grant !== null &&
    grant.expires_at !== undefined &&
    nowMs >= grant.expires_at;
  if (grant && !expired) {
    if (profile === "full") {
      if (grant.threads !== undefined) {
        budget.threads = clamp(grant.threads, budget.threads, load.cores - 1);
      }
      if (grant.ramMb !== undefined) {
        budget.ramMb = clamp(grant.ramMb, budget.ramMb, 32768);
      }
      budget.gpu = grant.gpu ?? budget.gpu;
    }
    reasons.push(
      profile === "full"
        ? `budget granted: ${grant.reason}`
        : `full budget unavailable: user is ${presence.userState}`,
    );
  }
  if (expired) {
    reasons.push("grant expired");
  }

  return { profile, budget, reasons };
}
