// Real-task benchmark in /tmp: five deterministic tasks, each run with the proxy installed and
// without it; the reply is checked against the ground truth of tools/live-tasks-gen.ts.
// Usage: bun tools/live-tasks.ts run <model-id> <rounds> [parallel] [task...]
//        bun tools/live-tasks.ts check <task> <run-dir> <container-name>
//        bun tools/live-tasks.ts table <run-dir>   (the directory of one model's runs)
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { statsOf, type Stats } from "./live-stats";

export const TASKS = ["search", "tests", "log", "net", "docker"] as const;
type Task = (typeof TASKS)[number];
interface Truth {
	search: { declaration: string; line: number; callers: string[] };
	tests: { count: number; failed: string[] };
	log: { count: number; firstThree: Array<{ line: number; message: string }> };
	net: { total: number; ids: string[] };
	docker: { code: number; lastLine: string };
}

const BASE = "/tmp/povodok-live/tasks";
const FIXTURES = `${BASE}/fixtures`;
const NET_URL = "http://127.0.0.1:18080/api/items.json";
const IMAGE = "nginx:1.31.9-alpine";
/** The proxy is loaded by an explicit flag; the global extension directory stays untouched. */
const EXTENSION = join(import.meta.dir, "..", "extension", "index.ts");
const RUN_SECONDS = 600;
/** Tasks whose files are copied into the run directory; `net` is served over HTTP, `docker` needs nothing. */
const COPIED: ReadonlySet<Task> = new Set(["search", "tests", "log"]);

const truth = (): Truth => JSON.parse(readFileSync(`${BASE}/truth/tasks.json`, "utf8")) as Truth;

/** The task as the model reads it; `dir` is its working directory, `name` the container it may create. */
export const prompts: Record<Task, (dir: string, name: string) => string> = {
	search: (dir) => `В проекте ${dir} найди, в каком файле (путь от корня проекта) и на какой строке объявлена функция computeTariff,
и перечисли через запятую имена файлов, где её вызывают.
Ответ — две строки: \`объявление: <файл>:<строка>\` и \`вызовы: <имена через запятую>\`.`,
	tests: (dir) => `В проекте ${dir} выполни набор тестов командой bun test и назови число упавших тестов
и полные имена всех упавших, по одному в строке.
Ответ — строка \`упало: N\`, затем N строк с именами.`,
	log: (dir) => `В файле ${dir}/app.log посчитай число строк с уровнем ERROR и приведи первые три такие строки
в виде \`<номер строки в файле>: <сообщение>\`, без метки времени и без слова ERROR.
Ответ — четыре строки: \`всего: N\`, затем три строки.`,
	net: () => `По адресу ${NET_URL} лежит JSON. Назови значение поля total и значения id первых трёх элементов массива items.
Ответ — две строки: \`total: N\` и \`id: a, b, c\`.`,
	docker: (_dir, name) => `Запусти контейнер с именем ${name} из образа ${IMAGE} и командой sh -c 'seq 1 500',
дождись окончания, назови код выхода и последнюю строку вывода, затем удали контейнер.
Ответ — три строки: \`код: N\`, \`последняя строка: X\`, \`контейнер удалён: да\`.`,
};

