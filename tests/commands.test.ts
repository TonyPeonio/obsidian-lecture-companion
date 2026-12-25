// Every command of the command palette: it is there, it is offered when it can work, and it does what
// it says to the files of the vault.

import { describe, expect, it } from "vitest";
import { MANIFEST, page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine } from "./fake-machine";
import { type } from "./fake-dom";
import { environment } from "./obsidian-mock";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";
import { toISODate } from "../src/core/notes";

const NOTE = "Courses/Bio/2026-03-02.md";
const BACKUPS = `${MANIFEST.dir}/backups/`;
const backups = (app: AppUnderTest): string[] => [...app.app.vault.adapter.files.keys()].filter((p) => p.startsWith(BACKUPS));

describe("the command palette", () => {
	// People have hotkeys on these ids: an id that changes takes the hotkey away without a word.
	const IDS = [
		"open-panel", "start-recording", "pause-resume-recording", "stop-recording", "transcribe-audio-file", "pull-canvas-slides",
		"pull-canvas-slides-for-date", "import-note", "split-note", "import-folder", "rename-course", "repair-course-links",
		"rebuild-course-index", "move-todos", "convert-pptx-in-note", "choose-slides", "summarize-lecture-note", "mark-important",
		"mark-confusing", "insert-recording-time", "catch-up", "align-slides", "review-note", "ask-about-lecture", "import-captions",
		"make-flashcards", "export-anki", "feedback", "report-problem", "setup-checklist", "try-sample", "open-backups", "transcribe-url",
		"translate-transcript", "retranscribe-missing", "catch-up-waiting", "show-waiting", "start-whisper-server", "stop-whisper-server",
		"agent-conventions", "look-at-recording-inbox",
	];

	it("has all commands, under the ids they always had", async () => {
		const app = await startPlugin();
		expect(app.commandIds().sort()).toEqual([...IDS].sort());
	});

	it.each(["en", "de", "es", "fr", "pt-BR", "zh"])("names every command in %s, each differently", async (language) => {
		environment.language = language;
		const app = await startPlugin();
		const names = Object.values(app.app.commands.commands).map((c) => c.name);
		expect(names.every((n) => n.trim().length > 3 && !/^cmd\./.test(n))).toBe(true);
		expect(new Set(names).size).toBe(names.length);
	});

	it("offers without an open note only what needs none", async () => {
		const app = await startPlugin();
		const offered = IDS.filter((id) => id !== "insert-recording-time" && app.offers(id));
		expect(offered.sort()).toEqual([
			"agent-conventions", "catch-up-waiting", "feedback", "import-captions", "look-at-recording-inbox", "open-backups", "open-panel", "pull-canvas-slides",
			"pull-canvas-slides-for-date", "rebuild-course-index", "rename-course", "repair-course-links", "report-problem", "review-note", "setup-checklist",
			"show-waiting", "start-recording", "start-whisper-server", "stop-whisper-server", "transcribe-audio-file", "transcribe-url", "try-sample",
		]);
	});

	it("offers with a note open what works on a note, and not with a picture open", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk(), "Courses/Bio/photo.png": new Uint8Array([1]) } });
		const onNotes = ["import-note", "split-note", "import-folder", "move-todos", "convert-pptx-in-note", "choose-slides", "summarize-lecture-note", "align-slides", "ask-about-lecture", "make-flashcards", "export-anki", "translate-transcript", "retranscribe-missing"];
		app.open(NOTE);
		expect(onNotes.filter((id) => !app.offers(id))).toEqual([]);
		app.open("Courses/Bio/photo.png");
		expect(onNotes.filter((id) => app.offers(id)).sort()).toEqual(["export-anki", "import-folder"]);
	});
});

