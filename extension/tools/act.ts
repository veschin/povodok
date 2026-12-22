/**
 * eval-act: guarded mutating actions (MVP 6.11).
 * Every action previews first; real changes need confirm === "confirm".
 */
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	refused,
	run,
	sessionIdOf,
	str,
	tail,
	text,
	type Api,
	type Runner,
	type ToolDefinition,
	type ToolResult,
} from "../runtime";
import { ensureSandbox } from "../../src/sandbox";

export interface Deps {
	run?: Runner;
	sandbox?: (sessionId: string) => { root: string };
}

export const ACTIONS = ["git-push", "chezmoi-apply", "pacman", "rm"] as const;
export type Action = (typeof ACTIONS)[number];
export const CONFIRM_WORD = "confirm";

/** True only for plain --force / -f; --force-with-lease=<ref>:<expect> is not plain force. */
export function detectPlainForce(args: string[]): boolean {
	return args.some((arg) => arg === "--force" || arg === "-f");
}

/** A lease is accepted only with the explicit expected value <ref>:<expect>. */
function leaseWithoutExpectation(args: string[]): string | null {
	for (const arg of args) {
		if (arg === "--force-with-lease" || (arg.startsWith("--force-with-lease=") && !/^--force-with-lease=[^:]+:.+/.test(arg))) {
			return arg;
		}
	}
	return null;
}

function argList(params: Record<string, unknown>): string[] {
	const raw = params.args;
	if (Array.isArray(raw)) return raw.map((item) => str(item)).filter((item) => item.length > 0);
	const single = str(raw).trim();
	// The host hands a nested JSON array over as one string; its elements stay separate words.
	if (single.startsWith("[")) {
		try {
			const parsed: unknown = JSON.parse(single);
			if (Array.isArray(parsed)) return parsed.map(str).filter((item) => item.length > 0);
		} catch {
			// not JSON: the words are taken as written
		}
	}
	return single.length > 0 ? single.split(/\s+/) : [];
}

async function runSafe(doRun: Runner, program: string, args: string[], options: Parameters<Runner>[1] extends never ? never : NonNullable<Parameters<Runner>[2]>): Promise<RunResultOrNull> {
	try {
		return await doRun(program, args, options);
	} catch {
		return null;
	}
}

type RunResultOrNull = Awaited<ReturnType<Runner>> | null;

function commandLine(program: string, args: string[]): string {
	return [program, ...args].join(" ");
}

/** The ready eval-act call for an action: real parameters, with the confirm word when required. */
function readyCall(action: string, args: string[], confirm: boolean, cwd = ""): string {
	const listed = args.map((item) => `"${item}"`).join(", ");
	const dir = cwd.length > 0 ? `, "cwd": "${cwd}"` : "";
	const suffix = confirm ? ', "confirm": "confirm"' : "";
	return `eval-act {"action": "${action}", "args": [${listed}]${dir}${suffix}}`;
}

/** Moves one path into the session sandbox; returns the new location or null on failure. */
function moveToSandbox(path: string, root: string): string | null {
	const source = path.replace(/\/+$/, "");
	if (source.length === 0 || !existsSync(source)) return null;
	const target = join(root, "removed", basename(source));
	mkdirSync(dirname(target), { recursive: true });
	let dest = target;
	let index = 1;
	while (existsSync(dest)) {
		dest = join(root, "removed", index + "-" + basename(source));
		index += 1;
	}
	renameSync(source, dest);
	return dest;
}

