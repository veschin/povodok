/**
 * eval-code: symbol-level reading without a shell or a language server.
 * ops: map (project map in at most 300 tokens), outline (declarations of
 * one file), def and callers (declaration and call sites of one symbol).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { homedir } from "node:os";
import { estimateTokens, refused, str, num, type Api, type ToolDefinition, type ToolResult } from "../runtime";

export const MAX_FILES = 40;
export const MAP_TOKEN_CAP = 300;
export const MAX_MATCH_LINES = 100;
export const DEFAULT_LIMIT = 50;

/** Directories never descended into: dependencies, VCS and build output. */
const SKIP_DIRS: Record<string, true> = { node_modules: true, ".git": true, dist: true, target: true, build: true };
const EXTENSIONS: Record<string, true> = {
	ts: true, tsx: true, js: true, jsx: true, mjs: true, cjs: true, py: true, rs: true, go: true,
	java: true, rb: true, c: true, h: true, cpp: true, hpp: true, php: true, kt: true, swift: true, sh: true,
};
/** Declaration keywords recognized on a line (top level or indented). */
const DECL_KEYWORDS = "function|class|const|let|interface|type|def|fn|impl|struct";
const DECL_LINE = new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:${DECL_KEYWORDS})\\s+[A-Za-z_$]`);
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|\.(?:test|spec)\.[a-z]+$/;

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const home = (): string => {
	try {
		return homedir();
	} catch {
		return "";
	}
};

const EXAMPLE_ROOT = "/home/user/project/src";
const readyCall = (op: string, params: Record<string, string>): string => {
	const pairs = Object.entries({ op, ...params }).map(([k, v]) => `"${k}": "${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
	return `eval-code -j '{${pairs.join(", ")}}'`;
};

/** Validates op, root and path; returns a refusal naming a ready valid command. */
export function validateParams(op: string, root: string, path: string): ToolResult | null {
	if (op !== "map" && op !== "outline" && op !== "def" && op !== "callers") {
		return refused("ARGS", `unknown op "${op}"; use map, outline, def or callers`, readyCall("map", { root: EXAMPLE_ROOT }));
	}
	if (op === "outline") {
		if (path.length === 0) return refused("ARGS", "outline needs a file path", readyCall("outline", { path: EXAMPLE_ROOT + "/runtime.ts" }));
		if (!path.startsWith("/")) return refused("ARGS", `the path must be absolute, got "${path}"`, readyCall("outline", { path: EXAMPLE_ROOT + "/runtime.ts" }));
		if (!existsSync(path)) return refused("ARGS", `the file "${path}" does not exist`, readyCall("outline", { path: EXAMPLE_ROOT + "/runtime.ts" }));
		return null;
	}
	if (!root.startsWith("/")) return refused("ARGS", `the root must be an absolute path, got "${root}"`, readyCall(op, { root: EXAMPLE_ROOT, symbol: "main" }));
	if (root === "/" || root === home()) return refused("ARGS", `the root "${root}" is too broad; name a project directory`, readyCall(op, { root: EXAMPLE_ROOT, symbol: "main" }));
	if (!existsSync(root)) return refused("ARGS", `the root "${root}" does not exist`, readyCall(op, { root: EXAMPLE_ROOT, symbol: "main" }));
	return null;
}

interface FileInfo {
	abs: string;
	rel: string;
	ext: string;
	lines: string[];
}

/** Walks root depth-first, skipping ignored and hidden directories, collecting code files. */
export function collectFiles(root: string, cap: number): { files: FileInfo[]; hidden: number } {
	const files: FileInfo[] = [];
	let hidden = 0;
	const walk = (dir: string): void => {
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name.startsWith(".") || SKIP_DIRS[entry.name]) continue;
				walk(abs);
				continue;
			}
			if (!entry.isFile()) continue;
			const dot = entry.name.lastIndexOf(".");
			const ext = dot > 0 ? entry.name.slice(dot + 1).toLowerCase() : "";
			if (!EXTENSIONS[ext]) continue;
			if (files.length >= cap) {
				hidden += 1;
				continue;
			}
			let lines: string[];
			try {
				lines = readFileSync(abs, "utf8").split("\n");
			} catch {
				continue;
			}
			files.push({ abs, rel: relative(root, abs), ext, lines });
		}
	};
	walk(root);
	return { files, hidden };
}

