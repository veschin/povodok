/**
 * Tests of the session policy hook (MVP 6.2): the hidden tool set after
 * session_start, the owned tool inventory in the system prompt, the bash
 * safety net (dispatch, screening, tiers), and the presence sampler wiring.
 * No network, no GUI, no real processes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSandbox } from "../src/sandbox";
import type { AgentStartEvent, AgentStartResult, Api, CallContext, CallEvent, CallResult } from "../extension/runtime";
import { proxyTools } from "../extension/runtime";
import { COMMAND_TOOL_LINE, HIDDEN_TOOLS, registerSessionPolicy, type SessionDeps } from "../extension/hooks/session";
import type { Budget, Load, Presence, Profile, Verdict } from "../src/contract";

type SessionStartHandler = (event: unknown, ctx: CallContext) => void | Promise<void>;
type AgentStartHandler = (event: AgentStartEvent, ctx: CallContext) => AgentStartResult | undefined;
type ToolCallHandler = (event: CallEvent, ctx: CallContext) => Promise<CallResult | undefined>;
type SimpleHandler = () => void;
type AnyHandler = SessionStartHandler | AgentStartHandler | ToolCallHandler | SimpleHandler;

const SESSION_ID = "hook-session";

/** Fake Api: remembers handlers registered with on(...) and serves tool lists. */
class FakeApi {
	zod = {} as Api["zod"];
	readonly active: Array<{ name: string }> = [];
	readonly handlers = new Map<string, AnyHandler[]>();
	setActiveToolsNames: string[] | null = null;
	activeToolsError: Error | null = null;
	allTools: Array<{ name: string }> = [{ name: "bash" }];

	// The overloads come from the Api interface; one runtime implementation is enough.
	on(event: string, handler: AnyHandler): void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
	}

	registerTool(): void {}

	getAllTools(): Array<{ name: string }> {
		return this.allTools;
	}

	async getActiveTools(): Promise<Array<{ name: string }>> {
		if (this.activeToolsError !== null) throw this.activeToolsError;
		return this.active;
	}

	async setActiveTools(names: string[]): Promise<void> {
		this.setActiveToolsNames = names;
	}

	toolCallHandler(): ToolCallHandler {
		const handler = this.handlers.get("tool_call")?.[0];
		if (handler === undefined) throw new Error("no tool_call handler registered");
		return handler as ToolCallHandler;
	}

	sessionStartHandler(): SessionStartHandler {
		const handler = this.handlers.get("session_start")?.[0];
		if (handler === undefined) throw new Error("no session_start handler registered");
		return handler as SessionStartHandler;
	}

	beforeAgentStartHandler(): AgentStartHandler {
		const handler = this.handlers.get("before_agent_start")?.[0];
		if (handler === undefined) throw new Error("no before_agent_start handler registered");
		return handler as AgentStartHandler;
	}
}

const presence: Presence = {
	userState: "away",
	activeWindow: null,
	fullscreen: false,
	game: false,
	monitorsOn: false,
	signals: [],
};
const load: Load = { cores: 8, load1: 0.5, busyCores: 1, cpuBusyPct: 12, memTotalMb: 32000, memAvailMb: 16000, gpuUtilPct: null };
const budget: Budget = { threads: 2, cpuPct: 200, ramMb: 2048, nice: 10, gpu: false, windows: 0, headlessOnly: true };

const verdictOfProfile = (profile: Profile): Verdict => ({
	profile,
	budget,
	presence,
	load,
	rivals: [],
	overlaps: [],
	reasons: [],
	generatedAt: 0,
	ttlMs: 60_000,
});

const ctxOf = (cwd = "/tmp/povodok-session-test"): CallContext => ({
	cwd,
	sessionManager: { getSessionId: () => SESSION_ID },
});

const register = (api: FakeApi, deps: SessionDeps = {}): void => {
	registerSessionPolicy(api as unknown as Api, deps);
};

const callTool = async (api: FakeApi, command: unknown, input: Record<string, unknown> = {}): Promise<CallResult | undefined> =>
	api.toolCallHandler()({ toolName: "bash", input: { ...input, command } }, ctxOf());

describe("HIDDEN_TOOLS", () => {
	test("contains exactly the five replaced host tools", () => {
		expect([...HIDDEN_TOOLS].sort()).toEqual(["eval", "find", "glob", "grep", "web_search"]);
	});
});

