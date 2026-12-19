// Structural check of the Gherkin catalogue in features/: one Feature per file, every scenario has
// Given, When, Then and a `# src: <file>:<line>` reference that exists, tags limited to @gap.
// Prints the coverage table, the open decisions and every invalid source reference.
// Usage: bun tools/feature-check.ts [features-dir]
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = resolve(process.argv[2] ?? "features");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = readdirSync(dir).filter((f) => f.endsWith(".feature")).sort();
const open: string[] = [];
const invalid: string[] = [];
let broken = 0;
let totalScenarios = 0;
let totalGaps = 0;
const linesOf = new Map<string, number>();

for (const file of files) {
	const lines = readFileSync(join(dir, file), "utf8").split("\n");
	const features = lines.filter((l) => /^\s*Feature:/.test(l)).length;
	const tags = lines.flatMap((l) => (l.trim().startsWith("@") ? l.trim().split(/\s+/) : []));
	const badTags = tags.filter((t) => t !== "@gap");
	const blocks: string[][] = [];
	for (const line of lines) {
		if (/^\s*Scenario( Outline)?:/.test(line)) blocks.push([line]);
		else if (blocks.length > 0 && !/^\s*(Rule:|Feature:)/.test(line)) blocks.at(-1)?.push(line);
	}
	let missing = 0;
	let src = 0;
	for (const block of blocks) {
		const text = block.join("\n");
		if (!(/^\s*Given\b/m.test(text) && /^\s*When\b/m.test(text) && /^\s*Then\b/m.test(text))) missing++;
		const refs = [...text.matchAll(/^\s*#\s*src:\s*(\S+?):(\d+)/gm)];
		if (refs.length > 0) src++;
		for (const ref of refs) {
			const path = join(root, ref[1]);
			if (!existsSync(path)) {
				invalid.push(`${file}: ${ref[1]} does not exist`);
				continue;
			}
			const length = linesOf.get(path) ?? readFileSync(path, "utf8").split("\n").length;
			linesOf.set(path, length);
			if (Number(ref[2]) > length) invalid.push(`${file}: ${ref[1]}:${ref[2]} is beyond the end of the file (${length} lines)`);
		}
	}
	const gaps = lines.filter((l) => l.trim() === "@gap").length;
	for (const l of lines) {
		if (/^#\s*OPEN:/.test(l.trim())) open.push(`${file}: ${l.trim().replace(/^#\s*OPEN:\s*/, "").slice(0, 160)}`);
	}
	totalScenarios += blocks.length;
	totalGaps += gaps;
	const status = features === 1 && badTags.length === 0 && missing === 0 && src === blocks.length ? "ok" : "FAIL";
	if (status === "FAIL") broken++;
	console.log(`| \`${relative(root, join(dir, file))}\` | ${blocks.length} | ${src} | ${gaps} | ${status} |`);
}

console.log(`\nTotal: ${files.length} files, ${totalScenarios} scenarios, ${totalGaps} gaps, ${broken} broken.`);
if (invalid.length > 0) {
	console.log(`\nInvalid source references (${invalid.length}):`);
	for (const i of invalid.slice(0, 40)) console.log(`- ${i}`);
	if (invalid.length > 40) console.log(`- ... ${invalid.length - 40} more`);
}
if (open.length > 0) {
	console.log("\nOpen decisions:");
	for (const o of open) console.log(`- ${o}`);
}
process.exit(broken === 0 && invalid.length === 0 ? 0 : 1);
