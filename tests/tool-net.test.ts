import { describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { existsSync, statSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { register } from "../extension/tools/net";
import type { Api, RunResult, Runner, ToolContext } from "../extension/runtime";

const ctx: ToolContext = { cwd: "/tmp", sessionManager: { getSessionId: () => "sess-1234-abcd" } };

interface Call { program: string; args: string[]; options: Record<string, unknown>; config?: { content: string; mode: number } }

function harness(responses: Array<Partial<RunResult> | Error>) {
	const calls: Call[] = [];
	let i = 0;
	const run: Runner = async (program, args, options) => {
		const at = args.indexOf("--config");
		const file = at >= 0 ? String(args[at + 1] ?? "") : "";
		calls.push({ program, args, options: (options ?? {}) as Record<string, unknown>, ...(file ? { config: { content: readFileSync(file, "utf8"), mode: statSync(file).mode } } : {}) });
		const item = responses[Math.min(i, responses.length - 1)];
		i += 1;
		if (item instanceof Error) throw item;
		return {
			code: 0,
			stdout: "",
			stderr: "",
			ms: 12,
			truncated: false,
			command: program,
			...item,
		} as RunResult;
	};
	const tools: unknown[] = [];
	const pi: Api = {
		zod: {
			object: (shape: Record<string, unknown>) => ({ shape, optional: () => ({ shape }) }) as never,
			string: () => ({ max: () => ({ optional: () => ({}) }), optional: () => ({}), array: () => ({ optional: () => ({}) }) }) as never,
			number: () => ({ int: () => ({ min: () => ({ max: () => ({ optional: () => ({}) }) }) }), optional: () => ({}) }) as never,
			boolean: () => ({ optional: () => ({}) }) as never,
			array: () => ({ optional: () => ({}) }) as never,
			union: () => ({ optional: () => ({}) }) as never,
		},
		on: () => {},
		registerTool: (t: unknown) => { tools.push(t); },
		getAllTools: () => [],
	} as unknown as Api;
	return { calls, tools, pi, run };
}

async function call(_pi: Api, tools: unknown[], params: Record<string, unknown>) {
	const tool = tools[0] as { execute: (a: string, p: Record<string, unknown>, s: undefined, u: undefined, c: ToolContext) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
	return tool.execute("id", params, undefined, undefined, ctx);
}

const BASE = ["--silent", "--show-error", "--location", "--connect-timeout", "5", "--max-time", "30", "--retry", "2", "--retry-delay", "1", "--write-out", "\n%{http_code}"];
// GET defaults to retry_after, so the write-out line carries the response headers
const EXT_WRITE_OUT = "\n%{http_code}\t%{size_download}\t%{content_type}\t%header{retry-after}\t%header{link}\t%header{last-modified}\t%header{content-length}";
const BASE_GET = [...BASE.slice(0, -2), "--write-out", EXT_WRITE_OUT];


/** One extended write-out trailer line: status, size, type, retry-after, link, last-modified, content-length. */
const wire = (status: number, headers: { retryAfter?: string; link?: string; lastModified?: string; contentLength?: string; type?: string } = {}): string =>
	[status, "0", headers.type ?? "", headers.retryAfter ?? "", headers.link ?? "", headers.lastModified ?? "", headers.contentLength ?? ""].join("\t");

describe("eval-net", () => {
	test("rejects a url without a scheme", async () => {
		const h = harness([]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "example.com" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED ARGS: the url must start with http:\/\/ or https:\/\/, got "example\.com"\. Call: /u);
	});

	test("empty url is rejected with ARGS and a ready call", async () => {
		const h = harness([]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, {});
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED ARGS: the url is empty; provide http:\/\/ or https:\/\/\. Call: eval-net -j '\{"url":"https:\/\/example\.com"\}'$/u);
	});

	test("every refusal matches the fixed format", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ url: "example.com" }, "ARGS"],
			[{}, "ARGS"],
			[{ search: "q", url: "https://example.com" }, "ARGS"],
			[{ url: "https://example.com", pass_name: "nope" }, "STATE"],
			[{ url: "https://example.com", pass_name: "svc/token" }, "NET"],
			[{ search: "q" }, "HOST"],
		];
		for (const [params, code] of cases) {
			const responses = code === "STATE"
				? [{ code: 1, stderr: "invalid" }]
				: code === "NET"
					? [{ stdout: "s3cret\n", code: 0 }, { code: 28, stdout: "", stderr: "" }]
					: code === "HOST"
						? [{ code: 7, stdout: "", stderr: "refused" }]
						: [];
			const h = harness(responses);
			register(h.pi, { run: h.run });
			const r = await call(h.pi, h.tools, params);
			expect(r.isError).toBe(true);
			expect(textOf(r, 0)).toMatch(new RegExp(`^REFUSED ${code}: .+\\. Call: .+$`, "u"));
		}
	});

	test("curl arguments in MVP order", async () => {
		const h = harness([{ stdout: "ok\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com/api" });
		expect(h.calls[0].program).toBe("curl");
		expect(h.calls[0].args).toEqual([...BASE_GET, "--request", "GET", "https://example.com/api"]);
	});

	test("retry_after: false restores the plain write-out line", async () => {
		const h = harness([{ stdout: "ok\n200" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com/api", retry_after: false });
		expect(h.calls[0].args).toEqual([...BASE, "--request", "GET", "https://example.com/api"]);
	});

	test("json adds header and data before other headers", async () => {
		const h = harness([{ stdout: "{}\n200" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com", method: "POST", json: '{"a":1}', header: "X-Test: 1" });
		expect(h.calls[0].args).toEqual([...BASE, "--request", "POST", "--header", "Content-Type: application/json", "--data", '{"a":1}', "--header", "X-Test: 1", "https://example.com"]);
	});

	test("timeouts and retries are overridden", async () => {
		const h = harness([{ stdout: "x\n" + wire(204) }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com", connect_s: 3, read_s: 10, retries: 0 });
		expect(h.calls[0].args).toEqual(["--silent", "--show-error", "--location", "--connect-timeout", "3", "--max-time", "10", "--retry", "0", "--retry-delay", "1", "--write-out", EXT_WRITE_OUT, "--request", "GET", "https://example.com"]);
	});

	test("parses status from the last line and keeps the body", async () => {
		const h = harness([{ stdout: "body\n201\t0\t\t\t\t\t" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com" });
		const [line, ...rest] = textOf(r, 0).split("\n");
		const meta = JSON.parse(line) as { status: number; ms: number; bytes: number; truncated: boolean; tokens_saved: number };
		expect(meta).toEqual({ status: 201, ms: 12, bytes: Buffer.byteLength("body"), truncated: false, tokens_saved: 0 });
		expect(rest.join("\n")).toBe("body");
	});

	test("max_bytes trims the body and sets truncated", async () => {
		const h = harness([{ stdout: "abcdefghij\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", max_bytes: 4 });
		const [line, ...rest] = textOf(r, 0).split("\n");
		const meta = JSON.parse(line) as { truncated: boolean; bytes: number };
		expect(meta.truncated).toBe(true);
		expect(meta.bytes).toBe(4);
		expect(rest.join("\n")).toBe("abcd");
	});

	test("jq filters the body on stdin after curl keeps its own exit code", async () => {
		const h = harness([{ stdout: '{"a":1}\n200\t4\tapplication/json\t\t\t\t6' }, { stdout: "1\n" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", jq: ".a" });
		expect(h.calls[0].program).toBe("curl");
		expect(h.calls[0].args).toEqual([...BASE_GET, "--request", "GET", "https://example.com"]);
		expect(h.calls[1].program).toBe("jq");
		expect(h.calls[1].args).toEqual([".a"]);
		expect(h.calls[1].options.stdin).toBe('{"a":1}');
		expect(textOf(r, 0)).toContain('"status":200');
		expect(textOf(r, 0)).toContain("\n1\n");
		expect(textOf(r, 0)).not.toContain('{"a":1}');
	});

	test("jq filter with quotes is one argument of jq", async () => {
		const h = harness([{ stdout: "1\n200" }, { stdout: "2\n" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com", jq: ".a['b']" });
		expect(h.calls[1].args).toEqual([".a['b']"]);
		expect(h.calls[1].options.stdin).toBe("1");
	});

	test("jq keeps retry_after off the header line and the plain write-out", async () => {
		const h = harness([{ stdout: "1\n200" }, { stdout: "1\n" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com", jq: ".a", retry_after: false });
		expect(h.calls[0].program).toBe("curl");
		expect(h.calls[0].args).toEqual([...BASE, "--request", "GET", "https://example.com"]);
		expect(h.calls[1].args).toEqual([".a"]);
	});

	test("a failing jq is a NET refusal with the ready call without jq", async () => {
		const h = harness([{ stdout: "not json\n200" }, { code: 5, stdout: "", stderr: "jq: error (at <stdin>:1): Cannot index string\n" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", jq: ".a" });
		expect(textOf(r, 0)).toMatch(/^REFUSED NET: jq failed: jq: error \(at <stdin>:1\): Cannot index string\. Call: eval-net -j '\{"url":"https:\/\/example\.com"\}'$/u);
	});

	test("pass_name: secret in the curl config, file removed", async () => {
		mkdirSync("/tmp/omp-sandbox", { recursive: true });
		const h = harness([{ stdout: "s3cret\n", code: 0 }, { stdout: "ok\n200" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com", pass_name: "svc/token" });
		expect(h.calls[0].program).toBe("pass");
		const [secretCall, curlCall] = [h.calls[0], h.calls[1]] as [Call, Call];
		expect(secretCall.args).toEqual(["show", "svc/token"]);
		expect(curlCall.program).toBe("curl");
		const idx = curlCall.args.indexOf("--config");
		expect(idx).toBeGreaterThan(-1);
		const file = curlCall.args[idx + 1] as string;
		expect(curlCall.config?.content).toContain("s3cret");
		expect((curlCall.config?.mode ?? 0) & 0o777).toBe(0o600);
		expect(existsSync(file)).toBe(false);
	});

	test("unavailable secret is a STATE refusal", async () => {
		const h = harness([{ code: 1, stderr: "invalid" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", pass_name: "nope" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED STATE: secret nope is unavailable in pass\. Call: eval-net -j '\{"url":"https:\/\/example\.com"\}'$/u);
		expect(h.calls.length).toBe(1);
	});

	test("curl error codes are NET refusals naming the class", async () => {
		for (const [code, word] of [[5, "proxy"], [6, "DNS"], [7, "connection refused"], [28, "timeout"], [22, "HTTP error"], [35, "TLS"], [56, "connection reset"], [60, "certificate"]] as const) {
			const h = harness([{ code, stdout: "", stderr: "err" }]);
			register(h.pi, { run: h.run });
			const r = await call(h.pi, h.tools, { url: "https://example.com" });
			expect(r.isError).toBe(true);
			expect(textOf(r, 0)).toMatch(new RegExp(`^REFUSED NET: .*\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*\\. Call: `, "u"));
		}
	});

	test("unknown curl error code falls back to the code in a NET refusal", async () => {
		const h = harness([{ code: 99, stdout: "", stderr: "" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED NET: curl exited with code 99\. Call: /u);
	});

	test("an exception from the injected run is a HOST start failure", async () => {
		const h = harness([new Error("boom")]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED HOST: the request could not be started: boom\. Call: /u);
	});

	test("empty stdout from curl", async () => {
		const h = harness([{ code: 0, stdout: "" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com" });
		expect(r.isError).toBeFalsy();
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { status: number };
		expect(meta.status).toBe(0);
	});

	test("several headers", async () => {
		const h = harness([{ stdout: "ok\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com", header: ["A: 1", "B: 2"] });
		expect(h.calls[0].args).toEqual([...BASE_GET, "--request", "GET", "--header", "A: 1", "--header", "B: 2", "https://example.com"]);
	});

	test("search routes the query and the limit to deps.search", async () => {
		const h = harness([]);
		const queries: Array<[string, number]> = [];
		register(h.pi, { run: h.run, search: async (query, limit) => { queries.push([query, limit]); return [{ title: "T", url: "https://x", snippet: "s" }]; } });
		const r = await call(h.pi, h.tools, { search: "rust async", limit: 3 });
		expect(r.isError).toBeFalsy();
		expect(queries).toEqual([["rust async", 3]]);
		const meta = JSON.parse(textOf(r, 0)) as { results: unknown[]; shown: number };
		expect(meta.results).toHaveLength(1);
		expect(meta.shown).toBe(1);
	});

	test("search uses the default limit of 5", async () => {
		const h = harness([]);
		const queries: Array<[string, number]> = [];
		register(h.pi, { run: h.run, search: async (query, limit) => { queries.push([query, limit]); return []; } });
		await call(h.pi, h.tools, { search: "hello" });
		expect(queries).toEqual([["hello", 5]]);
	});

	test("limit: 2 shows two of four results", async () => {
		const h = harness([]);
		const hits = [1, 2, 3, 4].map((n) => ({ title: `t${n}`, url: `https://x/${n}`, snippet: "s" }));
		register(h.pi, { run: h.run, search: async () => hits });
		const r = await call(h.pi, h.tools, { search: "q", limit: 2 });
		const meta = JSON.parse(textOf(r, 0)) as { results: unknown[]; shown: number };
		expect(meta.results).toHaveLength(4);
		expect(meta.shown).toBe(2);
	});

	test("search with url is an ARGS refusal", async () => {
		const h = harness([]);
		let calls = 0;
		register(h.pi, { run: h.run, search: async () => { calls += 1; return []; } });
		const r = await call(h.pi, h.tools, { search: "q", url: "https://example.com" });
		expect(r.isError).toBe(true);
		expect(calls).toBe(0);
		expect(textOf(r, 0)).toMatch(/^REFUSED ARGS: search and url are mutually exclusive; pass only one\. Call: /u);
	});

	test("blank search fails", async () => {
		const h = harness([]);
		let calls = 0;
		register(h.pi, { run: h.run, search: async () => { calls += 1; return []; } });
		const r = await call(h.pi, h.tools, { search: "   " });
		expect(r.isError).toBe(true);
		expect(calls).toBe(0);
	});

	test("missing search provider falls back to SearXNG and refuses naming the instance", async () => {
		const h = harness([{ code: 7, stdout: "", stderr: "refused" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { search: "q" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED HOST: the local SearXNG instance at http:\/\/127\.0\.0\.1:8080 is not reachable\. Call: /u);
	});

	test("default search queries the local SearXNG and maps hits", async () => {
		const h = harness([{ stdout: JSON.stringify({ results: [{ title: "T", url: "https://x", content: "s" }] }) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { search: "povodok contract" });
		expect(r.isError).toBeFalsy();
		expect(h.calls[0].program).toBe("curl");
		expect(h.calls[0].args).toEqual(["--silent", "--show-error", "--location", "--connect-timeout", "5", "--max-time", "15", "http://127.0.0.1:8080/search?q=povodok%20contract&format=json"]);
		const meta = JSON.parse(textOf(r, 0)) as { results: Array<{ title: string; url: string; snippet: string }>; shown: number };
		expect(meta.results).toEqual([{ title: "T", url: "https://x", snippet: "s" }]);
		expect(meta.shown).toBe(1);
	});

	test("default search returns no valid JSON is a HOST refusal naming the instance", async () => {
		const h = harness([{ stdout: "<html>not json</html>" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { search: "q" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED HOST: the local SearXNG instance at http:\/\/127\.0\.0\.1:8080 returned no valid JSON\. Call: /u);
	});

	test("cache hit on a repeated GET within the TTL", async () => {
		const h = harness([{ stdout: "first\n200" }, { stdout: "second\n200" }]);
		let nowMs = 1000;
		register(h.pi, { run: h.run, now: () => nowMs });
		const first = await call(h.pi, h.tools, { url: "https://example.com/api" });
		nowMs = 1000 + 299_000;
		const second = await call(h.pi, h.tools, { url: "https://example.com/api" });
		expect(h.calls.length).toBe(1);
		const meta = JSON.parse(textOf(second, 0).split("\n")[0]) as { cache?: string; status: number };
		expect(meta.cache).toBe("hit");
		expect(meta.status).toBe(200);
		const [line] = textOf(first, 0).split("\n");
		expect(JSON.parse(line)).not.toHaveProperty("cache");
	});

	test("cache entry expires after 300 s", async () => {
		const h = harness([{ stdout: "first\n200" }, { stdout: "second\n200" }]);
		let nowMs = 1000;
		register(h.pi, { run: h.run, now: () => nowMs });
		await call(h.pi, h.tools, { url: "https://example.com/api" });
		nowMs = 1000 + 300_001;
		await call(h.pi, h.tools, { url: "https://example.com/api" });
		expect(h.calls.length).toBe(2);
	});

	test("no_cache bypasses the cache", async () => {
		const h = harness([{ stdout: "first\n200" }, { stdout: "second\n200" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com/api" });
		await call(h.pi, h.tools, { url: "https://example.com/api", no_cache: true });
		expect(h.calls.length).toBe(2);
	});

	test("different headers are different cache keys", async () => {
		const h = harness([{ stdout: "first\n200" }, { stdout: "second\n200" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com/api", header: "A: 1" });
		await call(h.pi, h.tools, { url: "https://example.com/api", header: "A: 2" });
		expect(h.calls.length).toBe(2);
	});

	test("POST responses are never cached", async () => {
		const h = harness([{ stdout: "first\n200" }, { stdout: "second\n200" }]);
		register(h.pi, { run: h.run });
		await call(h.pi, h.tools, { url: "https://example.com/api", method: "POST" });
		await call(h.pi, h.tools, { url: "https://example.com/api", method: "POST" });
		expect(h.calls.length).toBe(2);
	});

	test("a large JSON body is summarised by default", async () => {
		const payload = JSON.stringify({ alpha: "value", beta: { nested: true }, gamma: [1, 2, 3], delta: null, pad: "x".repeat(4200) });
		const h = harness([{ stdout: payload + "\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api" });
		const [line, ...rest] = textOf(r, 0).split("\n");
		const meta = JSON.parse(line) as { json_summary: boolean; json_keys: number; tokens_saved: number };
		expect(meta.json_summary).toBe(true);
		expect(meta.json_keys).toBe(5);
		// every raw-body token went unread; only the summary lines were shown
		expect(meta.tokens_saved).toBe(Math.ceil(payload.length / 4));
		expect(meta.tokens_saved).toBeGreaterThan(0);
		expect(rest[0]).toContain("alpha: string \"value\"");
		expect(rest[1]).toBe("beta: object, 1 keys");
		expect(rest[2]).toBe("gamma: array, length 3");
		expect(rest[3]).toBe("delta: null");
	});

	test("tokens_saved counts the trimmed-away body bytes", async () => {
		const raw = "abcdefghij";
		const h = harness([{ stdout: raw + "\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", max_bytes: 4 });
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { tokens_saved: number };
		// the six omitted characters are charged at four characters per token
		expect(meta.tokens_saved).toBe(Math.ceil(6 / 4));
	});

	test("an untrimmed body saves nothing", async () => {
		const h = harness([{ stdout: "abcdefgh\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", max_bytes: 100 });
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { tokens_saved: number };
		expect(meta.tokens_saved).toBe(0);
	});

	test("more than 30 top-level keys are capped in the summary", async () => {
		const entries = { ...Object.fromEntries(Array.from({ length: 34 }, (_, i) => [`k${i}`, i])), pad: "x".repeat(4200) };
		const h = harness([{ stdout: JSON.stringify(entries) + "\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api" });
		const lines = textOf(r, 0).split("\n").slice(1);
		expect(lines.length).toBe(31);
		expect(lines[30]).toContain("5 more keys");
	});

	test("full: true returns the body without a JSON summary", async () => {
		const payload = JSON.stringify({ pad: "x".repeat(4200) });
		const h = harness([{ stdout: payload + "\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api", full: true, max_bytes: 60000 });
		const [line, ...rest] = textOf(r, 0).split("\n");
		const meta = JSON.parse(line) as Record<string, unknown>;
		expect(meta).not.toHaveProperty("json_summary");
		expect(rest.join("\n")).toBe(payload);
	});

	test("a large non-JSON body is returned as before", async () => {
		const h = harness([{ stdout: "x".repeat(4200) + "\n200" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api" });
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as Record<string, unknown>;
		expect(meta).not.toHaveProperty("json_summary");
		expect(meta.bytes).toBe(4000);
	});

	test("json_path resolves each path to a path/value line without the body", async () => {
		const body = JSON.stringify({ items: [{ id: 1 }, { id: 2 }], total: 2 });
		const h = harness([{ stdout: body + "\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api", json_path: ["items[*].id", "total"] });
		const lines = textOf(r, 0).split("\n");
		const meta = JSON.parse(lines[0]) as { status: number; ms: number; tokens_saved: number };
		expect(meta.status).toBe(200);
		expect(meta.ms).toBe(12);
		expect(meta.tokens_saved).toBe(Math.ceil(body.length / 4));
		expect(JSON.parse(lines[1])).toEqual({ path: "items[*].id", value: [1, 2] });
		expect(JSON.parse(lines[2])).toEqual({ path: "total", value: 2 });
		expect(lines).toHaveLength(3);
	});

	test("json_path resolving to nothing yields null", async () => {
		const body = JSON.stringify({ items: [{ id: 1 }] });
		const h = harness([{ stdout: body + "\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api", json_path: ["missing.deep", "items[5].id"] });
		const lines = textOf(r, 0).split("\n").slice(1);
		expect(JSON.parse(lines[0])).toEqual({ path: "missing.deep", value: null });
		expect(JSON.parse(lines[1])).toEqual({ path: "items[5].id", value: null });
	});

	test("json_path on a non-JSON body yields null values", async () => {
		const h = harness([{ stdout: "<html>nope</html>\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", json_path: "a.b" });
		expect(JSON.parse(textOf(r, 0).split("\n")[1])).toEqual({ path: "a.b", value: null });
	});

	test("paginate over Link rel=next stops when the header has no next link", async () => {
		const page = (items: number[], link = ""): string => JSON.stringify({ items }) + "\n" + wire(200, { link });
		const h = harness([
			{ stdout: page([1, 2], `<https://api.example.com/list?page=2>; rel="next"`) },
			{ stdout: page([3]) },
		]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://api.example.com/list", paginate: "link_header", json_path: "items[*]" });
		const [metaLine, itemsLine] = textOf(r, 0).split("\n");
		const meta = JSON.parse(metaLine) as { pages: number; items: number; next: string | null; tokens_saved: number };
		expect(meta.pages).toBe(2);
		expect(meta.items).toBe(3);
		expect(meta.next).toBeNull();
		expect(meta.tokens_saved).toBeGreaterThan(0);
		expect(JSON.parse(itemsLine)).toEqual([1, 2, 3]);
	});

	test("paginate cut short by max_pages leaves a usable next", async () => {
		const h = harness([{ stdout: JSON.stringify({ items: [1] }) + "\n" + wire(200, { link: `<https://api.example.com/list?page=2>; rel="next"` }) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://api.example.com/list", paginate: "link_header", json_path: "items[*]", max_pages: 1 });
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { pages: number; items: number; next: string | null };
		expect(meta.pages).toBe(1);
		expect(meta.next).toBe("https://api.example.com/list?page=2");
	});

	test("paginate offset walks pages until one is empty", async () => {
		const page = (items: number[]): string => JSON.stringify({ items }) + "\n" + wire(200);
		// the last response ends the run: further pages would repeat it, so the third call must stop the walk
		const h = harness([{ stdout: page([1, 2]) }, { stdout: page([3]) }, { stdout: "" }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://api.example.com/list", paginate: "offset", json_path: "items[*]", page_size: 2 });
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { pages: number; items: number; next: string | null };
		expect(meta.pages).toBe(3);
		expect(meta.items).toBe(3);
		expect(meta.next).toBeNull();
		expect(h.calls.map((c) => c.args.at(-1))).toEqual([
			"https://api.example.com/list?page=1&page_size=2",
			"https://api.example.com/list?page=2&page_size=2",
			"https://api.example.com/list?page=3&page_size=2",
		]);
	});

	test("paginate offset cut by max_pages names the next page", async () => {
		const h = harness([{ stdout: JSON.stringify({ items: [1, 2] }) + "\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://api.example.com/list", paginate: "offset", json_path: "items[*]", page_size: 2, max_pages: 1, page_param: "p" });
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { next: string | null };
		expect(meta.next).toBe("https://api.example.com/list?p=2&page_size=2");
	});

	test("paginate with an unknown mode or no json_path is an ARGS refusal", async () => {
		const h = harness([]);
		register(h.pi, { run: h.run });
		const bad = await call(h.pi, h.tools, { url: "https://api.example.com/list", paginate: "cursor", json_path: "items[*]" });
		expect(bad.isError).toBe(true);
		expect(textOf(bad, 0)).toMatch(/^REFUSED ARGS: paginate must be "link_header" or "offset"/u);
		const noPath = await call(h.pi, h.tools, { url: "https://api.example.com/list", paginate: "offset" });
		expect(noPath.isError).toBe(true);
		expect(textOf(noPath, 0)).toMatch(/^REFUSED ARGS: paginate needs json_path/u);
		expect(h.calls).toHaveLength(0);
	});

	test("retry_after retries a 429 using the header delay and reports retries", async () => {
		const sleeps: number[] = [];
		const h = harness([{ stdout: "\n" + wire(429, { retryAfter: "5" }) }, { stdout: "ok\n" + wire(200) }]);
		register(h.pi, { run: h.run, sleep: async (ms) => { sleeps.push(ms); } });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api" });
		expect(sleeps).toEqual([5000]);
		expect(h.calls).toHaveLength(2);
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { status: number; retries: number };
		expect(meta.status).toBe(200);
		expect(meta.retries).toBe(1);
	});

	test("retry_after caps the delay at 30000 ms and stops after three retries", async () => {
		const sleeps: number[] = [];
		const h = harness([{ stdout: "\n" + wire(503, { retryAfter: "120" }) }]);
		register(h.pi, { run: h.run, sleep: async (ms) => { sleeps.push(ms); } });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api" });
		expect(sleeps).toEqual([30000, 30000, 30000]);
		expect(h.calls).toHaveLength(4);
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { status: number; retries: number };
		expect(meta.status).toBe(503);
		expect(meta.retries).toBe(3);
	});

	test("a 429 without Retry-After falls back to the default 2000 ms", async () => {
		const sleeps: number[] = [];
		const h = harness([{ stdout: "\n" + wire(429) }, { stdout: "ok\n" + wire(200) }]);
		register(h.pi, { run: h.run, sleep: async (ms) => { sleeps.push(ms); } });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api" });
		expect(sleeps).toEqual([2000]);
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { retries: number };
		expect(meta.retries).toBe(1);
	});

	test("retry_after: false disables the wait entirely", async () => {
		const sleeps: number[] = [];
		const h = harness([{ stdout: "\n429" }]);
		register(h.pi, { run: h.run, sleep: async (ms) => { sleeps.push(ms); } });
		const r = await call(h.pi, h.tools, { url: "https://example.com/api", retry_after: false });
		expect(sleeps).toEqual([]);
		expect(h.calls).toHaveLength(1);
		const meta = JSON.parse(textOf(r, 0).split("\n")[0]) as { status: number; retries?: number };
		expect(meta.status).toBe(429);
		expect(meta.retries).toBeUndefined();
	});

	test("probe reports size, type and last-modified without a body", async () => {
		const h = harness([{ stdout: wire(200, { type: "application/pdf", lastModified: "Tue, 02 Jan 2024 10:00:00 GMT", contentLength: "1234" }) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/file.pdf", probe: true });
		expect(h.calls[0].args).toContain("--head");
		expect(textOf(r, 0).split("\n")).toHaveLength(1);
		expect(JSON.parse(textOf(r, 0))).toEqual({ status: 200, size_bytes: 1234, content_type: "application/pdf", last_modified: "Tue, 02 Jan 2024 10:00:00 GMT", retries: 0, tokens_saved: 0 });
	});

	test("probe of a missing file reports the status with zero size", async () => {
		const h = harness([{ stdout: wire(404, { contentLength: "0" }) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/missing", probe: true });
		const meta = JSON.parse(textOf(r, 0)) as { status: number; size_bytes: number; content_type: string | null };
		expect(meta.status).toBe(404);
		expect(meta.size_bytes).toBe(0);
		expect(meta.content_type).toBeNull();
	});

	test("health reports up true for a 200 in one line", async () => {
		const h = harness([{ stdout: wire(200) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/health", health: true });
		expect(textOf(r, 0).split("\n")).toHaveLength(1);
		const line = JSON.parse(textOf(r, 0)) as { up: boolean; status: number; ms: number; tokens_saved: number };
		expect(line.up).toBe(true);
		expect(line.status).toBe(200);
		expect(line.ms).toBe(12);
		expect(line.tokens_saved).toBe(0);
	});

	test("health of a 503 reports up false after exhausting the retries", async () => {
		const sleeps: number[] = [];
		const h = harness([{ stdout: wire(503, { retryAfter: "1" }) }]);
		register(h.pi, { run: h.run, sleep: async (ms) => { sleeps.push(ms); } });
		const r = await call(h.pi, h.tools, { url: "https://example.com/health", health: true });
		const line = JSON.parse(textOf(r, 0)) as { up: boolean; status: number; retries: number };
		expect(line.up).toBe(false);
		expect(line.status).toBe(503);
		expect(line.retries).toBe(3);
		expect(sleeps).toEqual([1000, 1000, 1000]);
	});

	test("text strips tags, script and style, collapsing whitespace", async () => {
		const raw = "<html><head><style>p { color: red }</style><script>alert('x')</script></head><body>  Hello   <b>world</b> &amp; friends   </body></html>";
		const h = harness([{ stdout: raw + "\n" + wire(200, { type: "text/html" }) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/page", text: true });
		const [metaLine, ...rest] = textOf(r, 0).split("\n");
		const meta = JSON.parse(metaLine) as { tokens_saved: number; truncated: boolean };
		expect(rest.join("\n")).toBe("Hello world & friends");
		expect(meta.tokens_saved).toBe(Math.ceil(raw.length / 4) - Math.ceil("Hello world & friends".length / 4));
		expect(meta.truncated).toBe(false);
	});

	test("text truncates the stripped output to 4000 bytes", async () => {
		const raw = "<p>" + "x".repeat(5000) + "</p>";
		const h = harness([{ stdout: raw + "\n" + wire(200) }]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com/page", text: true });
		const [metaLine, ...rest] = textOf(r, 0).split("\n");
		const meta = JSON.parse(metaLine) as { truncated: boolean; bytes: number };
		expect(meta.truncated).toBe(true);
		expect(meta.bytes).toBe(4000);
		expect(rest.join("\n")).toBe("x".repeat(4000));
	});

	test("jq and json_path together are refused", async () => {
		const h = harness([]);
		register(h.pi, { run: h.run });
		const r = await call(h.pi, h.tools, { url: "https://example.com", jq: ".a", json_path: "b" });
		expect(r.isError).toBe(true);
		expect(textOf(r, 0)).toMatch(/^REFUSED ARGS: jq already shapes the body/u);
		expect(h.calls).toHaveLength(0);
	});

	test("search query of 201 characters fails", async () => {
		const h = harness([]);
		register(h.pi, { run: h.run, search: async () => [] });
		const r = await call(h.pi, h.tools, { search: "a".repeat(201) });
		expect(r.isError).toBe(true);
	});

	rmSync(join("/tmp/omp-sandbox", "sess-123"), { recursive: true, force: true });
});
