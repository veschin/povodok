import { describe, expect, test } from "bun:test";
import { register, type Deps } from "../extension/tools/scout";
import type { Api, Schema, ToolContext, ToolDefinition, ToolResult, ZodLike } from "../extension/runtime";
import type { Verdict } from "../src/contract";

let seq = 0;
const fixture = (over: Partial<Verdict> = {}): Verdict => {
  seq += 1;
  return {
    profile: "limited",
    budget: { threads: 2, cpuPct: 100, ramMb: 1228, nice: 5, gpu: false, windows: 0, headlessOnly: true },
    presence: {
      userState: "away",
      activeWindow: null,
      fullscreen: false,
      game: false,
      monitorsOn: false,
      signals: [],
    },
    load: { cores: 8, load1: 1.5, busyCores: 2, cpuBusyPct: 30, memTotalMb: 32768, memAvailMb: 16384, gpuUtilPct: null },
    rivals: [
      { pid: 101, cwd: "/tmp/proj", session: "abcdef1234567890", children: 1 },
      { pid: 102, cwd: null, session: null, children: 0 },
    ],
    overlaps: [],
    reasons: ["user is away"],
    generatedAt: 1765000000000 + seq,
    ttlMs: 5000,
    ...over,
  };
};

const CWD = "/tmp/povodok-scout-cwd";
const SESSION = "scout-test-session";

const ctx = (): ToolContext => ({ cwd: CWD, sessionManager: { getSessionId: () => SESSION } });

interface Query {
  sessionId: string;
  path: string | null;
  fresh: boolean;
}

const schema: Schema = {
  optional: () => schema,
  describe: () => schema,
  min: () => schema,
  max: () => schema,
  int: () => schema,
};

const zod: ZodLike = {
  object: () => schema,
  string: () => schema,
  number: () => schema,
  boolean: () => schema,
  enum: () => schema,
  union: () => schema,
  array: () => schema,
};

const on: Api["on"] = ((_event: string, _handler?: (event: unknown, ctx: unknown) => unknown) =>
  Promise.resolve(undefined)) as Api["on"];

/** Brings the tool up with an injected verdict and records every query to it. */
function setup(deps: Deps = {}): { tool: ToolDefinition; queries: Query[]; exec: (params?: Record<string, unknown>) => Promise<ToolResult> } {
  const queries: Query[] = [];
  let registered: ToolDefinition | null = null;
  const api: Api = {
    zod,
    on,
    registerTool: (tool: ToolDefinition) => {
      registered = tool;
    },
    getAllTools: () => (registered ? [{ name: registered.name }] : []),
    getActiveTools: async () => [],
    setActiveTools: async () => {},
  };
  register(api, {
    ...deps,
    verdict:
      deps.verdict ??
      ((sessionId: string, path: string | null, fresh: boolean) => {
        queries.push({ sessionId, path, fresh });
        return fixture();
      }),
  });
  const tool = registered as ToolDefinition | null;
  if (!tool) throw new Error("registerTool was not called");
  return {
    tool,
    queries,
    exec: (params: Record<string, unknown> = {}) => tool.execute("call-1", params, undefined, undefined, ctx()),
  };
}

interface Parsed {
  profile: string;
  budget: Record<string, unknown>;
  presence: { userState: string; fullscreen: boolean; game: boolean; monitorsOn: boolean; window: string | null };
  load: { cores: number; load1: number; busyCores: number; memAvailMb: number };
  overlaps: string[];
  rivals: number;
  grant_s: number | null;
  reasons: string[];
  tokens_saved?: number;
}
const textOf = (result: ToolResult): string => {
  const block = result.content[0];
  return block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : "";
};

const parse = async (promise: Promise<ToolResult>): Promise<Parsed> => {
  const result = await promise;
  expect(result.isError).toBeUndefined();
  expect(result.content).toHaveLength(1);
  const line = textOf(result);
  expect(line).not.toContain("\n");
  return JSON.parse(line) as Parsed;
};

describe("eval-scout: registration", () => {
  test("tool is registered with an English description and a trigger-first call situation", () => {
    const { tool } = setup();
    expect(tool.name).toBe("eval-scout");
    expect(tool.label.length).toBeGreaterThan(0);
    expect(tool.description.length).toBeGreaterThan(20);
    expect(tool.description).toContain("Example:");
    expect(tool.parameters).toBeDefined();
  });
});

