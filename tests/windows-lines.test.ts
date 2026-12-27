// Notes whose lines end with "\r\n" (Notepad, Git on Windows, another program's export): Obsidian hands them to
// a plugin as they are. Their headings, lists and properties are found, and the note keeps its line ends.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT } from "./notes-on-disk";
import { plainLines, stripFrontmatter } from "../src/core/notes";

const NOTE = "Courses/Bio/2026-03-02.md";
const COURSE = "Courses/Bio/Bio.md";
const windows = (md: string): string => md.replace(/\n/g, "\r\n");
/** No line of the note ends another way than the rest. */
const mixed = (md: string): boolean => /(?<!\r)\n/.test(md) && md.includes("\r\n");
const SUMMARY = "### In one sentence\nSorting is compared.\n\n### Key points\n- Merge sort is faster [4:55]\n\n### Announcements and deadlines\n- Homework 3 is due on Friday, 13 March [1:10]\n\n### Questions to review\n1. What is bubble sort?\n2. Why is merge sort fast?";

async function withNote(n: Parameters<typeof lectureOnDisk>[0], settings = {}): Promise<AppUnderTest> {
	haveOllama(SUMMARY, ["gemma3:12b"]);
	return startPlugin({ settings: { ollamaModel: "gemma3:12b", ...settings }, files: { [NOTE]: windows(lectureOnDisk(n)) } });
}

describe("a lecture note with Windows line ends", () => {
	it("is summarized into its Summary section, and its deadline goes to the course list", async () => {
		const app = await withNote({ transcript: LONG_TRANSCRIPT, myNotes: "Ask about heap sort." });
		await app.plugin.session.summarize({ path: NOTE }, { course: "Bio", date: "2026-03-02" });
		await until("the summary", () => app.read(NOTE).includes("Sorting is compared."));
		await tick(50);
		const note = app.read(NOTE);
		expect(mixed(note)).toBe(false);
		expect(note).toContain("\r\n");
		const text = plainLines(note);
		expect(text.match(/^## .*/gm)).toEqual(["## Slides", "## Summary", "## Transcript", "## My notes"]);
		expect(text).not.toContain("No summary yet");
		expect(text).toContain("Ask about heap sort.");
		expect(text).toContain(LONG_TRANSCRIPT);
		expect(plainLines(app.read(COURSE))).toMatch(/^- \[ \] Homework 3 is due on Friday, 13 March/m);
	});

	it("gives its tasks to the course list, and nothing but the tasks", async () => {
		const app = await withNote({ summary: SUMMARY, transcript: LONG_TRANSCRIPT, myNotes: "Before.\n\n- [ ] Read chapter 4\n- [ ] Buy a ruler\n\nAfter." });
		await app.plugin.moveTodosFromNote(NOTE);
		await tick(30);
		expect(plainLines(app.read(COURSE)).match(/^- \[ \] .*/gm)).toEqual(["- [ ] Read chapter 4", "- [ ] Buy a ruler"]);
		const note = app.read(NOTE);
		expect(note).not.toContain("chapter 4");
		expect(mixed(note)).toBe(false);
		expect(plainLines(note)).toContain("## My notes\n\nBefore.\n\nAfter.");
	});

	it("is not touched when there is nothing to change", async () => {
		const app = await withNote({ summary: SUMMARY, transcript: LONG_TRANSCRIPT, myNotes: "Only words." });
		const before = app.read(NOTE);
		await app.plugin.moveTodosFromNote(NOTE);
		await tick(30);
		expect(app.read(NOTE)).toBe(before);
	});

	it("belongs to the course and day in its properties", async () => {
		const app = await withNote({ course: "Biology of Cells", transcript: LONG_TRANSCRIPT });
		expect(await app.plugin.seriesOfNote(NOTE)).toBe("Biology of Cells");
	});
});

describe("own notes with Windows line ends", () => {
	it("are imported without their properties", async () => {
		haveOllama(SUMMARY, ["gemma3:12b"]);
		const own = windows("---\ntags: [uni]\naliases:\n  - Cells\n---\n\n# Cells\n\nThe membrane keeps things in.\n\n- [ ] Read chapter 2\n");
		const app = await startPlugin({ settings: { ollamaModel: "gemma3:12b", summarizeOnStop: false }, files: { "Inbox/2026-03-04 Cells.md": own } });
		const { importNotesAsLecture } = await import("../src/import");
		await importNotesAsLecture(app.plugin, { course: "Bio", date: "2026-03-04", text: stripFrontmatter(await app.plugin.vault.read("Inbox/2026-03-04 Cells.md")), summarize: false, matchSlides: "off" });
		const note = plainLines(app.read("Courses/Bio/2026-03-04.md"));
		expect(note).toContain("The membrane keeps things in.");
		expect(note).not.toContain("aliases:");
		expect(plainLines(app.read(COURSE))).toContain("- [ ] Read chapter 2");
	});
});

describe("plainLines", () => {
	it.each([
		["a\r\nb", "a\nb"],
		["a\nb", "a\nb"],
		["a\rb\r\n", "a\nb\n"],
		["", ""],
	])("%j", (text, plain) => expect(plainLines(text)).toBe(plain));
});
