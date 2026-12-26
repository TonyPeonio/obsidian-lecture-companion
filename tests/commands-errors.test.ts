// The commands when something is missing, refused or broken: that the reason is said, that nothing is
// half done, and that nothing of the student's is written over.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { FakeEvent, type FakeElement, press, type } from "./fake-dom";
import { CANVAS, haveCanvas, SORTING } from "./fake-campus";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { toISODate } from "../src/core/notes";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const lecture = { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) };
const field = (app: AppUnderTest, n: number) => {
	const input = app.modal.modalEl.querySelectorAll("input")[n];
	if (!input) throw new Error(`no field ${n}`);
	return input;
};

describe("a review note, from its dialog", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-20T12:00:00") }));
	const files = { [NOTE]: lectureOnDisk({ summary: "### In one sentence\nSorting was compared.", transcript: LONG_TRANSCRIPT }) };

	it("knows the course of the open note and the last four weeks, and opens what it wrote", async () => {
		haveOllama("The weeks were about sorting.");
		const app = await startPlugin({ files });
		app.open(NOTE);
		await app.command("review-note");
		expect([0, 1, 2].map((n) => field(app, n).value)).toEqual(["Bio", "2026-02-20", "2026-03-20"]);
		await app.press("Write review note");
		await until("the note", () => app.notices().includes("Review note written"));
		const path = "Courses/Bio/Review 2026-02-20–2026-03-20.md";
		expect(app.read(path)).toContain("The weeks were about sorting.");
		expect(app.read(path)).toContain("Sorting was compared.");
		expect(app.app.workspace.activeFile?.path).toBe(path);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("without a course asks for one; without lectures says so; cancelled, does nothing", async () => {
		const app = await startPlugin({ files });
		const before = app.paths();
		await app.command("review-note");
		await app.press("Write review note");
		expect(app.notices()).toContain("Choose a course.");
		await app.type("input", "Chem");
		await app.press("Write review note");
		await until("the reason", () => app.notices().includes("No lecture notes of Chem"));
		await app.command("review-note");
		await app.press("Cancel");
		expect(app.modals).toEqual([]);
		expect(app.paths()).toEqual(before);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("without a chat model fails with the reason, and writes nothing", async () => {
		const app = await startPlugin({ files });
		const before = app.paths();
		app.open(NOTE);
		await app.command("review-note");
		await app.press("Write review note");
		await until("the reason", () => app.notices().includes("Review note failed: Cannot reach Ollama"));
		expect(app.paths()).toEqual(before);
	});
});

describe("Rename a course, refused", () => {
	const rename = async (app: AppUnderTest, from: string, to: string): Promise<void> => {
		await app.command("rename-course");
		await app.type("input", from);
		field(app, 1).value = to;
		press(field(app, 1), "Enter");
		await tick();
	};

	it("the same name, or none", async () => {
		const app = await startPlugin({ files: lecture });
		await rename(app, "Bio", "Bio");
		expect(app.notices()).toContain("Choose a course and type a different new name.");
		expect(app.modals).toHaveLength(1);
		await app.press("Cancel");
		expect(app.modals).toEqual([]);
		await expect(app.plugin.renameCourse("Bio", " ")).rejects.toThrow("Both names are needed.");
	});

	it("a name no folder can have", async () => {
		const app = await startPlugin({ files: lecture });
		await rename(app, "Bio", "Bio: cells / genes?");
		await until("the reason", () => app.notices().includes("characters a file name cannot hold"));
		expect(app.has(NOTE)).toBe(true);
	});

	it("while this course is recorded", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await rename(app, "Bio", "Biology");
		await until("the reason", () => app.notices().includes("Stop the recording of this course first."));
		expect(app.has(NOTE)).toBe(true);
	});

	it("only in upper and lower case, it is done all the same", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ myNotes: "Mine." }), "Courses/Bio/Bio.md": "# Bio\n" } });
		await rename(app, "Bio", "BIO");
		await until("the end", () => app.notices().includes('Renamed "Bio" to "BIO"'));
		expect(app.paths().filter((p) => p.endsWith(".md")).sort()).toEqual(["Courses/BIO/2026-03-02.md", "Courses/BIO/BIO.md"]);
		expect(app.read("Courses/BIO/2026-03-02.md")).toContain("Mine.");
	});

	it("is known to the course site's course from then on", async () => {
		haveCanvas([{ id: 1, name: "Bio", code: "BIO1", decks: [] }]);
		const app = await startPlugin({ files: lecture, settings: CANVAS });
		await rename(app, "Bio", "Biology");
		await until("the end", () => app.notices().includes('Renamed "Bio" to "Biology"'));
		expect(app.saved().courseAliases).toMatch(/1 = Biology/);
	});
});

