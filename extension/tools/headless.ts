/**
 * eval-headless: run a command in a private Xvfb, with no access to the live desktop.
 * MVP contract 6.10: policy screening, class limits, timeout, bounded output.
 */
import { readFile } from "node:fs/promises";
import {
	estimateTokens,
	fail,
	num,
	run,
	sessionIdOf,
	str,
	tail,
	type Api,
	type Runner,
	type ToolDefinition,
	type ToolResult,
} from "../runtime";
import { classifyCommand, limitsFor } from "../../src/defaults";
import { screenCommand } from "../../src/policy";
import { getVerdict, startedPids } from "../../src/verdict";
import { ensureXvfb, stopXvfb } from "../runtime";
import { ensureSandbox } from "../../src/sandbox";
import type { Verdict } from "../../src/contract";

export interface Deps {
	run?: Runner;
	verdict?: (sessionId: string, path: string | null) => Verdict;
	/** The private display of a session; resolved before the command runs. Defaults to the session Xvfb. */
	display?: (sessionId: string) => { display: string } | Promise<{ display: string }>;
	sandbox?: (sessionId: string) => { root: string };
	readImage?: (path: string) => Promise<Uint8Array>;
	/** Overridable sleep for wait_ms and window polling. */
	sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_S = 120;

/** Keys of the live desktop environment the child must never see. */
const DESKTOP_ENV_KEYS = ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"] as const;

/** Environment for the child: private display, no live desktop variables. */
function headlessEnv(display: string): NodeJS.ProcessEnv {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of DESKTOP_ENV_KEYS) delete env[key];
	env["DISPLAY"] = display;
	env["WAYLAND_DISPLAY"] = undefined;
	env["HYPRLAND_INSTANCE_SIGNATURE"] = undefined;
	return env;
}

/** A tool result content block that may carry an image next to the text. */
export type ImageBlock = { type: "image"; data: string; mimeType: string };
export type ResultWithImage = ToolResult;

/** One screenshot slot per session: shot-1, shot-2, ... inside the sandbox. */
const shotCounters = new Map<string, number>();

/** Refusal for a failed capture: names the missing/failing tool and keeps the command result. */
function shotRefusal(tool: string, detail: string, commandResult: string): ResultWithImage {
	return fail(
		`Refused: the screenshot could not be taken: \`${tool}\` ${detail}.\nThe command result:\n${commandResult}`,
	);
}

/**
 * Captures the display after the command: `import -window root` on the private
 * Xvfb, resized to at most 1024 px width, stored as shot-<n>.png in the sandbox.
 * Returns the image content block plus the path line, or a refusal.
 */
	async function takeShot(
	doRun: Runner,
	opts: {
		sessionId: string;
		magickArgs: string[];
		cwd: string;
		env: NodeJS.ProcessEnv;
		nice: number;
		sandboxRoot: string;
		readImage: (path: string) => Promise<Uint8Array>;
	},
	commandResult: string,
): Promise<ResultWithImage | { path: string; index: number; image: ImageBlock }> {
	const n = (shotCounters.get(opts.sessionId) ?? 0) + 1;
	shotCounters.set(opts.sessionId, n);
	const png = `${opts.sandboxRoot}/shot-${n}.png`;
	const bounds = { cwd: opts.cwd, env: opts.env, timeoutMs: 10_000, nice: opts.nice };
	const captured = await doRun("import", ["-window", "root", png], bounds);
	if (captured.code !== 0) {
		return shotRefusal("import", `is missing or failed with code=${captured.code ?? "launch error"}`, commandResult);
	}
	const resized = await doRun("magick", [png, ...opts.magickArgs, png], bounds);
	if (resized.code !== 0) {
		return shotRefusal("magick", `resize failed with code=${resized.code ?? "launch error"}`, commandResult);
	}
	const bytes = await opts.readImage(png);
	return {
		path: png,
		index: n,
		image: { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" },
	};
}

// ---- observation helpers shared by eval-gui and eval-headless

/** Optional post-command observation of the captured screen and the window list. */
export interface ObserveParams {
	ocr?: boolean;
	windows?: boolean;
	wait_ms?: number;
}

/** A crop rectangle in the unresized screenshot. */
export interface CropRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Narrows the optional observe object from untyped tool params. */
export function asObserve(value: unknown): ObserveParams | undefined {
	return typeof value === "object" && value !== null && ("ocr" in value || "windows" in value || "wait_ms" in value)
		? (value as ObserveParams)
		: undefined;
}

/** Reads an optional wait_window object; a usable title gives `{ title, timeoutMs }`. */
export function readWaitWindow(value: unknown): { title: string; timeoutMs: number } | undefined {
	if (typeof value !== "object" || value === null || !("title" in value)) return undefined;
	const title: unknown = value.title;
	if (typeof title !== "string" || title.length === 0) return undefined;
	const timeout: unknown = "timeout_ms" in value ? value.timeout_ms : undefined;
	return { title, timeoutMs: Math.max(0, num(timeout, 10_000)) };
}

/** Reads an optional crop object; anything incomplete gives undefined. */
export function readCrop(value: unknown): CropRect | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const r = value as Record<string, unknown>;
	const x = num(r.x, Number.NaN);
	const y = num(r.y, Number.NaN);
	const w = num(r.w, Number.NaN);
	const h = num(r.h, Number.NaN);
	if (![x, y, w, h].every(Number.isFinite)) return undefined;
	return { x, y, w, h };
}

