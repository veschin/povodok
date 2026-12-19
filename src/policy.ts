/**
 * Launch policy for shell commands: blocking dangerous commands with a reason
 * and a ready allowed replacement, capping parallelism via rewriting,
 * a heavy-command flag, command categories, environment cleaning and
 * recognition of graphical programs. No dependency on other project modules; the
 * only imports are node builtins for reading a local script file.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export interface PolicyContext {
  threads: number;
  ownPids: number[];
}

export interface Block {
  pattern: string;
  reason: string;
  alternative: string;
}

export interface PolicyDecision {
  blocks: Block[];
  rewritten: string | null;
  heavy: boolean;
  categories: string[];
}

/** Desktop processes and games that must never be killed. */
const PROTECTED_NAMES: readonly string[] = [
  "Xwayland",
  "Xorg",
  "Hyprland",
  "steam",
  "steamwebhelper",
  "gamescope",
  "pipewire",
  "quickshell",
];

const GUI_PROGRAMS: Readonly<Record<string, true>> = {
  "chromium": true,
  "chrome": true,
  "firefox": true,
  "qutebrowser": true,
  "emacsclient": true,
  "xterm": true,
  "alacritty": true,
  "kitty": true,
  "ghostty": true,
  "evince": true,
  "zathura": true,
  "eog": true,
  "feh": true,
  "grim": true,
  "slurp": true,
  "wl-copy": true,
  "wl-paste": true,
  "notify-send": true,
  "zenity": true,
  "kdialog": true,
  "xdotool": true,
  "ydotool": true,
  "xrandr": true,
  "wmctrl": true,
  "vlc": true,
  "mpv": true,
  "steam": true,
  "gamescope": true,
  "xdg-open": true,
};

/** Wrappers that do not change the meaning of a command: env, nohup and the like. */
const WRAPPERS: Readonly<Record<string, true>> = {
  "env": true,
  "nohup": true,
  "stdbuf": true,
  "exec": true,
  "command": true,
  "time": true,
};

const POWER_SUBCOMMANDS: Readonly<Record<string, true>> = {
  "reboot": true,
  "poweroff": true,
  "suspend": true,
  "hibernate": true,
};

const HEAVY_PROGRAMS: Readonly<Record<string, true>> = {
  "make": true,
  "cmake": true,
  "cargo": true,
  "pytest": true,
  "jest": true,
  "vitest": true,
  "gcc": true,
  "g++": true,
  "clang": true,
  "rustc": true,
  "ffmpeg": true,
};

const CATEGORY_ORDER: readonly string[] = [
  "files",
  "text",
  "git",
  "python",
  "js",
  "build",
  "network",
  "containers",
  "system",
  "omp",
  "chezmoi",
  "ssh",
  "packages",
  "media",
  "db",
];

