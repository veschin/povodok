/** Pre-tuned limits for specific commands. Pure, dependency-free. */

import type { Profile } from "./contract";

export type CommandClass =
  | "light"
  | "skill"
  | "build"
  | "test"
  | "encode"
  | "python"
  | "node"
  | "browser"
  | "network"
  | "container"
  | "db"
  | "unknown";

export interface Limits {
  threads: number;
  cpuQuotaPct: number;
  memMb: number;
  cpuSeconds: number;
  nice: number;
}

export const DEFAULT_LIMITS: Record<CommandClass, Limits> = {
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
/** Memory floors measured by calibration: node runtimes need at least 640 MB. */
export const MEM_FLOOR: Partial<Record<CommandClass, number>> = { node: 640 };
/** Task floors measured by calibration: a headless chromium fails to create threads below 128. */
export const TASKS_FLOOR: Partial<Record<CommandClass, number>> = { browser: 128 };

/** Task cap of a scope: the class floor or threads x 16, not less than 32. */
export function tasksFor(cls: CommandClass, threads: number): number {
  return Math.max(TASKS_FLOOR[cls] ?? 32, threads * 16);
}

/** builtin: shell builtins only, no extra process, CPU-seconds bound. scope: own cgroup per command. */
export const TIER: Record<CommandClass, "builtin" | "scope"> = {
  light: "builtin",
  network: "builtin",
  unknown: "builtin",
  skill: "scope",
  build: "scope",
  test: "scope",
  encode: "scope",
  python: "scope",
  node: "scope",
  browser: "scope",
  container: "scope",
  db: "scope",
};

/** Ordered checks: class, then the set of first words that imply it. */
const ORDERED: Array<[CommandClass, string[]]> = [
  [
    "test",
    [
      "pytest",
      "jest",
      "vitest",
      "cargo",
      "npm",
      "pnpm",
      "yarn",
      "make",
      "phpunit",
      "ctest",
    ],
  ],
  [
    "build",
    [
      "make",
      "cmake",
      "ninja",
      "cargo",
      "npm",
      "pnpm",
      "yarn",
      "webpack",
      "vite",
      "tsc",
      "go",
      "gradle",
      "mvn",
      "gcc",
      "g++",
      "clang",
      "rustc",
    ],
  ],
  ["encode", ["ffmpeg", "ffprobe", "x264", "x265", "zstd", "gzip", "bzip2", "xz"]],
  ["browser", ["chromium", "chrome", "firefox", "puppeteer", "playwright"]],
  ["container", ["docker", "podman", "compose", "nerdctl", "kubectl"]],
  ["db", ["psql", "sqlite3", "mysql", "redis-cli", "pg_dump"]],
  ["network", ["curl", "wget", "httpie", "ssh", "rsync", "scp"]],
  ["python", ["python", "python3", "pip", "pip3", "uv", "uvx"]],
  ["node", ["node", "bun", "bunx", "omp", "npm", "pnpm", "yarn", "npx", "deno"]],
];

const SECOND_WORD: Array<[CommandClass, string, string]> = [
  // Class, head, required second word (verbatim, or "run <word>").
  ["test", "cargo", "test"],
  ["test", "make", "test"],
  ["test", "go", "test"],
  ["build", "cargo", "build"],
  ["build", "go", "build"],
  ["build", "mvn", "package"],
];

const RUN_TARGET: Array<[CommandClass, string, string]> = [
  // Class, package-manager head, required "run <target>" target.
  ["test", "npm", "test"],
  ["test", "pnpm", "test"],
  ["test", "yarn", "test"],
  ["build", "npm", "build"],
  ["build", "pnpm", "build"],
  ["build", "yarn", "build"],
];

function matchesHead(cls: CommandClass, head: string): boolean {
  for (const [c, words] of ORDERED) {
    if (c === cls && words.includes(head)) return true;
  }
  return false;
}

function classifyHead(head: string, rest: string[]): CommandClass {
  const second = rest[0] ?? "";
  if (matchesHead("test", head)) {
    if (
      head === "pytest" ||
      head === "jest" ||
      head === "vitest" ||
      head === "phpunit" ||
      head === "ctest" ||
      (head === "npm" || head === "pnpm" || head === "yarn") && second === "test"
    ) {
      return "test";
    }
    for (const [cls, h, target] of SECOND_WORD) {
      if (cls === "test" && h === head && second === target) return "test";
    }
    for (const [cls, h, target] of RUN_TARGET) {
      if (cls === "test" && h === head && second === "run" && rest[1] === target) {
        return "test";
      }
    }
  }
  if (matchesHead("build", head)) {
    if (
      ["make", "cmake", "ninja", "webpack", "vite", "tsc", "gradle", "gcc", "g++", "clang", "rustc"].includes(head)
    ) {
      return "build";
    }
    for (const [cls, h, target] of SECOND_WORD) {
      if (cls === "build" && h === head && second === target) return "build";
    }
    for (const [cls, h, target] of RUN_TARGET) {
      if (cls === "build" && h === head && second === "run" && rest[1] === target) {
        return "build";
      }
    }
    return "build";
  }
  for (const [cls, words] of ORDERED) {
    if (cls !== "test" && cls !== "build" && words.includes(head)) return cls;
  }
  return "light";
}

function effectiveHead(tokens: string[]): { head: string; rest: string[] } | null {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1;
      continue;
    }
    if (tok === "cd") {
      // skip "cd X" plus a required "&&"
      i += 2;
      if (tokens[i] === "&&") i += 1;
      continue;
    }
    if (tok === "&&") {
      i += 1;
      continue;
    }
    if (tok === "nice") {
      i += 1;
      // Skip nice options such as "-n 5" or "-5" and any assignments.
      while (i < tokens.length && tokens[i].startsWith("-")) {
        i += 1;
        if (i < tokens.length && !tokens[i].startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
      }
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
      continue;
    }
    if (tok === "env") {
      i += 1;
      while (
        i < tokens.length &&
        (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) ||
          tokens[i] === "-i" ||
          tokens[i] === "-u" ||
          tokens[i] === "--ignore-environment")
      ) {
        // "-u NAME" consumes one more token.
        if (tokens[i] === "-u") i += 1;
        i += 1;
      }
      continue;
    }
    if (tok === "timeout") {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        const flag = tokens[i];
        i += 1;
        if (flag === "-s" || flag === "--signal" || flag === "-k" || flag === "--kill-after") i += 1;
      }
      if (i < tokens.length) i += 1;
      continue;
    }
    if (tok === "exec" || tok === "nohup") {
      i += 1;
      continue;
    }
    return { head: tok, rest: tokens.slice(i + 1) };
  }
  return null;
}

