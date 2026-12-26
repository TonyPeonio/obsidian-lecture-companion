// Last year's course and this year's have one name. A student renames last year's to make room: from then
// on neither may use the other's note. What tells the two apart is the long break: more than two months
// between the last lecture and the day the new course began (or the day of the new lecture).
//
// The dates: last year's lectures end on 12 May 2026, this year's course begins on 31 August, and
// today is 7 September.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { startPlugin, until, type AppUnderTest } from "./plugin-app";
import { CANVAS, type CourseOnSite, haveCanvas, haveMoodle, MOODLE, SORTING } from "./fake-campus";
import { type } from "./fake-dom";
import { lectureOnDisk } from "./notes-on-disk";
import { afterLongBreak, lectureDateOf } from "../src/core/years";
import type { LectureCompanionSettings } from "../src/settings";

const TODAY = "2026-09-07";
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T09:00:00`) }));

const LAST: CourseOnSite = { id: 1, name: "Biology", code: "BIO101", began: "2025-08-25" };
const THIS: CourseOnSite = { id: 2, name: "Biology", code: "BIO101", began: "2026-08-31" };
/** Every lecture of a course in one note, under its date. */
const SECTIONS = { ...CANVAS, noteMode: "per-course-section" } as const;
const held = (...dates: string[]): string => dates.map((date) => `## ${date}\n\n### Summary\nHeld.\n`).join("\n");
const OLD_NOTE = held("2025-09-01", "2026-05-12");
/** Last year's course: its folder, and the note that is set for it. */
const files = { "Courses/Biology/Exam.md": "Mine.\n", "Notes/bio.md": OLD_NOTE };

const on = (day: string): unknown => vi.setSystemTime(new Date(`${day}T09:00:00`));
const goes = (app: AppUnderTest, course: string, date = TODAY): string => app.plugin.noteTargetFor(course, date).path;

/** The note and the course of every lecture that waits for the battery. */
const waitingIn = (app: AppUnderTest): string[][] =>
	(app.app as unknown as { loadLocalStorage: (key: string) => { path: string; course: string }[] }).loadLocalStorage("lecture-companion-waiting-lectures").map((e) => [e.path, e.course]);

async function renamed(site: CourseOnSite[], settings: Partial<LectureCompanionSettings>, more: Record<string, string> = files, [from, to] = ["Biology", "Biology 2025"]): Promise<AppUnderTest> {
	haveCanvas(site);
	const app = await startPlugin({ files: more, settings: { ...SECTIONS, ...settings } });
	await app.plugin.renameCourse(from!, to!);
	return app;
}

