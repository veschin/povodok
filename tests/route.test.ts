/** Tests for the router: a command that belongs to an owner tool leaves eval-run with that tool's ready call. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { register as registerDocker } from "../extension/tools/docker";
import { register as registerNet } from "../extension/tools/net";
import { register as registerRg } from "../extension/tools/rg";
import { routeOf } from "../src/route";
import type { Api, RunResult, Runner, Schema, ToolDefinition } from "../extension/runtime";

const SESSION = "sess-1234-abcd";
const cwd = "/tmp/work";

/** The ready call of a command, or null when the command stays in eval-run. */
const call = (command: string): string | null => routeOf(command, cwd, SESSION)?.call ?? null;

describe("docker", () => {
	test("every docker command eval-docker owns is refused with its call", () => {
		expect(call("docker ps")).toBe(`eval-docker -j '{"op":"ps"}'`);
		expect(call("docker ps -a --no-trunc")).toBe(`eval-docker -j '{"op":"ps"}'`);
		expect(call("docker ps -a --format '{{.Names}}' --filter name=web -n 3")).toBe(`eval-docker -j '{"op":"ps"}'`);
		expect(call("docker system df")).toBe(`eval-docker -j '{"op":"df"}'`);
		expect(call("docker system prune -af")).toBe(`eval-docker -j '{"op":"prune"}'`);
		expect(call("docker exec -it web sh")).toBe(`eval-docker -j '{"op":"exec","args":{"container":"web","cmd":["sh"]}}'`);
		expect(call("docker exec -u root web cat /etc/os-release")).toBe(`eval-docker -j '{"op":"exec","args":{"container":"web","cmd":["cat","/etc/os-release"],"user":"root"}}'`);
		expect(call("docker logs --tail 20 web")).toBe(`eval-docker -j '{"op":"logs","args":{"container":"web","tail":20}}'`);
		expect(call("docker stop -t 5 web")).toBe(`eval-docker -j '{"op":"stop","args":{"container":"web","timeoutSec":5}}'`);
		expect(call("docker rm -f -v web")).toBe(`eval-docker -j '{"op":"rm","args":{"container":"web","force":true,"volumes":true}}'`);
	});

	test("docker run carries the options eval-docker knows and names an unnamed container", () => {
		expect(call("docker run --rm -v /tmp/work:/src -w /src -e A=1 -p 8080:80 --cpus 1.5 --memory 256m alpine:3.20 sh -c 'cat /src/a'")).toBe(
			`eval-docker -j '{"op":"run","args":{"name":"alpine-3-20","image":"alpine:3.20","cmd":["sh","-c","cat /src/a"],"rm":true,"cpus":1.5,"memoryMb":256,"env":{"A":"1"},"ports":[{"host":8080,"container":80}],"volumes":["/tmp/work:/src"],"workdir":"/src"}}'`,
		);
		expect(call("docker run -d --name web -p 127.0.0.1:8080:80/tcp nginx")).toBe(`eval-docker -j '{"op":"run","args":{"name":"web","image":"nginx","detach":true,"ports":[{"host":8080,"container":80}]}}'`);
	});

	test("a docker command eval-docker cannot express stays in eval-run", () => {
		for (const command of [
			"docker run --network host alpine",
			"docker run -u root alpine",
			"docker compose up -d",
			"docker build -t x .",
			"docker logs -f web",
			"docker exec web",
			"docker run -p 8080-8090:80 alpine",
			"docker run -p 0.0.0.0:8080:80 alpine",
			"docker run -e MISSING alpine",
			"podman ps",
			"docker ps > out.txt",
		]) {
			expect(call(command)).toBeNull();
		}
	});
});

