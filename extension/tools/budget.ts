/** eval-budget: justified increase of session resources through a grant. */
import type { Api, ToolContext } from "../../extension/runtime";
import { refused, str } from "../../extension/runtime";
import type { Grant, Verdict } from "../../src/contract";
import { getVerdict, setGrant } from "../../src/verdict";

export
/** A grant applies for 600 s after it was issued. */
const GRANT_TTL_MS = 600_000;

export interface BudgetDeps {
	verdict?: (sessionId: string) => Verdict;
	/** Storage of grants; defaults to the shared verdict store. */
	setGrant?: (sessionId: string, grant: Grant | null) => void;
	/** Current time in epoch milliseconds; defaults to Date.now(). */
	now_ms?: () => number;
}

const GB_TO_MB = 1024;

function parseCount(value: unknown): number | undefined {
	if (value === undefined || value === null) return undefined;
	const n = typeof value === "number" ? value : Number(str(value));
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseBool(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (value === "true") return true;
	if (value === "false") return false;
	return undefined;
}

export function register(pi: Api, deps: BudgetDeps = {}): void {
	pi.registerTool({
		name: "eval-budget",
		label: "Resource request",
		description:
			"Request a larger resource budget with justification. Example: {}",
		parameters: pi.zod.object({
			threads: pi.zod.string().optional().describe("Threads needed, a number as text, e.g. \"8\"."),
			ram_gb: pi.zod.string().optional().describe("Memory needed in gigabytes as text, e.g. \"16\"."),
			gpu: pi.zod.boolean().optional().describe("True when the work needs the video card."),
			reason: pi.zod.string().describe("Why the defaults are too small, one sentence quoting the command that needs it."),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx: ToolContext) {
			const reason = str(params.reason).trim();
			if (reason.length === 0) {
				return refused(
					"POLICY",
					"no justification given",
					'eval-budget {"reason": "<why the project needs more resources>"}',
				);
			}
		const sessionId = ctx.sessionManager.getSessionId();
		const grant: Grant = { reason, expires_at: (deps.now_ms?.() ?? Date.now()) + GRANT_TTL_MS };
			const threads = parseCount(params.threads);
			if (threads !== undefined) grant.threads = threads;
			const ramGb = parseCount(params.ram_gb);
			if (ramGb !== undefined) grant.ramMb = Math.round(ramGb * GB_TO_MB);
			const gpu = parseBool(params.gpu);
			if (gpu !== undefined) grant.gpu = gpu;
			const store = deps.setGrant ?? setGrant;
			store(sessionId, grant);
			const verdict = deps.verdict ? deps.verdict(sessionId) : getVerdict(sessionId);
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({ profile: verdict.profile, budget: verdict.budget, reasons: verdict.reasons }),
					},
				],
			};
		},
	});
}