describe("the site has this year's course", () => {
	it.each([
		["Canvas", haveCanvas, CANVAS],
		["Moodle", haveMoodle, MOODLE],
	])("%s: each has its own note, and the name stays with this year's", async (_site, have, settings) => {
		have([THIS]);
		const app = await startPlugin({ files, settings: { ...settings, noteMode: "per-course-section", courseNotes: "Biology = Notes/bio.md" } });
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		expect(app.saved()).toMatchObject({ courseAliases: "", courseNotes: "Biology 2025 = Notes/bio.md" });
		// The same without an answer of the site.
		app.plugin.courses = app.plugin.allCourses = [];
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it.each([
		["one note for the course", SECTIONS, "Courses/Biology/Biology.md"],
		["a note for every lecture", { ...CANVAS, noteMode: "per-lecture" } as const, `Courses/Biology/${TODAY}.md`],
	])("its slides go into this year's note, with %s", async (_layout, settings, note) => {
		haveCanvas([{ ...THIS, decks: [{ ...SORTING, updated: `${TODAY}T08:00:00` }] }]);
		const app = await startPlugin({ files: { ...files, "Courses/Biology/2026-05-12.md": lectureOnDisk({ course: "Biology", date: "2026-05-12" }) }, settings: { ...settings, slideMatching: "off", courseNotes: "Biology = Notes/bio.md" } });
		await app.plugin.renameCourse("Biology", "Biology 2025");
		await app.command("pull-canvas-slides");
		await until("the slides", () => app.has(note) && app.read(note).includes("Week 3 Sorting"));
		expect(app.read("Notes/bio.md")).toBe(OLD_NOTE);
		expect(app.paths().filter((p) => p.startsWith("Courses/Biology 2025/") && p.endsWith(".md"))).toEqual(["Courses/Biology 2025/2026-05-12.md", "Courses/Biology 2025/Exam.md"]);
	});

	it("its classes in the schedule keep the name: a course that is over has none. Its words are both's", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md", classSchedule: "Biology = Mon 10:00-11:00", vocabularyExtra: "Biology = mitosis\n\n# Mine\nChem = mole\n" });
		expect(app.saved()).toMatchObject({ classSchedule: "Biology = Mon 10:00-11:00", vocabularyExtra: "Biology = mitosis\n\n# Mine\nChem = mole\n\nBiology 2025 = mitosis" });
	});

	it.each([[[LAST, THIS]], [[THIS, LAST]]])("and last year's, too: the new name goes to last year's", async (site) => {
		const app = await renamed(site, { courseNotes: "Biology = Notes/bio.md" });
		expect(app.saved()).toMatchObject({ courseAliases: "1 = Biology 2025", courseNotes: "1 = Notes/bio.md\nBiology 2025 = Notes/bio.md" });
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(2);
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(1);
	});

	it.each([[true], [false]])("with other names at the site, and one name here (last year's is listed: %s)", async (listed) => {
		const app = await renamed([{ ...THIS, name: "BIO 101 Fall 2026" }, ...(listed ? [{ ...LAST, name: "BIO 101 Fall 2025", code: "BIO101-25" }] : [])], { courseAliases: "1 = Biology\n2 = Biology", courseNotes: "BIO101 = Notes/bio.md" });
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(2);
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it("its code at the site is the name here", async () => {
		const app = await renamed([{ ...THIS, name: "Life Sciences", code: "Biology" }], { courseNotes: "Biology = Notes/bio.md" });
		expect(app.saved().courseAliases).toBe("");
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it("last year's course gets the new name when only this year's has one here", async () => {
		const app = await renamed([LAST, { ...THIS, name: "BIO 101 Fall 2026" }], { courseAliases: "2 = Biology", courseNotes: "Biology = Notes/bio.md" });
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(2);
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(1);
	});

	it("the note of another course, and one that the user sets later, stay as they are", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md\nChem = Notes/bio.md" });
		expect(app.saved().courseNotes).toBe("Biology 2025 = Notes/bio.md\nChem = Notes/bio.md");
		app.plugin.settings.courseNotes += "\nBIO101 = Notes/bio.md";
		expect(goes(app, "Biology")).toBe("Notes/bio.md");
	});

	it("a note without a lecture is last year's when it is set for the name, not for what the site has", async () => {
		const more = { "Courses/Biology/2026-05-12.md": "", "Notes/a.md": "Plan.\n", "Notes/b.md": "Plan.\n" };
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/a.md\nBIO101 = Notes/b.md" }, more);
		expect(app.saved().courseNotes).toBe("Biology 2025 = Notes/a.md\nBIO101 = Notes/b.md");
	});

	it("only its code or name at the site is in the setting: the line goes with last year's note", async () => {
		for (const line of ["BIO101 = Notes/bio.md", "biology=Notes/bio.md", "BIO 101 Biology Lecture = Notes/bio.md"]) {
			const app = await renamed([{ ...THIS, name: line.startsWith("BIO 101") ? "BIO 101 Biology Lecture" : "Biology" }], { courseNotes: `# Mine\n${line}\n9 = Notes/chem.md` });
			expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
			expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
			expect(app.saved().courseNotes).toBe("# Mine\nBiology 2025 = Notes/bio.md\n9 = Notes/chem.md");
		}
	});

	it("a line with the number of this year's leads to last year's note, too", async () => {
		const app = await renamed([LAST, THIS], { courseAliases: "1 = Biology\n2 = Biology", courseNotes: "2 = Notes/bio.md" });
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it.each(["CS 101: Intro", "CS 101- Intro"])("a name that no folder can have, given %s", async (given) => {
		const more = { "Courses/CS 101- Intro/2026-05-12.md": lectureOnDisk({ course: "CS 101: Intro", date: "2026-05-12" }), "Notes/cs.md": OLD_NOTE };
		const app = await renamed([{ ...THIS, name: "CS 101: Intro" }, { ...LAST, name: "CS 101: Intro" }], { courseNotes: "CS 101: Intro = Notes/cs.md" }, more, [given, "CS 2025"]);
		expect(goes(app, "CS 101: Intro")).toBe("Courses/CS 101- Intro/CS 101- Intro.md");
		expect(goes(app, "CS 2025")).toBe("Notes/cs.md");
		// At the site, the name is only a part.
		const part = await renamed([{ ...THIS, name: "Fall 2026 CS 101: Intro" }], { courseNotes: "CS 101: Intro = Notes/cs.md" }, { "Courses/CS 101- Intro/Exam.md": "", "Notes/cs.md": OLD_NOTE }, [given, "CS 2025"]);
		expect(goes(part, "CS 2025")).toBe("Notes/cs.md");
		expect(part.saved().pastCourses).toBe("cs 2025 = CS 101- Intro");
		// One note for both years: the course goes on under its new name.
		const goesOn = await renamed([{ ...THIS, name: "CS 101: Intro" }], { courseNotes: "CS 101: Intro = Notes/cs.md" }, { ...more, "Notes/cs.md": held("2026-05-12", "2026-09-02") }, [given, "Coding"]);
		expect(goesOn.saved()).toMatchObject({ courseAliases: "2 = Coding", pastCourses: "" });
		expect(goes(goesOn, "Coding")).toBe("Notes/cs.md");
	});

	it("a note that is set for this year's already stays its note", async () => {
		const more = { "Courses/Biology/Biology.md": OLD_NOTE };
		// Not made yet; or with this year's first lecture.
		for (const here of [more, { ...more, "Notes/bio26.md": held("2026-09-02") }]) {
			const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio26.md" }, here);
			expect(goes(app, "Biology")).toBe("Notes/bio26.md");
			expect(goes(app, "Biology 2025")).toBe("Courses/Biology 2025/Biology 2025.md");
		}
	});

	it.each(["Courses/Biology/All.md", "courses/biology/All.md"])("last year's note in the folder goes with it, not made yet (%s)", async (path) => {
		const app = await renamed([THIS], { courseNotes: `Biology = ${path}` }, { "Courses/Biology/2026-05-12.md": lectureOnDisk({ course: "Biology", date: "2026-05-12" }) });
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025").toLowerCase()).toBe("courses/biology 2025/all.md");
	});

	it("something of last year's that is recorded or imported later does not take this year's course", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" });
		expect(app.plugin.canvasCourseFor("Biology 2025")).toBeUndefined();
		await app.plugin.learnCourseAlias("Biology 2025", TODAY);
		expect(app.saved().courseAliases).toBe("");
		// Also under the name it gets next. And that name is free again when it is given up.
		await app.plugin.renameCourse("Biology 2025", "Old Biology");
		expect(app.plugin.canvasCourseFor("Old Biology")).toBeUndefined();
		expect(goes(app, "Old Biology")).toBe("Notes/bio.md");
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(2);
		// The user can say in the settings that it is this year's course after all.
		app.plugin.settings.courseAliases = "2 = Old Biology";
		expect(app.plugin.canvasCourseFor("old biology")?.id).toBe(2);
	});

	it("is it the same course after all, a second rename has it use last year's note", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md", classSchedule: "Biology = Mon 10:00-11:00" }, files, ["Biology", "Life"]);
		await app.plugin.renameCourse("Biology", "Life");
		// As after an ordinary rename.
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md", classSchedule: "Life = Mon 10:00-11:00", pastCourses: "", formerCourseNames: "" });
		expect(app.plugin.canvasCourseFor("Life")?.id).toBe(2);
		expect(goes(app, "Life")).toBe("Notes/bio.md");
		// And the panel can still have the old name.
		expect(goes(app, "Biology")).toBe("Notes/bio.md");
	});

	it.each([
		["Biology", files],
		["Fall 2026 Biology", files],
		["Biology", { "Notes/bio.md": OLD_NOTE }],
		["Fall 2026 Biology", { "Notes/bio.md": OLD_NOTE }],
	])("that second rename, with a longer name at the site: %s is given", async (given, more) => {
		for (const line of ["Biology", "BIO101"]) {
			const app = await renamed([{ ...THIS, name: "Fall 2026 Biology" }], { courseNotes: `${line} = Notes/bio.md`, classSchedule: "Biology = Mon 10:00-11:00" }, more, ["Biology", "Life"]);
			expect(app.saved()).toMatchObject({ courseAliases: "", classSchedule: "Biology = Mon 10:00-11:00" });
			await app.plugin.renameCourse(given, "Life");
			expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md", classSchedule: "Life = Mon 10:00-11:00", pastCourses: "" });
			expect(goes(app, "Life")).toBe("Notes/bio.md");
		}
	});

	it("this year's has two spaces in its new name, which a folder's name has not: it becomes one with last year's", async () => {
		on("2026-06-10");
		const app = await renamed([LAST], { courseNotes: "BIO101 = Notes/bio.md" }, { "Notes/bio.md": OLD_NOTE });
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		on(TODAY);
		await app.plugin.renameCourse("Biology", "Bio  26");
		expect(app.saved().pastCourses).toBe("biology 2025 = Bio  26");
		await app.plugin.renameCourse("Bio  26", "Biology 2025");
		expect(app.saved()).toMatchObject({ courseAliases: "1 = Biology 2025\n2 = Biology 2025", pastCourses: "" });
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it("that second rename, when the site has no course, of a name that a folder cannot hold: it says how the two become one", async () => {
		const app = await renamed([{ ...THIS, name: "CS 101: Intro" }], {}, { "Courses/CS 101- Intro/2026-05-12.md": lectureOnDisk({ course: "CS 101: Intro", date: "2026-05-12" }) }, ["CS 101: Intro", "Life"]);
		await app.write("Courses/CS 101- Intro/2026-09-02.md", lectureOnDisk({ course: "CS 101: Intro", date: "2026-09-02" }));
		haveCanvas([]);
		await app.plugin.refreshCourses();
		await expect(app.plugin.renameCourse("CS 101: Intro", "Life")).rejects.toThrow("Courses/Life already exists. To make them one course, move everything in Courses/CS 101- Intro there, delete the empty folder and try again.");
	});

	it("that second rename in June, when a line has the code of both", async () => {
		on("2026-06-10");
		const app = await renamed([THIS], { courseNotes: "BIO101 = Notes/bio.md" }, files, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "", courseNotes: "BIO101 = Notes/bio.md\nLife = Notes/bio.md" });
		expect(await app.plugin.renameCourse("Biology", "Life")).not.toHaveProperty("stays");
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", pastCourses: "" });
		expect(goes(app, "Life")).toBe("Notes/bio.md");
	});

	it.each(["2", "BIO101"])("the years have a line each, and this year's is renamed in the middle of the term: a second time, it goes on in its note (%s)", async (key) => {
		on("2026-10-05");
		const more = { ...files, "Notes/bio26.md": held("2026-09-02", "2026-09-30") };
		const app = await renamed([THIS], { courseNotes: `${key} = Notes/bio26.md\nBiology = Notes/bio.md` }, more, ["Biology", "Cells"]);
		expect(goes(app, "Biology", "2026-10-07")).toBe("Notes/bio26.md");
		await app.plugin.renameCourse("Biology", "Cells");
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Cells", courseNotes: `${key} = Notes/bio26.md\nCells = Notes/bio.md` });
		expect(goes(app, "Cells", "2026-10-07")).toBe("Notes/bio26.md");
		expect(goes(app, "Biology", "2026-10-07")).toBe("Notes/bio26.md");
	});

	it("but no other course, and not by mistake when each has a note", async () => {
		const site = [THIS, { id: 5, name: "Chemistry", code: "CHE", began: "2026-08-31" }];
		const app = await renamed(site, { courseNotes: "Biology = Notes/bio.md\nChemistry = Notes/chem.md" });
		await expect(app.plugin.renameCourse("Chemistry", "Biology 2025")).rejects.toThrow(/^Courses\/Biology 2025 already exists\.$/);
		expect(goes(app, "Chemistry")).toBe("Notes/chem.md");
		app.plugin.settings.courseNotes += "\nBiology = Notes/bio26.md";
		await expect(app.plugin.renameCourse("Biology", "Biology 2025")).rejects.toThrow(/^Courses\/Biology 2025 already exists\.$/);
		expect(app.plugin.settings.courseAliases).toBe("");
		// Nor one that has no note yet.
		app.plugin.settings.courseNotes = "";
		await expect(app.plugin.renameCourse("Chemistry", "Biology 2025")).rejects.toThrow("already exists");
		// One line for the two of them is no contradiction.
		app.plugin.settings.courseNotes = "Biology = Notes/bio26.md";
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio26.md");
	});

	it("a rename that failed when the folder had moved does not make them one course when it is tried again", async () => {
		haveCanvas([LAST, THIS]);
		const app = await startPlugin({ files: { "Courses/Biology/2026-05-12.md": lectureOnDisk({ course: "Biology", date: "2026-05-12" }) }, settings: CANVAS });
		const broken = vi.spyOn(app.app.fileManager, "processFrontMatter").mockRejectedValueOnce(new Error("bad YAML"));
		await expect(app.plugin.renameCourse("Biology", "Biology 2025")).rejects.toThrow("bad YAML");
		broken.mockRestore();
		await expect(app.plugin.renameCourse("Biology", "Biology 2025")).rejects.toThrow("Courses/Biology 2025 already exists.");
		expect(app.saved().courseAliases).toBe("1 = Biology 2025");
	});

	it("a rename that failed since the folder could not be moved ends the same when it is tried again", async () => {
		haveCanvas([THIS]);
		const app = await startPlugin({ files, settings: { ...SECTIONS, courseNotes: "Biology = Notes/bio.md" } });
		vi.spyOn(app.app.vault as unknown as { rename: () => Promise<void> }, "rename").mockRejectedValueOnce(new Error("EPERM"));
		await expect(app.plugin.renameCourse("Biology", "Biology 2025")).rejects.toThrow("EPERM");
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(app.saved()).toMatchObject({ courseAliases: "", courseNotes: "Biology 2025 = Notes/bio.md", pastCourses: "biology 2025 = Biology" });
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		// It is over now: this year's can join it.
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Biology 2025", courseNotes: "2 = Notes/bio.md\nBiology 2025 = Notes/bio.md" });
	});

	it("this year's lecture that waits for the battery stays this year's; last year's goes with its note", async () => {
		haveCanvas([THIS]);
		const app = await startPlugin({ files: { ...files, "Notes/bio26.md": held("2026-09-02") }, settings: { ...SECTIONS, courseNotes: "2 = Notes/bio26.md\nBiology = Notes/bio.md" } });
		const waiting = app.plugin.waiting!;
		for (const [path, date] of [["Notes/bio26.md", "2026-09-02"], ["Notes/bio.md", "2026-05-12"], ["Courses/Biology/2026-05-14.md", "2026-05-14"]] as const) {
			waiting.add({ path, date, course: "Biology", owed: { transcript: false, slides: false, summary: true } } as never);
		}
		await app.plugin.renameCourse("Biology", "Biology 2025");
		expect(waitingIn(app)).toEqual([
			["Notes/bio26.md", "Biology"],
			["Notes/bio.md", "Biology 2025"],
			["Courses/Biology 2025/2026-05-14.md", "Biology 2025"],
		]);
	});

	it.each(["Biology", "BIO101"])("both are listed, and the note is set for this year's (%s): last year's does not use it", async (key) => {
		const app = await renamed([LAST, THIS], { courseNotes: `${key} = Notes/bio26.md` }, { "Courses/Biology/Biology.md": OLD_NOTE, "Notes/bio26.md": held("2026-09-02") });
		expect(goes(app, "Biology")).toBe("Notes/bio26.md");
		expect(goes(app, "Biology 2025")).toBe("Courses/Biology 2025/Biology 2025.md");
		// Last year's has a line of its own already.
		const own = await renamed([LAST, THIS], { courseNotes: `1 = Notes/bio.md\n${key} = Notes/bio26.md` }, { ...files, "Notes/bio26.md": held("2026-09-02") });
		expect(own.saved().courseNotes).toBe(`1 = Notes/bio.md\n${key} = Notes/bio26.md`);
		expect(goes(own, "Biology 2025")).toBe("Notes/bio.md");
		const byName = await renamed([LAST, THIS], { courseNotes: "BIO101 = Notes/bio26.md\nBiology = Notes/bio.md" }, { ...files, "Notes/bio26.md": held("2026-09-02") });
		expect(byName.saved().courseNotes).toBe("BIO101 = Notes/bio26.md\nBiology 2025 = Notes/bio.md");
		expect(goes(byName, "Biology 2025")).toBe("Notes/bio.md");
	});

	it("the two are not put into one folder when each has one", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" }, files, ["Biology", "Life"]);
		await app.app.vault.createFolder("Courses/Biology");
		await expect(app.plugin.renameCourse("Biology", "Life")).rejects.toThrow("Courses/Life already exists. To make them one course, move everything in Courses/Biology there, delete the empty folder and try again.");
		await app.app.vault.delete(app.app.vault.getAbstractFileByPath("Courses/Biology")!);
		await app.plugin.renameCourse("Biology", "Life");
		expect(goes(app, "Life")).toBe("Notes/bio.md");
		// Nor a course without a folder with any other one.
		haveCanvas([{ id: 5, name: "Physics", decks: [] }]);
		const other = await startPlugin({ files, settings: SECTIONS });
		await expect(other.plugin.renameCourse("Physics", "Biology")).rejects.toThrow("Courses/Biology already exists");
		await other.app.vault.createFolder("Courses/Physics");
		await expect(other.plugin.renameCourse("Physics", "Biology")).rejects.toThrow(/^Courses\/Biology already exists\.$/);
	});

	it("renamed back, last year's name finds the course at the site again", async () => {
		// "Biology" is not its name at the site, only a part of it.
		const app = await renamed([{ ...THIS, name: "Fall 2026 Biology" }], { courseNotes: "Biology = Notes/bio.md" });
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(2);
		expect(app.plugin.canvasCourseFor("Biology 2025")).toBeUndefined();
		await app.plugin.renameCourse("Biology 2025", "Biology");
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(2);
		expect(app.saved()).toMatchObject({ courseNotes: "Biology = Notes/bio.md", pastCourses: "" });
	});

	it("this year's note goes on after a long holiday", async () => {
		const app = await renamed([THIS], { courseNotes: "BIO101 = Notes/bio26.md\nBiology = Notes/bio.md" }, { ...files, "Notes/bio26.md": held("2026-09-02") });
		expect(goes(app, "Biology", "2026-12-20")).toBe("Notes/bio26.md");
	});

	it("says that this year's course keeps the name", async () => {
		haveCanvas([THIS]);
		const app = await startPlugin({ files, settings: { ...SECTIONS, courseNotes: "Biology = Notes/bio.md" } });
		app.open("Courses/Biology/Exam.md");
		await app.command("rename-course");
		type(app.modal.modalEl.querySelectorAll("input")[1]!, "Biology 2025");
		await app.press("Rename");
		await until("the notice", () => app.notices().includes("Renamed"));
		expect(app.notices()).toContain('"Biology" is still the name of the course that your course site has now: it starts long after the last lecture here. If it is the same course, rename "Biology" to "Biology 2025" once more, before its next lecture or slides.');
	});

	it("the rename that it asks for makes the two one course, with a longer name at the site", async () => {
		haveCanvas([{ ...THIS, name: "Fall 2026 Biology" }]);
		const app = await startPlugin({ files: { "Courses/Biology/2026-05-12.md": lectureOnDisk({ course: "Biology", date: "2026-05-12" }) }, settings: CANVAS });
		app.open("Courses/Biology/2026-05-12.md");
		await app.command("rename-course");
		type(app.modal.modalEl.querySelectorAll("input")[1]!, "Life");
		await app.press("Rename");
		await until("the notice", () => app.notices().includes("Renamed"));
		const [, stays, from, to] = /"([^"]+)" is still the name.*rename "([^"]+)" to "([^"]+)" once more/.exec(app.notices())!;
		expect([stays, from, to]).toEqual(["Fall 2026 Biology", "Biology", "Life"]);
		expect(await app.plugin.renameCourse(from!, to!)).not.toHaveProperty("stays");
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", pastCourses: "", formerCourseNames: "" });
	});

	it("says nothing of it after an ordinary rename", async () => {
		haveCanvas([THIS]);
		const app = await startPlugin({ files: { "Courses/Chem/x.md": "" }, settings: SECTIONS });
		app.open("Courses/Chem/x.md");
		await app.command("rename-course");
		type(app.modal.modalEl.querySelectorAll("input")[1]!, "Chemistry");
		await app.press("Rename");
		await until("the notice", () => app.notices().includes("Renamed"));
		expect(app.notices()).not.toContain("is still the name");
	});
});

describe("the next course of the same name is listed, but this one still goes on", () => {
	const RUNS: CourseOnSite = { id: 1, name: "Seminar", code: "SEM", began: "2026-08-31" };
	const NEXT: CourseOnSite = { id: 3, name: "Seminar", code: "SEM", began: "2027-01-11" };
	const own = { "Courses/Seminar/x.md": "", "Notes/sem.md": held("2026-09-07", "2026-10-26") };

	it.each([[[RUNS, NEXT]], [[NEXT, RUNS]], [[NEXT]]])("the classes go with the new name, and the old one still in the panel leads to the note", async (site) => {
		on("2026-11-02");
		const app = await renamed(site, { courseNotes: "SEM = Notes/sem.md", classSchedule: "Seminar = Mon 10:00-11:00" }, own, ["Seminar", "Seminar Ng"]);
		expect(app.saved()).toMatchObject({ classSchedule: "Seminar Ng = Mon 10:00-11:00", courseAliases: site.length > 1 ? "1 = Seminar Ng" : "" });
		expect(goes(app, "Seminar Ng", "2026-11-02")).toBe("Notes/sem.md");
		expect(goes(app, "Seminar", "2026-11-02")).toBe("Notes/sem.md");
		// Next term, the name is the new course's.
		haveCanvas([NEXT]);
		await app.plugin.refreshCourses();
		expect(app.plugin.canvasCourseFor("Seminar")?.id).toBe(3);
		expect(goes(app, "Seminar", "2027-01-12")).toBe("Courses/Seminar/Seminar.md");
		expect(goes(app, "Seminar Ng", "2027-01-12")).toBe("Notes/sem.md");
	});

	it("with a note for every lecture", async () => {
		on("2026-11-02");
		haveMoodle([RUNS, NEXT]);
		const app = await startPlugin({ files: { "Courses/Seminar/2026-10-26.md": lectureOnDisk({ course: "Seminar", date: "2026-10-26" }) }, settings: { ...MOODLE, classSchedule: "Seminar = Mon 10:00-11:00" } });
		await app.plugin.renameCourse("Seminar", "Seminar Ng");
		expect(app.saved()).toMatchObject({ classSchedule: "Seminar Ng = Mon 10:00-11:00", courseAliases: "1 = Seminar Ng" });
	});

	it("last lectures of long ago in the folder do not end it, nor the other way round", async () => {
		on("2026-11-02");
		const note = (date: string) => ({ "Courses/Seminar/2026-05-12.md": "", "Notes/sem.md": held(date) });
		for (const [date, schedule] of [["2026-10-26", "Seminar Ng = Mon 10:00-11:00"], ["2026-05-14", "Seminar = Mon 10:00-11:00"]] as const) {
			const app = await renamed([NEXT], { courseNotes: "Seminar = Notes/sem.md", classSchedule: "Seminar = Mon 10:00-11:00" }, note(date), ["Seminar", "Seminar Ng"]);
			expect(app.saved()).toMatchObject({ classSchedule: schedule, courseNotes: "Seminar Ng = Notes/sem.md" });
		}
	});
});

describe("the site has only last year's course", () => {
	it.each([
		[[LAST, THIS], ""],
		[[THIS], ""],
		[[THIS], held("2026-05-14")],
	])("this year's gets a name of its own before its first lecture: last year's keeps the note", async (site, late) => {
		on("2026-06-10");
		const app = await renamed([LAST], { courseNotes: "BIO101 = Notes/bio.md" });
		if (late) await app.write("Courses/Biology 2025/Biology 2025.md", late);
		on("2026-09-01");
		haveCanvas(site);
		await app.plugin.refreshCourses();
		await app.plugin.renameCourse("Biology", "Bio 26");
		expect(app.plugin.canvasCourseFor("Bio 26")?.id).toBe(2);
		expect(goes(app, "Bio 26")).toBe("Courses/Bio 26/Bio 26.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(site.length > 1 ? 1 : undefined);
		expect(app.saved()).toMatchObject({ courseNotes: "Biology 2025 = Notes/bio.md", pastCourses: "biology 2025 = Bio 26" });
		// They can still be made one course.
		await app.plugin.renameCourse("Bio 26", "Biology 2025");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		expect(app.saved()).toMatchObject({ courseAliases: "1 = Biology 2025\n2 = Biology 2025", pastCourses: "" });
	});

	it.each(["Courses/Biology/All.md", "Notes/bio.md"])("this year's note is set by the name, last year's (%s) by the code: a new name in the middle of the term changes neither", async (lastYears) => {
		on("2026-06-10");
		const app = await renamed([LAST], { courseNotes: `BIO101 = ${lastYears}` }, { "Courses/Biology/Exam.md": "", [lastYears]: OLD_NOTE });
		haveCanvas([{ ...THIS, name: "BIO 101 Fall 2026" }]);
		app.plugin.settings.courseAliases += "\n2 = Biology";
		app.plugin.settings.courseNotes += "\nBiology = Notes/bio26.md";
		await app.plugin.refreshCourses();
		await app.write("Notes/bio26.md", held("2026-09-02", "2026-09-30"));
		on("2026-10-05");
		await app.plugin.renameCourse("Biology", "Cells");
		expect(goes(app, "Cells", "2026-10-07")).toBe("Notes/bio26.md");
		expect(goes(app, "Biology 2025", "2026-10-07")).toBe(lastYears.replace("Biology", "Biology 2025"));
	});

	it("this year's gets a name of its own in the middle of the term, and goes on in its note", async () => {
		on("2026-06-10");
		const app = await renamed([LAST], { courseNotes: "BIO101 = Notes/bio.md" });
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		await app.write("Courses/Biology/Biology.md", held("2026-09-02", "2026-09-30"));
		on("2026-10-05");
		await app.plugin.renameCourse("Biology", "Cells");
		expect(goes(app, "Cells", "2026-10-07")).toBe("Courses/Cells/Cells.md");
		expect(app.read("Courses/Cells/Cells.md")).toContain("## 2026-09-30");
	});

	it.each(["Courses/Biology/Biology.md", "Notes/bio.md"])("a year later, the same again: the line with the code is this year's, whose note is over then (last year's: %s)", async (lastYears) => {
		on("2026-06-10");
		const app = await renamed([LAST], {}, { "Courses/Biology/x.md": "", [lastYears]: OLD_NOTE, "Notes/bio26.md": held("2026-09-02", "2027-05-11") });
		const line = lastYears === "Notes/bio.md" ? "Biology 2025 = Notes/bio.md\n" : "";
		app.plugin.settings.courseNotes = `${line}BIO101 = Notes/bio26.md`;
		haveCanvas([{ ...THIS, id: 3, began: "2027-08-30" }]);
		await app.plugin.refreshCourses();
		on("2027-08-28");
		await app.plugin.renameCourse("Biology", "Biology 2026");
		expect(app.saved()).toMatchObject({ courseAliases: "1 = Biology 2025", courseNotes: `${line}Biology 2026 = Notes/bio26.md`, pastCourses: "biology 2026 = Biology" });
		expect(goes(app, "Biology", "2027-09-01")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2026", "2027-09-01")).toBe("Notes/bio26.md");
	});

	it.each([["BIO101", "2"], ["BIO101", "Biology Lecture 26"], ["Biology Lecture", "BIO101-26"]])("only the line that both have (%s) goes to last year's: not the one of this year's (%s), nor that of another course", async (both, its) => {
		on("2026-06-10");
		const [name, code] = both === "BIO101" ? ["Biology Lecture 26", both] : [both, "BIO101-26"];
		const app = await renamed([{ ...LAST, name: "Biology Lecture" }], { courseNotes: `${both} = Notes/bio.md\nChem = Notes/bio.md` });
		app.plugin.settings.courseNotes += `\n${its} = Notes/bio26.md`;
		haveCanvas([{ ...THIS, name, code }]);
		await app.plugin.refreshCourses();
		on("2026-09-01");
		await app.plugin.renameCourse("Biology", "Bio 26");
		expect(app.saved().courseNotes).toBe(`Biology 2025 = Notes/bio.md\nChem = Notes/bio.md\n${its} = Notes/bio26.md`);
		expect(goes(app, "Bio 26")).toBe("Notes/bio26.md");
	});

	it.each([["Courses/Biology/2026-05-12.md", ""], ["Notes/bio.md", "Biology = Notes/bio.md"]])("last year's gets one more name (%s): this year's course does not take it", async (path, courseNotes) => {
		on("2026-06-10");
		const app = await renamed([], { courseNotes }, { "Courses/Biology/x.md": "", [path]: OLD_NOTE });
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(2);
		on("2026-09-10");
		await app.plugin.renameCourse("Biology 2025", "Biology 25");
		expect(app.saved()).toMatchObject({ courseAliases: "", formerCourseNames: "biology = Biology 25\nbiology 2025 = Biology 25" });
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
	});

	it("the site's course has last year's new name, too: another rename from the old name leaves it its note", async () => {
		on("2026-10-01");
		const both = { "Notes/bio.md": held("2026-05-12", "2026-09-02") };
		const app = await renamed([THIS], { courseNotes: "BIO101 = Notes/bio.md" }, both);
		expect(app.saved().courseAliases).toBe("2 = Biology 2025");
		on("2027-02-10");
		await app.plugin.renameCourse("Biology", "Cells");
		expect(goes(app, "Cells", "2027-02-17")).toBe("Notes/bio.md");
		// It gets the name, also when all that its own note has is a lecture of last year that was added late.
		app.plugin.settings.courseNotes = "2 = Notes/bio26.md";
		await app.write("Notes/bio26.md", held("2026-05-14"));
		expect(await app.plugin.renameCourse("Biology", "Bio 26")).not.toHaveProperty("stays");
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Bio 26", pastCourses: "" });
	});

	it("the same new name for this year's, without any folder: they are one course when it is given twice", async () => {
		on("2026-06-10");
		const app = await renamed([LAST], { courseNotes: "BIO101 = Notes/bio.md" }, { "Notes/bio.md": OLD_NOTE });
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		on(TODAY);
		expect((await app.plugin.renameCourse("Biology", "Biology 2025")).stays).toBe("Biology");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		expect((await app.plugin.renameCourse("Biology", "Biology 2025")).stays).toBeUndefined();
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(2);
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it("the course is renamed twice on one day: a line with the code still leads to its note", async () => {
		on("2026-06-10");
		const app = await renamed([LAST], { courseNotes: "BIO101 = Notes/bio.md" }, files, ["Biology", "Life"]);
		await app.plugin.renameCourse("Biology", "Life 2");
		expect(goes(app, "Life 2", "2026-06-11")).toBe("Notes/bio.md");
	});

	it("a lecture of last year that is added late does not give its name to this year's course", async () => {
		const app = await renamed([LAST], {}, { "Courses/Biology/Biology.md": OLD_NOTE });
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		for (const key of ["2", "Biology"]) {
			app.plugin.settings.courseNotes = `${key} = Notes/bio26.md`;
			await app.plugin.learnCourseAlias("biology 2025 ", "2026-05-14");
			expect(app.plugin.settings.courseAliases).toBe("1 = Biology 2025");
			expect(goes(app, "Biology 2025", "2026-05-14")).toBe("Courses/Biology 2025/Biology 2025.md");
			expect(goes(app, "Biology", "2026-05-14")).toBe("Notes/bio26.md");
		}
		// What the site has for both can be a line of last year's.
		app.plugin.settings.courseNotes = "BIO101 = Notes/bio.md\n2 = Notes/bio26.md";
		expect(goes(app, "Biology 2025", "2026-05-14")).toBe("Notes/bio.md");
		// So can its whole name there.
		haveCanvas([{ ...THIS, name: "Biology Lecture", code: "BIO101-26" }]);
		await app.plugin.refreshCourses();
		app.plugin.settings.courseNotes = "Biology Lecture = Notes/bio.md\n2 = Notes/bio26.md";
		expect(app.plugin.canvasCourseFor("Biology 2025")?.id).toBe(2);
		expect(goes(app, "Biology 2025", "2026-05-14")).toBe("Notes/bio.md");
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		// One of this year does: it is the same course, then. And any other name is learned as before.
		await app.plugin.learnCourseAlias("Biology 2025", TODAY);
		expect(app.plugin.settings.courseAliases).toBe("1 = Biology 2025\n2 = Biology 2025");
		app.plugin.settings.courseAliases = "";
		await app.plugin.learnCourseAlias("Bio", "2026-05-14");
		expect(app.plugin.settings.courseAliases).toBe("2 = Bio");
	});

	it("a lecture under the free name gets a note of its own", async () => {
		const app = await renamed([LAST], { courseNotes: "Biology = Notes/bio.md" });
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "biology ")).toBe("Courses/biology/biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		// A lecture of last year that is imported late is last year's.
		expect(goes(app, "Biology", "2026-05-14")).toBe("Notes/bio.md");
		// And when the site has this year's, nothing moves.
		haveCanvas([LAST, THIS]);
		await app.plugin.refreshCourses();
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	const undated = ({ began: _, ...course }: CourseOnSite): CourseOnSite => course;
	it.each([[[THIS]], [[LAST, THIS]], [[undated(LAST), undated(THIS)]], [[LAST, { ...THIS, began: "2026-07-01" }]]])("the line has the code that this year's has, too", async (site) => {
		const app = await renamed([LAST], { courseNotes: "BIO101 = Notes/bio.md" }, files, ["Biology", "Old one"]);
		expect(goes(app, "Old one")).toBe("Notes/bio.md");
		haveCanvas(site);
		await app.plugin.refreshCourses();
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		// Until the user sets one for this year's.
		app.plugin.settings.courseNotes += "\n2 = Notes/bio26.md";
		expect(goes(app, "Biology")).toBe("Notes/bio26.md");
	});

	it("this year's note counts, also when another line has last year's", async () => {
		const app = await renamed([LAST], { courseNotes: "Biology = Notes/bio.md" }, { ...files, "Notes/bio26.md": held("2026-09-02") });
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		app.plugin.settings.courseNotes = "BIO101 = Notes/bio26.md\n2 = Notes/bio.md";
		expect(goes(app, "Biology")).toBe("Notes/bio26.md");
	});

	it.each(["Biology", "1"])("this year's note goes on after a long holiday, when the site has only this year's then (last year's: %s)", async (line) => {
		const app = await renamed([LAST], { courseNotes: `${line} = Notes/bio.md` }, { ...files, "Notes/bio26.md": held("2026-09-08", "2026-12-01") });
		const lastYears = app.saved().courseNotes;
		haveCanvas([THIS]);
		await app.plugin.refreshCourses();
		for (const key of ["2", "Biology", "BIO101"]) {
			app.plugin.settings.courseNotes = `${lastYears}\n${key} = Notes/bio26.md`;
			expect(goes(app, "Biology", "2027-02-20")).toBe("Notes/bio26.md");
		}
	});

	it("the note that is set for the free name is used, whenever the lecture is", async () => {
		const app = await renamed([LAST], { courseNotes: "Biology = Notes/bio.md" });
		app.plugin.settings.courseNotes += "\nBiology = Notes/bio26.md";
		expect(goes(app, "Biology")).toBe("Notes/bio26.md");
		expect(goes(app, "Biology", "2026-05-14")).toBe("Notes/bio26.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it.each([[[undated(THIS)]], [[undated({ ...LAST, code: "BIO101-25" }), undated(THIS)]]])("a site without dates: this year's note goes on after a long holiday", async (site) => {
		const app = await renamed([LAST], { courseNotes: "Biology = Notes/bio.md" }, { ...files, "Notes/bio26.md": held("2026-12-01") });
		haveCanvas(site);
		await app.plugin.refreshCourses();
		app.plugin.settings.courseNotes += "\nBIO101 = Notes/bio26.md";
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(2);
		expect(goes(app, "Biology", "2027-02-20")).toBe("Notes/bio26.md");
	});

	it("this year's had another name so far, and takes the free one", async () => {
		const app = await renamed([LAST], { courseNotes: "Biology = Notes/bio.md\nCells = Notes/cells.md" }, { ...files, "Courses/Cells/x.md": "" });
		await app.plugin.renameCourse("Cells", "Biology");
		expect(goes(app, "Biology")).toBe("Notes/cells.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
		// And gives it up again a year later.
		await app.plugin.renameCourse("Biology", "Biology 2026");
		expect(app.saved().formerCourseNames).toBe("cells = Biology 2026\nbiology = Biology 2026");
	});

	it("a site without dates: the free name is this year's all the same", async () => {
		const { began: _, ...undated } = THIS;
		const app = await renamed([undated], { courseNotes: "Biology = Notes/bio.md" });
		expect(goes(app, "Biology")).toBe("Courses/Biology/Biology.md");
		expect(goes(app, "Biology 2025")).toBe("Notes/bio.md");
	});

	it("renamed back, the name is the course's again", async () => {
		const app = await renamed([LAST], { courseNotes: "Biology = Notes/bio.md" });
		await app.plugin.renameCourse("Biology 2025", "Biology");
		expect(app.saved()).toMatchObject({ courseAliases: "1 = Biology", courseNotes: "Biology = Notes/bio.md", formerCourseNames: "biology 2025 = Biology", pastCourses: "" });
		app.plugin.settings.courseAliases = "1 = Bio";
		expect(goes(app, "Biology")).toBe("Notes/bio.md");
	});
});

describe("no long break: a rename is what it was", () => {
	// The panel can still have the old name after a rename.
	it("a lecture under the old name goes on in the note", async () => {
		const now = { ...files, "Notes/bio.md": held("2026-05-12", "2026-09-02") };
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md", classSchedule: "Biology = Mon 10:00-11:00" }, now, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md", classSchedule: "Life = Mon 10:00-11:00", pastCourses: "" });
		expect(goes(app, "Life")).toBe("Notes/bio.md");
		expect(goes(app, "Biology")).toBe("Notes/bio.md");
	});

	it("two courses of one term share a line: each gets a new name, and both keep the note", async () => {
		const app = await renamed([THIS, { ...THIS, id: 5, began: "2026-09-04" }], { courseNotes: "BIO101 = Notes/bio.md" }, { "Notes/bio.md": held("2026-09-02") }, ["Biology", "Life"]);
		expect(app.plugin.canvasCourseFor("Biology")?.id).toBe(5);
		await app.plugin.renameCourse("Biology", "Lab");
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life\n5 = Lab", courseNotes: "BIO101 = Notes/bio.md", pastCourses: "" });
	});

	it("lectures of last year that are added late go into the note of the course that goes on", async () => {
		const app = await renamed([THIS], { courseNotes: "2 = Notes/bio.md" }, { ...files, "Notes/bio.md": held("2026-05-12", "2026-09-02") }, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md" });
		expect(goes(app, "Life", "2026-05-14")).toBe("Notes/bio.md");
	});

	it("a lecture that waits for the battery gets the new name, wherever its note is", async () => {
		haveCanvas([THIS]);
		const app = await startPlugin({ files: { "Courses/Biology/2026-09-02.md": "" }, settings: CANVAS });
		app.plugin.waiting!.add({ path: "Elsewhere/2026-09-04.md", date: "2026-09-04", course: "Biology", owed: { transcript: false, slides: false, summary: true } } as never);
		await app.plugin.renameCourse("Biology", "Life");
		expect(waitingIn(app)).toEqual([["Elsewhere/2026-09-04.md", "Life"]]);
	});

	it("last year's lectures are in the folder, and those of both years in the note", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" }, { "Courses/Biology/2026-05-12.md": "", "Notes/bio.md": held("2026-05-12", "2026-09-02") }, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md", pastCourses: "" });
	});

	it("a lecture of this year is in the folder, whatever the note has", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" }, { ...files, "Courses/Biology/2026-09-02.md": "" }, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md" });
	});

	it("another course at the site, which only resembles this one", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology Lab = Notes/lab.md", classSchedule: "Biology Lab = Mon 10:00-11:00" }, { "Courses/Biology Lab/2026-05-12.md": "" }, ["Biology Lab", "Lab"]);
		expect(app.saved()).toMatchObject({ courseNotes: "Lab = Notes/lab.md", classSchedule: "Lab = Mon 10:00-11:00", pastCourses: "" });
	});

	it("the newest lecture comes first in the note", async () => {
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" }, { ...files, "Notes/bio.md": held("2026-09-02", "2026-05-12") }, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", pastCourses: "" });
	});

	it("the headings of lectures have words after the date", async () => {
		const both = `${OLD_NOTE}\n## 2026-09-02 Cells\n\n## 2026-09-04 DNA\n`;
		const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md", classSchedule: "Biology = Mon 10:00-11:00" }, { ...files, "Notes/bio.md": both }, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", classSchedule: "Life = Mon 10:00-11:00", pastCourses: "" });
		expect(goes(app, "Biology")).toBe("Notes/bio.md");
	});

	it("without a lecture that has a date, or with other dates in headings", async () => {
		for (const text of ["", "## Exam 2026-01-12\n", "## 1789-07-14\n", "## Notes\n2025-09-01\n"]) {
			const app = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" }, { "Courses/Biology/Exam.md": text, "Notes/bio.md": text }, ["Biology", "Life"]);
			expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md", pastCourses: "" });
			expect(goes(app, "Biology")).toBe("Notes/bio.md");
		}
	});

	it("two months after the last lecture, or less", async () => {
		for (const [began, apart] of [["2026-07-11", false], ["2026-07-12", true]] as const) {
			const app = await renamed([{ ...THIS, began }], { courseNotes: "Biology = Notes/bio.md" });
			expect(app.saved().courseAliases).toBe(apart ? "" : "2 = Biology 2025");
		}
	});

	it("the course has the new name already, or gets the same one in other letter case", async () => {
		const settings = { courseAliases: "2 = Life", courseNotes: "Biology = Notes/bio.md" };
		const app = await renamed([THIS], settings, files, ["Biology", "Life"]);
		expect(app.saved()).toMatchObject({ courseAliases: "2 = Life", courseNotes: "2 = Notes/bio.md\nLife = Notes/bio.md", pastCourses: "" });
		expect(goes(app, "Life")).toBe("Notes/bio.md");
		const same = await renamed([THIS], { courseNotes: "Biology = Notes/bio.md" }, files, ["Biology", "BIOLOGY"]);
		expect(same.saved()).toMatchObject({ courseNotes: "BIOLOGY = Notes/bio.md", pastCourses: "" });
		expect(goes(same, "Biology")).toBe("Notes/bio.md");
		const part = await renamed([{ ...THIS, name: "Fall 2026 Biology" }], { courseNotes: "Biology = Notes/bio.md", classSchedule: "Biology = Mon 10:00-11:00" }, files, ["Biology", "BIOLOGY"]);
		expect(part.saved()).toMatchObject({ classSchedule: "BIOLOGY = Mon 10:00-11:00", pastCourses: "" });
	});

	it("nobody renamed anything: a set note is found by every name of the course, after any break", async () => {
		haveCanvas([{ ...THIS, name: "Biology for Beginners" }]);
		const app = await startPlugin({ files, settings: { ...SECTIONS, courseAliases: "2 = Bio", courseNotes: "2 = Notes/bio.md\nBiology = Notes/other.md" } });
		await app.plugin.refreshCourses();
		for (const name of ["Bio", "Biology", "Biology for Beginners", "BIO101"]) expect(goes(app, name)).toBe("Notes/bio.md");
	});
});