describe("when Obsidian only asks what can be done", () => {
	it("no command does anything yet", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "Sorting." }), "Old/notes.md": "# Lecture 2026-03-01\n\nSome words." } });
		await app.panel();
		const before = JSON.stringify(app.paths().map((p) => [p, p.endsWith(".md") ? app.read(p) : ""]));
		for (const path of [NOTE, "Old/notes.md"]) {
			app.open(path);
			for (const id of app.commandIds()) app.offers(id);
			await tick(50);
		}
		expect(app.modals).toEqual([]);
		expect(app.notices()).toBe("");
		expect(app.plugin.session.status).toBe("idle");
		expect(JSON.stringify(app.paths().map((p) => [p, p.endsWith(".md") ? app.read(p) : ""]))).toBe(before);
	});
});

describe("Import this note as a lecture", () => {
	const notes = "# Sorting\nBubble sort swaps neighbours.\n- [ ] read chapter 3\n";

	it("makes a lecture note of it, its tasks go to the course's list", async () => {
		const app = await startPlugin({ files: { "Inbox/Bio 2026-03-02.md": notes } });
		app.open("Inbox/Bio 2026-03-02.md");
		await app.command("import-note");
		const course = app.modal.modalEl.querySelector("input");
		if (!course) throw new Error("no course field");
		// The date comes from the name of the file.
		expect(app.modal.modalEl.querySelector("input[type=date]")?.value).toBe("2026-03-02");
		await app.press(t("import.go"));
		expect(app.notices()).toContain(t("import.needCourse"));
		await app.type("input", "Bio");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the note", () => app.has(NOTE));
		await until("the notice", () => app.notices().includes(t("import.created", { path: NOTE })));
		expect(section(app.read(NOTE), "My notes")).toContain("Bubble sort swaps neighbours.");
		expect(app.read(NOTE)).not.toContain("read chapter 3");
		expect(app.read("Courses/Bio/Bio.md")).toMatch(/- \[ \] read chapter 3/);
		// The note it came from is still there, as it was.
		expect(app.read("Inbox/Bio 2026-03-02.md")).toBe(notes);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("summarizes it when asked to", async () => {
		haveOllama("What was sorted.");
		const app = await startPlugin({ files: { "Inbox/2026-03-02.md": `${"Bubble sort swaps neighbours until the list is sorted. ".repeat(12)}\n` } });
		app.open("Inbox/2026-03-02.md");
		await app.command("import-note");
		await app.type("input", "Bio");
		await app.press(t("import.go"));
		await until("the summary", () => app.has(NOTE) && section(app.read(NOTE), "Summary").includes("What was sorted."));
	});

	it("is added to the lecture that is there already, below what it says", async () => {
		const app = await startPlugin({ files: { "Inbox/2026-03-02.md": notes, [NOTE]: lectureOnDisk({ myNotes: "Written in class." }) } });
		app.open("Inbox/2026-03-02.md");
		await app.command("import-note");
		await app.type("input", "Bio");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the notice", () => app.notices().includes(t("import.updated", { path: NOTE })));
		expect(section(app.read(NOTE), "My notes")).toMatch(/Written in class\.[\s\S]*Bubble sort swaps neighbours\./);
	});

	it("cancelled, does nothing", async () => {
		const app = await startPlugin({ files: { "Inbox/2026-03-02.md": notes } });
		const before = app.paths();
		app.open("Inbox/2026-03-02.md");
		await app.command("import-note");
		await app.press(t("import.cancel"));
		expect(app.paths()).toEqual(before);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("an empty note is refused", async () => {
		const app = await startPlugin({ files: { "Inbox/x.md": "---\na: 1\n---\n\n" } });
		app.open("Inbox/x.md");
		await app.command("import-note");
		expect(app.notices()).toContain(t("import.noText"));
	});
});

describe("Split this note into lectures", () => {
	const run = "Lecture 1 - 3.2.26\nBubble sort swaps neighbours.\n\nLecture 2 - 3.4.26\nMerge sort splits the list.\n";

	it("makes one lecture per date, and leaves out what is unticked", async () => {
		const app = await startPlugin({ files: { "Inbox/Bio.md": run } });
		app.open("Inbox/Bio.md");
		await app.command("split-note");
		const rows = app.modal.modalEl.querySelectorAll(".lc-split-row");
		expect(rows.map((r) => r.querySelector("input[type=date]")?.value)).toEqual(["2026-03-02", "2026-03-04"]);
		expect(rows.map((r) => r.querySelector(".lc-picker-name")?.textContent)).toEqual([expect.stringContaining("Lecture 1"), expect.stringContaining("Lecture 2")]);
		await app.type("input", "Bio");
		app.modal.modalEl.querySelector(".lc-import-form")?.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("split.go"));
		await until("the notes", () => app.has("Courses/Bio/2026-03-04.md"));
		await until("the end", () => app.stuckNotices().length === 0);
		expect(app.notices()).toContain(t("import.importingOne", { name: "2026-03-04", number: 2, total: 2 }));
		expect(section(app.read(NOTE), "My notes")).toContain("Bubble sort swaps neighbours.");
		expect(app.read(NOTE)).not.toContain("Merge sort");
		expect(section(app.read("Courses/Bio/2026-03-04.md"), "My notes")).toContain("Merge sort splits the list.");
		const course = app.read("Courses/Bio/Bio.md");
		expect(course).toContain("2026-03-02");
		expect(course).toContain("2026-03-04");
	});

	it("asks for a date where a ticked entry has none", async () => {
		const app = await startPlugin({ files: { "Inbox/Bio.md": run } });
		app.open("Inbox/Bio.md");
		await app.command("split-note");
		await app.type("input", "Bio");
		await app.type(".lc-split-date", "");
		await app.press(t("split.go"));
		expect(app.has(NOTE)).toBe(false);
		expect(app.modals).toHaveLength(1);
	});
});

describe("Import all notes in this folder", () => {
	it("imports what is not a lecture yet, one note per date", async () => {
		const app = await startPlugin({
			files: { "Courses/Bio/2026-03-02 Sorting.md": "Bubble sort.", "Courses/Bio/2026-03-04 Trees.md": "Binary trees.", "Courses/Bio/2026-03-06.md": lectureOnDisk({ date: "2026-03-06", myNotes: "Untouched." }), "Courses/Bio/Bio.md": "# Bio\n" },
		});
		app.open("Courses/Bio/2026-03-02 Sorting.md");
		const lecture = app.read("Courses/Bio/2026-03-06.md");
		await app.command("import-folder");
		await app.type("input", "Bio");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the end", () => app.notices().includes("Imported 2 of 2"));
		expect(section(app.read(NOTE), "My notes")).toContain("Bubble sort.");
		expect(section(app.read("Courses/Bio/2026-03-04.md"), "My notes")).toContain("Binary trees.");
		expect(app.read("Courses/Bio/2026-03-06.md")).toBe(lecture);
	});
});

/** The second field of the dialog. */
async function newName(app: AppUnderTest, name: string): Promise<void> {
	const field = app.modal.modalEl.querySelectorAll("input")[1];
	if (!field) throw new Error("no field for the new name");
	type(field, name);
	await tick();
}

describe("Rename a course", () => {
	const files = {
		[NOTE]: lectureOnDisk({ transcript: "![[Bio 2026-03-02.webm]]\n\n**[0:00]** Hello." }),
		"Courses/Bio/Bio.md": "# Bio\n\n## 2026-03-02\n- [[Courses/Bio/2026-03-02|2026-03-02]]\n",
		"Courses/Bio/attachments/Bio 2026-03-02.webm": new Uint8Array([1, 2, 3]),
		"Diary.md": "Today in [[Courses/Bio/Bio|Bio]]: [[Courses/Bio/2026-03-02]].",
		"Other/Bio.txt": "not the course",
	};

	it("moves its folder, notes and recordings, mends every link and makes copies first", async () => {
		const app = await startPlugin({ files, settings: { manualCourses: "Bio\nChem" } });
		app.open(NOTE);
		await app.command("rename-course");
		const [from, to] = app.modal.modalEl.querySelectorAll("input");
		if (!from || !to) throw new Error("two fields expected");
		expect(from.value).toBe("Bio");
		await newName(app, "Biology");
		await app.press("Rename");
		await until("the end", () => /Renamed "Bio" to "Biology"/.test(app.notices()));
		expect(app.notices()).toMatch(/folder and course note moved, 1 note updated, 1 recording renamed\./);
		expect(app.has("Courses/Biology/2026-03-02.md")).toBe(true);
		expect(app.has("Courses/Biology/Biology.md")).toBe(true);
		expect(app.paths().filter((p) => p.startsWith("Courses/Bio/"))).toEqual([]);
		expect(app.read("Courses/Biology/2026-03-02.md")).toMatch(/^course: "?Biology"?$/m);
		// Nothing links into the void.
		const links = [...app.read("Diary.md").matchAll(/\[\[([^\]|]+)/g)].map((m) => m[1] ?? "");
		expect(links).toHaveLength(2);
		for (const link of links) expect(app.app.metadataCache.getFirstLinkpathDest(link, "Diary.md"), link).not.toBeNull();
		const embed = /!\[\[([^\]]+)\]\]/.exec(app.read("Courses/Biology/2026-03-02.md"))?.[1] ?? "";
		expect(app.app.metadataCache.getFirstLinkpathDest(embed, "Courses/Biology/2026-03-02.md")?.stat.size).toBe(3);
		// The settings know the new name.
		expect(app.saved().manualCourses).toContain("Biology");
		expect(backups(app).length).toBeGreaterThan(0);
		expect(app.read("Other/Bio.txt")).toBe("not the course");
	});

	it("does not write over a course that is there already", async () => {
		const app = await startPlugin({ files: { ...files, "Courses/Biology/2026-03-02.md": lectureOnDisk({ course: "Biology", myNotes: "Keep me." }) } });
		app.open(NOTE);
		await app.command("rename-course");
		await newName(app, "Biology");
		await app.press("Rename");
		await until("the end", () => /Rename/.test(app.notices()));
		expect(app.read("Courses/Biology/2026-03-02.md")).toContain("Keep me.");
		expect(app.has(NOTE)).toBe(true);
	});
});

describe("the course's own note", () => {
	it("Rebuild lists every lecture under its date, once", async () => {
		const app = await startPlugin({
			files: { [NOTE]: lectureOnDisk({ summary: "Sorting was compared." }), "Courses/Bio/2026-03-04.md": lectureOnDisk({ date: "2026-03-04" }), "Courses/Bio/Bio.md": "# Bio\n\nMy own words.\n" },
		});
		for (let i = 0; i < 2; i++) {
			app.clearNotices();
			await app.command("rebuild-course-index");
			await until("the end", () => app.notices().includes("Course notes updated for 1 course (2 notes linked)."));
		}
		const course = app.read("Courses/Bio/Bio.md");
		expect(course).toContain("My own words.");
		for (const date of ["2026-03-02", "2026-03-04"]) expect(course.split(`Courses/Bio/${date}`)).toHaveLength(2);
	});

	it("Move tasks takes the open tasks out of the note and into the list", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ myNotes: "Before.\n- [ ] hand in sheet 4\nAfter." }) } });
		app.open(NOTE);
		await app.command("move-todos");
		await until("the list", () => app.has("Courses/Bio/Bio.md") && app.read("Courses/Bio/Bio.md").includes("hand in sheet 4"));
		const mine = section(app.read(NOTE), "My notes");
		expect(mine).toContain("Before.");
		expect(mine).toContain("After.");
		expect(mine).not.toContain("hand in sheet 4");
	});

	it("Repair links mends a link that still points at the old folder", async () => {
		const app = await startPlugin();
		await app.command("repair-course-links");
		await until("the answer", () => app.notices().includes("No broken links"));
	});
});

