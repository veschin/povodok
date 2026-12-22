import { describe, expect, test } from "bun:test";
import {
  DEFAULT_LIMITS,
  TIER,
  capParallelFlags,
  classifyCommand,
  limitsFor,
  wrapCommand,
  splitSegments,
  type CommandClass,
  type Limits,
} from "../src/defaults";

describe("classifyCommand", () => {
  test("empty string is unknown", () => {
    expect(classifyCommand("")).toBe("unknown");
  });
  test("whitespace only is unknown", () => {
    expect(classifyCommand("   \t ")).toBe("unknown");
  });
  test("cargo test is test", () => {
    expect(classifyCommand("cargo test --release")).toBe("test");
  });
  test("cargo build is build, not test", () => {
    expect(classifyCommand("cargo build")).toBe("build");
  });
  test("pytest is test", () => {
    expect(classifyCommand("pytest -q")).toBe("test");
  });
  test("vitest is test", () => {
    expect(classifyCommand("vitest run")).toBe("test");
  });
  test("npm test is test", () => {
    expect(classifyCommand("npm test")).toBe("test");
  });
  test("pnpm run test is test", () => {
    expect(classifyCommand("pnpm run test")).toBe("test");
  });
  test("yarn test is test", () => {
    expect(classifyCommand("yarn test")).toBe("test");
  });
  test("make test is test", () => {
    expect(classifyCommand("make test")).toBe("test");
  });
  test("ctest is test", () => {
    expect(classifyCommand("ctest .")).toBe("test");
  });
  test("phpunit is test", () => {
    expect(classifyCommand("phpunit tests/")).toBe("test");
  });
  test("make alone is build", () => {
    expect(classifyCommand("make -j4")).toBe("build");
  });
  test("a managed-skills script path is skill", () => {
    expect(classifyCommand("python3 /home/user/.omp/agent/managed-skills/deploy/scripts/x.py")).toBe("skill");
  });
  test("a skills script path is skill", () => {
    expect(classifyCommand("bash /home/user/.omp/agent/skills/diagrams/scripts/render.sh")).toBe("skill");
  });
  test("an ordinary python script is python, not skill", () => {
    expect(classifyCommand("python3 /home/user/project/tools/calibrate.ts")).toBe("python");
  });
  test("cmake is build", () => {
    expect(classifyCommand("cmake .")).toBe("build");
  });
  test("tsc is build", () => {
    expect(classifyCommand("tsc -p tsconfig.json")).toBe("build");
  });
  test("npm run build is build", () => {
    expect(classifyCommand("npm run build")).toBe("build");
  });
  test("gcc is build", () => {
    expect(classifyCommand("gcc main.c")).toBe("build");
  });
  test("mvn package is build", () => {
    expect(classifyCommand("mvn package")).toBe("build");
  });
  test("go build is build", () => {
    expect(classifyCommand("go build ./...")).toBe("build");
  });
  test("ffmpeg is encode", () => {
    expect(classifyCommand("ffmpeg -i a.mkv b.mp4")).toBe("encode");
  });
  test("zstd is encode", () => {
    expect(classifyCommand("zstd big.log")).toBe("encode");
  });
  test("chromium is browser", () => {
    expect(classifyCommand("chromium --headless about:blank")).toBe("browser");
  });
  test("playwright is browser", () => {
    expect(classifyCommand("playwright codegen")).toBe("browser");
  });
  test("docker is container", () => {
    expect(classifyCommand("docker ps")).toBe("container");
  });
  test("kubectl is container", () => {
    expect(classifyCommand("kubectl get pods")).toBe("container");
  });
  test("psql is db", () => {
    expect(classifyCommand("psql -c 'select 1'")).toBe("db");
  });
  test("sqlite3 is db", () => {
    expect(classifyCommand("sqlite3 db.sqlite")).toBe("db");
  });
  test("curl is network", () => {
    expect(classifyCommand("curl https://example.test")).toBe("network");
  });
  test("rsync is network", () => {
    expect(classifyCommand("rsync -a a b")).toBe("network");
  });
  test("python3 is python", () => {
    expect(classifyCommand("python3 script.py")).toBe("python");
  });
  test("uv is python", () => {
    expect(classifyCommand("uv sync")).toBe("python");
  });
  test("node is node", () => {
    expect(classifyCommand("node index.js")).toBe("node");
  });
  test("bun is node", () => {
    expect(classifyCommand("bun run dev")).toBe("node");
  });
  test("deno is node", () => {
    expect(classifyCommand("deno task start")).toBe("node");
  });
  test("omp is a bun program and therefore node", () => {
    expect(classifyCommand("omp -p prompt")).toBe("node");
  });
  test("ls is light", () => {
    expect(classifyCommand("ls -la")).toBe("light");
  });
  test("command after cd x && keeps the head class", () => {
    expect(classifyCommand("cd /tmp && cargo test")).toBe("test");
    expect(classifyCommand("cd build && make")).toBe("build");
  });
  test("command after assignments keeps the head class", () => {
    expect(classifyCommand("FOO=1 BAR=2 ffmpeg -i a b")).toBe("encode");
  });
  test("command after nice/env prefix keeps the head class", () => {
    expect(classifyCommand("nice -n 5 curl example.test")).toBe("network");
    expect(classifyCommand("env FOO=1 python3 x.py")).toBe("python");
  });

  test("paths, wrappers and combined shell flags reach the runtime class", () => {
    expect(classifyCommand("/usr/bin/bun --version")).toBe("node");
    expect(classifyCommand("./node_modules/.bin/tsc --noEmit")).toBe("build");
    expect(classifyCommand("/usr/bin/go build ./...")).toBe("build");
    expect(classifyCommand("go version")).toBe("build");
    expect(classifyCommand("cargo fmt")).toBe("build");
    expect(classifyCommand("bunx tsc --noEmit")).toBe("node");
    expect(classifyCommand("timeout 5 bun test")).toBe("node");
    expect(classifyCommand("bash -lc 'bun test'")).toBe("node");
    expect(classifyCommand("/home/user/.bun/bin/omp --version")).toBe("node");
  });
});