describe("dates", () => {
	it("of a lecture's heading: the date alone, or as the setting writes it", () => {
		expect(lectureDateOf("2026-03-02", "## {{date}}")).toBe("2026-03-02");
		expect(lectureDateOf("Lecture 2026-03-02", "### Lecture {{date}}")).toBe("2026-03-02");
		expect(lectureDateOf("2026-03-02", "### Lecture {{date}}")).toBe("2026-03-02");
		expect(lectureDateOf("Lecture 2026-03-02", "## {{date}}")).toBe("");
		expect(lectureDateOf("2026-03-02 Cells", "### Lecture {{date}}")).toBe("2026-03-02");
		expect(lectureDateOf("Exam 2026-03-02", "### Lecture {{date}}")).toBe("");
		for (const other of ["", "Summary", "1789-07-14", "2026-03-021", "12026-03-02"]) expect(lectureDateOf(other, "## {{date}}")).toBe("");
	});

	it("more than sixty days are a long break; without both dates there is none", () => {
		expect(afterLongBreak("2026-05-12", "2026-07-11")).toBe(false);
		expect(afterLongBreak("2026-05-12", "2026-07-12")).toBe(true);
		expect(afterLongBreak("2026-05-12", "2025-08-25")).toBe(false);
		expect(afterLongBreak("", "2026-07-12")).toBe(false);
		expect(afterLongBreak("2026-05-12", undefined)).toBe(false);
	});
});