const CATEGORY_PROGRAMS: Readonly<Record<string, readonly string[] | undefined>> = {
  "files": [
    "ls", "cp", "mv", "rm", "mkdir", "rmdir", "touch", "find", "fd", "stat", "du", "df", "ln",
    "chmod", "chown", "chgrp", "mktemp", "tar", "unzip", "zip", "gzip", "gunzip", "zstd", "xz",
    "bzip2", "basename", "dirname", "realpath", "readlink", "install", "file", "md5sum",
    "sha256sum", "sha1sum", "cksum", "split", "truncate", "fallocate",
  ],
  "text": [
    "cat", "head", "tail", "grep", "egrep", "fgrep", "sed", "awk", "sort", "uniq", "tr", "cut",
    "wc", "diff", "cmp", "jq", "yq", "rg", "tee", "less", "more", "column", "fold", "fmt",
    "paste", "comm", "iconv", "strings", "patch", "sd", "ast-grep", "xxd", "hexdump", "od",
    "base64", "nl", "rev", "tac", "join",
  ],
  "git": ["git", "gh", "tig"],
  "python": [
    "python", "python3", "pip", "pip3", "uv", "poetry", "pytest", "ruff", "mypy", "black",
    "flake8", "pylint", "ipython",
  ],
  "js": [
    "node", "nodejs", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "deno", "tsc", "ts-node",
    "esbuild", "jest", "vitest", "eslint", "prettier", "vite", "webpack",
  ],
  "build": [
    "make", "cmake", "cargo", "gcc", "g++", "clang", "clang++", "rustc", "cc", "c++", "gradle",
    "mvn", "ninja", "meson",
  ],
  "network": [
    "curl", "wget", "nc", "netcat", "ncat", "socat", "ping", "dig", "nslookup", "host",
    "traceroute", "tracepath", "mtr", "http", "aria2c", "ip", "nmcli", "tcpdump",
  ],
  "containers": ["docker", "podman", "docker-compose", "kubectl", "ctr", "nerdctl", "buildah", "skopeo", "helm"],
  "system": [
    "systemctl", "journalctl", "service", "ps", "top", "htop", "btop", "kill", "killall", "pkill",
    "pgrep", "nice", "renice", "ionice", "chrt", "taskset", "uptime", "free", "uname", "hostname",
    "whoami", "id", "date", "sleep", "watch", "env", "printenv", "lsof", "lsblk", "mount",
    "umount", "crontab", "loginctl", "sysctl", "iostat", "dmesg", "xargs", "nohup", "sh", "bash",
    "zsh", "dash",
  ],
  "omp": ["omp", "o2ctl"],
  "chezmoi": ["chezmoi"],
  "ssh": ["ssh", "scp", "sftp", "rsync", "ssh-add", "ssh-keygen", "ssh-copy-id", "mosh", "sshfs"],
  "packages": ["pacman", "yay", "paru", "apt", "apt-get", "apt-cache", "dpkg", "dnf", "yum", "zypper", "emerge", "brew", "snap", "flatpak"],
  "media": [
    "ffmpeg", "ffprobe", "ffplay", "convert", "magick", "identify", "sox", "play", "vlc", "mpv",
    "yt-dlp", "youtube-dl", "exiftool", "optipng", "pngquant", "jpegoptim",
  ],
  "db": [
    "psql", "mysql", "mariadb", "sqlite3", "redis-cli", "redis-server", "mongosh", "mongo",
    "duckdb", "pg_dump", "pg_restore", "pg_ctl", "mysqldump",
  ],
};

interface Segment {
  separator: string;
  tokens: string[];
}

interface NicePrefix {
  value: number | null;
  length: number;
}

function stripQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return token.slice(1, -1);
    }
  }
  return token;
}

/** Splitting a segment into tokens, honouring quotes. */
function tokenize(source: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let filled = false;
  let single = false;
  let double = false;
  for (const ch of source) {
    if (single) {
      if (ch === "'") single = false;
      else current += ch;
      continue;
    }
    if (double) {
      if (ch === '"') double = false;
      else current += ch;
      continue;
    }
    if (ch === "'") {
      single = true;
      filled = true;
      continue;
    }
    if (ch === '"') {
      double = true;
      filled = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (filled) {
        tokens.push(stripQuotes(current));
        current = "";
        filled = false;
      }
      continue;
    }
    current += ch;
    filled = true;
  }
  if (filled) tokens.push(stripQuotes(current));
  return tokens;
}

/** Splitting a command into segments on ; | || && & outside quotes. */
function splitSegments(command: string): Segment[] {
  const segments: Segment[] = [];
  let body = "";
  let separator = "";
  let single = false;
  let double = false;
  const push = (): void => {
    const tokens = tokenize(body);
    if (tokens.length > 0) segments.push({ separator, tokens });
    body = "";
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (single) {
      if (ch === "'") single = false;
      body += ch;
      i += 1;
      continue;
    }
    if (double) {
      if (ch === '"') double = false;
      body += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      single = true;
      body += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      double = true;
      body += ch;
      i += 1;
      continue;
    }
    if (ch === ";") {
      push();
      separator = ";";
      i += 1;
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|") {
        push();
        separator = "||";
        i += 2;
      } else {
        push();
        separator = "|";
        i += 1;
      }
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") {
        push();
        separator = "&&";
        i += 2;
      } else {
        push();
        separator = "&";
        i += 1;
      }
      continue;
    }
    body += ch;
    i += 1;
  }
  push();
  return segments;
}