describe("Convert PowerPoint decks in this note", () => {
	const files = { [NOTE]: lectureOnDisk({ slides: "![[Week 1.pptx]]" }), "Courses/Bio/attachments/Week 1.pptx": new Uint8Array([1]) };

	it("puts the PDF in the deck's place", async () => {
		machine.converter = { kind: "libreoffice", path: "/usr/bin/soffice" };
		const app = await startPlugin({ files });
		app.open(NOTE);
		await app.command("convert-pptx-in-note");
		await until("the end", () => app.notices().includes(t("slides.convertedOne", { count: 1 })));
		expect(app.read(NOTE)).toContain("![[Week 1.pdf]]");
		expect(app.paths().some((p) => p.endsWith("Week 1.pdf"))).toBe(true);
		expect(app.paths().some((p) => p.endsWith("Week 1.pptx"))).toBe(false);
		expect(app.app.fileManager.trashed).toEqual(["Courses/Bio/attachments/Week 1.pptx"]);
	});

	it("without a program that can, says so and leaves the deck alone", async () => {
		const app = await startPlugin({ files });
		app.open(NOTE);
		await app.command("convert-pptx-in-note");
		expect(app.notices()).toContain(t("slides.noConverter"));
		expect(app.stuckNotices()).toEqual([]);
		expect(app.read(NOTE)).toContain("![[Week 1.pptx]]");
		expect(app.paths().some((p) => p.endsWith("Week 1.pptx"))).toBe(true);
	});
});