describe("DEFAULT_LIMITS", () => {
  test("covers every class with the agreed values", () => {
    const expected: Record<CommandClass, Limits> = {
      light: { threads: 1, cpuQuotaPct: 50, memMb: 640, cpuSeconds: 20, nice: 10 },
      skill: { threads: 1, cpuQuotaPct: 100, memMb: 1024, cpuSeconds: 300, nice: 10 },
      build: { threads: 2, cpuQuotaPct: 200, memMb: 2048, cpuSeconds: 600, nice: 10 },
      test: { threads: 2, cpuQuotaPct: 200, memMb: 1024, cpuSeconds: 300, nice: 10 },
      encode: { threads: 2, cpuQuotaPct: 200, memMb: 512, cpuSeconds: 300, nice: 15 },
      python: { threads: 1, cpuQuotaPct: 100, memMb: 512, cpuSeconds: 60, nice: 10 },
      node: { threads: 2, cpuQuotaPct: 200, memMb: 1024, cpuSeconds: 300, nice: 10 },
      browser: { threads: 1, cpuQuotaPct: 100, memMb: 512, cpuSeconds: 120, nice: 15 },
      network: { threads: 1, cpuQuotaPct: 50, memMb: 640, cpuSeconds: 30, nice: 10 },
      container: { threads: 1, cpuQuotaPct: 100, memMb: 256, cpuSeconds: 60, nice: 10 },
      db: { threads: 1, cpuQuotaPct: 100, memMb: 512, cpuSeconds: 60, nice: 10 },
      unknown: { threads: 1, cpuQuotaPct: 50, memMb: 640, cpuSeconds: 30, nice: 10 },
    };
    const classes = Object.keys(expected) as CommandClass[];
    expect(classes.length).toBe(12);
    for (const cls of classes) {
      expect(DEFAULT_LIMITS[cls]).toEqual(expected[cls]);
    }
  });
});