/** magick arguments between the png paths: crop first, then the width cap. */
export function shotMagickArgs(crop: CropRect | undefined, scaleW: number): string[] {
	if (crop) return ["-crop", `${crop.w}x${crop.h}+${crop.x}+${crop.y}`, "+repage", "-resize", `${scaleW}x>`];
	return ["-resize", `${scaleW}x>`];
}

/** Parses tesseract TSV into `[text, centreX, centreY]` lines sorted top to bottom. */
export function parseTesseractTsv(tsv: string): Array<[string, number, number]> {
	interface Line {
		words: string[];
		minL: number;
		minT: number;
		maxR: number;
		maxB: number;
	}
	const lines = new Map<string, Line>();
	for (const row of tsv.split("\n")) {
		const cols = row.split("\t");
		if (cols.length < 12 || cols[0] !== "5") continue;
		const word = cols[11].trim();
		if (word.length === 0) continue;
		const key = `${cols[2]}_${cols[3]}_${cols[4]}`;
		const left = Number(cols[6]);
		const top = Number(cols[7]);
		const width = Number(cols[8]);
		const height = Number(cols[9]);
		const line = lines.get(key) ?? { words: [], minL: left, minT: top, maxR: left + width, maxB: top + height };
		line.words.push(word);
		line.minL = Math.min(line.minL, left);
		line.minT = Math.min(line.minT, top);
		line.maxR = Math.max(line.maxR, left + width);
		line.maxB = Math.max(line.maxB, top + height);
		lines.set(key, line);
	}
	return [...lines.values()]
		.map((line): [string, number, number] => [
			line.words.join(" "),
			Math.round((line.minL + line.maxR) / 2),
			Math.round((line.minT + line.maxB) / 2),
		])
		.sort((a, b) => a[2] - b[2] || a[1] - b[1]);
}

/** Titles of a `hyprctl -j clients` JSON array; empty or missing titles dropped. */
export function parseWindowTitles(json: string): string[] {
	try {
		const clients: unknown = JSON.parse(json);
		if (!Array.isArray(clients)) return [];
		const titles: string[] = [];
		for (const c of clients) {
			if (typeof c !== "object" || c === null || !("title" in c)) continue;
			const title: unknown = c.title;
			if (typeof title === "string" && title.length > 0) titles.push(title);
		}
		return titles;
	} catch {
		return [];
	}
}

/** Outcome of waiting for a window: the hit with its geometry, or the titles seen. */
export interface WaitWindowResult {
	found: boolean;
	ms: number;
	window?: { title: string; x: number; y: number; w: number; h: number };
	windows?: string[];
}

