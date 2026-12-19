/** Tests for eval-docker: a substituted run; the real docker is never called. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanupSession, register, type Deps } from "../extension/tools/docker";
import { LABEL, containerName, projectName } from "../src/docker";
import type { Api, Runner, RunResult, Schema, ToolDefinition, ToolContext, ZodLike } from "../extension/runtime";

const SESSION = "sess-1234-abcd";
const TMP = "/tmp/povodok-docker-test";

interface Call {
	program: string;
	args: string[];
}

const ok = (stdout = "", code = 0): RunResult => ({ code, stdout, stderr: "", ms: 5, truncated: false, command: "x" });

function makeCtx(): ToolContext {
	return { cwd: TMP, sessionManager: { getSessionId: () => SESSION } };
}

const schema: Schema = { optional: () => schema, describe: () => schema, min: () => schema, max: () => schema, int: () => schema };
const zod: ZodLike = { object: () => schema, string: () => schema, number: () => schema, boolean: () => schema, enum: () => schema, union: () => schema, array: () => schema };

function loadTool(deps: Deps = {}): { tool: ToolDefinition; calls: Call[] } {
	const calls: Call[] = [];
	let captured: ToolDefinition | undefined;
	const api: Api = {
		zod,
		on: () => undefined,
		registerTool: (tool: ToolDefinition) => {
			captured = tool;
		},
		getAllTools: () => [],
		getActiveTools: async () => [],
		setActiveTools: async () => undefined,
	};
	register(api, deps);
	if (!captured) throw new Error("tool not registered");
	return { tool: captured, calls };
}

/** Substituted run: every call goes through the handler; calls accumulate. */
function scripted(handler: (call: Call, index: number) => RunResult, calls: Call[] = []): Runner {
	let index = 0;
	return async (program, args) => {
		const call = { program, args };
		calls.push(call);
		const reply = handler(call, index);
		index += 1;
		return reply;
	};
}

/** register() with captured event handlers, for the session lifecycle tests. */
function loadHandlers(deps: Deps = {}): { handlers: Map<string, (...args: unknown[]) => unknown> } {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const api: Api = {
		zod,
		on: (event, handler) => {
			handlers.set(event, handler as unknown as (...args: unknown[]) => unknown);
		},
		registerTool: () => undefined,
		getAllTools: () => [],
		getActiveTools: async () => [],
		setActiveTools: async () => undefined,
	};
	register(api, deps);
	return { handlers };
}

/** The single text block of a tool result, narrowed with a guard. */
function textOf(result: { content: ReadonlyArray<unknown> }): string {
	const block = result.content[0];
	return block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : "";
}

async function exec(tool: ToolDefinition, params: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
	const result = await tool.execute("t1", params, undefined, undefined, makeCtx());
	return { isError: result.isError, text: textOf(result) };
}

afterAll(() => {
	rmSync(TMP, { recursive: true, force: true });
	rmSync(`/tmp/omp-sandbox/${SESSION}`, { recursive: true, force: true });
	rmSync(join(homedir(), ".cache", "omp-sandbox", SESSION), { recursive: true, force: true });
});

