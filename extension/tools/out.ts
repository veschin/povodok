/** eval-out: turns JSON output documents into ready text in the owner's format. */
import { type Api, type Schema, type ToolContext, type ToolResult, type ZodLike, fail, text } from "../runtime";
import { renderOut, type OutDoc, type OutKind } from "../../src/format";
import { fixUnicode } from "../../src/unicode";

const KINDS: readonly OutKind[] = ["brief", "report", "progress", "refusal", "answer"];

function docViolation(raw: Record<string, unknown>): string | undefined {
	const kind = raw.kind;
	if (typeof kind !== "string" || !KINDS.includes(kind as OutKind)) {
		return (
			"Field kind is missing or unknown: use one of: " +
			KINDS.join(", ") +
			"."
		);
	}
	return undefined;
}

function renderDoc(raw: Record<string, unknown>): { text?: string; violations: string[] } {
	const violation = docViolation(raw);
	if (violation !== undefined) return { violations: [violation] };
	const result = renderOut(raw as unknown as OutDoc);
	if (result.ok) return { text: fixUnicode(result.text, "ru"), violations: [] };
	return { violations: result.violations };
}

/** Turns the docs parameter into a tool result: text or a refusal with the list of violations. */
export function evalOut(docs: unknown): ToolResult {
	if (docs === null || docs === undefined || typeof docs !== "object") {
		return fail("Parameter docs must be an object or an array of objects.");
	}
	const list: unknown[] = Array.isArray(docs) ? docs : [docs];
	if (list.length === 0) return text("");
	const chunks: string[] = [];
	const violations: string[] = [];
	for (const item of list) {
		if (item === null || item === undefined || typeof item !== "object" || Array.isArray(item)) {
			violations.push("Each docs item must be a document object.");
			continue;
		}
		const rendered = renderDoc(item as Record<string, unknown>);
		if (rendered.text !== undefined) chunks.push(rendered.text);
		violations.push(...rendered.violations);
	}
	if (violations.length > 0) {
		return fail(
			"Output format violations:\n" +
				violations.map((v) => "- " + v).join("\n") +
				"\nFix the document content and retry the output.",
		);
	}
	return text(chunks.join("\n\n"));
}

/** Registers the eval-out tool in the host. */
export function register(pi: Api, _deps: Record<string, never> = {}): void {
	// The document is typed as the object it is: a model that sees no type sends a JSON text instead.
	const z = pi.zod;
	const document = typeof z.record === "function" && typeof z.unknown === "function" ? z.record(z.string(), z.unknown()) : z.string();
	const docsSchema = typeof z.union === "function" && typeof z.array === "function" ? z.union([document, z.array(document)]) : document;
	pi.registerTool({
		name: "eval-out",
		label: "eval-out",
		description:
			"Deliver the final answer as ready text in the format of the owner: pass one output document, or a list of them. " +
			'Kinds: brief, report, progress, refusal, answer. Example: {"docs": {"kind": "answer", "lead": "Result in one line.", "facts": ["Fact one."]}}',
		parameters: pi.zod.object({
			docs: docsSchema.describe('One document or a list. Every document: {"kind": one of brief, report, progress, refusal, answer; "lead": the result in one line; "facts": sentences; "question": one question when a decision is needed; "table": {"columns": [...], "rows": [[...]]}; "tree": a tree block}.'),
		}),
		async execute(
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: undefined,
			_ctx: ToolContext,
		): Promise<ToolResult> {
			return evalOut(params.docs);
		},
	});
}
