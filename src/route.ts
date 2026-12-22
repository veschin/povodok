/**
 * Routing of the command tool: a command that belongs to an owner tool never runs in eval-run.
 * The line is read the way the shell would run it: segments, wrappers, inner shells, a pipe that
 * feeds a segment, a `cd` before it. A command is routed only when every token is understood and
 * the owner tool can express it as it stands; anything else stays in eval-run untouched.
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { splitSegments } from "./defaults";
import { DELETING, TASK_QUOTE } from "./docker";
import { isGuiCommand } from "./policy";

export interface Route {
	tool: "eval-docker" | "eval-net" | "eval-rg" | "eval-scout" | "eval-sandbox" | "eval-headless";
	reason: string;
	call: string;
}

/** Splits a command line on whitespace, keeping quoted parts together and dropping the quotes. */
export function tokenizeLine(line: string): string[] {
	const tokens: string[] = [];
	const pattern = /[^\s"']+|"([^"]*)"|'([^']*)'/g;
	for (const match of line.matchAll(pattern)) tokens.push(match[1] ?? match[2] ?? match[0]);
	return tokens;
}

interface Opt {
	/** "drop" keeps nothing, "bool" sets true, "value" stores the parsed value; a list appends to an array. */
	kind: "drop" | "bool" | "value";
	key?: string;
	list?: boolean;
	parse?: (raw: string) => unknown;
}

const drop = (): Opt => ({ kind: "drop" });
const flag = (key: string): Opt => ({ kind: "bool", key });
const value = (key: string, parse?: (raw: string) => unknown, list = false): Opt => ({ kind: "value", key, parse, list });

/** Options of docker that stand alone; every other unknown option takes the word after it as its value. */
const SWITCHES: Record<string, true> = { "--init": true, "--privileged": true, "--read-only": true, "--no-healthcheck": true, "--oom-kill-disable": true, "--sig-proxy": true, "-P": true, "--help": true };

/**
 * Reads the options at the start of `args` into `out`: long `--name=value`, short bundles like `-it`.
 * Returns the index of the first positional, or null for an option outside `table` or a value it cannot parse.
 * An option outside `table` goes to `extra` with its value when `extra` is given.
 */
function readOptions(args: string[], table: Record<string, Opt>, out: Record<string, unknown>, extra?: string[]): number | null {
	const store = (opt: Opt, parsed: unknown): void => {
		if (opt.list) {
			const list = out[opt.key ?? ""];
			if (Array.isArray(list)) list.push(parsed);
			else out[opt.key ?? ""] = [parsed];
		} else out[opt.key ?? ""] = parsed;
	};
	let i = 0;
	while (i < args.length && args[i]!.startsWith("-")) {
		const token = args[i++]!;
		const known = table[token];
		if (known?.kind === "drop") continue;
		if (known?.kind === "bool") {
			out[known.key ?? ""] = true;
			continue;
		}
		if (known !== undefined) {
			const raw = args[i++];
			if (raw === undefined || (raw.startsWith("-") && raw !== "-")) return null;
			const parsed = known.parse ? known.parse(raw) : raw;
			if (parsed === undefined) return null;
			store(known, parsed);
			continue;
		}
		// A long option with its value inside the token, or a bundle of single-letter options.
		const eq = token.indexOf("=");
		if (token.startsWith("--") && eq > 2) {
			const opt = table[token.slice(0, eq)];
			if (opt?.kind !== "value") {
				if (extra === undefined) return null;
				extra.push(token);
				continue;
			}
			const parsed = opt.parse ? opt.parse(token.slice(eq + 1)) : token.slice(eq + 1);
			if (parsed === undefined) return null;
			store(opt, parsed);
			continue;
		}
		if (!token.startsWith("--") && /^[A-Za-z]{2,}$/.test(token.slice(1)) && [...token.slice(1)].every((letter) => table[`-${letter}`]?.kind !== "value")) {
			for (const letter of token.slice(1)) {
				const opt = table[`-${letter}`];
				if (opt === undefined) return null;
				if (opt.kind === "bool") out[opt.key ?? ""] = true;
			}
			continue;
		}
		if (extra === undefined) return null;
		// The option stays as written; a value follows it unless the option stands alone.
		extra.push(token);
		const next = args[i];
		if (!token.includes("=") && SWITCHES[token] === undefined && next !== undefined && !next.startsWith("-")) {
			extra.push(next);
			i += 1;
		}
		continue;
	}
	return i;
}

/** A copy of `source` with the keys in `keys` order and without the missing ones. */
const pick = (source: Record<string, unknown>, keys: string[]): Record<string, unknown> =>
	Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

const intOf = (raw: string): number | undefined => (/^\d+$/.test(raw) ? Number(raw) : undefined);
const secondsOf = (raw: string): number | undefined => (/^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : undefined);
/** `512m` is 512, `2g` is 2048, a bare number is bytes; anything else cannot be expressed. */
function memoryOf(raw: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)([kmg]?b?)$/i.exec(raw);
	if (!match) return undefined;
	const unit = match[2]!.toLowerCase();
	const number = Number(match[1]);
	return unit.startsWith("k") ? Math.ceil(number / 1024) : unit === "" || unit === "b" ? Math.ceil(number / 1048576) : Math.round(number * (unit.startsWith("g") ? 1024 : 1));
}
/** `8080:80`, `8080:80/tcp` or `127.0.0.1:8080:80`; another address would publish on every interface. */
function portOf(raw: string): { host: number; container: number } | undefined {
	const match = /^(?:(\d+\.\d+\.\d+\.\d+):)?(\d+):(\d+)(?:\/[a-z]+)?$/.exec(raw);
	if (!match || (match[1] !== undefined && match[1] !== "127.0.0.1")) return undefined;
	const port = { host: Number(match[2]), container: Number(match[3]) };
	return port.host > 0 && port.host < 65536 && port.container > 0 && port.container < 65536 ? port : undefined;
}
/** `-e A=1` is a pair; `-e A` passes a variable through, which the tool cannot express. */
function envOf(raw: string): [string, string] | undefined {
	const at = raw.indexOf("=");
	return at < 1 ? undefined : [raw.slice(0, at), raw.slice(at + 1)];
}
const jsonOf = (raw: string): string | undefined => {
	if (raw.startsWith("@")) return undefined;
	try {
		JSON.parse(raw);
		return raw;
	} catch {
		return undefined;
	}
};
const colorOf = (allowed: string[]) => (raw: string): string | undefined => (allowed.includes(raw) ? raw : undefined);