describe("network", () => {
	test("curl and wget go to eval-net with the request translated", () => {
		expect(call("curl -s https://example.com")).toBe(`eval-net -j '{"url":"https://example.com"}'`);
		expect(call("curl -sS -L --max-time 10 https://example.com/a")).toBe(`eval-net -j '{"url":"https://example.com/a","read_s":10}'`);
		// The tool names the JSON content type itself; the header of the command is not repeated.
		expect(call(`curl -s -X POST -H 'Content-Type: application/json' -d '{"a":1}' https://api.example.com/x`)).toBe(`eval-net -j '{"url":"https://api.example.com/x","method":"POST","json":"{\\"a\\":1}"}'`);
		expect(call("curl -s -H 'X-Trace: 1' https://example.com")).toBe(`eval-net -j '{"url":"https://example.com","header":"X-Trace: 1"}'`);
		expect(call("curl -o /dev/null -s -w '%{http_code}' https://example.com")).toBe(`eval-net -j '{"url":"https://example.com","probe":true}'`);
		expect(call("wget -qO- https://example.com")).toBe(`eval-net -j '{"url":"https://example.com","full":true}'`);
	});

	test("a request eval-net cannot express stays in eval-run", () => {
		for (const command of [
			"curl -u a:b https://example.com",
			"curl -o page.html https://example.com",
			"curl -d 'a=1' https://example.com",
			"curl -k https://example.com",
			"curl https://a.example https://b.example",
			"curl $URL",
			"wget https://example.com",
			"ssh host ls",
			"scp a.example:/x .",
		]) {
			expect(call(command)).toBeNull();
		}
	});
});

describe("search", () => {
	test("rg, recursive grep and ag go to eval-rg with an absolute root", () => {
		expect(call("rg tariff")).toBe(`eval-rg -j '{"pattern":"tariff","root":"/tmp/work","fixed":false}'`);
		expect(call("rg -n computeTariff /home/u/proj/src")).toBe(`eval-rg -j '{"pattern":"computeTariff","root":"/home/u/proj/src","fixed":false}'`);
		expect(call("cd /tmp/other && rg -i tariff .")).toBe(`eval-rg -j '{"pattern":"tariff","root":"/tmp/other","fixed":false}'`);
		expect(call("rg -e a -e b -g '*.ts' .")).toBe(`eval-rg -j '{"patterns":["a","b"],"root":"/tmp/work","glob":"*.ts","fixed":false}'`);
		expect(call("grep -rn tariff .")).toBe(`eval-rg -j '{"pattern":"tariff","root":"/tmp/work","case":true,"fixed":false}'`);
		expect(call("grep -ri -c tariff src")).toBe(`eval-rg -j '{"pattern":"tariff","root":"/tmp/work/src","count_only":true,"fixed":false}'`);
		expect(call("ag tariff ~/proj")).toBe(`eval-rg -j '{"pattern":"tariff","root":"${homedir()}/proj","fixed":false}'`);
	});

	test("a search eval-rg cannot express stays in eval-run", () => {
		for (const command of [
			"rg foo a b",
			"rg -l foo",
			"rg -w Foo",
			"rg -i Foo",
			"rg -A 3 foo",
			"rg --hidden foo",
			"rg foo $HOME",
			"rg foo ./src/*.ts",
			"grep -n foo file.ts",
			"grep -v foo file.ts",
			"find . -name x",
		]) {
			expect(call(command)).toBeNull();
		}
	});
});

describe("line shapes", () => {
	test("wrappers, inner shells, pipelines and chains do not hide the command", () => {
		for (const command of [
			"sudo docker ps",
			"env X=1 docker ps",
			"timeout 5 docker ps",
			"nohup docker ps",
			"command docker ps",
			"sh -c 'docker ps'",
			"bash -c \"docker ps -a\"",
			"docker ps | grep web",
			"echo ok && docker ps",
			"docker ps; echo ok",
			"curl -s https://example.com | jq .x",
			"ls && rg foo",
			"docker run alpine sh -c 'echo $HOME'",
			"rg foo 2>/dev/null",
		]) {
			expect(routeOf(command, cwd, SESSION)).not.toBeNull();
		}
	});

	test("a segment fed by a pipe keeps its input and stays in eval-run", () => {
		for (const command of ["cat list.txt | grep -r foo .", "ls | rg foo", "echo '{\"a\":1}' | curl -s -d @- https://example.com", "echo hi | docker exec -i web sh"]) {
			expect(call(command)).toBeNull();
		}
	});

	test("a line the shell would rewrite stays in eval-run", () => {
		for (const command of ["docker run --name $N alpine", "docker ps > out.txt", "rg foo {a,b}", "curl -s \"$(cat url)\""]) {
			expect(call(command)).toBeNull();
		}
	});

	test("every refusal names the owner tool and says that nothing ran", () => {
		expect(routeOf("docker ps", cwd, SESSION)).toEqual({ tool: "eval-docker", reason: "docker belongs to eval-docker; the command was not run", call: `eval-docker -j '{"op":"ps"}'` });
		expect(routeOf("curl -s https://example.com", cwd, SESSION)?.tool).toBe("eval-net");
		expect(routeOf("rg foo", cwd, SESSION)?.tool).toBe("eval-rg");
	});
});

