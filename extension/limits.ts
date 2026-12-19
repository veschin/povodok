/**
 * Shared launch-string builders: one home for the builtin wrapper and the scope wrapper.
 */
import { tasksFor, wrapCommand, type CommandClass, type Limits } from "../src/defaults";

export { wrapCommand };

/** Escapes single quotes for a `sh -c '...'` launch string. */
export const shQuote = (command: string): string => `'${command.replace(/'/g, `'\\''`)}'`;

/**
 * Launch string of a command inside its own cgroup scope. The profile multipliers
 * already sit in the limits; the class names the task floor.
 */
export function scopeCommand(command: string, limits: Limits, cls: CommandClass = "unknown"): string {
	const tasks = tasksFor(cls, limits.threads);
	return [
		"systemd-run --user --scope --quiet",
		`-p CPUQuota=${limits.cpuQuotaPct}%`,
		`-p MemoryMax=${limits.memMb}M`,
		`-p TasksMax=${tasks}`,
		"--",
		"sh",
		"-c",
		shQuote(command),
	].join(" ");
}

/**
 * Limits for a shell that stays alive after the command, such as the native tool shell.
 * The command runs in a subshell: the limits die with it, the exit code survives.
 */
export function wrapPersistent(command: string, limits: Limits): string {
  return `( ${wrapCommand(command, limits)} )`;
}

/** Shell metacharacters: a line with them is not a bare tool name. */
export const METACHAR = /[;&|<>\n`]/;

/** True when the line is exactly one mounted tool command: the host dispatches it untouched. */
export function isToolDispatch(command: string, toolNames: Set<string>): boolean {
	if (METACHAR.test(command)) return false;
	const head = headWord(command);
	return head.length > 0 && toolNames.has(head);
}

/** First command word of a segment, past environment assignments, wrapper programs and branch keywords. */
function headWord(segment: string): string {
	const stripped = segment
		.trim()
		.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "")
		.replace(/^(?:(?:nice|env|exec|command|builtin|timeout)\s+(?:-{1,2}[\w-]+(?:[ =]\S+)?\s+)*)/, "")
		.replace(/^(?:then|do|else|elif)\s+/, "");
	return /^([A-Za-z0-9_.+-]+)/.exec(stripped)?.[1] ?? "";
}

/**
 * Splits a command line the way a shell would run it: quotes and escapes are kept, an operator
 * outside them starts a new segment, and a redirection ends the text of its segment.
 */
function segmentsOf(command: string): string[] {
	const segments: string[] = [];
	let text = "";
	let quote: "'" | '"' | null = null;
	/** Position where the redirection of the current segment begins; null while there is none. */
	let cut: number | null = null;
	const flush = (): void => {
		const segment = (cut === null ? text : text.slice(0, cut)).trim();
		if (segment.length > 0) segments.push(segment);
		text = "";
		cut = null;
	};
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] ?? "";
		if (quote !== null) {
			text += ch;
			if (quote === '"' && ch === "\\") text += command[++i] ?? "";
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "\\") text += ch + (command[++i] ?? "");
		else if (/[;&|()`\n]/.test(ch)) {
			flush();
			continue;
		} else if (ch === "<" || ch === ">") {
			// The redirection token begins after the last blank; a digit right before it is its descriptor.
			cut ??= text.length - (/\S*$/.exec(text)?.[0] ?? "").length;
			continue;
		}
		if (cut === null) text += ch;
	}
	flush();
	return segments;
}

/** A mounted tool call found on a line the host did not dispatch; `call` is the bare call to repeat. */
export interface EmbeddedCall {
	name: string;
	call: string;
}

/**
 * The mounted tool call hidden in a line the host did not dispatch: one that shares its line
 * with shell operators or redirections, or sits inside a nested `$( ...)`. Null when the line
 * carries no call of a mounted tool.
 */
export function embeddedToolCall(command: string, toolNames: Set<string>): EmbeddedCall | null {
	for (const call of segmentsOf(command)) {
		const name = headWord(call);
		if (toolNames.has(name)) return { name, call };
	}
	return null;
}
