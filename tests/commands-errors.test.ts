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

// A folder cannot hold a colon: the notes of "CS 101: Intro" are in the folder "CS 101- Intro". The
// settings and the notes' `course:` of one course can have either name; a rename changes both.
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
		expect(app.saved()).toMatchObject({ manualCourses: "Intro CS", classSchedule: "Intro CS = Mon 10:00-11:00", vocabularyExtra: "Intro CS = Dijkstra", courseNotes: "7 = Notes/cs.md\nIntro CS = Notes/cs.md", courseAliases: "7 = Intro CS" });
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

	it.each(["CS 101: Intro", "CS 101- Intro"])("gives the new name to every course of the site that had the old one, given %s", async (given) => {
		// The lab is filed under the lecture's name, and a line of last year's course is left over.
		haveCanvas([{ id: 8, name: "CS 101L: Laboratory", code: "CS101L", decks: [] }, { id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }, { id: 9, name: "Chem", code: "CHEM", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, courseAliases: "8 = CS 101: Intro\n5 = CS 101: Intro" } });
		await app.plugin.renameCourse(given, "Intro CS");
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

	/** `course:` of every lecture note, by path. */
	const courses = async (app: AppUnderTest): Promise<Record<string, string>> => {
		const out: Record<string, string> = {};
		for (const path of app.paths()) if (path.endsWith(".md") && /^course:/m.test(app.read(path))) out[path] = await app.plugin.seriesOfNote(path);
		return out;
	};

	// The panel offers the folder's name beside the full one, so some notes and settings of a course can
	// have the one and some the other. A rename changes both, whichever of them it is given.
	it.each(
		(
			[
				["a note", { [`${DIR}/2026-03-09.md`]: lectureOnDisk({ course: "CS 101- Intro" }) }, {}, {}],
				["a note, in other letter case", { [`${DIR}/2026-03-09.md`]: lectureOnDisk({ course: "cs 101- intro" }) }, {}, {}],
				["a note in a folder of the course's folder", { [`${DIR}/Labs/2026-03-09.md`]: lectureOnDisk({ course: "CS 101- Intro" }) }, {}, {}],
				["the course list", {}, { manualCourses: "Bio\nCS 101: Intro\nCS 101- Intro" }, { manualCourses: "Bio\nIntro CS" }],
				["the name given to a course of the site", {}, { courseAliases: "7 = CS 101- Intro\n8 = CS 101: Intro" }, { courseAliases: "7 = Intro CS\n8 = Intro CS" }],
				["the meetings", {}, { meetings: "CS 101- Intro", meetingFolder: "Courses" }, { meetings: "Intro CS" }],
				["the class schedule", {}, { classSchedule: "CS 101: Intro = Mon 10:00-11:00\nCS 101- Intro = Wed 10:00-11:00" }, { classSchedule: "Intro CS = Mon 10:00-11:00\nIntro CS = Wed 10:00-11:00" }],
				["a class whose time is still missing", {}, { classSchedule: "CS 101- Intro = Mon" }, { classSchedule: "Intro CS = Mon" }],
				["the extra vocabulary", {}, { vocabularyExtra: "CS 101: Intro = Dijkstra\nCS 101- Intro = Bellman" }, { vocabularyExtra: "Intro CS = Dijkstra\nIntro CS = Bellman" }],
				["the course notes", {}, { courseNotes: "CS 101- Intro = Notes/cs.md" }, { courseNotes: "Intro CS = Notes/cs.md" }],
			] as const
		).flatMap(([what, more, settings, after]) => ["CS 101: Intro", "CS 101- Intro"].map((given) => [what, given, more, settings, after] as const)),
	)("changes %s that has the folder's name, given %s", async (_what, given, more, settings, after) => {
		const app = await startPlugin({ files: { ...files, ...more }, settings });
		expect(await starts(app, WEEK1)).toBe("CS 101: Intro");
		await app.plugin.renameCourse(given, "Intro CS");
		expect(app.saved()).toMatchObject(after);
		// Only the list of the names that it had before has them.
		const { formerCourseNames, ...rest } = app.saved();
		expect(formerCourseNames.split("\n").map((line) => line.split(" = ")[1])).toEqual(["Intro CS", "Intro CS"]);
		expect(JSON.stringify(rest)).not.toMatch(/CS 101/i);
		expect(app.paths().filter((path) => /CS 101/i.test(path))).toEqual([]);
		const now = await courses(app);
		expect(Object.keys(now)).toHaveLength(1 + Object.keys(more).length);
		expect(new Set(Object.values(now))).toEqual(new Set(["Intro CS"]));
	});

	it("changes a name whose folder only lost a character at its end, too", async () => {
		const app = await startPlugin({
			files: { "Courses/What is Art/1.md": lectureOnDisk({ course: "What is Art?" }), "Courses/What is Art/2.md": lectureOnDisk({ course: "What is Art" }) },
			settings: { manualCourses: "What is Art?", classSchedule: "What is Art = Mon 10:00-11:00" },
		});
		expect(await starts(app, "Courses/What is Art/2.md")).toBe("What is Art?");
		await app.plugin.renameCourse("What is Art", "Art");
		expect(await courses(app)).toEqual({ "Courses/Art/1.md": "Art", "Courses/Art/2.md": "Art" });
		expect(app.saved()).toMatchObject({ manualCourses: "Art", classSchedule: "Art = Mon 10:00-11:00" });
	});

	it("gives the new name to the site's course that has the other name, not to one that only looks like it", async () => {
		haveCanvas([{ id: 8, name: "AI: 2 Lab", code: "C8", decks: [] }, { id: 7, name: "AI- 2", code: "C7", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/AI- 2/1.md": lectureOnDisk({ course: "AI: 2" }) }, settings: CANVAS });
		await app.plugin.renameCourse("AI: 2", "AI");
		expect(app.saved().courseAliases).toBe("7 = AI");
	});

	/** As after a start without a connection: the site's courses are not known. */
	const offline = (app: AppUnderTest): void => {
		app.plugin.courses = [];
		app.plugin.allCourses = [];
	};

	it("asks the site for its courses first when they are not known yet", async () => {
		haveCanvas([{ id: 1, name: "Bio: Lab", code: "B1", decks: [] }, { id: 2, name: "Bio- Lab", code: "B2", decks: [] }, { id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }]);
		const app = await startPlugin({
			files: { "Courses/Bio- Lab/1.md": lectureOnDisk({ course: "Bio: Lab" }), "Courses/Bio- Lab/2.md": lectureOnDisk({ course: "Bio- Lab" }), [WEEK1]: lectureOnDisk({ course: "CS 101- Intro" }) },
			settings: CANVAS,
		});
		await app.plugin.refreshCourses();
		// Only the site tells that "Bio: Lab" is a course of its own.
		offline(app);
		await app.plugin.renameCourse("Bio- Lab", "Lab");
		expect(await courses(app)).toMatchObject({ "Courses/Lab/1.md": "Bio: Lab", "Courses/Lab/2.md": "Lab" });
		offline(app);
		await app.plugin.renameCourse("CS 101- Intro", "Intro CS");
		expect(app.saved().courseAliases).toBe("2 = Lab\n7 = Intro CS");
	});

	it("gives the new name to the site's course, also when it is given the folder's name", async () => {
		haveCanvas([{ id: 71, name: "[HIS] 200", code: "C1", decks: [] }, { id: 60, name: "History [HIS 200]", code: "C2", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/History -HIS 200/1.md": lectureOnDisk({ course: "History -HIS 200" }) }, settings: CANVAS });
		await app.plugin.renameCourse("History -HIS 200", "History");
		expect(app.saved().courseAliases).toBe("60 = History");
		expect(await courses(app)).toEqual({ "Courses/History/1.md": "History" });
	});

	// Two courses can share a folder. The rename moves it, but the other course keeps its name.
	it.each([
		["the course list", { manualCourses: "Intro to C\nIntro to C#" }, { manualCourses: "NEW\nIntro to C#" }, { manualCourses: "Intro to C\nNEW" }],
		["the course list and the meetings", { manualCourses: "Intro to C", meetings: "Intro to C#", meetingFolder: "Courses" }, { manualCourses: "NEW", meetings: "Intro to C#" }, { manualCourses: "Intro to C", meetings: "NEW" }],
		["the names given to courses of the site", { courseAliases: "1 = Intro to C\n2 = Intro to C#" }, { courseAliases: "1 = NEW\n2 = Intro to C#" }, { courseAliases: "1 = Intro to C\n2 = NEW" }],
		["the class schedule", { classSchedule: "Intro to C = Mon 9:00-10:00\nIntro to C# = Tue 9:00-10:00" }, { classSchedule: "NEW = Mon 9:00-10:00\nIntro to C# = Tue 9:00-10:00" }, { classSchedule: "Intro to C = Mon 9:00-10:00\nNEW = Tue 9:00-10:00" }],
		["the extra vocabulary", { vocabularyExtra: "Intro to C = malloc\nIntro to C# = LINQ" }, { vocabularyExtra: "NEW = malloc\nIntro to C# = LINQ" }, { vocabularyExtra: "Intro to C = malloc\nNEW = LINQ" }],
		["the course notes", { courseNotes: "Intro to C = c.md\nIntro to C# = cs.md" }, { courseNotes: "NEW = c.md\nIntro to C# = cs.md" }, { courseNotes: "Intro to C = c.md\nNEW = cs.md" }],
	])("does not take two courses for one when %s has both", async (_where, settings, afterC, afterCSharp) => {
		const shared = { "Courses/Intro to C/1.md": lectureOnDisk({ course: "Intro to C" }), "Courses/Intro to C/2.md": lectureOnDisk({ course: "Intro to C#" }) };
		for (const [given, after, notes] of [["Intro to C", afterC, ["NEW", "Intro to C#"]], ["Intro to C#", afterCSharp, ["Intro to C", "NEW"]]] as const) {
			const app = await startPlugin({ files: shared, settings });
			expect(await starts(app, "Courses/Intro to C/2.md")).toBe("Intro to C");
			await app.plugin.renameCourse(given, "NEW");
			expect(app.saved()).toMatchObject(after);
			expect(Object.values(await courses(app))).toEqual(notes);
		}
	});

	const C = { id: 1, name: "Intro to C", code: "C1", decks: [] };
	const C_SHARP = { id: 2, name: "Intro to C#", code: "C2", decks: [] };
	const sharedByC = { "Courses/Intro to C/1.md": lectureOnDisk({ course: "Intro to C" }), "Courses/Intro to C/2.md": lectureOnDisk({ course: "Intro to C#" }) };

	it.each([
		["one of them is hidden", [C, C_SHARP], { hiddenCourses: "1" }],
		["the other one is hidden", [C, C_SHARP], { hiddenCourses: "2" }],
		["the site has one and the course list the other", [C], { manualCourses: "Intro to C#" }],
		["the site has one and only a note the other", [C], {}],
		["the site has one, a hidden one, and only a note the other", [C], { hiddenCourses: "1" }],
		["the site has them with a code before the name", [{ ...C, name: "CSC110-Intro to C" }, { ...C_SHARP, name: "CSC210-Intro to C#" }], {}],
		["one of them is filed under a name of its own", [{ ...C, name: "Programming I" }, { ...C_SHARP, name: "CSC210 Intro to C#" }], { courseAliases: "1 = Intro to C" }],
	])("does not take two courses for one when %s", async (_when, site, settings) => {
		haveCanvas(site);
		for (const [given, notes] of [["Intro to C", ["NEW", "Intro to C#"]], ["Intro to C#", ["Intro to C", "NEW"]]] as const) {
			const app = await startPlugin({ files: sharedByC, settings: { ...CANVAS, ...settings } });
			await app.plugin.refreshCourses();
			expect(await starts(app, "Courses/Intro to C/2.md")).toBe("Intro to C");
			await app.plugin.renameCourse(given, "NEW");
			expect(Object.values(await courses(app))).toEqual(notes);
		}
	});

	it("gives the new name to every course of the site that had the given one, also when another course shares the folder", async () => {
		haveCanvas([{ id: 8, name: "C# Laboratory", code: "LAB", decks: [] }, C, C_SHARP]);
		const app = await startPlugin({ files: sharedByC, settings: { ...CANVAS, courseAliases: "8 = Intro to C#" } });
		await app.plugin.renameCourse("Intro to C#", "NEW");
		expect(app.saved().courseAliases).toBe("8 = NEW\n2 = NEW");
		expect(Object.values(await courses(app))).toEqual(["Intro to C", "NEW"]);
	});

	// Nothing has the folder's name: then there is nothing to keep apart, and a window with the folder's
	// name in it would rename no note, and at the site the wrong course.
	it.each([
		["the other course was renamed before", [C, C_SHARP], { courseAliases: "1 = C 2025" }, "1 = C 2025\n2 = C Sharp"],
		["the other course is hidden", [C, C_SHARP], { hiddenCourses: "1" }, "2 = C Sharp"],
		["the site's own name is the folder's", [C], { courseAliases: "1 = Intro to C#" }, "1 = C Sharp"],
		["the site gives no courses", [], { courseAliases: "2 = Intro to C#" }, "2 = C Sharp"],
	])("starts with the full name when only that is in use and %s", async (_when, site, settings, aliases) => {
		haveCanvas(site);
		for (const given of ["Intro to C#", "Intro to C"]) {
			const app = await startPlugin({
				files: { "Courses/Intro to C/2.md": lectureOnDisk({ course: "Intro to C#" }) },
				settings: { ...CANVAS, manualCourses: "Intro to C#", classSchedule: "Intro to C# = Mon 10:00-11:00", vocabularyExtra: "Intro to C# = LINQ", ...settings },
			});
			await app.plugin.refreshCourses();
			expect(await starts(app, "Courses/Intro to C/2.md")).toBe("Intro to C#");
			await app.plugin.renameCourse(given, "C Sharp");
			expect(await courses(app)).toEqual({ "Courses/C Sharp/2.md": "C Sharp" });
			expect(app.saved()).toMatchObject({ manualCourses: "C Sharp", classSchedule: "C Sharp = Mon 10:00-11:00", vocabularyExtra: "C Sharp = LINQ", courseAliases: aliases });
		}
	});

	it.each([
		["the full name was given to a course of the site", [{ id: 3, name: "ART 101", code: "ART", decks: [] }], { courseAliases: "3 = What is Art?" }],
		["the folder's name was given to the course that has the full one", [{ id: 3, name: "What is Art?", code: "ART", decks: [] }], { courseAliases: "3 = What is Art" }],
		["the site has the full name with a code before it", [{ id: 3, name: "ART 101 What is Art?", code: "ART", decks: [] }], {}],
	])("takes both names for one course when %s", async (_when, site, settings) => {
		haveCanvas(site);
		const app = await startPlugin({ files: { "Courses/What is Art/1.md": lectureOnDisk({ course: "What is Art?" }), "Courses/What is Art/2.md": lectureOnDisk({ course: "What is Art" }) }, settings: { ...CANVAS, ...settings } });
		await app.plugin.refreshCourses();
		expect(await starts(app, "Courses/What is Art/2.md")).toBe("What is Art?");
		await app.plugin.renameCourse("What is Art", "Art");
		expect(await courses(app)).toEqual({ "Courses/Art/1.md": "Art", "Courses/Art/2.md": "Art" });
		expect(app.saved().courseAliases).toBe("3 = Art");
	});

	it("takes a name that only has a space more for the same one, in a list and without a connection, too", async () => {
		haveCanvas([]);
		const twice = "BIO 101  General Biology", once = "BIO 101 General Biology";
		const app = await startPlugin({ files: { [`Courses/${once}/1.md`]: lectureOnDisk({ course: twice }), [`Courses/${once}/2.md`]: lectureOnDisk({ course: once }) }, settings: { ...CANVAS, manualCourses: `${twice}\n${once}` } });
		await app.plugin.renameCourse(once, "Biology");
		expect(await courses(app)).toEqual({ "Courses/Biology/1.md": "Biology", "Courses/Biology/2.md": "Biology" });
		expect(app.saved().manualCourses).toBe("Biology");
	});

	it("may have two courses before it, as long as the site's courses are not known", async () => {
		haveCanvas([C, C_SHARP, { id: 3, name: "What is Art?", code: "ART", decks: [] }]);
		const app = await startPlugin({
			files: { ...sharedByC, "Courses/What is Art/1.md": lectureOnDisk({ course: "What is Art?" }), "Courses/What is Art/2.md": lectureOnDisk({ course: "What is Art" }) },
			settings: CANVAS,
		});
		await app.plugin.refreshCourses();
		offline(app);
		expect(await starts(app, "Courses/Intro to C/1.md")).toBe("Intro to C");
		expect(await starts(app, "Courses/What is Art/1.md")).toBe("What is Art");
		// The rename asks the site, and then it is clear.
		await app.plugin.renameCourse("What is Art", "Art");
		expect(await courses(app)).toMatchObject({ "Courses/Art/1.md": "Art", "Courses/Art/2.md": "Art" });
		expect(app.saved().courseAliases).toBe("3 = Art");
		// Without an answer, only the name it is given is changed.
		offline(app);
		vi.spyOn(app.plugin, "refreshCourses").mockRejectedValue(new Error("offline"));
		await app.plugin.renameCourse("Intro to C", "NEW");
		expect(await courses(app)).toMatchObject({ "Courses/NEW/1.md": "NEW", "Courses/NEW/2.md": "Intro to C#" });
	});

	it("gives the new name to the site's course of the folder's name when a line of another one has the full name", async () => {
		haveCanvas([{ id: 9, name: "CS 101- Intro", code: "CS101", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, courseAliases: "5 = CS 101: Intro" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(app.saved().courseAliases).toBe("5 = Intro CS\n9 = Intro CS");
	});

	it("a course called just C#: a course of the site that only has the letter in it is no second one", async () => {
		haveCanvas([{ id: 4, name: "C#", code: "K4", decks: [] }, { id: 5, name: "Chemistry", code: "K5", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/C/1.md": lectureOnDisk({ course: "C#" }), "Courses/C/2.md": lectureOnDisk({ course: "C" }) }, settings: CANVAS });
		await app.plugin.refreshCourses();
		expect(await starts(app, "Courses/C/1.md")).toBe("C#");
		await app.plugin.renameCourse("C#", "C Sharp");
		expect(await courses(app)).toEqual({ "Courses/C Sharp/1.md": "C Sharp", "Courses/C Sharp/2.md": "C Sharp" });
		expect(app.saved().courseAliases).toBe("4 = C Sharp");
	});

	it.each([
		["in other letter case", "Intro to C#", "Intro to C", "intro to c\nintro to c#"],
		["and the folder's name lost its first character", ".NET Basics", "NET Basics", "NET Basics\n.NET Basics"],
	])("does not take two courses for one when the course list has both, %s", async (_how, full, folder, manualCourses) => {
		const app = await startPlugin({ files: { [`Courses/${folder}/1.md`]: lectureOnDisk({ course: full }), [`Courses/${folder}/2.md`]: lectureOnDisk({ course: folder }) }, settings: { manualCourses } });
		await app.plugin.renameCourse(full, "NEW");
		expect(Object.values(await courses(app))).toEqual(["NEW", folder]);
	});

	it("does not take two courses for one when a list has both, one of them with a space too many", async () => {
		const app = await startPlugin({
			files: { "Courses/Intro to C/1.md": lectureOnDisk({ course: "Intro to C" }), "Courses/Intro to C/2.md": lectureOnDisk({ course: "Intro  to C#" }) },
			settings: { manualCourses: "Intro to C\nIntro  to C#" },
		});
		await app.plugin.renameCourse("Intro to C", "NEW");
		expect(Object.values(await courses(app))).toEqual(["NEW", "Intro  to C#"]);
		expect(app.saved().manualCourses).toBe("NEW\nIntro  to C#");
	});

	it.each(["", "1"])("does not take two courses of the site for one, whatever their names (hidden: %j)", async (hiddenCourses) => {
		haveCanvas([{ id: 1, name: "Bio: Lab", code: "B1", decks: [] }, { id: 2, name: "Bio- Lab", code: "B2", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/Bio- Lab/1.md": lectureOnDisk({ course: "Bio: Lab" }), "Courses/Bio- Lab/2.md": lectureOnDisk({ course: "Bio- Lab" }) }, settings: { ...CANVAS, hiddenCourses } });
		await app.plugin.refreshCourses();
		expect(await starts(app, "Courses/Bio- Lab/1.md")).toBe("Bio- Lab");
		await app.plugin.renameCourse("Bio- Lab", "Lab");
		expect(app.saved().courseAliases).toBe("2 = Lab");
		expect(await courses(app)).toEqual({ "Courses/Lab/1.md": "Bio: Lab", "Courses/Lab/2.md": "Lab" });
	});

	it("changes only the name it is given when two full names fit the folder", async () => {
		const app = await startPlugin({
			files: { "Courses/A- B/1.md": lectureOnDisk({ course: "A: B" }), "Courses/A- B/2.md": lectureOnDisk({ course: "A/ B" }), "Courses/A- B/3.md": lectureOnDisk({ course: "A- B" }) },
		});
		await app.plugin.renameCourse("A: B", "New");
		expect(await courses(app)).toEqual({ "Courses/New/1.md": "New", "Courses/New/2.md": "A/ B", "Courses/New/3.md": "A- B" });
	});

	it("counts the full name it is given, also when nothing has that name", async () => {
		const own = { "Courses/A- B/1.md": lectureOnDisk({ course: "A- B" }) };
		const app = await startPlugin({ files: own, settings: { classSchedule: "A- B = Mon 10:00-11:00" } });
		await app.plugin.renameCourse("A: B", "New");
		expect(await courses(app)).toEqual({ "Courses/New/1.md": "New" });
		expect(app.saved().classSchedule).toBe("New = Mon 10:00-11:00");
		// With the other one that a note has, two full names fit the folder.
		const two = await startPlugin({ files: { ...own, "Courses/A- B/2.md": lectureOnDisk({ course: "A/ B" }) } });
		await two.plugin.renameCourse("A: B", "New");
		expect(await courses(two)).toEqual({ "Courses/New/1.md": "A- B", "Courses/New/2.md": "A/ B" });
	});

	it("starts with the spelling that the folder was named after; another one in the settings does not matter", async () => {
		const app = await startPlugin({ files, settings: { vocabularyExtra: "cs  101: intro = Dijkstra", classSchedule: "cs 101: intro = Mon 10:00-11:00" } });
		expect(await starts(app, WEEK1)).toBe("CS 101: Intro");
		// Known only in other letters, the folder's name is the one that finds the folder; both are changed.
		const other = await startPlugin({ files: { [`${DIR}/CS 101- Intro.md`]: "## 2026-03-02\n" }, settings: { classSchedule: "cs 101: intro = Mon 10:00-11:00" } });
		expect(await starts(other, `${DIR}/CS 101- Intro.md`)).toBe("CS 101- Intro");
		expect((await other.plugin.renameCourse("CS 101- Intro", "Intro CS")).moved).toBe(true);
		expect(other.saved().classSchedule).toBe("Intro CS = Mon 10:00-11:00");
	});

	it("keeps a course and a meeting with folders of the same name apart, also when the course has only its old note", async () => {
		const both = { "Meetings/1-1 Anna/1.md": lectureOnDisk({ course: "1:1 Anna", meeting: true }), "Courses/1-1 Anna.md": "## Lectures\n" };
		const app = await startPlugin({ files: both, settings: { manualCourses: "1-1 Anna" } });
		expect(await starts(app, "Courses/1-1 Anna.md")).toBe("1-1 Anna");
		await app.plugin.renameCourse("1-1 Anna", "Anna");
		expect(app.paths()).toEqual(["Courses/1-1 Anna/1-1 Anna.md", "Meetings/Anna/1.md"]);
		expect(app.saved().manualCourses).toBe("Anna");
		expect(await courses(app)).toEqual({ "Meetings/Anna/1.md": "1:1 Anna" });
	});

	it.each(["1:1 Anna", "1-1 Anna"])("finds the notes of a meeting that is listed by one name only, given %s", async (given) => {
		for (const listed of ["1:1 Anna", "1-1 Anna"]) {
			const app = await startPlugin({ files: { "Courses/1-1 Anna/2026-03-02.md": lectureOnDisk({ course: "1:1 Anna" }) }, settings: { meetings: listed } });
			expect((await app.plugin.renameCourse(given, "Anna")).moved).toBe(true);
			expect(await courses(app)).toEqual({ "Courses/Anna/2026-03-02.md": "Anna" });
			expect(app.saved().meetings).toBe("Anna");
		}
	});

	it("is refused while a lecture is being finished under the other name, and takes along those that wait", async () => {
		const app = await startPlugin({ files });
		const waiting = app.plugin.waiting;
		if (!waiting) throw new Error("no waiting list");
		const entry = { path: "Notes/cs.md", course: "CS 101- Intro" };
		const working = vi.spyOn(waiting, "working", "get").mockReturnValue([{ entry }] as never);
		await expect(app.plugin.renameCourse("CS 101: Intro", "Intro CS")).rejects.toThrow("is being finished in the background right now");
		expect(app.has(WEEK1)).toBe(true);
		working.mockReturnValue([]);
		const renamed = vi.spyOn(waiting, "renameCourse");
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(renamed.mock.calls.map(([from]) => from).sort()).toEqual(["CS 101- Intro", "CS 101: Intro"]);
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

// "Course note overrides": the lectures of a course go into a note of the student's choice (with the
// layout "Sections in the course note"). A course of the site is found there by the site's id, name or
// code, any other one by its name. A rename must not send the next lecture anywhere else.
describe("Rename a course, whose lectures go into a note that is set for it", () => {
	const SECTIONS = { noteMode: "per-course-section" } as const;
	const SITE = [{ id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }, { id: 9, name: "Chem", code: "CHEM", decks: [] }];
	const files = { "Notes/cs.md": "## 2026-03-02\n", "Courses/CS 101- Intro/Lab.md": "Mine.\n" };
	const goes = (app: AppUnderTest, course: string): string => app.plugin.noteTargetFor(course, "2026-03-09").path;
	/** The site's courses are not known (a start without a connection), then they are. */
	const goesAlways = async (app: AppUnderTest, course: string): Promise<string[]> => {
		await app.plugin.refreshCourses();
		const online = goes(app, course);
		app.plugin.courses = app.plugin.allCourses = [];
		const offline = goes(app, course);
		await app.plugin.refreshCourses();
		return [online, offline];
	};

	it("the next lecture is written there, and no other note is made", async () => {
		haveCanvas(SITE);
		haveWhisper();
		haveOllama("Sorted.");
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: "CS 101: Intro = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		const before = app.paths().filter((p) => p.endsWith(".md"));
		const panel = await app.panel();
		await panel.type("Intro CS", "2026-03-09");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(12));
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		expect(app.read("Notes/cs.md")).toContain("2026-03-09");
		expect(app.read("Notes/cs.md")).toContain("Bubble sort compares neighbours.");
		expect(app.paths().filter((p) => p.endsWith(".md"))).toEqual(before);
	});

	it.each(
		(
			[
				["the site's name", "CS 101: Intro = Notes/cs.md", ""],
				["the site's name, in other letter case and without .md", "cs 101: intro = /Notes/cs", ""],
				["the site's code", "CS101 = Notes/cs.md", ""],
				["the site's id", "7 = Notes/cs.md", ""],
				["the site's name, and it has another one here", "CS 101: Intro = Notes/cs.md", "7 = CS 101- Intro"],
				["its name before the site's id, with another note", "CS 101: Intro = Notes/cs.md\n7 = Notes/other.md", ""],
				["the site's id before its name, with another note", "7 = Notes/cs.md\nCS 101: Intro = Notes/other.md", ""],
			] as const
		).flatMap(([by, courseNotes, courseAliases]) => ["CS 101: Intro", "CS 101- Intro"].map((given) => [by, given, courseNotes, courseAliases] as const)),
	)("set by %s, given %s", async (_by, given, courseNotes, courseAliases) => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: `# Mine\n9 = Notes/chem.md\n${courseNotes}`, courseAliases } });
		await app.plugin.refreshCourses();
		expect(goes(app, "CS 101: Intro")).toBe("Notes/cs.md");
		expect(await app.plugin.renameCourse(given, "Intro CS")).toMatchObject({ moved: true });
		await app.plugin.refreshCourses();
		expect(goes(app, "Intro CS")).toBe("Notes/cs.md");
		// The other course, and what the student wrote between the lines, stay.
		expect(goes(app, "Chem")).toBe("Notes/chem.md");
		expect(app.saved().courseNotes.split("\n")).toEqual(expect.arrayContaining(["# Mine", "9 = Notes/chem.md"]));
	});

	it("also when the computer has no connection the next time, and after a second rename, without more lines", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: "CS 101: Intro = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(await goesAlways(app, "Intro CS")).toEqual(["Notes/cs.md", "Notes/cs.md"]);
		await app.plugin.renameCourse("Intro CS", "Programming");
		expect(await goesAlways(app, "Programming")).toEqual(["Notes/cs.md", "Notes/cs.md"]);
		expect(app.saved().courseNotes).toBe("7 = Notes/cs.md\nProgramming = Notes/cs.md");
	});

	it("without a course site there is one line, with the new name", async () => {
		const app = await startPlugin({ files, settings: { ...SECTIONS, courseNotes: "Bio = Notes/bio.md\nCS 101: Intro = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(goes(app, "Intro CS")).toBe("Notes/cs.md");
		expect(app.saved().courseNotes).toBe("Bio = Notes/bio.md\nIntro CS = Notes/cs.md");
	});

	// Last year's course gets another name to make room, often before the site has its new token.
	it.each(["the site answers", "the site does not answer"])("the old name is free for this year's course when %s", async (when) => {
		haveCanvas([{ id: 2, name: "Biology", code: "BIO", decks: [] }]);
		const app = await startPlugin({ files: { "Notes/bio.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseAliases: "1 = Biology", courseNotes: "Biology = Notes/bio.md" } });
		const site = vi.spyOn(app.plugin, "refreshCourses");
		if (when === "the site does not answer") site.mockRejectedValue(new Error("offline"));
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(app.saved().courseNotes).toBe("Biology 2025 = Notes/bio.md");
		site.mockRestore();
		await app.plugin.refreshCourses();
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
	});

	it("only in upper and lower case, without an answer of the site: no line twice", async () => {
		haveCanvas([]);
		const app = await startPlugin({ files: { "Courses/Bio/x.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseNotes: "Bio = Notes/bio.md" } });
		vi.spyOn(app.plugin, "refreshCourses").mockRejectedValue(new Error("offline"));
		await app.plugin.renameCourse("Bio", "BIO");
		expect(app.saved().courseNotes).toBe("BIO = Notes/bio.md");
	});

	it("a new name that has a line already: that is another course's note, and stays the one of this name", async () => {
		const app = await startPlugin({ files, settings: { ...SECTIONS, courseNotes: "Biology = Notes/bio.md\nBiology Lab = Notes/lab.md" } });
		await app.plugin.renameCourse("Biology Lab", "Biology");
		expect(goes(app, "Biology")).toBe("Notes/bio.md");
		expect(app.saved().courseNotes).toBe("Biology = Notes/bio.md\nBiology = Notes/lab.md");
	});

	it("a new name that another course of the site has: that one's note is not changed", async () => {
		const CHEM = { id: 9, name: "CHEM 101 Lecture", code: "K9", decks: [] }, LAB = { id: 7, name: "CHEM 101 Lab", code: "K7", decks: [] };
		for (const site of [[CHEM, LAB], [LAB, CHEM]]) {
			haveCanvas(site);
			const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseAliases: "9 = Chem\n7 = Chem Lab", courseNotes: "9 = Notes/chem.md\n7 = Notes/lab.md" } });
			await app.plugin.renameCourse("Chem Lab", "Chem");
			expect(app.saved()).toMatchObject({ courseAliases: "9 = Chem\n7 = Chem", courseNotes: "9 = Notes/chem.md\n7 = Notes/lab.md" });
		}
	});

	// The site can list the renamed course first; then the shared name finds that one.
	it.each([
		["at the site, without a note that is set", [{ id: 2, name: "Zoo", code: "K2", decks: [] }], {}, "", "Courses/zoo/zoo.md"],
		["at the site, by the name it has here", [{ id: 2, name: "Animals", code: "K2", decks: [] }], { courseAliases: "2 = ZOO" }, "", "Courses/zoo/zoo.md"],
		["at the site, hidden", [{ id: 2, name: "Zoo", code: "K2", decks: [] }], { hiddenCourses: "2" }, "", "Courses/zoo/zoo.md"],
		["only here, with a note that is set", [], {}, "Zoo = Notes/zoo.md\n", "Courses/zoo/zoo.md"],
	])("a new name that another course has %s: nothing is added", async (_where, others, settings, line, after) => {
		haveCanvas([...SITE, ...others]);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, ...settings, courseNotes: `${line}CS 101: Intro = Notes/cs.md` } });
		await app.plugin.renameCourse("CS 101: Intro", "zoo");
		expect(goes(app, "zoo")).toBe(after);
		expect(app.saved().courseNotes).toBe(`${line}zoo = Notes/cs.md`);
	});

	it.each([
		["listed in the settings", { meetings: "Standup" }, {}],
		["with a folder of its own", {}, { "Meetings/Standup/2026-03-02.md": "" }],
	])("the new name is that of a meeting, %s: its recordings do not go into the course's note", async (_where, settings, more) => {
		haveCanvas(SITE);
		const app = await startPlugin({ files: { ...files, ...more }, settings: { ...CANVAS, ...SECTIONS, ...settings, courseNotes: "CS 101: Intro = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Standup");
		expect(goes(app, "Standup")).toBe("Meetings/Standup/Standup.md");
		expect(app.saved().courseNotes).toBe("Standup = Notes/cs.md");
	});

	// The guide: type the short name once in the panel, or give it in the settings. Then the folder follows.
	it.each(["CS 101: Intro", "CS 101- Intro"])("the course has the new name already, only its folder does not, given %s", async (given) => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseAliases: "7 = Life", courseNotes: "CS 101: Intro = Notes/cs.md\nCS101 = Notes/other.md" } });
		await app.plugin.refreshCourses();
		expect(goes(app, "Life")).toBe("Notes/cs.md");
		expect(await app.plugin.renameCourse(given, "Life")).toMatchObject({ moved: true });
		expect(goes(app, "Life")).toBe("Notes/cs.md");
		expect(app.saved().courseNotes).toBe("7 = Notes/cs.md\nLife = Notes/cs.md\nCS101 = Notes/other.md");
	});

	it("the course has the new name already, its folder and line have its code", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files: { "Courses/CS101/x.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseAliases: "7 = Life", courseNotes: "CS101 = Notes/cs.md" } });
		await app.plugin.refreshCourses();
		expect(goes(app, "Life")).toBe("Notes/cs.md");
		await app.plugin.renameCourse("CS101", "Life");
		expect(goes(app, "Life")).toBe("Notes/cs.md");
	});

	// Two courses become one: the renamed one's note is that of both, as in 0.13.3.
	it.each([["", "by the site's name"], ["1 = Chem", "with that as its name here, too"]])("another course of the site has the new name and a note of its own (aliases %j, %s)", async (courseAliases) => {
		haveCanvas([{ id: 1, name: "Chem", code: "K1", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/Bio/x.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseAliases, courseNotes: "Bio = Notes/all.md\nK1 = Notes/chem.md" } });
		await app.plugin.renameCourse("Bio", "Chem");
		expect(app.saved().courseNotes).toBe("Chem = Notes/all.md\nK1 = Notes/chem.md");
	});

	it("a line for the new name is there already, with the same note", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: "Life = Notes/cs.md\nCS 101: Intro = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Life");
		expect(goes(app, "Life")).toBe("Notes/cs.md");
	});

	it("renamed and renamed back, the lines are as they were", async () => {
		haveCanvas([{ id: 1, name: "Biology", code: "BIO", decks: [] }]);
		const was = "9 = Notes/chem.md\nBiology = Notes/bio.md\n# Mine";
		const app = await startPlugin({ files: { "Courses/Biology/x.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseNotes: was } });
		await app.plugin.renameCourse("Biology", "Life");
		expect(app.saved().courseNotes).toBe("1 = Notes/bio.md\n9 = Notes/chem.md\nLife = Notes/bio.md\n# Mine");
		await app.plugin.renameCourse("Life", "Biology");
		expect(app.saved().courseNotes).toBe(was);
	});

	it("renamed to the site's own name, a line with the id stays as long as it is needed", async () => {
		haveCanvas([{ id: 1, name: "Biology", code: "BIO", decks: [] }]);
		for (const courseNotes of ["1 = Notes/bio.md", "1 = Notes/bio.md\nBIO = Notes/other.md"]) {
			const app = await startPlugin({ files: { "Courses/Life/x.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseAliases: "1 = Life", courseNotes } });
			await app.plugin.renameCourse("Life", "Biology");
			expect(app.saved().courseNotes).toBe(courseNotes);
		}
	});

	it("a line with the id stays when the course gets another name than the site's, also where another line has the note", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: "7 = Notes/cs.md\nCS101 = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Life");
		expect(app.saved().courseNotes).toBe("7 = Notes/cs.md\nCS101 = Notes/cs.md");
	});

	it("another course of the site has the new name and the same note", async () => {
		haveCanvas([{ id: 7, name: "CS 101: Intro", code: "CS101", decks: [] }, { id: 8, name: "Term 2", code: "T2", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseAliases: "8 = Life", courseNotes: "CS 101: Intro = Notes/cs.md\nT2 = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Life");
		expect(goes(app, "Life")).toBe("Notes/cs.md");
	});

	it("the id's line of another course stays when a course gets its name and shares its note", async () => {
		haveCanvas([{ id: 9, name: "Chem", code: "CHEM", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: "9 = Notes/chem.md\nLab = Notes/chem.md" } });
		await app.plugin.renameCourse("Lab", "Chem");
		expect(app.saved().courseNotes).toBe("9 = Notes/chem.md\nChem = Notes/chem.md");
	});

	it("the new name can be that of the note itself, which lies next to the folders", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files: { ...files, "Courses/Intro CS.md": "Old." }, settings: { ...CANVAS, ...SECTIONS, courseNotes: "CS 101: Intro = Courses/Intro CS.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(goes(app, "Intro CS")).toBe("Courses/Intro CS.md");
		expect(app.read("Courses/Intro CS.md")).toBe("Old.");
	});

	it("the new name can be the other one that the course has: its folder's, which the site's course may have here, too", async () => {
		haveCanvas(SITE);
		for (const courseAliases of ["", "7 = CS 101- Intro"]) {
			const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseAliases, courseNotes: "CS 101: Intro = Notes/cs.md" } });
			await app.plugin.renameCourse("CS 101: Intro", "CS 101- Intro");
			expect(goes(app, "CS 101- Intro")).toBe("Notes/cs.md");
			expect(app.saved().courseNotes).toBe("7 = Notes/cs.md\nCS 101- Intro = Notes/cs.md");
		}
	});

	// The plugin takes such a name for the site's course everywhere. The guide says to check the setting.
	it("a new name that looks like another course of the site: that one's note is not changed", async () => {
		haveCanvas([{ id: 9, name: "Chemistry of Life", code: "CHEM", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/Bio/x.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseNotes: "Bio = Notes/bio.md\n9 = Notes/chem.md" } });
		await app.plugin.renameCourse("Bio", "Chemistry");
		expect(goes(app, "Chemistry of Life")).toBe("Notes/chem.md");
		expect(goes(app, "Chemistry")).toBe("Notes/chem.md");
		expect(app.saved().courseNotes).toBe("Chemistry = Notes/bio.md\n9 = Notes/chem.md");
	});

	it("a course without a note of its own does not get the one of a course whose name is like its folder's", async () => {
		haveCanvas([{ id: 7, name: "Fall 2026 CSCI-578-A", code: "CSCI", decks: [] }, { id: 8, name: "CS 101: Intro Lab", code: "LAB", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseAliases: "7 = CS 101: Intro", courseNotes: "8 = Notes/lab.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(goes(app, "Intro CS")).toBe("Courses/Intro CS/Intro CS.md");
		expect(app.saved().courseNotes).toBe("8 = Notes/lab.md");
	});

	it("two courses of the site had the name: the one that gets the new name keeps its own line", async () => {
		haveCanvas([{ id: 9, name: "Biology", code: "K9", decks: [] }, { id: 5, name: "BIO 2025 Section 2", code: "K5", decks: [] }]);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseAliases: "5 = Biology", courseNotes: "9 = Notes/new.md\n5 = Notes/old.md" } });
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(goes(app, "Biology 2025")).toBe("Notes/old.md");
		expect(goes(app, "Biology")).toBe("Notes/new.md");
		expect(app.saved().courseNotes).toBe("9 = Notes/new.md\n5 = Notes/old.md");
	});

	it("a hidden course of the site has its note when it is shown again", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, hiddenCourses: "7", courseAliases: "7 = CS 101- Intro", courseNotes: "CS 101: Intro = Notes/cs.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(goes(app, "Intro CS")).toBe("Notes/cs.md");
		await app.plugin.setCourseHidden(7, false);
		expect(app.plugin.courses.map((c) => c.id)).toContain(7);
		expect(goes(app, "Intro CS")).toBe("Notes/cs.md");
	});

	// Windows and macOS take both for one folder, so the move is refused only when it is tried.
	it("a rename that fails because another course has the name, in other letter case: that one's note is not changed", async () => {
		haveCanvas([{ id: 1, name: "Biology", code: "K1", decks: [] }, { id: 2, name: "Biology Lab", code: "K2", decks: [] }]);
		for (const site of [CANVAS, {}]) {
			const app = await startPlugin({ files: { "Courses/Biology/x.md": "", "Courses/Biology Lab/y.md": "" }, settings: { ...site, ...SECTIONS, courseNotes: "Biology = Notes/bio.md\nBiology Lab = Notes/lab.md" } });
			await expect(app.plugin.renameCourse("Biology Lab", "biology")).rejects.toThrow("already exists");
			expect(goes(app, "Biology")).toBe("Notes/bio.md");
		}
		// The other course has only a folder.
		haveCanvas([{ id: 2, name: "Biology Lab", code: "K2", decks: [] }]);
		const app = await startPlugin({ files: { "Courses/Biology/x.md": "", "Courses/Biology Lab/y.md": "" }, settings: { ...CANVAS, ...SECTIONS, courseNotes: "Biology Lab = Notes/lab.md" } });
		await expect(app.plugin.renameCourse("Biology Lab", "biology")).rejects.toThrow("already exists");
		expect(app.saved().courseNotes).toBe("biology = Notes/lab.md");
	});

	it("a new name with a = in it, which this setting cannot hold: the line is written as in 0.13.3, and no other one is added", async () => {
		// It is read as a line for a course "E".
		const app = await startPlugin({ files: { "Courses/Bio/x.md": "" }, settings: { ...SECTIONS, courseNotes: "Bio = Notes/bio.md" } });
		await app.plugin.renameCourse("Bio", "E=mc2");
		expect(app.saved().courseNotes).toBe("E=mc2 = Notes/bio.md");
	});

	it("a course without a note of its own gets no line", async () => {
		haveCanvas(SITE);
		const app = await startPlugin({ files, settings: { ...CANVAS, ...SECTIONS, courseNotes: "9 = Notes/chem.md" } });
		await app.plugin.renameCourse("CS 101: Intro", "Intro CS");
		expect(app.saved().courseNotes).toBe("9 = Notes/chem.md");
		expect(goes(app, "Intro CS")).toBe("Courses/Intro CS/Intro CS.md");
	});

	// The note can be in the course's folder, which gets the new name.
	it.each([
		["a note in it", "Courses/Bio/All lectures.md", "Courses/Bio/All lectures.md", "Courses/Biology/All lectures.md"],
		["a note in a folder of it", "Courses/Bio/2026/All.md", "Courses/Bio/2026/All.md", "Courses/Biology/2026/All.md"],
		["the course note", "Courses/Bio/Bio.md", "Courses/Bio/Bio.md", "Courses/Biology/Biology.md"],
		["the course note, without .md", "Courses/Bio/Bio.md", "/Courses/Bio/Bio", "Courses/Biology/Biology.md"],
		["a note that is not made yet", "", "Courses/Bio/All lectures.md", "Courses/Biology/All lectures.md"],
		["the course note that is not made yet", "", "Courses/Bio/Bio.md", "Courses/Biology/Biology.md"],
		["a note, written in other letter case", "Courses/Bio/All lectures.md", "courses/bio/All lectures.md", "Courses/Biology/All lectures.md"],
		["the course note, written in other letter case", "Courses/Bio/Bio.md", "courses/bio/bio.md", "Courses/Biology/Biology.md"],
		["the course note next to it, as before 0.1.19", "Courses/Bio.md", "Courses/Bio.md", "Courses/Biology/Biology.md"],
		["a note in a folder whose name only starts the same", "Courses/Bio 2/All.md", "Courses/Bio 2/All.md", "Courses/Bio 2/All.md"],
		["a note that is not made yet, in a folder whose name only starts the same", "", "Courses/Bio 2/All.md", "Courses/Bio 2/All.md"],
		["a note somewhere else that is not made yet", "", "Notes//bio.md", "Notes//bio.md"],
		["a note somewhere else, written with a slash too many", "Notes/bio.md", "Notes//bio.md", "Notes//bio.md"],
	])("moves with its folder: %s", async (_what, note, set, after) => {
		const app = await startPlugin({
			files: { "Courses/Bio/x.md": "", ...(note ? { [note]: "## 2026-03-02\nOld.\n" } : {}) },
			settings: { ...SECTIONS, courseNotes: `Bio = ${set}\nBio Lab=${set}\nChem=Notes/chem` },
		});
		await app.plugin.renameCourse("Bio", "Biology");
		expect(goes(app, "Biology")).toBe(after);
		// The lab of another name has its lectures in the same note.
		expect(goes(app, "Bio Lab")).toBe(after);
		if (note) expect(app.read(after.replace("//", "/"))).toContain("Old.");
		expect(app.saved().courseNotes).toBe(app.plugin.settings.courseNotes);
		// A line that needs no change stays as the student wrote it.
		expect(app.saved().courseNotes.split("\n")[2]).toBe("Chem=Notes/chem");
		if (set === after) expect(app.saved().courseNotes.split("\n")[1]).toBe(`Bio Lab=${set}`);
	});

	it("a course without a folder: its note stays where it is set, wherever that is", async () => {
		const app = await startPlugin({ files: {}, settings: { ...SECTIONS, manualCourses: "Bio", courseNotes: "Bio = Courses/Bio/All.md" } });
		expect(await app.plugin.renameCourse("Bio", "Biology")).toMatchObject({ moved: false });
		expect(app.saved().courseNotes).toBe("Biology = Courses/Bio/All.md");
	});

	it("given the folder's name, that fits two courses of the site: the note of the one that is renamed", async () => {
		haveCanvas([{ id: 8, name: "CS 101: Intro Lab", code: "LAB", decks: [] }, ...SITE]);
		const app = await startPlugin({
			files: { "Courses/CS 101- Intro/1.md": lectureOnDisk({ course: "CS 101: Intro" }) },
			settings: { ...CANVAS, ...SECTIONS, courseNotes: "CS 101: Intro Lab = Notes/lab.md\nCS 101: Intro = Notes/cs.md" },
		});
		await app.plugin.renameCourse("CS 101- Intro", "Intro CS");
		expect(goes(app, "Intro CS")).toBe("Notes/cs.md");
		expect(goes(app, "CS 101: Intro Lab")).toBe("Notes/lab.md");
	});

	it("a rename that fails after the folder has moved: the settings know where the note is", async () => {
		const app = await startPlugin({ files: { "Courses/Bio/All.md": "Old.", "Courses/Bio/x.md": "" }, settings: { ...SECTIONS, courseNotes: "Bio = Courses/Bio/All.md\nLab = Courses/Bio/Lab.md" } });
		// So it is for a note whose properties cannot be read.
		vi.spyOn(app.app.fileManager, "processFrontMatter").mockRejectedValue(new Error("YAMLParseError"));
		await expect(app.plugin.renameCourse("Bio", "Biology")).rejects.toThrow("YAMLParseError");
		expect(app.has("Courses/Biology/All.md")).toBe(true);
		expect(app.saved().courseNotes).toBe("Biology = Courses/Biology/All.md\nLab = Courses/Biology/Lab.md");
	});

	it("a rename that fails before the folder has moved: the settings know where the notes are, too", async () => {
		const app = await startPlugin({ files: { "Courses/Bio/Bio.md": "Old.", "Courses/Bio/x.md": "" }, settings: { ...SECTIONS, courseNotes: "Bio = Courses/Bio/Bio.md\nLab = Courses/Bio/Lab.md\nClub = courses/bio/not made yet.md" } });
		const { rename } = app.app.vault;
		// Another program has the folder open.
		vi.spyOn(app.app.vault, "rename").mockImplementation(async (item, to) => {
			if (item.path === "Courses/Bio") throw new Error("EBUSY");
			await rename.call(app.app.vault, item, to);
		});
		await expect(app.plugin.renameCourse("Bio", "Biology")).rejects.toThrow("EBUSY");
		expect(app.has("Courses/Bio/Biology.md")).toBe(true);
		expect(app.saved().courseNotes).toBe("Biology = Courses/Bio/Biology.md\nLab = Courses/Bio/Lab.md\nClub = courses/bio/not made yet.md");
	});

	it("a rename that is refused, but has moved a course note from before 0.1.19: the settings know where it is", async () => {
		const app = await startPlugin({ files: { "Courses/Bio.md": "Old.", "Courses/Bio/x.md": "", "Courses/Biology/y.md": "" }, settings: { ...SECTIONS, courseNotes: "Bio = Courses/Bio.md" } });
		await expect(app.plugin.renameCourse("Bio", "Biology")).rejects.toThrow("Courses/Biology already exists.");
		expect(app.has("Courses/Bio/Bio.md")).toBe(true);
		expect(app.saved().courseNotes).toBe("Bio = Courses/Bio/Bio.md");
	});

	it("a folder that differs only in upper and lower case is another one where the computer tells them apart", async () => {
		const app = await startPlugin({ files: { "Courses/Bio/x.md": "", "Courses/BIO/All.md": "Other." }, settings: { ...SECTIONS, courseNotes: "Lab = Courses/BIO/All.md\nClub = Courses/BIO/Not made yet.md" } });
		await app.plugin.renameCourse("Bio", "Biology");
		expect(app.has("Courses/BIO/All.md")).toBe(true);
		expect(app.saved().courseNotes).toBe("Lab = Courses/BIO/All.md\nClub = Courses/BIO/Not made yet.md");
	});
});
