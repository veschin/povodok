/** Tests of the session workspace paths: full session id, no prefix collisions. */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanSandbox, ensureSandbox, sandboxRoot } from "../src/sandbox";

const SESSION_A = "abcdef1234567890";
const SESSION_B = "abcdef12ffffffff";

afterEach(() => {
  for (const sessionId of [SESSION_A, SESSION_B]) {
    rmSync(join("/tmp/omp-sandbox", sessionId), { recursive: true, force: true });
    rmSync(join(homedir(), ".cache", "omp-sandbox", sessionId), { recursive: true, force: true });
  }
});

describe("sandbox paths", () => {
  test("sandboxRoot uses the full session id", () => {
    expect(sandboxRoot(SESSION_A)).toBe(join("/tmp/omp-sandbox", SESSION_A));
  });

  test("sessions sharing the first eight characters get different roots and disk dirs", () => {
    const a = ensureSandbox(SESSION_A);
    const b = ensureSandbox(SESSION_B);
    expect(a.root).not.toBe(b.root);
    expect(a.disk).not.toBe(b.disk);
    expect(b.root).toBe("/tmp/omp-sandbox/abcdef12ffffffff");
    expect(b.disk).toBe(join(homedir(), ".cache", "omp-sandbox", "abcdef12ffffffff"));
    expect(a.disk).toBe(join(homedir(), ".cache", "omp-sandbox", SESSION_A));
  });

  test("clean removes only the session's own directories", () => {
    ensureSandbox(SESSION_A);
    ensureSandbox(SESSION_B);
    cleanSandbox(SESSION_A);
    const b = ensureSandbox(SESSION_B);
    expect(sandboxRoot(SESSION_A)).toBe("/tmp/omp-sandbox/abcdef1234567890");
    rmSync(sandboxRoot(SESSION_A), { recursive: true, force: true });
    expect(b.root).toBe("/tmp/omp-sandbox/abcdef12ffffffff");
  });
});
