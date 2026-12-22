/** Tests for the operations that make eval-docker the single docker entry: raw, compose, extra. The real docker is never called. */
import { describe, expect, test } from "bun:test";
import { basename } from "node:path";
import { register } from "../extension/tools/docker";
import { projectName } from "../src/docker";
import type { Api, RunOptions, RunResult, Runner, Schema, ToolDefinition, ToolContext, ZodLike } from "../extension/runtime";

const SESSION = "sess-1234-abcd";
const TMP = "/tmp/povodok-docker-route-test";

const ok = (stdout = "", code = 0, stderr = ""): RunResult => ({ code, stdout, stderr, ms: 5, truncated: false, command: "x" });
const schema: Schema = { optional: () => schema, describe: () => schema, min: () => schema, max: () => schema, int: () => schema };
const zod: ZodLike = { object: () => schema, string: () => schema, number: () => schema, boolean: () => schema, enum: () => schema, union: () => schema, array: () => schema, record: () => schema, unknown: () => schema };

interface Call {
	program: string;
	args: string[];
	options?: RunOptions;
}

/** The registered tool with every launch recorded. */
function loadTool(answer: (call: Call) => RunResult): { tool: ToolDefinition; calls: Call[] } {
	const calls: Call[] = [];
	const run: Runner = async (program, args, options) => {
		calls.push({ program, args, options });
		return answer({ program, args, options });
	};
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
	} as Api;
	register(api, { run });
	if (!captured) throw new Error("tool not registered");
	return { tool: captured, calls };
}

async function call(tool: ToolDefinition, params: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
	const result = await tool.execute("t", params, undefined, undefined, { cwd: TMP, sessionManager: { getSessionId: () => SESSION } } as ToolContext);
	const block = result.content[0];
	return { isError: result.isError, text: block !== undefined && block.type === "text" ? block.text : "" };
}

const own = (name: string): string => projectName(SESSION, basename(name));

describe("arguments as a model sends them", () => {
	test("args sent as one JSON text is parsed: an array for raw, an object for run", async () => {
		const listed = loadTool(() => ok("alpine\n"));
		const list = await call(listed.tool, { op: "raw", args: '["images"]' });
		expect([list.isError, listed.calls[0]?.args]).toEqual([undefined, ["images"]]);
		const started = loadTool(() => ok("id\n"));
		const run = await call(started.tool, { op: "run", args: '{"name":"demo","image":"alpine"}' });
		expect([run.isError, started.calls[0]?.program, started.calls[0]?.args?.[0]]).toEqual([undefined, "docker", "run"]);
	});

	test("a task written next to op counts for a stop; without it the foreign container stays", async () => {
		const refused = loadTool(() => ok());
		expect((await call(refused.tool, { op: "stop", args: { container: "web" } })).text).toMatch(/^REFUSED POLICY: container web does not belong to this session/);
		const allowed = loadTool(() => ok("web\n"));
		const r = await call(allowed.tool, { op: "stop", args: { container: "web" }, task: "stop web, the owner asked" });
		expect(r.isError).toBeUndefined();
		expect(r.text).toContain('at the owner\'s request: "stop web, the owner asked"');
	});

	test("the owner's words quoted for a container cover its later removal in the session", async () => {
		const { tool } = loadTool(() => ok("other\n"));
		expect((await call(tool, { op: "rm", args: { container: "quoted-web" } })).text).toMatch(/^REFUSED POLICY: container quoted-web does not belong to this session/);
		await call(tool, { op: "stop", args: { container: "quoted-web" }, task: "stop and remove quoted-web" });
		const removal = await call(tool, { op: "rm", args: { container: "quoted-web" } });
		expect([removal.isError, removal.text]).toEqual([undefined, "other\n- code=0 time=5 ms"]);
		expect((await call(tool, { op: "rm", args: { container: "another-web" } })).text).toMatch(/^REFUSED POLICY: container another-web does not belong to this session/);
	});

	test("ps written as the words of raw lists the containers instead of a refusal", async () => {
		const { tool, calls } = loadTool(() => ok());
		const r = await call(tool, { op: "raw", args: ["ps", "-a", "--format", "{{.Names}}\t{{.Status}}"] });
		expect([r.isError, calls[0]?.program, calls[0]?.args?.[0], r.text]).toEqual([undefined, "docker", "ps", "[]\ntotal=0"]);
	});

	test("an unknown op names the valid ones", async () => {
		const { tool } = loadTool(() => ok());
		expect((await call(tool, { op: "inspect", args: ["web"] })).text).toMatch(/^REFUSED ARGS: unknown operation "inspect"; valid: ps, run/);
	});
});

