/** The scout verdict: budget, presence and rivals, cached per session. */
import { computeBudget } from "./budget";
import type { Grant, Rival, Verdict } from "./contract";
import { homedir } from "node:os";
import { readLoad, readPresence, readRivals } from "./host";

export interface VerdictOptions {
  /** Folder the agent is about to touch; rivals inside it are reported. */
  path?: string | null;
  /** Recompute the verdict even when the cached one is still within the TTL. */
  fresh?: boolean;
}

const TTL_MS = 5000;
const RIVALS_TTL_MS = 5000;

const grants = new Map<string, Grant | null>();
const started = new Map<string, number[]>();
const cache = new Map<string, { at: number; path: string | null; verdict: Verdict }>();
let rivalsCache: { at: number; rows: Rival[] } | null = null;

function overlaps(path: string, rivals: Rival[]): string[] {
  const home = homedir();
  const result: string[] = [];
  for (const rival of rivals) {
    const cwd = rival.cwd;
    if (!cwd || cwd === home) continue;
    const inside = path === cwd || path.startsWith(`${cwd}/`) || cwd.startsWith(`${path}/`);
    if (!inside) continue;
    const who = rival.session ? `session ${rival.session.slice(0, 8)}` : `process ${rival.pid}`;
    result.push(`${who} works in ${cwd}`);
  }
  return result;
}

/** Current verdict for a session. Reads /proc and the sampler state; never spawns. */
export function getVerdict(sessionId: string, options: VerdictOptions = {}): Verdict {
  const now = Date.now();
  const path = options.path ?? null;
  const hit = options.fresh ? undefined : cache.get(sessionId);
  if (hit && now - hit.at <= TTL_MS && hit.path === path) return hit.verdict;
  const load = readLoad();
  const presence = readPresence();
  if (!rivalsCache || now - rivalsCache.at > RIVALS_TTL_MS) {
    rivalsCache = { at: now, rows: readRivals(process.pid) };
  }
  const rivals = rivalsCache.rows;
  const { profile, budget, reasons } = computeBudget({ presence, load, grant: grants.get(sessionId) ?? null });
  const verdict: Verdict = {
    profile,
    budget,
    presence,
    load,
    rivals,
    overlaps: path ? overlaps(path, rivals) : [],
    reasons,
    generatedAt: now,
    ttlMs: TTL_MS,
  };
  cache.set(sessionId, { at: now, path, verdict });
  return verdict;
}

export function setGrant(sessionId: string, grant: Grant | null): void {
  if (grant) grants.set(sessionId, grant);
  else grants.delete(sessionId);
  cache.delete(sessionId);
}

/** The grant of a session, or null when none was issued. */
export function getGrant(sessionId: string): Grant | null {
  return grants.get(sessionId) ?? null;
}

/** PIDs started by this session's own tools; only these may be killed. */
export function registerStarted(sessionId: string, pid: number): void {
  const list = started.get(sessionId) ?? [];
  list.push(pid);
  started.set(sessionId, list.slice(-256));
}

export function startedPids(sessionId: string): number[] {
  return started.get(sessionId) ?? [];
}