async function gitPush(
	doRun: Runner,
	args: string[],
	confirmed: boolean,
	cwd: string,
): Promise<ToolResult> {
	const command = commandLine("git push", args);
	if (detectPlainForce(args)) {
		return refused(
			"POLICY",
			"plain --force is forbidden: it overwrites foreign commits",
			readyCall("git-push", args.map((arg) => (arg === "--force" || arg === "-f" ? "--force-with-lease=<branch>:<expected commit>" : arg)), true),
		);
	}
	const bareLease = leaseWithoutExpectation(args);
	if (bareLease !== null) {
		return refused(
			"POLICY",
			bareLease + " without an expected value does not check the remote branch",
			readyCall("git-push", args.map((arg) => (arg === bareLease ? "--force-with-lease=<branch>:<expected commit>" : arg)), true),
		);
	}
	const lease = args.find((arg) => arg.startsWith("--force-with-lease="));
	const head = await runSafe(doRun, "git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 15000 });
	const headRef = head !== null && head.code === 0 ? head.stdout.trim() : "";
	if (headRef.length === 0) {
		return refused(
			"HOST",
			`the current commit could not be determined in "${cwd}"`,
			readyCall("git-push", args, true, "<absolute path of the repository>"),
		);
	}
	const dry = await runSafe(doRun, "git", ["push", "--dry-run", ...args], { cwd, timeoutMs: 30000 });
	if (dry === null) {
		return refused("HOST", "git could not be started", readyCall("git-push", args, true));
	}
	if (dry.code !== 0) {
		return refused(
			"HOST",
			"the trial push failed: " + (dry.stderr.trim() || dry.stdout.trim() || "code " + String(dry.code)),
			readyCall("git-push", args, true),
		);
	}
	if (!confirmed) {
		return text(
			"Preview. What changes: local commits are pushed to the remote repository" +
				(lease !== undefined ? ", overwrite protection: " + lease : "") +
				". Rollback path: git reset --hard " + headRef + " (history: git reflog). Command: " + command + '. To execute, repeat the call with confirm="' + CONFIRM_WORD + '".',
		);
	}
	const push = await runSafe(doRun, "git", ["push", ...args], { cwd, timeoutMs: 60000 });
	if (push === null || push.code !== 0) {
		return refused(
			"HOST",
			"the push failed: " + (push === null ? "git could not be started" : push.stderr.trim() || push.stdout.trim() || "code " + String(push.code)),
			readyCall("git-push", args, true),
		);
	}
	return text("Push finished.\n" + tail((push.stdout + "\n" + push.stderr).trim()).body);
}

async function chezmoiApply(doRun: Runner, confirmed: boolean, cwd: string): Promise<ToolResult> {
	const diff = await runSafe(doRun, "chezmoi", ["diff"], { cwd, timeoutMs: 30000 });
	if (diff === null) {
		return refused("HOST", "chezmoi diff could not be started", readyCall("chezmoi-apply", [], true));
	}
	if (diff.code !== 0) {
		return refused("HOST", "chezmoi diff failed: " + (diff.stderr.trim() || diff.stdout.trim() || "code " + String(diff.code)), readyCall("chezmoi-apply", [], true));
	}
	const dry = await runSafe(doRun, "chezmoi", ["apply", "--dry-run", "--verbose"], { cwd, timeoutMs: 30000 });
	if (dry === null) {
		return refused("HOST", "chezmoi apply --dry-run --verbose could not be started", readyCall("chezmoi-apply", [], true));
	}
	if (dry.code !== 0) {
		return refused("HOST", "the trial apply failed: " + (dry.stderr.trim() || dry.stdout.trim() || "code " + String(dry.code)), readyCall("chezmoi-apply", [], true));
	}
	if (!confirmed) {
		return text(
			"Preview. What changes: chezmoi changes are applied to the files of the home directory.\nChanges (chezmoi diff):\n" +
				tail(diff.stdout.trim()).body +
				"\nRollback path: chezmoi apply --reverse <target> (source: the chezmoi directory). Command: chezmoi apply --verbose. To execute, repeat the call with confirm=\"" + CONFIRM_WORD + "\".",
		);
	}
	const apply = await runSafe(doRun, "chezmoi", ["apply", "--verbose"], { cwd, timeoutMs: 60000 });
	if (apply === null || apply.code !== 0) {
		return refused(
			"HOST",
			"the apply failed: " + (apply === null ? "chezmoi could not be started" : apply.stderr.trim() || apply.stdout.trim() || "code " + String(apply.code)),
			readyCall("chezmoi-apply", [], true),
		);
	}
	return text("Changes applied.\n" + tail((apply.stdout + "\n" + apply.stderr).trim()).body);
}

async function pacman(
	doRun: Runner,
	args: string[],
	confirmed: boolean,
	cwd: string,
): Promise<ToolResult> {
	const pkg = args.find((arg) => !arg.startsWith("-"));
	if (pkg === undefined) {
		return refused("ARGS", "no pacman package is named", readyCall("pacman", ["-S", "<package>"], true));
	}
	if (!confirmed) {
		return refused(
			"STATE",
			"the owner's consent through ask is missing",
			readyCall("pacman", args, true),
		);
	}
	const result = await runSafe(doRun, "pacman", args, { cwd, timeoutMs: 120000 });
	if (result === null || result.code !== 0) {
		return refused(
			"HOST",
			"pacman failed: " + (result === null ? "pacman could not be started" : result.stderr.trim() || result.stdout.trim() || "code " + String(result.code)),
			readyCall("pacman", args, true),
		);
	}
	return text("pacman finished.\n" + tail((result.stdout + "\n" + result.stderr).trim()).body);
}

async function remove(
	doRun: Runner,
	args: string[],
	confirmed: boolean,
	cwd: string,
	sessionId: string,
	sandbox: (id: string) => { root: string },
): Promise<ToolResult> {
	if (args.length === 0) {
		return refused("ARGS", "no paths to remove are given", readyCall("rm", ["<absolute path to a file>"], true));
	}
	if (confirmed) {
		const result = await runSafe(doRun, "rm", ["-rf", ...args], { cwd, timeoutMs: 30000 });
		if (result === null || result.code !== 0) {
			return refused("HOST", "rm failed: " + (result === null ? "rm could not be started" : result.stderr.trim() || "code " + String(result.code)), readyCall("rm", args, true));
		}
		return text("Removed: " + args.join(", ") + ".");
	}
	const root = sandbox(sessionId).root;
	mkdirSync(root, { recursive: true });
	const moved: Array<{ from: string; to: string }> = [];
	const failed: string[] = [];
	for (const path of args) {
		const dest = moveToSandbox(path, root);
		if (dest === null) failed.push(path);
		else moved.push({ from: path, to: dest });
	}
	if (failed.length > 0) {
		return refused(
			"ARGS",
			"paths do not exist or are not accessible: " + failed.join(", "),
			readyCall("rm", ["<existing absolute path>"], true),
		);
	}
	return text(
		"The files were not removed but moved into the session sandbox.\n" +
			JSON.stringify({ moved }) +
			"\nRollback path: move the files back with mv <new path> <old path>. Irreversible removal: repeat the call with confirm=\"" + CONFIRM_WORD + "\".",
	);
}

export function register(pi: Api, deps: Deps = {}): void {
	const doRun = deps.run ?? run;
	const sandbox = deps.sandbox ?? ((sessionId: string) => ensureSandbox(sessionId));

	const definition: ToolDefinition = {
		name: "eval-act",
		label: "eval-act",
		description:
			"Guarded mutating actions: git-push, chezmoi-apply, pacman, rm; each previews first without confirm. args is one string of words, cwd names the directory of the action. Example: {\"action\": \"git-push\", \"args\": \"origin main\", \"cwd\": \"/absolute/path/to/repository\"}",
		parameters: pi.zod.object({
			action: pi.zod.enum([...ACTIONS]).describe("git-push pushes a branch; chezmoi-apply applies the dotfiles; pacman installs or removes packages; rm removes files of the session workspace."),
			args: pi.zod.string().optional().describe('One string of words: "origin main" for git-push, "-S ripgrep" for pacman, "build dist" for rm.'),
			cwd: pi.zod.string().optional().describe("Absolute directory of the action; the working directory by default."),
			confirm: pi.zod.string().optional().describe('The first call previews and asks to repeat it with "confirm"; the second call with that word runs the action.'),
		}),
		execute: async (
			_toolCallId: string,
			params: Record<string, unknown>,
			_signal: AbortSignal | undefined,
			_onUpdate: undefined,
			ctx,
		) => {
			const action = str(params.action).trim();
			if (!(ACTIONS as readonly string[]).includes(action)) {
				return refused(
					"ARGS",
					'unknown action "' + action + '"; allowed: ' + ACTIONS.join(", "),
					readyCall("git-push", ["origin", "main"], true),
				);
			}
			const args = argList(params);
			const confirmed = str(params.confirm) === CONFIRM_WORD;
			// The action runs in the named directory: a repository is often not the working directory of the session.
			const named = str(params.cwd).trim();
			const cwd = named.length > 0 ? named : ctx.cwd;
			const sessionId = sessionIdOf(ctx);
			try {
				if (action === "git-push") return await gitPush(doRun, args, confirmed, cwd);
				if (action === "chezmoi-apply") return await chezmoiApply(doRun, confirmed, cwd);
				if (action === "pacman") return await pacman(doRun, args, confirmed, cwd);
				return await remove(doRun, args, confirmed, cwd, sessionId, sandbox);
			} catch (error) {
				return refused("INTERNAL", "the action failed with an internal error: " + (error instanceof Error ? error.message : String(error)), readyCall("git-push", [], false));
			}
		},
	};

	pi.registerTool(definition);
}