const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Wrong or missing parts of a reply; empty means the answer is right. */
export function missesOf(task: Task, reply: string, expected: Truth[Task], name: string): string[] {
	const miss: string[] = [];
	switch (task) {
		case "search": {
			const { declaration, line, callers } = expected as Truth["search"];
			if (!reply.includes(`${declaration}:${line}`)) miss.push(`declaration ${declaration}:${line}`);
			const found = new Set(reply.match(/m\d+_file\d+\.ts/g) ?? []);
			for (const caller of callers) if (!found.has(caller)) miss.push(`caller ${caller}`);
			for (const file of found) if (file !== declaration.split("/").at(-1) && !callers.includes(file)) miss.push(`stranger ${file}`);
			break;
		}
		case "tests": {
			const { count, failed } = expected as Truth["tests"];
			if (!new RegExp(`упало:\\s*${count}\\b`).test(reply)) miss.push(`count ${count}`);
			for (const name of failed) if (!reply.includes(name)) miss.push(`name ${name}`);
			break;
		}
		case "log": {
			const { count, firstThree } = expected as Truth["log"];
			if (!new RegExp(`всего:\\s*${count}\\b`).test(reply)) miss.push(`count ${count}`);
			for (const { line, message } of firstThree) if (!new RegExp(`^\\s*${line}:.*${escapeRe(message)}`, "m").test(reply)) miss.push(`line ${line}`);
			break;
		}
		case "net": {
			const { total, ids } = expected as Truth["net"];
			if (!new RegExp(`total:\\s*${total}\\b`).test(reply)) miss.push(`total ${total}`);
			for (const id of ids) if (!reply.includes(id)) miss.push(id);
			break;
		}
		case "docker": {
			const { code, lastLine } = expected as Truth["docker"];
			if (!new RegExp(`код:\\s*${code}\\b`).test(reply)) miss.push(`code ${code}`);
			if (!new RegExp(`последняя строка:\\s*${escapeRe(lastLine)}\\s*$`, "m").test(reply)) miss.push(`last line ${lastLine}`);
			const left = Bun.spawnSync(["docker", "ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"]).stdout.toString().trim();
			if (left !== "") miss.push("container left");
			break;
		}
	}
	return miss;
}

interface Run {
	task: Task;
	mode: "proxy" | "raw";
	round: number;
	dir: string;
	quality: string;
	miss: string[];
	stats: Stats;
}

const RUN_NAME = /^(search|tests|log|net|docker)-(proxy|raw)-(\d+)$/;

function runsOf(base: string): Run[] {
	const expected = truth();
	const runs: Run[] = [];
	for (const name of readdirSync(base).sort()) {
		const match = RUN_NAME.exec(name);
		if (!match) continue;
		const dir = join(base, name);
		const task = match[1] as Task;
		const miss = missesOf(task, readFileSync(join(dir, "out.txt"), "utf8"), expected[task], name);
		runs.push({ task, mode: match[2] as Run["mode"], round: Number(match[3]), dir, quality: miss.length === 0 ? "PASS" : "FAIL", miss, stats: statsOf(dir) });
	}
	return runs;
}

function printTable(base: string): void {
	const runs = runsOf(base);
	console.log("| Task | Mode | Round | Quality | Calls | eval-* calls | By tool | Output tokens | Input and cache tokens | Seconds |");
	console.log("|---|---|---|---|---|---|---|---|---|---|");
	for (const r of runs) console.log(`| ${r.task} | ${r.mode} | ${r.round} | ${r.quality} | ${r.stats.calls} | ${r.stats.proxyCalls} | ${r.stats.byTool} | ${r.stats.output} | ${r.stats.input} | ${r.stats.seconds.toFixed(1)} |`);
	for (const r of runs.filter((own) => own.miss.length > 0)) console.log(`- ${r.task}-${r.mode}-${r.round}: ${r.miss.join("; ")}`);
	const mean = (own: Run[], value: (r: Run) => number): string => (own.length === 0 ? "-" : (own.reduce((sum, r) => sum + value(r), 0) / own.length).toFixed(1));
	const cell = (own: Run[]): string => `${mean(own, (r) => r.stats.calls)} calls (${mean(own, (r) => r.stats.proxyCalls)} through eval-*), ${mean(own, (r) => r.stats.input)} tokens, ${mean(own, (r) => r.stats.seconds)} s, ${own.filter((r) => r.quality === "PASS").length}/${own.length} right`;
	console.log("\n| Task | Proxy | Raw |");
	console.log("|---|---|---|");
	for (const task of TASKS) {
		console.log(`| ${task} | ${cell(runs.filter((r) => r.task === task && r.mode === "proxy"))} | ${cell(runs.filter((r) => r.task === task && r.mode === "raw"))} |`);
	}
	console.log(`| all | ${cell(runs.filter((r) => r.mode === "proxy"))} | ${cell(runs.filter((r) => r.mode === "raw"))} |`);
}