const route = (tool: Route["tool"], reason: string, params: Record<string, unknown>): Route | null => {
	const json = JSON.stringify(params);
	// The call is quoted with single quotes for the shell; one inside a value would split the word.
	return json.includes("'") ? null : { tool, reason, call: `${tool} -j '${json}'` };
};

const DOCKER = "docker belongs to eval-docker; the command was not run";
const DOCKER_MANY = "docker belongs to eval-docker; one container per call; the command was not run";
const DOCKER_FORM = "docker belongs to eval-docker; a loop or a substitution needs one call per container, the value in place of <value>; the command was not run";
/** The part of a word the shell fills in: a variable, a substitution or a backtick string. */
const SHELL_PART = /\$\{[^}]*\}|\$\([^()]*\)|\$\w+|`[^`]*`/g;
const SHELL_LEFT = /[$`]/;
const PLACEHOLDER = "<value>";
const SCOUT = "the host is inspected by eval-scout; the command was not run";
const SANDBOX = "temporary files live in the workspace of eval-sandbox; the command was not run";
const HEADLESS = "graphical programs run through eval-headless; the command was not run";
const NET = "network requests belong to eval-net; the command was not run";
const SEARCH = "search belongs to eval-rg; the command was not run";

const RUN: Record<string, Opt> = {
	"-d": flag("detach"),
	"--detach": flag("detach"),
	"--rm": flag("rm"),
	"--name": value("name"),
	"-e": value("env", envOf, true),
	"--env": value("env", envOf, true),
	"-p": value("ports", portOf, true),
	"--publish": value("ports", portOf, true),
	"--cpus": value("cpus", secondsOf),
	"-m": value("memoryMb", memoryOf),
	"--memory": value("memoryMb", memoryOf),
	"--pids-limit": value("pids", intOf),
	"-w": value("workdir"),
	"--workdir": value("workdir"),
	"-v": value("volumes", undefined, true),
	"--volume": value("volumes", undefined, true),
	"-i": drop(),
	"--interactive": drop(),
	"-t": drop(),
	"--tty": drop(),
	"-it": drop(),
};
const EXEC: Record<string, Opt> = { "-i": drop(), "--interactive": drop(), "-t": drop(), "--tty": drop(), "-it": drop(), "-u": value("user"), "--user": value("user") };
const LOGS: Record<string, Opt> = { "--tail": value("tail", intOf), "-n": value("tail", intOf), "--since": value("since"), "--until": value("until"), "-f": drop(), "--follow": drop(), "--timestamps": drop(), "--details": drop() };
const STOP: Record<string, Opt> = { "-t": value("timeoutSec", intOf), "--time": value("timeoutSec", intOf), "--timeout": value("timeoutSec", intOf) };
const RM: Record<string, Opt> = { "-f": flag("force"), "--force": flag("force"), "-v": flag("volumes"), "--volumes": flag("volumes") };
/** `docker ps` answers with every column of every container whatever these ask for; a filter is left to the model. */
const PS_FLAGS: Record<string, Opt> = {
	"-a": drop(),
	"--all": drop(),
	"-q": drop(),
	"--quiet": drop(),
	"--no-trunc": drop(),
	"-s": drop(),
	"--size": drop(),
	"--format": value("format"),
	"--filter": value("filter"),
	"-n": value("last"),
	"--last": value("last"),
};
const PRUNE_FLAGS: Record<string, Opt> = { "-f": drop(), "--force": drop(), "-a": drop(), "--all": drop(), "--volumes": drop() };
/** Columns of a `docker ps --format` template and the fields of the list the tool answers with. */
const PS_COLUMNS: Record<string, string> = { Names: "names", Image: "image", Status: "status", Ports: "ports", Labels: "labels" };

