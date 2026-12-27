// A note that is split: the coming lectures of the semester are of this semester, not of last year.
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { splitEntries } from "../src/core/split";

const days = (md: string, now: string, dayFirst = false): (string | null)[] => splitEntries(md, new Date(`${now}T12:00:00`), dayFirst).map((e) => e.date);
const note = (...titles: string[]): string => titles.map((t) => `## ${t}\nText.\n`).join("\n");

describe("dates without a year in a note that is split", () => {
	it("the plan of the semester, at its start", () => {
		expect(days(note("Week 1 - Sep 8", "Week 4 - Sep 29", "Week 5 - Oct 6", "Week 13 - Dec 1"), "2026-09-01")).toEqual(["2026-09-08", "2026-09-29", "2026-10-06", "2026-12-01"]);
		expect(days(note("Jan 12", "Jan 26", "Feb 9", "Mar 9", "May 4"), "2027-01-02")).toEqual(["2027-01-12", "2027-01-26", "2027-02-09", "2027-03-09", "2027-05-04"]);
	});
	it("a running note with an exam to come in a heading", () => {
		expect(days("## Lecture 11 - Oct 6\nMerge sort.\n\n## Lecture 12 - Oct 13\nQuicksort.\n\n### Final Dec 8\nChapters 1 to 9.\n", "2026-10-15")).toEqual(["2026-10-06", "2026-10-13", "2026-12-08"]);
	});
	it("a winter semester runs over New Year", () => {
		const md = note("14. Oktober", "16. Dezember", "13. Januar", "3. Februar");
		expect(days(md, "2026-10-14", true)).toEqual(["2026-10-14", "2026-12-16", "2027-01-13", "2027-02-03"]);
		expect(days(md, "2027-04-01", true)).toEqual(["2026-10-14", "2026-12-16", "2027-01-13", "2027-02-03"]);
	});
	it("last autumn's stays last autumn's", () => {
		expect(days(note("Sep 8", "Oct 6", "Dec 8"), "2027-01-12")).toEqual(["2026-09-08", "2026-10-06", "2026-12-08"]);
		expect(days(note("Jan 12", "Dec 8", "Oct 6"), "2027-01-12")).toEqual(["2027-01-12", "2026-12-08", "2026-10-06"]);
	});
	it("the day of an old exam in a heading does not take the next lectures with it", () => {
		expect(days(note("Lecture 9 - Oct 6", "Old exam 10/5/2023", "Lecture 10 - Oct 13", "Lecture 11 - Oct 20"), "2026-10-21")).toEqual(["2026-10-06", "2023-10-05", "2026-10-13", "2026-10-20"]);
	});
	it("whole plugin: the notes stand under this year's days", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-15T12:00:00") });
		const app = await startPlugin({ files: { "Notes/CS 201 notes.md": note("Lecture 11 - Oct 6", "Lecture 12 - Oct 13", "Lecture 17 - Nov 17", "Lecture 20 - Dec 1") }, settings: { slideMatching: "off" } });
		app.open("Notes/CS 201 notes.md");
		await app.command("import-note");
		await app.type("input", "CS 201");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").filter((b) => b.closest(".lc-split-row") === null).at(-1)?.click();
		await app.press("Import lectures");
		await until("the end", () => app.stuckNotices().length === 0 && app.modals.length === 0);
		await tick(50);
		expect(app.paths().filter((p) => /^Courses\/CS 201\/\d/.test(p))).toEqual(["10-06", "10-13", "11-17", "12-01"].map((d) => `Courses/CS 201/2026-${d}.md`));
	});
});