function headName(tokens: string[]): string {
  const first = tokens.length > 0 ? tokens[0] : "";
  const cut = first.lastIndexOf("/");
  const base = cut >= 0 ? first.slice(cut + 1) : first;
  return base.toLowerCase();
}

/** Stripping assignments and wrappers before the meaningful command. */
function effectiveTokens(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      i += 1;
      continue;
    }
    if (WRAPPERS[token] === true) {
      i += 1;
      continue;
    }
    if (token === "timeout") {
      i += 1;
      if (i < tokens.length && /^\d/.test(tokens[i])) i += 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

/** The meaningful command without wrappers and without sudo. */
function commandBody(tokens: string[]): string[] {
  const eff = effectiveTokens(tokens);
  return headName(eff) === "sudo" ? eff.slice(1) : eff;
}

function parseNice(tokens: string[]): NicePrefix | null {
  if (tokens.length === 0 || tokens[0] !== "nice") return null;
  let i = 1;
  let value: number | null = null;
  while (i < tokens.length && /^-/.test(tokens[i])) {
    const token = tokens[i];
    if (token === "-n") {
      const next = tokens[i + 1];
      if (next !== undefined && /^-?\d+$/.test(next)) {
        value = Number(next);
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    const glued = /^-n(-?\d+)$/.exec(token);
    if (glued !== null) {
      value = Number(glued[1]);
      i += 1;
      continue;
    }
    const long = /^--adjustment=(-?\d+)$/.exec(token);
    if (long !== null) {
      value = Number(long[1]);
      i += 1;
      continue;
    }
    i += 1;
  }
  return { value, length: i };
}

/** Command body for the heavy and category rules: no nice prefix, no wrappers. */
function innerTokens(tokens: string[]): string[] {
  const nice = parseNice(tokens);
  if (nice !== null) return tokens.slice(nice.length);
  return commandBody(tokens);
}

function protectedNamesIn(text: string): string[] {
  const lower = text.toLowerCase();
  return PROTECTED_NAMES.filter((name) => new RegExp(`\\b${name}\\b`, "i").test(lower));
}

/** Stripping scheduler options and the CPU mask: what remains is the command to run. */
function stripSchedulerArgs(tokens: string[]): string {
  let i = 0;
  while (i < tokens.length && /^-/.test(tokens[i])) i += 1;
  if (i < tokens.length && /^[\d,:-]+$/.test(tokens[i])) i += 1;
  return tokens.slice(i).join(" ");
}

/** Flags of a push that overwrite foreign commits without checking them. */
const PLAIN_FORCE_FLAGS: readonly string[] = ["-f", "--force", "-rf", "-fr"];

const DANGEROUS_TARGETS: Readonly<Record<string, true>> = {
  "/": true,
  "/*": true,
  "/home": true,
  "~": true,
  "$HOME": true,
};

function dangerousTarget(tokens: string[]): string | null {
  for (const token of tokens) {
    if (/^-/.test(token)) continue;
    const normalized = token.replace(/\/+$/, "") || "/";
    if (DANGEROUS_TARGETS[normalized] === true) return token;
  }
  return null;
}

function segmentBlocks(tokens: string[], ctx: PolicyContext): Block[] {
  const eff = effectiveTokens(tokens);
  const effHead = headName(eff);
  const blocks: Block[] = [];

  if (effHead === "sudo") {
    const inner = eff.slice(1).join(" ");
    blocks.push({
      pattern: "sudo",
      reason: "Privilege escalation via sudo is forbidden in the agent session; the command runs as the user within the session budget.",
      alternative: inner === "" ? "id" : inner,
    });
  }

  let body = effHead === "sudo" ? eff.slice(1) : eff;
  const schedulerHead = headName(body);
  if (schedulerHead === "chrt" || schedulerHead === "taskset") {
    const stripped = stripSchedulerArgs(body.slice(1));
    blocks.push({
      pattern: schedulerHead,
      reason: "CPU pinning and real-time priority are forbidden; resource distribution is set by the eval-run budget.",
      alternative: stripped === "" ? "nproc" : stripped,
    });
    if (stripped !== "") body = tokenize(stripped);
  }
  const head = headName(body);
  const rest = body.slice(1);

  if (head === "git" && rest[0] === "push") {
    const force = rest.filter((token) => PLAIN_FORCE_FLAGS.includes(token));
    if (force.length > 0) {
      const kept = rest.slice(1).filter((token) => !PLAIN_FORCE_FLAGS.includes(token));
      blocks.push({
        pattern: `git push ${force[0]}`,
        reason: "A plain --force push overwrites foreign commits; it runs only through eval-act with a lease naming the expected remote commit.",
        alternative: `eval-act {"action": "git-push", "args": "${[...kept, "--force-with-lease=<branch>:<expected commit>"].join(" ")}", "confirm": "confirm"}`,
      });
    }
  }

  if (head === "kill") {
    const pids = rest.filter((token) => /^\d+$/.test(token)).map(Number);
    const foreign = pids.filter((pid) => !ctx.ownPids.includes(pid));
    if (foreign.length > 0) {
      blocks.push({
        pattern: `kill ${foreign.join(" ")}`,
        reason: `Processes with ids ${foreign.join(", ")} do not belong to the agent session; killing foreign processes is forbidden.`,
        alternative: `ps -o pid=,ppid=,cmd= -p ${foreign[0]}`,
      });
    }
  }

  if (head === "pkill" || head === "killall") {
    const target = rest.find((token) => !/^-/.test(token));
    const names = protectedNamesIn(body.join(" "));
    const reason =
      names.length > 0
        ? `Killing by name would hit protected desktop processes (${names.join(", ")}); mass process termination is forbidden.`
        : "Mass process termination by name is forbidden; only a job of the agent's own session may be stopped.";
    blocks.push({
      pattern: head,
      reason,
      alternative: target !== undefined ? `pgrep -af ${target}` : "pgrep -af <pattern>",
    });
  }

  if (head === "xdg-open") {
    const target = rest.find((token) => !/^-/.test(token));
    blocks.push({
      pattern: "xdg-open",
      reason: "Opening windows and links on the desktop without scout approval is forbidden",
      alternative:
        target !== undefined
          ? `eval-gui {"command": "xdg-open ${target}"}`
          : 'eval-gui {"command": "xdg-open <target>"}',
    });
  }

  if (head === "xrandr") {
    blocks.push({
      pattern: "xrandr",
      reason: "Direct screen control via X11 is forbidden; the compositor provides monitor information.",
      alternative: "hyprctl -j monitors",
    });
  }

  if (head === "xdotool" || head === "ydotool") {
    blocks.push({
      pattern: head,
      reason: "Input simulation into foreign windows is forbidden; desktop input is allowed only with explicit scout approval.",
      alternative: "hyprctl -j activewindow",
    });
  }

  if (head === "wmctrl") {
    const flag = rest.find((token) => /^-[ac]/.test(token));
    if (flag !== undefined) {
      blocks.push({
        pattern: `wmctrl ${flag}`,
        reason: "Desktop window control (focus, close) is forbidden; only listing windows is allowed.",
        alternative: "hyprctl -j clients",
      });
    }
  }

  if (head === "hyprctl") {
    if (rest.includes("dispatch")) {
      blocks.push({
        pattern: "hyprctl dispatch",
        reason: "Changing the compositor state via dispatch is forbidden; only read queries are allowed.",
        alternative: "hyprctl -j activewindow",
      });
    }
    if (rest.includes("reload")) {
      blocks.push({
        pattern: "hyprctl reload",
        reason: "Reloading the compositor configuration is forbidden; the user performs it.",
        alternative: "hyprctl -j version",
      });
    }
  }

  if (head === "shutdown" || head === "reboot" || head === "poweroff") {
    blocks.push({
      pattern: head,
      reason: "Powering off, rebooting and suspending the machine are performed only by the user manually.",
      alternative: "uptime",
    });
  }

  if (head === "systemctl") {
    const sub = rest.find((token) => !/^-/.test(token));
    if (sub !== undefined && POWER_SUBCOMMANDS[sub] === true) {
      blocks.push({
        pattern: `systemctl ${sub}`,
        reason: "Powering off, rebooting and suspending the machine are performed only by the user manually.",
        alternative: "uptime",
      });
    }
  }

  if (head === "nice") {
    const nice = parseNice(body);
    if (nice !== null && nice.value !== null && nice.value < 0) {
      const inner = body.slice(nice.length).join(" ");
      blocks.push({
        pattern: `nice -n ${nice.value}`,
        reason: "A negative priority raises the process importance above the user's tasks; forbidden.",
        alternative: inner === "" ? "nice -n 10" : `nice -n 10 ${inner}`,
      });
    }
  }

  if (head === "mkfs" || head.startsWith("mkfs.")) {
    blocks.push({
      pattern: "mkfs",
      reason: "Formatting file systems in the agent session is forbidden; the operation is irreversible.",
      alternative: "lsblk -f",
    });
  }

  if (head === "dd") {
    const deviceOutput = rest.find((token) => /^of=\/dev/.test(token));
    if (deviceOutput !== undefined) {
      const safe = tokens.map((token) => (/^of=\/dev/.test(token) ? "of=./image" : token)).join(" ");
      blocks.push({
        pattern: `dd ${deviceOutput}`,
        reason: "Direct writes to a /dev device are forbidden; dd output goes to a file inside the eval-sandbox.",
        alternative: safe,
      });
    }
  }

  if (head === "rm") {
    const recursive = rest.some((token) => ["-r", "-R", "-rf", "-fr", "--recursive"].includes(token));
    const force = rest.some((token) => ["-f", "-rf", "-fr", "--force"].includes(token));
    const target = recursive && force ? dangerousTarget(rest) : null;
    if (target !== null) {
      blocks.push({
        pattern: `rm -rf ${target}`,
        reason: "Recursive deletion of the root, the home directory or all of their contents is forbidden; deletion is allowed only inside the eval-sandbox.",
        alternative: "rm -rf <target inside the eval-sandbox>",
      });
    }
  }

  return blocks;
}

/** Capping a single parallelism flag at the given number of threads. */
function capFlag(tokens: string[], flags: readonly string[], replacement: string): string[] | null {
  let changed = false;
  const out: string[] = [];
  const nproc = /^\$\(\s*nproc\s*\)$/;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (flags.includes(token)) {
      const next = tokens[i + 1];
      const consumable = next !== undefined && (/^\d+$/.test(next) || next === "auto" || nproc.test(next));
      out.push(replacement);
      if (consumable) i += 1;
      changed = true;
      continue;
    }
    const glued = flags.some((flag) => new RegExp(`^${flag}(\\d+|\\$\\(\\s*nproc\\s*\\)|=\\d+)$`).test(token));
    if (glued) {
      out.push(replacement);
      changed = true;
      continue;
    }
    out.push(token);
  }
  return changed ? out : null;
}

function rewriteParallelism(tokens: string[], threads: number): string[] | null {
  const head = headName(tokens);
  if (head === "make") return capFlag(tokens, ["-j"], `-j${threads}`);
  if (head === "xargs") return capFlag(tokens, ["-P"], `-P${threads}`);
  if (head === "cargo" && (tokens[1] === "build" || tokens[1] === "test")) {
    return capFlag(tokens, ["-j", "--jobs"], `-j${threads}`);
  }
  if (head === "pytest") return capFlag(tokens, ["-n"], `-n${threads}`);
  if (head === "cmake" && tokens.includes("--build")) return capFlag(tokens, ["-j"], `-j${threads}`);
  return null;
}

function rewriteSegment(tokens: string[], threads: number): string[] | null {
  const nice = parseNice(tokens);
  const prefixLength = nice !== null ? nice.length : 0;
  let prefix = tokens.slice(0, prefixLength);
  const body = tokens.slice(prefixLength);
  if (nice !== null && nice.value !== null && nice.value >= 0 && nice.value < 10) {
    prefix = ["nice", "-n", "10"];
  }
  const rewrittenBody = rewriteParallelism(body, threads);
  const changedPrefix = prefix.join(" ") !== tokens.slice(0, prefixLength).join(" ");
  if (rewrittenBody === null && !changedPrefix) return null;
  return [...prefix, ...(rewrittenBody ?? body)];
}

function isHeavyCommand(tokens: string[]): boolean {
  const body = innerTokens(tokens);
  const head = headName(body);
  if (HEAVY_PROGRAMS[head] === true) return true;
  if ((head === "npm" || head === "pnpm" || head === "yarn") && body.slice(1).some((t) => t === "build" || t === "test")) {
    return true;
  }
  if (head === "go" && (body[1] === "build" || body[1] === "test")) return true;
  if (head === "docker" && body[1] === "build") return true;
  return false;
}

function commandCategories(segments: Segment[]): string[] {
  const found = new Set<string>();
  for (const segment of segments) {
    const body = innerTokens(segment.tokens);
    const head = headName(body);
  if (head === "go" && (body[1] === "build" || body[1] === "test")) found.add("build");
  if (head === "docker" && body[1] === "build") found.add("build");
    for (const category of CATEGORY_ORDER) {
      const names = CATEGORY_PROGRAMS[category];
      if (names !== undefined && names.includes(head)) found.add(category);
    }
  }
  return CATEGORY_ORDER.filter((category) => found.has(category));
}

/**
 * Screening a command before launch: blocks with a reason and an allowed
 * replacement, parallelism rewriting to the session budget, the heavy flag
 * and the command categories. The result is deterministic on any input;
 * no exceptions are thrown.
 */
export function screenCommand(command: string, ctx: PolicyContext): PolicyDecision {
  const trimmed = command.trim();
  if (trimmed === "") {
    return { blocks: [], rewritten: null, heavy: false, categories: [] };
  }
  const segments = splitSegments(trimmed);
  const blocks: Block[] = [];
  for (const segment of segments) {
    blocks.push(...segmentBlocks(segment.tokens, ctx));
  }
  const names = protectedNamesIn(trimmed);
  if (names.length > 0 && segments.some((segment) => segment.tokens.includes("kill"))) {
    blocks.push({
      pattern: `kill: ${names.join(", ")}`,
      reason: `Killing protected desktop processes (${names.join(", ")}) is forbidden; the user manages them.`,
      alternative: `pgrep -af ${names[0]}`,
    });
  }
  const heavy = segments.some((segment) => isHeavyCommand(segment.tokens));
  const categories = commandCategories(segments);
  let rewritten: string | null = null;
  if (blocks.length === 0) {
    const transformed = segments.map((segment) => rewriteSegment(segment.tokens, ctx.threads));
    if (transformed.some((tokens) => tokens !== null)) {
      const pieces: string[] = [];
      for (let i = 0; i < segments.length; i += 1) {
        const tokens = transformed[i] ?? segments[i].tokens;
        const text = tokens.join(" ");
        pieces.push(i === 0 ? text : `${segments[i].separator} ${text}`);
      }
      rewritten = pieces.join(" ");
    }
  }
  return { blocks, rewritten, heavy, categories };
}

/** One forbidden call found by the static screen of a skill script. */
export interface SkillBlock {
  line: number;
  reason: string;
  alternative: string;
}

/** Calls refused no matter what: mass termination by name, desktop actions. */
const SKILL_ALWAYS: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/\b(?:pkill|killall)\b/, "Mass process termination by name would hit the processes of the owner.", "kill <pid> of the agent's own session"],
  [/\b(?:xdotool|ydotool|xdg-open|xrandr)\b|\bhyprctl\s+dispatch\b/, "A desktop action may open a window or steal the focus.", "eval-headless, or eval-gui after the scout allowed a window"],
];

