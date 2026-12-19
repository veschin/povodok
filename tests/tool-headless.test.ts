/** Tests for eval-headless, contract MVP 5.9. All externals are substituted. */
import { describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { register, type Deps } from "../extension/tools/headless";
import type { Api, RunResult, Runner, ToolContext } from "../extension/runtime";
import type { Verdict } from "../src/contract";

const ctx: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s1" } };

const verdict: Verdict = {
	profile: "full",
	budget: { threads: 4, cpuPct: 200, ramMb: 2048, nice: 5, gpu: false, windows: 0, headlessOnly: true },
	presence: { userState: "away", activeWindow: null, fullscreen: false, game: false, monitorsOn: false, signals: [] },
	load: { cores: 8, load1: 0.5, busyCores: 1, cpuBusyPct: 12, memTotalMb: 32000, memAvailMb: 16000, gpuUtilPct: null },
	rivals: [],
	overlaps: [],
	reasons: [],
	generatedAt: 0,
	ttlMs: 1000,
};

function mkApi() {
	const tools: Array<Record<string, unknown>> = [];
	const api = {
		zod: {
			object: (shape: Record<string, unknown>) => ({ shape, optional: () => ({ shape }) }),
			string: () => ({ optional: () => undefined }),
			number: () => ({ optional: () => undefined }),
			boolean: () => ({ optional: () => undefined }),
		},
		on: () => undefined,
		registerTool: (tool: Record<string, unknown>) => tools.push(tool),
		getAllTools: () => [],
	} as unknown as Api;
	return { api, tools };
}

function result(code: number | null, stdout: string, stderr = "", ms = 10): RunResult {
	return { code, stdout, stderr, ms, truncated: false, command: "sh -c x" };
}

/** Registers with substituted deps and returns the captured runner calls plus execute. */
function setup(runImpl: Runner, deps: Partial<Deps> = {}) {
	const { api, tools } = mkApi();
	register(api, { run: runImpl, verdict: () => verdict, display: () => ({ display: ":105" }), ...deps });
	const tool = tools[0] as { name: string; execute: (id: string, params: Record<string, unknown>, signal: undefined, onUpd: undefined, c: ToolContext) => Promise<{ content: Array<{ text: string }>; isError?: boolean }> };
	return { tool, name: tool.name };
}

describe("eval-headless", () => {
	test("empty command is refused", async () => {
		const { tool } = setup(async () => result(0, ""));
		const out = await tool.execute("c1", { command: "  " }, undefined, undefined, ctx);
		expect(out.isError).toBe(true);
		expect(textOf(out, 0)).toContain("empty");
	});

	test("blocked command gives fail with replacement", async () => {
		const { tool } = setup(async () => result(0, ""));
		const out = await tool.execute("c1", { command: "pkill -f node" }, undefined, undefined, ctx);
		expect(out.isError).toBe(true);
		expect(textOf(out, 0)).toContain("Refused");
		expect(textOf(out, 0)).toMatch(/allowed/i);
	});

	test("runs with DISPLAY from deps.display, WAYLAND_DISPLAY stripped, reports code and time", async () => {
		let captured: { program: string; args: string[]; options: Record<string, unknown> } | null = null;
		const run: Runner = async (program, args, options) => {
			captured = { program, args, options: (options ?? {}) as Record<string, unknown> };
			return result(0, "done\n");
		};
		const { tool } = setup(run);
		const out = await tool.execute("c1", { command: "echo done" }, undefined, undefined, ctx);
		expect(out.isError).toBeUndefined();
		expect(captured).not.toBeNull();
		const options = captured!.options as { env?: Record<string, string | undefined>; timeoutMs?: number; nice?: number };
		expect(options.env?.["DISPLAY"]).toBe(":105");
		expect(options.env?.["WAYLAND_DISPLAY"]).toBeUndefined();
		expect(textOf(out, 0)).toContain("done");
		expect(textOf(out, 0)).toContain("code=0");
		expect(textOf(out, 0)).toContain("time=10 ms");
	});

	test("nonzero code is reported, result is not an error", async () => {
		const { tool } = setup(async () => result(3, "", "failed"));
		const out = await tool.execute("c1", { command: "false" }, undefined, undefined, ctx);
		expect(out.isError).toBeUndefined();
		expect(textOf(out, 0)).toContain("code=3");
	});
});

describe("eval-headless hardening", () => {
	test("default timeout is 120 s and timeout_s overrides it", async () => {
		const seen: Array<number | undefined> = [];
		const run: Runner = async (_p, _a, options) => {
			seen.push(options?.timeoutMs);
			return result(0, "");
		};
		const { tool } = setup(run);
		await tool.execute("c1", { command: "echo" }, undefined, undefined, ctx);
		await tool.execute("c2", { command: "echo", timeout_s: 5 }, undefined, undefined, ctx);
		expect(seen[0]).toBe(120000);
		expect(seen[1]).toBe(5000);
	});

	test("nice is taken from class limits", async () => {
		let nice: number | undefined;
		const run: Runner = async (_p, _a, options) => {
			nice = options?.nice;
			return result(0, "");
		};
		const { tool } = setup(run);
		await tool.execute("c1", { command: "python3 -c 'print(1)'" }, undefined, undefined, ctx);
		expect(nice).toBe(10);
	});

	test("output longer than MAX_OUTPUT is truncated", async () => {
		const long = "x".repeat(7000);
		const { tool } = setup(async () => result(0, long));
		const out = await tool.execute("c1", { command: "seq 7000" }, undefined, undefined, ctx);
		expect(textOf(out, 0).length).toBeLessThan(7000);
		expect(textOf(out, 0)).toContain("truncated");
	});

	test("spawn failure (code null) mentions the start error", async () => {
		const { tool } = setup(async () => result(null, "", "command not found"));
		const out = await tool.execute("c1", { command: "nope" }, undefined, undefined, ctx);
		expect(textOf(out, 0)).toContain("launch error");
	});

	test("runner rejection does not throw outward", async () => {
		const { tool } = setup(async () => {
			throw new Error("failure");
		});
		const out = await tool.execute("c1", { command: "echo" }, undefined, undefined, ctx);
		expect(out.isError).toBe(true);
		expect(textOf(out, 0)).toContain("Refused");
	});

	test("stderr of a failed run is included", async () => {
		const { tool } = setup(async () => result(1, "", "no file"));
		const out = await tool.execute("c1", { command: "cat nofile" }, undefined, undefined, ctx);
		expect(textOf(out, 0)).toContain("no file");
		expect(textOf(out, 0)).toContain("code=1");
	});
});

type ShotContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ShotOutcome = { isError?: boolean; content: ShotContent[] };

/** The text of the first block, empty when the block is not text. */
function blockText(out: ShotOutcome): string {
	const first = out.content[0];
	return first.type === "text" ? first.text : "";
}

/** Executes the registered tool and returns the raw content blocks. */
async function runShot(
	runImpl: Runner,
	params: Record<string, unknown>,
	deps: Partial<Deps> = {},
): Promise<ShotOutcome> {
	const { tool } = setup(runImpl, { sandbox: () => ({ root: "/tmp/sbx" }), readImage: async () => new Uint8Array([1, 2, 3]), ...deps });
	const exec = tool.execute as unknown as (
		id: string,
		p: Record<string, unknown>,
		signal: undefined,
		onUpd: undefined,
		c: ToolContext,
	) => Promise<ShotOutcome>;
	return exec("c1", params, undefined, undefined, ctx);
}

describe("eval-headless screenshot", () => {
	test("screenshot captures with import on the private display, resizes, returns the sandbox path and the image block", async () => {
		const calls: Array<{ program: string; args: string[]; options?: { env?: Record<string, string | undefined> } }> = [];
		let nth = 0;
		const run: Runner = async (program, args, options) => {
			calls.push({ program, args, options: options as { env?: Record<string, string | undefined> } });
			nth += 1;
			return nth === 1 ? result(0, "done") : result(0, "");
		};
		const out = await runShot(run, { command: "xeyes", screenshot: true });
		expect(calls.length).toBe(3);
		expect(calls[0].program).toBe("sh");
		expect(calls[1].program).toBe("import");
		const png = String(calls[1].args[2]);
		expect(png).toMatch(/^\/tmp\/sbx\/shot-\d+\.png$/);
		expect(calls[1].args).toEqual(["-window", "root", png]);
		expect(calls[1].options?.env?.["DISPLAY"]).toBe(":105");
		expect(calls[2].program).toBe("magick");
		expect(calls[2].args).toEqual([png, "-resize", "1024x>", png]);
		expect(out.isError).toBeUndefined();
		const text = blockText(out);
		expect(text).toContain(`Screenshot: ${png}`);
		expect(text).toContain("done");
		expect(out.content[1]).toEqual({ type: "image", data: Buffer.from([1, 2, 3]).toString("base64"), mimeType: "image/png" });
	});

	test("each call in a session gets the next shot number", async () => {
		const paths: string[] = [];
		const run: Runner = async (program, args) => {
			if (program === "import") paths.push(String(args[2]));
			return result(0, "");
		};
		await runShot(run, { command: "xeyes", screenshot: true });
		await runShot(run, { command: "xeyes", screenshot: true });
		const numbers = paths.map((p) => Number(p.match(/shot-(\d+)\.png$/)?.[1]));
		expect(numbers).toHaveLength(2);
		expect(numbers[1]).toBe(numbers[0] + 1);
	});

	test("a failing import is refused, names the tool, keeps the command result", async () => {
		let nth = 0;
		const run: Runner = async () => {
			nth += 1;
			return nth === 1 ? result(0, "real output") : result(1, "", "unable to open display");
		};
		const out = await runShot(run, { command: "xeyes", screenshot: true });
		expect(out.isError).toBe(true);
		const text = blockText(out);
		expect(text).toContain("`import`");
		expect(text).toContain("real output");
		expect(out.content).toHaveLength(1);
	});

	test("a failing magick resize is refused naming magick with the command result", async () => {
		let nth = 0;
		const run: Runner = async () => {
			nth += 1;
			return nth === 3 ? result(127, "", "not found") : result(0, "cmd ok");
		};
		const out = await runShot(run, { command: "xeyes", screenshot: true });
		expect(out.isError).toBe(true);
		const text = blockText(out);
		expect(text).toContain("`magick`");
		expect(text).toContain("cmd ok");
	});

	test("without screenshot the command result is text-only and no capture runs", async () => {
		const programs: string[] = [];
		const run: Runner = async (program) => {
			programs.push(program);
			return result(0, "out");
		};
		const out = await runShot(run, { command: "xeyes" });
		expect(programs).toEqual(["sh"]);
		expect(out.content).toHaveLength(1);
		expect(out.content[0].type).toBe("text");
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

/** Runner for a full headless shot pipeline: sh, import, magick, then tesseract/hyprctl and diff passes. */
function observeRunner(tsv = TSV, clients = '[{"title":"xterm"},{"title":""}]'): Runner {
	return async (program, args) => {
		if (program === "magick" && args[0] === "compare") return result(1, "", "1200");
		if (program === "magick" && args.includes("%@")) return result(0, "32x24+10+20");
		if (program === "tesseract") return result(0, tsv);
		if (program === "hyprctl") return result(0, clients);
		return result(0, "");
	};
}

describe("eval-headless observe", () => {
	test("observe.ocr runs tesseract on the shot and returns centred lines sorted top to bottom", async () => {
		const calls: Array<{ program: string; args: string[]; options?: { env?: Record<string, string | undefined> } }> = [];
		let nth = 0;
		const out = await runShot((program, args, options) => {
			nth += 1;
			calls.push({ program, args, options: options as { env?: Record<string, string | undefined> } });
			return nth === 1 ? Promise.resolve(result(0, "done")) : observeRunner()(program, args);
		}, { command: "xeyes", screenshot: true, observe: { ocr: true, windows: true } });
		expect(out.isError).toBeUndefined();
		const importPng = String(calls.find((c) => c.program === "import")?.args[2]);
		expect(calls.find((c) => c.program === "tesseract")?.args).toEqual([importPng, "-", "-l", "eng+rus", "tsv"]);
		expect(calls.find((c) => c.program === "hyprctl")?.args).toEqual(["-j", "clients"]);
		expect(calls.find((c) => c.program === "hyprctl")?.options?.env?.["DISPLAY"]).toBe(":105");
		const text = textOf(out, 0);
		expect(text).toContain('observe: {"ocr":[["Save project",195,210],["Cancel",440,310]],"windows":["xterm"],"tokens_saved":');
		expect(out.content[1].type).toBe("image");
	});

	test("observe.wait_ms sleeps the given time before observing", async () => {
		const sleeps: number[] = [];
		const out = await runShot((program, args) => observeRunner()(program, args), {
			command: "xeyes",
			screenshot: true,
			observe: { ocr: true, wait_ms: 500 },
		}, { sleep: async (ms) => { sleeps.push(ms); } });
		expect(sleeps).toEqual([500]);
		expect(out.isError).toBeUndefined();
	});

	test("observe without screenshot still captures a shot for OCR", async () => {
		const programs: string[] = [];
		const out = await runShot((program, args) => {
			programs.push(program + (program === "import" ? ` ${args[2]}` : ""));
			return observeRunner()(program, args);
		}, { command: "xeyes", observe: { ocr: true } });
		expect(out.isError).toBeUndefined();
		expect(programs).toHaveLength(4);
		expect(programs[0]).toBe("sh");
		expect(programs[1]?.startsWith("import /tmp/sbx/shot-")).toBe(true);
		expect(programs[2]).toBe("magick");
		expect(programs[3]).toBe("tesseract");
		expect(textOf(out, 0)).toContain("Screenshot: /tmp/sbx/shot-");
	});
});

describe("eval-headless crop, scale_w and diff_shot", () => {
	test("crop and scale_w change the magick resize arguments", async () => {
		const calls: Array<{ program: string; args: string[] }> = [];
		let nth = 0;
		const out = await runShot((program, args) => {
			nth += 1;
			calls.push({ program, args });
			return Promise.resolve(nth === 1 ? result(0, "done") : result(0, ""));
		}, {
			command: "xeyes",
			screenshot: true,
			crop: { x: 10, y: 20, w: 100, h: 50 },
			scale_w: 512,
		});
		expect(out.isError).toBeUndefined();
		const importPng = String(calls.find((c) => c.program === "import")?.args[2]);
		expect(calls.find((c) => c.program === "magick")?.args).toEqual([importPng, "-crop", "100x50+10+20", "+repage", "-resize", "512x>", importPng]);
	});

	test("diff_shot compares with the previous shot and parses the change box", async () => {
		const calls: Array<{ program: string; args: string[] }> = [];
		let nth = 0;
		const run: Runner = (program, args) => {
			nth += 1;
			calls.push({ program, args });
			if (nth === 1) return Promise.resolve(result(0, "first"));
			return Promise.resolve(observeRunner()(program, args));
		};
		await runShot(run, { command: "xeyes", screenshot: true });
		calls.length = 0;
		const out = await runShot(run, { command: "xeyes", screenshot: true, diff_shot: true });
		expect(out.isError).toBeUndefined();
		const compare = calls.find((c) => c.program === "magick" && c.args[0] === "compare");
		const cur = String(calls.find((c) => c.program === "import")?.args[2]);
		const n = Number(/shot-(\d+)\.png$/.exec(cur)?.[1]);
		const prev = cur.replace(/shot-\d+/, `shot-${n - 1}`);
		expect(compare?.args).toEqual(["compare", "-metric", "AE", "-fuzz", "8%", prev, cur, "null:"]);
		expect(calls.find((c) => c.program === "magick" && c.args.includes("%@"))?.args).toEqual([prev, cur, "-compose", "difference", "-composite", "-threshold", "10%", "-trim", "-format", "%@", "info:"]);
		expect(textOf(out, 0)).toContain('diff: {"changed":true,"box":[10,20,32,24],"tokens_saved":');
	});

	test("diff_shot on the first shot of a session has no previous image to compare", async () => {
		const calls: string[] = [];
		let nth = 0;
		const run: Runner = (program, args) => {
			nth += 1;
			calls.push(program === "magick" ? String(args[0]) : program);
			return Promise.resolve(nth === 1 ? result(0, "first") : result(0, ""));
		};
		const { tool } = setup(run, { sandbox: () => ({ root: "/tmp/sbx" }), readImage: async () => new Uint8Array([1, 2, 3]) });
		const fresh: ToolContext = { cwd: "/tmp/work", sessionManager: { getSessionId: () => "s-fresh" } };
		const exec = tool.execute as unknown as (
			id: string,
			p: Record<string, unknown>,
			signal: undefined,
			onUpd: undefined,
			c: ToolContext,
		) => Promise<ShotOutcome>;
		const out = await exec("c1", { command: "xeyes", screenshot: true, diff_shot: true }, undefined, undefined, fresh);
		expect(out.isError).toBeUndefined();
		expect(calls.filter((c) => c === "compare")).toHaveLength(0);
	});
});
