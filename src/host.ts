/** Host sensors, in-process: /proc reads and the Hyprland socket. No child processes. */
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { connect } from "node:net";
import { cpus, homedir } from "node:os";
import type { Load, Presence, Rival } from "./contract";

const UID = process.getuid?.() ?? 1000;
const RUNTIME = process.env.XDG_RUNTIME_DIR ?? `/run/user/${UID}`;
const HOME = homedir();
const GAME_CLASS = /^(steam|steam_appid.*|gamescope|deadlock|hl2|cs2|dota2|proton|wine|lutris|heroic)$/i;
const CORES = Math.max(1, cpus().length);

export function cores(): number {
  return CORES;
}

/** The Hyprland IPC socket of the running instance, or null. */
export function hyprSocket(): string | null {
  const dir = `${RUNTIME}/hypr`;
  try {
    for (const entry of readdirSync(dir)) {
      const socket = `${dir}/${entry}/.socket.sock`;
      if (existsSync(socket)) return socket;
    }
  } catch {
    /* no Hyprland: not a desktop session */
  }
  return null;
}

/** One Hyprland request, e.g. "j activewindow" or "cursorpos". */
export function hypr(command: string, timeoutMs = 150): Promise<string> {
  const socket = hyprSocket();
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  if (!socket) {
    reject(new Error("hyprland: socket not found"));
    return promise;
  }
  const client = connect(socket);
  let out = "";
  const timer = setTimeout(() => {
    client.destroy();
    reject(new Error("hyprland: response timeout"));
  }, timeoutMs);
  client.on("connect", () => client.write(`${command}\n`));
  client.on("data", (chunk) => {
    out += chunk.toString();
  });
  client.on("end", () => {
    clearTimeout(timer);
    resolve(out.trim());
  });
  client.on("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  return promise;
}

interface CpuSample {
  at: number;
  idle: number;
  total: number;
}
let cpuSample: CpuSample | null = null;

function readCpuTimes(): CpuSample {
  const line = readFileSync("/proc/stat", "utf8").split("\n")[0]?.trim() ?? "";
  const fields = line.split(/\s+/).slice(1).map(Number);
  const total = fields.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
  const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
  return { at: Date.now(), idle, total };
}

function readMeminfo(): { totalMb: number; availMb: number } {
  let totalMb = 0;
  let availMb = 0;
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const total = /^MemTotal:\s+(\d+)/m.exec(text);
    const avail = /^MemAvailable:\s+(\d+)/m.exec(text);
    if (total) totalMb = Math.floor(Number(total[1]) / 1024);
    if (avail) availMb = Math.floor(Number(avail[1]) / 1024);
  } catch {
    /* keep zeros */
  }
  return { totalMb, availMb };
}

/** Load snapshot. Busy share comes from the delta since the previous call, or from loadavg on the first call. */
export function readLoad(): Load {
  const now = readCpuTimes();
  let cpuBusyPct = 0;
  let load1 = 0;
  try {
    load1 = Number.parseFloat(readFileSync("/proc/loadavg", "utf8").split(" ")[0] ?? "0") || 0;
  } catch {
    load1 = 0;
  }
  if (cpuSample && now.at - cpuSample.at < 5000 && now.total > cpuSample.total) {
    const dTotal = now.total - cpuSample.total;
    const dIdle = now.idle - cpuSample.idle;
    cpuBusyPct = Math.round((Math.max(0, dTotal - dIdle) / dTotal) * 100);
  } else {
    cpuBusyPct = Math.round((Math.min(load1, CORES) / CORES) * 100);
  }
  cpuSample = now;
  const mem = readMeminfo();
  return {
    cores: CORES,
    load1: Math.round(load1 * 100) / 100,
    busyCores: Math.min(CORES, Math.round((cpuBusyPct / 100) * CORES)),
    cpuBusyPct,
    memTotalMb: mem.totalMb,
    memAvailMb: mem.availMb,
    gpuUtilPct: null,
  };
}

const presence = {
  cursor: null as string | null,
  lastMotionAt: 0,
  activeWindow: null as string | null,
  fullscreen: false,
  game: false,
  monitorsOn: true,
  hyprland: false,
  errors: 0,
};
let timer: NodeJS.Timeout | null = null;
let tick = 0;
let sampling: Promise<void> | null = null;

