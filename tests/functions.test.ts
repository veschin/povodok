/**
 * Tests of the functions variant (POVODOK_TOOLS=functions): every tool is a top-level function,
 * the native shell is hidden, the command tool is named eval-run, and the text the model reads
 * first carries the routes. The commands variant keeps its behavior. No network, no real processes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chainZod } from "./helpers";
import type { Api, CallContext, ToolDefinition, ToolContext, ToolResult } from "../extension/runtime";
import { ownTools, proxyTools } from "../extension/runtime";
import evalTools from "../extension/index";
import { HIDDEN_TOOLS, commandTool, ownInventory, registerSessionPolicy, variantOf } from "../extension/hooks/session";
import { executeCommand, register, type RunDeps } from "../extension/tools/run";
import type { Verdict } from "../src/contract";

/** A runner that answers `ok` and keeps every command line it was asked to run. */
function recording(): { run: NonNullable<RunDeps["run"]>; commands: string[] } {
	const commands: string[] = [];
	const run: NonNullable<RunDeps["run"]> = async (program, args) => {
		commands.push(args.at(-1) ?? program);
		return { code: 0, stdout: "ok\n", stderr: "", ms: 1, truncated: false, command: "sh -c x" };
	};
	return { run, commands };
}

const verdict = (): Verdict => ({
	profile: "full",
	budget: { threads: 4, cpuPct: 200, ramMb: 2048, nice: 5, gpu: false, windows: 1, headlessOnly: false },
	presence: { userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: false, signals: [] },
	load: { cores: 8, load1: 0.5, busyCores: 1, cpuBusyPct: 12, memTotalMb: 32000, memAvailMb: 16000, gpuUtilPct: null },
	rivals: [],
	overlaps: [],
	reasons: [],
	generatedAt: 0,
	ttlMs: 1000,
});

type Handler = (event: unknown, ctx: CallContext) => unknown;

/** The variant the suite started with, as tests/setup.ts set it; every test puts it back. */
const VARIANT_BEFORE = process.env["POVODOK_TOOLS"];
afterEach(() => {
	if (VARIANT_BEFORE === undefined) delete process.env["POVODOK_TOOLS"];
	else process.env["POVODOK_TOOLS"] = VARIANT_BEFORE;
});

/** The host as the extension sees it: tools registered, handlers kept, active tools served. */
function host(active: string[] = []) {
	const state = { registered: [] as Array<Record<string, unknown>>, handlers: new Map<string, Handler[]>(), active };
	const api = {
		zod: chainZod() as unknown as Api["zod"],
		on: (event: string, handler: Handler): void => {
			const list = state.handlers.get(event) ?? [];
			list.push(handler);
			state.handlers.set(event, list);
		},
		registerTool: (tool: Record<string, unknown>) => void state.registered.push(tool),
		getAllTools: () => state.registered.map((tool) => ({ name: tool["name"] })),
		getActiveTools: () => state.active,
		setActiveTools: async (names: string[]) => void (state.active = names),
	} as unknown as Api;
	return { api, state };
}

const ctx: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } };
const textOf = (result: ToolResult): string => (result.content[0]?.type === "text" ? result.content[0].text : "");

/** A tool of our own that answers its name and parameters, as a stand-in for eval-rg. */
function fakeTool(name: string, seen: Array<Record<string, unknown>>): ToolDefinition {
	return {
		name,
		label: name,
		description: `stand-in for ${name}`,
		parameters: {} as ToolDefinition["parameters"],
		execute: async (_id, params) => {
			seen.push(params);
			return { content: [{ type: "text", text: `own:${name} ${JSON.stringify(params)}` }] };
		},
	};
}

const deps = (extra: Partial<RunDeps> = {}): RunDeps => ({ run: async () => ({ code: 0, stdout: "ran\n", stderr: "", ms: 1, truncated: false, command: "x" }), ...extra });

describe("variant", () => {
	test("functions by default, commands by the environment variable", () => {
		delete process.env["POVODOK_TOOLS"];
		expect(variantOf()).toBe("functions");
		expect(commandTool()).toBe("eval-run");
		process.env["POVODOK_TOOLS"] = "commands";
		expect(variantOf()).toBe("commands");
		expect(commandTool()).toBe("bash");
	});
});

