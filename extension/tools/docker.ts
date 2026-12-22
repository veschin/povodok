/** eval-docker: safe docker and compose operations with session ownership. */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import * as d from "../../src/docker";
import { dirSize, ensureSandbox } from "../../src/sandbox";
import {
	dedupeLines,
	estimateTokens,
	num,
	refused,
	run as hostRun,
	sessionIdOf,
	show,
	str,
	tail,
	text,
	type Api,
	type Runner,
	type Schema,
	type RunResult,
	type ToolContext,
	type ToolResult,
	type ZodLike,
} from "../runtime";

export interface Deps {
	run?: Runner;
	/** Pause between wait polls; defaults to a real timer. */
	sleep?: (ms: number) => Promise<void>;
	/** Wall clock for wait deadlines; defaults to Date.now. */
	now?: () => number;
	/** Containers the owner's words covered in this session, by name: a later stop or removal needs no second quote. */
	quoted?: Set<string>;
}

type Args = Record<string, unknown>;

const OPS = ["ps", "run", "exec", "logs", "wait", "port", "df", "cleanup", "stop", "rm", "prune", "compose-up", "compose-down", "compose", "raw"] as const;

/** Docker subcommands that belong to an operation above: op raw hands them back. */
const OWNED: Record<string, string> = { ps: "ps", run: "run", exec: "exec", logs: "logs", stop: "stop", rm: "rm", df: "df", prune: "prune" };
/** Docker options of a run that name the container or its limits: they belong to the keys of the operation. */
const NAMING_FLAGS = ["--name", "--cpus", "--memory", "-m", "--pids-limit", "--log-driver", "--log-opt", "-d", "--detach", "--rm"];
/** Fields of a container row the list can be narrowed to. */
const PS_FIELDS = new Set(["names", "image", "status", "ports", "labels", "session", "user"]);
/** A build or a pull can be long; a compose step less so. */
const RAW_TIMEOUT_MS = 600_000;
const COMPOSE_TIMEOUT_MS = 300_000;

const HINT_PS = 'eval-docker {"op": "ps"}';

/** One short single-line snippet of a failure, for a HOST refusal reason. */
function short(value: string): string {
	return value.replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Runs one step: python3 and docker directly, anything else through docker. */
async function runStep(doRun: Runner, op: d.DockerOp, options: { cwd?: string; timeoutMs?: number } = {}): Promise<{ result: RunResult; error?: string }> {
	const head = op.args[0] ?? "";
	try {
		if (head === "python3" || head === "docker") {
			return { result: await doRun(head, op.args.slice(1), options) };
		}
		return { result: await doRun("docker", op.args, options) };
	} catch (error) {
		return { result: emptyRun(op), error: error instanceof Error ? error.message : String(error) };
	}
}

function emptyRun(op: d.DockerOp): RunResult {
	return { code: null, stdout: "", stderr: "", ms: 0, truncated: false, command: ["docker", ...op.args].join(" ") };
}

/** Splits the label column of a docker ps row into key=value pairs. */
function labelPairs(column: string): string[] {
	return column
		.split(",")
		.map((pair) => pair.trim())
		.filter((pair) => pair.length > 0);
}

function stringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.map((item) => str(item)).filter((item) => item.length > 0);
}

/** Keys of the run arguments; any other key is a slip that would otherwise be dropped in silence. */
const RUN_KEYS = ["name", "image", "cmd", "detach", "rm", "cpus", "memoryMb", "pids", "env", "ports", "volumes", "workdir", "extra"] as const;

