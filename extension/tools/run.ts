/**
 * eval-run: the command tool that shadows the native `bash`. Every command the
 * model runs goes through here: policy screening, class limits, headless
 * environment, sandbox TMPDIR, background jobs. Contract MVP 6.1.
 */
import { capParallelFlags, classifyCommand, limitsFor, skillScript, TIER, tasksFor, wrapCommand, type CommandClass, type Limits } from "../../src/defaults";
import { isGuiCommand, localScripts, readTextScript, screenCommand, screenCommandDeep, screenLocalScript, screenSkill } from "../../src/policy";
import { routeOf, tokenizeLine } from "../../src/route";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { ensureSandbox } from "../../src/sandbox";
import { readLoad } from "../../src/host";
import { getVerdict, startedPids } from "../../src/verdict";
import type { Verdict } from "../../src/contract";
import { embeddedToolCall, isToolDispatch, scopeCommand } from "../limits";
import { commandTool, HIDDEN_TOOLS } from "../hooks/session";
import {
	commandEnv,
	expandHome,
	fail,
	getJob,
	jobsOf,
	MAX_OUTPUT,
	ownTools,
	tail as tailText,
	proxyTools,
	run as runtimeRun,
	seconds,
	sessionIdOf,
	sessionOf,
	startJob,
	str,
	dedupeLines,
	estimateTokens,
	refused,
	text,
	type Api,
	type RunOptions,
	type Runner,
	type ToolContext,
	type ToolDefinition,
	type ToolResult,
} from "../runtime";

/** Host behaviour the tests substitute. */
export interface RunDeps {
	run?: Runner;
	verdict?: (sessionId: string, path: string | null) => Verdict;
	mounted?: Set<string>;
	/** Names of the tools the host mounts as commands; defaults to pi.getAllTools(). */
	toolNames?: () => string[];
	now?: () => number;
}

/** OMP commands dispatched by the host untouched, without local limits. */
const DEFAULT_MOUNTED = new Set(["lsp", "ast_grep", "ast_edit", "debug", "checkpoint", "rewind"]);

const DEFAULT_TIMEOUT_S = 60;

/** Corrected-call hint the model sees when the command line is unusable. */
const correctedCall = `{"command":"<command>"}`;

/** Refusal text for policy blocks, one `REFUSED POLICY` row per block with its ready replacement. */
function blocksMessage(blocks: Array<{ reason: string; alternative: string }>): string {
	return blocks.map((b) => textOf(refused("POLICY", b.reason, b.alternative))).join("\n");
}

/** Refusal with the corrected call as JSON, per the input contract. */
function failCorrected(hint: string): ToolResult {
	return refused("ARGS", "the command line is unusable", correctedCall.replace("<command>", hint));
}

/** Refusal when the budget allows no windows: the two allowed calls are named. */
function failNoWindows(command: string): ToolResult {
	return refused(
		"LIMIT",
		"the window budget allows no windows for this command",
		`eval-headless {"command": ${JSON.stringify(command)}} or eval-gui`,
	);
}

/** `cd <dir>` alone (optionally with a trailing `&&`) moves the session cwd. */
const CD_ONLY = /^cd\s+([^\s;&|]+)\s*(?:&&\s*)?$/;

/** Text of the first content block of a result; image blocks have none. */
function textOf(result: ToolResult): string {
	const block = result.content[0];
	return block?.type === "text" ? block.text : "";
}

