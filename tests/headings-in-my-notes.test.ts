// One note per course: a heading of the student's own below My notes, named like a section of the plugin.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, requestsTo, speech } from "./fake-machine";
import { LONG_TRANSCRIPT } from "./notes-on-disk";
import { t } from "../src/i18n";

const P = "Courses/Bio/Bio.md";
const count = (md: string, what: string): number => md.split(what).length - 1;
const LAYOUT = { noteMode: "per-course-section" } as never;
const day = (rest: string): string => `## 2026-03-02\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n${rest}`;
const quiet = async (app: AppUnderTest): Promise<void> => {
	await until("the end", () => !app.plugin.session.isBusy && app.stuckNotices().length === 0);
	await tick(60);
};
async function run(app: AppUnderTest, command: string, times = 1): Promise<string> {
	(app as any).app.workspace.activeEditor = undefined;
	for (let i = 0; i < times; i++) {
		app.open(P);
		await app.command(command);
		await quiet(app);
	}
	return app.read(P);
}
const Q = "### Overview\nSorting.\n\n### Questions to review\n- What is bubble sort?\n- Why is merge sort fast?";
const model = (): void => void haveOllama((r: any) => (/^1\. What is bubble sort/m.test(r.messages.at(-1)?.content ?? "") ? "1. It compares neighbours.\n2. It halves the list." : Q));

describe("a heading \"Summary\" below My notes", () => {
	it("Cornell notes typed before the summary, summarized three times", async () => {
		model();
		const app = await startPlugin({ settings: LAYOUT, files: { [P]: day("### My notes\n\n#### Cues\n\n- heap\n\n#### Summary\n\nMY WORDS on sorting.\n") } });
		const md = await run(app, "summarize-lecture-note", 3);
		expect(count(md, "MY WORDS"), md).toBe(1);
		expect(count(md, "Sorting.")).toBe(1);
		expect(md).toContain("#### Summary\n\nMY WORDS on sorting.\n");
	});
	it("imported notes, summarized at once and again", async () => {
		model();
		const app = await startPlugin({ settings: LAYOUT, files: {} });
		const { importNotesAsLecture } = await import("../src/import");
		const long = "Cells are the smallest units of life and every one of them comes from another cell. ".repeat(12).trim();
		await importNotesAsLecture(app.plugin, { course: "Bio", date: "2026-03-02", text: `# Cells\n\n${long}\n\n## Summary\n\nMY WORDS on cells.\n`, summarize: true, matchSlides: "off" });
		await quiet(app);
		expect(count(app.read(P), "MY WORDS")).toBe(1);
		const md = await run(app, "summarize-lecture-note", 2);
		expect(count(md, "MY WORDS"), md).toBe(1);
		// The model reads them with the rest of the notes.
		expect(requestsTo("/api/chat").every((r: any) => (r.body as string).includes("MY WORDS"))).toBe(true);
	});
	it("a heading \"Flashcards\": the student's cards stand once", async () => {
		model();
		const app = await startPlugin({ settings: LAYOUT, files: { [P]: day("### My notes\n\n#### Flashcards\n\nMitosis::division\n") } });
		const md = await run(app, "make-flashcards", 2);
		expect(count(md, "Mitosis::division")).toBe(1);
		expect(count(md, "What is bubble sort?::")).toBe(1);
	});
	it("an own card in the day's Flashcards stays although there is a \"Flashcards\" below My notes", async () => {
		model();
		const app = await startPlugin({ settings: LAYOUT, files: { [P]: day("### My notes\n\n#### Flashcards\n\nMitosis::division\n\n### Flashcards\n\nOsmosis::water\n") } });
		const md = await run(app, "make-flashcards", 2);
		expect(count(md, "Mitosis::division")).toBe(1);
		expect(count(md, "Osmosis::water")).toBe(1);
	});
	it("a deadline that was deleted from the TODO list does not come back when an older summary is left below", async () => {
		const DEAD = "Announcements and deadlines";
		haveOllama(`### In one sentence\nNEW.\n\n### ${DEAD}\n- Homework 3 is due on Friday [1:10]\n- Exam is on May 5 [2:30]`);
		// 0.14.0 wrote its summary over one of 0.13.6, which stayed below. "Exam" was offered by 0.14.0 and is deleted since.
		const app = await startPlugin({ settings: LAYOUT, files: { [P]: day(`### Summary\n\n#### In one sentence\nMID.\n\n#### ${DEAD}\n- Homework 3 is due on Friday [1:10]\n- Exam is on May 5 [2:30]\n\n### In one sentence\nOLD.\n\n### ${DEAD}\n- Homework 3 is due on Friday [1:10]\n\n## TODO\n\n`) } });
		const md = await run(app, "summarize-lecture-note");
		expect(md.split("## TODO")[1]).not.toContain("Exam");
	});
	it("a second recording of the day goes on in the day's transcript", async () => {
		haveWhisper((n: number) => `Sentence number ${n} says that a for loop repeats its body for every item of the sequence, in order.`);
		model();
		const app = await startPlugin({ settings: LAYOUT, files: { [P]: `## 2026-03-02\n\n### My notes\n\n#### Transcript\n\nMY WORDS on the Tetrapod transcript.\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n` } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(100));
		await tick(50);
		await panel.press(t("panel.stop"));
		await quiet(app);
		expect(count(app.read(P), "MY WORDS")).toBe(1);
		expect(count(app.read(P), "Merge sort splits the list")).toBe(1);
		expect(app.read(P)).toContain("Sentence number");
	});
});