function parseRunParams(a: Args): d.RunParams | string {
	const name = str(a.name);
	const image = str(a.image);
	if (name.length === 0 || image.length === 0) {
		return 'non-empty "name" and "image" are required';
	}
	// "command" is the name the model reaches for first; docker calls it "cmd".
	// The flags that name the container or its limits stay with the keys of the operation, never with "extra".
	if (Array.isArray(a.extra) && a.extra.some((flag) => NAMING_FLAGS.includes(str(flag)))) {
		return `extra cannot carry ${NAMING_FLAGS.join(", ")}: name them with the keys of the operation`;
	}
	const unknown = Object.keys(a).filter((key) => key !== "command" && !(RUN_KEYS as readonly string[]).includes(key));
	if (unknown.length > 0) {
		return `unknown ${unknown.length === 1 ? "key" : "keys"} ${unknown.map((key) => `"${key}"`).join(", ")}; valid keys: ${RUN_KEYS.join(", ")}`;
	}
	const ports = Array.isArray(a.ports)
		? a.ports.map((item) => {
				const p = (item ?? {}) as Args;
				return { host: num(p.host, 0), container: num(p.container, 0) };
			})
		: undefined;
	const env: Record<string, string> | undefined =
		a.env && typeof a.env === "object" && !Array.isArray(a.env)
			? Object.fromEntries(Object.entries(a.env as Args).map(([key, value]) => [key, str(value)]))
			: undefined;
	return {
		name,
		image,
		cmd: stringList(a.cmd ?? a.command),
		detach: a.detach === true,
		rm: a.rm === true,
		cpus: a.cpus === undefined ? undefined : num(a.cpus, 1),
		memoryMb: a.memoryMb === undefined ? undefined : num(a.memoryMb, 512),
		pids: a.pids === undefined ? undefined : num(a.pids, 256),
		env,
		ports,
		volumes: stringList(a.volumes),
		workdir: a.workdir === undefined ? undefined : str(a.workdir),
		extra: stringList(a.extra),
	};
}

/** One small JSON status line plus the meta line with the tokens saved by not showing the raw output. */
function jsonResult(payload: Record<string, unknown>, rawShown?: string): ToolResult {
	const body = JSON.stringify(payload);
	const saved = rawShown === undefined ? 0 : Math.max(0, estimateTokens(rawShown) - estimateTokens(body));
	return text(`${body}\ntokens_saved=${saved}`);
}

/** Ready call for a foreign container: the same op with a task quote from the owner's request. */
function taskHint(opName: string, container: string): string {
	return `eval-docker {"op": "${opName}", "args": {"container": "${container}", "task": "<quote from the owner's request that requires it>"}}`;
}

/**
 * Action on a container: own runs directly; a foreign or unlabeled container is
 * refused without action unless the call quotes the owner's request in "task".
 */
async function targetOp(
	sessionId: string,
	opName: string,
	params: d.TargetParams,
	build: (p: d.TargetParams) => d.OwnedOp,
	doRun: Runner,
	quoted: Set<string>,
): Promise<ToolResult> {
	const container = params.container;
	const argsCall = `eval-docker {"op": "${opName}", "args": {"container": "${container}"}}`;
	if (container.length === 0) {
		return refused("ARGS", "a non-empty container name is required", `eval-docker {"op": "${opName}", "args": {"container": "c"}}`);
	}
	const task = params.task ?? "";
	const built = build(params);
	const verdict = await runStep(doRun, built.check);
	if (verdict.error !== undefined) {
		return refused("HOST", `the ownership check failed: ${short(verdict.error)}`, argsCall);
	}
	const label = verdict.result.stdout.trim();
	if (verdict.result.code !== 0 && /no such (container|object)/i.test(verdict.result.stderr) && !container.startsWith(`${sessionId.slice(0, 8)}-`)) {
		// Docker knows no container of the model's name: the one run started carries the session prefix.
		return targetOp(sessionId, opName, { ...params, container: d.containerName(sessionId, container) }, build, doRun, quoted);
	}
	// The owner's words quoted for a container earlier in the session cover its stop and its removal.
	const covered = task.length === 0 && quoted.has(container);
	if (verdict.result.code !== 0 || (label !== sessionId && task.length === 0 && !covered)) {
		return refused(
			"POLICY",
			`container ${container} does not belong to this session`,
			taskHint(opName, container),
		);
	}
	if (task.length > 0 && label !== sessionId) {
		quoted.add(container);
		built.action.note = `acting on ${container} (label: ${label.length > 0 ? label : "none"}) at the owner's request: "${task}"`;
	}
	const done = await runStep(doRun, built.action);
	if (done.error !== undefined || done.result.code !== 0) {
		const why = (done.error ?? done.result.stderr.trim()) || done.result.stdout.trim() || `code=${done.result.code}`;
		return refused("HOST", `the action on ${container} failed: ${short(why)}`, argsCall);
	}
	return text(task.length > 0 && label !== sessionId ? `at the owner's request: "${task}"\n${show(done.result)}` : show(done.result));
}

