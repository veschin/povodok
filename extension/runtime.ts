/**
 * Frozen runtime contract of the eval-tools extension.
 * Tools live in extension/tools/<name>.ts and get everything host-related from here.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { registerStarted } from "../src/verdict";

// ---- schema surface: the subset of the host schema builder the tools use

export interface Schema {
	optional(): Schema;
	describe(text: string): Schema;
	min(value: number): Schema;
	max(value: number): Schema;
	int(): Schema;
}
export interface ZodLike {
	object(shape: Record<string, Schema>): Schema;
	string(): Schema;
	number(): Schema;
	boolean(): Schema;
	enum(values: readonly string[]): Schema;
	union(options: Schema[]): Schema;
	array(item: Schema): Schema;
	/** A map with string keys and a value of any type; absent in a reduced builder. */
	record?(key: Schema, value: Schema): Schema;
	unknown?(): Schema;
}

// ---- tool surface

export interface ToolResult {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
	details?: Record<string, unknown>;
	isError?: boolean;
}
export interface ToolContext {
	cwd: string;
	sessionManager: { getSessionId(): string };
	agent?: { kind: "main" | "sub"; id: string; name: string };
	addAdditionalContext?(context: string): void;
	/** Present only for a tool that shadows a native built-in of the same name; runs that native tool. */
	invokeTool?(params: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<ToolResult>;
}
export interface ToolDefinition {
	name: string;
	label: string;
	description: string;
	parameters: Schema;
	strict?: boolean;
	hidden?: boolean;
	defaultInactive?: boolean;
	/** `essential` keeps the tool a top-level function where the host would mount it as a command inside bash. */
	loadMode?: "essential" | "discoverable";
	execute(
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: ToolContext,
	): Promise<ToolResult>;
}
export interface CallEvent {
	toolName: string;
	input: Record<string, unknown>;
}
/** Names of the tools this proxy registered; the session policy leaves their calls to the proxy. */
export const proxyTools = new Set<string>();
/** The tools this extension registered, by name: a call line of such a tool runs it without the host dispatch. */
export const ownTools = new Map<string, ToolDefinition>();
export interface CallContext {
	cwd: string;
	sessionManager: { getSessionId(): string };
	agent?: { kind: "main" | "sub"; id: string; name: string };
}
export interface CallResult {
	block?: boolean;
	reason?: string;
	input?: Record<string, unknown>;
	additionalContext?: string;
}
/** The system prompt of the next request as the host assembled it; `revive` wakes a parked subagent. */
export interface AgentStartEvent {
	type: "before_agent_start";
	reason: "prompt" | "revive";
	prompt: string;
	images?: unknown[];
	systemPrompt: string[];
}
export interface AgentStartResult {
	/** Replacement for the next request and its continuations; extensions chain in order. */
	systemPrompt?: string[];
}
/** Minimal view of the host API; the real type is OMP's ExtensionAPI. */
export interface Api {
	zod: ZodLike;
	on(event: "tool_call", handler: (event: CallEvent, ctx: CallContext) => Promise<CallResult | undefined>): void;
	on(event: "before_agent_start", handler: (event: AgentStartEvent, ctx: CallContext) => AgentStartResult | undefined): void;
	on(event: "agent_start", handler: () => void): void;
	on(event: "agent_end", handler: () => void): void;
	on(event: "session_start", handler: (event: unknown, ctx: CallContext) => void | Promise<void>): void;
	on(event: "session_shutdown", handler: (event: { reason: string }) => void): void;
	registerTool(tool: ToolDefinition): void;
	getAllTools(): Array<{ name: string }>;
	getActiveTools(): Promise<Array<string | { name: string }>> | Array<string | { name: string }>;
	setActiveTools(names: string[]): Promise<void>;
}

/** Active tool names from the host: plain strings today, objects with a name elsewhere. */
export const toolNames = (tools: ReadonlyArray<string | { name: string }>): string[] =>
	tools.map((tool) => (typeof tool === "string" ? tool : tool.name));

// ---- process running

export interface RunResult {
	code: number | null;
	/** Signal name that ended the process, or null when it exited normally. */
	signal?: string | null;
	/** True when the timeout ended the process. */
	timedOut?: boolean;
	stdout: string;
	stderr: string;
	ms: number;
	truncated: boolean;
	command: string;
}
export interface RunOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	nice?: number;
	stdin?: string;
	/** Appended live while the child runs; lets a detached deadline read the tail. */
	capture?: { stdout: string; stderr: string };
	/** Session that owns the spawned process; set to register its pid for cleanup. */
	owner?: string;
}
/** Limits of the scope tier: a cgroup created for one command. */
export interface ScopeLimits {
	cpuQuotaPct: number;
	memMb: number;
	tasks: number;
}
export type Runner = (program: string, args: string[], options?: RunOptions) => Promise<RunResult>;

