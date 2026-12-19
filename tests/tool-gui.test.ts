/** Tests of eval-gui: injected run and verdict, no windows are opened. */
import { describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import type { Verdict } from "../src/contract";
import { evalGui, register, type Deps } from "../extension/tools/gui";
import type { Api, RunResult, Runner, Schema, ToolDefinition, ToolContext, ZodLike } from "../extension/runtime";

const SESSION = "sess-gui-0001";

interface Call {
	program: string;
	args: string[];
	options?: { env?: Record<string, string | undefined>; timeoutMs?: number; nice?: number };
}

const ok = (stdout = "", code = 0, ms = 42): RunResult => ({
	code,
	stdout,
	stderr: "",
	ms,
	truncated: false,
	command: "x",
});

function makeCtx(): ToolContext {
	return { cwd: "/tmp", sessionManager: { getSessionId: () => SESSION } };
}

const schema: Schema = { optional: () => schema, describe: () => schema, min: () => schema, max: () => schema, int: () => schema };
const zod: ZodLike = { object: () => schema, string: () => schema, number: () => schema, boolean: () => schema, enum: () => schema, union: () => schema, array: () => schema };

function verdictWith(windows: number, signals: string[] = []): Verdict {
	return {
		profile: windows > 0 ? "full" : "minimal",
		budget: { threads: 4, cpuPct: 100, ramMb: 4096, nice: 10, gpu: false, windows, headlessOnly: windows === 0 },
		presence: {
			userState: windows > 0 ? "away" : "active",
			activeWindow: null,
			fullscreen: false,
			game: false,
			monitorsOn: true,
			signals,
		},
		load: { cores: 8, load1: 0, busyCores: 0, cpuBusyPct: 0, memTotalMb: 0, memAvailMb: 0, gpuUtilPct: null },
		rivals: [],
		overlaps: [],
		reasons: signals,
		generatedAt: 0,
		ttlMs: 1000,
	};
}

function scripted(handler: (call: Call) => RunResult | Promise<RunResult>, calls: Call[] = []): Runner {
	return async (program, args, options) => {
		const call: Call = { program, args, options };
		calls.push(call);
		return handler(call);
	};
}

function loadTool(deps: Deps, calls: Call[] = []): ToolDefinition {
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
	};
	register(api, deps);
	if (!captured) throw new Error("eval-gui not registered");
	void calls;
	return captured;
}

type Outcome = { isError?: boolean; text: string };

async function exec(tool: ToolDefinition, params: Record<string, unknown>): Promise<Outcome> {
	const result = await tool.execute("t1", params, undefined, undefined, makeCtx());
	return { isError: result.isError, text: textOf(result) };
}

