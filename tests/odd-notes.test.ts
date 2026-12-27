// What students really have in their notes, file names and course names: cards of their own, dates without a year,
// headings under My notes, room left for later, quotation marks. Nothing of it is lost or misread.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { CANVAS, haveCanvas, SORTING } from "./fake-campus";
import { advance, clock, hear, record, slowWhisper } from "./lecture-clock";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { environment } from "./obsidian-mock";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const QUESTIONS = "### Overview\nSorting.\n\n### Questions to review\n1. What is bubble sort?\n2. Why is merge sort fast?";
const DUE = "### Overview\nSorting.\n\n### Announcements and deadlines\n- Essay due Friday";
const settle = async (app: AppUnderTest): Promise<void> => {
	await until("quiet", () => app.stuckNotices().length === 0);
	await tick(100);
};
const courses = (app: AppUnderTest): string[] => app.paths().filter((p) => p.startsWith("Courses/"));
const count = (text: string, part: string): number => text.split(part).length - 1;
async function importNote(app: AppUnderTest, path: string, summary = false): Promise<void> {
	app.open(path);
	await app.command("import-note");
	await app.type("input", "Bio");
	if (!summary) app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
	await app.press(t("import.go"));
	await settle(app);
}
async function summarize(app: AppUnderTest, path: string): Promise<void> {
	app.open(path);
	await app.command("summarize-lecture-note");
	await until("the end", () => !app.plugin.session.isBusy);
	await settle(app);
}
afterEach(() => vi.useRealTimers());

describe("flashcards of the student", () => {
	const MINE = ["Mitosis::division of the nucleus", "<!--SR:!2026-04-02,31,270-->", "Meiosis::makes gametes"];
	const answers = () => haveOllama((r) => (r.messages.at(-1)?.content.includes("What is bubble sort?") ? "1. It compares neighbours.\n2. It halves the list." : QUESTIONS));
	it.each([
		["### without the tag", `Intro.\n\n### Flashcards\n\n${MINE.join("\n")}\n\n### More\n\nend`],
		["## without the tag", `Intro.\n\n## Flashcards\n\n${MINE.join("\n")}`],
		["## with the tag, as Spaced Repetition users write it", `Intro.\n\n## Flashcards\n#flashcards\n\n${MINE.join("\n")}`],
	])("command, %s", async (_name, myNotes) => {
		answers();
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: QUESTIONS, myNotes }) } });
		for (let i = 0; i < 2; i++) {
			app.open(NOTE);
			await app.command("make-flashcards");
			await until("cards", () => /2 flashcards written/.test(app.notices()) && !app.plugin.session.isBusy);
			await settle(app);
			app.clearNotices();
		}
		const note = app.read(NOTE);
		for (const line of MINE) expect.soft(count(note, line), line).toBe(1);
		expect.soft(count(note, "What is bubble sort?::It compares neighbours.")).toBe(1);
		expect(note).toContain("Intro.");
	});
	it("summarize with the setting on", async () => {
		answers();
		const app = await startPlugin({ settings: { flashcards: true }, files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: `Intro.\n\n### Flashcards\n\n${MINE.join("\n")}` }) } });
		await summarize(app, NOTE);
		for (const line of MINE) expect.soft(app.read(NOTE), line).toContain(line);
		expect(app.read(NOTE)).toContain("What is bubble sort?::It compares neighbours.");
	});
	it("command, no summary yet, cards of one's own: the cards are made all the same", async () => {
		answers();
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: `Intro.\n\n### Flashcards\n\n${MINE.join("\n")}` }) } });
		app.open(NOTE);
		await app.command("make-flashcards");
		await until("the summary", () => app.read(NOTE).includes("Sorting."));
		await until("the end", () => !app.plugin.session.isBusy);
		await settle(app);
		for (const line of [...MINE, "What is bubble sort?::It compares neighbours."]) expect.soft(app.read(NOTE), line).toContain(line);
	});
	it("the plugin's own cards of the earlier summary are still replaced", async () => {
		haveOllama((r) => (r.messages.at(-1)?.content.includes("What is a heap?") ? "1. A tree." : "### Overview\nHeaps.\n\n### Questions to review\n1. What is a heap?"));
		const own = "#flashcards\n\nWhat is bubble sort?::It swaps.\n<!--SR:!2026-04-02,31,270-->\nWhy is merge sort fast?::It halves.";
		const app = await startPlugin({ settings: { flashcards: true }, files: { [NOTE]: `${lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: QUESTIONS, myNotes: "Intro." })}\n## Flashcards\n\n${own}\n` } });
		await summarize(app, NOTE);
		expect(section(app.read(NOTE), "Flashcards")).toBe("#flashcards\n\nWhat is a heap?::A tree.");
	});
});