describe("command tool in the functions variant", () => {
	test("is named eval-run and joins the proxy tools under that name", () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const { api, state } = host();
		register(api);
		expect(state.registered.map((tool) => tool["name"])).toEqual(["eval-run"]);
		expect(proxyTools.has("eval-run")).toBe(true);
	});

	test("the first 128 characters of the description carry the routes and no refusal", () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const { api, state } = host();
		register(api);
		const description = String(state.registered[0]?.["description"]);
		const kept = description.slice(0, 128);
		for (const route of ["docker=eval-docker", "curl=eval-net", "rg=eval-rg", "host=eval-scout", "tmp=eval-sandbox"]) expect(kept).toContain(route);
		expect(kept).not.toContain("Refused");
	});

	test("a call line of an own tool runs that tool directly, without the host dispatch", async () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const seen: Array<Record<string, unknown>> = [];
		ownTools.set("eval-rg", fakeTool("eval-rg", seen));
		const out = await executeCommand({ command: "eval-rg -j '{\"root\":\"/tmp/x\",\"pattern\":\"a\"}'" }, ctx, deps({ toolNames: () => ["eval-rg"] }));
		expect(textOf(out)).toContain('own:eval-rg {"root":"/tmp/x","pattern":"a"}');
		expect(seen).toHaveLength(1);
		ownTools.delete("eval-rg");
	});

	test("a hidden raw tool keeps its name as a shell program: the command runs", async () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const { run, commands } = recording();
		const out = await executeCommand({ command: "grep -n ERROR /tmp/work/a.log" }, ctx, { run, verdict: () => verdict(), toolNames: () => ["grep"] });
		expect([out.isError, commands.join("\n").includes("grep -n ERROR /tmp/work/a.log")]).toEqual([undefined, true]);
	});

	test("a host tool named on a command line is handed back as a function to call", async () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const out = await executeCommand({ command: "lsp diagnostics /tmp/work/a.ts" }, ctx, deps({ toolNames: () => ["lsp"] }));
		expect(out.isError).toBe(true);
		expect(textOf(out)).toContain("lsp");
		expect(textOf(out)).toMatch(/function/i);
	});
});

describe("session in the functions variant", () => {
	test("session_start hides the native shell next to the replaced host tools", async () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const { api, state } = host(["read", "edit", "bash", "grep", "eval-run", "eval-docker"]);
		registerSessionPolicy(api);
		await state.handlers.get("session_start")?.[0]?.({}, { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } });
		expect(state.active).toEqual(["read", "edit", "eval-run", "eval-docker"]);
		for (const name of HIDDEN_TOOLS) expect(state.active).not.toContain(name);
	});

	test("the inventory drops the native shell and names the command tool by its role", () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const [part] = ownInventory(["# Tool Inventory\nread, edit, bash, grep, eval-run, eval-docker\n\n# Next\n"]);
		expect(part).toBe(
			"# Tool Inventory\nread, edit, eval-run, eval-docker\n" +
				"eval-run: the shell command tool under host limits, for work no other eval-* tool owns. Routes: docker -> eval-docker; curl, wget -> eval-net; rg, recursive grep -> eval-rg; nproc, free, uptime -> eval-scout; mktemp, temporary files -> eval-sandbox; graphical programs -> eval-headless or eval-gui.\n\n# Next\n",
		);
	});

	test("an agent that asks for the host shell and search gets the tools that do their work", async () => {
		process.env["POVODOK_TOOLS"] = "functions";
		for (const name of ["eval-run", "eval-rg", "eval-net"]) ownTools.set(name, fakeTool(name, []));
		const { api, state } = host(["read", "grep", "bash", "ast_grep", "web_search", "eval"]);
		registerSessionPolicy(api);
		await state.handlers.get("session_start")?.[0]?.({}, { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } });
		expect(state.active).toEqual(["read", "eval-rg", "eval-run", "ast_grep", "eval-net"]);
		ownTools.clear();
	});

	test("the commands variant keeps the inventory line of the bash proxy", () => {
		process.env["POVODOK_TOOLS"] = "commands";
		const [part] = ownInventory(["# Tool Inventory\nread, bash, grep\n\n# Next\n"]);
		expect(part).toContain("bash: the proxy command tool (label eval-run)");
		expect(part).not.toContain("grep");
	});
});

describe("tools in the functions variant", () => {
	afterEach(() => ownTools.clear());

	test("every eval tool is essential, so it stays a top-level function, and its description names no bash", () => {
		process.env["POVODOK_TOOLS"] = "functions";
		const { api, state } = host();
		evalTools(api);
		const own = state.registered.filter((tool) => String(tool["name"]).startsWith("eval-"));
		expect(own.length >= 11).toBe(true);
		expect(own.map((tool) => tool["loadMode"])).toEqual(own.map(() => "essential"));
		for (const tool of own) expect(String(tool["description"])).not.toContain("Invoke inside bash");
		expect(own.map((tool) => ownTools.get(String(tool["name"]))?.name)).toEqual(own.map((tool) => String(tool["name"])));
	});

	test("in the commands variant the call form opens the description, ahead of the cut of the list", () => {
		process.env["POVODOK_TOOLS"] = "commands";
		const { api, state } = host();
		evalTools(api);
		const docker = state.registered.find((tool) => tool["name"] === "eval-docker");
		expect(String(docker?.["description"]).slice(0, 120)).toContain("Invoke inside bash as: eval-docker -j");
		expect(docker?.["loadMode"]).toBeUndefined();
	});
});