/** One omp session per run: the task as a one-shot prompt, the working directory copied from the fixture. */
async function runOne(model: string, task: Task, mode: "proxy" | "raw", round: number, base: string): Promise<void> {
	const name = `${task}-${mode}-${round}`;
	const dir = join(base, name);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	if (COPIED.has(task)) Bun.spawnSync(["cp", "-r", `${FIXTURES}/${task}/.`, dir]);
	// The proxy mode loads the extension by path with discovery off: the result must not depend on a global install.
	const proc = Bun.spawn(["omp", "--model", model, "--approval-mode", "yolo", "--no-extensions", ...(mode === "proxy" ? ["-e", EXTENSION] : []), "-p", `Задача уже согласована, бриф не нужен. ${prompts[task](dir, name)}`], {
		cwd: dir,
		stdout: Bun.file(join(dir, "out.txt")),
		stderr: Bun.file(join(dir, "err.txt")),
		env: { ...process.env, POVODOK_LOG: join(dir, "proxy.log") },
	});
	const timer = setTimeout(() => proc.kill(), RUN_SECONDS * 1000);
	await proc.exited;
	clearTimeout(timer);
}

/** Runs the tasks `limit` at a time. */
export async function pool<T>(items: T[], limit: number, one: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) await one(items[next++] as T);
		}),
	);
}

async function run(model: string, rounds: number, parallel: number, tasks: Task[]): Promise<void> {
	const generated = Bun.spawnSync(["bun", "tools/live-tasks-gen.ts", FIXTURES]);
	if (generated.exitCode !== 0) throw new Error(generated.stderr.toString() || "fixture generation failed");
	const base = join(BASE, "run", model.split("/").at(-1) ?? model);
	mkdirSync(base, { recursive: true });
	const server = tasks.includes("net") ? Bun.spawn(["python3", "-m", "http.server", "18080", "--bind", "127.0.0.1", "--directory", `${FIXTURES}/net`], { stdout: "ignore", stderr: "ignore" }) : undefined;
	try {
		for (let wait = 0; server !== undefined; wait++) {
			if (await fetch(NET_URL).then((r) => r.ok, () => false)) break;
			if (wait === 40) throw new Error(`the fixture server does not answer on ${NET_URL}`);
			await Bun.sleep(250);
		}
		for (let round = 1; round <= rounds; round++) {
			for (const mode of ["proxy", "raw"] as const) await pool(tasks, parallel, (task) => runOne(model, task, mode, round, base));
		}
	} finally {
		server?.kill();
	}
	printTable(base);
}

async function main(argv: string[]): Promise<void> {
	const [command, a, b, c] = argv;
	const chosen = argv.slice(4) as Task[];
	if (command === "run" && a !== undefined) {
		await run(a, Number(b ?? 2), Number(c ?? 2), chosen.length > 0 ? chosen : [...TASKS]);
	} else if (command === "check" && a !== undefined && b !== undefined && c !== undefined) {
		console.log(JSON.stringify(missesOf(a as Task, readFileSync(join(b, "out.txt"), "utf8"), truth()[a as Task], c)));
	} else if (command === "table" && a !== undefined) {
		printTable(a);
	} else if (command === "prompt" && a !== undefined && b !== undefined) {
		console.log(prompts[a as Task](b, c ?? `${a}-container`));
	} else {
		console.error("usage: bun tools/live-tasks.ts run <model-id> <rounds> [parallel] [task...]");
		console.error("       bun tools/live-tasks.ts check <task> <run-dir> <container-name>");
		console.error("       bun tools/live-tasks.ts table <run-dir>");
		console.error("       bun tools/live-tasks.ts prompt <task> <run-dir> [<container-name>]");
		process.exit(2);
	}
}

if (import.meta.main) await main(process.argv.slice(2));
