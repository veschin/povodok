// Session statistics of one live scenario: tool calls by name, tokens, wall time.
// Usage: bun tools/live-stats.ts <scenario-dir> [<scenario-dir>...]
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}
interface Entry {
	timestamp?: string;
	message?: {
		role?: string;
		usage?: Usage;
		content?: Array<{ type: string; name?: string; arguments?: { command?: string } }>;
	};
}
export interface Stats {
	calls: number;
	byTool: string;
	/** Calls of eval-* tools, which the host mounts inside the command tool. */
	proxyCalls: number;
	output: number;
	/** Input and cache-read tokens of every request. */
	input: number;
	seconds: number;
}

/**
 * Directory that holds the transcript of a session that ran in `dir`. The host names it after the
 * working directory (relative to the home directory under it) and pads the name with dashes.
 */
export function sessionDirOf(dir: string): string {
	const path = dir.replace(/\/$/, "");
	const trim = (value: string): string => value.replaceAll("/", "-").replace(/^-+|-+$/g, "");
	const keys = new Set([path, path.replace(`${homedir()}/`, "")].map(trim));
	const root = join(homedir(), ".omp/agent/sessions");
	const name = readdirSync(root).find((entry) => keys.has(trim(entry)));
	if (name === undefined) throw new Error(`no session directory under ${root} for ${dir}`);
	return join(root, name);
}

/** One scenario that ran with `dir` as its working directory: the host files the transcript under that path. */
export function statsOf(dir: string): Stats {
	const sessionDir = sessionDirOf(dir);
	const newest = readdirSync(sessionDir).sort().at(-1) ?? "";
	const entries = readFileSync(join(sessionDir, newest), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Entry);
	const calls: Record<string, number> = {};
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let first = Number.POSITIVE_INFINITY;
	let last = 0;
	let proxyCalls = 0;
	for (const entry of entries) {
		const at = entry.timestamp === undefined ? Number.NaN : Date.parse(entry.timestamp);
		if (!Number.isNaN(at)) {
			first = Math.min(first, at);
			last = Math.max(last, at);
		}
		const usage = entry.message?.usage;
		if (usage) {
			input += usage.input;
			output += usage.output;
			cacheRead += usage.cacheRead;
		}
		for (const block of entry.message?.content ?? []) {
			if (block.type === "toolCall" && block.name) calls[block.name] = (calls[block.name] ?? 0) + 1;
			if (block.type === "toolCall" && /\beval-[a-z]+/.test(block.arguments?.command ?? "")) proxyCalls += 1;
		}
	}
	const byTool = Object.entries(calls)
		.sort((a, b) => b[1] - a[1])
		.map(([name, n]) => `${name} ${n}`)
		.join(", ");
	return { calls: Object.values(calls).reduce((a, b) => a + b, 0), byTool, proxyCalls, output, input: input + cacheRead, seconds: (last - first) / 1000 };
}

if (import.meta.main) {
	const dirs = process.argv.slice(2).map((d) => resolve(d));
	if (dirs.length === 0) {
		console.error("usage: bun tools/live-stats.ts <scenario-dir>...");
		process.exit(2);
	}
	console.log("| Scenario | Calls | By tool | Output tokens | Input and cache tokens | Seconds |");
	console.log("|---|---|---|---|---|---|");
	for (const dir of dirs) {
		const s = statsOf(dir);
		console.log(`| ${dir.split("/").at(-1)} | ${s.calls} | ${s.byTool} | ${s.output} | ${s.input} | ${s.seconds.toFixed(1)} |`);
	}
}