describe("eval-gui", () => {
	test("windows === 0: refused with the signal reason and the eval-headless replacement", async () => {
		const calls: Call[] = [];
		const tool = loadTool(
			{ run: scripted(() => ok(), calls), verdict: () => verdictWith(0, ["user active: fullscreen window"]) },
			calls,
		);
		const r = await exec(tool, { command: "xterm -e top" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("eval-headless");
		expect(r.text).toContain("fullscreen window");
		expect(calls.length).toBe(0);
	});

	test("windows > 0: the command runs, DISPLAY defaults to :1, WAYLAND_DISPLAY stripped", async () => {
		const calls: Call[] = [];
		const tool = loadTool({ run: scripted(() => ok("done"), calls), verdict: () => verdictWith(1) }, calls);
		const r = await exec(tool, { command: "xeyes" });
		expect(r.isError).toBeUndefined();
		expect(calls.length).toBe(1);
		expect(calls[0].program).toBe("sh");
		expect(calls[0].args[0]).toBe("-c");
		expect(calls[0].args[1]).toBe("xeyes");
		expect(calls[0].options?.env?.["DISPLAY"]).toBe(":1");
		expect(calls[0].options?.env?.["WAYLAND_DISPLAY"]).toBeUndefined();
		expect(r.text).toContain("done");
		expect(r.text).toContain("code=0");
		expect(r.text).toContain("time=42 ms");
	});

	test("empty command: refused", async () => {
		const calls: Call[] = [];
		const tool = loadTool({ run: scripted(() => ok(), calls), verdict: () => verdictWith(1) }, calls);
		for (const command of ["", "   "]) {
			const r = await exec(tool, { command });
			expect(r.isError).toBe(true);
		}
		expect(calls.length).toBe(0);
	});

	test("a block from screenCommand: refused without a launch", async () => {
		const calls: Call[] = [];
		const tool = loadTool({ run: scripted(() => ok(), calls), verdict: () => verdictWith(1) }, calls);
		const r = await exec(tool, { command: "pkill Xorg" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("blocked");
		expect(calls.length).toBe(0);
	});

	test("an existing DISPLAY from the environment is kept", async () => {
		const calls: Call[] = [];
		const tool = loadTool({ run: scripted(() => ok(), calls), verdict: () => verdictWith(1) }, calls);
		const previous = process.env["DISPLAY"];
		process.env["DISPLAY"] = ":9";
		try {
			await exec(tool, { command: "xeyes" });
		} finally {
			if (previous === undefined) delete process.env["DISPLAY"];
			else process.env["DISPLAY"] = previous;
		}
		expect(calls[0].options?.env?.["DISPLAY"]).toBe(":9");
	});

	test("timeout_s defaults to 120 s, an explicit value is passed", async () => {
		const calls: Call[] = [];
		const tool = loadTool({ run: scripted(() => ok(), calls), verdict: () => verdictWith(1) }, calls);
		await exec(tool, { command: "xeyes" });
		expect(calls[0].options?.timeoutMs).toBe(120000);
		await exec(tool, { command: "xeyes", timeout_s: 5 });
		expect(calls[1].options?.timeoutMs).toBe(5000);
	});

	test("an error of the substituted run: a refusal, not an exception", async () => {
		const tool = loadTool({
			run: async () => {
				throw new Error("spawn failed");
			},
			verdict: () => verdictWith(1),
		});
		const r = await exec(tool, { command: "xeyes" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("spawn failed");
	});

	test("nonzero code and merged output reach the answer", async () => {
		const tool = loadTool({
			run: scripted(() => ({ code: 3, stdout: "out", stderr: "error", ms: 7, truncated: false, command: "x" })),
			verdict: () => verdictWith(1),
		});
		const r = await exec(tool, { command: "xeyes" });
		expect(r.isError).toBeUndefined();
		expect(r.text).toContain("out");
		expect(r.text).toContain("error");
		expect(r.text).toContain("code=3");
		expect(r.text).toContain("time=7 ms");
	});
});

type ShotContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface ShotOutcome {
	isError?: boolean;
	content: ShotContent[];
}

/** Runs evalGui directly and returns the raw content blocks. */
async function runShot(
	handler: (call: Call) => RunResult | Promise<RunResult>,
	params: Record<string, unknown>,
	deps: Partial<Deps> = {},
): Promise<ShotOutcome> {
	const result = await evalGui(
		params,
		{
			run: scripted(handler),
			verdict: () => verdictWith(1),
			sandbox: () => ({ root: "/tmp/sbx" }),
			readImage: async () => new Uint8Array([9, 8, 7]),
			...deps,
		},
		SESSION,
	);
	return result as unknown as ShotOutcome;
}

describe("eval-gui screenshot", () => {
	test("screenshot captures with grim, resizes with magick, returns the sandbox path and the image block", async () => {
		const calls: Call[] = [];
		const outcome = await runShot(
			() => ok("done"),
			{ command: "xeyes", screenshot: true },
			{
				run: scripted(() => (calls.length === 1 ? ok("done") : ok()), calls),
				readImage: async () => new Uint8Array([9, 8, 7]),
			},
		);
		expect(calls.length).toBe(3);
		expect(calls[0].program).toBe("sh");
		expect(calls[1].program).toBe("grim");
		expect(calls[1].args[0]).toMatch(/^\/tmp\/sbx\/shot-\d+\.png$/);
		expect(calls[1].options?.env?.["WAYLAND_DISPLAY"]).toBeUndefined();
		expect(calls[2].program).toBe("magick");
		expect(calls[2].args).toEqual([calls[1].args[0], "-resize", "1024x>", calls[1].args[0]]);
		expect(outcome.isError).toBeUndefined();
		const first = outcome.content[0];
		expect(first.type).toBe("text");
		const text = first.type === "text" ? first.text : "";
		expect(text).toContain("done");
		expect(text).toContain(`Screenshot: ${calls[1].args[0]}`);
		expect(outcome.content[1]).toEqual({
			type: "image",
			data: Buffer.from([9, 8, 7]).toString("base64"),
			mimeType: "image/png",
		});
	});

	test("a failing grim is refused, names the tool, keeps the command result", async () => {
		let nth = 0;
		const outcome = await runShot(() => {
			nth += 1;
			return nth === 1 ? ok("kept output") : { ...ok(), code: 1, stderr: "no compositor" };
		}, { command: "xeyes", screenshot: true });
		expect(outcome.isError).toBe(true);
		const first = outcome.content[0];
		const text = first.type === "text" ? first.text : "";
		expect(text).toContain("`grim`");
		expect(text).toContain("kept output");
		expect(outcome.content).toHaveLength(1);
	});

	test("a throwing grim is refused naming the tool without throwing outward", async () => {
		const outcome = await runShot(() => ok("cmd ok"), { command: "xeyes", screenshot: true }, {
			run: async (program) => {
				if (program === "grim") throw new Error("grim: executable not found");
				return ok("cmd ok");
			},
		});
		expect(outcome.isError).toBe(true);
		const first = outcome.content[0];
		const text = first.type === "text" ? first.text : "";
		expect(text).toContain("`grim`");
		expect(text).toContain("grim: executable not found");
	});

	test("a failing magick resize is refused naming magick with the command result", async () => {
		let nth = 0;
		const outcome = await runShot(() => {
			nth += 1;
			return nth === 3 ? { ...ok(), code: 127, stderr: "not found" } : ok("cmd ok");
		}, { command: "xeyes", screenshot: true });
		expect(outcome.isError).toBe(true);
		const first = outcome.content[0];
		const text = first.type === "text" ? first.text : "";
		expect(text).toContain("`magick`");
		expect(text).toContain("cmd ok");
	});

	test("without screenshot only the command runs and the result stays text-only", async () => {
		const outcome = await runShot(() => ok("out"), { command: "xeyes" });
		expect(outcome.isError).toBeUndefined();
		expect(outcome.content).toHaveLength(1);
		expect(outcome.content[0].type).toBe("text");
	});

	test("two screenshots in one session take shot-1 and shot-2 in the sandbox", async () => {
		const paths: string[] = [];
		const run: Runner = async (_program, args) => {
			if (args.length === 1 && String(args[0]).endsWith(".png")) paths.push(String(args[0]));
			return ok();
		};
		const deps: Deps = { run, verdict: () => verdictWith(1), sandbox: () => ({ root: "/tmp/sbx" }), readImage: async () => new Uint8Array([9, 8, 7]) };
		await evalGui({ command: "xeyes", screenshot: true }, deps, SESSION);
		await evalGui({ command: "xeyes", screenshot: true }, deps, SESSION);
		const numbers = paths.map((p) => Number(p.match(/shot-(\d+)\.png$/)?.[1]));
		expect(numbers).toHaveLength(2);
		expect(numbers[1]).toBe(numbers[0] + 1);
	});
});

/** Minimal tesseract TSV: two text lines on different rows. */
const TSV = [
	"level\tpage\tblock\tpar\tline\tword\tleft\ttop\twidth\theight\tconf\ttext",
	"1\t1\t0\t0\t0\t0\t-1\t-1\t-1\t-1\t-1\t-1",
	"5\t1\t1\t1\t1\t1\t100\t200\t120\t20\t95\tSave",
	"5\t1\t1\t1\t1\t2\t230\t200\t60\t20\t95\tproject",
	"5\t1\t1\t1\t2\t1\t400\t300\t80\t20\t90\tCancel",
	"",
].join("\n");

/** Runner for a full shot pipeline: sh, grim, magick, then optional tesseract/hyprctl and diff passes. */
function observeRunner(tsv = TSV, clients = '[{"title":"xterm - top"},{"title":""}]'): Runner {
	return async (program, args) => {
		if (program === "magick" && args[0] === "compare") return { ...ok(), code: 1, stderr: "1200" };
		if (program === "magick" && args.includes("%@")) return ok("32x24+10+20");
		if (program === "tesseract") return ok(tsv);
		if (program === "hyprctl") return ok(clients);
		return ok();
	};
}

describe("eval-gui observe", () => {
	test("observe.ocr runs tesseract on the shot and returns centred lines sorted top to bottom", async () => {
		const calls: Call[] = [];
		const outcome = await runShot(async (c) => observeRunner()(c.program, c.args), {
			command: "xeyes",
			screenshot: true,
			observe: { ocr: true, windows: true },
		}, { run: scripted(async (c) => observeRunner()(c.program, c.args), calls) });
		expect(outcome.isError).toBeUndefined();
		const grimPng = calls.find((c) => c.program === "grim")?.args[0];
		expect(calls.find((c) => c.program === "tesseract")?.args).toEqual([grimPng!, "-", "-l", "eng+rus", "tsv"]);
		expect(calls.find((c) => c.program === "hyprctl")?.args).toEqual(["-j", "clients"]);
		expect(textOf(outcome)).toContain('observe: {"ocr":[["Save project",195,210],["Cancel",440,310]],"windows":["xterm - top"],"tokens_saved":');
		expect(outcome.content[1].type).toBe("image");
	});

	test("observe.wait_ms sleeps the given time before observing", async () => {
		const sleeps: number[] = [];
		const outcome = await runShot(async (c) => observeRunner()(c.program, c.args), {
			command: "xeyes",
			screenshot: true,
			observe: { ocr: true, wait_ms: 500 },
		}, { sleep: async (ms) => { sleeps.push(ms); } });
		expect(sleeps).toEqual([500]);
		expect(outcome.isError).toBeUndefined();
	});
});

describe("eval-gui crop, scale_w and diff_shot", () => {
	test("crop and scale_w change the magick resize arguments", async () => {
		const calls: Call[] = [];
		const outcome = await runShot(async (c) => observeRunner()(c.program, c.args), {
			command: "xeyes",
			screenshot: true,
			crop: { x: 10, y: 20, w: 100, h: 50 },
			scale_w: 512,
		}, { run: scripted(async (c) => observeRunner()(c.program, c.args), calls) });
		expect(outcome.isError).toBeUndefined();
		const grimPng = calls.find((c) => c.program === "grim")?.args[0];
		expect(calls.find((c) => c.program === "magick")?.args).toEqual([grimPng!, "-crop", "100x50+10+20", "+repage", "-resize", "512x>", grimPng!]);
	});

	test("scale_w alone caps the width at the given size", async () => {
		const calls: Call[] = [];
		await runShot(async (c) => observeRunner()(c.program, c.args), { command: "xeyes", screenshot: true, scale_w: 512 }, {
			run: scripted(async (c) => observeRunner()(c.program, c.args), calls),
		});
		const grimPng = calls.find((c) => c.program === "grim")?.args[0];
		expect(calls.find((c) => c.program === "magick")?.args).toEqual([grimPng!, "-resize", "512x>", grimPng!]);
	});

	test("diff_shot compares with the previous shot and parses the change box", async () => {
		const calls: Call[] = [];
		const deps: Deps = {
			run: scripted(async (c) => observeRunner()(c.program, c.args), calls),
			verdict: () => verdictWith(1),
			sandbox: () => ({ root: "/tmp/sbx" }),
			readImage: async () => new Uint8Array([9, 8, 7]),
		};
		await evalGui({ command: "xeyes", screenshot: true }, deps, "sess-gui-diff");
		calls.length = 0;
		const outcome = await evalGui({ command: "xeyes", screenshot: true, diff_shot: true }, deps, "sess-gui-diff");
		expect(outcome.isError).toBeUndefined();
		const compare = calls.find((c) => c.program === "magick" && c.args[0] === "compare");
		expect(compare?.args).toEqual(["compare", "-metric", "AE", "-fuzz", "8%", "/tmp/sbx/shot-1.png", "/tmp/sbx/shot-2.png", "null:"]);
		const geometry = calls.find((c) => c.program === "magick" && c.args.includes("%@"));
		expect(geometry?.args).toEqual(["/tmp/sbx/shot-1.png", "/tmp/sbx/shot-2.png", "-compose", "difference", "-composite", "-threshold", "10%", "-trim", "-format", "%@", "info:"]);
		expect(textOf(outcome)).toContain('diff: {"changed":true,"box":[10,20,32,24],"tokens_saved":');
	});

	test("diff_shot on the first shot of a session has no previous image to compare", async () => {
		const calls: Call[] = [];
		await evalGui(
			{ command: "xeyes", screenshot: true, diff_shot: true },
			{ run: scripted(async (c) => observeRunner()(c.program, c.args), calls), verdict: () => verdictWith(2), sandbox: () => ({ root: "/tmp/sbx-first" }), readImage: async () => new Uint8Array([9, 8, 7]) },
			"sess-gui-no-prev",
		);
		expect(calls.find((c) => c.program === "magick" && c.args[0] === "compare")).toBeUndefined();
	});
});

describe("eval-gui wait_window", () => {
	test("a window appearing on the second poll is reported with its geometry", async () => {
		const clients = [
			'[{"title":"xterm"}]',
			'[{"title":"xterm"},{"title":"Save As","x":100,"y":50,"width":640,"height":480}]',
		];
		let poll = 0;
		const outcome = await runShot(async (c) => {
			if (c.program === "hyprctl") {
				const r = observeRunner("", clients[Math.min(poll, clients.length - 1)])("hyprctl", []);
				poll += 1;
				return r;
			}
			return observeRunner()("sh", []);
		}, { command: "xeyes", wait_window: { title: "Save As", timeout_ms: 10000 } });
		expect(poll).toBe(2);
		expect(outcome.isError).toBeUndefined();
		const text = textOf(outcome);
		expect(text).toContain('"found":true,"ms":');
		expect(text).toContain('"window":{"title":"Save As","x":100,"y":50,"w":640,"h":480}');
		expect(text).not.toContain('"found":false');
	});

	test("no matching window ends at the timeout with the titles seen and a ready retry call", async () => {
		const outcome = await runShot(async (c) => observeRunner("", '[{"title":"xterm"}]')(c.program, c.args), {
			command: "xeyes",
			wait_window: { title: "Save As", timeout_ms: 50 },
		});
		expect(outcome.isError).toBeUndefined();
		const text = textOf(outcome);
		expect(text).toContain('"found":false,"ms":');
		expect(text).toContain('"windows":["xterm"]');
		expect(text).toContain('Call: eval-gui {"command":"xeyes","wait_window":{"title":"Save As","timeout_ms":50}}');
	});
});