describe("what the chat model writes", () => {
	it("Summarize fills the Summary section and touches nothing else", async () => {
		haveOllama("Two ways of sorting.\n\n### Key points\n- Merge sort is faster [04:55]");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "My own words." }) } });
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await until("the summary", () => app.notices().includes(t("notice.summaryWritten")));
		const md = app.read(NOTE);
		expect(section(md, "Summary")).toContain("Two ways of sorting.");
		expect(section(md, "Transcript")).toBe(LONG_TRANSCRIPT);
		expect(section(md, "My notes")).toBe("My own words.");
	});

	it("a lecture's deadlines go to the course's list once: what the student deleted there stays away", async () => {
		const homework = "- Homework 3 is due on Friday [01:10]";
		const summary = (...deadlines: string[]): string => `### In one sentence\nTwo ways of sorting.\n\n### Announcements and deadlines\n${deadlines.join("\n")}`;
		haveOllama(summary(homework, "- The exam is on 20 March [04:55]"));
		const again = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: summary(homework) }) } });
		again.open(NOTE);
		await again.command("summarize-lecture-note");
		await until("the deadline", () => again.has("Courses/Bio/Bio.md") && again.read("Courses/Bio/Bio.md").includes("20 March"));
		expect(again.read("Courses/Bio/Bio.md")).not.toContain("Homework 3");
		expect(section(again.read(NOTE), "Summary")).toContain("Homework 3");
		again.unload();
		// For a lecture that had no summary yet both are new.
		const first = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		first.open(NOTE);
		await first.command("summarize-lecture-note");
		await until("the deadlines", () => first.has("Courses/Bio/Bio.md") && first.read("Courses/Bio/Bio.md").includes("20 March"));
		expect(first.read("Courses/Bio/Bio.md")).toMatch(/- \[ \] .*Homework 3/);
	});

	it("Summarize says why it could not", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await until("the reason", () => app.notices().includes("Cannot reach Ollama"));
		expect(section(app.read(NOTE), "Transcript")).toBe(LONG_TRANSCRIPT);
	});

	it("Translate adds a section, and the transcript stays", async () => {
		haveOllama(({ messages }) => `**[0:00]** Guten Morgen. ${messages.length}`);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: { translateLanguage: "German" } });
		app.open(NOTE);
		await app.command("translate-transcript");
		await until("the translation", () => app.read(NOTE).includes("Guten Morgen."));
		expect(app.read(NOTE)).toMatch(/## .*German/);
		expect(section(app.read(NOTE), "Transcript")).toBe(LONG_TRANSCRIPT);
		await until("the notice to go", () => app.stuckNotices().length === 0);
	});

	it("Flashcards are written below the summary, and Anki gets them as a file", async () => {
		haveOllama(({ messages }) => (/flashcard|answer/i.test(messages.map((m) => m.content).join(" ")) ? "Q1: They are compared and swapped when they are out of order." : "Sorting."));
		const summary = "Sorting was compared.\n\n### Review questions\n1. What does bubble sort do with neighbours?\n2. Why is merge sort faster?";
		const cards = "What does bubble sort do with neighbours?::It swaps them when they are out of order.\n\nWhy is merge sort faster?::It splits the list.";
		const app = await startPlugin({ files: { [NOTE]: `${lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary })}\n## Flashcards\n\n${cards}\n` } });
		app.open(NOTE);
		await app.command("export-anki");
		await until("the file", () => app.has("Courses/Bio/Bio flashcards for Anki.txt"));
		const file = app.read("Courses/Bio/Bio flashcards for Anki.txt");
		expect(file).toContain("What does bubble sort do with neighbours?");
		expect(file).toContain("It splits the list.");
		expect(page.revealed.at(-1)).toContain("Bio flashcards for Anki.txt");
	});

	it("Anki without flashcards says how to get some", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() } });
		app.open(NOTE);
		await app.command("export-anki");
		await until("the hint", () => app.notices().includes(t("cmd.makeFlashcards")));
	});

	it("a review note gathers the summaries of a range of dates", async () => {
		const app = await startPlugin({
			files: { [NOTE]: lectureOnDisk({ summary: "### In one sentence\nSorting was compared.\n\n### Key points\n- Merge sort is faster [04:55]", transcript: LONG_TRANSCRIPT }), "Courses/Bio/2026-03-04.md": lectureOnDisk({ date: "2026-03-04", summary: "### In one sentence\nTrees were drawn." }), "Courses/Bio/2026-05-04.md": lectureOnDisk({ date: "2026-05-04", summary: "### In one sentence\nToo late for the exam." }) },
		});
		const { path, lectures } = await app.plugin.makeReviewNote("Bio", "2026-03-01", "2026-03-31", false);
		expect(lectures).toBe(2);
		const review = app.read(path);
		expect(review).toContain("Sorting was compared.");
		expect(review).toContain("Trees were drawn.");
		expect(review).not.toContain("Too late");
		await expect(app.plugin.makeReviewNote("Bio", "2027-01-01", "2027-02-01", false)).rejects.toThrow("No lecture notes of Bio");
	});
});