/** Top-level symbol names on a declaration line: keyword followed by a name. */
const symbolOf = (line: string): string | null => {
	const match = line.match(new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:${DECL_KEYWORDS})\\s+([A-Za-z_$][\\w$]*)`));
	return match === null ? null : (match[1] ?? null);
};

/** op "map": files grouped by extension, capped at 40 files and 300 tokens. */
export function projectMap(root: string): ToolResult {
	const { files, hidden } = collectFiles(root, MAX_FILES);
	const byExt = new Map<string, FileInfo[]>();
	for (const file of files) {
		const list = byExt.get(file.ext) ?? [];
		list.push(file);
		byExt.set(file.ext, list);
	}
	const lines: string[] = [];
	let tokens = 0;
	const meta = `map ${root}: ${files.length} files${hidden > 0 ? `, and ${hidden} more files` : ""}`;
	const body: string[] = [];
	const exts = [...byExt.keys()].sort();
	for (const ext of exts) {
		const group = byExt.get(ext) as FileInfo[];
		const total = group.reduce((sum, f) => sum + f.lines.length, 0);
		body.push(`${ext}: ${group.length} files, ${total} lines`);
		for (const file of group) {
			const symbols = file.lines.map(symbolOf).filter((s): s is string => s !== null).slice(0, 3);
			body.push(`  ${file.rel}: ${file.lines.length}${symbols.length > 0 ? ` - ${symbols.join(", ")}` : ""}`);
		}
	}
	for (const line of body) {
		const cost = estimateTokens(line + "\n");
		if (tokens + cost > MAP_TOKEN_CAP && lines.length > 0) break;
		lines.push(line);
		tokens += cost;
	}
	const text = `${meta} tokens_saved ${estimateTokens(lines.join("\n"))}\n${lines.join("\n")}`;
	return { content: [{ type: "text", text }] };
}

/** op "outline": every declaration line of one file as "line: text". */
export function outline(path: string): ToolResult {
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch (error) {
		return refused("ARGS", `the file "${path}" could not be read: ${error instanceof Error ? error.message : String(error)}`, readyCall("outline", { path }));
	}
	const lines = content.split("\n");
	const decls: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (DECL_LINE.test(lines[i] ?? "")) decls.push(`${i + 1}: ${(lines[i] as string).trim()}`);
	}
	const text = `outline ${path}: ${decls.length} declarations tokens_saved ${estimateTokens(decls.join("\n"))}\n${decls.join("\n")}`;
	return { content: [{ type: "text", text }] };
}

interface Hit {
	rel: string;
	line: number;
	text: string;
}

/** Scans the root for declaration or call lines of one symbol; sources rank before tests. */
export function findSymbol(op: "def" | "callers", root: string, symbol: string, limit: number): { hits: Hit[]; more: boolean; scanned: number } {
	const declRe = new RegExp(`\\b(?:${DECL_KEYWORDS})\\s+${escapeRe(symbol)}\\b`);
	const callRe = new RegExp(`\\b${escapeRe(symbol)}\\s*\\(`);
	const { files } = collectFiles(root, 2000);
	const hits: Hit[] = [];
	let scanned = 0;
	for (const file of files) {
		scanned += 1;
		for (let i = 0; i < file.lines.length; i++) {
			const line = file.lines[i] ?? "";
			const isDecl = declRe.test(line);
			if (op === "def" ? isDecl : callRe.test(line) && !isDecl) {
				hits.push({ rel: file.rel, line: i + 1, text: line.trim() });
			}
		}
	}
	const rank = (hit: Hit): number => (TEST_PATH.test(hit.rel) ? 1 : 0);
	hits.sort((a, b) => rank(a) - rank(b) || a.rel.localeCompare(b.rel) || a.line - b.line);
	return { hits: hits.slice(0, limit), more: hits.length > limit, scanned };
}

/** Executes one op; all validation already happened in execute. */
export function runOp(op: string, root: string, path: string, symbol: string, limit: number): ToolResult {
	if (op === "map") return projectMap(root);
	if (op === "outline") return outline(path);
	if (symbol.trim().length === 0) {
		return refused("ARGS", `${op} needs a symbol name`, readyCall(op, { root, symbol: "main" }));
	}
	const { hits, more } = findSymbol(op as "def" | "callers", root, symbol, limit + 1);
	const shown = hits.slice(0, limit);
	if (shown.length === 0) {
		return { content: [{ type: "text", text: `{"matches":0,"tokens_saved":0}` }] };
	}
	const body = shown.map((hit) => `${hit.rel}:${hit.line}: ${hit.text}`);
	const meta = `${op} ${symbol}: ${hits.length} matches${more ? `, shown ${shown.length}` : ""} tokens_saved ${estimateTokens(body.join("\n"))}`;
	const lines = [meta + (more ? ` next_page ${limit}` : ""), ...body];
	return { content: [{ type: "text", text: lines.join("\n") }] };
}

/** Registers the eval-code tool in the host. */
export function register(pi: Api, _deps: Record<string, never> = {}): void {
	const definition: ToolDefinition = {
		name: "eval-code",
		label: "eval-code",
		description:
			'Symbol-level code reading without a shell. ops: "map" (project map, root), "outline" (declarations of one file, path), "def" and "callers" (declaration and call sites of one symbol, root + symbol). Example: eval-code {"op": "map", "root": "/home/user/project/src"}',
		parameters: pi.zod.object({
			op: pi.zod.enum(["map", "outline", "def", "callers"]).describe("map lists the files of a project; outline lists the declarations of one file; def shows where a symbol is declared; callers shows where it is called."),
			root: pi.zod.string().optional().describe("Absolute project directory, for map, def and callers."),
			path: pi.zod.string().optional().describe("Absolute file path, for outline."),
			symbol: pi.zod.string().optional().describe("Name of the function, class or constant, for def and callers."),
			limit: pi.zod.number().optional().describe("Most lines to show; a next_page cursor follows when the list is cut."),
		}),
		execute: async (
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: undefined,
			_ctx,
		) => {
			const op = str(params.op);
			const root = str(params.root);
			const path = str(params.path);
			const symbol = str(params.symbol);
			const refusal = validateParams(op, root, path);
			if (refusal !== null) return refusal;
			let limit = Math.trunc(num(params.limit, DEFAULT_LIMIT));
			if (!Number.isFinite(limit) || limit < 1) limit = 1;
			if (limit > MAX_MATCH_LINES) limit = MAX_MATCH_LINES;
			return runOp(op, root, path, symbol, limit);
		},
	};
	pi.registerTool(definition);
}
