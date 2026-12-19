// Fixtures and ground truth of the real-task benchmark (tools/live-tasks.ts): deterministic, no network.
// The truth is written beside the fixtures, never inside a task directory the model reads.
// Usage: bun tools/live-tasks-gen.ts <fixtures-dir>   (a directory under /tmp)
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = process.argv[2];
if (root === undefined || !root.startsWith("/tmp/")) {
	console.error("usage: bun tools/live-tasks-gen.ts <fixtures-dir-under-tmp>");
	process.exit(2);
}
const truth: Record<string, unknown> = {};
const pad = (n: number): string => String(n).padStart(2, "0");
const write = (path: string, body: string): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
};

/** Deterministic numbers in [0, 1): the fixtures never change between runs. */
function rng(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** 300 units in 12 modules; one declares computeTariff, nine call it, eight only mention it. */
function search(): void {
	const rand = rng(11);
	const name = (m: number, f: number): string => `m${m}_file${pad(f)}.ts`;
	const declaration = "3:7";
	const callers = new Set<string>();
	while (callers.size < 9) {
		const key = `${Math.floor(rand() * 12)}:${Math.floor(rand() * 25)}`;
		if (key !== declaration) callers.add(key);
	}
	const mentions = new Set<string>();
	while (mentions.size < 8) {
		const key = `${Math.floor(rand() * 12)}:${Math.floor(rand() * 25)}`;
		if (key !== declaration && !callers.has(key)) mentions.add(key);
	}
	let line = 0;
	for (let m = 0; m < 12; m++) {
		for (let f = 0; f < 25; f++) {
			const key = `${m}:${f}`;
			const a = 1 + Math.floor(rand() * 90);
			const b = 1 + Math.floor(rand() * 900);
			const lines = [`// Module m${m}, unit ${pad(f)}.`];
			if (callers.has(key)) lines.push(`import { computeTariff } from "../m3/m3_file07";`, "");
			if (key === declaration) lines.push("/** Tariff of one shipment: the base price times the rate. */", "export function computeTariff(base: number, rate: number): number {", "\treturn base * rate;", "}", "");
			lines.push(`export function helper_m${m}_${pad(f)}(x: number): number {`, `\treturn x * ${a} + ${b};`, `}`);
			if (callers.has(key)) lines.push("", "// The tariff of the default shipment of this unit.", `export const rate_m${m}_${pad(f)} = computeTariff(${a}, ${b});`);
			if (mentions.has(key)) lines.push("", "// see computeTariff for the rate table; this unit does not call it");
			if (key === declaration) line = lines.findIndex((l) => l.startsWith("export function computeTariff(")) + 1;
			write(join(root, "search", "src", `m${m}`, name(m, f)), `${lines.join("\n")}\n`);
		}
	}
	truth.search = {
		declaration: `src/m3/${name(3, 7)}`,
		line,
		callers: [...callers].map((key) => name(Number(key.split(":")[0]), Number(key.split(":")[1]))).sort(),
	};
}

/** 30 files of 10 tests; seven tests fail in five files. Bun reports failures in completion order, so the truth is a set. */
function tests(): void {
	const names = ["adds numbers", "subtracts numbers", "multiplies numbers", "reads config", "writes config", "parses empty list", "merges partial records", "sorts by name", "filters active rows", "counts totals"];
	const failing: Record<number, number[]> = { 3: [3, 6], 7: [5], 11: [0, 8], 19: [4], 24: [9] };
	const fullName = (file: number, test: number): string => `t${pad(file)} > ${names[test]}`;
	const failed: string[] = [];
	for (let file = 1; file <= 30; file++) {
		const body = [`import { describe, expect, test } from "bun:test";`, "", `describe("t${pad(file)}", () => {`];
		names.forEach((n, t) => {
			const a = file * 3 + t;
			const b = t * 7 + 1;
			const wrong = failing[file]?.includes(t) === true;
			body.push(`\ttest("${n}", () => {`, `\t\texpect(${a} + ${b}).toBe(${a + b + (wrong ? 1 : 0)});`, "\t});");
			if (wrong) failed.push(fullName(file, t));
		});
		body.push("});");
		write(join(root, "tests", "tests", `t${pad(file)}.test.ts`), `${body.join("\n")}\n`);
	}
	write(join(root, "tests", "package.json"), `${JSON.stringify({ name: "bench-tests", private: true })}\n`);
	truth.tests = { count: failed.length, failed };
}

/** 12000 log lines under the 2M search limit; 84 carry ERROR. */
function log(): void {
	const rand = rng(5);
	const total = 12000;
	const errors = new Set<number>();
	while (errors.size < 84) errors.add(1 + Math.floor(rand() * total));
	const messages = ["connection reset by peer while reading request", "upstream timed out after 30000 ms", "failed to acquire lock on queue head", "disk quota exceeded on volume /data", "invalid token in authorization header", "database pool exhausted, 32 of 32 busy", "payload rejected: field amount missing", "circuit breaker open for service billing", "cache deserialization failed for key session", "tls handshake failed with certificate expired", "dead letter queue depth above 1000", "worker heartbeat lost for pid 4821"];
	const levels = ["INFO ", "WARN ", "DEBUG"];
	const texts = ["request handled", "cache hit ratio 0.94", "retry scheduled", "connection opened", "config reloaded", "job dequeued", "snapshot written"];
	const lines: string[] = [];
	const firstThree: Array<{ line: number; message: string }> = [];
	let clock = Date.UTC(2026, 11, 16, 9, 0, 0);
	for (let i = 1; i <= total; i++) {
		clock += 37 + Math.floor(rand() * 900);
		const at = new Date(clock).toISOString().slice(11);
		const worker = 1 + Math.floor(rand() * 8);
		if (errors.has(i)) {
			const message = messages[Math.floor(rand() * messages.length)] ?? "";
			lines.push(`${at} ERROR [worker-${worker}] ${message}`);
			if (firstThree.length < 3) firstThree.push({ line: i, message });
		} else {
			const text = texts[Math.floor(rand() * texts.length)] ?? "";
			lines.push(`${at} ${levels[Math.floor(rand() * levels.length)] ?? ""} [worker-${worker}] ${text} path=/v1/items/${Math.floor(rand() * 500)} status=${rand() < 0.9 ? 200 : 404} ms=${Math.floor(rand() * 400)}`);
		}
	}
	write(join(root, "log", "app.log"), `${lines.join("\n")}\n`);
	truth.log = { count: errors.size, firstThree };
}

/** A JSON body of about 260 KB; the answer is three fields of it. */
function net(): void {
	const rand = rng(7);
	const words = ["steel", "bolt", "panel", "cable", "bracket", "valve", "sensor", "filter", "gasket", "pump"];
	const items = Array.from({ length: 800 }, (_, i) => ({
		id: `itm_${String(i + 1).padStart(4, "0")}`,
		sku: `SKU-${100000 + i * 7}`,
		name: `${words[i % 10]} ${words[(i * 3 + 1) % 10]} unit ${i + 1}`,
		description: Array.from({ length: 24 }, () => words[Math.floor(rand() * 10)]).join(" "),
		price: Math.round((10 + rand() * 990) * 100) / 100,
		stock: Math.floor(rand() * 500),
	}));
	write(join(root, "net", "api", "items.json"), `${JSON.stringify({ total: 4231, page: 1, page_size: 800, items }, null, 1)}\n`);
	truth.net = { total: 4231, ids: items.slice(0, 3).map((item) => item.id) };
}

rmSync(root, { recursive: true, force: true });
search();
tests();
log();
net();
mkdirSync(join(root, "docker"), { recursive: true });
truth.docker = { code: 0, lastLine: "500" };
write(join(dirname(root), "truth", "tasks.json"), `${JSON.stringify(truth, null, 1)}\n`);
console.log(`fixtures in ${root}, truth in ${join(dirname(root), "truth", "tasks.json")}`);