describe("limitsFor", () => {
  const host8 = { cores: 8, memAvailMb: 30720 };

  test("full keeps base values, clamped to host", () => {
    expect(limitsFor("test", "full", host8)).toEqual({
      threads: 2,
      cpuQuotaPct: 200,
      memMb: 1024,
      cpuSeconds: 300,
      nice: 10,
    });
  });
  test("limited halves threads and quota, 60 percent memory, nice 10", () => {
    expect(limitsFor("test", "limited", host8)).toEqual({
      threads: 1,
      cpuQuotaPct: 100,
      memMb: 576,
      cpuSeconds: 300,
      nice: 10,
    });
  });
  test("minimal: one thread, quota cap 50, 30 percent memory, nice 19", () => {
    expect(limitsFor("test", "minimal", host8)).toEqual({
      threads: 1,
      cpuQuotaPct: 50,
      memMb: 256,
      cpuSeconds: 300,
      nice: 19,
    });
  });
  test("limited keeps small quota above minimal cap", () => {
    // network: base 50 -> limited ceil(25) = 25; minimal stays 50 capped at 50 -> 50? no: min(50, base=50) = 50
    expect(limitsFor("network", "limited", host8).cpuQuotaPct).toBe(25);
    expect(limitsFor("network", "minimal", host8).cpuQuotaPct).toBe(50);
  });
  test("threads never exceed cores - 1", () => {
    expect(limitsFor("build", "full", { cores: 4, memAvailMb: 30720 }).threads).toBe(2);
    expect(limitsFor("light", "full", { cores: 1, memAvailMb: 30720 }).threads).toBe(1);
  });
  test("memory never exceeds half of available", () => {
    expect(
      limitsFor("build", "full", { cores: 8, memAvailMb: 2048 }).memMb,
    ).toBe(1024);
  });
  test("memory rounds down to a multiple of 64", () => {
    // limited: floor(512 * 0.6) = 307 -> floor(307 / 64) * 64 = 256
    expect(
      limitsFor("browser", "limited", { cores: 8, memAvailMb: 30720 }).memMb,
    ).toBe(256);
  });
  test("memory floor is 64 even on a tiny host", () => {
    expect(limitsFor("light", "minimal", { cores: 8, memAvailMb: 10 }).memMb).toBe(64);
  });
  test("node memory keeps a 640 MB floor on every profile", () => {
    expect(limitsFor("node", "limited", host8).memMb).toBe(640);
    expect(limitsFor("node", "minimal", host8).memMb).toBe(640);
  });
});

describe("DEFAULT_LIMITS skill", () => {
  test("skill runs alone in a scope with 1 GiB and 300 CPU seconds", () => {
    expect(DEFAULT_LIMITS.skill).toEqual({
      threads: 1,
      cpuQuotaPct: 100,
      memMb: 1024,
      cpuSeconds: 300,
      nice: 10,
    });
  });
  test("skill runs in its own cgroup", () => {
    expect(TIER.skill).toBe("scope");
  });
});