/** A skill script path: one of the skill roots followed by its scripts directory. */
const SKILL_PATH: Array<[string, string]> = [
  ["/managed-skills/", "/scripts/"],
  ["/.omp/agent/skills/", "/scripts/"],
  ["/.omp/skills/", "/scripts/"],
];

function isSkillPath(token: string): boolean {
  for (const [root, marker] of SKILL_PATH) {
    const at = token.indexOf(root);
    if (at >= 0 && token.indexOf(marker, at + root.length) >= 0) return true;
  }
  return false;
}

/** The skill script a command runs, when it runs one. */
export function skillScript(command: string): string | null {
  const tokens = command.trim().split(/\s+/).filter((t) => t.length > 0);
  const found = effectiveHead(tokens);
  if (!found) return null;
  for (const token of [found.head, ...found.rest.slice(0, 1)]) {
    if (isSkillPath(token)) return token;
  }
  return null;
}

/** Shells whose `-c` argument is the command that really runs. */
const INNER_SHELLS: Record<string, true> = { bash: true, sh: true, zsh: true, dash: true, ksh: true };

/** Heavier classes win when a line holds several commands. */
const CLASS_WEIGHT: Record<CommandClass, number> = {
  unknown: 0,
  light: 1,
  network: 2,
  python: 3,
  node: 4,
  container: 5,
  test: 6,
  build: 7,
  encode: 8,
  db: 9,
  browser: 10,
  skill: 11,
};

