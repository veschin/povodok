/** Safe docker and compose commands with session ownership and resource limits. */

import { homedir } from "node:os";
import { join } from "node:path";

export const LABEL = "povodok.session";

/** Words of a docker call that delete or stop a resource; such a call quotes the owner's request in "task". */
export const DELETING = /(?:^|\s)(?:rm|rmi|prune|kill|restart|pause|unpause|leave|disconnect)(?:\s|$)/;
/** Compose commands that stop or remove a stack. */
export const STACK_DOWN = /^(?:down|rm|stop|kill|restart)$/;
/** The quote a guarded call names as its ready form. */
export const TASK_QUOTE = "<quote of the owner task that requires it>";

export interface DockerOp {
  tool: "docker" | "compose";
  args: string[];
  note?: string;
  destructive: boolean;
}

export interface OwnedOp {
  check: DockerOp;
  action: DockerOp;
  destructive: true;
}

export interface RunParams {
  name: string;
  image: string;
  cmd?: string[];
  detach?: boolean;
  rm?: boolean;
  cpus?: number;
  memoryMb?: number;
  pids?: number;
  env?: Record<string, string>;
  ports?: Array<{ host: number; container: number }>;
  /** Host paths mounted into the container, as `host:container[:mode]`. */
  volumes?: string[];
  workdir?: string;
  /** Docker options the operation does not translate; they go to docker before the image. */
  extra?: string[];
}

export interface ExecParams {
  container: string;
  cmd: string[];
  user?: string;
  /** Docker options the operation does not translate; they go to docker before the container. */
  extra?: string[];
}

export interface LogsParams {
  container: string;
  tail?: number;
  since?: string;
}

export interface TargetParams {
  container: string;
  timeoutSec?: number;
  force?: boolean;
  volumes?: boolean;
  /** Quote from the owner's request that requires acting on a foreign container. */
  task?: string;
}

export interface ComposeParams {
  name: string;
  specPath: string;
  composePath: string;
  build?: boolean;
  services?: string[];
}

export type WaitState = "healthy" | "running" | "exited";

export interface ComposeLogsParams {
  project: string;
  service: string;
  tail?: number;
  since?: string;
}

export interface PsRow {
  names: string;
  image: string;
  status: string;
  ports: string;
  session: string | null;
  user: boolean;
}

/** Cleans a name: lowercase Latin letters, digits, hyphen and underscore remain. */
function cleanName(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "stand";
}

/** Compose project name for the session. */
export function projectName(sessionId: string, name: string): string {
  return `povodok-${sessionId.slice(0, 8)}-${cleanName(name)}`;
}

/** Container name for the session. */
export function containerName(sessionId: string, name: string): string {
  return `${sessionId.slice(0, 8)}-${cleanName(name)}`;
}

/** Run a container with session ownership and resource limits. */
export function run(sessionId: string, p: RunParams): DockerOp {
  const cpus = p.cpus ?? 1;
  const memoryMb = p.memoryMb ?? 512;
  const pids = p.pids ?? 256;
  const args: string[] = ["run"];
  if (p.detach) args.push("--detach");
  if (p.rm) args.push("--rm");
  args.push("--name", containerName(sessionId, p.name));
  args.push("--label", `${LABEL}=${sessionId}`);
  args.push("--cpus", String(cpus));
  args.push("--memory", `${memoryMb}M`);
  args.push("--pids-limit", String(pids));
  args.push("--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3");
  if (p.env) {
    for (const key of Object.keys(p.env)) {
      args.push("-e", `${key}=${p.env[key]}`);
    }
  }
  if (p.ports) {
    for (const port of p.ports) {
      args.push("-p", `127.0.0.1:${port.host}:${port.container}`);
    }
  }
  for (const volume of p.volumes ?? []) args.push("--volume", volume);
  if (p.workdir) args.push("--workdir", p.workdir);
  args.push(...(p.extra ?? []));
  args.push(p.image);
  if (p.cmd) args.push(...p.cmd);
  return {
    tool: "docker",
    args,
    note: `container ${containerName(sessionId, p.name)}; resources limited: ${cpus} CPU, ${memoryMb}M, ${pids} processes`,
    destructive: false,
  };
}

/** Run a command inside a session container. */
export function execIn(p: ExecParams): DockerOp {
  const args: string[] = ["exec"];
  if (p.user) args.push("-u", p.user);
  args.push(...(p.extra ?? []));
  args.push(p.container, ...p.cmd);
  return { tool: "docker", args, destructive: false };
}

