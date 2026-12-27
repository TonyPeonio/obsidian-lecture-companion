// Where a summary ends, when its last line was changed by the student or stands in the note twice; own headings and cards with the plugin's names.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";

const NOTE = "Courses/Bio/2026-03-02.md", P = "Courses/Bio/Bio.md";
type Files = Record<string, string>;
const boot = (f: Files, settings: any = {}): Promise<AppUnderTest> => startPlugin({ settings, files: f });
async function run(app: AppUnderTest, cmd = "summarize-lecture-note", note = NOTE): Promise<string> {
	(app as any).app.workspace.activeEditor = undefined;
	app.open(note);
	await app.command(cmd);
	await until("end", () => !app.plugin.session.isBusy && app.stuckNotices().length === 0);
	await tick(60);
	return app.read(note);
}
/** The n-th answer; answers to flashcard questions. */
function model(...answers: string[]): void {
	let n = 0;
	haveOllama((r: any) => {
		const ask = r.messages.at(-1)?.content ?? "";
		if (/flashcard answers/.test(ask) || /flashcard answers/.test(r.messages[0]?.content ?? "")) return [...ask.matchAll(/^(\d+)\. .+$/gm)].map((m: any) => `${m[1]}. MODEL.`).join("\n");
		return answers[Math.min(n++, answers.length - 1)]!.replace(/#n/g, String(n));
	});
}
const Q = "### In one sentence\nSUM#n.\n\n### Key points\n- Point #n [1:10]\n\n### Questions to review\n1. What is bubble sort?\n2. Why is merge sort fast?";
const M = "### In one sentence\nSUM#n.\n\n### Discussion\n- Point #n [1:10]\n\n### Action items\n- [ ] Ada sends the slides [1:10]\n- [ ] Sam books a room [2:31]";
const lecture = (extra: any = {}): Files => ({ [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, ...extra }) });
const LASTQ = /^2\. Why is merge sort fast\?.*$/m;
async function twice(answer: string, edit: (md: string) => string): Promise<string> {
	model(answer);
	const app = await boot(lecture());
	const first = await run(app), typed = edit(first);
	expect(typed).not.toBe(first);
	await app.write(NOTE, typed);
	const md = await run(app);
	expect(section(md, "Summary")).toContain("SUM2");
	return md;
}
describe("last line changed, words below", () => {
	it("control", async () => expect(section(await twice(Q, (m) => m.replace(LASTQ, (l) => `${l}\n\nMY WORDS`)), "My notes")).toBe("MY WORDS"));
	it("the last question answered on its line", async () => expect(await twice(Q, (m) => m.replace(LASTQ, (l) => `${l} n log n comparisons.\n\nMY WORDS`))).toContain("MY WORDS"));
	it("a word of it corrected", async () => expect(section(await twice(Q, (m) => m.replace(LASTQ, (l) => `${l.replace("merge sort", "quick sort")}\n\nMY WORDS`)), "My notes")).toBe("MY WORDS"));
	it("a word put into it", async () => expect(await twice(M, (m) => m.replace("Sam books a room", "Sam (or Eve) books a room").replace(/^- \[ \] Sam.*$/m, (l) => `${l}\n\nMY WORDS`))).toContain("MY WORDS"));
	it("a block link to it", async () => expect(await twice(Q, (m) => m.replace(LASTQ, (l) => `${l} ^a1b2c3\n\nMY WORDS`))).toContain("MY WORDS"));
	it("Tasks ticks the last action item with a date", async () => expect(await twice(M, (m) => m.replace(/^- \[ \] (Sam books.*)$/m, "- [x] $1 ✅ 2026-03-05\n\nMY WORDS"))).toContain("MY WORDS"));
	it("a question put between them, Obsidian counts on", async () => expect(await twice(Q, (m) => m.replace(LASTQ, (l) => `2. MINE?\n${l.replace("2.", "3.")}\n\nMY WORDS`))).toContain("MY WORDS"));
});
describe("last line twice", () => {
	it("the questions copied below and answered", async () => {
		const md = await twice(Q, (m) => { const [a] = /^1\. What is bubble sort\?.*$/m.exec(m)!, [b] = LASTQ.exec(m)!; return m.replace(LASTQ, (l) => `${l}\n\nMY ANSWERS\n\n${a}\nMINE swaps neighbours.\n\n${b}\nOWN n log n.`); });
		expect(md.match(/MY ANSWERS|MINE|OWN/g)).toEqual(["MY ANSWERS", "MINE", "OWN"]);
	});
	it("code at the end, own code below", async () => expect(await twice("### In one sentence\nSUM#n.\n\n### Worked examples and formulas\n```python\nsort(x)\n```", (m) => m.replace("sort(x)\n```", "sort(x)\n```\n\nMY WORDS\n\n```python\nMINE = 1\n```"))).toMatch(/MY WORDS[\s\S]*MINE/));
	it("formula at the end, own formula below", async () => expect(await twice("### In one sentence\nSUM#n.\n\n### Worked examples and formulas\n$$\nn \\log n\n$$", (m) => m.replace("\\log n\n$$", () => "\\log n\n$$\n\nMY WORDS\n\n$$\nMINE\n$$"))).toMatch(/MY WORDS[\s\S]*MINE/));
	it("the plugin's own twice: nothing of it goes to My notes", async () => {
		const md = await twice("### In one sentence\nSUM#n.\n\n### Decisions\n- None.\n\n### Discussion\n- A #n [1:10]\n\n### Open questions\n- None.", (m) => m.replace("SUM1", "SUM1 edited"));
		expect(section(md, "My notes")).toBe("");
	});
});
describe("headings of the student with the plugin's names", () => {
	it.each(["My notes", "Questions to review", "Summary", "Flashcards", "Key points", "Slides"])("### %s below the summary", async (h) => {
		const md = await twice(Q, (m) => m.replace(LASTQ, (l) => `${l}\n\nMINE first\n\n### ${h}\n\n- MY WORDS`));
		expect([md.split("MY WORDS").length - 1, md.split("MINE first").length - 1]).toEqual([1, 1]);
	});
	it("### My notes beside \"No summary yet\"", async () => {
		model(Q);
		const app = await boot(lecture({ summary: "_No summary yet._\n\n### My notes\n\n- MY WORDS" }));
		expect(await run(app)).toContain("MY WORDS");
	});
});
describe("cards", () => {
	const cards = (md: string): string[] => section(md, "Flashcards").split("\n").filter((l) => l.includes("::"));
	it("a question that ends with a colon", async () => {
		model("### Overview\nSUM#n.\n\n### Questions to review\n1. Explain the following term, stability:\n2. Why #n?");
		const app = await boot(lecture());
		for (let i = 0; i < 3; i++) { await run(app); await run(app, "make-flashcards"); }
		expect(cards(app.read(NOTE)).length).toBe(2);
	});
	it("own question below the review questions, own card for it", async () => {
		model(Q);
		const app = await boot(lecture());
		const md = await run(app);
		await app.write(NOTE, `${md.replace(LASTQ, (l) => `${l}\n3. What is heap sort?`).trimEnd()}\n\n## Flashcards\n\nWhat is heap sort?::MY OWN ANSWER\n`);
		await run(app);
		expect(await run(app, "make-flashcards")).toContain("MY OWN ANSWER");
	});
	it("own review questions in My notes and own cards, a day without a summary", async () => {
		model(Q);
		const app = await boot({ [P]: `## 2026-03-02\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n### My notes\n\n#### Questions to review\n\n- What is heap sort?\n\n### Flashcards\n\nWhat is heap sort?::MY OWN ANSWER\n` }, { noteMode: "per-course-section" });
		await run(app, undefined, P);
		expect(await run(app, "make-flashcards", P)).toContain("MY OWN ANSWER");
	});
});
it("a meeting: \"None.\" twice, the last one answered", async () => {
	let n = 0;
	haveOllama(() => (n++, `### In one sentence\nSUM${n}.\n\n### Decisions\n- None.\n\n### Action items\n- [ ] Ada sends SLIDES${n} [1:10]\n\n### Open questions\n- None.`));
	const m = "Meetings/Club/2026-03-02.md";
	const app = await startPlugin({ files: { [m]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, meeting: true, course: "Club", myNotes: "MINE" }) } });
	const go = async () => { app.open(m); await app.command("summarize-lecture-note"); await until("end", () => !app.plugin.session.isBusy); await tick(60); };
	await go();
	const md = app.read(m), at = md.lastIndexOf("- None.");
	await app.write(m, `${md.slice(0, at)}- None. (who books the room?)${md.slice(at + 7)}`);
	await go();
	expect(section(app.read(m), "My notes")).toBe("MINE");
});
