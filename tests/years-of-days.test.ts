// The year of a day that is written without one: last spring's recording, a note over two semesters, last year's exam, a course's number.
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine } from "./fake-machine";
import { FakeEvent } from "./fake-dom";
import { splitEntries } from "../src/core/split";
import { detectDate } from "../src/core/notes";

const TALK = "The lecturer explained the idea with an example, then went through the proof step by step, answered two questions about the assumptions and set three exercises for the next week. ".repeat(2);
const note = (...titles: string[]): string => titles.map((t) => `## ${t}\n${TALK}\n`).join("\n");
const days = (md: string, now: string): (string | null)[] => splitEntries(md, new Date(`${now}T12:00:00`)).map((e) => e.date);
async function imported(md: string, now: string): Promise<string[]> {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${now}T12:00:00`) });
	const app = await startPlugin({ files: { "Notes/Physics.md": md }, settings: { slideMatching: "off" } });
	app.open("Notes/Physics.md");
	await app.command("import-note");
	await app.type("input", "Physics");
	app.modal.modalEl.querySelectorAll("input[type=checkbox]").filter((b) => b.closest(".lc-split-row") === null).at(-1)?.click();
	await app.press("Import lectures");
	await until("the end", () => app.stuckNotices().length === 0 && app.modals.length === 0);
	await tick(50);
	return app.paths().filter((p) => /^Courses\/Physics\/\d/.test(p)).map((p) => p.slice(16, 26));
}
async function choose(app: AppUnderTest, name: string, modified: string): Promise<string[]> {
	const panel = await app.panel();
	await panel.type("Bio");
	const input = panel.get("input.lc-file-input");
	Object.assign(input, { files: [new File([new Uint8Array([1, 2, 3])], name, { lastModified: new Date(modified).getTime() })] });
	input.dispatchEvent(new FakeEvent("change"));
	await until("the note", () => app.notices().includes("Note written"));
	await tick(50);
	return app.paths().filter((p) => /^Courses\/Bio\/\d.*\.md$/.test(p));
}

describe("a recording of last spring, downloaded today", () => {
	it.each([["2026-12-10", "Lecture Mar 5.m4a", "2026-03-05"], ["2027-10-15", "Bio Jan 20.m4a", "2027-01-20"], ["2026-12-27", "Bio 2 June.m4a", "2026-06-02"]])("on %s, %s", async (now, name, day) => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${now}T12:00:00`) });
		haveWhisper((n) => `Words of part ${n}.`);
		machine.audio = 20;
		const today = `Courses/Bio/${now}.md`;
		const app = await startPlugin({ files: { [today]: `---\ncourse: "Bio"\ndate: ${now}\ntags:\n  - lecture\n---\n\n## Slides\n\n_No slides yet._\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\n**[0:00]** Today's lecture.\n\n## My notes\n` }, settings: { summarizeOnStop: false } });
		expect(await choose(app, name, `${now}T11:00:00`)).toEqual([`Courses/Bio/${day}.md`, today].sort());
		expect(app.read(today)).not.toContain("Words of part");
	});
});
describe("notes over two semesters", () => {
	it("last year's course, split at the start of this one: the spring stays last spring", async () => {
		const got = await imported(note("Sep 8", "Oct 13", "Dec 8", "Jan 12", "Feb 16", "May 4"), "2027-09-01");
		expect(got).toContain("2027-01-12"); expect(got).toContain("2027-02-16"); expect(got).toContain("2027-05-04");
	});
	it("a few meetings, newest first and oldest first", () => {
		expect(days(note("Meeting - Nov 20", "Meeting - Oct 2", "Meeting - Mar 26", "Meeting - Feb 12"), "2026-12-27")).toEqual(["2026-11-20", "2026-10-02", "2026-03-26", "2026-02-12"]);
		expect(days(note("Nov 20", "May 12", "Jun 9", "Oct 6"), "2026-12-27").slice(1)).toEqual(["2026-05-12", "2026-06-09", "2026-10-06"]);
	});
});
describe("the day of last year's exam in a heading", () => {
	it("does not take the coming lectures with it", async () => {
		expect(await imported(note("Sep 8", "Old exam 10/5/2025", "Oct 13", "Nov 17", "Dec 1"), "2026-09-01")).toEqual(["2025-10-05", "2026-09-08", "2026-10-13", "2026-11-17", "2026-12-01"]);
	});
});
describe("a course's number is no year", () => {
	it("joined to the day", () => {
		const now = new Date("2026-10-06T12:00:00");
		expect.soft(detectDate("MATH2030-9-5-26 limits", now)).toBe("2026-09-05");
		expect.soft(detectDate("CS2030-9-14-2026", now)).toBe("2026-09-14");
	});
	it("versions", () => {
		const e = splitEntries("## Lecture 1 - Oct 5\nWelcome.\n\n### Install IntelliJ 2024.1.2\nUse the toolbox.\n\n## Lecture 2 - Oct 12\nLoops.\n", new Date("2026-10-15T12:00:00"));
		expect(e.map((x) => x.date)).toEqual(["2026-10-05", "2026-10-12"]);
	});
});