describe("eval-scout: response shape", () => {
  test("a single JSON line with exactly the fields of MVP 5.2", async () => {
    const v = fixture();
    const { exec } = setup({ verdict: () => v });
    const parsed = await parse(exec({}));
    expect(Object.keys(parsed).sort()).toEqual(
      ["profile", "budget", "overlaps", "rivals", "grant_s", "reasons"].sort(),
    );
    expect(parsed.grant_s).toBeNull();
    expect(parsed.profile).toBe("limited");
    expect(parsed.budget).toEqual({
      threads: 2,
      cpuPct: 100,
      ramMb: 1228,
      nice: 5,
      gpu: false,
      windows: 0,
      headlessOnly: true,
    });
    const full = await parse(exec({ verbose: true }));
    expect(Object.keys(full.presence).sort()).toEqual(
      ["userState", "fullscreen", "game", "monitorsOn", "window"].sort(),
    );
    expect(full.presence.userState).toBe("away");
    expect(full.presence.fullscreen).toBe(false);
    expect(full.presence.game).toBe(false);
    expect(full.presence.monitorsOn).toBe(false);
    expect(full.presence.window).toBeNull();
    expect(Object.keys(full.load).sort()).toEqual(["cores", "load1", "busyCores", "memAvailMb"].sort());
    expect(full.load.cores).toBe(8);
    expect(full.load.load1).toBe(1.5);
    expect(full.load.busyCores).toBe(2);
    expect(full.load.memAvailMb).toBe(16384);
    expect(parsed.reasons).toEqual(v.reasons);
  });

  test("verbose carries tokens_saved for the presence and load block, the slim report does not", async () => {
    const v = fixture();
    const { exec } = setup({ verdict: () => v });
    const slim = await parse(exec({}));
    expect("tokens_saved" in slim).toBe(false);
    const full = await parse(exec({ verbose: true }));
    const omitted = JSON.stringify({ presence: full.presence, load: full.load });
    expect(full.tokens_saved).toBe(Math.ceil(omitted.length / 4));
    expect(typeof full.tokens_saved).toBe("number");
    expect(full.tokens_saved).toBeGreaterThan(0);
  });
});

describe("eval-scout: path", () => {
  test("path defaults to the session working directory, the verdict receives it with the session id", async () => {
    const { exec, queries } = setup();
    await parse(exec({}));
    expect(queries).toHaveLength(1);
    expect(queries[0].path).toBe(CWD);
    expect(queries[0].sessionId).toBe(SESSION);
  });

  test("a passed path reaches the verdict", async () => {
    const { exec, queries } = setup();
    await parse(exec({ path: "/tmp/proj" }));
    expect(queries[0].path).toBe("/tmp/proj");
  });

  test("an empty path equals the default", async () => {
    const { exec, queries } = setup();
    await parse(exec({ path: "" }));
    expect(queries[queries.length - 1].path).toBe(CWD);
    await parse(exec({ path: null }));
    expect(queries[queries.length - 1].path).toBe(CWD);
  });
});

describe("eval-scout: recomputed fields", () => {
  test("rivals is recomputed as the number of competing sessions", async () => {
    const { exec } = setup();
    const parsed = await parse(exec({}));
    expect(typeof parsed.rivals).toBe("number");
    expect(parsed.rivals).toBe(2);
    const empty = setup({ verdict: () => fixture({ rivals: [] }) });
    const parsedEmpty = await parse(empty.exec({}));
    expect(parsedEmpty.rivals).toBe(0);
  });

  test("overlaps is empty without a path and filled for a passed path", async () => {
    const { exec } = setup({ verdict: () => fixture({ overlaps: ["session abcdef12 works in /tmp/proj"] }) });
    const withoutPath = await parse(exec({}));
    expect(withoutPath.overlaps).toEqual([]);
    const withPath = await parse(exec({ path: "/tmp/proj" }));
    expect(withPath.overlaps).toEqual(["session abcdef12 works in /tmp/proj"]);
  });
});

describe("eval-scout: fresh", () => {
  test("fresh defaults to false and the verdict source receives it", async () => {
    const { exec, queries } = setup();
    await parse(exec({}));
    await parse(exec({ fresh: true }));
    expect(queries[0].fresh).toBe(false);
    expect(queries[1].fresh).toBe(true);
  });

  test("fresh true forces a second query even for the same path", async () => {
    const { exec, queries } = setup();
    await parse(exec({ path: "/tmp/proj" }));
    await parse(exec({ path: "/tmp/proj", fresh: true }));
    expect(queries).toHaveLength(2);
    expect(queries[1].fresh).toBe(true);
  });
});

describe("eval-scout: hardening", () => {
  test("a verdict error becomes a refusal with the reason and an allowed follow-up", async () => {
    const { exec } = setup({
      verdict: () => {
        throw new Error("sensors unavailable");
      },
    });
    const result = await exec({});
    expect(result.isError).toBe(true);
    const message = textOf(result);
    expect(message).toMatch(/^REFUSED HOST: the verdict failed: sensors unavailable\. Call: /);
    expect(message).toContain("eval-scout {}");
  });

  test("the real getVerdict without Hyprland answers compact JSON without throwing", async () => {
    const { exec } = setup();
    const result = await exec({ path: "/tmp/povodok-scout-real", verbose: true });
    expect(result.isError).toBeUndefined();
    const line = textOf(result);
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(1200);
    const parsed = JSON.parse(line) as Parsed;
    expect(["full", "limited", "minimal"]).toContain(parsed.profile);
    expect(typeof parsed.rivals).toBe("number");
    expect(Array.isArray(parsed.overlaps)).toBe(true);
    expect(Array.isArray(parsed.reasons)).toBe(true);
    expect(typeof parsed.load.cores).toBe("number");
  });
});