// A folder cannot hold a colon: the notes of "CS 101: Intro" are in the folder "CS 101- Intro". A
// rename that starts with the folder's name moves the folder, but the settings and the notes'
// `course:` keep the full name.
describe("Rename a course, of a name no folder can have", () => {
	const DIR = "Courses/CS 101- Intro";
	const WEEK1 = `${DIR}/2026-03-02.md`;
	const intro = lectureOnDisk({ course: "CS 101: Intro", transcript: "![[CS 101- Intro 2026-03-02 1000.webm]]\n\n**[0:00]** Hello." });
	const files = {
		[WEEK1]: intro,
		[`${DIR}/CS 101- Intro.md`]: "# CS 101: Intro\n\n## 2026-03-02\n",
		[`${DIR}/attachments/CS 101- Intro 2026-03-02 1000.webm`]: new Uint8Array([1, 2, 3]),
	};
	const offered = (app: AppUnderTest): string[] => app.modal.modalEl.querySelectorAll("option").map((o) => o.value);
	/** Types over the course as a person does: the field says "change" when it is left, not before. */
	const course = async (app: AppUnderTest, name: string): Promise<void> => {
		await app.type("input", name);
		expect(field(app, 0).value).toBe(name);
		field(app, 0).dispatchEvent(new FakeEvent("change"));
	};
	const to = (app: AppUnderTest, name: string): void => type(field(app, 1), name);
	/** What the window starts with when this note is open. */
	const starts = async (app: AppUnderTest, note: string): Promise<string> => {
		app.open(note);
		await app.command("rename-course");
		const name = field(app, 0).value;
		await app.press("Cancel");
		return name;
	};

	it("starts with the course's full name, and everything that has this name gets the new one", async () => {
		haveCanvas([{ id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }]);
		const app = await startPlugin({
			files,
			settings: { ...CANVAS, manualCourses: "CS 101: Intro", classSchedule: "CS 101: Intro = Mon 10:00-11:00", vocabularyExtra: "CS 101: Intro = Dijkstra", courseNotes: "CS 101: Intro = Notes/cs.md" },
		});
		app.open(WEEK1);
		await app.command("rename-course");
		expect(field(app, 0).value).toBe("CS 101: Intro");
		// The new name is typed over one that a folder can have.
		expect(field(app, 1).value).toBe("CS 101- Intro");
		to(app, "Intro CS");
		await app.press("Rename");
		await until("the end", () => app.notices().includes('Renamed "CS 101: Intro" to "Intro CS": folder and course note moved, 1 note updated, 1 recording renamed.'));
		expect(app.paths().filter((p) => p.startsWith("Courses/")).sort()).toEqual(["Courses/Intro CS/2026-03-02.md", "Courses/Intro CS/Intro CS.md", "Courses/Intro CS/attachments/Intro CS 2026-03-02 1000.webm"]);
		expect(await app.plugin.seriesOfNote("Courses/Intro CS/2026-03-02.md")).toBe("Intro CS");
		expect(app.saved()).toMatchObject({ manualCourses: "Intro CS", classSchedule: "Intro CS = Mon 10:00-11:00", vocabularyExtra: "Intro CS = Dijkstra", courseNotes: "Intro CS = Notes/cs.md", courseAliases: "7 = Intro CS" });
	});

	// A rename under a running recording moves its note and its audio file away: the rest of the lecture
	// is lost. The panel offers the folder's name, too, so either name can be the recording's.
	it.each([
		["CS 101: Intro", "CS 101: Intro"],
		["CS 101- Intro", "CS 101: Intro"],
		["CS 101: Intro", "CS 101- Intro"],
		["CS 101- Intro", "cs 101- intro"],
	])("is refused while %s is recorded and %s is to be renamed, and the recording goes on", async (recorded, renamed) => {
		haveWhisper();
		const app = await startPlugin({ files, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type(recorded, "2026-03-09");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		const before = app.paths();
		app.open(WEEK1);
		await app.command("rename-course");
		await app.type("input", renamed);
		to(app, "Intro CS");
		await app.press("Rename");
		await until("the reason", () => app.notices().includes("Stop the recording of this course first."));
		expect(app.plugin.session.status).toBe("recording");
		expect(app.paths()).toEqual(before);
		await panel.press(t("panel.pause"));
		await until("the pause", () => app.plugin.session.status === "paused");
		await expect(app.plugin.renameCourse(renamed, "Intro CS")).rejects.toThrow("Stop the recording of this course first.");
		expect(app.paths()).toEqual(before);
	});

	it("frees the panel of a recording that is done, whichever name it had", async () => {
		haveWhisper();
		const app = await startPlugin({ files, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("CS 101- Intro", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(app.plugin.session.status).toBe("idle");
		expect(app.plugin.session.course).toBe("");
	});

	it("gives the new name to every course of the site that had the old one", async () => {
		// The lab is filed under the lecture's name, and a line of last year's course is left over.
		haveCanvas([{ id: 8, name: "CS 101L: Laboratory", code: "CS101L", decks: [] }, { id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }, { id: 9, name: "Chem", code: "CHEM", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, courseAliases: "8 = CS 101: Intro\n5 = CS 101: Intro" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		// The lines that were there stay where they are.
		expect(app.saved().courseAliases).toBe("8 = Intro CS\n5 = Intro CS\n7 = Intro CS");
	});

	it("leaves an ordinary name to this year's course when last year's is renamed", async () => {
		haveCanvas([{ id: 2, name: "Biology", code: "BIO", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/Biology/2026-03-02.md": lectureOnDisk({ course: "Biology" }) }, settings: { ...CANVAS, courseAliases: "1 = Biology" } });
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(app.saved().courseAliases).toBe("1 = Biology 2025");
		expect(app.plugin.courseNames()).toEqual(expect.arrayContaining(["Biology", "Biology 2025"]));
	});

	it("renames a course in the folder Untitled while a note of another one is summarized", async () => {
		const app = await startPlugin({ files: { "Courses/Untitled/2026-03-02.md": lectureOnDisk({ course: "Untitled" }) } });
		// So it is for a summary of an open note: busy, and of no course.
		app.plugin.session.status = "summarizing";
		expect(app.plugin.session.isBusy).toBe(true);
		expect(app.plugin.session.course).toBe("");
		await app.plugin.renameCourse("Untitled", "Physics");
		expect(app.paths()).toEqual(["Courses/Physics/2026-03-02.md"]);
		expect(app.plugin.session.status).toBe("summarizing");
	});

	it("while another course is recorded, is done", async () => {
		haveWhisper();
		const app = await startPlugin({ files, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("CS 102: Intro", "2026-03-09");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(app.has("Courses/Intro CS/2026-03-02.md")).toBe(true);
		expect(app.has("Courses/CS 102- Intro/2026-03-09.md")).toBe(true);
	});

	it("does nothing when nothing was typed; the folder's own name can be typed as the new one", async () => {
		const app = await startPlugin({ files, settings: { manualCourses: "CS 101: Intro" } });
		const before = app.paths();
		app.open(WEEK1);
		await app.command("rename-course");
		await app.press("Rename");
		expect(app.notices()).toContain("Choose a course and type a different new name.");
		expect(app.modals).toHaveLength(1);
		expect(app.read(WEEK1)).toBe(intro);
		to(app, "CS 101- Intro");
		await app.press("Rename");
		await until("the end", () => app.notices().includes('Renamed "CS 101: Intro" to "CS 101- Intro"'));
		expect(app.paths()).toEqual(before);
		expect(await app.plugin.seriesOfNote(WEEK1)).toBe("CS 101- Intro");
		expect(app.saved().manualCourses).toBe("CS 101- Intro");
	});

	it("without an open note offers each course once, by its full name, and knows it by its folder's name, too", async () => {
		const app = await startPlugin({
			files: { ...files, "Meetings/1-1 Anna/2026-03-03.md": lectureOnDisk({ course: "1:1 Anna", meeting: true }), "Courses/What is Art/notes.md": "no properties", "Courses/Bio/2026-03-02.md": lectureOnDisk() },
			settings: { manualCourses: "What is Art?\nChem" },
		});
		await app.command("rename-course");
		expect(field(app, 0).value).toBe("");
		expect(field(app, 1).value).toBe("");
		expect(offered(app).sort()).toEqual(["1:1 Anna", "Bio", "CS 101: Intro", "Chem", "What is Art?"]);
		for (const [typed, full] of [["CS 101- Intro", "CS 101: Intro"], ["1-1 Anna", "1:1 Anna"], ["What is Art", "What is Art?"], ["What is Art History", "What is Art History"], ["Bio", "Bio"], ["CS 101: Intro", "CS 101: Intro"], ["", ""]] as const) {
			await course(app, typed);
			expect(field(app, 0).value).toBe(full);
		}
	});

	// Notes with "one note per course" have no properties; then the name is known from one of these.
	it.each([
		["the course list", { manualCourses: "CS 101: Intro" }],
		["the name given to a course of the site", { courseAliases: "7 = CS 101: Intro" }],
		["the meetings", { meetings: "CS 101: Intro", meetingFolder: "Courses" }],
		["the class schedule", { classSchedule: "CS 101: Intro = Mon 10:00-11:00" }],
		["the extra vocabulary", { vocabularyExtra: "CS 101: Intro = Dijkstra" }],
		["the course notes", { courseNotes: "CS 101: Intro = Notes/cs.md" }],
	])("finds the full name in %s when no note has it", async (_where, settings) => {
		const app = await startPlugin({ files: { [`${DIR}/CS 101- Intro.md`]: "## 2026-03-02\n" }, settings });
		expect(await starts(app, `${DIR}/CS 101- Intro.md`)).toBe("CS 101: Intro");
	});

	it("finds it at the course site, too", async () => {
		haveCanvas([{ id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }]);
		const app = await startPlugin({ files: { [`${DIR}/CS 101- Intro.md`]: "## 2026-03-02\n" }, settings: CANVAS });
		await app.plugin.refreshCourses();
		expect(await starts(app, `${DIR}/CS 101- Intro.md`)).toBe("CS 101: Intro");
	});

	// A rename changes only what has the name it is given. It must not leave behind what it reached
	// when the window always started with the folder's name.
	it.each([
		["a note", { [`${DIR}/2026-03-09.md`]: lectureOnDisk({ course: "CS 101- Intro" }) }, {}],
		["a note, in other letter case", { [`${DIR}/2026-03-09.md`]: lectureOnDisk({ course: "cs 101- intro" }) }, {}],
		["a note in a folder of the course's folder", { [`${DIR}/Labs/2026-03-09.md`]: lectureOnDisk({ course: "CS 101- Intro" }) }, {}],
		["a class whose time is still missing", {}, { classSchedule: "CS 101- Intro = Mon" }],
		["the course list", {}, { manualCourses: "CS 101- Intro" }],
		["the name given to a course of the site", {}, { courseAliases: "7 = CS 101- Intro" }],
		["the meetings", {}, { meetings: "CS 101- Intro", meetingFolder: "Courses" }],
		["the class schedule", {}, { classSchedule: "CS 101- Intro = Mon 10:00-11:00" }],
		["the extra vocabulary", {}, { vocabularyExtra: "CS 101- Intro = Dijkstra" }],
		["the course notes", {}, { courseNotes: "CS 101- Intro = Notes/cs.md" }],
	])("starts with the folder's name when %s has that one", async (_what, more, settings) => {
		const app = await startPlugin({ files: { ...files, ...more }, settings });
		expect(await starts(app, WEEK1)).toBe("CS 101- Intro");
		await app.command("rename-course");
		await course(app, "CS 101- Intro");
		expect(field(app, 0).value).toBe("CS 101- Intro");
	});

	it("starts with the folder's name when it cannot tell: two full names, a link, another course, nothing, or a note not read yet", async () => {
		const app = await startPlugin({
			files: {
				...files,
				"Courses/A- B/1.md": lectureOnDisk({ course: "A: B" }),
				"Courses/A- B/2.md": lectureOnDisk({ course: "A/ B" }),
				"Courses/Bio/linked.md": '---\ncourse: "[[Bio]]"\n---\n',
				"Courses/Chem/moved.md": lectureOnDisk({ course: "Physics: Lab" }),
				"Courses/2026/a.md": "---\ncourse: 2026\n---\n",
				"Courses/untitled/a.md": '---\ncourse: ""\n---\n',
				"Courses/B- C/1.md": lectureOnDisk({ course: "B: C" }),
				"Meetings/B- C/1.md": lectureOnDisk({ course: "B: C", meeting: true }),
			},
		});
		expect(await starts(app, "Courses/A- B/1.md")).toBe("A- B");
		expect(await starts(app, "Courses/A- B/2.md")).toBe("A- B");
		expect(await starts(app, "Courses/Bio/linked.md")).toBe("Bio");
		expect(await starts(app, "Courses/Chem/moved.md")).toBe("Chem");
		expect(await starts(app, "Courses/2026/a.md")).toBe("2026");
		expect(await starts(app, "Courses/untitled/a.md")).toBe("untitled");
		// A course and a meeting in folders of the same name: only one of them would move.
		expect(await starts(app, "Courses/B- C/1.md")).toBe("B- C");
		expect(await starts(app, "Meetings/B- C/1.md")).toBe("B- C");
		// The course note has no property: the lecture beside it has.
		expect(await starts(app, `${DIR}/CS 101- Intro.md`)).toBe("CS 101: Intro");
		app.app.metadataCache.unindexed.add(WEEK1);
		expect(await starts(app, WEEK1)).toBe("CS 101- Intro");
	});

	it("is not kept from the full name by names of other courses, an empty one or a comment", async () => {
		const app = await startPlugin({
			files: { ...files, [`${DIR}/moved here.md`]: lectureOnDisk({ course: "Physics" }), "Courses/untitled/a.md": '---\ncourse: ""\n---\n', "Courses/untitled/b.md": lectureOnDisk({ course: "???" }) },
			settings: { manualCourses: "Bio", classSchedule: "# CS 101- Intro = Fri 9:00-10:00\nBio = Mon 10:00-11:00" },
		});
		expect(await starts(app, WEEK1)).toBe("CS 101: Intro");
		expect(await starts(app, "Courses/untitled/a.md")).toBe("???");
	});

	it("moves a listed meeting whose notes are still in the course folder", async () => {
		const app = await startPlugin({ files: { "Courses/1-1 Anna/2026-03-02.md": lectureOnDisk({ course: "1:1 Anna" }) }, settings: { meetings: "1:1 Anna" } });
		app.open("Courses/1-1 Anna/2026-03-02.md");
		await app.command("rename-course");
		to(app, "Anna");
		await app.press("Rename");
		await until("the end", () => app.notices().includes('to "Anna"'));
		expect(app.has("Courses/Anna/2026-03-02.md")).toBe(true);
	});
});

describe("which course a note belongs to", () => {
	it("is its property, else its folder, else its own name", async () => {
		const app = await startPlugin({ files: { "Courses/A/x.md": "---\ncourse: \"Machine Learning\"\n---\n", "Courses/Bio/y.md": "text", "Courses/Chem.md": "text", "Top.md": "text" } });
		expect(await app.plugin.seriesOfNote("Courses/A/x.md")).toBe("Machine Learning");
		expect(await app.plugin.seriesOfNote("Courses/Bio/y.md")).toBe("Bio");
		expect(await app.plugin.seriesOfNote("Courses/Chem.md")).toBe("Chem");
		expect(await app.plugin.seriesOfNote("Top.md")).toBe("Top");
		expect(app.plugin.courseOfPath("Courses/Bio/y.md")).toBe("Bio");
		expect(app.plugin.courseOfPath("Courses/Chem.md")).toBe("Chem");
		expect(app.plugin.courseOfPath("Elsewhere/Bio/y.md")).toBe("");
	});
});

describe("Move tasks and imports, with nothing to do", () => {
	it("say so and leave the note as it is", async () => {
		const app = await startPlugin({ files: { ...lecture, "Courses/Bio/Bio.md": "# Bio\n" } });
		app.open(NOTE);
		await app.command("move-todos");
		await until("the answer", () => app.notices().includes("No task lines found under My notes."));
		await app.command("import-folder");
		await until("the answer", () => app.notices().includes("No importable notes here"));
		expect(app.read(NOTE)).toBe(lecture[NOTE]);
	});

	it("an import counts as the student's work until it has ended, once", async () => {
		const app = await startPlugin();
		const ended = app.plugin.importStarted();
		const other = app.plugin.importStarted();
		expect(app.plugin.userWorkRunning()).toBe(true);
		ended();
		ended();
		expect(app.plugin.userWorkRunning()).toBe(true);
		other();
		expect(app.plugin.userWorkRunning()).toBe(false);
	});
});

describe("a chat model that is not there", () => {
	it.each([["make-flashcards", "Flashcards"], ["translate-transcript", "Translation failed"]])("%s says why and leaves the note as it is", async (id, said) => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "### Overview\nSorting was compared.\n\n### Questions to review\n1. What does bubble sort do with neighbours?\n2. Why is merge sort faster?" }) } });
		const before = app.read(NOTE);
		app.open(NOTE);
		await app.command(id);
		await until("the reason", () => app.notices().includes("Cannot reach Ollama"));
		expect(app.notices().toLowerCase()).toContain(said.toLowerCase());
		expect(app.read(NOTE)).toBe(before);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("a recording that ends without its summary is not called failed", async () => {
		haveWhisper();
		haveOllama(() => { throw new Error("out of memory"); });
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(300));
		await app.command("stop-recording");
		await until("the end", () => !app.plugin.session.isBusy && app.notices().includes(NOTE));
		expect(app.notices()).not.toContain(t("notice.stopFailed", { reason: "" }).trim());
		expect(section(app.read(NOTE), "Transcript")).toContain("Bubble sort");
	});
});

describe("a link to a recording", () => {
	const failsWith = async (url: string): Promise<string> => {
		const app = await startPlugin();
		return app.plugin.downloadMedia(url).then(() => "", (err: Error) => err.message);
	};

	it("that is no address, is not there, or is a web page: three different reasons", async () => {
		answer(/files\.example\/gone/, () => ({ status: 404 }));
		answer(/files\.example\/page/, () => ({ headers: { "Content-Type": "text/html" }, text: "<html>" }));
		expect(await failsWith("lecture.mp3")).toBe(t("notice.urlBad"));
		expect(await failsWith("https://files.example/gone.mp3")).toBe(t("err.linkAnswered", { status: 404 }));
		expect(await failsWith("https://files.example/page")).toBe(t("notice.urlNotMedia", { type: "text/html" }));
	});

	it("says while it is downloaded what it is", async () => {
		answer(/files\.example/, () => ({ headers: { "content-type": "audio/mpeg" }, bytes: new Uint8Array([1]).buffer }));
		const app = await startPlugin();
		const said: string[] = [];
		expect((await app.plugin.downloadMedia("https://files.example/a/Lecture%203.mp3?token=1", (m) => said.push(m))).name).toBe("Lecture 3.mp3");
		expect(said).toEqual([t("notice.urlDownloading", { name: "Lecture 3.mp3" })]);
	});
});

describe("slides, chosen or pulled by hand", () => {
	const BIO = { id: 1, name: "Bio", code: "BIO1", decks: [SORTING] };

	it("a meeting has none, and is not looked for on the course site", async () => {
		haveCanvas([BIO]);
		const note = "Meetings/Standup/2026-03-02.md";
		const app = await startPlugin({ files: { [note]: lectureOnDisk({ course: "Standup", meeting: true }) }, settings: CANVAS });
		app.open(note);
		await app.command("choose-slides");
		await until("the reason", () => app.notices().includes(t("slides.meeting", { name: "Standup" })));
		await app.plugin.pullSlidesCommand("2026-03-02", "Standup");
		expect(app.notices()).toContain(t("slides.meetingPull", { name: "Standup" }));
		expect(machine.requests.filter((r) => r.url.includes("/files"))).toEqual([]);
	});

	it("a course the site does not know is named", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: CANVAS });
		await app.plugin.pullSlidesCommand("2026-03-02", "Astronomy");
		expect(app.notices()).toContain(t("slides.noCourse", { site: "Canvas", course: "Astronomy" }));
		expect(app.stuckNotices()).toEqual([]);
	});

	it("a site that is down is said to be, and no notice stays", async () => {
		const app = await startPlugin({ files: lecture, settings: CANVAS });
		await app.plugin.pullSlidesCommand("2026-03-02");
		expect(app.notices()).toContain("Cannot reach Canvas");
		expect(app.stuckNotices()).toEqual([]);
		expect(app.read(NOTE)).toBe(lecture[NOTE]);
	});
});

describe("Ask about this lecture", () => {
	it.each([["at once", () => { throw new Error("no model"); }], ["later", () => Promise.reject(new Error("no model"))]])("says what Local Vault Agent answered when it fails %s", async (_when, openChatAbout) => {
		const app = await startPlugin({ files: lecture, before: (a) => (a.plugins.plugins["local-vault-agent"] = { api: { openChatAbout } }) });
		app.open(NOTE);
		await app.command("ask-about-lecture");
		await until("the reason", () => app.notices().includes("Local Vault Agent: no model"));
	});
});

describe("Transcribe the missing parts again", () => {
	it("without any missing part, or without the recording, says so and changes nothing", async () => {
		haveWhisper();
		const cut = lectureOnDisk({ transcript: "![[Bio 2026-03-02.webm]]\n\n**[0:00]** Hello.\n\n**[0:10]** ⚠ Not transcribed (0:10–0:40)" });
		const app = await startPlugin({ files: { ...lecture, "Courses/Bio/2026-03-04.md": cut } });
		app.open(NOTE);
		await app.command("retranscribe-missing");
		await until("the answer", () => app.notices().includes(t("notice.noGaps")));
		expect(app.read(NOTE)).toBe(lecture[NOTE]);
		app.clearNotices();
		app.open("Courses/Bio/2026-03-04.md");
		await app.command("retranscribe-missing");
		await until("the answer", () => app.notices() !== "" && !app.plugin.userWorkRunning() && app.stuckNotices().length === 0);
		expect(app.notices()).not.toContain(t("notice.noGaps"));
		expect(app.read("Courses/Bio/2026-03-04.md")).toBe(cut);
	});
});

describe("Try a sample, with a chat model", () => {
	it("gets a summary of its own from the model", async () => {
		haveOllama("### Overview\nWritten by the model.");
		const app = await startPlugin();
		await app.command("try-sample");
		await until("the summary", () => app.paths().some((p) => p.endsWith(`${toISODate()}.md`) && app.read(p).includes("Written by the model.")));
		expect(app.notices()).toContain(t("notice.sampleSummarizing"));
	});
});

describe("the ribbon", () => {
	it("the microphone opens the panel", async () => {
		const app = await startPlugin();
		expect(app.app.workspace.getLeavesOfType("lecture-companion-view")).toEqual([]);
		(app.plugin as unknown as { ribbon: { el: FakeElement }[] }).ribbon[0]?.el.click();
		await tick();
		expect(app.app.workspace.getLeavesOfType("lecture-companion-view")).toHaveLength(1);
		expect(page.opened).toEqual([]);
	});
});