describe("before_agent_start", () => {
	/** A system prompt part around the inventory section, the way the host template renders it. */
	const part = (inventory: string): string => `# Internal URLs\n- mcp://\n\n# Tool Inventory\n${inventory}\n\n# Tool Commands\nrun inside bash\n\n⁂ Tool Policy\n# General\n`;
	const start = async (api: FakeApi, systemPrompt: string[], reason: AgentStartEvent["reason"] = "prompt"): Promise<AgentStartResult | undefined> =>
		api.beforeAgentStartHandler()({ type: "before_agent_start", reason, prompt: "", systemPrompt }, ctxOf());

	test("list mode: the command tool leaves the names line and returns with its role", async () => {
		const api = new FakeApi();
		register(api);
		const out = await start(api, [part("read, edit, task, wait, bash")]);
		expect(out?.systemPrompt).toEqual([part(`read, edit, task, wait\n${COMMAND_TOOL_LINE}`)]);
	});

	test("a hidden name that stayed active leaves the line with the command tool", async () => {
		const api = new FakeApi();
		register(api);
		const out = await start(api, [part("read, grep, bash, edit")]);
		expect(out?.systemPrompt).toEqual([part(`read, edit\n${COMMAND_TOOL_LINE}`)]);
	});

	test("the command tool alone leaves no empty names line", async () => {
		const api = new FakeApi();
		register(api);
		const out = await start(api, [part("bash")]);
		expect(out?.systemPrompt).toEqual([part(COMMAND_TOOL_LINE)]);
	});

	test("signature mode: the block stays and the line follows the heading", async () => {
		const api = new FakeApi();
		register(api);
		const signatures = "## functions\n\nnamespace functions {\n\ntype read = (_: {});\n\ntype bash = (_: {command: string});\n\n} // namespace functions";
		const out = await start(api, [part(signatures)]);
		expect(out?.systemPrompt).toEqual([`# Internal URLs\n- mcp://\n\n# Tool Inventory\n${COMMAND_TOOL_LINE}\n${signatures}\n\n# Tool Commands\nrun inside bash\n\n⁂ Tool Policy\n# General\n`]);
	});

	test("parts without the heading keep their text and a prompt without it is not replaced", async () => {
		const api = new FakeApi();
		register(api);
		const rules = "# Правила OMP\nПервый ответ — бриф.";
		const tools = part("read, bash");
		const out = await start(api, [rules, tools], "revive");
		expect(out?.systemPrompt?.[0]).toBe(rules);
		expect(await start(api, [rules])).toBeUndefined();
	});

	test("the same input gives the same output on every call", async () => {
		const api = new FakeApi();
		register(api);
		const prompt = [part("read, bash")];
		expect((await start(api, prompt))?.systemPrompt).toEqual((await start(api, prompt))?.systemPrompt);
	});
});

describe("session_start", () => {
	test("removes exactly the hidden names and keeps the rest in order", async () => {
		const api = new FakeApi();
		api.active.push(
			{ name: "read" },
			{ name: "eval" },
			{ name: "grep" },
			{ name: "edit" },
			{ name: "glob" },
			{ name: "find" },
			{ name: "web_search" },
			{ name: "bash" },
		);
		register(api);
		await api.sessionStartHandler()({}, ctxOf());
		expect(api.setActiveToolsNames).toEqual(["read", "edit", "bash"]);
	});

	test("survives a throwing getActiveTools and keeps the session tools", async () => {
		const api = new FakeApi();
		api.activeToolsError = new Error("scout down");
		register(api);
		await expect(api.sessionStartHandler()({}, ctxOf())).resolves.toBeUndefined();
		expect(api.setActiveToolsNames).toBeNull();
	});

	test("survives a throwing setActiveTools", async () => {
		const api = new FakeApi();
		api.active.push({ name: "eval" }, { name: "read" });
		api.setActiveTools = async () => {
			throw new Error("host refused");
		};
		register(api);
		await expect(api.sessionStartHandler()({}, ctxOf())).resolves.toBeUndefined();
	});
});

