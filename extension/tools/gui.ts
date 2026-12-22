/** eval-gui: run a graphical command in the window budget granted to the session. */
import { readFile } from "node:fs/promises";
import { ensureSandbox } from "../../src/sandbox";
import type { Verdict } from "../../src/contract";
import {
	diffShots,
	delayMs,
	asObserve,
	metaLine,
	readCrop,
	readWaitWindow,
	runObservations,
	shotMagickArgs,
	waitWindow,
	type ImageBlock,
	type ResultWithImage,
} from "./headless";
import { screenCommand } from "../../src/policy";
import { getVerdict, startedPids } from "../../src/verdict";
import {
	fail,
	num,
	run as hostRun,
	tail,
	type Api,
	type Runner,
	type RunResult,
	sessionIdOf,
	type ToolContext,
	type ToolResult,
} from "../runtime";

export interface Deps {
	run?: Runner;
	verdict?: (sessionId: string, path: string | null) => Verdict;
	sandbox?: (sessionId: string) => { root: string };
	readImage?: (path: string) => Promise<Uint8Array>;
	/** Overridable sleep for wait_ms and window polling. */
	sleep?: (ms: number) => Promise<void>;
}

/** One screenshot slot per session: shot-1, shot-2, ... inside the sandbox. */
const shotCounters = new Map<string, number>();

const DEFAULT_TIMEOUT_S = 120;
const DEFAULT_DISPLAY = ":1";

const KEYS_TO_STRIP: readonly string[] = ["WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE"];

/** Environment for a graphical command: its own display, no Wayland. */
export function guiEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key of Object.keys(env)) {
		if (KEYS_TO_STRIP.includes(key)) continue;
		const value = env[key];
		if (value !== undefined) result[key] = value;
	}
	result["DISPLAY"] = env["DISPLAY"] && env["DISPLAY"].length > 0 ? env["DISPLAY"] : DEFAULT_DISPLAY;
	return result;
}