/** Body of a finished command: repeated lines collapsed; the window cut happens below. */
function bodyOf(result: { stdout: string; stderr: string }): { body: string; savedLines: number } {
	return dedupeLines([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n"));
}

/** Head share of the output window budget: 40 % of MAX_OUTPUT. */
const HEAD_BUDGET = Math.floor(MAX_OUTPUT * 0.4);
/** Tail share of the output window budget: the remaining 60 %. */
const TAIL_BUDGET = MAX_OUTPUT - HEAD_BUDGET;

/**
 * Head-plus-tail window over `body` from `offset`: the first 40 % and the last
 * 60 % of the budget, line-aligned where a newline allows it, with one marker
 * line between them. `nextCursor` is the offset the next window starts at.
 */
function windowOf(body: string, offset = 0): { window: string; omitted: string; nextCursor: number | null } {
	const slice = offset > 0 ? body.slice(offset) : body;
	if (slice.length <= MAX_OUTPUT) return { window: slice, omitted: "", nextCursor: null };
	const headCut = slice.lastIndexOf("\n", HEAD_BUDGET - 1);
	const headEnd = headCut >= 0 ? headCut + 1 : HEAD_BUDGET;
	const tailCut = slice.indexOf("\n", slice.length - TAIL_BUDGET);
	const tailStart = tailCut >= 0 ? tailCut + 1 : slice.length - TAIL_BUDGET;
	const omitted = slice.slice(headEnd, tailStart);
	const omittedLines = omitted.split("\n").length;
	const head = slice.slice(0, headEnd).replace(/\n$/, "");
	const tailPart = slice.slice(tailStart);
	const window = omittedLines > 0 ? `${head}\n... ${omittedLines} lines omitted ...\n${tailPart}` : `${head}${tailPart}`;
	return { window, omitted, nextCursor: offset + headEnd };
}

/** Parameter that a bare first argument fills for each mounted tool. */
const BARE_KEY: Record<string, string> = {
	"eval-scout": "path",
	"eval-rg": "root",
	"eval-code": "root",
	"eval-net": "url",
	"eval-docker": "container",
};

/** Typed value of a flag argument: integer, boolean, or string. */
function typedValue(raw: string): number | boolean | string {
	if (/^-?\d+$/.test(raw)) return Number(raw);
	if (raw === "true") return true;
	if (raw === "false") return false;
	return raw;
}

/** Puts a value under a dotted key, creating the nested objects. */
function assignPath(target: Record<string, unknown>, key: string, value: unknown): void {
	const parts = key.split(".");
	let node: Record<string, unknown> = target;
	for (let i = 0; i < parts.length - 1; i += 1) {
		const part = parts[i];
		const next = node[part];
		if (typeof next !== "object" || next === null) node[part] = {};
		node = node[part] as Record<string, unknown>;
	}
	node[parts.at(-1) ?? key] = value;
}

/**
 * Rewrites a flag-style call of a mounted tool (`eval-rg /p --pattern x --around 1`)
 * into the JSON form the host dispatches (`eval-rg -j '{"root":"/p",...}'`).
 * Returns null for the JSON form, `--help`, unknown tools, or a value a single quote would break.
 */
export function normalizeToolCall(command: string): string | null {
	const tokens = tokenizeLine(command.trim());
	const name = tokens[0] ?? "";
	if (!BARE_KEY[name]) return null;
	if (tokens[1] === "-j" || tokens[1] === "--help") return null;
	// An unbalanced single quote would split a word; leave such a line alone.
	if (((command.match(/'/g) ?? []).length & 1) === 1) return null;
	const params: Record<string, unknown> = {};
	let bareFilled = false;
	for (let i = 1; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (!token.startsWith("--")) {
			if (!bareFilled) {
				params[BARE_KEY[name]] = token;
				bareFilled = true;
			}
			continue;
		}
		const [rawKey, inline] = token.slice(2).split(/=(.*)/s, 2);
		if (rawKey === undefined) continue;
		if (inline !== undefined) {
			assignPath(params, rawKey, typedValue(inline));
			continue;
		}
		const next = tokens[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			assignPath(params, rawKey, typedValue(next));
			i += 1;
		} else if (rawKey.startsWith("no-")) {
			assignPath(params, rawKey.slice(3), false);
		} else {
			assignPath(params, rawKey, true);
		}
	}
	const json = JSON.stringify(params);
	return json.includes("'") ? null : `${name} -j '${json}'`;
}

/** Output of a finished command stored per session so `page` can continue past the cut. */
interface PageStore {
	body: string;
	cls: CommandClass;
	limits: Limits;
	headless: boolean;
	code: number | null;
	signal: string | null;
	timedOut: boolean;
	cwd: string;
	ms: number;
	savedLines: number;
	streamTruncated: boolean;
}
const pageStores = new Map<string, PageStore>();

/** Body of the last finished run per session, cut or whole; `pick` alone reads it. */
const lastBodies = new Map<string, string>();

/** Extra status fields an `only`, `delta` or detached answer carries. */
interface StatusExtras {
	only?: string;
	failed?: number;
	delta?: { added: number; removed: number };
	detached?: string;
}

/** One model-facing status line: fixed key order, tokens_saved always, next_page only when cut. */
function statusLine(
	fields: { code: number | null; signal: string | null; timedOut: boolean; ms: number; truncated: boolean; savedLines: number; tokensSaved: number; nextCursor: number | null },
	cls: CommandClass,
	limits: Limits,
	headless: boolean,
	cwd: string,
	extras: StatusExtras = {},
): string {
	const status: Record<string, unknown> = {
		code: fields.code,
		signal: fields.signal,
		timed_out: fields.timedOut,
		ms: fields.ms,
		class: cls,
		limits: { threads: limits.threads, cpuQuotaPct: limits.cpuQuotaPct, memMb: limits.memMb, cpuSeconds: limits.cpuSeconds },
		truncated: fields.truncated,
		savedLines: fields.savedLines,
	};
	if (extras.only !== undefined) status["only"] = extras.only;
	if (extras.failed !== undefined) status["failed"] = extras.failed;
	if (extras.delta !== undefined) status["delta"] = extras.delta;
	if (extras.detached !== undefined) status["detached"] = extras.detached;
	status["tokens_saved"] = fields.tokensSaved;
	if (fields.nextCursor !== null) status["next_page"] = fields.nextCursor;
	status["cwd"] = cwd;
	status["headless"] = headless;
	return JSON.stringify(status);
}

/**
 * `only: "failures"` keeps test-runner failure lines plus the summary line
 * (the last line with passed, failed or tests counts) and counts the failures.
 */
const FAILURE_LINE = /(FAIL|FAILED|\(fail\)|✗|✘|not ok|Error|error:|AssertionError|Traceback|panic|expected)/;
const SUMMARY_LINE = /(passed|failed|tests)/;

/** True for a test runner command: its failures matter and its passing lines never do. */
const isTestRun = (command: string): boolean => {
	const head = command.trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, "").split(/&&|\|\||[;|]/)[0] ?? "";
	return /^(\S+\s+)?(bun|deno|go|cargo|pytest|make|jest|vitest|mocha|phpunit|dotnet|mvn|gradle|npm|pnpm|yarn|npx)(\s+\S+){0,3}\s+(test|check)\b/.test(head) || /^(pytest\b|python3?\s+-m\s+pytest\b)/.test(head);
};

function filterFailures(body: string): { body: string; failed: number } {
	const lines = body.split("\n");
	let summary = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (/\d/.test(lines[i]) && SUMMARY_LINE.test(lines[i])) {
			summary = i;
			break;
		}
	}
	const kept: string[] = [];
	let failed = 0;
	lines.forEach((line, i) => {
		if (i === summary) kept.push(line);
		else if (FAILURE_LINE.test(line)) {
			kept.push(line);
			failed += 1;
		}
	});
	return { body: kept.join("\n"), failed };
}

/** `only: "errors"` keeps error lines with two lines of context after each. */
const ERROR_LINE = /error|exception|fatal|panic|traceback|Segmentation/i;

function filterErrors(body: string): string {
	const lines = body.split("\n");
	const keep = new Set<number>();
	lines.forEach((line, i) => {
		if (ERROR_LINE.test(line)) {
			keep.add(i);
			keep.add(i + 1);
			keep.add(i + 2);
		}
	});
	return lines.filter((_line, i) => keep.has(i)).join("\n");
}

/** `pick` keeps the matching lines with their 1-based line numbers. */
function pickLines(body: string, re: RegExp): string[] {
	return body
		.split("\n")
		.map((line, i) => ({ line, n: i + 1 }))
		.filter((entry) => re.test(entry.line))
		.map((entry) => `${entry.n}: ${entry.line}`);
}

/** Compiled `pick` parameter; a broken pattern is a refusal. */
function pickOf(raw: unknown): RegExp | null {
	if (typeof raw !== "string" || raw === "") return null;
	try {
		return new RegExp(raw);
	} catch {
		return null;
	}
}

/** Stores and diffs run outputs for `delta: true`, keyed by the hash of the command. */
const deltaStores = new Map<string, Map<string, string>>();

/**
 * Line diff of two bodies: only changed lines, old ones prefixed `-` and new
 * ones `+`. Common prefix and suffix stay out; the middle goes through an LCS
 * while it is small enough, otherwise it counts as a full replacement.
 */
function diffLines(oldLines: string[], newLines: string[]): { lines: string[]; added: number; removed: number } {
	let start = 0;
	while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
	let endOld = oldLines.length;
	let endNew = newLines.length;
	while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
		endOld--;
		endNew--;
	}
	const a = oldLines.slice(start, endOld);
	const b = newLines.slice(start, endNew);
	const out: string[] = [];
	if (a.length * b.length > 4_000_000) {
		for (const line of a) out.push(`-${line}`);
		for (const line of b) out.push(`+${line}`);
	} else {
		const m = a.length;
		const n = b.length;
		const dp = new Uint32Array((m + 1) * (n + 1));
		for (let i = m - 1; i >= 0; i--) {
			for (let j = n - 1; j >= 0; j--) {
				dp[i * (n + 1) + j] = a[i] === b[j] ? dp[(i + 1) * (n + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (n + 1) + j], dp[i * (n + 1) + j + 1]);
			}
		}
		let i = 0;
		let j = 0;
		while (i < m && j < n) {
			if (a[i] === b[j]) {
				i++;
				j++;
			} else if (dp[(i + 1) * (n + 1) + j] >= dp[i * (n + 1) + j + 1]) {
				out.push(`-${a[i]}`);
				i++;
			} else {
				out.push(`+${b[j]}`);
				j++;
			}
		}
		while (i < m) out.push(`-${a[i++]}`);
		while (j < n) out.push(`+${b[j++]}`);
	}
	return { lines: out, added: out.filter((l) => l.startsWith("+")).length, removed: out.filter((l) => l.startsWith("-")).length };
}

/** Result of a finished command, background or foreground: status JSON, then the output window. */
function finished(
	result: { code: number | null; signal?: string | null; timedOut?: boolean; ms: number; truncated: boolean; stdout: string; stderr: string },
	cls: CommandClass,
	limits: Limits,
	headless: boolean,
	sessionId: string,
	cwd: string,
	page?: number,
	extras: StatusExtras = {},
): ToolResult {
	if (page !== undefined) {
		const store = pageStores.get(sessionId);
		if (!store || page < 0 || page > store.body.length) {
			return refused("STATE", "no stored cut output for this cursor; repeat the command without page", '{"command": "<the earlier command>"}');
		}
		const w = windowOf(store.body, page);
		const status = statusLine(
			{ code: store.code, signal: store.signal, timedOut: store.timedOut, ms: store.ms, truncated: w.nextCursor !== null, savedLines: store.savedLines, tokensSaved: estimateTokens(w.omitted), nextCursor: w.nextCursor },
			store.cls,
			store.limits,
			store.headless,
			store.cwd,
		);
		if (w.nextCursor === null) pageStores.delete(sessionId);
		return text(w.window ? `${status}\n${w.window}` : status);
	}
	const body = bodyOf(result);
	lastBodies.set(sessionId, body.body);
	const w = windowOf(body.body);
	const cut = w.nextCursor !== null;
	const status = statusLine(
		{ code: result.code, signal: result.signal ?? null, timedOut: result.timedOut ?? false, ms: result.ms, truncated: cut || result.truncated, savedLines: body.savedLines, tokensSaved: estimateTokens(w.omitted), nextCursor: w.nextCursor },
		cls,
		limits,
		headless,
		cwd,
		extras,
	);
	pageStores.set(sessionId, { body: body.body, cls, limits, headless, code: result.code, signal: result.signal ?? null, timedOut: result.timedOut ?? false, cwd, ms: result.ms, savedLines: body.savedLines, streamTruncated: result.truncated });
	return text(w.window ? `${status}\n${w.window}` : status);
}

/** What the host passes to a tool call; a call line of an own tool hands it on to that tool. */
interface Invocation {
	toolCallId: string;
	signal: AbortSignal | undefined;
	onUpdate: undefined;
}

/**
 * A call line of an own tool in the functions variant, where no native shell lies beneath the
 * command tool: `eval-rg -j '{…}'`, `eval-rg '{"…"}'`. The tool runs here with the parameters as given.
 */
function ownCall(line: string): { tool: ToolDefinition; params: Record<string, unknown> } | { error: ToolResult } | null {
	const match = /^(eval-[a-z]+)(?:\s+-j)?\s+'?(\{.*\})'?$/.exec(line.trim());
	const tool = match === null ? undefined : ownTools.get(match[1]!);
	if (tool === undefined) return null;
	try {
		const params = JSON.parse(match![2]!) as unknown;
		if (params === null || typeof params !== "object" || Array.isArray(params)) throw new Error("not an object");
		return { tool, params: params as Record<string, unknown> };
	} catch {
		return { error: refused("ARGS", `the arguments of ${tool.name} are not one JSON object`, `${tool.name} {"<parameter>": <value>}`) };
	}
}

/** Usage of an own tool for `--help`: its description and the names of its parameters. */
function helpOf(tool: ToolDefinition): string {
	const shape = (tool.parameters as { shape?: Record<string, unknown> } | null)?.shape;
	const names = shape === undefined || shape === null ? [] : Object.keys(shape);
	return `${tool.name} — ${tool.description}${names.length > 0 ? `\nParameters: ${names.join(", ")}` : ""}`;
}

export async function executeCommand(params: Record<string, unknown>, ctx: ToolContext, deps: RunDeps, invocation: Invocation = { toolCallId: "", signal: undefined, onUpdate: undefined }): Promise<ToolResult> {
	const sessionId = sessionIdOf(ctx);
	const state = sessionOf(sessionId, ctx.cwd);
	// A page request continues a stored cut window; nothing runs again.
	const pageRaw = params["page"];
	let page: number | undefined;
	if (pageRaw !== undefined) {
		if (typeof pageRaw !== "number" || !Number.isInteger(pageRaw) || pageRaw < 0) return refused("ARGS", "page must be a positive integer or absent", '{"page": 1}');
		// Models fill optional numbers with 0: page 0 means the start, that is no cursor at all.
		page = pageRaw > 0 ? pageRaw : undefined;
	}
	const mounted = deps.mounted ?? new Set([...DEFAULT_MOUNTED, ...(deps.toolNames?.() ?? [])]);

	// Verdict first: the job report and the policy screen both need it.
	const cwdRaw = typeof params["cwd"] === "string" && params["cwd"].trim() !== "" ? expandHome(params["cwd"]) : null;
	const verdict = deps.verdict ? deps.verdict(sessionId, cwdRaw) : getVerdict(sessionId);

	// 1a. The job list: every job of the session, running and done.
	if (str(params["job"]) === "list") {
		const list = jobsOf(sessionId).map((job) => {
			if (job.result === null) return { id: job.id, state: "running", cmd: job.command, ms: Date.now() - job.startedAt };
			const tailLines = [job.result.stdout, job.result.stderr].filter((part) => part.trim() !== "").join("\n").trim().split("\n").slice(-5);
			return { id: job.id, state: "done", code: job.result.code, ms: job.result.ms, tail: tailLines };
		});
		return text(JSON.stringify({ jobs: list, tokens_saved: estimateTokens(JSON.stringify(list)) }));
	}

	// 1b. Result of an earlier background job.
	const jobId = params["job"];
	if (jobId !== undefined) {
		const job = getJob(str(jobId), sessionId);
		if (!job) return refused("STATE", `job ${str(jobId)} is unknown to this session`, '{"job":"<job id>"}');
		const done = await job.done;
		const jobCls = classifyCommand(job.command);
		return finished(done, jobCls, limitsFor(jobCls, verdict.profile, { cores: verdict.load.cores, memAvailMb: verdict.load.memAvailMb }), true, sessionId, state.cwd, page);
	}

	// 1c. `pick` alone: the matching lines of the stored last output, without re-running.
	if (params["pick"] !== undefined && typeof params["command"] !== "string") {
		const re = pickOf(params["pick"]);
		if (!re) return refused("ARGS", "pick must be a valid regular expression", '{"pick":"<regex>"}');
		const stored = lastBodies.get(sessionId) ?? pageStores.get(sessionId)?.body;
		if (stored === undefined) return refused("STATE", "no stored output matches this session", '{"command":"<command>"}');
		const lines = pickLines(stored, re);
		const w = windowOf(lines.join("\n"));
		const meta = { pick: str(params["pick"]), matched: lines.length, tokens_saved: estimateTokens(w.omitted) };
		const metaLine = w.nextCursor === null ? JSON.stringify(meta) : JSON.stringify({ ...meta, next_page: w.nextCursor });
		return text(w.window ? `${metaLine}\n${w.window}` : metaLine);
	}

	// 2. The command line itself.
	const rawCommand = typeof params["command"] === "string" ? params["command"] : undefined;
	if (rawCommand === undefined || rawCommand.trim() === "") return failCorrected("git status");
	const command = rawCommand;
	// The reason of a request above the defaults is capped at 200 characters; the schema builder cannot cap strings.
	if (str(params["reason"]).length > 200) return failCorrected("git status");

	// 3. A call line of a tool: a flag-style call is rewritten into the JSON form first. Without the native
	// shell beneath the command tool (functions variant) an own tool runs here and a host tool is a function
	// of its own; otherwise the host dispatches the line.
	const normalized = normalizeToolCall(command);
	if (ctx.invokeTool === undefined) {
		const line = (normalized ?? command).trim();
		if (/^eval-[a-z]+\s+--help$/.test(line)) {
			const tool = ownTools.get(line.split(/\s+/)[0]!);
			if (tool !== undefined) return text(helpOf(tool));
		}
		const own = ownCall(line);
		if (own !== null) return "error" in own ? own.error : await own.tool.execute(invocation.toolCallId, own.params, invocation.signal, invocation.onUpdate, ctx);
		// The hidden raw tools keep the names of ordinary shell programs: they are no functions here.
		if (isToolDispatch(line, new Set([...mounted].filter((name) => !HIDDEN_TOOLS.has(name)))) && !HIDDEN_TOOLS.has(line.split(/\s+/)[0] ?? "")) {
			const head = line.split(/\s+/)[0]!;
			return refused("ARGS", `${head} is a tool of its own in this session: call it as a function, not on a command line`, head);
		}
	} else if (normalized !== null) {
		return await ctx.invokeTool({ command: normalized });
	} else if (isToolDispatch(command, mounted)) {
		return await ctx.invokeTool({ command });
	}
	// 3b. A tool call the host left alone because the line carries an operator inside its quotes, a
	// redirection or more commands: the shell would only answer "command not found". Alone on its
	// line it goes to the tool; otherwise the bare call is handed back and nothing runs.
	// The hidden raw tools keep the names of ordinary shell programs: `grep` in a pipeline filters
	// output, it is not a tool call.
	const embedded = embeddedToolCall(command, new Set([...mounted].filter((name) => !HIDDEN_TOOLS.has(name))));
	if (embedded !== null) {
		if (!ctx.invokeTool) return refused("HOST", "the host dispatch is not reachable here", JSON.stringify({ command }));
		if (embedded.call === command.trim()) return await ctx.invokeTool({ command });
		return refused("ARGS", `${embedded.name} is called on a command line of its own: no shell operators, pipes or redirections around it`, embedded.call);
	}

	// 3c. A command that belongs to an owner tool is refused with that tool's ready call; nothing runs.
	const route = routeOf(command, cwdRaw ?? state.cwd, sessionId);
	if (route !== null && mounted.has(route.tool)) return refused("ROUTE", route.reason, route.call);

	// 4. Class and limits under the presence profile and the live host load.
	const cls = classifyCommand(command);
	const load = deps.verdict ? verdict.load : readLoad();
	const limits = limitsFor(cls, verdict.profile, { cores: load.cores, memAvailMb: load.memAvailMb });

	// 5. Policy screen: every block is reported with its allowed alternative.
	// The class limit caps parallelism; the session budget never raises it.
	const decision = screenCommand(command, { threads: limits.threads, ownPids: startedPids(sessionId) });
	if (decision.blocks.length > 0) return fail(blocksMessage(decision.blocks));
	const effective = decision.rewritten ?? command;

	// 5b. A skill script is screened statically; privileged calls (sudo, systemctl restart,
	// docker stop, kill) pass only when the call quotes the owner's request in its reason field.
	if (cls === "skill") {
		const script = skillScript(command);
		if (script) {
			const allowPrivileged = str(params["reason"]).length > 0;
			const blocks = existsSync(script) ? screenSkill(readFileSync(script, "utf8"), allowPrivileged) : [];
			if (blocks.length > 0) {
				const head = refused("POLICY", `the skill script ${script} contains a forbidden call`, blocks[0]?.alternative ?? "");
				const lines = blocks.map((block) => `- line ${block.line}: ${block.reason} Allowed call: ${block.alternative}.`);
				return fail([
					textOf(head),
					...lines,
					`To allow sudo, systemctl restart, docker stop or kill inside the script, repeat the call with a non-empty "reason" quoting the owner's request. Mass termination by name stays refused.`,
				].join("\n"));
			}
		}
	}

	// 5c. A local script the command would execute is screened line by line before it
	// runs; nested `sh -c '...'` inner strings go through the same command screen.
	// A blocked script is refused and never reaches the shell.
	const screenCtx = { threads: limits.threads, ownPids: startedPids(sessionId) };
	const scriptCwd = cwdRaw ?? state.cwd;
	const sandboxRoot = ensureSandbox(sessionId).root;
	const deep = screenCommandDeep(command, screenCtx);
	if (deep.length > 0) return fail(blocksMessage(deep));
	const skillPath = cls === "skill" ? skillScript(command) : null;
	for (const scriptPath of localScripts(command)) {
		if (skillPath !== null && scriptPath === skillPath) continue;
		const source = readTextScript(scriptPath, scriptCwd);
		if (source === null) continue;
		const scriptBlocks = screenLocalScript(source, screenCtx, sandboxRoot, scriptCwd);
		if (scriptBlocks.length === 0) continue;
		const head = refused("POLICY", `the script ${scriptPath} contains a forbidden call`, scriptBlocks[0]?.alternative ?? "");
		const lines = scriptBlocks.map((block) => `- line ${block.line}: ${block.reason} Allowed call: ${block.alternative}.`);
		return fail([textOf(head), ...lines].join("\n"));
	}

	// 6./7. A GUI command without a window budget is refused, whatever the headless flag says.
	const headless = params["headless"] !== false;
	if (isGuiCommand(effective) && verdict.budget.windows === 0) return failNoWindows(effective);

	// Timeout: strings coerce ("20s" -> 20); unparseable input returns the corrected call.
	const timeoutRaw = params["timeout_s"];
	const timeoutS = seconds(timeoutRaw, -1);
	if (timeoutRaw !== undefined && timeoutS < 0) return failCorrected("git status");
	const timeoutMs = Math.max(1, timeoutS < 0 ? DEFAULT_TIMEOUT_S : Math.min(3600, timeoutS)) * 1000;

	// 9. Launch line and options.
	const cdMatch = CD_ONLY.exec(effective);
	if (cdMatch) {
		state.cwd = expandHome(cdMatch[1]);
		return text(JSON.stringify({ cwd: state.cwd }));
	}
	const capped = capParallelFlags(effective, limits.threads) ?? effective;
	const cwd = cwdRaw ?? state.cwd;
	const env = commandEnv({ headless, sandboxRoot: ensureSandbox(sessionId).root, exports: state.exports });
	const options: RunOptions = { cwd, env, timeoutMs, nice: limits.nice, owner: sessionId };
	const doRun = deps.run ?? runtimeRun;

	// 10. Background: the launch line goes to a job, the id comes back at once.
	if (params["background"] === true) {
		const launchLine = TIER[cls] === "builtin" ? wrapCommand(capped, limits) : scopeCommand(capped, limits, cls);
		const job = startJob(sessionId, launchLine, options);
		return text(JSON.stringify({ job: job.id, class: cls }));
	}

	// 10b. `on_deadline: "detach"`: the command keeps running past the deadline as
	// a background job; the model gets the id and the output captured so far.
	const onDeadline = params["on_deadline"];
	if (onDeadline !== undefined && onDeadline !== "detach") return failCorrected("git status");
	if (onDeadline === "detach") {
		const launchLine = TIER[cls] === "builtin" ? wrapCommand(capped, limits) : scopeCommand(capped, limits, cls);
		const capture = { stdout: "", stderr: "" };
		const job = startJob(sessionId, launchLine, { ...options, timeoutMs: undefined, capture });
		const deadline = Promise.withResolvers<"deadline">();
		const timer = setTimeout(() => deadline.resolve("deadline"), timeoutMs);
		timer.unref?.();
		const outcome = await Promise.race([job.done.then(() => "done" as const), deadline.promise]);
		if (outcome === "done") return finished(await job.done, cls, limits, headless, sessionId, cwd, page);
		const t = tailText([capture.stdout, capture.stderr].filter((part) => part.trim() !== "").join("\n"));
		const status = statusLine(
			{ code: null, signal: null, timedOut: false, ms: timeoutMs, truncated: t.truncated, savedLines: t.savedLines, tokensSaved: estimateTokens(t.body), nextCursor: null },
			cls,
			limits,
			headless,
			cwd,
			{ detached: job.id },
		);
		return text(t.body ? `${status}\n${t.body}` : status);
	}

	// 10c. The `only` filter and the `pick` regex over the fresh output.
	const onlyRaw = params["only"];
	const only = onlyRaw === undefined ? undefined : str(onlyRaw);
	if (only !== undefined && only !== "failures" && only !== "errors" && only !== "matching") {
		return refused("ARGS", "only must be failures, errors or matching", '{"only":"failures"}');
	}
	const re = pickOf(params["pick"]);
	if (params["pick"] !== undefined && !re) return refused("ARGS", "pick must be a valid regular expression", '{"pick":"<regex>"}');
	if (only === "matching" && !re) return refused("ARGS", 'only "matching" needs a pick regular expression', '{"only":"matching","pick":"<regex>"}');
	const deltaOn = params["delta"] === true;

	// 11. Foreground run and bounded output. The scope tier builds the same argv
	// as runtime `scoped`, but through the injected runner so tests can intercept it.
	const result =
		TIER[cls] === "builtin"
			? await doRun("sh", ["-c", wrapCommand(capped, limits)], options)
			: await doRun(
					"systemd-run",
					[
						"--user",
						"--scope",
						"--quiet",
						"-p",
						`CPUQuota=${limits.cpuQuotaPct}%`,
						"-p",
						`MemoryMax=${limits.memMb}M`,
						"-p",
						`TasksMax=${tasksFor(cls, limits.threads)}`,
						"--",
						"sh",
						"-c",
						capped,
					],
					options,
				);

	// A page request continues the stored window of this result instead of a fresh body.
	if (page !== undefined) return finished(result, cls, limits, headless, sessionId, cwd, page);
	// The filtered or diffed body replaces the raw one before the window cut.
	const deduped = bodyOf(result);
	let bodyText = deduped.body;
	let extras: StatusExtras = {};
	if (re && (only === "matching" || only === undefined)) {
		bodyText = only === "matching" ? bodyText.split("\n").filter((line) => re.test(line)).join("\n") : pickLines(bodyText, re).join("\n");
	} else if (only === "failures" || (only === undefined && re === null && result.code !== 0 && isTestRun(command))) {
		// A failing test run shows its failure lines by default: the window would cut them out of thousands of passing lines.
		const filtered = filterFailures(bodyText);
		bodyText = filtered.body;
		extras = { only: "failures", failed: filtered.failed };
	} else if (only === "errors") {
		bodyText = filterErrors(bodyText);
		extras = { only };
	}
	let deltaOut: { added: number; removed: number } | undefined;
	if (deltaOn) {
		const hash = createHash("sha256").update(command).digest("hex");
		let store = deltaStores.get(sessionId);
		if (!store) {
			store = new Map();
			deltaStores.set(sessionId, store);
		}
		const previous = store.get(hash) ?? "";
		const diff = diffLines(previous === "" ? [] : previous.split("\n"), bodyText.split("\n"));
		store.set(hash, bodyText);
		bodyText = diff.lines.join("\n");
		deltaOut = { added: diff.added, removed: diff.removed };
		extras = { ...extras, delta: deltaOut };
	}
	const w = windowOf(bodyText);
	const cut = w.nextCursor !== null;
	// Savings come from the window cut and from the lines the filter dropped.
	const filteredAway = Math.max(0, estimateTokens(deduped.body) - estimateTokens(bodyText));
	const status = statusLine(
		{ code: result.code, signal: result.signal ?? null, timedOut: result.timedOut ?? false, ms: result.ms, truncated: cut || result.truncated, savedLines: deduped.savedLines, tokensSaved: estimateTokens(w.omitted) + filteredAway, nextCursor: w.nextCursor },
		cls,
		limits,
		headless,
		cwd,
		extras,
	);
	lastBodies.set(sessionId, bodyOf(result).body);
	pageStores.set(sessionId, { body: bodyOf(result).body, cls, limits, headless, code: result.code, signal: result.signal ?? null, timedOut: result.timedOut ?? false, cwd, ms: result.ms, savedLines: deduped.savedLines, streamTruncated: result.truncated });
	return text(w.window ? `${status}\n${w.window}` : status);
}

/**
 * The host keeps about 128 characters of a description in the function list: the routes come first,
 * so the model reads what goes where before any refusal teaches it.
 */
const DESCRIPTION =
	'Shell for work no eval-* tool owns. Routes: docker=eval-docker, curl=eval-net, rg=eval-rg, host=eval-scout, tmp=eval-sandbox. ' +
	'Overlong output is cut into windows; repeat the same call with {"page":<next_page>} to continue. Example: {"command":"git status"}';

export function register(pi: Api, deps: RunDeps = {}): void {
	const name = commandTool();
	proxyTools.add(name);
	const definition: ToolDefinition = {
		name,
		label: "eval-run",
		strict: true,
		description: DESCRIPTION,
		parameters: pi.zod.object({
			command: pi.zod.string().describe("One shell command line. Absolute paths only. Omit it when job is given.").optional(),
			timeout_s: pi.zod.number().int().min(1).max(3600).optional(),
			cwd: pi.zod.string().optional(),
			headless: pi.zod.boolean().optional(),
			background: pi.zod.boolean().optional(),
			job: pi.zod.string().describe("Id of a background run as returned (job-N), or \"list\"; omit to run in the foreground.").optional(),
			reason: pi.zod.string().optional(),
			page: pi.zod.number().int().min(0).optional(),
			only: pi.zod.enum(["failures", "errors", "matching"]).optional(),
			pick: pi.zod.string().optional(),
			delta: pi.zod.boolean().optional(),
			on_deadline: pi.zod.enum(["detach"]).optional(),
		}),
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			executeCommand(params, ctx, { ...deps, toolNames: deps.toolNames ?? (() => pi.getAllTools().map((tool) => tool.name)) }, { toolCallId, signal, onUpdate }),
	};
	pi.registerTool(definition);
}
