/** eval-net: network request with timeouts, a secret from pass and trimmed output. */
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, RefusalCode, RunResult, Runner, ToolContext } from "../../extension/runtime";
import { estimateTokens, num, refused, run, sessionIdOf, str, tail, text } from "../../extension/runtime";
import { ensureSandbox } from "../../src/sandbox";

export interface SearchHit {
	title: string;
	url: string;
	snippet: string;
}

export interface NetDeps {
	run?: Runner;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	search?: (query: string, limit: number) => Promise<SearchHit[]>;
}

export const SEARXNG_URL = "http://127.0.0.1:8080";
const SEARCH_CONNECT_S = 5;
const SEARCH_MAX_S = 15;
const JSON_SUMMARY_BYTES = 4096;
const JSON_SUMMARY_KEYS = 30;
const CACHE_TTL_MS = 300_000;
const RETRY_DEFAULT_MS = 2000;
const RETRY_CAP_MS = 30000;
const RETRY_MAX_ATTEMPTS = 3;
const TEXT_BYTES = 4000;
const EXT_WRITE_OUT = "\n%{http_code}\t%{size_download}\t%{content_type}\t%header{retry-after}\t%header{link}\t%header{last-modified}\t%header{content-length}";

const CURL_ERRORS: Record<number, string> = {
	5: "proxy not allowed",
	6: "DNS does not resolve the hostname",
	7: "connection refused or port closed",
	22: "HTTP error: response status is an error",
	28: "timeout exceeded",
	35: "TLS error",
	56: "connection reset during transfer",
	60: "certificate verification failed",
};

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(value, low), high);

/** A refusal raised inside the request pipeline: fixed format, code from runtime. */
class NetRefusal extends Error {
	constructor(readonly code: RefusalCode, readonly reason: string, readonly readyCall: string) {
		super(reason);
	}
}