/** Privileged calls: allowed only when the command call quotes the owner's request in its reason field. */
const SKILL_PRIVILEGED: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsudo\b/, "sudo inside a skill script needs the owner's request in the reason field of the command call."],
  [/\bsystemctl\s+(?:restart|stop|start)\b|\[\s*"systemctl"\s*,\s*"(?:restart|stop|start)"|\[\s*'systemctl'\s*,\s*'(?:restart|stop|start)'/, "systemctl restart inside a skill script needs the owner's request in the reason field of the command call."],
  [/\bdocker\s+(?:stop|rm|kill|prune)\b|\[\s*"docker"\s*,\s*"(?:stop|rm|kill|prune)"|\[\s*'docker'\s*,\s*'(?:stop|rm|kill|prune)'/, "docker stop inside a skill script needs the owner's request in the reason field of the command call."],
  [/\bkill\b/, "kill inside a skill script needs the owner's request in the reason field of the command call."],
];

/** Static screen of a skill script: comment lines are skipped, every forbidden call is reported with its line. Privileged calls (sudo, systemctl restart, docker stop, kill) pass only with allowPrivileged. */
export function screenSkill(source: string, allowPrivileged = false): SkillBlock[] {
  const blocks: SkillBlock[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith("#") || line.startsWith("//")) continue;
    let blocked = false;
    for (const [pattern, reason, alternative] of SKILL_ALWAYS) {
      if (pattern.test(line)) {
        blocks.push({ line: i + 1, reason, alternative });
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    for (const [pattern, reason] of SKILL_PRIVILEGED) {
      if (pattern.test(line)) {
        if (!allowPrivileged) blocks.push({ line: i + 1, reason, alternative: 'repeat the command call with {"reason": "<the owner request>"}' });
        break;
      }
    }
  }
  return blocks;
}

/** One forbidden line found by the local-script screen. */
export interface ScriptBlock {
  line: number;
  reason: string;
  alternative: string;
}

/** Shells that run a script file given as a plain argument. */
const SCRIPT_SHELLS: Readonly<Record<string, true>> = { "sh": true, "bash": true, "dash": true, "ksh": true, "zsh": true };

/** Lexical resolution of `target` against `base`: null when the target carries an unexpanded variable or a home shortcut. */
function resolveTarget(base: string, target: string): string | null {
  if (target.includes("$") || target.startsWith("~")) return null;
  const full = target.startsWith("/") ? target : `${base.replace(/\/+$/, "")}/${target}`;
  const parts: string[] = [];
  for (const part of full.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!full.startsWith("/")) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/**
 * Blocks for one recursive force deletion inside a script: every target that does
 * not resolve inside the session sandbox root is refused unconditionally. Targets
 * the dangerous-target rule already refuses are left to segmentBlocks.
 */
function rmScriptBlocks(tokens: string[], sandboxRoot: string, cwd: string, line: number): ScriptBlock[] {
  const eff = effectiveTokens(tokens);
  if (headName(eff) !== "rm") return [];
  const rest = eff.slice(1);
  const recursive = rest.some((token) => ["-r", "-R", "-rf", "-fr", "--recursive"].includes(token));
  const force = rest.some((token) => ["-f", "-rf", "-fr", "--force"].includes(token));
  if (!recursive || !force) return [];
  const blocks: ScriptBlock[] = [];
  for (const token of rest) {
    if (token === "--" || /^-/.test(token)) continue;
    if (dangerousTarget([token]) !== null) continue;
    const resolved = resolveTarget(cwd, token);
    const clean = sandboxRoot.replace(/\/+$/, "");
    if (resolved !== null && (resolved === clean || resolved.startsWith(`${clean}/`))) continue;
    const shown = resolved ?? token;
    blocks.push({
      line,
      reason: `Recursive force deletion of "${shown}" is outside the session sandbox; a script may not delete outside the eval-sandbox.`,
      alternative: `eval-act {"action": "rm", "args": ["${shown}"], "confirm": "confirm"}, or delete inside the eval-sandbox`,
    });
  }
  return blocks;
}

/**
 * Static screen of a local shell script body: comment lines are skipped, every
 * non-comment line goes through the command screen, and recursive force deletion
 * targeting a path outside the session sandbox is refused unconditionally.
 */
export function screenLocalScript(source: string, ctx: PolicyContext, sandboxRoot: string, cwd: string): ScriptBlock[] {
  const blocks: ScriptBlock[] = [];
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (raw === "" || raw.startsWith("#")) continue;
    for (const segment of splitSegments(raw)) {
      for (const block of segmentBlocks(segment.tokens, ctx)) {
        blocks.push({ line: i + 1, reason: block.reason, alternative: block.alternative });
      }
      blocks.push(...rmScriptBlocks(segment.tokens, sandboxRoot, cwd, i + 1));
    }
  }
  return blocks;
}

/**
 * Paths of the local script files the command line would execute: `sh|bash|dash|ksh|zsh <path>`
 * without `-c`, `source <path>`, `. <path>` and a direct `./path`, `../path` or absolute path.
 */
export function localScripts(command: string): string[] {
  const found: string[] = [];
  for (const segment of splitSegments(command.trim())) {
    const eff = effectiveTokens(segment.tokens);
    const head = eff[0] ?? "";
    if (head === "source" || head === ".") {
      const target = eff.slice(1).find((token) => !/^-/.test(token));
      if (target !== undefined) found.push(target);
      continue;
    }
    if (SCRIPT_SHELLS[headName(eff)] === true) {
      if (eff.slice(1).some((token) => /^-c/.test(token))) continue;
      const target = eff.slice(1).find((token) => !/^-/.test(token));
      if (target !== undefined) found.push(target);
      continue;
    }
    if (/^(\/|\.\.?\/)/.test(head)) found.push(head);
  }
  return found;
}

/**
 * Screening a command line including the inner strings of nested `sh -c '...'`
 * calls: the tokenizer keeps the inner string as one token, so the same command
 * screen runs on it once the outer line is clean.
 */
export function screenCommandDeep(command: string, ctx: PolicyContext): Block[] {
  const outer = screenCommand(command, ctx);
  if (outer.blocks.length > 0) return outer.blocks;
  const blocks: Block[] = [];
  for (const segment of splitSegments(command.trim())) {
    const eff = effectiveTokens(segment.tokens);
    if (SCRIPT_SHELLS[headName(eff)] !== true) continue;
    const at = eff.findIndex((token, index) => index > 0 && /^-c/.test(token));
    const inner = at > 0 ? eff[at + 1] : undefined;
    if (inner !== undefined) blocks.push(...screenCommand(inner, ctx).blocks);
  }
  return blocks;
}

/**
 * Source of a readable text script: the path is resolved against `cwd`, and null
 * comes back when the file is missing, a directory, binary (a NUL byte in the
 * first 8 KiB) or unreadable. The caller lets the shell report such files.
 */
export function readTextScript(path: string, cwd: string): string | null {
  const full = isAbsolute(path) ? path : resolve(cwd, path);
  let raw: Buffer;
  try {
    raw = readFileSync(full);
  } catch {
    return null;
  }
  if (raw.subarray(0, 8192).includes(0)) return null;
  return raw.toString("utf8");
}

/** A graphical program, opening a window, or assigning display variables. */
export function isGuiCommand(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed === "") return false;
  if (/\b(?:DISPLAY|WAYLAND_DISPLAY)=/.test(trimmed)) return true;
  for (const segment of splitSegments(trimmed)) {
    const body = commandBody(segment.tokens);
    const head = headName(body);
    if (GUI_PROGRAMS[head] === true) return true;
    if (head === "emacs" && !segment.tokens.some((token) => token === "-nw" || token === "-t")) {
      return true;
    }
  }
  return false;
}
