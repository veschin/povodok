/**
 * eval-rg: controlled full-text search via ripgrep.
 * Contract MVP 5.7: hard argument limits, absolute roots only, paged output.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { estimateTokens, num, refused, run, str, tail, text, type Api, type RunResult, type Runner, type ToolDefinition, type ToolResult } from "../runtime";

export interface Deps {
	run?: Runner;
	now?: () => number;
}

export const DEFAULT_LIMIT = 60;
export const DEFAULT_PER_FILE = 20;
export const MAX_LIMIT = 500;
export const SUMMARY_FILES = 20;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_FILESIZE = "2M";
const MAX_DEPTH = 12;

const home = (): string => {
	try {
		return homedir();
	} catch {
		return "";
	}
};

const EXAMPLE_ROOT = "/home/user/project/src";
/** The ready call a refusal names: the same tool call with valid arguments. */
const readyCall = (pattern: string, root: string): string =>
	`eval-rg -j '{"pattern": "${pattern.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}", "root": "${root.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"}'`;

/** The ready call for the next page of the same search. */
const pageCall = (patterns: string[], root: string, page: number): string => {
	const esc = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	return `eval-rg -j '{"patterns": [${patterns.map((p) => `"${esc(p)}"`).join(", ")}], "root": "${esc(root)}", "page": ${page}}'`;
};

/** Validates the request; returns a refusal with a ready valid command. */
export function validateParams(pattern: string, root: string): ToolResult | null {
	if (pattern.trim().length === 0) {
		return refused("ARGS", "the search pattern is empty", readyCall("export", root.length > 0 ? root : EXAMPLE_ROOT));
	}
	if (!root.startsWith("/")) {
		return refused("ARGS", `the search root must be an absolute path, got "${root}"`, readyCall(pattern, EXAMPLE_ROOT));
	}
	if (root === "/" || root === home()) {
		return refused("ARGS", `the root "${root}" is too broad; name a project directory`, readyCall(pattern, EXAMPLE_ROOT));
	}
	if (!existsSync(root)) {
		return refused("ARGS", `the root "${root}" does not exist`, readyCall(pattern, EXAMPLE_ROOT));
	}
	return null;
}

/** Top-level parameters eval-rg accepts; anything else is refused. */
export const VALID_KEYS = [
	"pattern", "patterns", "root", "glob", "limit", "per_file", "around", "count_only",
	"case", "timeout_s", "fixed", "files", "skip", "page", "summary_only",
] as const;

/** Makes a printed path relative to root; non-path text is untouched. */
export const relativeLine = (line: string, root: string): string =>
	root.length > 1 && line.startsWith(root + "/") ? line.slice(root.length + 1) : line;

/** Builds the rg argument list per contract MVP 5.7. */
export function buildArgs(opts: {
	patterns: string[];
	root: string;
	per_file: number;
	fixed: boolean;
	files: boolean;
	around: number;
	count_only: boolean;
	caseSensitive: boolean;
	globs?: string[];
}): string[] {
	const args = [
		"--line-number",
		"--no-heading",
		"--color",
		"never",
		"--max-filesize",
		MAX_FILESIZE,
		"--max-depth",
		String(MAX_DEPTH),
	];
	for (const g of opts.globs ?? []) args.push("--glob", g);
	if (!opts.caseSensitive) args.push("--smart-case");
	if (opts.fixed) args.push("--fixed-strings");
	if (opts.around > 0) args.push("--context", String(opts.around));
	if (!opts.files && !opts.count_only) args.push("--max-count", String(opts.per_file));
	if (opts.count_only) args.push("--count");
	if (opts.files) {
		args.push("--files");
		args.push(opts.root);
	} else {
		for (const pattern of opts.patterns) args.push("--regexp", pattern);
		args.push(opts.root);
	}
	return args;
}