describe("eval-docker", () => {
	test("ps: docker ps filtered by the session label, rows parsed", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(`web\talpine\tUp 1 min\t127.0.0.1:8080->80/tcp\n${SESSION.slice(0, 8)}-db\tpostgres\tExited\t\n`), calls) });
		const r = await exec(tool, { op: "ps" });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(1);
		expect(calls[0].program).toBe("docker");
		expect(calls[0].args[0]).toBe("ps");
		expect(calls[0]?.args[3]).toContain("{{.Labels}}");
		const rows = JSON.parse(r.text.split("\n")[0] ?? "[]") as Array<{ names: string; session: string | null; user: boolean }>;
		expect(rows.length).toBe(2);
		expect(rows[0]?.names).toBe("web");
		expect(rows[0]?.session).toBeNull();
		expect(rows[0]?.user).toBe(true);
		expect(r.text).toContain("total=2");
	});

	test("run: resource limits, session label, env and ports", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("id\n"), calls) });
		const r = await exec(tool, {
			op: "run",
			args: { name: "Web App", image: "alpine", detach: true, rm: true, cpus: 2, memoryMb: 1024, env: { A: "b" }, ports: [{ host: 8080, container: 80 }], cmd: ["sh", "-c", "sleep 1"] },
		});
		expect(r.isError).toBeUndefined();
		const args = calls[0]?.args ?? [];
		expect(calls[0]?.program).toBe("docker");
		expect(args).toContain("--name");
		expect(args).toContain(containerName(SESSION, "Web App"));
		expect(args).toContain(`${LABEL}=${SESSION}`);
		expect(args).toContain("--cpus");
		expect(args[args.indexOf("--cpus") + 1]).toBe("2");
		expect(args).toContain("--memory");
		expect(args[args.indexOf("--memory") + 1]).toBe("1024M");
		expect(args).toContain("-e");
		expect(args).toContain("A=b");
		expect(args).toContain("-p");
		expect(args).toContain("127.0.0.1:8080:80");
	});

	test("run without name or image: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(), []) });
		const r = await exec(tool, { op: "run", args: { name: "x" } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("name");
	});

	test("run with an unknown key is refused before docker runs", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls) });
		const r = await exec(tool, { op: "run", args: { name: "demo", image: "alpine", foo: "bar" } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain('unknown key "foo"; valid keys: name, image, cmd, detach');
		// The ready call is named once: "Call:" carries it, the reason does not repeat it.
		expect(r.text.match(/eval-docker \{/g)).toHaveLength(1);
		expect(calls).toHaveLength(0);
	});

	test("run accepts command as the name of cmd and keys next to op as args", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls) });
		const byArgs = await exec(tool, { op: "run", args: { name: "demo", image: "alpine", command: ["sh", "-c", "echo hi"], detach: true } });
		const onTop = await exec(tool, { op: "run", name: "demo", image: "alpine", command: ["sh", "-c", "echo hi"], detach: true });
		expect(byArgs.isError).toBeUndefined();
		expect(onTop.isError).toBeUndefined();
		expect(calls.filter((call) => call.args[0] === "run").map((call) => call.args.slice(-4))).toEqual([
			["alpine", "sh", "-c", "echo hi"],
			["alpine", "sh", "-c", "echo hi"],
		]);
	});

	test("rm with the model's short name checks the session container instead", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((_call, index) => (index === 0 || index === 2 ? { ...ok(), code: 1, stderr: "Error response from daemon: No such container: demo" } : ok(index === 1 ? SESSION : "")), calls),
		});
		const r = await exec(tool, { op: "rm", args: { container: "demo" } });
		expect(r.isError).toBeUndefined();
		const prefixed = containerName(SESSION, "demo");
		expect(calls[0].args.at(-1)).toBe("demo");
		expect(calls.length).toBeGreaterThanOrEqual(3);
		expect(calls.at(-1)?.args.at(-1)).toBe(prefixed);
		expect(new Set(calls.map((call) => call.args.at(-1)))).toEqual(new Set(["demo", prefixed]));
	});

	test("rm with the model's short name handles docker's no such object wording", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((_call, index) => (index === 0 || index === 2 ? { ...ok(), code: 1, stderr: "error: no such object: demo" } : ok(index === 1 ? SESSION : "")), calls),
		});
		const r = await exec(tool, { op: "rm", args: { container: "demo" } });
		expect(r.isError).toBeUndefined();
		const prefixed = containerName(SESSION, "demo");
		expect(calls.length).toBeGreaterThanOrEqual(3);
		expect(calls.at(-1)?.args.at(-1)).toBe(prefixed);
		expect(new Set(calls.map((call) => call.args.at(-1)))).toEqual(new Set(["demo", prefixed]));
	});

	test("logs with the model's short name repeats with the session prefix", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((_call, index) => (index === 0 ? { ...ok(), code: 1, stderr: "Error response from daemon: No such container: demo" } : ok("hello\n")), calls),
		});
		const r = await exec(tool, { op: "logs", args: { container: "demo" } });
		expect(r.text).toContain("hello");
		expect(calls.map((call) => call.args.at(-1))).toEqual(["demo", containerName(SESSION, "demo")]);
	});

	test("a name that already carries the session prefix is not repeated", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ({ ...ok(), code: 1, stderr: "Error response from daemon: No such container: abcd1234-demo" }), calls) });
		const r = await exec(tool, { op: "logs", args: { container: containerName(SESSION, "demo") } });
		expect(r.isError).toBe(true);
		expect(calls).toHaveLength(1);
	});

	test("exec and logs pass their arguments", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("out\n"), calls) });
		await exec(tool, { op: "exec", args: { container: "c1", cmd: ["ls", "-la"], user: "root" } });
		expect(calls[0]?.args).toEqual(["exec", "-u", "root", "c1", "ls", "-la"]);
		await exec(tool, { op: "logs", args: { container: "c1", tail: 50 } });
		expect(calls[1]?.args).toEqual(["logs", "--tail", "50", "c1"]);
	});

	test("logs with since passes --since to docker", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("log\n"), calls) });
		await exec(tool, { op: "logs", args: { container: "c1", since: "10m" } });
		expect(calls[0]?.args).toEqual(["logs", "--since", "10m", "c1"]);
	});

	test("logs without since keeps the plain tail call", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls) });
		await exec(tool, { op: "logs", args: { container: "c1" } });
		expect(calls[0]?.args).toEqual(["logs", "c1"]);
	});

	test("exec without cmd: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(), []) });
		const r = await exec(tool, { op: "exec", args: { container: "c1" } });
		expect(r.isError).toBe(true);
	});

	test("prune is filtered by the session label", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls) });
		await exec(tool, { op: "prune" });
		expect(calls[0]?.args).toContain(`label=${LABEL}=${SESSION}`);
	});

	test("prune with a task quote removes all stopped containers", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("Deleted Containers:\nold\n"), calls) });
		const r = await exec(tool, { op: "prune", args: { task: "clean up all stands" } });
		expect(r.isError).toBeUndefined();
		expect(calls[0]?.args).toEqual(["container", "prune", "--force"]);
		expect(r.text).toContain("clean up all stands");
		expect(r.text).toContain("old");
	});

	test("unknown op: refused with the list of operations", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(), []) });
		const r = await exec(tool, { op: "volume" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("compose-down");
		const empty = await exec(tool, {});
		expect(empty.isError).toBe(true);
	});

	test("stop of an unlabeled container without task: refused with the ready call", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("\n"), calls) });
		const r = await exec(tool, { op: "stop", args: { container: "manual-nginx" } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("does not belong");
		expect(r.text).toContain('"task"');
		expect(r.text).toContain('"op": "stop"');
		expect(calls.length).toBe(1);
		expect(calls[0]?.args[0]).toBe("inspect");
	});

	test("rm of an unlabeled container with a task quote runs the action", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted((call) => (call.args[0] === "inspect" ? ok("\n") : ok("removed\n")), calls) });
		const r = await exec(tool, { op: "rm", args: { container: "manual-nginx", force: true, task: "remove the stale nginx" } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(2);
		expect(calls[1]?.args).toEqual(["rm", "-f", "manual-nginx"]);
		expect(r.text).toContain("remove the stale nginx");
	});

	test("stop of a foreign container with a task quote runs the action and mentions the quote", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted((call) => (call.args[0] === "inspect" ? ok("other-session\n") : ok("stopped\n")), calls) });
		const r = await exec(tool, { op: "stop", args: { container: "other-demo", task: "stop the left-over stand" } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(2);
		expect(calls[1]?.args).toEqual(["stop", "-t", "10", "other-demo"]);
		expect(r.text).toContain("stop the left-over stand");
	});

	test("an empty task on a foreign container is treated as no task", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("other-session\n"), calls) });
		const r = await exec(tool, { op: "rm", args: { container: "other-demo", task: "" } });
		expect(r.isError).toBe(true);
		expect(calls.length).toBe(1);
	});

	test("stop of an own container: label checked, then the action", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => (call.args[0] === "inspect" ? ok(`${SESSION}\n`) : ok("c1\n")), calls),
		});
		const r = await exec(tool, { op: "stop", args: { container: "c1", timeoutSec: 5 } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(2);
		expect(calls[0]?.args[0]).toBe("inspect");
		expect(calls[0]?.args).toContain(`{{ index .Config.Labels "${LABEL}" }}`);
		expect(calls[1]?.args).toEqual(["stop", "-t", "5", "c1"]);
	});

	test("stop of a foreign container: refused, action not performed", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("other-session\n"), calls) });
		const r = await exec(tool, { op: "stop", args: { container: "c1" } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("does not belong");
		expect(calls.length).toBe(1);
	});

	test("rm of an own container with volumes", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => (call.args[0] === "inspect" ? ok(SESSION) : ok("c1\n")), calls),
		});
		const r = await exec(tool, { op: "rm", args: { container: "c1", volumes: true } });
		expect(r.isError).toBeUndefined();
		expect(calls[1]?.args).toEqual(["rm", "-v", "c1"]);
	});

	test("rm on an inspect error: refused without action", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("", 1), calls) });
		const r = await exec(tool, { op: "rm", args: { container: "c1" } });
		expect(r.isError).toBe(true);
		expect(calls.length).toBe(1);
	});

	test("compose-up: generate, write the file, check, start, status", async () => {
		mkdirSync(TMP, { recursive: true });
		const composePath = `${TMP}/stack/docker-compose.yml`;
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => {
				if (call.args[0] === "ps") return ok("");
				if (call.program === "python3" && call.args[0]?.includes("gen_compose")) return ok("services: {}\n");
				if (call.program === "python3" && call.args[0]?.includes("validate_compose")) return ok("ok\n");
				if (call.args[0] === "compose" && call.args.includes("up")) return ok("started\n");
				return ok("web running\n");
			}, calls),
		});
		const r = await exec(tool, { op: "compose-up", args: { name: "Demo", specPath: `${TMP}/spec.json`, composePath, build: true } });
		expect(r.isError).toBeUndefined();
		expect(calls[0]?.args[0]).toBe("ps");
		expect(calls[1]?.program).toBe("python3");
		expect(calls[1]?.args[0]).toContain("gen_compose");
		expect(existsSync(composePath)).toBe(true);
		expect(readFileSync(composePath, "utf8")).toBe("services: {}\n");
		const up = calls[3]?.args ?? [];
		expect(up).toEqual(["compose", "-p", projectName(SESSION, "Demo"), "-f", composePath, "up", "--detach", "--build"]);
		expect(calls[4]?.args).toEqual(["compose", "-p", projectName(SESSION, "Demo"), "ps"]);
		expect(r.text).toContain("compose file written");
	});

	test("compose-up: a failed check step stops the chain", async () => {
		const composePath = `${TMP}/fail/docker-compose.yml`;
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => (call.args[0]?.includes("gen_compose") ? ok("services: {}\n") : ok("error\n", 1)), calls),
		});
		const r = await exec(tool, { op: "compose-up", args: { name: "d", specPath: "s", composePath } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("2");
		expect(calls.length).toBe(3);
		expect(calls[0]?.args[0]).toBe("ps");
		expect(existsSync(composePath)).toBe(true);
	});

	test("compose-up on a project that is already up: short answer, no compose run", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => (call.args[0] === "ps" ? ok("web\ndb\n") : ok("should not run\n")), calls),
		});
		const r = await exec(tool, { op: "compose-up", args: { name: "Demo", specPath: `${TMP}/spec.json`, composePath: `${TMP}/already/docker-compose.yml` } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(1);
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { already: boolean; project: string };
		expect(payload.already).toBe(true);
		expect(payload.project).toBe(projectName(SESSION, "Demo"));
		expect(r.text).toContain("tokens_saved=");
	});

	test("compose-up without paths: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(), []) });
		const r = await exec(tool, { op: "compose-up", args: { name: "d" } });
		expect(r.isError).toBe(true);
	});

	test("compose-down with volumes uses the session project name", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls) });
		const r = await exec(tool, { op: "compose-down", args: { name: "Demo", volumes: true } });
		expect(r.isError).toBeUndefined();
		expect(calls[0]?.program).toBe("docker");
		expect(calls[0]?.args).toEqual(["compose", "-p", projectName(SESSION, "Demo"), "down", "--volumes"]);
	});

	test("compose-down of a foreign project without task: refused with the ready call", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls) });
		const r = await exec(tool, { op: "compose-down", args: { project: "povodok-other-demo" } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain('"task"');
		expect(r.text).toContain('"project": "povodok-other-demo"');
		expect(calls.length).toBe(0);
	});

	test("compose-down of a foreign project with a task quote runs and names the quote", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("down\n"), calls) });
		const r = await exec(tool, { op: "compose-down", args: { project: "povodok-other-demo", task: "tear down the stale stack" } });
		expect(r.isError).toBeUndefined();
		expect(calls[0]?.args).toEqual(["compose", "-p", "povodok-other-demo", "down"]);
		expect(r.text).toContain("tear down the stale stack");
	});

	test("compose-down without name or project: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(), []) });
		const r = await exec(tool, { op: "compose-down", args: {} });
		expect(r.isError).toBe(true);
		expect(r.text).toContain('"name" is required');
	});

	test("an error of the substituted run becomes a refusal", async () => {
		const { tool } = loadTool({
			run: (async () => {
				throw new Error("spawn failed");
			}) as Runner,
		});
		const r = await exec(tool, { op: "ps" });
		expect(r.isError).toBe(true);
	});

	test("nonzero docker code: refused with output and code", async () => {
		const { tool } = loadTool({ run: scripted(() => ok("", 125)) });
		const r = await exec(tool, { op: "prune" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("125");
	});

	test("refusals carry the fixed REFUSED format with a ready call", async () => {
		const { tool } = loadTool({ run: scripted(() => ok("\n"), []) });
		const args = await exec(tool, { op: "logs", args: {} });
		expect(args.text).toMatch(/^REFUSED ARGS: a container or service name is required\. Call: /);
		expect(args.text).toContain('eval-docker {"op": "logs", "args": {"container": "c"}}');
		const unknown = await exec(tool, { op: "volume" });
		expect(unknown.text).toMatch(/^REFUSED ARGS: unknown operation "volume"; valid: /);
		expect(unknown.text).toMatch(/\. Call: eval-docker \{"op": "ps"\}$/);
		const stop = await exec(tool, { op: "stop", args: { container: "manual-nginx" } });
		expect(stop.text).toMatch(/^REFUSED POLICY: container manual-nginx does not belong to this session\. Call: /);
		expect(stop.text).toContain('"task": "<quote from the owner\'s request that requires it>"');
	});

	test("wait healthy: polls inspect until the healthcheck reports healthy", async () => {
		const calls: Call[] = [];
		let tick = 0;
		const { tool } = loadTool({
			run: scripted((call) => {
				if (call.args[0] === "inspect") {
					tick += 1;
					return tick < 3 ? ok('{"Status":"running","Running":true,"Health":{"Status":"starting"}}') : ok('{"Status":"running","Running":true,"Health":{"Status":"healthy"}}');
				}
				return ok("unexpected\n");
			}, calls),
			sleep: async () => {
				tick += 0;
			},
			now: () => 4200,
		});
		const r = await exec(tool, { op: "wait", args: { container: "c1", state: "healthy", timeout_s: 10 } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(3);
		expect(calls[0]?.args).toEqual(["inspect", "--format", "{{json .State}}", "c1"]);
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { ok: boolean; state: string; ms: number };
		expect(payload).toEqual({ ok: true, state: "healthy", ms: 0 });
		expect(r.text).toContain("tokens_saved=");
	});

	test("wait running succeeds on the first poll", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted(() => ok('{"Status":"running","Running":true}'), calls),
			sleep: async () => undefined,
			now: () => 5000,
		});
		const r = await exec(tool, { op: "wait", args: { container: "c1", state: "running" } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(1);
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { ok: boolean; state: string; ms: number };
		expect(payload).toEqual({ ok: true, state: "running", ms: 0 });
	});

	test("wait on an unknown container: refused after one inspect", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted(() => ok("Error: No such container\n", 1), calls),
			sleep: async () => undefined,
			now: () => 0,
		});
		const r = await exec(tool, { op: "wait", args: { container: "ghost", state: "running" } });
		expect(r.isError).toBe(true);
		expect(r.text).toMatch(/^REFUSED HOST: container ghost not found/);
		expect(r.text).toContain('eval-docker {"op": "wait", "args": {"container": "ghost", "state": "running"}}');
		expect(calls.length).toBe(1);
	});

	test("wait that never becomes healthy: timeout with the last log line", async () => {
		const calls: Call[] = [];
		let clock = 0;
		const { tool } = loadTool({
			run: scripted((call) => {
				if (call.args[0] === "inspect") return ok('{"Status":"running","Running":true,"Health":{"Status":"starting"}}');
				if (call.args[0] === "logs") return ok("boot line\nstill starting\nlast word\n");
				return ok("unexpected\n");
			}, calls),
			sleep: async () => {
				clock += 1000;
			},
			now: () => clock,
		});
		const r = await exec(tool, { op: "wait", args: { container: "c1", state: "healthy", timeout_s: 3 } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(5);
		expect(calls.filter((c) => c.args[0] === "inspect").length).toBe(4);
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { ok: boolean; state: string; ms: number; last_log: string };
		expect(payload.ok).toBe(false);
		expect(payload.state).toBe("starting");
		expect(payload.ms).toBe(3000);
		expect(payload.last_log).toBe("last word");
		expect(r.text).toContain("tokens_saved=");
	});

	test("wait with an invalid state: refused without polling", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(), calls), sleep: async () => undefined });
		const r = await exec(tool, { op: "wait", args: { container: "c1", state: "restarting" } });
		expect(r.isError).toBe(true);
		expect(r.text).toContain('"state" must be healthy, running or exited');
		expect(calls.length).toBe(0);
	});

	test("logs of a compose service goes through compose with the session project", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok("service log\n"), calls) });
		const r = await exec(tool, { op: "logs", args: { service: "web", tail: 10 } });
		expect(r.isError).toBeUndefined();
		expect(calls[0]?.args).toEqual(["compose", "-p", projectName(SESSION, "web"), "logs", "--tail", "10", "web"]);
		expect(r.text).toContain("service log");
	});

	test("logs with dedupe collapses repeated lines with a count and a tokens_saved meta line", async () => {
		const { tool } = loadTool({ run: scripted(() => ok("ready\nready\nready\nready\nother\n")) });
		const r = await exec(tool, { op: "logs", args: { container: "c1", dedupe: true } });
		expect(r.isError).toBeUndefined();
		expect(r.text.split("\n")[0]).toBe("ready (x4)");
		expect(r.text).toContain("other");
		expect(r.text.split("\n")[2]).toMatch(/^tokens_saved=\d+$/);
	});

	test("logs without dedupe keeps the plain show output without a meta line", async () => {
		const { tool } = loadTool({ run: scripted(() => ok("alpha\nbeta\n")) });
		const r = await exec(tool, { op: "logs", args: { container: "c1" } });
		expect(r.text.split("\n")[0]).toBe("alpha");
		expect(r.text).toContain("code=0 time=");
		expect(r.text).not.toContain("tokens_saved=");
	});

	test("port owned by a session container names the container", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted(() => ok(`my-web\t127.0.0.1:8080->80/tcp\tpovodok.session=${SESSION}\n`), calls),
		});
		const r = await exec(tool, { op: "port", args: { port: 8080 } });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(1);
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { port: number; container: string };
		expect(payload).toEqual({ port: 8080, container: "my-web" });
	});

	test("port of a foreign container: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(`other-server\t0.0.0.0:8080->80/tcp\t\n`)) });
		const r = await exec(tool, { op: "port", args: { port: 8080 } });
		expect(r.isError).toBe(true);
		expect(r.text).toMatch(/^REFUSED POLICY: port 8080 is published by other-server/);
		expect(r.text).toContain('"task"');
	});

	test("port nobody publishes: free", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(`my-web\t127.0.0.1:30000->80/tcp\tpovodok.session=${SESSION}\n`)) });
		const r = await exec(tool, { op: "port", args: { port: 8080 } });
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { port: number; state: string };
		expect(payload).toEqual({ port: 8080, state: "free" });
	});

	test("port with free: true picks an unpublished port between 30000 and 40000", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(`my-web\t127.0.0.1:30000-30010->80/tcp\t\n`)) });
		const r = await exec(tool, { op: "port", args: { free: true } });
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { port: number; state: string };
		expect(payload).toEqual({ port: 30011, state: "free" });
	});

	test("port without port or free: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok(), []) });
		const r = await exec(tool, { op: "port", args: {} });
		expect(r.isError).toBe(true);
		expect(r.text).toMatch(/^REFUSED ARGS:/);
	});

	test("cleanup stops, takes the compose stack down and removes every session container", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => {
				if (call.args[0] === "ps") return ok(`p1-db\t${projectName(SESSION, "stack")}\np1-web\t${projectName(SESSION, "stack")}\nstandalone\t\n`);
				return ok("done\n");
			}, calls),
		});
		const r = await exec(tool, { op: "cleanup" });
		expect(r.isError).toBeUndefined();
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { removed: number };
		expect(payload.removed).toBe(3);
		expect(calls.length).toBe(3);
		expect(calls[1]?.args).toEqual(["compose", "-p", projectName(SESSION, "stack"), "down"]);
		expect(calls[2]?.args).toEqual(["rm", "-f", "standalone"]);
	});

	test("cleanup with nothing to remove answers removed: 0 with a single call", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({ run: scripted(() => ok(""), calls) });
		const r = await exec(tool, { op: "cleanup" });
		expect(r.isError).toBeUndefined();
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as { removed: number };
		expect(payload.removed).toBe(0);
		expect(calls.length).toBe(1);
	});

	test("cleanup when the stack refuses to go down: refused", async () => {
		const { tool } = loadTool({
			run: scripted((call) => (call.args[0] === "ps" ? ok(`p1-db\tproj\n`) : ok("cannot remove\n", 1))),
		});
		const r = await exec(tool, { op: "cleanup" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("was not stopped");
	});

	test("cleanupSession reports the removed count without building a tool result", async () => {
		const calls: Call[] = [];
		const run = scripted((call) => (call.args[0] === "ps" ? ok(`db\t${projectName(SESSION, "stack")}\nsolo\t\n`) : ok("done\n")), calls);
		const done = await cleanupSession(SESSION, run);
		expect(done).toEqual({ ok: true, removed: 2, raw: `db\t${projectName(SESSION, "stack")}\nsolo\t\n` });
		expect(calls[1]?.args).toEqual(["compose", "-p", projectName(SESSION, "stack"), "down"]);
		expect(calls[2]?.args).toEqual(["rm", "-f", "solo"]);
	});

	test("cleanupSession reports failures without throwing", async () => {
		const run = scripted((call) => (call.args[0] === "ps" ? ok(`solo\t\n`) : ok("no\n", 1)));
		const done = await cleanupSession(SESSION, run);
		expect(done.ok).toBe(false);
		if (!done.ok) expect(done.message).toContain("was not removed");
	});

	test("df reports container sizes and the sandbox usage", async () => {
		const calls: Call[] = [];
		const { tool } = loadTool({
			run: scripted((call) => {
				expect(call.args).toContain(`label=${LABEL}=${SESSION}`);
				return ok(`web\t1.5MB (virtual 40MB)\ndb\t0B 0B\n`);
			}, calls),
		});
		const r = await exec(tool, { op: "df" });
		expect(r.isError).toBeUndefined();
		const payload = JSON.parse(r.text.split("\n")[0] ?? "{}") as {
			containers: Array<{ name: string; size: string }>;
			ramBytes: number;
			diskBytes: number;
		};
		expect(payload.containers).toEqual([
			{ name: "web", size: "1.5MB (virtual 40MB)" },
			{ name: "db", size: "0B 0B" },
		]);
		expect(payload.ramBytes).toBeGreaterThanOrEqual(0);
		expect(typeof payload.diskBytes).toBe("number");
	});

	test("df when the docker call fails: refused", async () => {
		const { tool } = loadTool({ run: scripted(() => ok("daemon down\n", 1)) });
		const r = await exec(tool, { op: "df" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("the disk usage is unavailable");
		expect(r.text).toContain('eval-docker {"op": "df"}');
	});

	test("session_shutdown stops the session stacks and removes the remaining containers", async () => {
		const calls: Call[] = [];
		const { handlers } = loadHandlers({
			run: scripted((call) => (call.args[0] === "ps" ? ok(`db\t${projectName(SESSION, "stack")}\nsolo\t\n`) : ok("done\n")), calls),
		});
		await handlers.get("session_start")?.(undefined, makeCtx());
		await handlers.get("session_shutdown")?.({ reason: "end" });
		expect(calls[1]?.args).toEqual(["compose", "-p", projectName(SESSION, "stack"), "down"]);
		expect(calls[2]?.args).toEqual(["rm", "-f", "solo"]);
	});

	test("session_shutdown failure is best-effort: swallowed, never thrown", async () => {
		const calls: Call[] = [];
		const { handlers } = loadHandlers({ run: scripted(() => ok("refused\n", 1), calls) });
		await handlers.get("session_start")?.(undefined, makeCtx());
		await handlers.get("session_shutdown")?.({ reason: "end" });
		expect(calls.length).toBeGreaterThan(0);
	});

	test("session_shutdown without a known session makes no docker calls", async () => {
		const calls: Call[] = [];
		const { handlers } = loadHandlers({ run: scripted(() => ok("x\n"), calls) });
		await handlers.get("session_shutdown")?.({ reason: "end" });
		expect(calls.length).toBe(0);
	});

	test("registration without deps works: run comes from the host", () => {
		let registered = 0;
		register(
			{
				zod,
				on: () => undefined,
				registerTool: () => {
					registered += 1;
				},
				getAllTools: () => [],
				getActiveTools: async () => [],
				setActiveTools: async () => undefined,
			},
			{},
		);
		expect(registered).toBe(1);
	});
});