/** Ops that address one container by the name the model gave at run; docker stores that name with the session prefix. */
const NAMED_OPS = new Set(["exec", "logs", "wait", "stop", "rm"]);

/**
 * Docker calls of one op: when docker knows no container of the model's name, the call repeats once
 * with the session prefix, the way run stored it.
 */
function ownNameRunner(run: Runner, sessionId: string, op: string, a: Args): Runner {
	const name = str(a.container);
	if (!NAMED_OPS.has(op) || name === "" || name.startsWith(`${sessionId.slice(0, 8)}-`)) return run;
	const prefixed = d.containerName(sessionId, name);
	return async (program, args, options) => {
		const first = await run(program, args, options);
		if (first.code === 0 || !/no such (container|object)/iu.test(first.stderr) || !args.includes(name)) return first;
		return run(program, args.map((arg) => (arg === name ? prefixed : arg)), options);
	};
}

/**
 * The arguments of the operation: under "args" or written next to "op". A model that sends them as
 * one JSON text gets them parsed; an array stays under "args" of the record; a "task" written next
 * to "op" counts for every operation.
 */
function argsOf(params: Record<string, unknown>): Args {
	const raw = params.args ?? Object.fromEntries(Object.entries(params).filter(([key]) => key !== "op" && key !== "task"));
	let value: unknown = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			value = { text: raw };
		}
	}
	const record: Args = value !== null && typeof value === "object" && !Array.isArray(value) ? { ...(value as Args) } : { args: value };
	return { ...record, ...(params.task !== undefined && record.task === undefined ? { task: params.task } : {}) };
}