/** Splits a command line at shell operators and group brackets, outside quotes. */
export function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote !== "") {
      current += ch;
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const pair = command.slice(i, i + 2);
    if (pair === "&&" || pair === "||") {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "\n") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Class of a whole command line: the heaviest class among all its segments. */
export function classifyCommand(command: string): CommandClass {
  let best: CommandClass = "unknown";
  for (const segment of splitSegments(command)) {
    const cls = classifySegment(segment);
    if (CLASS_WEIGHT[cls] > CLASS_WEIGHT[best]) best = cls;
  }
  return best;
}

function classifySegment(segment: string): CommandClass {
  const command = segment;
  const tokens = command.trim().split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return "unknown";
  const found = effectiveHead(tokens);
  if (!found) return "unknown";
  const slash = found.head.lastIndexOf("/");
  const head = slash >= 0 ? found.head.slice(slash + 1) : found.head;
  if (INNER_SHELLS[head] === true) {
    const flag = found.rest.findIndex((token) => /^-[A-Za-z]*c[A-Za-z]*$/.test(token));
    if (flag >= 0 && found.rest.length > flag + 1) {
      // The inner command arrives quoted; the quotes belong to the outer shell.
      return classifyCommand(found.rest.slice(flag + 1).join(" ").replace(/^(['"])(.*)\1$/, "$2"));
    }
  }
  // Skill scripts win over every other rule.
  if (isSkillPath(found.head) || (found.rest.length > 0 && isSkillPath(found.rest[0]))) {
    return "skill";
  }
  return classifyHead(head, found.rest);
}

/**
 * Cap every parallelism flag (-j, --jobs, -P, --parallel) to the given thread
 * count. The class limit is the ceiling: a larger request is lowered, a smaller
 * one is left alone. Returns null when nothing changed.
 */
export function capParallelFlags(command: string, threads: number): string | null {
  const parts = quotedWords(command);
  const flagNames = ["-j", "--jobs", "-P", "--parallel"];
  const glued = [
    /^-j(\d+|auto|\$\(\s*nproc\s*\))$/,
    /^--jobs=(\d+|auto|\$\(\s*nproc\s*\))$/,
    /^-P(\d+)$/,
    /^--parallel=(\d+)$/,
  ];
  const nproc = /^\$\(\s*nproc\s*\)$/;
  let changed = false;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    // A word that carries a quote is data of the line, never its flag.
    if (!part.plain) continue;
    const token = part.text;
    if (flagNames.includes(token)) {
      const next = parts[i + 1];
      if (next?.plain && (/^\d+$/.test(next.text) || next.text === "auto" || nproc.test(next.text))) {
        const value = next.text === "auto" || nproc.test(next.text) ? Number.POSITIVE_INFINITY : Number(next.text);
        if (value > threads) {
          part.text = token.startsWith("--") ? `${token}=${threads}` : `${token}${threads}`;
          part.sep = "";
          next.text = "";
          changed = true;
        }
      }
      continue;
    }
    for (let f = 0; f < flagNames.length; f += 1) {
      const match = glued[f].exec(token);
      if (match !== null) {
        const raw = match[1] ?? "";
        const value = raw === "auto" || nproc.test(raw) ? Number.POSITIVE_INFINITY : Number(raw);
        if (value > threads) {
          part.text = flagNames[f]!.startsWith("--") ? `${flagNames[f]}=${threads}` : `${flagNames[f]}${threads}`;
          changed = true;
        }
        break;
      }
    }
  }
  return changed ? parts.map((part) => part.text + part.sep).join("") : null;
}

/**
 * Words of a command line, each with the whitespace that follows it. Whitespace and flags inside
 * quotes belong to their word; such a word is not plain and no rule of the line reads it.
 */
interface Word {
  text: string;
  sep: string;
  plain: boolean;
}
function quotedWords(command: string): Word[] {
  const words: Word[] = [];
  let text = "";
  let plain = true;
  let quote = "";
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "" && /\s/.test(ch)) {
      let sep = ch;
      while (i + 1 < command.length && /\s/.test(command[i + 1]!)) sep += command[++i]!;
      words.push({ text, sep, plain });
      text = "";
      plain = true;
    } else {
      if (ch === "\\" || ch === '"' || ch === "'") plain = false;
      if (quote === "" && (ch === '"' || ch === "'")) quote = ch;
      else if (quote !== "" && ch === quote) quote = "";
      text += ch;
    }
  }
  if (text !== "") words.push({ text, sep: "", plain });
  return words;
}

export function limitsFor(
  cls: CommandClass,
  profile: Profile,
  host: { cores: number; memAvailMb: number },
): Limits {
  const base = DEFAULT_LIMITS[cls];
  const out: Limits = { ...base };
  if (profile === "limited") {
    out.threads = Math.max(1, Math.floor(base.threads / 2));
    out.cpuQuotaPct = Math.ceil(base.cpuQuotaPct / 2);
    out.memMb = Math.floor(base.memMb * 0.6);
    out.nice = 10;
  } else if (profile === "minimal") {
    out.threads = 1;
    out.cpuQuotaPct = Math.min(50, base.cpuQuotaPct);
    out.memMb = Math.floor(base.memMb * 0.3);
    out.nice = 19;
  }
  out.threads = Math.min(out.threads, Math.max(1, host.cores - 1));
  let mem = Math.min(out.memMb, Math.floor(host.memAvailMb * 0.5));
  mem = Math.max(MEM_FLOOR[cls] ?? 64, Math.floor(mem / 64) * 64);
  out.memMb = mem;
  return out;
}

/** Limits for a fresh `sh -c`: the shell is new, so the limits are only set. */
export function wrapCommand(command: string, limits: Limits): string {
  const memKb = limits.memMb * 1024;
  const capped = capParallelFlags(command, limits.threads) ?? command;
  // Two calls: dash reads one option per ulimit, bash reads both forms. The heap is capped, never the address
  // space: Go, Bun and JVM programs reserve more address space than they use and do not start under `ulimit -v`.
  return `ulimit -d ${memKb}; ulimit -t ${limits.cpuSeconds}; ${capped}`;
}