describe("dates", () => {
	it("a folder of last semester, in January", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-10T12:00:00") });
		const app = await startPlugin({ files: { "Old/Oct 14 Cells.md": "Cells are small.", "Old/Nov 5 Enzymes.md": "Enzymes.", "Old/2026-9-5 Intro.md": "Intro.", "Old/2026.9.9 Water.md": "Water." } });
		app.open("Old/Oct 14 Cells.md");
		await app.command("import-folder");
		await until("dialog", () => app.modals.length > 0);
		await app.type("input", "Bio");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the end", () => /Imported \d+ of/.test(app.notices()));
		await tick(50);
		expect(courses(app)).toEqual(["Courses/Bio/2026-09-05.md", "Courses/Bio/2026-09-09.md", "Courses/Bio/2026-10-14.md", "Courses/Bio/2026-11-05.md", "Courses/Bio/Bio.md"]);
	});
});

describe("one note per course", () => {
	const long = "Cells are the smallest units of life and every one of them comes from another cell. ".repeat(12).trim();
	const SECTIONS = { noteMode: "per-course-section" } as const;
	it("imported notes with headings are summarized, and stand once after a second import", async () => {
		haveOllama(DUE);
		const app = await startPlugin({ settings: SECTIONS, files: { "Old/2026-03-02 cells.md": `# Cells\n\n${long}\n\n## Membranes\n\nLipids.\n` } });
		await importNote(app, "Old/2026-03-02 cells.md", true);
		expect.soft(app.notices()).not.toContain("Nothing to summarize");
		expect.soft(app.read("Courses/Bio/Bio.md")).toContain("Sorting.");
		await importNote(app, "Old/2026-03-02 cells.md");
		const note = app.read("Courses/Bio/Bio.md");
		expect.soft(count(note, "Lipids.")).toBe(1);
		// The title is the student's, too.
		expect.soft(note).toMatch(/^#+ Cells$/m);
		expect(note.indexOf("Lipids.")).toBeLessThan(note.indexOf("### Summary"));
	});
	it("a heading typed under My notes", async () => {
		haveOllama(DUE);
		const app = await startPlugin({ settings: SECTIONS, files: { "Courses/Bio/Bio.md": `## 2026-03-02\n\n### My notes\n\n### Cells\n\n${long}\n\n## 2026-03-04\n\n### My notes\n\nOther day.\n` } });
		(app.app.workspace as unknown as { activeEditor: unknown }).activeEditor = { editor: { getCursor: () => ({ line: 5, ch: 0 }) } };
		await summarize(app, "Courses/Bio/Bio.md");
		expect.soft(app.notices()).not.toContain("Nothing to summarize");
		expect(app.read("Courses/Bio/Bio.md")).toContain("Sorting.");
	});
});

describe("the student's own text", () => {
	it("a line in italics stays when notes are imported on that day", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "_exam covers chapters 1 to 4, no calculators_" }), "Old/2026-03-02 more.md": "More words of mine.\n" } });
		await importNote(app, "Old/2026-03-02 more.md");
		expect(section(app.read(NOTE), "My notes")).toBe("_exam covers chapters 1 to 4, no calculators_\n\nMore words of mine.");
	});
	it("a line in italics stays when a catch-up is added", async () => {
		haveWhisper("The lecturer explains how bubble sort compares every pair of neighbours in the list.");
		haveOllama("You missed bubble sort.");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ myNotes: "_exam covers chapters 1 to 4_" }) }, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press("Start recording");
		await until("rec", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(40));
		await until("live", () => panel.text(".lc-transcript").includes("bubble sort"));
		await panel.press(t("panel.catchUp"));
		await until("the catch-up", () => panel.el.textContent.includes("You missed bubble sort."));
		await panel.press(t("panel.catchUpAdd"));
		await tick(100);
		const mine = section(app.read(NOTE), "My notes");
		await panel.press("Stop and write the note");
		await until("done", () => app.plugin.session.status === "done");
		expect.soft(mine).toContain("You missed bubble sort.");
		expect(mine).toContain("_exam covers chapters 1 to 4_");
	});
	it("a note that held only tasks: the plugin's own line about it is still replaced", async () => {
		const app = await startPlugin({ files: { "Old/2026-03-02 a.md": "- [ ] read chapter 3\n", "Old/2026-03-02 b.md": "Words.\n" } });
		await importNote(app, "Old/2026-03-02 a.md");
		await importNote(app, "Old/2026-03-02 b.md");
		expect(section(app.read(NOTE), "My notes")).toBe("Words.");
	});
	it("blank lines and code typed while recording", async () => {
		clock();
		slowWhisper(1);
		const app = await startPlugin({ files: {}, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(60);
		const mine = "first thought\n\n\n\nroom for a drawing\n\n```python\ndef a():\n    return 1\n\n\ndef b():\n    return 2\n```\n\nlast";
		await app.write(NOTE, `${app.read(NOTE).trimEnd()}\n\n${mine}\n`);
		await hear(120);
		await advance(5);
		expect(app.read(NOTE)).toContain("Sentence number 5");
		expect(app.read(NOTE)).toContain(mine);
	});
});