/** One presence sample: cursor motion every tick, window and monitors every fifth tick. */
export function sampleOnce(): Promise<void> {
  if (sampling) return sampling;
  sampling = (async () => {
    try {
      const cursor = await hypr("cursorpos");
      presence.hyprland = true;
      if (presence.cursor !== null && cursor !== presence.cursor) presence.lastMotionAt = Date.now();
      presence.cursor = cursor;
      if (tick % 5 === 0) {
        const window = JSON.parse(await hypr("j activewindow")) as Record<string, unknown>;
        const cls = typeof window.class === "string" && window.class ? window.class : null;
        presence.activeWindow = cls;
        presence.fullscreen = Number(window.fullscreen ?? 0) > 0;
        presence.game = cls !== null && GAME_CLASS.test(cls);
        const monitors = JSON.parse(await hypr("j monitors")) as Array<Record<string, unknown>>;
        presence.monitorsOn = monitors.length === 0 || monitors.some((monitor) => monitor.dpmsStatus === true);
      }
      presence.errors = 0;
    } catch {
      presence.errors += 1;
    } finally {
      tick += 1;
      sampling = null;
    }
  })();
  return sampling;
}

export function startSampler(intervalMs = 1000): void {
  if (timer) return;
  void sampleOnce();
  timer = setInterval(() => {
    void sampleOnce();
  }, intervalMs);
  timer.unref?.();
}

export function stopSampler(): void {
  clearInterval(timer ?? undefined);
  timer = null;
}

/** Presence from the sampler state. active: motion within idleMs, or fullscreen, or a game. */
export function readPresence(idleMs = 3000): Presence {
  const sinceMotion = presence.lastMotionAt ? Math.round((Date.now() - presence.lastMotionAt) / 1000) : null;
  const signals: string[] = [];
  let userState: Presence["userState"];
  if (presence.hyprland && !presence.monitorsOn) {
    userState = "away";
    signals.push("monitors are off");
  } else if (
    (sinceMotion !== null && sinceMotion * 1000 < idleMs) ||
    presence.fullscreen ||
    presence.game
  ) {
    userState = "active";
    if (sinceMotion !== null) signals.push(`cursor motion ${sinceMotion}s ago`);
  } else {
    userState = "still";
    if (sinceMotion !== null) signals.push(`no cursor motion for ${sinceMotion}s`);
    else signals.push(presence.hyprland ? "no cursor motion observed" : "Hyprland unavailable");
  }
  if (presence.activeWindow) signals.push(`active window ${presence.activeWindow}`);
  if (presence.fullscreen) signals.push("fullscreen mode");
  if (presence.game) signals.push("a game is running");
  return {
    userState,
    activeWindow: presence.activeWindow,
    fullscreen: presence.fullscreen,
    game: presence.game,
    monitorsOn: presence.monitorsOn,
    signals,
  };
}

let owners: { at: number; byDeviceInode: Map<string, string> } | null = null;

/** glibc device number split: the same numbers /proc/locks prints in hex. */
const deviceMajor = (dev: number): number => ((dev >> 8) & 0xfff) | ((dev >> 32) & ~0xfff);
const deviceMinor = (dev: number): number => (dev & 0xff) | ((dev >> 12) & ~0xff);

/** Session-owner lock files keyed by "major:minor:inode" of their device and inode. */
function sessionOwners(): Map<string, string> {
  if (owners && Date.now() - owners.at < 10000) return owners.byDeviceInode;
  const byDeviceInode = new Map<string, string>();
  const dir = `${HOME}/.omp/run/session-owners`;
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".lock")) continue;
      const status = statSync(`${dir}/${file}`);
      byDeviceInode.set(`${deviceMajor(status.dev)}:${deviceMinor(status.dev)}:${status.ino}`, file.slice(0, -5));
    }
  } catch {
    /* no registry */
  }
  owners = { at: Date.now(), byDeviceInode };
  return byDeviceInode;
}

/** Live omp processes mapped to their session id through /proc/locks. */
export function sessionsByPid(): Map<number, string> {
  const result = new Map<number, string>();
  const byDeviceInode = sessionOwners();
  if (byDeviceInode.size === 0) return result;
  try {
    for (const line of readFileSync("/proc/locks", "utf8").split("\n")) {
      const tokens = line.trim().split(/\s+/);
      const index = tokens.findIndex((token) => /^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/i.test(token));
      if (index < 1) continue;
      const pid = Number(tokens[index - 1]);
      const [maj, min, ino] = tokens[index].split(":").map((part) => Number.parseInt(part, 16));
      const session = byDeviceInode.get(`${maj}:${min}:${ino}`);
      if (Number.isInteger(pid) && session) result.set(pid, session);
    }
  } catch {
    /* unreadable */
  }
  return result;
}

/** Other live omp processes with their working directories. */
export function readRivals(self: number): Rival[] {
  const byPid = sessionsByPid();
  const rivals: Rival[] = [];
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === self) continue;
      try {
        if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() !== "omp") continue;
      } catch {
        continue;
      }
      let cwd: string | null = null;
      let children = 0;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        cwd = null;
      }
      try {
        const lists = readdirSync(`/proc/${pid}/task`);
        for (const task of lists) {
          children += readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean).length;
        }
      } catch {
        children = 0;
      }
      rivals.push({ pid, cwd, session: byPid.get(pid) ?? null, children });
    }
  } catch {
    return rivals;
  }
  return rivals;
}

export { HOME };