describe("op raw", () => {
	test("runs the docker arguments as they stand and shows the output", async () => {
		const { tool, calls } = loadTool(() => ok("alpine   latest\n"));
		const r = await call(tool, { op: "raw", args: ["images"] });
		expect([r.isError, r.text]).toEqual([undefined, "alpine   latest\n- code=0 time=5 ms"]);
		expect([calls[0]?.program, calls[0]?.args]).toEqual(["docker", ["images"]]);
	});

	test("a lifecycle command of an operation is handed to that operation and nothing runs", async () => {
		for (const [args, named, op] of [
			[["rm", "-f", "web"], "rm", "rm"],
			[["run", "alpine"], "run", "run"],
			[["exec", "web", "ls"], "exec", "exec"],
			[["system", "prune", "-af"], "system prune", "prune"],
			[["container", "stop", "web"], "container stop", "stop"],
		] as Array<[string[], string, string]>) {
			const { tool, calls } = loadTool(() => ok());
			const r = await call(tool, { op: "raw", args });
			expect(calls).toHaveLength(0);
			expect(r.text).toBe(`REFUSED ARGS: ${named} is the work of op ${op}. Call: eval-docker {"op": "${op}"}`);
		}
	});

	test("a call that deletes or stops a resource needs the owner task; with it the call runs", async () => {
		const { tool, calls } = loadTool(() => ok("sig-exp\n"));
		const refused = await call(tool, { op: "raw", args: ["network", "rm", "sig-exp"] });
		expect(refused.text).toBe(`REFUSED POLICY: this docker call deletes or stops a resource; quote the owner task in "task". Call: eval-docker -j '{"op":"raw","args":["network","rm","sig-exp"],"task":"<quote of the owner task that requires it>"}'`);
		expect(calls).toHaveLength(0);
		const done = await call(tool, { op: "raw", args: ["network", "rm", "sig-exp"], task: "удали сеть sig-exp" });
		expect(done.text).toBe('at the owner\'s request: "удали сеть sig-exp"\nsig-exp\n- code=0 time=5 ms');
		expect(calls[0]?.args).toEqual(["network", "rm", "sig-exp"]);
	});

	test("arguments are required; a failed call reports the docker error with the call to repeat", async () => {
		const { tool, calls } = loadTool(() => ok("", 1, "Error: No such image"));
		expect((await call(tool, { op: "raw" })).text).toMatch(/^REFUSED ARGS: raw needs the docker arguments without the word docker\. Call: eval-docker \{"op": "raw", "args": \["images"\]\}$/);
		const failed = await call(tool, { op: "raw", args: ["rmi", "old"], task: "t" });
		expect(failed.text).toBe(`REFUSED HOST: the docker call failed: Error: No such image. Call: eval-docker -j '{"op":"raw","args":["rmi","old"],"task":"t"}'`);
		expect(calls[0]?.options?.timeoutMs).toBe(600_000);
	});
});