/** Every docker command the operations do not translate: op raw carries the arguments as they stand. */
function rawRoute(args: string[]): Route | null {
	const deletes = DELETING.test(args.join(" "));
	return route("eval-docker", deletes ? `${DOCKER}; a call that deletes or stops a resource quotes the owner task` : DOCKER, { op: "raw", args, ...(deletes ? { task: TASK_QUOTE } : {}) });
}

/** The commands of one container: options, then the first name; more names ask for one call each. */
function namedCall(sub: string, rest: string[], table: Record<string, Opt>, order: string[]): Route | null {
	const out: Record<string, unknown> = {};
	const at = readOptions(rest, table, out);
	if (at === null || at >= rest.length) return null;
	return route("eval-docker", at < rest.length - 1 ? DOCKER_MANY : DOCKER, { op: sub, args: { container: rest[at], ...pick(out, order) } });
}

function dockerRoute(args: string[], dir: string): Route | null {
	const sub = args[0];
	const rest = args.slice(1);
	// A compose file is a stack of the session; eval-docker names the project and guards the stop.
	if (sub === "compose") return route("eval-docker", DOCKER, { op: "compose", args: { dir, cmd: rest } });
	// `docker ps` answers with the columns its format asks for, or with every column.
	if (sub === "ps") {
		const out: Record<string, unknown> = {};
		if (readOptions(rest, PS_FLAGS, out) !== rest.length) return rawRoute([sub, ...rest]);
		const fields = [...new Set([...String(out.format ?? "").matchAll(/\{\{\.(\w+)\}\}/g)].flatMap((match) => PS_COLUMNS[match[1] ?? ""] ?? []))];
		return route("eval-docker", DOCKER, fields.length > 0 ? { op: "ps", args: { fields } } : { op: "ps" });
	}
	if (sub === "system" && rest[0] === "df" && rest.length === 1) return route("eval-docker", DOCKER, { op: "df" });
	// prune removes the stopped containers of the session; the rest needs the owner's task in the tool.
	if ((sub === "system" || sub === "container") && rest[0] === "prune" && readOptions(rest.slice(1), PRUNE_FLAGS, {}) === rest.length - 1) return route("eval-docker", DOCKER, { op: "prune" });
	if (sub === "exec") {
		const out: Record<string, unknown> = {};
		const extra: string[] = [];
		const at = readOptions(rest, EXEC, out, extra);
		return at === null || at >= rest.length - 1 ? rawRoute([sub, ...rest]) : route("eval-docker", DOCKER, { op: "exec", args: { container: rest[at], cmd: rest.slice(at + 1), ...pick({ ...out, extra: extra.length > 0 ? extra : undefined }, ["user", "extra"]) } });
	}
	if (sub === "logs") return namedCall("logs", rest, LOGS, ["tail", "since"]) ?? rawRoute([sub, ...rest]);
	if (sub === "stop") return namedCall("stop", rest, STOP, ["timeoutSec"]) ?? rawRoute([sub, ...rest]);
	if (sub === "rm") return namedCall("rm", rest, RM, ["force", "volumes"]) ?? rawRoute([sub, ...rest]);
	if (sub !== "run") return rawRoute([sub, ...rest]);
	const out: Record<string, unknown> = {};
	const extra: string[] = [];
	const at = readOptions(rest, RUN, out, extra);
	if (at === null || at >= rest.length) return rawRoute([sub, ...rest]);
	const image = rest[at]!;
	// An unnamed container gets the name of its image, so that the session can find and remove it.
	const name = typeof out.name === "string" ? out.name : image.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
	const env = Array.isArray(out.env) ? Object.fromEntries(out.env as Array<[string, string]>) : undefined;
	const cmd = rest.slice(at + 1);
	return route("eval-docker", DOCKER, {
		op: "run",
		args: { name, image, ...(cmd.length > 0 ? { cmd } : {}), ...pick({ ...out, env, extra: extra.length > 0 ? extra : undefined }, ["detach", "rm", "cpus", "memoryMb", "pids", "env", "ports", "volumes", "workdir", "extra"]) },
	});
}