/** Polls `hyprctl -j clients` every 200 ms until a title contains the needle or the timeout passes. */
export async function waitWindow(
	doRun: Runner,
	opts: {
		title: string;
		timeoutMs: number;
		env: NodeJS.ProcessEnv;
		nice: number;
		sleep: (ms: number) => Promise<void>;
	},
): Promise<WaitWindowResult> {
	const bounds = { env: opts.env, timeoutMs: 10_000, nice: opts.nice };
	const start = Date.now();
	for (;;) {
		const r = await doRun("hyprctl", ["-j", "clients"], bounds);
		const titles: string[] = [];
		let window: WaitWindowResult["window"] | undefined;
		try {
			const clients: unknown = JSON.parse(r.stdout);
			if (Array.isArray(clients)) {
				for (const c of clients as Array<Record<string, unknown>>) {
					const title = typeof c.title === "string" ? c.title : "";
					if (title.length > 0) titles.push(title);
					if (window === undefined && title.includes(opts.title)) {
						window = { title, x: Number(c.x), y: Number(c.y), w: Number(c.width), h: Number(c.height) };
					}
				}
			}
		} catch {
			titles.length = 0;
		}
		if (window) return { found: true, ms: Date.now() - start, window };
		if (Date.now() - start >= opts.timeoutMs) return { found: false, ms: Date.now() - start, windows: titles };
		await opts.sleep(200);
	}
}

/** AE of `magick compare` decides a change; the trimmed difference geometry gives the box `[x, y, w, h]`. */
export async function diffShots(
	doRun: Runner,
	prev: string,
	cur: string,
	opts: { env: NodeJS.ProcessEnv; nice: number },
): Promise<{ changed: boolean; box?: [number, number, number, number] }> {
	const bounds = { env: opts.env, timeoutMs: 10_000, nice: opts.nice };
	const compared = await doRun("magick", ["compare", "-metric", "AE", "-fuzz", "8%", prev, cur, "null:"], bounds);
	const ae = Number((compared.stderr ?? "").trim());
	if (!(ae > 0)) return { changed: false };
	const geomed = await doRun(
		"magick",
		[prev, cur, "-compose", "difference", "-composite", "-threshold", "10%", "-trim", "-format", "%@", "info:"],
		bounds,
	);
	const m = /^(\d+)x(\d+)\+(\d+)\+(\d+)/.exec((geomed.stdout ?? "").trim());
	return m ? { changed: true, box: [Number(m[3]), Number(m[4]), Number(m[1]), Number(m[2])] } : { changed: true };
}

/** One `Observe:` payload: OCR lines with centre coordinates and/or window titles. */
export async function runObservations(
	doRun: Runner,
	png: string | null,
	observe: ObserveParams,
	opts: { env: NodeJS.ProcessEnv; nice: number; sleep: (ms: number) => Promise<void> },
): Promise<{ ocr?: Array<[string, number, number]>; windows?: string[] }> {
	const out: { ocr?: Array<[string, number, number]>; windows?: string[] } = {};
	if (observe.wait_ms !== undefined && observe.wait_ms > 0) await opts.sleep(observe.wait_ms);
	const bounds = { env: opts.env, timeoutMs: 10_000, nice: opts.nice };
	if (observe.ocr && png) {
		const r = await doRun("tesseract", [png, "-", "-l", "eng+rus", "tsv"], bounds);
		out.ocr = parseTesseractTsv(r.stdout);
	}
	if (observe.windows) {
		const r = await doRun("hyprctl", ["-j", "clients"], bounds);
		out.windows = parseWindowTitles(r.stdout);
	}
	return out;
}

/** Real-time sleep, overridable in tests through `deps.sleep`. */
export const delayMs = (ms: number): Promise<void> => {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
};

/** One model-facing meta line: `label: {json}` with a saved-token estimate. */
export function metaLine(label: string, payload: Record<string, unknown>): string {
	return `${label}: ${JSON.stringify({ ...payload, tokens_saved: estimateTokens(JSON.stringify(payload)) })}`;
}

/** Refusal text for policy blocks, each with its reason and a ready replacement. */
function blocksMessage(blocks: Array<{ pattern: string; reason: string; alternative: string }>): string {
	const rows = blocks.map((b) => `- ${b.reason}. Allowed call: \`${b.alternative}\``).join("\n");
	return `Refused: the command is blocked by policy.\n${rows}`;
}

