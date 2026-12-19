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
	// A record schema of the host coerces nested arrays and objects to strings; unknown keeps the document intact.
	type SchemaRecord = ZodLike & { unknown(): Schema };
	const full = pi.zod as unknown as SchemaRecord;
	const docsSchema = typeof full.unknown === "function" ? full.unknown() : (pi.zod.string() as unknown as Schema);
	pi.registerTool({
		name: "eval-out",
		label: "eval-out",
		description:
			'Deliver the final answer as ready text: pass one output document. Example: {"docs": {"kind": "answer", "lead": "Result in one line.", "facts": ["Fact one."]}}',
		parameters: pi.zod.object({ docs: docsSchema.describe("Output document: kind, lead, facts, question.") }),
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
