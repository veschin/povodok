import { describe, expect, test } from "bun:test";
import { textOf } from "./helpers";
import { register } from "../extension/tools/out";
import type { Api, Schema, ToolDefinition, ToolResult, ZodLike } from "../extension/runtime";

function capture(): { api: Api; tool: ToolDefinition } {
	let tool!: ToolDefinition;
	const api: Api = {
		zod: (() => {
			const schema: Schema = {
				optional: () => {
					throw new Error("not needed");
				},
				describe: () => schema,
				min: () => schema,
				max: () => schema,
				int: () => schema,
			};
			const zodLike: ZodLike = {
				object: () => schema,
				string: () => schema,
				number: () => schema,
				boolean: () => schema,
				enum: () => schema,
				union: () => schema,
				array: () => schema,
			};
			return zodLike;
		})(),
		on: () => {},
		registerTool: (t) => {
			tool = t;
		},
		getAllTools: () => [],
		getActiveTools: async () => [],
		setActiveTools: async () => {},
	};
	register(api);
	return { api, tool };
}

const ctx = {
	cwd: "/tmp",
	sessionManager: { getSessionId: () => "s1" },
};

async function run(docs: unknown): Promise<ToolResult> {
	const { tool } = capture();
	return tool.execute("call-1", { docs }, undefined, undefined, ctx);
}

describe("eval-out", () => {
	test("registers the eval-out tool with a trigger-first description", () => {
		const { tool } = capture();
		expect(tool.name).toBe("eval-out");
		expect(tool.description.length > 0).toBe(true);
		expect(tool.description).toContain("Example:");
	});

	test("a single document is rendered into ready text", async () => {
		const res = await run({ kind: "brief", lead: "Задача выполнена." });
		expect(res.isError).toBeUndefined();
		expect(textOf(res)).toContain("Задача выполнена.");
	});

	test("an array of documents is joined with an empty line", async () => {
		const res = await run([
			{ kind: "brief", lead: "Первый документ." },
			{ kind: "brief", lead: "Второй документ." },
		]);
		expect(res.isError).toBeUndefined();
		expect(textOf(res)).toBe("Первый документ.\n\nВторой документ.");
	});

	test("a format violation returns isError with the list of violations", async () => {
		const longWord = "слово".repeat(40);
		const res = await run({ kind: "brief", lead: longWord });
		expect(res.isError).toBe(true);
		const message = textOf(res, 0) ?? "";
		expect(message).toContain("Output format violations");
		expect(message).toContain("Fix the document content");
	});

	test("straight quotes become Russian typography", async () => {
		const res = await run({ kind: "brief", lead: 'Он сказал "привет" и ушёл.' });
		expect(textOf(res)).toContain("\u00abпривет\u00bb");
	});

	test("code in backticks stays unchanged", async () => {
		const res = await run({
			kind: "answer",
			lead: "Итог.",
			facts: ['команда `a "b" - c` сохранена'],
		});
		expect(textOf(res)).toContain('`a "b" - c`');
	});

	test("an empty array returns empty text without an error", async () => {
		const res = await run([]);
		expect(res.isError).toBeUndefined();
		expect(textOf(res)).toBe("");
	});

	test("a document without kind yields a violation, not an exception", async () => {
		const res = await run({ lead: "Без типа." });
		expect(res.isError).toBe(true);
		expect(textOf(res)).toContain("kind");
	});

	test("docs that is neither object nor array is refused", async () => {
		const res = await run("строка");
		expect(res.isError).toBe(true);
	});
});
