// The plugin's earlier cards give way to its new ones, whatever the summary asks by then; the student's stay.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";

const NOTE = "Courses/Bio/2026-03-02.md";
const P = "Courses/Bio/Bio.md";
/** Every summary asks other questions, as a model does. */
function model(noCards: number[] = []): void {
	let n = 0;
	haveOllama((r: any) => {
		const asked = [...(r.messages.at(-1)?.content ?? "").matchAll(/^(\d)\. (?:Q(\d) )?.*\?$/gm)] as RegExpMatchArray[];
		if (asked.length > 0) return noCards.includes(Number(asked[0]![2])) ? "" : asked.map((m) => `${m[1]}. An answer.`).join("\n");
		n++;
		return `### Overview\nSorting ${n}.\n\n### Questions to review\n- Q${n} What is bubble sort [0:00]?\n- Q${n} Why is merge sort fast?`;
	});
}
const quiet = async (app: AppUnderTest): Promise<void> => {
	await until("the end", () => !app.plugin.session.isBusy && app.stuckNotices().length === 0);
	await tick(60);
};
async function run(app: AppUnderTest, command: string, note = NOTE): Promise<void> {
	(app as any).app.workspace.activeEditor = undefined;
	app.open(note);
	await app.command(command);
	await quiet(app);
}
const cards = (app: AppUnderTest, note = NOTE): string[] => (note === NOTE ? section(app.read(note), "Flashcards") : app.read(note)).split("\n").filter((l) => l.includes("::")).map((l) => l.split("::")[0]!);
const store = (app: AppUnderTest): [string, string][] => [...(app.app as any).localStorage] as [string, string][];
async function restarted(app: AppUnderTest, settings: any = {}): Promise<AppUnderTest> {
	const kept = store(app);
	return startPlugin({ settings, files: Object.fromEntries(app.paths().filter((p) => p.endsWith(".md")).map((p) => [p, app.read(p)])), before: (a: any) => kept.forEach(([k, v]) => a.localStorage.set(k, v)) });
}

describe("one set of the plugin's cards", () => {
	it("default settings: summary and cards, three times, with a card of one's own and a restart", async () => {
		model();
		let app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		await run(app, "summarize-lecture-note");
		await run(app, "make-flashcards");
		expect(cards(app)).toEqual(["Q1 What is bubble sort?", "Q1 Why is merge sort fast?"]);
		await app.write(NOTE, `${app.read(NOTE).trimEnd()}\nMitosis::division\n`);
		await run(app, "summarize-lecture-note");
		await run(app, "make-flashcards");
		expect(cards(app)).toEqual(["Q2 What is bubble sort?", "Q2 Why is merge sort fast?", "Mitosis"]);
		app = await restarted(app);
		await run(app, "summarize-lecture-note");
		await run(app, "summarize-lecture-note");
		await run(app, "make-flashcards");
		expect(cards(app).filter((c) => c.startsWith("Q")).length).toBe(2);
		expect(cards(app)).toContain("Mitosis");
	});
	it("the note was renamed in between", async () => {
		model();
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		await run(app, "summarize-lecture-note");
		await run(app, "make-flashcards");
		const to = "Courses/Bio/2026-03-02 Sorting.md";
		(app.app as any).vault.config.alwaysUpdateLinks = true;
		await (app.app as any).fileManager.renameFile((app.app as any).vault.getAbstractFileByPath(NOTE), to);
		await tick(20);
		await run(app, "summarize-lecture-note", to);
		await run(app, "make-flashcards", to);
		expect(cards(app, to)).toEqual(["Q2 What is bubble sort?", "Q2 Why is merge sort fast?"]);
	});
	it("made by 0.14.0, summary written anew by this version", async () => {
		model();
		const app = await startPlugin({ files: { [NOTE]: `${lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "### Overview\nx.\n\n### Questions to review\n- **Old** one [0:00]?" })}\n## Flashcards\n\n#flashcards\n\nOld one?::Yes.\n` } });
		await run(app, "summarize-lecture-note");
		await run(app, "make-flashcards");
		expect(cards(app)).toEqual(["Q1 What is bubble sort?", "Q1 Why is merge sort fast?"]);
	});
	it("setting on: the cards of the second summary fail", async () => {
		model([2]);
		const app = await startPlugin({ settings: { flashcards: true } as any, files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		for (let i = 0; i < 3; i++) await run(app, "summarize-lecture-note");
		expect(cards(app)).toEqual(["Q3 What is bubble sort?", "Q3 Why is merge sort fast?"]);
	});
	it("a question is deleted, another reworded", async () => {
		model();
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "### Overview\nx.\n\n### Questions to review\n- One?\n- Two?\n- Three?" }) } });
		await run(app, "make-flashcards");
		expect(cards(app)).toEqual(["One?", "Two?", "Three?"]);
		await app.write(NOTE, app.read(NOTE).replace("\n- Three?", "").replace("- Two?", "- Two and a half?"));
		await run(app, "make-flashcards");
		expect(cards(app)).toEqual(["One?", "Two and a half?"]);
	});
	it.each([true, false])("one note per course, the cards of a summary of 0.13.6 (setting %s)", async (flashcards) => {
		model();
		const app = await startPlugin({ settings: { noteMode: "per-course-section", flashcards } as any, files: { [P]: `## 2026-03-02\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n### Summary\n\n### In one sentence\nOLD.\n\n### Questions to review\n- Old one?\n\n### Flashcards\n\n#flashcards\n\nOld one?::Yes.\nMitosis::division\n` } });
		await run(app, "summarize-lecture-note", P);
		if (!flashcards) await run(app, "make-flashcards", P);
		expect(cards(app, P)).toEqual(["Q1 What is bubble sort?", "Q1 Why is merge sort fast?", "Mitosis"]);
	});
	it("a card of one's own with a question that the plugin asked in another lecture stays", async () => {
		model();
		const other = "Courses/Bio/2026-03-09.md";
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }), [other]: `${lectureOnDisk({ transcript: LONG_TRANSCRIPT, date: "2026-03-09" })}\n## Flashcards\n\nQ1 Why is merge sort fast?::MINE\n` } });
		await run(app, "summarize-lecture-note");
		await run(app, "make-flashcards");
		await run(app, "summarize-lecture-note", other);
		await run(app, "make-flashcards", other);
		expect(app.read(other)).toContain("Q1 Why is merge sort fast?::MINE");
	});
});