export function register(pi: Api, deps: Deps = {}): void {
	const doRun = deps.run ?? run;
	const verdictFor = deps.verdict ?? ((sessionId: string, path: string | null) => getVerdict(sessionId, { path }));
	const displayFor = deps.display ?? ensureXvfb;
	const sandboxFor = deps.sandbox ?? ((sessionId: string) => ensureSandbox(sessionId));
	const readImage = deps.readImage ?? readFile;

	const definition: ToolDefinition = {
		name: "eval-headless",
		label: "eval-headless",
		description:
			"Run a command in the session's private virtual Xvfb display, without touching the live desktop. Use it when a graphical program must run headless or the window budget is zero. Example: {\"command\": \"chromium --headless --dump-dom about:blank\"}.",
		parameters: pi.zod.object({
			command: pi.zod.string().describe("The program and its arguments, one line; it starts on the virtual display."),
			timeout_s: pi.zod.number().optional().describe("Seconds before the program is stopped."),
			screenshot: pi.zod.boolean().optional().describe("True to return a picture of the display at the end."),
			crop: pi.zod.object({ x: pi.zod.number(), y: pi.zod.number(), w: pi.zod.number(), h: pi.zod.number() }).optional().describe("The rectangle of the picture to keep."),
			scale_w: pi.zod.number().optional().describe("Width in pixels the picture is scaled to."),
			diff_shot: pi.zod.boolean().optional().describe("True to return only the part of the picture that changed."),
			observe: pi.zod
				.object({ ocr: pi.zod.boolean().optional(), windows: pi.zod.boolean().optional(), wait_ms: pi.zod.number().optional() })
				.optional()
				.describe("What to report while the program runs: text read from the screen, the list of windows, and how long to wait."),
		}),
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			try {
				const command = str(params["command"]);
				if (command.trim().length === 0) {
					return fail("Refused: the command is empty. Allowed call: {\"command\": \"chromium --headless --dump-dom about:blank\"}.");
				}
				const sessionId = sessionIdOf(ctx);
				const verdict = verdictFor(sessionId, ctx.cwd);
				const decision = screenCommand(command, { threads: verdict.budget.threads, ownPids: startedPids(sessionId) });
				if (decision.blocks.length > 0) return fail(blocksMessage(decision.blocks));
				const effective = decision.rewritten ?? command;
				const cls = classifyCommand(effective);
				const limits = limitsFor(cls, verdict.profile, { cores: verdict.load.cores, memAvailMb: verdict.load.memAvailMb });
				const display = (await displayFor(sessionId)).display;
				const timeoutS = Math.max(1, num(params["timeout_s"], DEFAULT_TIMEOUT_S));
				const result = await doRun("sh", ["-c", effective], {
					cwd: ctx.cwd,
					env: headlessEnv(display),
					timeoutMs: timeoutS * 1000,
					nice: limits.nice,
				});
				const body = tail([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n"));
				const status = `code=${result.code ?? "launch error"} time=${result.ms} ms${body.truncated ? " output truncated" : ""}`;
				const commandResult = body.body ? `${body.body}\n${status}` : status;
				const observe = asObserve(params["observe"]);
				const crop = readCrop(params["crop"]);
				const scaleW = Math.max(1, num(params["scale_w"], 1024));
				const wantsShot = params["screenshot"] === true || observe !== undefined;
				if (!wantsShot) {
					return { content: [{ type: "text", text: commandResult }] };
				}
				const shot = await takeShot(
					doRun,
					{
						sessionId,
						magickArgs: shotMagickArgs(crop, scaleW),
						cwd: ctx.cwd,
						env: headlessEnv(display),
						nice: limits.nice,
						sandboxRoot: sandboxFor(sessionId).root,
						readImage,
					},
					commandResult,
				);
				if (!("image" in shot)) return shot;
				const lines: string[] = [];
				if (params["diff_shot"] === true && shot.index > 1) {
					const prev = shot.path.replace(/shot-\d+\.png$/, `shot-${shot.index - 1}.png`);
					const d = await diffShots(doRun, prev, shot.path, { env: headlessEnv(display), nice: limits.nice });
					lines.push(metaLine("diff", d.box ? { changed: d.changed, box: d.box } : { changed: d.changed }));
				}
				if (observe) {
					const sleep = deps.sleep ?? delayMs;
					const obs = await runObservations(doRun, shot.path, observe, {
						env: headlessEnv(display),
						nice: limits.nice,
						sleep,
					});
					lines.push(metaLine("observe", obs));
				}
				let text = `${commandResult}\nScreenshot: ${shot.path}`;
				for (const line of lines) text += `\n${line}`;
				return {
					content: [{ type: "text", text }, shot.image],
				} as ResultWithImage;
			} catch (error) {
				return fail(`Refused: the command could not be run: ${error instanceof Error ? error.message : String(error)}.`);
			}
		},
	};

	pi.registerTool(definition);
	pi.on("session_shutdown", () => {
		if (!deps.display) stopXvfb();
	});
}
