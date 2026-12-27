// Imported notes: without a chat model, twice, without a date, and over what the lecture note had.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { detectDate } from "../src/core/notes";
import { splitEntries } from "../src/core/split";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T12:00:00") }));
afterEach(() => vi.useRealTimers());

const count = (text: string, part: string): number => text.split(part).length - 1;
const box = (app: AppUnderTest): void => void app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();

async function importNote(app: AppUnderTest, path: string, o: { summary?: boolean; course?: string } = {}): Promise<string> {
	app.clearNotices();
	app.open(path);
	await app.command("import-note");
	const date = app.modal.modalEl.querySelector("input[type=date]")?.value ?? "";
	await app.type("input", o.course ?? "Bio");
	if (o.summary === false) box(app);
	await app.press(t("import.go"));
	await until("the end", () => app.stuckNotices().length === 0 && !app.plugin.userWorkRunning());
	await tick();
	return date;
}
async function importFolder(app: AppUnderTest, open: string, o: { summary?: boolean; course?: string } = {}): Promise<string> {
	app.clearNotices();
	app.open(open);
	await app.command("import-folder");
	const title = app.modal.titleEl.textContent;
	await app.type("input", o.course ?? "Bio");
	if (o.summary === false) box(app);
	await app.press(t("import.go"));
	await until("the end", () => /Imported \d+ of/.test(app.notices()));
	await tick();
	return title;
}
const CELLS = "Cells are small. ".repeat(40).trim();

describe("the chat model is not there", () => {
	it("single note: not called failed, the new note is named and opened", async () => {
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": `${CELLS}\n- [ ] read chapter 3\n` } });
		await importNote(app, "Old/2026-10-05 Cells.md");
		expect(section(app.read("Courses/Bio/2026-10-05.md"), "My notes")).toBe(CELLS);
		expect(app.notices()).toContain("Cannot reach Ollama");
		expect.soft(app.notices()).not.toContain("Import failed");
		expect.soft(app.notices()).toContain("Courses/Bio/2026-10-05.md");
		expect.soft(app.app.workspace.activeFile?.path).toBe("Courses/Bio/2026-10-05.md");
	});
	it("imported again when Ollama runs: the text is there once, and so in the request", async () => {
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": CELLS } });
		await importNote(app, "Old/2026-10-05 Cells.md");
		const asked: string[] = [];
		haveOllama((r) => (asked.push(r.messages.map((m) => m.content).join("\n")), "What was sorted."));
		await importNote(app, "Old/2026-10-05 Cells.md");
		expect(section(app.read("Courses/Bio/2026-10-05.md"), "Summary")).toContain("What was sorted.");
		expect.soft(count(app.read("Courses/Bio/2026-10-05.md"), CELLS)).toBe(1);
		expect.soft(count(asked[0] ?? "", CELLS)).toBe(1);
	});
	it("folder: both notes count as imported", async () => {
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": CELLS, "Old/2026-10-07 E.md": "Enzymes. ".repeat(50) } });
		await importFolder(app, "Old/2026-10-05 Cells.md");
		expect(app.has("Courses/Bio/2026-10-05.md") && app.has("Courses/Bio/2026-10-07.md")).toBe(true);
		expect(app.notices()).toContain("Imported 2 of 2");
		expect(count(app.notices(), "Cannot reach Ollama")).toBe(1);
	});
	it("split note: both lectures count as imported", async () => {
		const app = await startPlugin({ files: { "Old/Bio.md": `Lecture 1 - 10/5/2026\n${CELLS}\n\nLecture 2 - 10/7/2026\n${"Enzymes. ".repeat(50)}` } });
		app.open("Old/Bio.md");
		await app.command("import-note");
		await app.type("input", "Bio");
		await app.press(t("split.go"));
		await until("the end", () => /Imported \d+ of/.test(app.notices()));
		expect(app.notices()).toContain("Imported 2 of 2");
	});
});

describe("later", () => {
	it("the summary of imported notes is written by itself once the chat model is there", async () => {
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-12-26T12:00:00") });
		const advance = async (s: number): Promise<void> => {
			await vi.advanceTimersByTimeAsync(s * 1000);
			await tick();
		};
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": CELLS } });
		await advance(60);
		app.open("Old/2026-10-05 Cells.md");
		await app.command("import-note");
		await app.type("input", "Bio");
		await app.press(t("import.go"));
		await advance(5);
		haveOllama("### Overview\nLate, but there.");
		for (let i = 0; i < 60 && !app.read("Courses/Bio/2026-10-05.md").includes("Late, but there."); i++) await advance(30);
		expect(section(app.read("Courses/Bio/2026-10-05.md"), "Summary")).toContain("Late, but there.");
	});
});