/** Core logic of eval-gui, separate from registration for direct checks. */
export async function evalGui(
	params: Record<string, unknown>,
	deps: Deps,
	sessionId: string,
): Promise<ToolResult> {
	const command = typeof params.command === "string" ? params.command.trim() : "";
	if (command.length === 0) {
		return fail("Give a non-empty command for the graphical program.");
	}
	const timeoutS = num(params.timeout_s, DEFAULT_TIMEOUT_S);
	const verdict = deps.verdict
		? deps.verdict(sessionId, null)
		: getVerdict(sessionId, { path: null });
	if (verdict.budget.windows === 0) {
		const causes =
			verdict.presence.signals.length > 0
				? verdict.presence.signals.join("; ")
				: verdict.reasons.length > 0
					? verdict.reasons.join("; ")
					: "the session budget grants no windows";
		return fail(
			`Opening windows is forbidden by the session budget (${causes}). ` +
				"Use the eval-headless tool instead of eval-gui.",
		);
	}
	const decision = screenCommand(command, {
		threads: verdict.budget.threads,
		ownPids: startedPids(sessionId),
	});
	if (decision.blocks.length > 0) {
		return fail(
			"The command is blocked by policy:\n" +
				decision.blocks
					.map((b) => `- ${b.reason}\n  Allowed replacement: ${b.alternative}`)
					.join("\n"),
		);
	}
	const doRun = deps.run ?? hostRun;
	let code: number | null;
	let output: string;
	let ms: number;
	try {
		const result = await doRun("sh", ["-c", command], {
			env: guiEnv(process.env),
			timeoutMs: timeoutS * 1000,
			nice: verdict.budget.nice,
		});
		code = result.code;
		ms = result.ms;
		output = [result.stdout, result.stderr]
			.filter((part) => part.length > 0)
			.join("\n");
	} catch (error) {
		return fail(
			"Running the command failed: " + (error instanceof Error ? error.message : String(error)),
		);
	}
	const body = tail(output);
	const text = body.body.length > 0 ? body.body + "\n" : "";
	const commandResult = `${text}code=${code} time=${ms} ms${body.truncated ? " output truncated" : ""}`;
	const observe = asObserve(params.observe);
	const crop = readCrop(params.crop);
	const scaleW = Math.max(1, num(params.scale_w, 1024));
	const sleep = deps.sleep ?? delayMs;
	const bounds = { env: guiEnv(process.env), timeoutMs: 10_000, nice: verdict.budget.nice };
	const result: ResultWithImage = {
		content: [{ type: "text", text: commandResult }],
		details: { code, ms, truncated: body.truncated },
	};
	const wantsShot = params.screenshot === true || observe !== undefined;
	if (!wantsShot && params.wait_window === undefined) return result;

	let png: string | null = null;
	let image: ImageBlock | undefined;
	const lines: string[] = [];
	if (wantsShot) {
		const n = (shotCounters.get(sessionId) ?? 0) + 1;
		shotCounters.set(sessionId, n);
		const sandboxRoot = (deps.sandbox ?? ensureSandbox)(sessionId).root;
		png = `${sandboxRoot}/shot-${n}.png`;
		let captured: RunResult;
		try {
			captured = await doRun("grim", [png], bounds);
		} catch (error) {
			return fail(
				`Refused: the screenshot could not be taken: \`grim\` is missing or failed (${error instanceof Error ? error.message : String(error)}).\nThe command result:\n${commandResult}`,
			);
		}
		if (captured.code !== 0) {
			return fail(
				`Refused: the screenshot could not be taken: \`grim\` is missing or failed with code=${captured.code ?? "launch error"}.\nThe command result:\n${commandResult}`,
			);
		}
		const resized = await doRun("magick", [png, ...shotMagickArgs(crop, scaleW), png], bounds);
		if (resized.code !== 0) {
			return fail(
				`Refused: the screenshot could not be taken: \`magick\` resize failed with code=${resized.code ?? "launch error"}.\nThe command result:\n${commandResult}`,
			);
		}
		const bytes = await (deps.readImage ?? readFile)(png);
		image = { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" };
		if (params.diff_shot === true && n > 1) {
			const d = await diffShots(doRun, `${sandboxRoot}/shot-${n - 1}.png`, png, {
				env: bounds.env,
				nice: verdict.budget.nice,
			});
			lines.push(metaLine("diff", d.box ? { changed: d.changed, box: d.box } : { changed: d.changed }));
		}
	}
	if (observe) {
		const obs = await runObservations(doRun, png, observe, { env: process.env, nice: verdict.budget.nice, sleep });
		lines.push(metaLine("observe", obs));
	}
	let retryCall: string | undefined;
	const waitWindowParams = readWaitWindow(params.wait_window);
	if (waitWindowParams) {
		const found = await waitWindow(doRun, {
			title: waitWindowParams.title,
			timeoutMs: waitWindowParams.timeoutMs,
			env: process.env,
			nice: verdict.budget.nice,
			sleep,
		});
		lines.push(
			metaLine(
				"wait_window",
				found.found ? { found: true, ms: found.ms, window: found.window } : { found: false, ms: found.ms, windows: found.windows },
			),
		);
		if (!found.found) {
			retryCall = `Call: eval-gui ${JSON.stringify({
				command,
				wait_window: { title: waitWindowParams.title, timeout_ms: waitWindowParams.timeoutMs },
			})}`;
		}
	}
	let resultText = commandResult;
	if (png) resultText += `\nScreenshot: ${png}`;
	for (const line of lines) resultText += `\n${line}`;
	if (retryCall) resultText += `\n${retryCall}`;
	const content: Array<{ type: "text"; text: string } | ImageBlock> = [{ type: "text", text: resultText }];
	if (image) content.push(image);
	return { content, details: { code, ms, truncated: body.truncated } } as ResultWithImage;
}

/** Registers the eval-gui tool in the host. */
export function register(pi: Api, deps: Deps = {}): void {
	pi.registerTool({
		name: "eval-gui",
		label: "eval-gui",
		description:
			"Run a graphical command on the session display when the window budget allows windows; otherwise use eval-headless. Example: {\"command\": \"xeyes\"}.",
		parameters: pi.zod.object({
			command: pi.zod.string().describe("The program and its arguments, one line; its window opens on the desktop of the session."),
			timeout_s: pi.zod.number().optional().describe("Seconds before the program is stopped."),
			screenshot: pi.zod.boolean().optional().describe("True to return a picture of the window at the end."),
			crop: pi.zod.object({ x: pi.zod.number(), y: pi.zod.number(), w: pi.zod.number(), h: pi.zod.number() }).optional().describe("The rectangle of the picture to keep."),
			scale_w: pi.zod.number().optional().describe("Width in pixels the picture is scaled to."),
			diff_shot: pi.zod.boolean().optional().describe("True to return only the part of the picture that changed."),
			observe: pi.zod
				.object({ ocr: pi.zod.boolean().optional(), windows: pi.zod.boolean().optional(), wait_ms: pi.zod.number().optional() })
				.optional()
				.describe("What to report while the program runs: text read from the screen, the list of windows, and how long to wait."),
			wait_window: pi.zod.object({ title: pi.zod.string(), timeout_ms: pi.zod.number().optional() }).optional().describe("Wait for a window whose title contains the text, at most timeout_ms milliseconds."),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx: ToolContext): Promise<ToolResult> {
			return evalGui(params ?? {}, deps, sessionIdOf(ctx));
		},
	});
}
