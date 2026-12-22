/** Tests of the eval-sandbox tool: pure workspaces, injected verdict. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Verdict } from "../src/contract";
import { register } from "../extension/tools/sandbox";

const SESSION = "testsandbox-0000";
const ROOT = "/tmp/omp-sandbox/testsandbox-0000";
const DISK = join(homedir(), ".cache", "omp-sandbox", "testsandbox-0000");

function verdictWith(ramMb: number): Verdict {
  return {
    profile: "full",
    budget: { threads: 4, cpuPct: 200, ramMb, nice: 5, gpu: false, windows: 0, headlessOnly: true },
    presence: { userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: false, signals: [] },
    load: { cores: 8, load1: 0, busyCores: 0, cpuBusyPct: 0, memTotalMb: 0, memAvailMb: 0, gpuUtilPct: null },
    rivals: [],
    overlaps: [],
    reasons: [],
    generatedAt: 0,
    ttlMs: 1000,
  };
}

/** A schema that takes every method of the chain. */
interface Link {
  optional(): Link;
  describe(): Link;
}
const link: Link = { optional: () => link, describe: () => link };

function makeApi() {
  const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown>; description: string }> = [];
  return {
    tools,
    zod: {
      object: (shape: Record<string, unknown>) => ({ shape, optional: () => shape }),
      string: () => link,
      number: () => link,
      boolean: () => link,
      enum: () => link,
    },
    on: () => {},
    registerTool: (tool: never) => tools.push(tool as (typeof tools)[number]),
    getAllTools: () => tools.map((t) => ({ name: t.name })),
  };
}

const ctx = { cwd: tmpdir(), sessionManager: { getSessionId: () => SESSION } };

async function call(
  params: Record<string, unknown>,
  verdict?: Verdict,
  jobs?: Array<{ id: string; command: string }>,
) {
  const api = makeApi();
  const deps: Record<string, unknown> = verdict ? { verdict: () => verdict } : {};
  if (jobs) deps.jobs = () => jobs;
  register(api as never, deps);
  const tool = api.tools.find((t) => t.name === "eval-sandbox");
  if (!tool) throw new Error("eval-sandbox not registered");
  return (await tool.execute("call-1", params, undefined, undefined, ctx as never)) as {
    content: Array<{ text: string }>;
    isError?: boolean;
    details?: Record<string, unknown>;
  };
}

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(DISK, { recursive: true, force: true });
});

describe("eval-sandbox", () => {
  test("path returns three fields and creates directories with the big symlink", async () => {
    const result = await call({ action: "path" });
    expect(result.isError).toBeFalsy();
    expect(result.details).toEqual({ root: ROOT, disk: DISK, big: join(ROOT, "big") });
    expect(existsSync(ROOT)).toBe(true);
    expect(existsSync(DISK)).toBe(true);
    expect(lstatSync(join(ROOT, "big")).isSymbolicLink()).toBe(true);
  });

  test("status returns five fields with the budget from the verdict", async () => {
    mkdirSync(join(ROOT, "work"), { recursive: true });
    writeFileSync(join(ROOT, "work", "a.txt"), "x".repeat(1000));
    mkdirSync(join(DISK, "keep"), { recursive: true });
    writeFileSync(join(DISK, "keep", "b.bin"), "y".repeat(500));
    const result = await call({ action: "status" }, verdictWith(64));
    expect(result.isError).toBeFalsy();
    expect(result.details).toEqual({
      root: ROOT,
      // dirSize counts the big symlink itself (its target path length).
      ramBytes: 1000 + Buffer.byteLength(DISK),
      diskBytes: 500,
      budgetBytes: 64 * 1024 * 1024,
      overBudget: false,
    });
  });

  test("clean returns a done line and removes both directories", async () => {
    mkdirSync(ROOT, { recursive: true });
    mkdirSync(DISK, { recursive: true });
    const result = await call({ action: "clean" });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toBe("Workspace removed");
    expect(existsSync(ROOT)).toBe(false);
    expect(existsSync(DISK)).toBe(false);
  });

  test("spill moves a heavy directory to disk and leaves a link", async () => {
    mkdirSync(join(ROOT, "heavy"), { recursive: true });
    // Sparse file of 65 MB: real disk cost is near zero.
    writeFileSync(join(ROOT, "heavy", "blob"), "");
    truncateSync(join(ROOT, "heavy", "blob"), 68157440);
    const result = await call({ action: "spill" });
    expect(result.isError).toBeFalsy();
    expect(result.details).toEqual({ moved: ["heavy"] });
    expect(lstatSync(join(ROOT, "heavy")).isSymbolicLink()).toBe(true);
    expect(statSync(join(DISK, "heavy", "blob")).size).toBe(68157440);
  });

  test("clean is refused while the session has running background jobs", async () => {
    mkdirSync(ROOT, { recursive: true });
    mkdirSync(DISK, { recursive: true });
    const result = await call({ action: "clean" }, undefined, [
      { id: "job-1", command: "sh -c sleep 30" },
    ]);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("REFUSED STATE: background jobs still run: job-1");
    expect(result.content[0]?.text).toContain('Call: eval-sandbox {"action": "clean"}');
    expect(existsSync(ROOT)).toBe(true);
    expect(existsSync(DISK)).toBe(true);
  });

  test("clean proceeds once no jobs are running", async () => {
    mkdirSync(ROOT, { recursive: true });
    const result = await call({ action: "clean" }, undefined, []);
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toBe("Workspace removed");
    expect(existsSync(ROOT)).toBe(false);
  });

  test("spill keeps light directories in place", async () => {
    mkdirSync(join(ROOT, "light"), { recursive: true });
    writeFileSync(join(ROOT, "light", "small"), "abc");
    const result = await call({ action: "spill" });
    expect(result.details).toEqual({ moved: [] });
    expect(lstatSync(join(ROOT, "light")).isSymbolicLink()).toBe(false);
  });

  test("unknown action behaves as path", async () => {
    const result = await call({ action: "nonsense" });
    expect(result.isError).toBeFalsy();
    expect(result.details).toEqual({ root: ROOT, disk: DISK, big: join(ROOT, "big") });
  });

  test("missing action defaults to path", async () => {
    const result = await call({});
    expect(result.details).toEqual({ root: ROOT, disk: DISK, big: join(ROOT, "big") });
  });

  test("repeated path is idempotent", async () => {
    await call({ action: "path" });
    const second = await call({ action: "path" });
    expect(second.isError).toBeFalsy();
    expect(lstatSync(join(ROOT, "big")).isSymbolicLink()).toBe(true);
    expect(second.details).toEqual({ root: ROOT, disk: DISK, big: join(ROOT, "big") });
    await call({ action: "path" });
    expect(existsSync(join(ROOT, "big"))).toBe(true);
  });

  test("status without an injected verdict reads the real one without throwing", async () => {
    const result = await call({ action: "status" });
    expect(result.isError).toBeFalsy();
    expect(result.details?.root).toBe(ROOT);
  });
});