const CURL: Record<string, Opt> = {
	"-s": drop(),
	"--silent": drop(),
	"-S": drop(),
	"--show-error": drop(),
	"-L": drop(),
	"--location": drop(),
	"-f": drop(),
	"--fail": drop(),
	"--compressed": drop(),
	"-X": value("method"),
	"--request": value("method"),
	"-H": value("header", undefined, true),
	"--header": value("header", undefined, true),
	"-d": value("json", jsonOf),
	"--data": value("json", jsonOf),
	"--data-raw": value("json", jsonOf),
	"--data-binary": value("json", jsonOf),
	"--json": value("json", jsonOf),
	"-m": value("read_s", secondsOf),
	"--max-time": value("read_s", secondsOf),
	"--connect-timeout": value("connect_s", secondsOf),
	"--retry": value("retries", intOf),
	"-o": value("output"),
	"--output": value("output"),
	"-w": value("writeout"),
	"--write-out": value("writeout"),
	"-I": flag("head"),
	"--head": flag("head"),
};
const WGET: Record<string, Opt> = { "-q": drop(), "--quiet": drop(), "-O": value("output"), "--output-document": value("output") };

function curlRoute(args: string[]): Route | null {
	const out: Record<string, unknown> = {};
	const at = readOptions(args, CURL, out);
	const url = at === null ? undefined : args[at];
	if (url === undefined || at !== args.length - 1 || !/^https?:\/\/./.test(url)) return null;
	if (out.output !== undefined) {
		// `curl -o /dev/null -w '%{http_code}' URL` asks for the status alone.
		if (out.output !== "/dev/null" || typeof out.writeout !== "string" || !/^%\{http_code\}(\\n|\s)*$/.test(out.writeout)) return null;
		return route("eval-net", NET, { url, probe: true });
	}
	const method = typeof out.method === "string" ? out.method.toUpperCase() : out.json !== undefined ? "POST" : out.head === true ? "HEAD" : undefined;
	// The tool names the JSON content type itself; a second header would be sent twice.
	const headers = Array.isArray(out.header) ? (out.header as string[]).filter((header) => out.json === undefined || !/^content-type:\s*application\/json$/i.test(header)) : [];
	return route("eval-net", NET, {
		url,
		...pick({ ...out, method, header: headers.length > 0 ? headers.join("\n") : undefined }, ["method", "json", "header", "connect_s", "read_s", "retries"]),
	});
}