async function dockerTool(params: Record<string, unknown>, ctx: ToolContext, doRun: Runner, deps: Deps = {}) {
	const sessionId = sessionIdOf(ctx);
	const quoted = deps.quoted ?? new Set<string>();
	const sleepMs = deps.sleep ?? ((ms: number) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, ms);
		return promise;
	});
	const now = deps.now ?? Date.now;
	const a = argsOf(params);
	// `ps` written as the words of op raw lists the same way as op ps.
	const words = Array.isArray(params.args) ? params.args : Array.isArray(a.args) ? a.args : [];
	const opName = str(params.op) === "raw" && words[0] === "ps" ? "ps" : str(params.op);
	const docker = ownNameRunner(doRun, sessionId, opName, a);
	try {
		switch (opName) {
			case "ps": {
				const op: d.DockerOp = { tool: "docker", args: ["ps", "-a", "--format", "{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}\t{{.Labels}}"], destructive: false };
				const step = await runStep(doRun, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the container list is unavailable: ${short(why)}`, HINT_PS);
				}
				const lines = step.result.stdout.split("\n").filter((line) => line.length > 0);
				const rows = d.parsePs(step.result.stdout).map((row, i) => ({
					...row,
					labels: labelPairs(lines[i]?.split("\t")[4] ?? ""),
					user: row.session === sessionId ? false : row.user,
				}));
				// A list of chosen columns answers one container per line instead of one long JSON row.
				const fields = (stringList(a.fields) ?? []).filter((field) => PS_FIELDS.has(field));
				if (fields.length > 0) return text(`${rows.map((row) => fields.map((field) => String(row[field as keyof (typeof rows)[number]] ?? "")).join("\t")).join("\n")}\ntotal=${rows.length}`);
				return text(`${JSON.stringify(rows)}\ntotal=${rows.length}`);
			}
			case "run": {
				const parsed = parseRunParams(a);
				if (typeof parsed === "string") return refused("ARGS", parsed, 'eval-docker {"op": "run", "args": {"name": "demo", "image": "alpine"}}');
				const op = d.run(sessionId, parsed);
				const step = await runStep(doRun, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the container was not started: ${short(why)}`, `eval-docker {"op": "run", "args": ${JSON.stringify({ name: str((a as Args).name), image: str((a as Args).image) })}}`);
				}
				return text(`${op.note ?? "container started"}\n${show(step.result)}`);
			}
			case "exec": {
				const container = str(a.container);
				const cmd = stringList(a.cmd ?? a.command);
				if (container.length === 0 || cmd === undefined || cmd.length === 0) {
					return refused("ARGS", '"container" and a non-empty "cmd" are required', 'eval-docker {"op": "exec", "args": {"container": "c", "cmd": ["ls"]}}');
				}
				const op = d.execIn({ container, cmd, user: a.user === undefined ? undefined : str(a.user), extra: stringList(a.extra) });
				const step = await runStep(docker, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the command in the container failed: ${short(why)}`, `eval-docker {"op": "exec", "args": {"container": "${container}", "cmd": ${JSON.stringify(cmd ?? [])}}}`);
				}
				return text(show(step.result));
			}
			case "logs": {
				const container = str(a.container);
				const service = str(a.service);
				if (container.length === 0 && service.length === 0) {
					return refused("ARGS", "a container or service name is required", 'eval-docker {"op": "logs", "args": {"container": "c"}}');
				}
				const tailN = a.tail === undefined ? undefined : num(a.tail, 100);
				const since = a.since === undefined ? undefined : str(a.since);
				const op =
					service.length > 0
						? d.composeLogs({ project: d.projectName(sessionId, str(a.name) || service), service, tail: tailN, since })
						: d.logs({ container, tail: tailN, since });
				const step = await runStep(docker, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					const target = service.length > 0 ? `{"service": "${service}"}` : `{"container": "${container}"}`;
					return refused("HOST", `the log is unavailable: ${short(why)}`, `eval-docker {"op": "logs", "args": ${target}}`);
				}
				if (a.dedupe !== true) return text(show(step.result));
				const deduped = dedupeLines(step.result.stdout);
				const before = estimateTokens(step.result.stdout);
				return text(`${deduped.body.trimEnd()}\ntokens_saved=${Math.max(0, before - estimateTokens(deduped.body))}`);
			}
			case "wait": {
				const container = str(a.container);
				const want = str(a.state) as d.WaitState;
				if (container.length === 0) {
					return refused("ARGS", "a container name is required", 'eval-docker {"op": "wait", "args": {"container": "c", "state": "running"}}');
				}
				if (want !== "healthy" && want !== "running" && want !== "exited") {
					return refused("ARGS", '"state" must be healthy, running or exited', `eval-docker {"op": "wait", "args": {"container": "${container}", "state": "running"}}`);
				}
				const timeoutS = Math.max(1, num(a.timeout_s, 60));
				const startedAt = now();
				const deadline = startedAt + timeoutS * 1000;
				let observed = "";
				for (;;) {
					const step = await runStep(docker, d.inspectState(container));
					if (step.error !== undefined || step.result.code !== 0) {
						const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
						return refused("HOST", `container ${container} not found: ${short(why)}`, `eval-docker {"op": "wait", "args": {"container": "${container}", "state": "${want}"}}`);
					}
					observed = d.observedState(step.result.stdout, want);
					if (observed === want) {
						return jsonResult({ ok: true, state: observed, ms: now() - startedAt });
					}
					if (now() >= deadline) break;
					await sleepMs(1000);
				}
				const logStep = await runStep(docker, d.logs({ container, tail: 20 }));
				const logLines =
					logStep.error === undefined && logStep.result.code === 0
						? logStep.result.stdout.split("\n").filter((line) => line.trim().length > 0)
						: [];
				const lastLog = logLines[logLines.length - 1] ?? "";
				const omitted = logLines.slice(0, -1).join("\n");
				return jsonResult({ ok: false, state: observed, ms: timeoutS * 1000, last_log: short(lastLog) }, omitted);
			}
			case "port": {
				const free = a.free === true;
				const portNum = num(a.port, 0);
				if (!free && portNum <= 0) {
					return refused("ARGS", 'a positive "port" or "free": true is required', 'eval-docker {"op": "port", "args": {"port": 8080}}');
				}
				const op: d.DockerOp = { tool: "docker", args: ["ps", "-a", "--format", "{{.Names}}\t{{.Ports}}\t{{.Labels}}"], destructive: false };
				const step = await runStep(doRun, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the port list is unavailable: ${short(why)}`, 'eval-docker {"op": "port", "args": {"port": 8080}}');
				}
				const rows = step.result.stdout
					.split("\n")
					.filter((line) => line.trim().length > 0)
					.map((line) => {
						const parts = line.split("\t");
						return { name: parts[0] ?? "", ports: d.publishedPorts(parts[1] ?? ""), session: d.labelSession(parts.slice(2).join("\t")) };
					});
				if (free) {
					const picked = d.freePort(rows.flatMap((row) => row.ports));
					if (picked < 0) {
						return refused("HOST", "no free port in 30000-40000", 'eval-docker {"op": "port", "args": {"free": true}}');
					}
					return jsonResult({ port: picked, state: "free" }, step.result.stdout);
				}
				const owner = rows.find((row) => row.ports.includes(portNum));
				if (owner === undefined) return jsonResult({ port: portNum, state: "free" }, step.result.stdout);
				if (owner.session !== sessionId) {
					return refused(
						"POLICY",
						`port ${portNum} is published by ${owner.name}, which does not belong to this session`,
						`eval-docker {"op": "port", "args": {"port": ${portNum}, "task": "<quote from the owner's request that requires it>"}}`,
					);
				}
				return jsonResult({ port: portNum, container: owner.name }, step.result.stdout);
			}
			case "cleanup": {
				const done = await cleanupSession(sessionId, doRun);
				if (!done.ok) return refused("HOST", done.message, 'eval-docker {"op": "cleanup"}');
				return jsonResult({ removed: done.removed }, done.raw);
			}
			case "df": {
				const step = await runStep(doRun, d.dfList(sessionId));
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the disk usage is unavailable: ${short(why)}`, 'eval-docker {"op": "df"}');
				}
				const containers = step.result.stdout
					.split("\n")
					.filter((line) => line.trim().length > 0)
					.map((line) => {
						const cut = line.indexOf("\t");
						return { name: cut === -1 ? line : line.slice(0, cut), size: cut === -1 ? "" : line.slice(cut + 1).trim() };
					});
				const sandbox = ensureSandbox(sessionId);
				return jsonResult({ containers, ramBytes: dirSize(sandbox.root), diskBytes: dirSize(sandbox.disk) }, step.result.stdout);
			}
			case "prune": {
				const task = str(a.task);
				const op = d.pruneOwn(sessionId, task.length > 0 ? task : undefined);
				const step = await runStep(doRun, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the cleanup failed: ${short(why)}`, task.length > 0 ? `eval-docker {"op": "prune", "args": {"task": "${task}"}}` : 'eval-docker {"op": "prune"}');
				}
				return text(task.length > 0 ? `${op.note}\n${show(step.result)}` : show(step.result));
			}
			case "stop":
				return await targetOp(
					sessionId,
					"stop",
					{
						container: str(a.container),
						timeoutSec: a.timeoutSec === undefined ? undefined : num(a.timeoutSec, 10),
						force: a.force === true,
						task: a.task === undefined ? undefined : str(a.task),
					},
					(p) => d.stop(p),
					docker,
					quoted,
				);
			case "rm":
				return await targetOp(
					sessionId,
					"rm",
					{
						container: str(a.container),
						force: a.force === true,
						volumes: a.volumes === true,
						task: a.task === undefined ? undefined : str(a.task),
					},
					(p) => d.remove(p),
					docker,
					quoted,
				);
			case "compose-up": {
				const name = str(a.name);
				const specPath = str(a.specPath);
				const composePath = str(a.composePath);
				if (name.length === 0 || specPath.length === 0 || composePath.length === 0) {
					return refused("ARGS", '"name", "specPath" and "composePath" are required', 'eval-docker {"op": "compose-up", "args": {"name": "demo", "specPath": "/path/to/spec.json", "composePath": "/path/to/docker-compose.yml"}}');
				}
				const project = d.projectName(sessionId, name);
				const up = await runStep(doRun, d.composeUpCheck(project));
				if (up.error === undefined && up.result.code === 0 && up.result.stdout.trim().length > 0) {
					return jsonResult({ already: true, project }, up.result.stdout);
				}
				const services = stringList(a.services);
				const steps = d.composeUp(sessionId, {
					name,
					specPath,
					composePath,
					build: a.build === true,
					services: services === undefined || services.length > 0 ? services : undefined,
				});
				const parts: string[] = [];
				for (let i = 0; i < steps.length; i += 1) {
					const step = await runStep(doRun, steps[i]);
					if (step.error !== undefined || step.result.code !== 0) {
						const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
						return refused("HOST", `step ${i + 1} of ${steps.length} failed: ${short(why)}`, `eval-docker {"op": "compose-up", "args": {"name": "${name}", "specPath": "${specPath}", "composePath": "${composePath}"}}`);
					}
					if (i === 0) {
						try {
							mkdirSync(dirname(composePath), { recursive: true });
							const generated = d.injectComposeLogLimits(step.result.stdout);
							writeFileSync(composePath, generated);
							step.result.stdout = generated;
						} catch (error) {
							const why = error instanceof Error ? error.message : String(error);
							return refused("HOST", `the compose file was not written to ${composePath}: ${short(why)}`, `eval-docker {"op": "compose-up", "args": {"name": "${name}", "specPath": "${specPath}", "composePath": "${composePath}"}}`);
						}
						parts.push(`compose file written: ${composePath} (${step.result.stdout.length} bytes)`);
					} else {
						parts.push(show(step.result));
					}
				}
				return text(tail(parts.join("\n")).body);
			}
			case "compose-down": {
				const name = str(a.name);
				const project = str(a.project);
				const task = str(a.task);
				if (name.length === 0 && project.length === 0) {
					return refused("ARGS", '"name" is required', 'eval-docker {"op": "compose-down", "args": {"name": "demo"}}');
				}
				if (project.length > 0 && task.length === 0) {
					return refused(
						"POLICY",
						'a compose project of another session requires "task"',
						`eval-docker {"op": "compose-down", "args": {"project": "${project}", "task": "<quote from the owner's request that requires it>"}}`,
					);
				}
				const op = d.composeDown(sessionId, {
					name: name.length > 0 ? name : undefined,
					project: project.length > 0 ? project : undefined,
					volumes: a.volumes === true,
					task: task.length > 0 ? task : undefined,
				});
				const step = await runStep(doRun, op);
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the stack was not stopped: ${short(why)}`, name.length > 0 ? `eval-docker {"op": "compose-down", "args": {"name": "${name}"}}` : `eval-docker {"op": "compose-down", "args": {"project": "${project}", "task": "${task}"}}`);
				}
				return text(task.length > 0 ? `${op.note}\n${show(step.result)}` : show(step.result));
			}
			case "raw": {
				// The arguments are the array under "args" itself; a model may also nest them under "args".
				const args = stringList(Array.isArray(params.args) ? params.args : a.args);
				if (args === undefined || args.length === 0) return refused("ARGS", "raw needs the docker arguments without the word docker", 'eval-docker {"op": "raw", "args": ["images"]}');
				const words = args.filter((word) => !word.startsWith("-"));
				const head = words[0] ?? "";
				const group = head === "system" || head === "container" ? words[1] : undefined;
				const op = OWNED[head] ?? (group === undefined ? undefined : OWNED[group]);
				if (op !== undefined) return refused("ARGS", `${group !== undefined && OWNED[head] === undefined ? `${head} ${group}` : head} is the work of op ${op}`, `eval-docker {"op": "${op}"}`);
				const task = str(params.task ?? a.task);
				const deletes = d.DELETING.test(args.join(" "));
				const call = `eval-docker -j '${JSON.stringify({ op: "raw", args, ...(deletes ? { task: task.length > 0 ? task : d.TASK_QUOTE } : {}) })}'`;
				if (deletes && task.length === 0) return refused("POLICY", 'this docker call deletes or stops a resource; quote the owner task in "task"', call);
				const step = await runStep(doRun, { tool: "docker", args, destructive: deletes }, { timeoutMs: RAW_TIMEOUT_MS });
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `the docker call failed: ${short(why)}`, call);
				}
				return text(`${task.length > 0 ? `at the owner's request: "${task}"\n` : ""}${show(step.result)}`);
			}
			case "compose": {
				const cmd = stringList(a.cmd ?? a.args);
				const dir = str(a.dir) || ctx.cwd;
				// Compose options such as -p may come before the command.
				const word = cmd?.find((token) => /^[a-z]+$/.test(token)) ?? "";
				if (cmd === undefined || word.length === 0) return refused("ARGS", "a compose command is required: up, down, build, logs, ps", 'eval-docker {"op": "compose", "args": {"dir": "<project directory>", "cmd": ["up", "-d"]}}');
				// A stack without a project name becomes a project of the session, so that the shutdown finds it.
				const named = cmd.findIndex((token) => token === "-p" || token === "--project-name" || token.startsWith("--project-name="));
				const given = named >= 0 ? (cmd[named]!.startsWith("--project-name=") ? cmd[named]!.slice(15) : cmd[named + 1] ?? "") : str(a.project);
				const project = given.length > 0 ? given : d.projectName(sessionId, basename(dir));
				const task = str(params.task ?? a.task);
				const down = d.STACK_DOWN.test(word);
				const call = `eval-docker -j '${JSON.stringify({ op: "compose", args: { dir, cmd, ...(task.length > 0 ? { task } : down ? { task: d.TASK_QUOTE } : {}) } })}'`;
				const own = project.startsWith(`povodok-${sessionId.slice(0, 8)}-`);
				if (down && !own && task.length === 0) return refused("POLICY", `compose project ${project} does not belong to this session`, call);
				const step = await runStep(doRun, { tool: "compose", args: named >= 0 ? ["compose", ...cmd] : ["compose", "-p", project, ...cmd], destructive: down }, { cwd: dir, timeoutMs: COMPOSE_TIMEOUT_MS });
				if (step.error !== undefined || step.result.code !== 0) {
					const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
					return refused("HOST", `compose ${word} failed: ${short(why)}`, call);
				}
				return text(`${task.length > 0 && !own ? `at the owner's request: "${task}"\n` : ""}${show(step.result)}`);
			}
			default:
				return refused(
					"ARGS",
					`unknown operation "${opName}"; valid: ${OPS.join(", ")}`,
					HINT_PS,
				);
		}
	} catch (error) {
		return refused("INTERNAL", `operation ${opName} was interrupted: ${short(error instanceof Error ? error.message : String(error))}`, HINT_PS);
	}
}

/**
 * One cleanup pass over the session: every compose stack of the session goes
 * down, then the remaining standalone containers are removed. Never throws;
 * failures come back as { ok: false, message }.
 */
export async function cleanupSession(
	sessionId: string,
	run: Runner,
): Promise<{ ok: true; removed: number; raw: string } | { ok: false; removed: number; message: string }> {
	const step = await runStep(run, d.cleanupList(sessionId));
	if (step.error !== undefined || step.result.code !== 0) {
		const why = (step.error ?? step.result.stderr.trim()) || step.result.stdout.trim() || `code=${step.result.code}`;
		return { ok: false, removed: 0, message: `the cleanup list is unavailable: ${short(why)}` };
	}
	const containers = step.result.stdout
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => {
			const parts = line.split("\t");
			return { name: parts[0] ?? "", project: (parts[1] ?? "").trim() };
		});
	const projects = [...new Set(containers.map((c) => c.project).filter((project) => project.length > 0))];
	for (const project of projects) {
		const down = await runStep(run, d.composeDown(sessionId, { project }));
		if (down.error !== undefined || down.result.code !== 0) {
			const why = (down.error ?? down.result.stderr.trim()) || down.result.stdout.trim() || `code=${down.result.code}`;
			return { ok: false, removed: 0, message: `the stack ${project} was not stopped: ${short(why)}` };
		}
	}
	for (const container of containers.filter((c) => c.project.length === 0)) {
		const done = await runStep(run, { tool: "docker", args: ["rm", "-f", container.name], destructive: true });
		if (done.error !== undefined || done.result.code !== 0) {
			const why = (done.error ?? done.result.stderr.trim()) || done.result.stdout.trim() || `code=${done.result.code}`;
			return { ok: false, removed: 0, message: `the container ${container.name} was not removed: ${short(why)}` };
		}
	}
	return { ok: true, removed: containers.length, raw: step.result.stdout };
}

/** Line to the log file named by POVODOK_LOG; silent without it, never throws. */
function logLine(line: string): void {
	const file = process.env["POVODOK_LOG"];
	if (!file) return;
	try {
		appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
	} catch {
		/* logging must never break the shutdown */
	}
}

/** Best-effort shutdown of the session: stacks down, containers gone; never throws. */
async function shutdownSession(sessionId: string, run: Runner, reason: string): Promise<void> {
	if (sessionId.length === 0 || sessionId === "nosession") return;
	try {
		const done = await cleanupSession(sessionId, run);
		logLine(`session_shutdown ${sessionId} (${reason}): ${done.ok ? `removed=${done.removed}` : `failed: ${done.message}`}`);
	} catch (error) {
		logLine(`session_shutdown ${sessionId} (${reason}): failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Registers the eval-docker tool. */
export function register(pi: Api, deps: Deps = {}): void {
	const doRun: Runner = deps.run ?? hostRun;
	// One set per session: the factory runs again for every session, so the words of one owner never leak into another.
	const quoted = new Set<string>();
	// The session id is only known at session_start; shutdown uses the last one seen.
	let sessionId = "nosession";
	pi.on("session_start", (_event, ctx) => {
		sessionId = sessionIdOf(ctx);
	});
	pi.on("session_shutdown", (event) => shutdownSession(sessionId, doRun, event.reason));
	// The arguments are typed as the union they are: a model that sees no type sends a JSON text instead.
	const z = pi.zod;
	const argsSchema = typeof z.record === "function" && typeof z.unknown === "function" ? z.union([z.array(z.string()), z.record(z.string(), z.unknown())]) : z.string();
	pi.registerTool({
		name: "eval-docker",
		label: "eval-docker",
		// The first and the last words of a description are what a long one keeps: the common calls open it, the guard closes it.
		description:
			'One call for every docker command: {"op":"ps"} lists; {"op":"run","args":{"name":"demo","image":"alpine","cmd":["ls"]}} starts; exec runs a command inside; logs reads; stop and rm end a container; raw carries the other commands; compose works on a stack. ' +
			'Stopping or removing what lies outside this session needs "task": the words of the owner that require it.',
		parameters: pi.zod.object({
			op: pi.zod.enum([...OPS]).describe("The operation: ps, run, exec, logs, wait, stop, rm, raw, compose, compose-up, compose-down, port, df, prune, cleanup."),
			args: argsSchema.describe(
				'run: {"name","image","cmd"?:["sh","-c","…"],"ports"?:["8080:80"],"volumes"?:["/host:/container"],"env"?:["K=V"]}; exec: {"container","cmd":["ls"]}; logs, stop, rm, wait: {"container"}; raw: the words after docker, e.g. ["network","ls"]; compose: {"dir":"/project","cmd":["up","-d"]}.',
			),
			task: pi.zod.string().optional().describe("The words of the owner that require a stop or a removal outside this session."),
		}),
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => dockerTool(params, ctx, doRun, { ...deps, quoted }),
	});
}
