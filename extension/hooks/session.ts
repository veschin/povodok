/**
 * Session policy (MVP 6.2): hides host built-in tools that the proxy replaces,
 * writes the tool inventory of the system prompt, guards native bash calls with
 * screening and launch-string wrapping, and runs the presence sampler for the
 * lifetime of an agent. Any handler error leaves the call untouched: the native
 * tool keeps working without the proxy.
 */
import { classifyCommand, limitsFor, TIER } from "../../src/defaults";
import { startSampler, stopSampler } from "../../src/host";
import { localScripts, readTextScript, screenCommand, screenCommandDeep, screenLocalScript, type Block } from "../../src/policy";
import { getVerdict, startedPids } from "../../src/verdict";
import type { Verdict } from "../../src/contract";
import { isToolDispatch, scopeCommand, wrapPersistent } from "../limits";
import { proxyTools, sessionIdOf, toolNames, type Api, type CallContext, type CallEvent, type CallResult } from "../runtime";
import { appendFileSync } from "node:fs";
import { ensureSandbox } from "../../src/sandbox";

/** Host tools the proxy replaces: never active in a povodok session. */
export const HIDDEN_TOOLS = new Set(["eval", "grep", "glob", "find", "web_search"]);

/** Name under which the command tool shadows the native shell; delegation to that shell is same-name only. */
const COMMAND_TOOL = "bash";

/** The command tool in the inventory: by its role, never as one name among the native tools. */
export const COMMAND_TOOL_LINE =
	"bash: the proxy command tool (label eval-run). JSON input; one command; limits per command. " +
	"Every command goes through it; docker, curl, wget, rg and recursive grep are refused with the ready call of their eval-* tool, listed under Tool Commands.";

/** The heading and, in the list mode of the host, the one line of names after it; a signature block is left alone. */
const INVENTORY_HEADING = /(^|\n)# Tool Inventory\n((?:[\w-]+(?:, [\w-]+)*\n)?)/g;

/**
 * The inventory section of every system prompt part becomes the proxy's own: the command tool leaves
 * the names line and returns with its role. A signature block (no native tool schemas) stays as it is.
 */
export function ownInventory(systemPrompt: string[]): string[] {
	return systemPrompt.map((part) =>
		part.replace(INVENTORY_HEADING, (_match: string, lead: string, names: string) => {
			const kept = names.trim().split(", ").filter((name) => name !== "" && name !== COMMAND_TOOL && !HIDDEN_TOOLS.has(name));
			const line = kept.length > 0 ? `${kept.join(", ")}\n` : "";
			return `${lead}# Tool Inventory\n${line}${COMMAND_TOOL_LINE}\n`;
		}),
	);
}

/** Substitutions for tests and hosting: the verdict source and the mounted tool names. */
export interface SessionDeps {
	/** Verdict source; defaults to the live scout in src/verdict. */
	verdict?: (sessionId: string, path: string | null) => Verdict;
	/** Names of mounted tools; defaults to pi.getAllTools(). */
	toolNames?: Set<string>;
}

/** Reason as a list: every block with its fact and a ready allowed replacement. */
function blockReason(blocks: Block[]): string {
	const lines = blocks.map((block) => `- ${block.reason} Allowed alternative: ${block.alternative}.`);
	return ["Command rejected. Reasons:", ...lines].join("\n");
}

/** Line to the log file named by POVODOK_LOG; silent without it. */
function log(line: string): void {
	const file = process.env["POVODOK_LOG"];
	if (file) appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
}

/** Installs the session_start, before_agent_start, tool_call, agent_start and agent_end handlers. */
export function registerSessionPolicy(pi: Api, deps: SessionDeps = {}): void {
	const verdictOf = deps.verdict ?? ((sessionId: string, path: string | null) => getVerdict(sessionId, { path }));

	pi.on("session_start", async (_event, ctx) => {
		try {
			const before = toolNames(await pi.getActiveTools());
			const active = before.filter((name) => !HIDDEN_TOOLS.has(name));
			await pi.setActiveTools(active);
			log(`session_start ${sessionIdOf(ctx)}: before=${before.join(",")} after=${active.join(",")}`);
		} catch (error) {
			/* the session keeps its tools */
			log(`session_start failed: ${String(error)}`);
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		const owned = ownInventory(event.systemPrompt);
		const changed = owned.some((part, index) => part !== event.systemPrompt[index]);
		log(`before_agent_start ${sessionIdOf(ctx)} ${ctx.agent?.kind ?? "main"} ${event.reason}: owned=${changed}`);
		return changed ? { systemPrompt: owned } : undefined;
	});

	pi.on("tool_call", async (event: CallEvent, ctx: CallContext): Promise<CallResult | undefined> => {
		if (event.toolName !== "bash") return undefined;
		if (proxyTools.has("bash")) return undefined;
		try {
			const command = event.input.command;
			if (typeof command !== "string" || command.trim().length === 0) return undefined;
			const names = deps.toolNames ?? new Set(pi.getAllTools().map((tool) => tool.name));
			if (isToolDispatch(command, names)) return undefined;
			const verdict = verdictOf(sessionIdOf(ctx), ctx.cwd);
			const cls = classifyCommand(command);
			const limits = limitsFor(cls, verdict.profile, { cores: verdict.load.cores, memAvailMb: verdict.load.memAvailMb });
			const sessionId = sessionIdOf(ctx);
			const screenCtx = { threads: limits.threads, ownPids: startedPids(sessionId) };
			const decision = screenCommand(command, screenCtx);
			if (decision.blocks.length > 0) return { block: true, reason: blockReason(decision.blocks) };
			// A local script the raw bash command would execute is screened the same way
			// the proxy command tool screens it; nested `sh -c` strings are included.
			const deep = screenCommandDeep(command, screenCtx);
			if (deep.length > 0) return { block: true, reason: blockReason(deep) };
			const sandboxRoot = ensureSandbox(sessionId).root;
			for (const scriptPath of localScripts(command)) {
				const source = readTextScript(scriptPath, ctx.cwd ?? ".");
				if (source === null) continue;
				const scriptBlocks = screenLocalScript(source, screenCtx, sandboxRoot, ctx.cwd ?? ".");
				if (scriptBlocks.length === 0) continue;
				const blocks: Block[] = scriptBlocks.map((block) => ({ pattern: `script line ${block.line}`, reason: block.reason, alternative: block.alternative }));
				return { block: true, reason: blockReason(blocks) };
			}
			const body = decision.rewritten ?? command;
			const next = TIER[cls] === "scope" ? scopeCommand(body, limits, cls) : wrapPersistent(body, limits);
			return { input: { ...event.input, command: next } };
		} catch {
			return undefined;
		}
	});

	pi.on("agent_start", () => startSampler());
	pi.on("agent_end", () => stopSampler());
}