describe("op ps with columns", () => {
	test("answers one container per line with the chosen columns", async () => {
		const table = "web\talpine\tUp 2 minutes\t\tpovodok.session=sess-1234-abcd\napi\tnginx\tUp 1 hour\t0.0.0.0:8080->80/tcp\t\n";
		const { tool } = loadTool(() => ok(table));
		expect((await call(tool, { op: "ps", args: { fields: ["names"] } })).text).toBe("web\napi\ntotal=2");
		expect((await call(tool, { op: "ps", args: { fields: ["names", "status", "nosuch"] } })).text).toBe("web\tUp 2 minutes\napi\tUp 1 hour\ntotal=2");
		expect((await call(tool, { op: "ps" })).text).toMatch(/^\[\{"names":"web"/);
	});
});

describe("op compose", () => {
	test("a stack without a project name becomes a project of the session and runs in its directory", async () => {
		const { tool, calls } = loadTool(() => ok("Started\n"));
		const r = await call(tool, { op: "compose", args: { dir: `${TMP}/stack`, cmd: ["up", "-d"] } });
		expect(r.isError).toBeUndefined();
		expect([calls[0]?.program, calls[0]?.args, calls[0]?.options?.cwd]).toEqual(["docker", ["compose", "-p", own("stack"), "up", "-d"], `${TMP}/stack`]);
	});

	test("down on a project outside the session needs the owner task", async () => {
		const { tool, calls } = loadTool(() => ok());
		const r = await call(tool, { op: "compose", args: { dir: TMP, cmd: ["-p", "migration-cb", "down"] } });
		expect(r.text).toBe(`REFUSED POLICY: compose project migration-cb does not belong to this session. Call: eval-docker -j '{"op":"compose","args":{"dir":"${TMP}","cmd":["-p","migration-cb","down"],"task":"<quote of the owner task that requires it>"}}'`);
		expect(calls).toHaveLength(0);
	});

	test("down on the project of the session and down with the owner task run", async () => {
		const session = loadTool(() => ok());
		expect((await call(session.tool, { op: "compose", args: { dir: `${TMP}/stack`, cmd: ["down"] } })).isError).toBeUndefined();
		expect(session.calls[0]?.args).toEqual(["compose", "-p", own("stack"), "down"]);
		const owner = loadTool(() => ok("Stopped\n"));
		const r = await call(owner.tool, { op: "compose", args: { dir: TMP, cmd: ["-p", "migration-cb", "down"], task: "останови стек migration-cb" } });
		expect(r.text).toBe('at the owner\'s request: "останови стек migration-cb"\nStopped\n- code=0 time=5 ms');
		expect(owner.calls[0]?.args).toEqual(["compose", "-p", "migration-cb", "down"]);
	});

	test("a missing command is refused; a failed step reports the compose error", async () => {
		const { tool, calls } = loadTool(() => ok("", 1, "no configuration file provided"));
		expect((await call(tool, { op: "compose", args: { dir: TMP, cmd: [] } })).text).toMatch(/^REFUSED ARGS: a compose command is required: up, down, build, logs, ps\. Call: eval-docker \{"op": "compose"/);
		const failed = await call(tool, { op: "compose", args: { dir: TMP, cmd: ["up", "-d"] } });
		expect(failed.text).toBe(`REFUSED HOST: compose up failed: no configuration file provided. Call: eval-docker -j '{"op":"compose","args":{"dir":"${TMP}","cmd":["up","-d"]}}'`);
		expect(calls[0]?.options?.timeoutMs).toBe(300_000);
	});
});

describe("extra flags", () => {
	test("run and exec carry extra flags to docker before the container", async () => {
		const run = loadTool(() => ok("hi\n"));
		expect((await call(run.tool, { op: "run", args: { name: "web", image: "alpine", cmd: ["echo", "hi"], extra: ["--network", "host"] } })).isError).toBeUndefined();
		expect(run.calls[0]?.args.slice(-5)).toEqual(["--network", "host", "alpine", "echo", "hi"]);
		const exec = loadTool(() => ok("ok\n"));
		expect((await call(exec.tool, { op: "exec", args: { container: "web", cmd: ["sh", "-c", "echo $A"], extra: ["-e", "A=1"] } })).isError).toBeUndefined();
		expect(exec.calls[0]?.args.slice(0, 5)).toEqual(["exec", "-e", "A=1", "web", "sh"]);
	});

	test("the flags that name the container and its limits stay with their keys", async () => {
		const { tool, calls } = loadTool(() => ok());
		const r = await call(tool, { op: "run", args: { name: "web", image: "alpine", extra: ["--name", "x"] } });
		expect(r.text).toMatch(/^REFUSED ARGS: extra cannot carry --name, --cpus, --memory, -m, --pids-limit, --log-driver, --log-opt, -d, --detach, --rm: name them with the keys of the operation\. Call: eval-docker \{"op": "run"/);
		expect(calls).toHaveLength(0);
	});
});