describe("capParallelFlags", () => {
  test("lowers each job flag to the class limit and leaves smaller ones", () => {
    expect(capParallelFlags("make -j8", 2)).toBe("make -j2");
    expect(capParallelFlags("make --jobs=8", 2)).toBe("make --jobs=2");
    expect(capParallelFlags("make --jobs 8", 3)).toBe("make --jobs=3");
    expect(capParallelFlags("make -j 8 all", 2)).toBe("make -j2 all");
    expect(capParallelFlags("xargs -P8 foo", 4)).toBe("xargs -P4 foo");
    expect(capParallelFlags("make --parallel=16", 2)).toBe("make --parallel=2");
    expect(capParallelFlags("make -j1 all", 2)).toBeNull();
    expect(capParallelFlags("ls -la", 2)).toBeNull();
  });
  test("nproc and auto values are capped", () => {
    expect(capParallelFlags("make -j$(nproc)", 2)).toBe("make -j2");
    expect(capParallelFlags("cargo build -j auto", 2)).toBe("cargo build -j2");
  });
  test("a flag inside quotes is data of another command and stays as written", () => {
    expect(capParallelFlags("bash -c 'make -j 8 && echo --parallel 4'", 1)).toBeNull();
    expect(capParallelFlags("git commit -m \"use -j 4\"", 1)).toBeNull();
    expect(capParallelFlags("echo 'unterminated -j 9", 1)).toBeNull();
  });
  test("a flag outside quotes is capped next to a quoted one", () => {
    expect(capParallelFlags("make -j 8 -C \"my -j 9 dir\"", 2)).toBe("make -j2 -C \"my -j 9 dir\"");
  });
});

describe("wrapCommand", () => {
  const limits: Limits = { threads: 2, cpuQuotaPct: 100, memMb: 2048, cpuSeconds: 60, nice: 10 };

  test("exact wrapper format: limits are set once for a fresh shell", () => {
    expect(wrapCommand("cargo build", limits)).toBe("ulimit -d 2097152; ulimit -t 60; cargo build");
  });
  test("inserts the command as is", () => {
    expect(wrapCommand("make  all  fast", limits)).toContain("make  all  fast");
  });
  test("caps a parallel flag to the class thread limit", () => {
    expect(wrapCommand("make  -j4  all", limits)).toContain("make  -j2  all");
    expect(wrapCommand("make  -j4  all", limits)).not.toContain("-j4");
  });
  test("make -j8 under build full on 8 cores becomes -j2", () => {
    const out = wrapCommand("make -j8", limitsFor("build", "full", { cores: 8, memAvailMb: 16000 }));
    expect(out).toContain("-j2");
    expect(out).not.toContain("-j8");
  });
  test("-j4 under minimal becomes -j1", () => {
    const out = wrapCommand("make -j4", limitsFor("build", "minimal", { cores: 8, memAvailMb: 16000 }));
    expect(out).toContain("-j1");
    expect(out).not.toContain("-j4");
  });
  test("--parallel=16 becomes --parallel=2", () => {
    const out = wrapCommand("make --parallel=16", limits);
    expect(out).toContain("--parallel=2");
    expect(out).not.toContain("--parallel=16");
  });
  test("memory is passed in KiB", () => {
    const big: Limits = { ...limits, memMb: 16384 };
    expect(wrapCommand("x", big)).toContain("ulimit -d 16777216; ulimit -t");
  });
  test("cpu seconds come from limits", () => {
    const long: Limits = { ...limits, cpuSeconds: 1800 };
    expect(wrapCommand("x", long)).toContain(" -t 1800;");
  });
});

describe("classifyCommand: every segment of a line", () => {
  test("a heavy command inside a group or a pipeline decides the class", () => {
    expect(classifyCommand("cd /p && (bun test 2>&1 | tail -8)")).toBe("node");
    expect(classifyCommand("cd /p && (make -j4 | tail -3) && grep -rn x .")).toBe("build");
    expect(classifyCommand("cd /p && (pytest -q 2>&1 | tail -15)")).toBe("test");
    expect(classifyCommand("echo a | grep b")).toBe("light");
  });

  test("a skill script anywhere in the line wins", () => {
    expect(classifyCommand("cd /p && python3 /home/user/.omp/agent/managed-skills/deploy/scripts/x.sh")).toBe("skill");
  });

  test("splitSegments keeps quoted operators intact", () => {
    expect(splitSegments('grep "a && b" file; ls')).toEqual(['grep "a && b" file', "ls"]);
    expect(splitSegments("bash -c 'echo hi | cat'")).toEqual(["bash -c 'echo hi | cat'"]);
  });
});