describe("deadlines that begin with a day", () => {
	it("three sheets, three deadlines; summarized again, still three", async () => {
		environment.language = "de";
		haveOllama("### Overview\nSortieren.\n\n### Announcements and deadlines\n- 5. Oktober: Übungsblatt abgeben [0:00]\n- 12. Oktober: Übungsblatt abgeben [1:10]\n- 19. Oktober: Übungsblatt abgeben [2:31]");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		for (let i = 0; i < 2; i++) await summarize(app, NOTE);
		const todo = section(app.read("Courses/Bio/Bio.md"), "TODO");
		expect(todo.split("\n").map((l) => /\d+\. Oktober/.exec(l)?.[0])).toEqual(["5. Oktober", "12. Oktober", "19. Oktober"]);
	});
});

describe("tasks under a heading of the student", () => {
	it("are moved, and the headings, words and flashcards stay", async () => {
		const app = await startPlugin({ files: { [NOTE]: `${lectureOnDisk({ transcript: `${LONG_TRANSCRIPT}\n\n- [ ] said, not mine`, myNotes: "words\n\n## To do\n- [ ] read ch 3\n- [x] problem set\n\n## Rest\nend" })}\n## Flashcards\n\n#flashcards\n\nA::B\n` } });
		app.open(NOTE);
		await app.command("move-todos");
		await settle(app);
		const note = app.read(NOTE);
		const course = app.read("Courses/Bio/Bio.md");
		expect.soft(course).toContain("- [ ] read ch 3\n- [x] problem set");
		expect.soft(course).not.toContain("said, not mine");
		expect.soft(note).not.toContain("read ch 3");
		for (const kept of ["words", "## To do", "## Rest\nend", "\n\n## Flashcards\n\n#flashcards\n\nA::B\n", "said, not mine"]) expect.soft(note).toContain(kept);
	});
	it("one note per course: the course's TODO list is not taken apart", async () => {
		const md = "## 2026-03-02\n\n### My notes\n\nwords\n\n- [ ] read ch 3\n\n## TODO\n\n- [x] done long ago\n- [ ] old one\n";
		const app = await startPlugin({ settings: { noteMode: "per-course-section" }, files: { "Courses/Bio/Bio.md": md } });
		app.open("Courses/Bio/Bio.md");
		await app.command("move-todos");
		await settle(app);
		expect(section(app.read("Courses/Bio/Bio.md"), "TODO")).toBe("- [x] done long ago\n- [ ] old one\n- [ ] read ch 3");
	});
});

describe("the course property", () => {
	it("quotation marks: recorded, restarted, summarized from the open note", async () => {
		haveWhisper(LONG_TRANSCRIPT.replace(/\*\*\[[^\]]*\]\*\* /g, ""));
		haveOllama(DUE);
		const first = await startPlugin({});
		const panel = await first.panel();
		await panel.type('Topics: "Free Will"', "2026-03-02");
		await panel.press("Start recording");
		await until("rec", () => first.plugin.session.status === "recording");
		machine.recorder?.hear(speech(90));
		await panel.press("Stop and write the note");
		await until("done", () => first.plugin.session.status === "done");
		await settle(first);
		const files = Object.fromEntries(first.paths().map((p) => [p, first.read(p)]));
		const notes = courses(first);
		haveOllama("### Overview\nOther words.\n\n### Announcements and deadlines\n- Quiz on Monday");
		const app = await startPlugin({ files });
		const p = notes.find((x) => x.endsWith("2026-03-02.md")) ?? "";
		await summarize(app, p);
		expect.soft(courses(app)).toEqual(notes);
		expect(app.read(notes.find((x) => x !== p) ?? "")).toContain("Quiz on Monday");
	});
	it.each([`course: 'Topics: "Free Will"'`, "course:", 'course: ""', "course: Bio  # first year"])("%s", async (line) => {
		haveOllama(DUE);
		const folder = line.includes("Topics") ? "Topics- -Free Will" : "Bio";
		const p = `Courses/${folder}/2026-03-02.md`;
		const app = await startPlugin({ files: { [p]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }).replace(/^course: .*$/m, line) } });
		await summarize(app, p);
		expect(courses(app)).toEqual([p, `Courses/${folder}/${folder}.md`]);
	});
});

describe("a deck with a very long name", () => {
	it("keeps its file type", async () => {
		const base = "BIOL 2010 Principles of Cell and Molecular Biology - Lecture 07 - Membrane Transport, Ion Channels and the Action Potential (final version)";
		haveCanvas([{ id: 4, name: "Bio", decks: [{ ...SORTING, id: 14, name: `${base}.pdf`, updated: "2026-03-02T08:00:00" }] }]);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: { ...CANVAS, slideMatching: "always" } });
		app.open(NOTE);
		await app.command("choose-slides");
		await until("modal", () => app.modals.length > 0);
		await app.press("Attach selected");
		await settle(app);
		await tick(300);
		const decks = app.paths().filter((p) => p.includes("Principles"));
		expect(decks).toHaveLength(1);
		expect.soft(decks[0]).toMatch(/\.pdf$/);
		expect(app.read(NOTE)).toContain(`![[${decks[0]?.split("/").pop()}]]`);
	});
});