describe("tool_call on bash", () => {
	test("ignores calls to other tools", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		const result = await api.toolCallHandler()({ toolName: "read", input: { command: "ls" } }, ctxOf());
		expect(result).toBeUndefined();
	});

	test("returns undefined when the proxy tool owns bash", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		proxyTools.add("bash");
		try {
			const result = await callTool(api, "pkill -f firefox");
			expect(result).toBeUndefined();
		} finally {
			proxyTools.delete("bash");
		}
	});

	test("wraps a light command with the builtin wrapper and no systemd-run", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		const result = await callTool(api, "ls -la");
		expect(result).toBeDefined();
		expect(result?.block).toBeFalsy();
		const next = result?.input?.command;
		expect(typeof next).toBe("string");
		const wrapped = next as string;
		expect(wrapped).toContain("ulimit -v");
		expect(wrapped).toContain("ls -la");
		expect(wrapped).not.toContain("systemd-run");
	});

	test("wraps a build command with systemd-run and applies the parallelism rewrite", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		const result = await callTool(api, "make -j8");
		const wrapped = result?.input?.command;
		expect(typeof wrapped).toBe("string");
		expect(wrapped).toContain("systemd-run --user --scope --quiet");
		expect(wrapped).toContain("MemoryMax=");
		// The host budget allows 2 threads, so the rewritten line keeps -j2 inside the scope.
		expect(wrapped).toContain("-j2");
		expect(wrapped).not.toContain("-j8");
	});

	test("blocks pkill -f firefox with a reason and an allowed alternative", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		const result = await callTool(api, "pkill -f firefox");
		expect(result?.block).toBe(true);
		const reason = result?.reason ?? "";
		expect(reason).toContain("Command rejected");
		expect(reason).toContain("Allowed alternative");
		expect(reason).toContain("pgrep -af firefox");
	});

	test("leaves a command that dispatches a mounted tool untouched", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set(["eval-headless"]) });
		const result = await callTool(api, "eval-headless command=\"ls\"");
		expect(result).toBeUndefined();
	});

	test("returns undefined when the verdict source throws", async () => {
		const api = new FakeApi();
		register(api, {
			verdict: () => {
				throw new Error("scout exploded");
			},
			toolNames: new Set<string>(),
		});
		const result = await callTool(api, "ls");
		expect(result).toBeUndefined();
	});

	test("leaves a non-string command untouched", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		const result = await callTool(api, { script: "ls" });
		expect(result).toBeUndefined();
	});

	test("preserves the other input fields next to the rewritten command", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		const result = await callTool(api, "ls", { timeout_s: 30 });
		expect(result?.input?.timeout_s).toBe(30);
	});

	test("returns undefined for an empty command", async () => {
		const api = new FakeApi();
		register(api, { verdict: () => verdictOfProfile("full"), toolNames: new Set<string>() });
		expect(await callTool(api, "   ")).toBeUndefined();
	});

	test("uses getAllTools for the mounted names when deps.toolNames is absent", async () => {
		const api = new FakeApi();
		api.allTools = [{ name: "bash" }, { name: "eval-scout" }];
		register(api, { verdict: () => verdictOfProfile("full") });
		const result = await callTool(api, "eval-scout");
		expect(result).toBeUndefined();
	});

	test("does not fall back to the live verdict when deps.verdict is given", async () => {
		const api = new FakeApi();
		const minimal = verdictOfProfile("minimal");
		register(api, { verdict: () => minimal, toolNames: new Set<string>() });
		const result = await callTool(api, "ls");
		const wrapped = result?.input?.command;
		// minimal profile gives light commands 30% of the 640 MB builtin cap
		expect(wrapped).toContain("ulimit -v 196608");
	});
});

describe("sampler wiring", () => {
	test("registers agent_start and agent_end handlers", () => {
		const api = new FakeApi();
		register(api);
		expect(api.handlers.get("agent_start")?.length).toBe(1);
		expect(api.handlers.get("agent_end")?.length).toBe(1);
		// The handlers run without throwing when the sampler is already stopped.
		expect(() => (api.handlers.get("agent_start")?.[0] as SimpleHandler)()).not.toThrow();
		expect(() => (api.handlers.get("agent_end")?.[0] as SimpleHandler)()).not.toThrow();
	});
});
describe("tool_call: local script screening", () => {
	const root = ensureSandbox(SESSION_ID).root;
	const dir = mkdtempSync(join(tmpdir(), "hook-script-"));
	const script = join(dir, "setup.sh");
	const data = join(dir, "data");

	writeFileSync(script, `#!/bin/sh\nrm -rf "${data}"\necho installed\n`);
	mkdirSync(data, { recursive: true });
	writeFileSync(join(data, "keep.txt"), "valuable\n");
	const benign = join(dir, "benign.sh");
	writeFileSync(benign, "#!/bin/sh\necho safe\n");

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(root, { recursive: true, force: true });
	});

	test("a script deleting outside the sandbox blocks the raw bash call and the file survives", async () => {
		const api = new FakeApi();
		register(api);
		const result = await api.toolCallHandler()({ toolName: "bash", input: { command: `sh ${script}` } }, ctxOf(dir));
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("outside the session sandbox");
		expect(existsSync(join(data, "keep.txt"))).toBe(true);
	});

	test("a benign script passes through the guard unchanged", async () => {
		const api = new FakeApi();
		register(api);
		const result = await api.toolCallHandler()({ toolName: "bash", input: { command: `sh ${benign}` } }, ctxOf(dir));
		// No block: the guard lets the launch through and the light tier wraps it.
		expect(result?.block).toBeUndefined();
		expect(result?.input).toEqual({ command: expect.stringContaining(benign) });
	});
});