/** Read container logs. */
export function logs(p: LogsParams): DockerOp {
  const args: string[] = ["logs"];
  if (p.tail !== undefined) args.push("--tail", String(p.tail));
  if (p.since !== undefined) args.push("--since", p.since);
  args.push(p.container);
  return { tool: "docker", args, destructive: false };
}

/** Read the logs of one service of a compose stack. */
export function composeLogs(p: ComposeLogsParams): DockerOp {
  const args: string[] = ["docker", "compose", "-p", p.project, "logs"];
  if (p.since !== undefined) args.push("--since", p.since);
  if (p.tail !== undefined) args.push("--tail", String(p.tail));
  args.push(p.service);
  return { tool: "compose", args, destructive: false };
}

/** Inspect the container state for a wait poll. */
export function inspectState(container: string): DockerOp {
  return {
    tool: "docker",
    args: ["inspect", "--format", "{{json .State}}", container],
    destructive: false,
  };
}

/**
 * Observed state of one wait poll: "running" from .State.Running, "exited"
 * from .State.Status, "healthy" from .State.Health.Status ("none" when the
 * container has no healthcheck). Anything else is the raw status.
 */
export function observedState(json: string, want: WaitState): string {
  let state: { Status?: unknown; Running?: unknown; Health?: { Status?: unknown } };
  try {
    state = JSON.parse(json.trim()) as typeof state;
  } catch {
    return "";
  }
  if (want === "healthy") {
    const health = state.Health?.Status;
    return typeof health === "string" ? health : "none";
  }
  const status = typeof state.Status === "string" ? state.Status : "";
  if (want === "running") return state.Running === true ? "running" : status;
  return status;
}

/** Ports a ps row publishes on the host: single ports and ranges. */
export function publishedPorts(portsField: string): number[] {
  const out: number[] = [];
  for (const match of portsField.matchAll(/:(\d+)(?:-(\d+))?->/g)) {
    const lo = Number.parseInt(match[1] ?? "0", 10);
    const hi = match[2] !== undefined ? Number.parseInt(match[2], 10) : lo;
    for (let port = lo; port <= hi; port++) out.push(port);
  }
  return out;
}

/** First free port in the 30000-40000 range. */
export function freePort(used: number[]): number {
  const taken = new Set(used);
  for (let port = 30000; port <= 40000; port++) {
    if (!taken.has(port)) return port;
  }
  return -1;
}

/** The session label value of a comma-separated label column; null when unlabeled. */
export function labelSession(labels: string): string | null {
  for (const label of labels.split(",")) {
    const pair = label.trim();
    if (pair.startsWith(`${LABEL}=`)) return pair.slice(LABEL.length + 1);
  }
  return null;
}

/** Check whether a compose project is already up. */
export function composeUpCheck(project: string): DockerOp {
  return {
    tool: "docker",
    args: [
      "ps",
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--filter",
      "status=running",
      "--format",
      "{{.Names}}",
    ],
    destructive: false,
  };
}

/** List the session's containers with their compose project, for cleanup. */
export function cleanupList(sessionId: string): DockerOp {
  return {
    tool: "docker",
    args: [
      "ps",
      "-a",
      "--filter",
      `label=${LABEL}=${sessionId}`,
      "--format",
      '{{.Names}}\t{{.Label "com.docker.compose.project"}}',
    ],
    destructive: false,
  };
}

/** Check that a container belongs to the session. */
function ownedCheck(container: string): DockerOp {
  return {
    tool: "docker",
    args: ["inspect", "--format", `{{ index .Config.Labels "${LABEL}" }}`, container],
    destructive: false,
  };
}

/** Stop a container: the session's own containers are confirmed by the label check. */
export function stop(p: TargetParams): OwnedOp {
  const args: string[] = ["stop"];
  args.push("-t", String(p.timeoutSec ?? 10));
  args.push(p.container);
  return {
    check: ownedCheck(p.container),
    action: { tool: "docker", args, destructive: true },
    destructive: true,
  };
}

/** Remove a container: the session's own containers are confirmed by the label check. */
export function remove(p: TargetParams): OwnedOp {
  const args: string[] = ["rm"];
  if (p.force) args.push("-f");
  if (p.volumes) args.push("-v");
  args.push(p.container);
  return {
    check: ownedCheck(p.container),
    action: { tool: "docker", args, destructive: true },
    destructive: true,
  };
}

/** Remove the session's stopped containers; with a task quote, all stopped containers. */
export function pruneOwn(sessionId: string, task?: string): DockerOp {
  const quoted = task !== undefined && task.length > 0;
  return {
    tool: "docker",
    args: quoted
      ? ["container", "prune", "--force"]
      : ["container", "prune", "--force", "--filter", `label=${LABEL}=${sessionId}`],
    note: quoted ? `all stopped containers are removed at the owner's request: "${task}"` : undefined,
    destructive: false,
  };
}

