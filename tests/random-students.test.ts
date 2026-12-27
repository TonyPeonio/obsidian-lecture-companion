// Random students who type below the summary, edit in it, tick, rename, restart, summarize again and make cards: no word
// of theirs is lost or doubled, no line of an old summary goes to My notes, and there is one set of the plugin's cards.
// More of them: VAULTS=1500 FROM=70000 npx vitest run tests/random-students.test.ts. ONLY=70141 shows the notes of one of them, step by step.
import { expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { LONG_TRANSCRIPT, lectureOnDisk } from "./notes-on-disk";

const N = Number(process.env.VAULTS ?? 120), FROM = Number(process.env.FROM ?? 0), ONLY = Number(process.env.ONLY ?? 0);
type R = () => number;
function rng(seed: number): R { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
const pick = <T>(r: R, a: readonly T[]): T => a[Math.floor(r() * a.length)] as T;
let tok = 0;
const w = () => `W${++tok}x`;
const TYPED: Record<string, () => string> = {
	para: () => `Only chapters ${w()} to 4.`, two: () => `First ${w()}.\n\nSecond ${w()}.`, list: () => `- point ${w()}\n- other ${w()}`, nested: () => `- point ${w()}\n    - deeper ${w()}`,
	task: () => `- [ ] ask ${w()}`, done: () => `- [x] asked ${w()}`, number: () => `9. will ${w()} be asked?`, heading: () => `#### Mine ${w()}\n\n- see [2:30] ${w()}`, question: () => `- What is ${w()}?`,
	card: () => `Term ${w()}::meaning ${w()}`, code: () => "```js\nlet " + w() + "\n```", table: () => `| ${w()} | b |\n|---|---|\n| 1 | ${w()} |`, rule: () => `---\n${w()}`, quote: () => `> said ${w()}\n> and ${w()}`, math: () => `$$\n${w()}\n$$`,
};
interface Shape { head: string; body: (n: number) => string }
/** Every line of an answer has S<n>e in it, except for what is the same in every summary. */
const L = (n: number) => `S${n}e`;
for (const h of ["My notes", "Questions to review", "Summary", "Key points", "Action items", "Overview", "Homework"]) TYPED[`h ${h}`] = () => `#### ${h}\n\n- will ${w()} be asked?\nText ${w()}`;
const HEADS: ((n: number) => string)[] = [
	(n) => `### In one sentence\nIt was on ${L(n)}.\n\n### Key points\n- Point ${L(n)} [1:10]\n- Second ${L(n)} [2:31]\n\n`,
	(n) => `### Key points\n1. Point ${L(n)} [1:10]\n   - under ${L(n)}\n2. Second ${L(n)} [2:31]\n\n`,
	(n) => `# Summary of ${L(n)}\n\n## Overview\nText ${L(n)}.\n\n## Key points\n* Point ${L(n)}\n\n* Second ${L(n)}\n\n`,
	(n) => `**Overview**\n\nText ${L(n)}.\n\n`,
	(n) => `### 一句话\n关于 ${L(n)}。\n\n### 要点\n- 归并 ${L(n)} [1:10]\n\n`,
	(n) => `### Decisions\n- None.\n\n### Discussion\n- It ${L(n)} [1:10]\n\n### Announcements and deadlines\n- Homework ${L(n)} on Friday [2:31]\n\n`,
	(n) => `### Overview\nText ${L(n)}.\n\n| a ${L(n)} | b |\n|---|---|\n| 1 | ${L(n)} |\n\n`,
];
const ENDS: Record<string, (n: number) => string> = {
	questions: (n) => `### Questions to review\n1. Q${n}a what?\n2. Q${n}b why?`,
	bullets: (n) => `### Questions to review\n- Q${n}a what [1:10]?\n- Q${n}b why [2:31]?`,
	loose: (n) => `### Questions to review\n\n- Q${n}a what?\n\n- Q${n}b why?\n`,
	closing: (n) => `### Questions to review\n1. Q${n}a what?\n2. Q${n}b why?\n\nI hope this helps ${L(n)}!`,
	hint: (n) => `### Questions to review\n1. Q${n}a what?\n2. Q${n}b why?\n   (think of ${L(n)})`,
	same: () => `### Questions to review\n1. Qsa what?\n2. Qsb why?`,
	actions: (n) => `### Action items\n- [ ] **Ada** sends ${L(n)} [1:10]\n- [ ] Sam books ${L(n)} [2:31]`,
	none: () => `### Open questions\n- None.`,
	table: (n) => `### Terms and definitions\n| Term | Meaning |\n|---|---|\n| sort ${L(n)} | order |\n| merge | join |`,
	formula: (n) => `### Worked examples and formulas\n$$\nn ${L(n)}\n$$`,
	twice: (n) => `### Key points\n- Merge sort is faster.\n- Bubble ${L(n)}\n\n### Questions to review\n1. Q${n}a what?\n\n### Key points\n- Merge sort is faster.`,
	plain: (n) => `The lecture ${L(n)} was on sorting.\n\nThen it went on ${L(n)}.`,
	german: (n) => `### Fragen zur Wiederholung\n1. Was ist ${L(n)}?`,
	code: (n) => "### Worked examples and formulas\n```python\nsort(" + L(n) + ")\n```",
};
const quiet = async (app: AppUnderTest) => { await until("quiet", () => !app.plugin.session.isBusy && app.stuckNotices().length === 0, 8000); await tick(25); };
const store = (app: AppUnderTest): [string, string][] => [...(app.app as any).localStorage] as [string, string][];
const LONG = Array.from({ length: 90 }, (_, i) => `**[${i}:05]** ${["Merge sort splits the list in halves and merges the sorted pieces back together again, step by step, until the list is whole", "Bubble sort compares neighbours and swaps them whenever they are out of order, again and again until nothing moves any more"][i % 2]}, and that was sentence number ${i} of this long lecture on ${["heaps", "trees", "graphs", "queues"][i % 4]}.`).join("\n\n");

it("keeps every word of theirs", async () => {
	const bad: Record<string, string[]> = {};
	for (let i = 1; i <= N; i++) {
		const seed = ONLY || FROM + i;
		const r = rng(seed * 7919);
		for (let k = 0; k < 5; k++) r();
		tok = 0;
		const sections = r() < 0.5, crlf = r() < 0.2, meeting = r() < 0.2, on = r() < 0.4, parts = r() < 0.12, folder = meeting ? "Meetings" : "Courses";
		let note = sections ? `${folder}/Bio/Bio.md` : `${folder}/Bio/2026-03-02.md`;
		const mine = r() < 0.6 ? `Before ${w()}.\n\n#### Own ${w()}\n\n- a ${w()}` : "";
		const tr = parts ? LONG : LONG_TRANSCRIPT;
		const start = sections ? `## 2026-02-23\n\n### My notes\n\nold day ${w()}\n\n## 2026-03-02\n\n### Transcript\n\n${tr}\n\n${mine ? `### My notes\n\n${mine}\n\n` : ""}${r() < 0.5 ? `## 2026-03-04\n\nnext day ${w()}\n\n` : ""}## TODO\n\n- [ ] mine ${w()}\n` : lectureOnDisk({ transcript: tr, myNotes: mine, meeting });
		let sn = 0;
		const only = r() < 0.5 ? pick(r, Object.keys(ENDS)) : "";
		const headOnly = r() < 0.5 ? pick(r, HEADS) : null;
		const shapes: string[] = [];
		haveOllama((q) => {
			const system = q.messages[0]?.content ?? "", ask = q.messages.at(-1)?.content ?? "";
			const asked = [...ask.matchAll(/^(\d+)\. .*(?:\?|？)$/gm)];
			if (/flashcard answers/.test(system) || /flashcard answers/.test(ask)) return asked.map((m) => `${m[1]}. Ans ${sn}.`).join("\n");
			if (/You take notes on one part/.test(system)) return `### Key points\n- Merge part S${sn + 1}e\n- Splits S${sn + 1}e [1:05]\n\n### Terms and definitions\n- **Heap** — S${sn + 1}e`;
			sn++;
			if (/Write only the two sections/.test(system)) return `### In one sentence\nAll on ${L(sn)}.\n\n### Questions to review\n1. Q${sn}a what?\n2. Q${sn}b why?`;
			const kind = only || pick(r, Object.keys(ENDS));
			shapes.push(kind);
			return kind === "plain" ? ENDS.plain!(sn) : (headOnly ?? pick(r, HEADS))(sn) + ENDS[kind]!(sn);
		});
		const settings = { noteMode: sections ? "per-course-section" : "per-lecture", flashcards: on, ...(parts ? { numCtx: 4096 } : {}) } as any;
		const files = (app: AppUnderTest) => Object.fromEntries(app.paths().filter((p) => p.endsWith(".md")).map((p) => [p, app.read(p)]));
		let app = await startPlugin({ settings, files: { [note]: crlf ? start.replace(/\n/g, "\r\n") : start } });
		const nl = () => (app.read(note).includes("\r\n") ? "\r\n" : "\n");
		const H = sections ? "###" : "##";
		/** The Summary section of the lecture: where it begins and ends in the note's lines. */
		const range = (heading: string): [string[], number, number] | null => {
			const lines = app.read(note).split(/\r?\n/);
			const from = sections ? lines.indexOf("## 2026-03-02") : -1;
			const at = lines.findIndex((l, k) => k > from && l === `${H} ${heading}`);
			if (at < 0) return null;
			let code = false, end = lines.length;
			for (let k = at + 1; k < lines.length; k++) { if (/^```/.test(lines[k]!)) code = !code; if (!code && new RegExp(`^#{1,${H.length}} `).test(lines[k]!)) { end = k; break; } }
			return [lines, at + 1, end];
		};
		const body = (heading: string): string => { const g = range(heading); return g ? g[0].slice(g[1], g[2]).join("\n").trim() : ""; };
		const log: string[] = [], loose = new Set<string>(), after = new Set<string>();
		let ended = "";
		let endEdited = false, nth = 0;
		const run = async (cmd: string) => { (app as any).app.workspace.activeEditor = sections ? { editor: { getCursor: () => ({ line: 2 + app.read(note).split(/\r?\n/).indexOf("## 2026-03-02"), ch: 0 }) } } : undefined; app.open(note); await app.command(cmd); await quiet(app); };
		const summarize = async () => { const was = sn; await run("summarize-lecture-note"); expect(sn, `seed ${seed} ${log.join()}`).toBeGreaterThan(was); ended = (body("Summary").split("\n").pop() ?? "").trim(); endEdited = false; nth = body("Summary").split("\n").filter((l) => l.trim() === ended).length - 1; };
		const snaps: string[] = [];
		const steps = 3 + Math.floor(r() * 7);
		for (let k = 0; k < steps; k++) {
			const op = k === 0 ? "summarize" : pick(r, ["summarize", "summarize", "below", "below", "below", "inside", "tick", "rename", "restart", "cards", "cards", "card", "todos", "answer", "copy"]);
			let what: string = op;
			if (op === "summarize") await summarize();
			else if (op === "cards") { await run("make-flashcards"); }
			else if (op === "todos") { if (sections) await run("move-todos"); else { app.open(note); await app.command("move-todos"); await quiet(app); } }
			else if (op === "below" || op === "inside" || op === "tick" || op === "card" || op === "answer" || op === "copy") {
				const g = range(op === "card" ? "Flashcards" : "Summary");
				if (!g) { log.push(`${op}-`); continue; }
				const [lines, from, to] = g;
				let end = to; while (end > from && !lines[end - 1]!.trim()) end--;
				if (op === "below" || op === "card") {
					const kind = op === "card" ? pick(r, ["card", "para", "question"]) : pick(r, Object.keys(TYPED));
					const tight = r() < 0.35 && !["heading", "rule", "table"].includes(kind);
					what += `:${kind}${tight ? "!" : ""}`;
					const typed = TYPED[kind]!();
					if (op === "below" && endEdited) W(typed).forEach((q) => after.add(q));
					lines.splice(end, to - end, ...(tight ? [] : [""]), ...typed.split("\n"), "");
				} else if (op === "answer") {
					// Behind the plugin's last line, what is typed below it stays.
					const x = lines.map((l, y) => (y >= from && y < end && l.trim() === ended ? y : -1)).filter((y) => y >= 0)[nth] ?? -1;
					if (x < 0 || /^(\$\$|```|\|)/.test(ended)) { log.push("answer-"); continue; }
					const t = w(); loose.add(t); lines[x] = pick(r, [`${lines[x]} ${t}`, lines[x]!.replace("[ ]", "[x]") + ` ✅ 2026-03-05`, lines[x] + " ^a1b2c3"]);
				} else if (op === "copy") {
					const qs = lines.slice(from, end).filter((l) => /^(\d\.|-) Q/.test(l));
					// (Copied after the summary's last line was reworded, the copy is taken for its end.)
					if (!qs.length || endEdited) { log.push("copy-"); continue; }
					lines.splice(end, to - end, "", `Answers ${w()}`, "", ...qs.flatMap((q) => [q, `it is ${w()}`, ""]));
				} else if (op === "inside") {
					// A line of the plugin's own that is not its last one.
					const own = lines.map((l, x) => x).filter((x) => x >= from && x < end - 1 && /S\d+e/.test(lines[x]!) && !/^\|/.test(lines[x]!));
					if (!own.length || log.includes("copy")) { log.push("inside-"); continue; }
					const t = w(); loose.add(t);
					const x = pick(r, own); const was = lines[x]!; lines[x] = was.replace(/S\d+e/, (m) => `${m} ${t}`);
					if (was.replace(/ W\d+x| ✅ 2026-03-05| \^a1b2c3/g, "").replace("[x]", "[ ]").trim() === ended) { what += ":LAST"; W(lines.slice(x + 1, end).join("\n")).forEach((q) => after.add(q)); endEdited = true; }
				} else {
					const boxes = lines.map((_, x) => x).filter((x) => x >= from && x < end && /^- \[ \]/.test(lines[x]!));
					if (!boxes.length) { log.push("tick-"); continue; }
					const x = r() < 0.6 ? boxes.at(-1)! : pick(r, boxes); lines[x] = lines[x]!.replace("[ ]", "[x]");
				}
				await app.write(note, lines.join(nl()));
			} else if (op === "rename" && !sections) {
				const to = `${folder}/Bio/2026-03-02 T${k}.md`;
				(app.app as any).vault.config.alwaysUpdateLinks = true;
				await (app.app as any).fileManager.renameFile((app.app as any).vault.getAbstractFileByPath(note), to);
				note = to; await tick(20);
			} else if (op === "restart") {
				const kept = store(app), all = files(app);
				app.unload(); await tick(5);
				app = await startPlugin({ settings, files: all, before: (a: any) => kept.forEach(([x, v]) => a.localStorage.set(x, v)) });
			}
			log.push(what); snaps.push(`--- ${what}\n${app.read(note)}`);
		}
		await summarize(); log.push("summarize"); snaps.push(`--- summarize\n${app.read(note)}`);
		const summary = body("Summary"), my = body("My notes");
		if (!meeting) { await run("make-flashcards"); snaps.push(`--- cards\n${app.read(note)}`); }
		const all = Object.values(files(app)).join("\n");
		const probs: string[] = [], lost: string[] = [], lostAfter: string[] = [], dup: string[] = [];
		for (let x = 1; x <= tok; x++) { const t = `W${x}x`; if (loose.has(t)) continue; const c = all.replace(new RegExp(`^.*${t}.*::Ans.*$`, "gm"), "").split(t).length - 1; if (c === 0) (after.has(t) ? lostAfter : lost).push(t); if (c > 1) dup.push(t); }
		if (lostAfter.length) probs.push("lost below an edited last line");
		if (lost.length) probs.push("lost");
		if (dup.length) probs.push("dup");
		if (/S\d+e|- None\.|- Merge sort is faster/.test(my) || (!log.includes("copy") && /Q\d+[ab]|Qs[ab]/.test(my))) probs.push("old summary in My notes");
		if ((all.match(/S(\d+)e/g) ?? []).some((m) => m !== `S${sn}e` ) && new RegExp(`S(?!${sn}e)\\d+e`).test(summary)) probs.push("old lines in summary");
		if (W(summary).length) probs.push("typed words still in summary");
		const cards = (body("Flashcards").split("\n").filter((l) => /^Q\w+ .*::/.test(l)));
		const want = (summary.split(/^#+ Questions to review$/m)[1]?.split(/^#/m)[0]?.match(/Q\w+ w/g) ?? []).length;
		if (!meeting && want > 0 && cards.length !== want) probs.push(`cards ${cards.length > want ? "pile" : "missing"}`);
		if (Object.values(files(app)).some((t) => t.includes("\r\n") && /(?<!\r)\n/.test(t))) probs.push("mixed ends");
		if (/\n{4,}/.test(app.read(note).replace(/\r/g, ""))) probs.push("many empty lines");
		for (const p of probs) (bad[p] ??= []).push(`ONLY=${seed}: ${log.join()} | ${[...lost, ...lostAfter, ...dup].join(" ")}`);
		app.unload(); await tick(3);
		if (ONLY) throw new Error(`${probs.join() || "Nothing wrong"}\n${snaps.join("\n")}`);
	}
	expect(bad).toEqual({});
}, 600000);
const W = (s: string): string[] => s.match(/W\d+x/g) ?? [];