/** The ready call a refusal names: the same call with valid arguments. */
const readyCall = (url: string, params: Record<string, unknown>): string => {
	const call: Record<string, unknown> = { url: /^https?:\/\//.test(url) ? url : "https://example.com" };
	if (params.method !== undefined) call.method = str(params.method).toUpperCase() || "GET";
	if (params.json !== undefined) call.json = str(params.json);
	return `eval-net -j '${JSON.stringify(call)}'`;
};

/** True when the write-out line must carry the response headers (retry-after, link, last-modified). */
function needsExtended(params: Record<string, unknown>): boolean {
	if (params.probe === true || params.health === true || params.paginate !== undefined || params.retry_after === true) return true;
	return params.retry_after !== false && (str(params.method) || "GET").toUpperCase() === "GET";
}

/** One request: validates input, builds the curl argv, runs it and renders a compact answer. */
export async function netRequest(runner: Runner, sessionId: string, params: Record<string, unknown>): Promise<{ args: string[]; result: RunResult; config: string; extended: boolean }> {
	const url = str(params.url).trim();
	if (!url) throw new NetRefusal("ARGS", "the url is empty; provide http:// or https://", readyCall(url, params));
	if (!/^https?:\/\//.test(url)) throw new NetRefusal("ARGS", `the url must start with http:// or https://, got "${url}"`, readyCall(url, params));
	const connect = clamp(num(params.connect_s, 5), 1, 60);
	const read = clamp(num(params.read_s, 30), 1, 600);
	const retries = clamp(Math.round(num(params.retries, 2)), 0, 5);
	const method = (str(params.method) || "GET").toUpperCase();
	const extended = needsExtended(params);
	const args = ["--silent", "--show-error", "--location", "--connect-timeout", String(connect), "--max-time", String(read), "--retry", String(retries), "--retry-delay", "1", "--write-out", extended ? EXT_WRITE_OUT : "\n%{http_code}", "--request", method];
	let config = "";
	if (params.pass_name) {
		const secret = await runner("pass", ["show", str(params.pass_name)], { timeoutMs: 5000 });
		if (secret.code !== 0 || !secret.stdout.trim()) throw new NetRefusal("STATE", `secret ${str(params.pass_name)} is unavailable in pass`, readyCall(url, params));
		config = join(ensureSandbox(sessionId).root, `net-${Date.now()}.conf`);
		writeFileSync(config, `header = "Authorization: Bearer ${secret.stdout.trim()}"\n`, { mode: 0o600 });
		args.push("--config", config);
	}
	if (str(params.json) !== "") args.push("--header", "Content-Type: application/json", "--data", str(params.json));
	const headers = Array.isArray(params.header) ? params.header.map(str) : str(params.header).split(/\n/);
	for (const header of headers) {
		if (header.trim()) args.push("--header", header.trim());
	}
	if (params.probe === true) args.push("--head");
	args.push(url);
	const timeoutMs = (connect + read + 5) * 1000;
	const result = await runner("curl", args, { timeoutMs });
	return { args, result, config, extended };
}

/** Default search backend: the local SearXNG instance queried over curl. */
export function defaultSearch(runner: Runner): (query: string, limit: number) => Promise<SearchHit[]> {
	return async (query: string, limit: number) => {
		const url = `${SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json`;
		const result = await runner("curl", ["--silent", "--show-error", "--location", "--connect-timeout", String(SEARCH_CONNECT_S), "--max-time", String(SEARCH_MAX_S), url], { timeoutMs: (SEARCH_CONNECT_S + SEARCH_MAX_S + 5) * 1000 });
		const backendReady = `eval-net -j '{"search": "${query.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"}'`;
		if (result.code !== null && result.code !== 0) {
			throw new NetRefusal("HOST", `the local SearXNG instance at ${SEARXNG_URL} is not reachable`, backendReady);
		}
		let parsed: { results?: Array<{ title?: unknown; url?: unknown; content?: unknown }> };
		try {
			parsed = JSON.parse(result.stdout) as typeof parsed;
		} catch {
			throw new NetRefusal("HOST", `the local SearXNG instance at ${SEARXNG_URL} returned no valid JSON`, backendReady);
		}
		const hits = Array.isArray(parsed.results) ? parsed.results : [];
		return hits.slice(0, limit).map((hit) => ({
			title: typeof hit.title === "string" ? hit.title : "",
			url: typeof hit.url === "string" ? hit.url : "",
			snippet: typeof hit.content === "string" ? hit.content : "",
		}));
	};
}

/** Summarises a large JSON body: one line per top-level key with type and length or the scalar value. */
export function summarizeJson(raw: string): { meta: Record<string, unknown>; lines: string[] } | null {
	if (Buffer.byteLength(raw, "utf8") <= JSON_SUMMARY_BYTES) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== "object") return null;
	const entries = Array.isArray(parsed) ? (parsed as unknown[]).map((v, i) => [String(i), v] as const) : Object.entries(parsed as Record<string, unknown>);
	const lines = entries.slice(0, JSON_SUMMARY_KEYS).map(([key, value]) => {
		if (value === null) return `${key}: null`;
		if (Array.isArray(value)) return `${key}: array, length ${value.length}`;
		if (typeof value === "object") return `${key}: object, ${Object.keys(value as Record<string, unknown>).length} keys`;
		const rendered = typeof value === "string" ? JSON.stringify(value) : String(value);
		return `${key}: ${typeof value} ${rendered.length > 120 ? rendered.slice(0, 120) + "…" : rendered}`;
	});
	const meta: Record<string, unknown> = { json_summary: true, json_keys: entries.length };
	if (entries.length > JSON_SUMMARY_KEYS) {
		lines.push(`… and ${entries.length - JSON_SUMMARY_KEYS} more keys`);
		meta.json_keys_shown = JSON_SUMMARY_KEYS;
	}
	return { meta, lines };
}

/** Web search through the injected provider: validates the input, returns {results, shown} as one JSON line. */
export async function netSearch(deps: NetDeps, params: Record<string, unknown>): Promise<{ results: SearchHit[]; shown: number }> {
	const query = str(params.search);
	if (params.url !== undefined) throw new NetRefusal("ARGS", "search and url are mutually exclusive; pass only one", `eval-net -j '{"search": "${query}"}'`);
	if (!query.trim()) throw new NetRefusal("ARGS", "search must be a non-empty query", `eval-net -j '{"search": "example query"}'`);
	if (query.length > 200) throw new NetRefusal("ARGS", "search must be at most 200 characters", `eval-net -j '{"search": "shorter query"}'`);
	if (!deps.search) throw new NetRefusal("ARGS", "the search provider is unavailable", `eval-net -j '{"url": "https://example.com"}'`);
	const limit = clamp(Math.round(num(params.limit, 5)), 1, 20);
	const results = await deps.search(query, limit);
	return { results, shown: Math.min(results.length, limit) };
}

interface CacheEntry {
	status: number;
	body: string;
	expires: number;
}

/** One parsed wire response: status, body and the headers the extended write-out captured. */
interface Wire {
	status: number;
	body: string;
	ms: number;
	sizeBytes: number;
	contentType: string;
	retryAfterRaw: string;
	link: string;
	lastModified: string;
	contentLength: number;
	retries: number;
}

/** Splits the curl stdout into the body and the write-out trailer (plain or extended). */
function parseWire(result: RunResult, extended: boolean): Omit<Wire, "retries"> {
	if (!extended) {
		const lines = result.stdout.trimEnd().split("\n");
		const status = Number(lines.pop());
		return { status: Number.isFinite(status) ? status : 0, body: lines.join("\n"), ms: result.ms, sizeBytes: 0, contentType: "", retryAfterRaw: "", link: "", lastModified: "", contentLength: 0 };
	}
	const at = result.stdout.lastIndexOf("\n");
	const metaLine = at === -1 ? result.stdout : result.stdout.slice(at + 1);
	const body = at === -1 ? "" : result.stdout.slice(0, at);
	const [code, size, type, retryAfter, link, lastModified, contentLength] = metaLine.split("\t");
	const status = Number(code);
	return { status: Number.isFinite(status) ? status : 0, body, ms: result.ms, sizeBytes: Number(size) || 0, contentType: type ?? "", retryAfterRaw: retryAfter ?? "", link: link ?? "", lastModified: lastModified ?? "", contentLength: Number(contentLength) || 0 };
}

/** Retry-After delay in ms: the header's seconds capped at 30 s, 2 s when the header is absent or unparseable. */
export function retryDelayMs(raw: string): number {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return RETRY_DEFAULT_MS;
	return clamp(Number(trimmed) * 1000, 0, RETRY_CAP_MS);
}

/** The rel="next" target of a Link header, or null when there is none. */
export function relNext(link: string): string | null {
	for (const part of link.split(",")) {
		const match = /^\s*<([^>]*)>\s*;\s*rel="?next"?\s*$/i.exec(part);
		if (match) return match[1];
	}
	return null;
}

/** The json_path list: a single string or an array of strings, empty when unset. */
function jsonPaths(params: Record<string, unknown>): string[] {
	const value = params.json_path;
	if (value === undefined) return [];
	return (Array.isArray(value) ? value : [value]).map(str).filter((p) => p.trim() !== "");
}

/** Resolves the remaining path segments against a value; undefined when nothing is there. */
function resolveSegs(current: unknown, segs: string[]): unknown {
	if (segs.length === 0) return current;
	const match = /^([^\[\]]*)((?:\[(?:\d+|\*)\])*)$/.exec(segs[0].trim());
	if (!match) return undefined;
	let cursor = current;
	if (match[1]) {
		if (cursor === null || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
		const object = cursor as Record<string, unknown>;
		if (!(match[1] in object)) return undefined;
		cursor = object[match[1]];
	}
	for (const index of match[2] ? match[2].match(/\[(?:\d+|\*)\]/g) ?? [] : []) {
		const inner = index.slice(1, -1);
		if (inner === "*") {
			if (!Array.isArray(cursor)) return undefined;
			return cursor.map((element) => resolveSegs(element, segs.slice(1)));
		}
		const i = Number(inner);
		if (!Array.isArray(cursor) || i >= cursor.length) return undefined;
		cursor = cursor[i];
	}
	return resolveSegs(cursor, segs.slice(1));
}

/** Resolves a simple path ("a.b", "items[0].id", "items[*].id") on a parsed JSON value. */
export function resolveJsonPath(root: unknown, path: string): unknown {
	return resolveSegs(root, path.split("."));
}

/** Strips script and style blocks, tags and entities, collapsing whitespace. */
export function stripHtml(raw: string): string {
	return raw.replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&(?:#39|#x27|apos);/g, "'").replace(/\s+/g, " ").trim();
}

/** One request with Retry-After handling: on 429/503 waits and retries up to three times. */
async function fetchOnce(runner: Runner, sleep: (ms: number) => Promise<void>, sessionId: string, params: Record<string, unknown>, url: string): Promise<{ wire: Wire; code: number | null }> {
	const extended = needsExtended(params);
	const method = (str(params.method) || "GET").toUpperCase();
	const retryOn = params.retry_after !== false && (method === "GET" || params.retry_after === true);
	const attempt = async (): Promise<{ result: RunResult; config: string; wire: Omit<Wire, "retries"> }> => {
		const response = await netRequest(runner, sessionId, { ...params, url });
		if (response.config) unlinkSync(response.config);
		return { ...response, wire: parseWire(response.result, extended) };
	};
	let current = await attempt();
	let retries = 0;
	while (retries < RETRY_MAX_ATTEMPTS && retryOn && current.result.code === 0 && (current.wire.status === 429 || current.wire.status === 503)) {
		await sleep(retryDelayMs(current.wire.retryAfterRaw));
		retries += 1;
		current = await attempt();
	}
	return { wire: { ...current.wire, retries }, code: current.result.code };
}

/** The body through jq on stdin: curl keeps its own exit code and the write-out trailer never reaches the filter. */
async function filterWithJq(runner: Runner, body: string, filter: string, url: string, params: Record<string, unknown>): Promise<string> {
	if (filter === "") return body;
	const filtered = await runner("jq", [filter], { stdin: body, timeoutMs: 5000 });
	if (filtered.code !== 0) throw new NetRefusal("NET", `jq failed: ${(filtered.stderr.trim().split("\n")[0] ?? "").slice(0, 160)}`, readyCall(url, params));
	return filtered.stdout;
}

/** Renders json_path results: one meta line plus {"path","value"} per path, never the body. */
function renderJsonPaths(status: number, ms: number, rawBody: string, paths: string[], cacheHit: boolean): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		parsed = undefined;
	}
	const meta: Record<string, unknown> = cacheHit ? { cache: "hit", status, ms } : { status, ms };
	meta.tokens_saved = estimateTokens(rawBody);
	const lines = paths.map((p) => JSON.stringify({ path: p, value: parsed === undefined ? null : resolveJsonPath(parsed, p) ?? null }));
	return JSON.stringify(meta) + (lines.length > 0 ? `\n${lines.join("\n")}` : "");
}

/** Renders the HTML body stripped to text: tags, script and style removed, whitespace collapsed. */
function renderText(status: number, ms: number, rawBody: string, params: Record<string, unknown>, cacheHit: boolean): string {
	const maxBytes = clamp(Math.round(num(params.max_bytes, TEXT_BYTES)), 1, 60000);
	const body = tail(stripHtml(rawBody), maxBytes);
	const meta: Record<string, unknown> = cacheHit ? { cache: "hit", status, ms, bytes: Buffer.byteLength(body.body), truncated: body.truncated } : { status, ms, bytes: Buffer.byteLength(body.body), truncated: body.truncated };
	meta.tokens_saved = Math.max(0, estimateTokens(rawBody) - estimateTokens(body.body));
	return JSON.stringify(meta) + (body.body ? `\n${body.body}` : "");
}

/** Picks the renderer for the default request path: json_path, text, or the trimmed body. */
function renderAnswer(status: number, ms: number, rawBody: string, params: Record<string, unknown>, cacheHit: boolean, retries: number): string {
	const paths = jsonPaths(params);
	if (paths.length > 0) return renderJsonPaths(status, ms, rawBody, paths, cacheHit);
	if (params.text === true) return renderText(status, ms, rawBody, params, cacheHit);
	return renderResponse(status, ms, rawBody, params, cacheHit, retries);
}

/** Follows pages over Link rel=next or page offsets, collecting items per json_path. */
async function paginateRequest(runner: Runner, sleep: (ms: number) => Promise<void>, sessionId: string, params: Record<string, unknown>): Promise<string> {
	const mode = str(params.paginate);
	const baseUrl = str(params.url).trim();
	const paths = jsonPaths(params);
	if (mode !== "link_header" && mode !== "offset") throw new NetRefusal("ARGS", `paginate must be "link_header" or "offset", got "${mode || "empty"}"`, readyCall(baseUrl, params));
	if (paths.length === 0) throw new NetRefusal("ARGS", "paginate needs json_path to know what to collect per page", readyCall(baseUrl, params));
	const maxPages = clamp(Math.round(num(params.max_pages, 10)), 1, 1000);
	const pageSize = clamp(Math.round(num(params.page_size, 100)), 1, 10000);
	const pageParam = str(params.page_param) || "page";
	const atPage = (page: number): string => {
		const parsedUrl = new URL(baseUrl);
		parsedUrl.searchParams.set(pageParam, String(page));
		parsedUrl.searchParams.set("page_size", String(pageSize));
		return parsedUrl.toString();
	};
	let url = mode === "offset" ? atPage(1) : baseUrl;
	let pages = 0;
	const items: unknown[] = [];
	let raw = "";
	let next: string | null = null;
	for (;;) {
		const { wire } = await fetchOnce(runner, sleep, sessionId, params, url);
		pages += 1;
		raw += wire.body;
		const before = items.length;
		let parsed: unknown;
		try {
			parsed = JSON.parse(wire.body);
		} catch {
			parsed = undefined;
		}
		for (const path of paths) {
			const value = parsed === undefined ? null : resolveJsonPath(parsed, path) ?? null;
			if (Array.isArray(value)) items.push(...value);
			else if (value !== null) items.push(value);
		}
		const follow = mode === "link_header" ? relNext(wire.link) : items.length === before ? null : atPage(pages + 1);
		if (pages >= maxPages || follow === null) {
			next = follow;
			break;
		}
		url = follow;
	}
	return JSON.stringify({ pages, items: items.length, next, tokens_saved: estimateTokens(raw) }) + "\n" + JSON.stringify(items);
}

/** Renders one response: JSON summary for large bodies, otherwise the trimmed body. */
function renderResponse(status: number, ms: number, rawBody: string, params: Record<string, unknown>, cacheHit: boolean, retries = 0): string {
	const maxBytes = clamp(Math.round(num(params.max_bytes, 4000)), 1, 60000);
	const render = (meta: Record<string, unknown>, bodyText: string, omittedTokens: number): string => {
		meta.tokens_saved = Math.max(0, omittedTokens);
		return JSON.stringify(meta) + (bodyText ? `\n${bodyText}` : "");
	};
	const renderMeta = cacheHit ? { cache: "hit", status, ms } : { status, ms };
	if (params.full !== true) {
		const summary = summarizeJson(rawBody);
		if (summary !== null) {
			const meta = { ...renderMeta, ...summary.meta };
			return render(meta, summary.lines.join("\n"), estimateTokens(rawBody));
		}
	}
	const body = tail(rawBody, maxBytes);
	const meta: Record<string, unknown> = { ...renderMeta, bytes: Buffer.byteLength(body.body), truncated: body.truncated };
	if (retries > 0) meta.retries = retries;
	return render(meta, body.body, estimateTokens(rawBody) - estimateTokens(body.body));
}

export function register(pi: Api, deps: NetDeps = {}): void {
	const runner = deps.run ?? run;
	const now = deps.now ?? (() => Date.now());
	const caches = new Map<string, Map<string, CacheEntry>>();
	pi.registerTool({
		name: "eval-net",
		label: "eval-net",
		description: "Network request: timeouts, retries, secret from pass, output trimmed to what matters. For API calls, downloads and availability checks instead of hand-written curl. With search, runs a web search through the injected provider.",
		parameters: pi.zod.object({
			url: pi.zod.string().optional().describe("The address of the request, with its scheme."),
			search: pi.zod.string().max(200).optional().describe("A web search instead of a request to one address."),
			limit: pi.zod.number().int().min(1).max(20).optional().describe("Most search results to return, 20 at most."),
			no_cache: pi.zod.boolean().optional().describe("True to ask the network again instead of the answer of the last minutes."),
			full: pi.zod.boolean().optional().describe("True for the whole document; the default keeps the part that matters."),
			method: pi.zod.string().optional().describe("GET, POST, PUT, PATCH or DELETE; POST when json is given."),
			json: pi.zod.string().optional().describe("The body of the request as JSON text."),
			pass_name: pi.zod.string().optional().describe("Path of the entry in the password store whose secret goes into the Authorization header."),
			jq: pi.zod.string().optional().describe("A jq expression that picks the part of a JSON answer to show."),
			header: pi.zod.string().optional().describe("Request headers, one per line, as Name: value."),
			connect_s: pi.zod.number().optional(),
			read_s: pi.zod.number().optional(),
			max_bytes: pi.zod.number().optional(),
			retries: pi.zod.number().optional(),
			json_path: pi.zod.union([pi.zod.string(), pi.zod.array(pi.zod.string())]).optional(),
			paginate: pi.zod.string().optional(),
			page_param: pi.zod.string().optional(),
			page_size: pi.zod.number().optional(),
			max_pages: pi.zod.number().optional(),
			retry_after: pi.zod.boolean().optional(),
			probe: pi.zod.boolean().optional(),
			health: pi.zod.boolean().optional(),
			text: pi.zod.boolean().optional(),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx: ToolContext) {
			try {
				if (params.search !== undefined) {
					const { results, shown } = await netSearch({ ...deps, search: deps.search ?? defaultSearch(runner) }, params);
					return text(JSON.stringify({ results, shown, tokens_saved: 0 }));
				}
				const sleep = deps.sleep ?? (async (ms: number) => {
					const { promise, resolve } = Promise.withResolvers<void>();
					setTimeout(resolve, ms);
					return promise;
				});
				const sessionId = sessionIdOf(ctx);
				const url = str(params.url).trim();
				if (params.paginate !== undefined) return text(await paginateRequest(runner, sleep, sessionId, params));
				if (params.health === true || params.probe === true) {
					const { wire } = await fetchOnce(runner, sleep, sessionId, params, url);
					const meta = params.health === true
						? { up: wire.status >= 200 && wire.status < 400, status: wire.status, ms: wire.ms, retries: wire.retries }
						: { status: wire.status, size_bytes: wire.contentLength > 0 ? wire.contentLength : wire.sizeBytes, content_type: wire.contentType || null, last_modified: wire.lastModified || null, retries: wire.retries };
					return text(JSON.stringify({ ...meta, tokens_saved: 0 }));
				}
				if (str(params.jq) !== "" && (params.json_path !== undefined || params.text === true)) {
					throw new NetRefusal("ARGS", "jq already shapes the body; json_path and text resolve the raw body in-process", readyCall(url, params));
				}
				const method = (str(params.method) || "GET").toUpperCase();
				const headers = Array.isArray(params.header) ? params.header.map(str).filter((h) => h.trim()) : str(params.header).split(/\n/).filter((h) => h.trim());
				const cacheKey = `${method}\u0000${url}\u0000${headers.join("\n")}`;
				const canCache = method === "GET" && params.no_cache !== true;
				if (canCache) {
					const hit = caches.get(sessionId)?.get(cacheKey);
					if (hit !== undefined && hit.expires > now()) {
						return text(renderAnswer(hit.status, 0, hit.body, params, true, 0));
					}
				}
				const { wire, code } = await fetchOnce(runner, sleep, sessionId, params, url);
				if (code !== null && code !== 0) {
					const error = CURL_ERRORS[code] ?? `curl exited with code ${code}`;
					return refused("NET", error, readyCall(url, params));
				}
				const rawBody = await filterWithJq(runner, wire.body, str(params.jq), url, params);
				const status = wire.status;
				if (canCache) {
					let perSession = caches.get(sessionId);
					if (perSession === undefined) {
						perSession = new Map();
						caches.set(sessionId, perSession);
					}
					perSession.set(cacheKey, { status, body: rawBody, expires: now() + CACHE_TTL_MS });
				}
				return text(renderAnswer(status, wire.ms, rawBody, params, false, wire.retries));
			} catch (error) {
				if (error instanceof NetRefusal) return refused(error.code, error.reason, error.readyCall);
				return refused("HOST", "the request could not be started: " + (error instanceof Error ? error.message : String(error)), readyCall(str(params.url).trim(), params));
			}
		},
	});
}