/** Every value that follows `flag` in `args`. */
const valuesAfter = (args: string[], flag: string): string[] => args.flatMap((arg, i) => (args[i - 1] === flag ? [arg] : []));

/** Arguments of the ready call of `command` run from `base`. */
const paramsOf = (command: string, base = cwd): Record<string, unknown> => {
	const ready = routeOf(command, base, SESSION)?.call;
	if (ready === undefined) throw new Error(`${command} is not routed`);
	return JSON.parse(ready.slice(ready.indexOf("'") + 1, -1)) as Record<string, unknown>;
};

/** The registered tool with every launch recorded; the real docker, curl and rg never run. */
function toolOf(register: (pi: Api, deps: { run: Runner }) => void, answer: (program: string, args: string[]) => RunResult): { tool: ToolDefinition; calls: Array<{ program: string; args: string[] }> } {
	const calls: Array<{ program: string; args: string[] }> = [];
	const run: Runner = async (program, args) => {
		calls.push({ program, args });
		return answer(program, args);
	};
	const schema: Schema = { optional: () => schema, describe: () => schema, min: () => schema, max: () => schema, int: () => schema };
	const zod = { object: () => schema, string: () => schema, number: () => schema, boolean: () => schema, enum: () => schema, array: () => schema, union: () => schema };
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

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "", ms: 5, truncated: false, command: "x" });
const session = { cwd, sessionManager: { getSessionId: () => SESSION } };

describe("the ready call runs as is", () => {
	test("docker run with a volume reaches docker with the mount, the limits and the command", async () => {
		const { tool, calls } = toolOf(registerDocker, () => ok("hi\n"));
		const out = await tool.execute("id", paramsOf("docker run --rm -v /tmp/work:/src -w /src -e A=1 alpine:3.20 sh -c 'cat /src/a'"), undefined, undefined, session);
		expect(out.isError).toBeUndefined();
		const args = calls[0]?.args ?? [];
		expect(calls[0]?.program).toBe("docker");
		expect(args.slice(0, 3)).toEqual(["run", "--rm", "--name"]);
		expect(valuesAfter(args, "--name")).toEqual([`${SESSION.slice(0, 8)}-alpine-3-20`]);
		expect(valuesAfter(args, "--volume")).toEqual(["/tmp/work:/src"]);
		expect(valuesAfter(args, "--workdir")).toEqual(["/src"]);
		expect(valuesAfter(args, "-e")).toEqual(["A=1"]);
		expect(args.slice(-4)).toEqual(["alpine:3.20", "sh", "-c", "cat /src/a"]);
	});

	test("a JSON POST reaches curl as data with its content type and method", async () => {
		const { tool, calls } = toolOf(registerNet, () => ok('{"ok":true}\n200'));
		const out = await tool.execute("id", paramsOf(`curl -s -X POST -H 'Content-Type: application/json' -d '{"a":1}' https://api.example.com/x`), undefined, undefined, session);
		expect(out.isError).toBeUndefined();
		const args = calls[0]?.args ?? [];
		expect(calls[0]?.program).toBe("curl");
		expect(valuesAfter(args, "--data")).toEqual(['{"a":1}']);
		expect(valuesAfter(args, "--request")).toEqual(["POST"]);
		expect(valuesAfter(args, "--header")).toEqual(["Content-Type: application/json"]);
		expect(args.at(-1)).toBe("https://api.example.com/x");
	});

	test("a recursive grep reaches rg with its pattern, its root and case sensitivity", async () => {
		const root = mkdtempSync(join(tmpdir(), "route-"));
		try {
			const { tool, calls } = toolOf(registerRg, () => ok("a.ts:1:tariff\n"));
			const out = await tool.execute("id", paramsOf("grep -rn tariff .", root), undefined, undefined, { ...session, cwd: root });
			expect(out.isError).toBeUndefined();
			const args = calls[0]?.args ?? [];
			expect(calls[0]?.program).toBe("rg");
			expect(valuesAfter(args, "--regexp")).toEqual(["tariff"]);
			expect(args.at(-1)).toBe(root);
			// grep is case-sensitive: the search runs without the smart-case flag of the tool.
			expect(args).not.toContain("--smart-case");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