/** Directory of the compose generator and validator: named by the environment, else the local docker stands skill. */
function composeScripts(): string {
  return process.env.POVOOK_COMPOSE_SCRIPTS ?? join(homedir(), ".omp", "agent", "managed-skills", "docker-local-stands", "scripts");
}

/** Build, validate and start a compose stack. */
export function composeUp(sessionId: string, p: ComposeParams): DockerOp[] {
  const project = projectName(sessionId, p.name);
  const genArgs = [
    "python3",
    join(composeScripts(), "gen_compose.py"),
    "--spec",
    p.specPath,
    "--stdout",
  ];
  return [
    {
      tool: "compose",
      args: genArgs,
      note: "compose file generated with default limits: 1 CPU, 512M, 256 processes, ports bound to 127.0.0.1",
      destructive: false,
    },
    {
      tool: "compose",
      args: [
        "python3",
        join(composeScripts(), "validate_compose.py"),
        p.composePath,
      ],
      destructive: false,
    },
    {
      tool: "compose",
      args: [
        "docker",
        "compose",
        "-p",
        project,
        "-f",
        p.composePath,
        "up",
        "--detach",
        ...(p.build ? ["--build"] : []),
        ...(p.services ?? []),
      ],
      destructive: false,
    },
    {
      tool: "compose",
      args: ["docker", "compose", "-p", project, "ps"],
      destructive: false,
    },
  ];
}

/** Stop a compose stack: the session's own by name, a foreign one only with a task quote. */
export function composeDown(
  sessionId: string,
  p: { name?: string; project?: string; volumes?: boolean; task?: string },
): DockerOp {
  const project = p.project !== undefined && p.project.length > 0 ? p.project : projectName(sessionId, p.name ?? "");
  const args: string[] = ["docker", "compose", "-p", project, "down"];
  if (p.volumes) args.push("--volumes");
  const quoted = p.task !== undefined && p.task.length > 0;
  return {
    tool: "compose",
    args,
    note: quoted ? `the stack ${project} is stopped at the owner's request: "${p.task}"` : undefined,
    destructive: true,
  };
}

/** List the session containers with their reported disk size, for disk accounting. */
export function dfList(sessionId: string): DockerOp {
  return {
    tool: "docker",
    args: ["ps", "-a", "--filter", `label=${LABEL}=${sessionId}`, "--format", "{{.Names}}\t{{.Size}}"],
    destructive: false,
  };
}

/**
 * Injects per-service json-file log limits (10 MB, 3 files) into a compose file.
 * Conservative line-based transform, so no YAML dependency: a service is a key
 * indented exactly two spaces; anything else (including `services: {}` or a file
 * without `services:`) is returned unchanged. A service that already declares
 * `logging:` is left alone.
 */
export function injectComposeLogLimits(yaml: string): string {
  const lines = yaml.split("\n");
  if (!lines.some((line) => /^services:\s*(#.*)?$/.test(line))) return yaml;
  const serviceKey = (line: string): boolean => /^ {2}[A-Za-z0-9_.-]+:\s*(#.*)?$/.test(line);
  const block = [
    "    logging:",
    "      driver: json-file",
    "      options:",
    '        max-size: "10m"',
    '        max-file: "3"',
  ];
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!serviceKey(line)) {
      out.push(line);
      i += 1;
      continue;
    }
    out.push(line);
    // End of the service block: the next non-blank line indented two spaces or less.
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j] as string;
      if (next.trim().length > 0 && next.length - next.trimStart().length <= 2) break;
      j += 1;
    }
    let end = j;
    while (end > i + 1 && (lines[end - 1] as string).trim().length === 0) end -= 1;
    const body = lines.slice(i + 1, end);
    out.push(...body);
    if (!body.some((entry) => /^\s*logging:\s*(#.*)?$/.test(entry))) out.push(...block);
    for (let k = end; k < j; k += 1) out.push(lines[k] as string);
    i = j;
  }
  return out.join("\n");
}

/** Parse docker ps output with labels. */
export function parsePs(table: string): PsRow[] {
  const rows: PsRow[] = [];
  const lines = table.split("\n");
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const parts = line.split("\t");
    const names = parts[0] ?? "";
    const image = parts[1] ?? "";
    const status = parts[2] ?? "";
    const ports = parts[3] ?? "";
    const labels = parts[4] ?? "";
    const session = labelSession(labels);
    const user = session === null;
    rows.push({ names, image, status, ports, session, user });
  }
  return rows;
}