export function register(pi: Api, deps: Deps = {}): void {
	const doRun = deps.run ?? run;
	const now = deps.now ?? (() => Date.now());

	const definition: ToolDefinition = {
		name: "eval-rg",
		label: "eval-rg",
		description:
			'Search a project directory with ripgrep. Use to find code, files or string occurrences; root must be absolute. Example: eval-rg {"pattern": "export", "root": "/home/user/project/src"}',
		parameters: pi.zod.object({
			pattern: pi.zod.string().optional(),
			patterns: pi.zod.array(pi.zod.string()).optional(),
			root: pi.zod.string(),
			limit: pi.zod.number().optional(),
			per_file: pi.zod.number().optional(),
			around: pi.zod.number().optional(),
			count_only: pi.zod.boolean().optional(),
			case: pi.zod.boolean().optional(),
			timeout_s: pi.zod.number().optional(),
			fixed: pi.zod.boolean().optional(),
			files: pi.zod.boolean().optional(),
			skip: pi.zod.number().optional(),
			page: pi.zod.number().optional(),
			summary_only: pi.zod.boolean().optional(),
			glob: pi.zod.union([pi.zod.string(), pi.zod.array(pi.zod.string())]).optional(),
		}),
		execute: async (
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: undefined,
			ctx,
		) => {
			const root = str(params.root);
			const unknown = Object.keys(params).filter((k) => !(VALID_KEYS as readonly string[]).includes(k));
			if (unknown.length > 0) {
				return refused(
					"ARGS",
					`unknown parameter ${unknown.map((k) => `"${k}"`).join(", ")}; valid parameters are ${VALID_KEYS.map((k) => `"${k}"`).join(", ")}`,
					readyCall(str(params.pattern) || (Array.isArray(params.patterns) && params.patterns.length > 0 ? str(params.patterns[0]) : "") || "export", root.length > 0 ? root : EXAMPLE_ROOT),
				);
			}
			const globs = params.glob === undefined
				? []
				: Array.isArray(params.glob) ? params.glob.map(str) : [str(params.glob)];
			const patterns = Array.isArray(params.patterns) ? params.patterns.map(str) : null;
			if (patterns !== null && (patterns.length === 0 || patterns.some((p) => p.trim().length === 0))) {
				return refused("ARGS", "every entry in patterns must be a non-empty string", readyCall(patterns[0] ?? "export", root.length > 0 ? root : EXAMPLE_ROOT));
			}
			const pattern = patterns !== null ? patterns[0] : str(params.pattern);
			const refusal = validateParams(pattern, root);
			if (refusal !== null) return refusal;

			let limit = Math.trunc(num(params.limit, DEFAULT_LIMIT));
			if (!Number.isFinite(limit) || limit < 1) limit = 1;
			if (limit > MAX_LIMIT) limit = MAX_LIMIT;
			const skip = params.page !== undefined
				? Math.max(0, Math.trunc(num(params.page, 0)))
				: Math.max(0, Math.trunc(num(params.skip, 0)));
			const fixed = params.fixed !== false;
			const files = params.files === true;
			const summaryOnly = params.summary_only === true;
			const caseSensitive = params.case === true;
			const countOnly = params.count_only === true;
			const around = Math.max(0, Math.trunc(num(params.around, 0)));
			let perFile = Math.trunc(num(params.per_file, DEFAULT_PER_FILE));
			if (!Number.isFinite(perFile) || perFile < 1) perFile = 1;
			if (perFile > MAX_LIMIT) perFile = MAX_LIMIT;
			const usePatterns = patterns ?? [pattern];
			const timeoutS = num(params.timeout_s, DEFAULT_TIMEOUT_MS / 1000);
			const timeoutMs = Number.isFinite(timeoutS) && timeoutS > 0 ? Math.trunc(timeoutS * 1000) : DEFAULT_TIMEOUT_MS;

			const args = buildArgs({ patterns: usePatterns, root, per_file: perFile, fixed, files, around, count_only: countOnly, caseSensitive, globs });
			const started = now();
			let result: RunResult;
			try {
				result = await doRun("rg", args, { cwd: ctx.cwd, timeoutMs });
			} catch (error) {
				return refused("HOST", "rg could not be started: " + (error instanceof Error ? error.message : String(error)), readyCall(pattern, root));
			}
			const ms = now() - started;

			const allLines = result.stdout.length > 0
				? result.stdout.split("\n").filter((line) => line.length > 0).map((line) => relativeLine(line, root))
				: [];

			if (countOnly) {
				// rg --count prints "file: count" lines; the body ranks files, no match lines.
				const counts: Array<[string, number]> = [];
				for (const line of allLines) {
					const m = /^(.*):(\d+)$/u.exec(line);
					if (m !== null) counts.push([m[1], Number(m[2])]);
				}
				counts.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
				const total = counts.reduce((sum, [, c]) => sum + c, 0);
				const summaryLines = counts.slice(0, SUMMARY_FILES).map(([file, count]) => `${file}: ${count}`);
				if (counts.length > SUMMARY_FILES) summaryLines.push(`and ${counts.length - SUMMARY_FILES} more files`);
				const hidden = counts.slice(SUMMARY_FILES).map(([file, count]) => `${file}: ${count}`).join("\n");
				const summary: Record<string, unknown> = {
					matches: total, shown: 0, skipped: skip, more: false, files: counts.length, code: result.code, ms,
					tokens_saved: estimateTokens(hidden),
				};
				if (counts.length > 0) summary.next = `read ${counts[0][0]}`;
				return text(JSON.stringify(summary) + (summaryLines.length > 0 ? "\n" + summaryLines.join("\n") : ""));
			}

			const matchLine = (line: string): boolean => /:\d+:/u.test(line);
			const page = allLines.slice(skip, skip + limit);
			const shown = page.length;
			const more = allLines.length > skip + limit;
			const matches = around > 0 ? allLines.filter(matchLine).length : allLines.length;

			// Per-file match counts: rg prints "file:line:content" per match; context
			// lines ("file:line- text") never carry the ":" separator after the number.
			const counts = new Map<string, number>();
			if (!files) {
				for (const line of allLines) {
					const m = /^(.*?):\d+:/u.exec(line);
					if (m !== null) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
				}
			}
			const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
			const summaryLines = ranked.slice(0, SUMMARY_FILES).map(([file, count]) => `${file}: ${count}`);
			if (ranked.length > SUMMARY_FILES) summaryLines.push(`and ${ranked.length - SUMMARY_FILES} more files`);

			const bound = tail(page.join("\n"));
			const body = bound.truncated ? bound.body + "\n[output truncated]" : bound.body;
			const cutLines = more ? allLines.slice(skip + limit) : [];
			const omitted = cutLines.join("\n") + (bound.truncated ? page.join("\n").slice(bound.body.length) : "");
			const summary: Record<string, unknown> = {
				matches, shown, skipped: skip, more, files: ranked.length, code: result.code, ms,
				tokens_saved: estimateTokens(omitted),
			};
			if (more) summary.next_page = skip + limit;
			// Per-pattern hit counts: how many match lines each pattern matches.
			if (patterns !== null && !files) {
				const perPattern: Record<string, number> = {};
				for (const p of usePatterns) perPattern[p] = 0;
				for (const line of allLines) {
					const m = /^(.*?):\d+:(.*)$/u.exec(line);
					if (m === null) continue;
					for (const p of usePatterns) {
						const hit = fixed
							? m[2].includes(p)
							: (() => { try { return new RegExp(p).test(m[2]); } catch { return false; } })();
						if (hit) perPattern[p] += 1;
					}
				}
				summary.patterns = perPattern;
			}
			// The ready call for the most useful next step.
			if (more) {
				summary.next = pageCall(usePatterns, root, skip + limit);
			} else if (files) {
				const first = page[0];
				if (first !== undefined) summary.next = `read ${first}`;
			} else if (matches > 0) {
				const first = page.find(matchLine) ?? allLines.find(matchLine);
				const m = first !== undefined ? /^(\S+?):(\d+):/u.exec(first) : null;
				if (m !== null) summary.next = `read ${m[1]}:${m[2]}`;
			}
			if (summaryOnly) {
				return text(JSON.stringify(summary) + (summaryLines.length > 0 ? "\n" + summaryLines.join("\n") : ""));
			}
			const resultText =
				JSON.stringify(summary) +
				"\n" +
				(summaryLines.length > 0 ? summaryLines.join("\n") + "\n" : "") +
				body;
			return text(resultText);
		},
	};

	pi.registerTool(definition);
}
