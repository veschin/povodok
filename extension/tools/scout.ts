/**
 * eval-scout: read the environment before acting.
 * One JSON line: presence profile, budget, machine load and competing sessions.
 */
import { estimateTokens, refused, sessionIdOf, str, text } from "../runtime";
import type { Api, ToolContext } from "../runtime";
import type { Verdict } from "../../src/contract";
import { getGrant, getVerdict } from "../../src/verdict";

export interface Deps {
	/** Source of the verdict; defaults to the session cache from src/verdict.ts. */
	verdict?: (sessionId: string, path: string | null, fresh: boolean) => Verdict;
}

export function register(pi: Api, deps: Deps = {}): void {
	const verdict = deps.verdict ?? ((sessionId: string, path: string | null, fresh: boolean) =>
		getVerdict(sessionId, { path, fresh }));
	pi.registerTool({
		name: "eval-scout",
		label: "Environment scout",
		description:
			"Inspect the host before acting: presence, budget, rivals. Example: {}",
		parameters: pi.zod.object({
		path: pi.zod.string().optional().describe("Absolute path the verdict is about; the working directory by default."),
		fresh: pi.zod.boolean().optional().describe("Recompute the verdict even when the cached one is less than 5 s old."),
		verbose: pi.zod.boolean().optional().describe("Add presence and machine load to the report; the default report carries only what a decision needs."),
	}),
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx: ToolContext) => {
			const passed = str(params.path);
			const explicit = passed.length > 0;
			const target = explicit ? passed : ctx.cwd;
			const fresh = params.fresh === true;
			try {
			const sessionId = sessionIdOf(ctx);
			const v = verdict(sessionId, target, fresh);
			const grant = getGrant(sessionId);
			const report: Record<string, unknown> = {
				profile: v.profile,
				budget: v.budget,
				overlaps: explicit ? v.overlaps : [],
				rivals: v.rivals.length,
				grant_s: grant?.expires_at === undefined ? null : Math.max(0, Math.ceil((grant.expires_at - Date.now()) / 1000)),
				reasons: v.reasons,
			};
			if (params.verbose === true) {
				const extra = {
					presence: {
						userState: v.presence.userState,
						fullscreen: v.presence.fullscreen,
						game: v.presence.game,
						monitorsOn: v.presence.monitorsOn,
						window: v.presence.activeWindow,
					},
					load: { cores: v.load.cores, load1: v.load.load1, busyCores: v.load.busyCores, memAvailMb: v.load.memAvailMb },
				};
				report.tokens_saved = estimateTokens(JSON.stringify(extra));
				report.presence = extra.presence;
				report.load = extra.load;
			}
			return text(JSON.stringify(report));
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return refused("HOST", `the verdict failed: ${reason}`, "eval-scout {}");
			}
		},
	});
}