function wgetRoute(args: string[]): Route | null {
	// `-qO-` is `-q -O -`: print the document to standard output.
	const rest = args.flatMap((token) => (token === "-qO-" ? ["-q", "-O", "-"] : token === "-O-" ? ["-O", "-"] : [token]));
	const out: Record<string, unknown> = {};
	const at = readOptions(rest, WGET, out);
	const url = at === null ? undefined : rest[at];
	return url === undefined || at !== rest.length - 1 || out.output !== "-" || !/^https?:\/\/./.test(url) ? null : route("eval-net", NET, { url, full: true });
}

const AROUND = { "-C": value("around", intOf), "--context": value("around", intOf) };
const MAX_COUNT = { "-m": value("per_file", intOf), "--max-count": value("per_file", intOf) };
const RG: Record<string, Opt> = {
	"-i": flag("insensitive"),
	"--ignore-case": flag("insensitive"),
	"-s": flag("case"),
	"--case-sensitive": flag("case"),
	"-S": drop(),
	"--smart-case": drop(),
	"-F": flag("fixed"),
	"--fixed-strings": flag("fixed"),
	"-e": value("patterns", undefined, true),
	"--regexp": value("patterns", undefined, true),
	"-g": value("glob", undefined, true),
	"--glob": value("glob", undefined, true),
	"-c": flag("count_only"),
	"--count": flag("count_only"),
	"-n": drop(),
	"--line-number": drop(),
	"--no-heading": drop(),
	"--color": value("color", colorOf(["never", "always"])),
	...AROUND,
	...MAX_COUNT,
};
const GREP: Record<string, Opt> = {
	"-r": flag("recursive"),
	"-R": flag("recursive"),
	"--recursive": flag("recursive"),
	"-i": flag("insensitive"),
	"--ignore-case": flag("insensitive"),
	"-s": drop(),
	"--no-messages": drop(),
	"-n": drop(),
	"--line-number": drop(),
	"-H": drop(),
	"--with-filename": drop(),
	"-c": flag("count_only"),
	"--count": flag("count_only"),
	"-F": flag("fixed"),
	"--fixed-strings": flag("fixed"),
	"-E": drop(),
	"--extended-regexp": drop(),
	"-G": drop(),
	"--basic-regexp": drop(),
	"-e": value("patterns", undefined, true),
	"--regexp": value("patterns", undefined, true),
	"--include": value("glob", undefined, true),
	"--exclude": value("glob", (raw: string) => `!${raw}`, true),
	"--color": value("color", colorOf(["never", "always", "auto"])),
	...AROUND,
	...MAX_COUNT,
};
const AG: Record<string, Opt> = { "-i": flag("insensitive"), "--ignore-case": flag("insensitive"), "-s": flag("case"), "--case-sensitive": flag("case") };

/** The search root: `~` and relative paths resolve against the working directory; `/` and the home directory are too broad for the tool. */
function rootOf(token: string | undefined, dir: string): string | null {
	if (token === undefined) return dir;
	const base = token === "~" ? homedir() : token.startsWith("~/") ? `${homedir()}/${token.slice(2)}` : resolve(dir, token);
	return base === "/" || base === homedir() ? null : base;
}

function searchRoute(head: string, args: string[], dir: string): Route | null {
	const out: Record<string, unknown> = {};
	const at = readOptions(args, head === "rg" ? RG : head === "grep" ? GREP : AG, out);
	if (at === null) return null;
	const fixed = out.fixed === true;
	if (out.color !== undefined) delete out.color;
	if (head === "grep" && out.recursive !== true) return null;
	const given = Array.isArray(out.patterns) ? (out.patterns as string[]) : [];
	const positional = args.slice(at);
	if (given.length === 0 ? positional.length < 1 || positional.length > 2 : positional.length > 1) return null;
	const patterns = given.length > 0 ? given : [positional[0]!];
	// Smart case is insensitive for a lowercase pattern only; an explicit `-i` on a mixed-case pattern is another search.
	const insensitive = out.insensitive === true;
	if (insensitive && patterns.some((pattern) => /[A-Z]/.test(pattern))) return null;
	const root = rootOf(positional[given.length > 0 ? 0 : 1], dir);
	if (root === null) return null;
	delete out.insensitive;
	delete out.fixed;
	// grep is case-sensitive by default and rg searches regular expressions; the tool defaults the other way round.
	if (head === "grep" && out.case === undefined && !insensitive) out.case = true;
	if (!fixed) out.fixed = false;
	const list = (key: string): unknown => (Array.isArray(out[key]) && (out[key] as unknown[]).length === 1 ? (out[key] as unknown[])[0] : out[key]);
	return route("eval-rg", SEARCH, { ...(patterns.length > 1 ? { patterns } : { pattern: patterns[0] }), root, ...pick({ ...out, glob: list("glob"), patterns: undefined }, ["case", "count_only", "around", "per_file", "glob", "fixed"]) });
}

