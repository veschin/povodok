/** Session workspaces: small files in tmpfs, large ones on disk behind a symlink. */
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface SandboxPaths {
  /** tmpfs root of the session: /tmp/omp-sandbox/<session>. */
  root: string;
  /** Directory on disk for large artifacts. */
  disk: string;
  /** Symlink root/big -> disk. */
  big: string;
}

export interface SandboxStatus {
  root: string;
  ramBytes: number;
  diskBytes: number;
  budgetBytes: number;
  overBudget: boolean;
}

const TMP_ROOT = "/tmp/omp-sandbox";
const DISK_ROOT = join(homedir(), ".cache", "omp-sandbox");

export function sandboxRoot(sessionId: string): string {
  return join(TMP_ROOT, sessionId);
}

export function ensureSandbox(sessionId: string): SandboxPaths {
  const root = sandboxRoot(sessionId);
  const disk = join(DISK_ROOT, sessionId);
  mkdirSync(disk, { recursive: true });
  mkdirSync(root, { recursive: true });
  const big = join(root, "big");
  if (!existsSync(big)) symlinkSync(disk, big, "dir");
  return { root, disk, big };
}

/** Byte size of a tree, capped by entry count; symlinks are not followed. */
export function dirSize(path: string, maxEntries = 50000): number {
  let total = 0;
  let seen = 0;
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= maxEntries) return;
      seen += 1;
      const full = join(current, entry);
      try {
        const status = lstatSync(full);
        if (status.isDirectory()) walk(full);
        else total += status.size;
      } catch {
        /* vanished between listing and stat */
      }
    }
  };
  walk(path);
  return total;
}

export function sandboxStatus(sessionId: string, budgetBytes: number): SandboxStatus {
  const { root, disk } = ensureSandbox(sessionId);
  const ramBytes = dirSize(root);
  const diskBytes = existsSync(disk) ? dirSize(disk) : 0;
  return { root, ramBytes, diskBytes, budgetBytes, overBudget: ramBytes > budgetBytes };
}

export function cleanSandbox(sessionId: string): void {
  rmSync(sandboxRoot(sessionId), { recursive: true, force: true });
  rmSync(join(DISK_ROOT, sessionId), { recursive: true, force: true });
}