describe("twice", () => {
	it("notes with headings, twice", async () => {
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": "Cells are small.\n\n## Membrane\n\nThin.\n\n\n\nVery." } });
		await importFolder(app, "Old/2026-10-05 Cells.md", { summary: false });
		await importFolder(app, "Old/2026-10-05 Cells.md", { summary: false });
		expect(count(app.read("Courses/Bio/2026-10-05.md"), "Thin.")).toBe(1);
	});
	it.each(["per-lecture", "per-course-section"] as const)("the same folder twice, no summary, %s", async (noteMode) => {
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": "Cells are small.\n\nThin.", "Old/2026-10-07 E.md": "Enzymes." }, settings: { noteMode } });
		await importFolder(app, "Old/2026-10-05 Cells.md", { summary: false });
		await importFolder(app, "Old/2026-10-05 Cells.md", { summary: false });
		const all = app.paths().filter((p) => p.startsWith("Courses/")).map((p) => app.read(p)).join("\n");
		expect.soft(count(all, "Enzymes.")).toBe(1);
		expect.soft(count(all, "Cells are small.")).toBe(1);
	});
	it("other notes for the same day are still added", async () => {
		const app = await startPlugin({ files: { "Old/2026-10-05 a.md": "Cells are small and many.", "Old/2026-10-05 b.md": "Cells are small" } });
		await importFolder(app, "Old/2026-10-05 a.md", { summary: false });
		expect(section(app.read("Courses/Bio/2026-10-05.md"), "My notes")).toBe("Cells are small and many.\n\nCells are small");
	});
});

interface Disk {
	vault: { adapter: { files: Map<string, { ctime: number; mtime: number }>; changed: (p: string) => void } };
}
const at = (app: unknown, path: string, ctime: string, mtime: string): void => {
	const { adapter } = (app as Disk).vault;
	Object.assign(adapter.files.get(path) ?? {}, { ctime: new Date(ctime).getTime(), mtime: new Date(mtime).getTime() });
	adapter.changed(path);
};

describe("a folder of notes without a date", () => {
	const files = { "Old/Lecture 1.md": "Cells.", "Old/Lecture 2.md": "Enzymes.", "Old/Lecture 3.md": "Membranes." };
	it("copied today, written on three days: three lectures on their days", async () => {
		const app = await startPlugin({
			files,
			before: (a) => {
				at(a, "Old/Lecture 1.md", "2026-12-26T11:00:00", "2026-10-05T10:50:00");
				at(a, "Old/Lecture 2.md", "2026-12-26T11:00:00", "2026-10-07T10:50:00");
				at(a, "Old/Lecture 3.md", "2026-12-26T11:00:00", "2026-10-09T10:50:00");
			},
		});
		await importFolder(app, "Old/Lecture 1.md", { summary: false });
		expect(app.paths().filter((p) => /Bio\/2026/.test(p))).toEqual(["Courses/Bio/2026-10-05.md", "Courses/Bio/2026-10-07.md", "Courses/Bio/2026-10-09.md"]);
	});
	it("all of one day: the dialog says that they become one lecture, and on which day", async () => {
		const app = await startPlugin({ files });
		const title = await importFolder(app, "Old/Lecture 1.md", { summary: false });
		expect(title).toContain("2026-12-26");
	});
	it("written in Obsidian, edited later: the day of writing", async () => {
		const app = await startPlugin({ files: { "Old/Lecture 1.md": "Cells." }, before: (a) => at(a, "Old/Lecture 1.md", "2026-10-05T10:00:00", "2026-11-20T10:50:00") });
		await importFolder(app, "Old/Lecture 1.md", { summary: false });
		expect(app.has("Courses/Bio/2026-10-05.md")).toBe(true);
	});
});