export const MAX_OUTPUT = 6000;

export const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });
export const fail = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/** The whole error taxonomy a model has to learn: nine codes, one line each. */
export type RefusalCode = "POLICY" | "ROUTE" | "ARGS" | "STATE" | "LIMIT" | "NET" | "HOST" | "INTERNAL";

/** Compact refusal for a model: `REFUSED <CODE>: <reason>. Call: <ready call>`. */
export const refused = (code: RefusalCode, reason: string, readyCall: string): ToolResult =>
	fail(`REFUSED ${code}: ${reason.replace(/\.$/, "")}. Call: ${readyCall}`);

/** Rough token cost of a text, four characters per token; used for the `tokens_saved` field. */
export const estimateTokens = (value: string): number => Math.ceil(value.length / 4);
export const str = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
export const num = (value: unknown, fallback: number): number => {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number.parseFloat(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : fallback;
};
/** "20", "20s" and 20 give 20; anything else gives the fallback. */
export const seconds = (value: unknown, fallback: number): number => num(typeof value === "string" ? value.trim().replace(/s$/i, "") : value, fallback);
/** "~" and "~/x" give the absolute home path; other strings are unchanged. */
export const expandHome = (value: string): string => (value === "~" || value.startsWith("~/") ? `${process.env.HOME ?? ""}${value.slice(1)}` : value);
export const sessionIdOf = (ctx: ToolContext | CallContext): string => {
	try {
		return ctx.sessionManager.getSessionId() || "nosession";
	} catch {
		return "nosession";
	}
};
/** Line count above which duplicates anywhere in the output collapse, not only consecutive runs. */
export const DEDUPE_LINE_THRESHOLD = 400;

const isJsonDocument = (value: string): boolean => {
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
	try {
		JSON.parse(trimmed);
		return true;
	} catch {
		return false;
	}
};

/**
 * Output economy before the tail cut: runs of consecutive identical non-empty
 * lines collapse to one line plus ` (xN)`; empty lines collapse to one. When
 * the whole output exceeds 400 lines, identical lines anywhere collapse the
 * same way (first occurrence kept, later ones dropped). A single JSON document
 * passes through untouched. Returns the number of lines removed.
 */
export const dedupeLines = (value: string): { body: string; savedLines: number } => {
	if (isJsonDocument(value)) return { body: value, savedLines: 0 };
	const raw = value.split("\n");
	const global = raw.length > DEDUPE_LINE_THRESHOLD;
	const counts = new Map<string, number>();
	for (const line of raw) {
		if (line === "") continue;
		counts.set(line, (counts.get(line) ?? 0) + 1);
	}
	const seen = new Set<string>();
	const emit = (line: string, repeat: number): string => {
		if (global) {
			const total = counts.get(line) ?? 1;
			return total > 1 ? `${line} (x${total})` : line;
		}
		return repeat > 1 ? `${line} (x${repeat})` : line;
	};
	const out: string[] = [];
	let i = 0;
	while (i < raw.length) {
		const line = raw[i];
		let run = 1;
		while (i + run < raw.length && raw[i + run] === line) run++;
		if (line === "") out.push("");
		else if (!global || !seen.has(line)) {
			if (global) seen.add(line);
			out.push(emit(line, run));
		}
		i += run;
	}
	const collapsed: string[] = [];
	for (const line of out) if (line !== "" || collapsed[collapsed.length - 1] !== "") collapsed.push(line);
	return { body: collapsed.join("\n"), savedLines: raw.length - collapsed.length };
};

export const tail = (value: string, max = MAX_OUTPUT): { body: string; truncated: boolean; savedLines: number } => {
	const deduped = dedupeLines(value);
	if (deduped.body.length <= max) return { body: deduped.body, truncated: false, savedLines: deduped.savedLines };
	return { body: deduped.body.slice(0, max), truncated: true, savedLines: deduped.savedLines };
};

/** Runs a program with a timeout and a bounded output. */
export const run: Runner = (program, args, options = {}) => {
	const started = Date.now();
	const { promise, resolve } = Promise.withResolvers<RunResult>();
	const nice = options.nice !== undefined && options.nice > 0 ? ["-n", String(options.nice)] : null;
	const launched = nice ? ["nice", ...nice, program, ...args] : [program, ...args];
	const child = spawn(launched[0], launched.slice(1), { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcess;
	if (options.owner !== undefined && typeof child.pid === "number") registerStarted(options.owner, child.pid);
	const argv = launched;
	let out = "";
	let err = "";
	let truncated = false;
	let timedOut = false;
	const collect = (bucket: "out" | "err") => (chunk: Buffer) => {
		const piece = chunk.toString();
		if (options.capture) {
			if (bucket === "out") options.capture.stdout += piece;
			else options.capture.stderr += piece;
		}
		if (out.length + err.length > MAX_OUTPUT * 4) {
			truncated = true;
			return;
		}
		if (bucket === "out") out += piece;
		else err += piece;
	};
	if (!child.stdout || !child.stderr) {
		resolve({ code: null, stdout: "", stderr: "output streams unavailable", ms: Date.now() - started, truncated: false, command: argv.join(" ") });
		return promise;
	}
	child.stdout.on("data", collect("out"));
	child.stderr.on("data", collect("err"));
	const timer = options.timeoutMs ? setTimeout(() => {
		timedOut = true;
		child.kill("SIGTERM");
		const killer = setTimeout(() => child.kill("SIGKILL"), 2000);
		killer.unref();
	}, options.timeoutMs) : null;
	child.on("error", (error: NodeJS.ErrnoException) => {
		clearTimeout(timer ?? undefined);
		resolve({ code: null, signal: null, timedOut, stdout: "", stderr: String(error.message), ms: Date.now() - started, truncated: false, command: argv.join(" ") });
	});
	child.on("close", (code, signal) => {
		clearTimeout(timer ?? undefined);
		resolve({ code, signal: signal ?? null, timedOut, stdout: out, stderr: err, ms: Date.now() - started, truncated, command: argv.join(" ") });
	});
	child.stdin?.end(options.stdin);
	return promise;
};

/** Runs one shell command line; the line reaches `sh -c` exactly once. */
/** pipefail: the exit code of a pipeline is the failure of its first failing member, not of `tail`. */
/* dash exits on `set -o pipefail`; the guard enables it where the shell has it. */
export const shell = (command: string, options: RunOptions = {}): Promise<RunResult> =>
  run("sh", ["-c", `[ -n "\${BASH_VERSION:-}" ] && set -o pipefail; ${command}`], options);

/** Runs one command inside its own cgroup scope: kernel CPU quota, memory ceiling and task cap. */
export const scoped = (command: string, limits: ScopeLimits, options: RunOptions = {}): Promise<RunResult> =>
	run("systemd-run", ["--user", "--scope", "--quiet", "-p", `CPUQuota=${limits.cpuQuotaPct}%`, "-p", `MemoryMax=${limits.memMb}M`, "-p", `TasksMax=${limits.tasks}`, "--", "sh", "-c", command], options);

/** One status line of a finished command; model-facing. */
export const show = (result: RunResult): string => {
	const body = tail([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n"));
	const status = `code=${result.code ?? "launch error"} time=${result.ms} ms${body.truncated ? " output truncated" : ""}`;
	return body.body ? `${body.body}\n- ${status}` : status;
};

// ---- per-session state and background jobs

export interface SessionState {
	cwd: string;
	exports: Record<string, string>;
}
const sessions = new Map<string, SessionState>();

/** State of one session; created on first use with the fallback directory. */
export function sessionOf(sessionId: string, fallbackCwd = process.cwd()): SessionState {
	let state = sessions.get(sessionId);
	if (!state) {
		state = { cwd: fallbackCwd, exports: {} };
		sessions.set(sessionId, state);
	}
	return state;
}

export interface Job {
	id: string;
	sessionId: string;
	command: string;
	startedAt: number;
	done: Promise<RunResult>;
	result: RunResult | null;
}
const jobs = new Map<string, Job>();
let jobCounter = 0;

/** Starts a command in the background; the result arrives through `done`. */
export function startJob(sessionId: string, command: string, options: RunOptions = {}): Job {
	jobCounter += 1;
	const id = `job-${jobCounter}`;
	const job: Job = { id, sessionId, command, startedAt: Date.now(), done: Promise.resolve({ code: null, signal: null, stdout: "", stderr: "", ms: 0, truncated: false, command }), result: null };
	job.done = shell(command, options).then((result) => {
		job.result = result;
		return result;
	});
	jobs.set(id, job);
	return job;
}

/** Every job of a session, running and done, oldest first. */
export function jobsOf(sessionId: string): Job[] {
	return [...jobs.values()].filter((job) => job.sessionId === sessionId);
}

/** A job is visible only to the session that started it. */
export function getJob(id: string, sessionId: string): Job | undefined {
	const job = jobs.get(id);
	return job && job.sessionId === sessionId ? job : undefined;
}

/** Background jobs of a session that have not finished yet. */
export function runningJobs(sessionId: string): Array<{ id: string; command: string }> {
	const running: Array<{ id: string; command: string }> = [];
	for (const job of jobs.values()) {
		if (job.sessionId === sessionId && job.result === null) running.push({ id: job.id, command: job.command });
	}
	return running;
}

// ---- environment of a started command

/** Keys of the live desktop that a headless child must never see. */
export const DESKTOP_ENV_KEYS = ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"] as const;
export interface CommandEnv {
	headless: boolean;
	sandboxRoot: string;
	exports?: Record<string, string>;
}

/** Environment for a child: no desktop when headless, the session sandbox as TMPDIR, then the session exports. */
export function commandEnv(spec: CommandEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, ...spec.exports };
	if (spec.headless) {
		for (const key of DESKTOP_ENV_KEYS) delete env[key];
	}
	env.TMPDIR = spec.sandboxRoot;
	return env;
}

// ---- private display

/** Free X display number for a private Xvfb, never below 100 and never the user's :1. */
export function freeDisplay(sockets = "/tmp/.X11-unix"): number {
	const used = new Set(existsSync(sockets) ? readdirSync(sockets) : []);
	for (let n = 100; n < 200; n += 1) {
		if (!used.has(`X${n}`) && !existsSync(`/tmp/.X${n}-lock`)) return n;
	}
	return 199;
}

type XvfbProcess = ChildProcess & { display: string };
const xvfb = new Map<string, XvfbProcess>();
const XVFB_ATTEMPTS = 3;
const XVFB_READY_MS = 5000;
const XVFB_POLL_MS = 20;

/** How the private display is started and probed; the defaults touch the real host. */
export interface XvfbDeps {
	/** Starts the server on a display; defaults to Xvfb. */
	spawn?: (display: string) => ChildProcess;
	/** Resolves once the display accepts a connection; defaults to a connection to its socket. */
	connect?: (display: string) => Promise<void>;
	/** Ceiling of one readiness wait in milliseconds; defaults to 5000. */
	timeoutMs?: number;
}

/** Connects to the UNIX socket of a display; rejects until the server listens. */
function connectDisplay(display: string): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const socket = createConnection(`/tmp/.X11-unix/X${display.slice(1)}`);
	socket.on("error", reject);
	socket.on("connect", () => {
		socket.destroy();
		resolve();
	});
	return promise;
}

/** Resolves when the display accepts connections; rejects when its server exits or the ceiling passes. */
async function awaitDisplay(child: XvfbProcess, probe: (display: string) => Promise<void>, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (child.exitCode !== null) throw new Error(`Xvfb ${child.display} exited with code ${child.exitCode}`);
		try {
			await probe(child.display);
			return;
		} catch {
			// The server is still starting: probe again after a pause.
		}
		if (Date.now() >= deadline) {
			child.kill("SIGTERM");
			throw new Error(`display ${child.display} is not ready after ${timeoutMs} ms`);
		}
		await sleep(XVFB_POLL_MS);
	}
}

/**
 * One private Xvfb per session; reused while it lives. Resolves only when the display accepts
 * connections, so the first command of a session never meets a display that is still starting.
 * A server that exits at once (its display was taken meanwhile) is replaced on the next free one.
 */
export async function ensureXvfb(sessionId: string, deps: XvfbDeps = {}): Promise<{ display: string }> {
	const running = xvfb.get(sessionId);
	if (running && running.exitCode === null) return { display: running.display };
	const start =
		deps.spawn ?? ((display: string) => spawn("Xvfb", [display, "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], { stdio: "ignore", detached: true }));
	const probe = deps.connect ?? connectDisplay;
	let failure = new Error("Xvfb could not be started");
	for (let attempt = 0; attempt < XVFB_ATTEMPTS; attempt += 1) {
		const display = `:${freeDisplay()}`;
		const child = start(display) as XvfbProcess;
		child.display = display;
		child.unref();
		xvfb.set(sessionId, child);
		registerStarted(sessionId, child.pid ?? -1);
		if (child.pid === undefined) break;
		try {
			await awaitDisplay(child, probe, deps.timeoutMs ?? XVFB_READY_MS);
			return { display };
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
		}
	}
	xvfb.delete(sessionId);
	throw new Error(`no private display could be started: ${failure.message}`);
}

export function stopXvfb(): void {
	for (const child of xvfb.values()) child.kill("SIGTERM");
	xvfb.clear();
}
