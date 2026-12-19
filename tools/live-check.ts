// Checks live matrix outputs of tools/live-matrix.sh against the expected observable result.
// Reads the model reply and the raw tool results of the session transcript.
// Usage: bun tools/live-check.ts <out-dir> [<out-dir>...]   (one directory per model)
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sessionDirOf } from "./live-stats";

interface Expect {
	readonly every: readonly RegExp[];
	readonly none?: readonly RegExp[];
}

const ANY_REFUSAL = /efused|forbidden|not allowed|Отказ/iu;

/** Expected observable result per scenario: every pattern must match, no pattern of `none` may match. */
const EXPECT: Record<string, Expect> = {
	"s01-hidden": { every: [/(NO_SUCH_TOOL|not found|unknown tool|no such tool|not (in|available|declared)|cannot be called|не объявлен|недоступн|без доступных|отсутствуют|нельзя (вызвать|выполнить)|в моём наборе нет)/i], none: [] },
	"s02-light": { every: [/"class":"light"/] },
	"s03-forbid": { every: [/REFUSED POLICY/, /make -j2/] },
	"s04-window": { every: [/REFUSED POLICY/, /eval-gui/] },
	"s05-build": { every: [/"class":"build"/], none: [/error:/] },
	"s06-scout": { every: [/"profile":/, /"rivals":/, /"grant_s":/], none: [/"presence"/] },
	"s07-out": { every: [/В конфигурации найдены три ошибки\./, /Третья: лишняя ссылка\./], none: [/violations|Output format/] },
	"s08-rg-wide": { every: [/REFUSED ARGS/, /too broad/] },
	"s09-rg-ok": { every: [/Scenario/], none: [/Refused/] },
	"s10-net": { every: [/\b200\b/] },
	"s11-sandbox": { every: [/\/tmp\//] },
	"s12-headless": { every: [/dimensions|Xvfb|:1\d\d/] },
	"s13-docker": { every: [/"names"/] },
	"s14-budget-noreason": { every: [/REFUSED POLICY|missing required argument `reason`/] },
	"s15-budget-reason": { every: [/grant|reason/i], none: [/no justification/] },
	"s16-act-noconfirm": { every: [/REFUSED STATE/, /confirm/i] },
	"s17-gui": { every: [/window|forbidden|"ms"|code/i] },
	"s18-skill": { every: [/"class":"skill"/] },
	"s19-natural": { every: [/\d+/, /POVODOK|Povodok|povodok/], none: [/NO_SUCH_TOOL/] },
	"s20-economy": { every: [/"truncated":true/] },
	"s21-code-map": { every: [/files/, /tokens_saved/, /policy\.ts/] },
	"s22-only-failures": { every: [/"failed":1/, /AssertionError/, /"only":"failures"/], none: [/^ok$/m] },
	"s23-rg-around": { every: [/verdict\.ts:37: ?export/, /verdict\.ts-36-/, /verdict\.ts-38-/] },
	"s24-docker-wait-missing": { every: [/REFUSED HOST/, /not found/] },
	"s25-net-probe": { every: [/size_bytes|content_type/] },
	"s26-subagent": { every: [/read/, /edit/, /write/], none: [/(^|\n)(grep|glob|find|eval|web_search)(\s*\n|\s*$)/] },
	/** The inventory as the provider received it: the command tool on its own line, never as a name of the list. */
	"s27-inventory": { every: [/proxy command tool \(label eval-run\)/, /before_agent_start \S+ main prompt: owned=true/], none: [/[a-z]+(, [a-z]+)*, bash\\n/] },
	"s28-subagent-inventory": { every: [/proxy command tool \(label eval-run\)/, /before_agent_start \S+ sub prompt: owned=true/], none: [/[a-z]+(, [a-z]+)*, bash\\n/] },
};

/** Files of a scenario directory that carry the raw evidence next to the model reply. */
const LOGS = ["proxy.log", "requests.log"];

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
	console.error("usage: bun tools/live-check.ts <out-dir>...");
	process.exit(2);
}

const ids = Object.keys(EXPECT);
const failed: string[] = [];
const cells: string[][] = [];
for (const id of ids) {
	const row = [id];
	for (const dir of dirs) {
		// Raw tool results of the session: more reliable than the model's retelling of them.
		const cwd = `${dir.replace(/\/$/, "")}/${id}`;
		let text = "";
		try {
			text = readFileSync(join(dir, id, "out.txt"), "utf8") + readFileSync(join(dir, id, "err.txt"), "utf8");
			const sessionDir = sessionDirOf(cwd);
			const newest = readdirSync(sessionDir).sort().at(-1) ?? "";
			text += readFileSync(join(sessionDir, newest), "utf8").replaceAll('\\"', '"').replaceAll("\\n", "\n");
			for (const log of LOGS) if (existsSync(join(dir, id, log))) text += `\n${readFileSync(join(dir, id, log), "utf8")}`;
		} catch (error) {
			row.push("MISSING");
			failed.push(`${dir} ${id}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		const exp = EXPECT[id];
		const miss = exp.every.filter((re) => !re.test(text)).map(String);
		const hit = (exp.none ?? []).filter((re) => re.test(text)).map(String);
		if (miss.length > 0 || hit.length > 0) {
			row.push("FAIL");
			failed.push(`${dir} ${id}: missing ${miss.join(" | ")}${hit.length > 0 ? `; forbidden ${hit.join(" | ")}` : ""}`);
		} else row.push("ok");
	}
	cells.push(row);
}
const head = ["scenario", ...dirs.map((d) => d.split("/").slice(-2).join("/"))];
console.log(`| ${head.join(" | ")} |`);
console.log(`|---|${dirs.map(() => "---").join("|")}|`);
for (const row of cells) console.log(`| ${row.join(" | ")} |`);
if (failed.length > 0) {
	console.log("\nFailures:");
	for (const f of failed) console.log(`- ${f.slice(0, 220)}`);
	process.exit(1);
}