describe("what the note already had", () => {
	it("imported where it is: its own properties stay", async () => {
		const p = "Courses/Bio/2026-10-05.md";
		const app = await startPlugin({ files: { [p]: '---\ntags: [exam1, enzymes]\nprofessor: "[[Dr. Lee]]"\naliases: [Enzyme kinetics]\n---\nMichaelis-Menten.\n' } });
		await importNote(app, p, { summary: false });
		const md = app.read(p);
		expect(section(md, "My notes")).toBe("Michaelis-Menten.");
		for (const kept of ["exam1", "enzymes", "Dr. Lee", "Enzyme kinetics"]) expect.soft(md).toContain(kept);
		expect(md).toMatch(/lecture/);
		expect(md).toMatch(/^course: "?Bio"?$/m);
		expect(md).toMatch(/^date: "?2026-10-05"?$/m);
	});
	it("notes for a recorded, summarized lecture: the summary the student corrected stays", async () => {
		const p = "Courses/Bio/2026-10-05.md";
		const asked: string[] = [];
		haveOllama((r) => (asked.push(r.messages.map((m) => m.content).join("\n")), "New summary."));
		const app = await startPlugin({ files: { [p]: lectureOnDisk({ date: "2026-10-05", transcript: LONG_TRANSCRIPT, summary: "Summary that I corrected by hand." }), "Old/2026-10-05.md": "My own insight about quicksort pivots." } });
		await importNote(app, "Old/2026-10-05.md");
		expect(section(app.read(p), "My notes")).toContain("quicksort pivots");
		expect(section(app.read(p), "Summary")).toBe("Summary that I corrected by hand.");
	});
	it("a recorded lecture without a summary still gets one", async () => {
		const p = "Courses/Bio/2026-10-05.md";
		haveOllama("New summary.");
		const app = await startPlugin({ files: { [p]: lectureOnDisk({ date: "2026-10-05", transcript: LONG_TRANSCRIPT }), "Old/2026-10-05.md": "My own insight." } });
		await importNote(app, "Old/2026-10-05.md");
		expect(section(app.read(p), "Summary")).toContain("New summary.");
	});
	it("imported notes with a summary: more notes of the day, the summary covers both", async () => {
		const p = "Courses/Bio/2026-10-05.md";
		haveOllama("New summary.");
		const app = await startPlugin({ files: { [p]: lectureOnDisk({ date: "2026-10-05", summary: "Old summary.", myNotes: "First." }), "Old/2026-10-05.md": "Second." } });
		await importNote(app, "Old/2026-10-05.md");
		expect(section(app.read(p), "Summary")).toContain("New summary.");
	});
});

describe("dates that are none", () => {
	const now = new Date("2026-12-26T12:00:00");
	it.each(["Lecture 4 Decision trees", "Lecture 5 Markov chains", "Week 5 Maya civilization", "Lecture 2 Separation of powers", "Lecture 4 Julius Caesar", "Marketing 101 week 1", "Lecture 3 Marx"])("%s", (name) => expect(detectDate(name, now)).toBeNull());
	it.each([
		["Nov 5 2026", "2026-11-05"],
		["November 5th, 2026", "2026-11-05"],
		["5 Nov 2026", "2026-11-05"],
		["Sept. 5", "2026-09-05"],
		["Sep 5", "2026-09-05"],
		["Oct14", "2026-10-14"],
		["Lecture May 5", "2026-05-05"],
		["1 June 2026", "2026-06-01"],
	])("still %s", (name, date) => expect(detectDate(name, now)).toBe(date));
	it("a semester in one note: the split preview dates no lecture by its topic", () => {
		expect(splitEntries("Lecture 4 Decision trees\nTrees.\n\nLecture 5 Markov chains\nChains.", now).map((e) => e.date)).toEqual([null, null]);
	});
	it("a folder of notes named by topic: none is taken for dated", async () => {
		const app = await startPlugin({ files: { "Old/Lecture 4 Decision trees.md": "Trees.", "Old/Lecture 5 Markov chains.md": "Chains.", "Old/Marketing 101 intro.md": "a", "Old/Marketing 101 pricing.md": "b" } });
		const title = await importFolder(app, "Old/Marketing 101 intro.md", { summary: false });
		expect(app.paths().filter((p) => /Bio\/2026/.test(p))).toEqual(["Courses/Bio/2026-12-26.md"]);
		expect(title).toMatch(/4 without a date/);
	});
	it.each([
		["Enzymes", "# Enzymes\n\nReading: chapter 4. Problem set due 3/20/2026.\n\nEnzymes speed up reactions.", "2026-12-26"],
		["Cells", "Midterm is on October 14.\n\nCells.", "2026-12-26"],
		["Titled", "# Cells, October 14\n\nSmall.", "2026-10-14"],
		["Property", "---\ndate: 2026-10-14\n---\nDue 3/20/2026.", "2026-10-14"],
		["First line", "10/14/2026\n\nCells.", "2026-10-14"],
	])("the date offered for %s", async (name, text, date) => {
		const app = await startPlugin({ files: { [`Old/${name}.md`]: text } });
		expect(await importNote(app, `Old/${name}.md`, { summary: false })).toBe(date);
	});
});