describe("Try a sample", () => {
	it("needs nothing installed, and opens a finished lecture", async () => {
		const app = await startPlugin();
		await app.command("try-sample");
		await until("the sample", () => app.notices().includes("Sample lecture"), 6000);
		const note = app.paths().find((p) => p.endsWith(`${toISODate()}.md`)) ?? "";
		const md = app.read(note);
		expect(section(md, "Transcript")).toMatch(/\*\*\[\d+:\d{2}\]\*\*/);
		expect(section(md, "Summary").length).toBeGreaterThan(200);
		expect(md).toMatch(/!\[\[[^\]]+\.pdf\]\]/);
		expect(app.app.workspace.activeFile?.path).toBe(note);
	});

	it("twice does not write over what was added to it", async () => {
		const app = await startPlugin();
		await app.command("try-sample");
		await until("the sample", () => app.notices().includes("Sample lecture"), 6000);
		const note = app.app.workspace.activeFile?.path ?? "";
		await app.write(note, `${app.read(note)}\nMine.\n`);
		app.clearNotices();
		await app.command("try-sample");
		await until("the sample again", () => app.notices().includes("Sample lecture"), 6000);
		expect(app.read(note)).toContain("Mine.");
	}, 15_000);
});

describe("Captions", () => {
	const VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:04.000\nGood morning.\n\n00:01:00.000 --> 00:01:04.000\nWe sort lists today.\n";

	it("become the transcript, with the address of their video", async () => {
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await app.command("import-captions");
		await app.type("textarea", VTT);
		await app.type("input[type=url]", "https://www.youtube.com/watch?v=abc123");
		await app.press(t("captions.go"));
		await until("the note", () => app.has(NOTE) && app.read(NOTE).includes("We sort lists today."));
		await until("the video", () => /video: "?https:\/\/www\.youtube\.com\/watch\?v=abc123/.test(app.read(NOTE)));
		expect(machine.started).toEqual([]);
	});

	it("that are none cannot be imported", async () => {
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await app.command("import-captions");
		await app.type("textarea", "just a sentence");
		expect(app.modal.contentEl.textContent).toContain(t("captions.none"));
		await expect(app.press(t("captions.go"))).rejects.toThrow("disabled");
	});
});

describe("audio that is there already", () => {
	it("from a link is downloaded, transcribed and written into the note", async () => {
		haveWhisper();
		machine.audio = 20;
		const { answer } = await import("./fake-machine");
		answer(/files\.example/, () => ({ headers: { "content-type": "audio/mpeg" }, bytes: new Uint8Array([1, 2, 3]).buffer }));
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await app.command("transcribe-url");
		await app.type("input", "https://files.example/lecture.mp3");
		await app.press(t("url.go"));
		await until("the transcript", () => app.has(NOTE) && app.read(NOTE).includes("Bubble sort compares neighbours."));
		expect(app.read(NOTE)).toContain("![[lecture.mp3]]");
	});

	it("a link to a web page is refused with the reason", async () => {
		const { answer } = await import("./fake-machine");
		answer(/files\.example/, () => ({ headers: { "content-type": "text/html" }, text: "<html>" }));
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await app.command("transcribe-url");
		await app.type("input", "https://files.example/watch");
		await app.press(t("url.go"));
		await until("the reason", () => app.notices().includes("text/html"));
		expect(app.has(NOTE)).toBe(false);
	});
});

describe("the small ones", () => {
	it("Suggest an improvement opens GitHub, with nothing about the user in it", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() } });
		await app.command("feedback");
		expect(page.opened).toEqual(["https://github.com/TonyPeonio/obsidian-lecture-companion/issues/new?title=Suggestion%3A%20"]);
	});

	it("Open the backups folder says when there are none, else shows it", async () => {
		const app = await startPlugin();
		await app.command("open-backups");
		expect(app.notices()).toContain("No backups yet");
		await app.write(NOTE, lectureOnDisk());
		await app.plugin.backupNotes([NOTE], "test");
		await app.command("open-backups");
		expect(page.revealed.at(-1)).toMatch(/backups$/);
	});

	it("Show lectures waiting says that there are none", async () => {
		const app = await startPlugin();
		await app.command("show-waiting");
		await tick();
		expect(app.notices()).toContain(t("notice.noneWaiting"));
	});

	it("Whisper's server is started and stopped", async () => {
		haveWhisper();
		const app = await startPlugin();
		await app.command("start-whisper-server");
		await until("the server", () => app.plugin.server.state.status === "ready");
		await app.command("stop-whisper-server");
		expect(machine.started.map((p) => p.running)).toEqual([false]);
	});

	it("Ask about this lecture hands the note to Local Vault Agent, or says that it is not there", async () => {
		const asked: string[] = [];
		const with_ = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, before: (a) => (a.plugins.plugins["local-vault-agent"] = { api: { openChatAbout: (p: string) => asked.push(p) } }) });
		with_.open(NOTE);
		await with_.command("ask-about-lecture");
		expect(asked).toEqual([NOTE]);
		with_.unload();
		const without = await startPlugin({ files: { [NOTE]: lectureOnDisk() } });
		without.open(NOTE);
		await without.command("ask-about-lecture");
		expect(without.notices()).toMatch(/Local Vault Agent/);
	});

	it("Add lecture conventions writes into AGENT.md once, and only if it is there", async () => {
		const without = await startPlugin();
		await without.command("agent-conventions");
		expect(without.notices()).toContain(t("notice.agentMissing"));
		expect(without.has("AGENT.md")).toBe(false);
		without.unload();
		const app = await startPlugin({ files: { "AGENT.md": "# My rules\n" } });
		await app.command("agent-conventions");
		const once = app.read("AGENT.md");
		expect(once).toContain("# My rules");
		expect(once).toContain("Courses");
		await app.command("agent-conventions");
		expect(app.read("AGENT.md")).toBe(once);
	});
});