/** Wrappers that do not change the command the line really runs. */
const WRAPPERS: Record<string, true> = { sudo: true, env: true, nohup: true, exec: true, command: true, nice: true, timeout: true, setsid: true, time: true, stdbuf: true, xargs: true };
/** Options of xargs that take their value in the next word. */
const XARGS_VALUE: Record<string, true> = { "-I": true, "-n": true, "-P": true, "-L": true, "-s": true, "-d": true, "-E": true, "-a": true, "--replace": true, "--max-args": true, "--max-procs": true, "--max-lines": true, "--arg-file": true };
/** Words a loop, a condition or a group starts a command with: the command follows them. */
const LEADS: Record<string, true> = { if: true, elif: true, do: true, then: true, else: true, "!": true, "{": true, "[": true };
/** Options of the wrappers that take their value in the next word. */
const WRAPPER_VALUE: Record<string, true> = { "-u": true, "-g": true, "-C": true, "-D": true, "-r": true, "-t": true, "-T": true, "-U": true, "-p": true, "-a": true, "-h": true, "-s": true, "-k": true, "-n": true, "-N": true, "-o": true, "-e": true, "--signal": true, "--kill-after": true, "--adjustment": true, "-S": true, "--dir": true };
/** Shells whose `-c` argument is the command that really runs. */
const SHELLS: Record<string, true> = { sh: true, bash: true, zsh: true, dash: true, ksh: true };

/** The command behind assignments and wrappers; null when the line names none. */
function effective(tokens: string[]): string[] {
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			i += 1;
		} else if (LEADS[token] === true) {
			i += 1;
		} else if (WRAPPERS[token] === true) {
			i += 1;
			if (token === "sudo") while (WRAPPER_VALUE[tokens[i] ?? ""] === true) i += 2;
			if (token === "xargs") {
				while (XARGS_VALUE[tokens[i] ?? ""] === true) i += 2;
			}
			while (tokens[i]?.startsWith("-")) i += 1;
			// timeout names the command after its duration.
			if (token === "timeout" && tokens[i] !== undefined && !tokens[i]!.startsWith("-")) i += 1;
		} else break;
	}
	return tokens.slice(i);
}

/** True when the shell would rewrite the line before running it: variables, substitution, redirection, braces or globs outside quotes. */
function expands(line: string): boolean {
	let quote = "";
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i]!;
		if (quote !== "") {
			if (ch === quote) quote = "";
			// Inside double quotes the shell still fills a variable, a substitution and a backtick string.
			else if (quote === '"' && (ch === "$" || ch === "`")) return true;
			else if (ch === "\\" && quote === '"' && line[i + 1] === quote) i += 1;
			continue;
		}
		if (ch === "\\" && line[i + 1] !== undefined) i += 1;
		else if (ch === '"' || ch === "'") quote = ch;
		else if ("$`<>*?[{]}".includes(ch)) return true;
	}
	return false;
}

/** File redirections that change nothing for a tool: `2>/dev/null`, `2>&1`, `&>/dev/null`. */
const NOISE_REDIRECT = /\d?>&\d|&?>>\s*\/dev\/null|\d?>\s*\/dev\/null/g;

/**
 * The owner tool of the first command of `command` that belongs to one, with the call that replaces it;
 * null when every command is free work for eval-run. `cwd` is the working directory of the call.
 */
