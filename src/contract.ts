/** Shared contracts of the eval-tools proxy. Pure types only. */

export type Profile = "full" | "limited" | "minimal";

export type UserState = "active" | "still" | "away";

export interface Presence {
  /** active: input motion in the probe window or fullscreen/game; still: monitors on, no motion; away: monitors off. */
  userState: UserState;
  activeWindow: string | null;
  fullscreen: boolean;
  game: boolean;
  monitorsOn: boolean;
  /** Human-readable facts behind the state. */
  signals: string[];
}

export interface Load {
  cores: number;
  load1: number;
  busyCores: number;
  cpuBusyPct: number;
  memTotalMb: number;
  memAvailMb: number;
  gpuUtilPct: number | null;
}

export interface Rival {
  pid: number;
  cwd: string | null;
  session: string | null;
  children: number;
}

export interface Budget {
  threads: number;
  cpuPct: number;
  ramMb: number;
  nice: number;
  gpu: boolean;
  /** Windows the agent may open on the desktop; 0 means headless only. */
  windows: number;
  headlessOnly: boolean;
}

export interface Verdict {
  profile: Profile;
  budget: Budget;
  presence: Presence;
  load: Load;
  rivals: Rival[];
  /** Rivals touching the path passed to the scout. */
  overlaps: string[];
  reasons: string[];
  generatedAt: number;
  ttlMs: number;
}

/** A granted raise requested through eval-budget; null when none. */
export interface Grant {
  threads?: number;
  ramMb?: number;
  gpu?: boolean;
  reason: string;
  /** Epoch milliseconds when the grant stops applying; absent means no expiry. */
  expires_at?: number;
}
