/** eval-sandbox: session workspace in tmpfs, large files on disk behind a symlink. */
import { cpSync, lstatSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Verdict } from "../../src/contract";
import { type SandboxPaths, type SandboxStatus, cleanSandbox, dirSize, ensureSandbox, sandboxRoot, sandboxStatus } from "../../src/sandbox";
import { runningJobs } from "../runtime";
import { getVerdict } from "../../src/verdict";
import { type Api, refused, sessionIdOf, str, type ToolContext } from "../runtime";

/** One running background job, as needed by the clean guard. */
export interface RunningJob {
  id: string;
  command: string;
}

interface Deps {
  verdict?: (sessionId: string) => Verdict;
  /** Running background jobs of a session; empty when none. */
  jobs?: (sessionId: string) => RunningJob[];
}

type SandboxState =
  | { kind: "paths"; state: SandboxPaths }
  | { kind: "status"; state: SandboxStatus }
  | { kind: "spill"; moved: string[] };

/** Cross-device rename fails with EXDEV: fall back to copy, then remove the source. */
function moveToDisk(source: string, target: string): void {
  try {
    renameSync(source, target);
  } catch {
    cpSync(source, target, { recursive: true });
    rmSync(source, { recursive: true, force: true });
  }
}

const SPILL_BYTES = 64 * 1024 * 1024;

function spillLocally(sessionId: string): string[] {
  const root = sandboxRoot(sessionId);
  ensureSandbox(sessionId);
  const disk = join(homedir(), ".cache", "omp-sandbox", sessionId);
  const moved: string[] = [];
  for (const entry of readdirSync(root)) {
    if (entry === "big") continue;
    const source = join(root, entry);
    const status = lstatSync(source);
    if (!status.isDirectory() || status.isSymbolicLink()) continue;
    if (dirSize(source) < SPILL_BYTES) continue;
    const target = join(disk, entry);
    rmSync(target, { recursive: true, force: true });
    moveToDisk(source, target);
    symlinkSync(target, source, "dir");
    moved.push(entry);
  }
  return moved;
}

function describe(action: string, sessionId: string, verdict: Verdict): SandboxState {
  if (action === "status") {
    const budgetBytes = verdict.budget.ramMb * 1024 * 1024;
    return { kind: "status", state: sandboxStatus(sessionId, budgetBytes) };
  }
  if (action === "spill") {
    return { kind: "spill", moved: spillLocally(sessionId) };
  }
  return { kind: "paths", state: ensureSandbox(sessionId) };
}

export function register(pi: Api, deps: Deps = {}): void {
  pi.registerTool({
    name: "eval-sandbox",
    label: "eval-sandbox",
    description:
      "Session workspace: tmpfs paths, disk status, spill, clean. Example: {}",
    parameters: pi.zod.object({
      action: pi.zod
        .enum(["path", "status", "spill", "clean"])
        .optional()
        .describe("path: the workspace directory for temporary files; status: its space; spill: a file for a large output; clean: remove the workspace."),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx: ToolContext) {
      const raw = str((params ?? {}).action);
      const known = ["path", "status", "spill", "clean"];
      const action = known.includes(raw) ? raw : "path";
      const sessionId = sessionIdOf(ctx);
      const verdict = deps.verdict ? deps.verdict(sessionId) : getVerdict(sessionId);
      if (action === "clean") {
        const running = deps.jobs ? deps.jobs(sessionId) : runningJobs(sessionId);
        if (running.length > 0) {
          const list = running.map((job) => job.id).join(", ");
          return refused(
            "STATE",
            `background jobs still run: ${list}`,
            'eval-sandbox {"action": "clean"}',
          );
        }
        cleanSandbox(sessionId);
        return {
          content: [{ type: "text", text: "Workspace removed" }],
        };
      }
      const outcome = describe(action, sessionId, verdict);
      if (outcome.kind === "spill") {
        const moved = outcome.moved.map((name) => join("big", name));
        return {
          content: [
            {
              type: "text",
              text:
                moved.length === 0
                  ? "No heavy directories, nothing to move"
                  : `Moved to big: ${moved.join(", ")}`,
            },
          ],
          details: { moved: outcome.moved },
        };
      }
      if (outcome.kind === "status") {
        const s = outcome.state;
        const lines = [
          `root: ${s.root}`,
          `ramBytes: ${s.ramBytes}`,
          `diskBytes: ${s.diskBytes}`,
          `budgetBytes: ${s.budgetBytes}`,
          `overBudget: ${s.overBudget ? "yes" : "no"}`,
        ];
        return { content: [{ type: "text", text: lines.join("\n") }], details: { ...s } };
      }
      const s = outcome.state;
      const lines = [`root: ${s.root}`, `disk: ${s.disk}`, `big: ${s.big}`];
      return { content: [{ type: "text", text: lines.join("\n") }], details: { ...s } };
    },
  });
}