/** Commands that ask what the host has; the answer of eval-scout covers cores, memory and load. */
const HOST: Record<string, true> = { nproc: true, free: true, uptime: true, lscpu: true };
/** A redirection: the operator and its target leave the command, the tool answers with its own output. */
const REDIRECTION = /^(?:\d*|&)(?:>>|>|<)$/;
/** Hides the brackets of a substitution from the segment splitter, so that `$(...)` and `${...}` stay inside one word. */
function protect(line: string): string {
	let kept = line;
	for (let round = 0; round < 3; round += 1) {
		const next = kept.replace(/\$\(([^()]*)\)/g, (_match, inner: string) => `$\u0001${inner.replaceAll(" ", "\u0005")}\u0002`).replace(/\$\{([^{}]*)\}/g, (_match, inner: string) => `$\u0003${inner.replaceAll(" ", "\u0005")}\u0004`);
		if (next === kept) break;
		kept = next;
	}
	return kept;
}
const restore = (token: string): string => token.replaceAll("\u0001", "(").replaceAll("\u0002", ")").replaceAll("\u0003", "{").replaceAll("\u0004", "}").replaceAll("\u0005", " ");

export function routeOf(command: string, cwd: string, sessionId = "nosession"): Route | null {
	const line = protect(command.replace(NOISE_REDIRECT, " "));
	// A line the shell would rewrite stays free work; docker work on it is routed with the words as they stand.
	const rewritten = expands(line);
	let dir: string | null = cwd;
	let at = 0;
	for (const text of splitSegments(line)) {
		const start = line.indexOf(text, at);
		// A pipe feeds the standard input of this segment: its result depends on what flows in.
		const piped = line.slice(at, start).replace(/\|\|/g, "").includes("|");
		at = start + text.length;
		const tokens = effective(tokenizeLine(text)).map(restore);
		if (tokens.length === 0 || dir === null) continue;
		const docker = tokens[0] === "docker" || tokens[0] === "docker-compose";
		// A pipe feeds the standard input of this segment: its result depends on what flows in.
		// Docker work is refused all the same; a refusal runs nothing and names the arguments to give.
		if (piped && !docker) continue;
		if (tokens[0] === "cd") {
			dir = tokens.length === 2 && tokens[1] !== "-" ? resolve(dir, tokens[1] === "~" || tokens[1]!.startsWith("~/") ? `${homedir()}${tokens[1]!.slice(1)}` : tokens[1]!) : null;
			continue;
		}
		const head = tokens[0]!;
		const rest = tokens.slice(1);
		if (SHELLS[head] === true) {
			const flag = rest.findIndex((token) => /^-[A-Za-z]*c[A-Za-z]*$/.test(token));
			return flag < 0 ? null : routeOf(rest[flag + 1] ?? "", dir, sessionId);
		}
		if (docker) {
			const words = rest.filter((token, i) => !REDIRECTION.test(token) && !REDIRECTION.test(rest[i - 1] ?? ""));
			// A word the shell would fill stands as a placeholder: the call is a form for one container.
			const substituted = rewritten && words.some((word) => SHELL_LEFT.test(word));
			const stood = substituted
				? words.map((word) => {
						const filled = word.replace(SHELL_PART, PLACEHOLDER);
						return SHELL_LEFT.test(filled) ? PLACEHOLDER : filled;
					})
				: words;
			const found = head === "docker-compose" ? route("eval-docker", DOCKER, { op: "compose", args: { dir, cmd: stood } }) : dockerRoute(stood, dir);
			if (found === null) continue;
			return substituted ? { ...found, reason: DOCKER_FORM } : found;
		}
		if (rewritten) continue;
		if (HOST[head] === true) return route("eval-scout", SCOUT, {});
		if (head === "mktemp") return route("eval-sandbox", SANDBOX, {});
		if (isGuiCommand(text)) return route("eval-headless", HEADLESS, { command: text });
		const found = head === "curl" ? curlRoute(rest) : head === "wget" ? wgetRoute(rest) : head === "rg" || head === "grep" || head === "ag" ? searchRoute(head, rest, dir) : null;
		if (found !== null) return found;
	}
	return null;
}
