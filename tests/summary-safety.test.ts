// What a summary must never do to a note: lose the transcript or the student's words, or take another lecture's.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, FakeBattery, page, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";
import { sectionBody } from "../src/core/notes";

const NOTE = "Courses/Bio/2026-03-02.md";
const long = (s: string): string => `${s} `.repeat(12).trim();
const reply = (example: string): string => `### In one sentence\nLoops.\n\n### Key points\n- A for loop repeats [0:20]\n\n### Worked examples and formulas\n${example}\n\n### Questions to review\n1. What does a for loop do?`;

async function record(app: AppUnderTest, fresh: boolean, course = "Bio", date = "2026-03-02"): Promise<void> {
	const panel = await app.panel();
	if (!fresh) await panel.press(t("panel.new"));
	await panel.type(course, date);
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(100));
	await tick(50);
	await panel.press(t("panel.stop"));
	await until("done", () => !app.plugin.session.isBusy);
	await tick(50);
}
async function summarize(app: AppUnderTest, path = NOTE): Promise<void> {
	app.open(path);
	await app.command("summarize-lecture-note");
	await until("end", () => !app.plugin.session.isBusy);
	await tick(30);
}
const mine = async (app: AppUnderTest): Promise<void> => app.write(NOTE, app.read(NOTE).replace("## My notes\n", "## My notes\n\nMY OWN WORDS\n"));
const count = (text: string, what: string): number => text.split(what).length - 1;

describe("code in a summary", () => {
	const FORMS: [string, string][] = [
		["control: fence on its own line", "- A loop:\n  ```python\n  print(i)\n  ```\n  prints [0:40]"],
		["fence on the bullet", "- ```python\n  print(i)\n  ```\n  prints [0:40]"],
		["fence on a numbered item", "1. ```python\n   print(i)\n   ```"],
		["one line of three backticks", "```O(n log n)``` is the running time [0:40]"],
		["cut off in the block", "- A loop:\n  ```python\n  print(i)"],
	];
	it.each(FORMS)("Summarize again in the panel: %s", async (name, example) => {
		haveWhisper((n) => `Sentence number ${n} says that a for loop repeats its body for every item of the sequence, in order.`);
		haveOllama(name.startsWith("cut") ? `### In one sentence\nLoops.\n\n### Key points\n${example}` : reply(example));
		const app = await startPlugin();
		await record(app, true);
		await mine(app);
		const said = sectionBody(app.read(NOTE).replace(/```/g, ""), "Transcript") ?? "";
		const panel = await app.panel();
		await panel.press(new RegExp(`^${t("panel.summarize")}`));
		await until("done", () => !app.plugin.session.isBusy);
		await tick(50);
		const after = app.read(NOTE);
		expect(said.length, "there was a transcript").toBeGreaterThan(100);
		expect(count(after, "\n## Transcript\n"), "Transcript heading").toBe(1);
		expect(after.includes("Sentence number 1"), "the transcript is there").toBe(true);
		expect(after.includes("![["), "the audio embed is there").toBe(true);
		expect(after.includes("MY OWN WORDS"), "my notes are there").toBe(true);
		expect(count(after, "### In one sentence"), "one summary").toBe(1);
	});

	it("the fence on a bullet, and code in the student's own notes, also cut off", async () => {
		let asked = 0;
		haveOllama(() => (asked++, "### Key points\n- A loop [0:20]\n\n```python\nprint(i)"));
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MY OWN WORDS\n\n```js\nlet a;\n```\n\nEND OF MINE" }) } });
		await summarize(app);
		await summarize(app);
		const after = app.read(NOTE);
		expect(asked, "two summaries").toBe(2);
		expect(app.notices()).not.toContain("Nothing to summarize");
		expect(count(after, "\n## Transcript\n"), "Transcript heading").toBe(1);
		expect(after.includes("Bubble sort"), "transcript").toBe(true);
		expect(after.includes("MY OWN WORDS"), "my notes").toBe(true);
		expect(after.includes("END OF MINE"), "my notes to the end").toBe(true);
	});

	it("a second recording after the break", async () => {
		haveWhisper((n) => `Sentence number ${n} says that a for loop repeats its body for every item of the sequence, in order.`);
		haveOllama(reply(FORMS[1]?.[1] ?? ""));
		const app = await startPlugin();
		await record(app, true);
		await mine(app);
		await record(app, false);
		const after = app.read(NOTE);
		expect(count(after, "\n## Transcript\n"), "Transcript heading").toBe(1);
		expect(after.includes("Sentence number 1 "), "first half").toBe(true);
		expect(after.includes("MY OWN WORDS"), "my notes").toBe(true);
	});
});

describe("another lecture's words", () => {
	const world = (): string[] => {
		const asked: string[] = [];
		haveWhisper("BIOLOGY LECTURE: the cell membrane is a bilayer of lipids with proteins in it.");
		haveOllama(({ messages }) => (asked.push(messages[1]?.content ?? ""), `### In one sentence\n${/BIOLOGY/.test(messages[1]?.content ?? "") ? "The cell membrane." : "The French revolution."}`));
		return asked;
	};
	it("import after a recording", async () => {
		const asked = world();
		const app = await startPlugin({ files: { "Inbox/2026-03-01.md": "The French revolution began in 1789. ".repeat(12) } });
		await record(app, true);
		app.open("Inbox/2026-03-01.md");
		await app.command("import-note");
		await app.type("input", "History");
		await app.press(t("import.go"));
		await until("the end", () => app.has("Courses/History/2026-03-01.md") && !app.plugin.session.isBusy && app.stuckNotices().length === 0);
		await tick(100);
		expect(asked).toHaveLength(2);
		expect(asked.at(-1)).not.toContain("BIOLOGY");
		expect(app.read("Courses/History/2026-03-01.md")).not.toContain("cell membrane");
		expect(app.read("Courses/History/History.md")).not.toContain("cell membrane");
	});
	it("Summarize on a typed lecture after a recording; the recording's own note still is", async () => {
		const asked = world();
		const app = await startPlugin({ files: { "Courses/History/2026-03-01.md": lectureOnDisk({ course: "History", date: "2026-03-01", myNotes: "The French revolution began in 1789. ".repeat(12) }) } });
		await record(app, true);
		await summarize(app, "Courses/History/2026-03-01.md");
		expect(section(app.read("Courses/History/2026-03-01.md"), "Summary")).toContain("French");
		await summarize(app, NOTE);
		expect(asked.at(-1)).toContain("BIOLOGY");
	});
	it("an empty note after a recording", async () => {
		const asked = world();
		const app = await startPlugin({ files: { "Courses/History/2026-03-01.md": lectureOnDisk({ course: "History", date: "2026-03-01" }) } });
		await record(app, true);
		await summarize(app, "Courses/History/2026-03-01.md");
		expect(asked, "nothing to ask for").toHaveLength(1);
		expect(app.read("Courses/History/2026-03-01.md")).not.toContain("cell membrane");
	});
});

describe("notes with headings of their own", () => {
	const HEADED = `## Bubble sort\n${long("Bubble sort swaps neighbours.")}\n\n## Merge sort\n${long("Merge sort splits.")}`;
	it.each([
		["with a title first", `# Sorting\n\n${HEADED}`],
		["with a line first", `Lecture by Prof. Lee, room 4.\n\n${HEADED}`],
	])("import, %s", async (_name, text) => {
		const asked: string[] = [];
		haveOllama(({ messages }) => (asked.push(messages[1]?.content ?? ""), "### In one sentence\nWhat was sorted."));
		const app = await startPlugin({ files: { "Inbox/2026-03-02.md": text } });
		app.open("Inbox/2026-03-02.md");
		await app.command("import-note");
		await app.type("input", "Bio");
		await app.press(t("import.go"));
		await until("the end", () => app.has(NOTE) && app.stuckNotices().length === 0 && !app.plugin.session.isBusy);
		await tick(50);
		expect(asked).toHaveLength(1);
		expect(asked[0] ?? "").toContain("Merge sort splits.");
		expect(app.notices()).not.toContain("Import failed");
	});
	it("typed under My notes, with flashcards after it in the note", async () => {
		const asked: string[] = [];
		haveOllama(({ messages }) => (asked.push(messages[1]?.content ?? ""), "### In one sentence\nWhat was sorted."));
		const app = await startPlugin({ files: { [NOTE]: `${lectureOnDisk({ myNotes: `Today: sorting.\n\n${HEADED}` })}\n## Flashcards\n\nQ CARD\n` } });
		await summarize(app);
		expect(asked[0] ?? "").toContain("Merge sort splits.");
		expect(asked[0] ?? "").not.toContain("Q CARD");
		expect(app.read(NOTE)).toContain("## Merge sort");
	});
});

describe("renamed notes", () => {
	it("while recording", async () => {
		haveWhisper("Bubble sort compares neighbours and swaps them whenever they are out of order again and again.");
		haveOllama("### In one sentence\nTwo ways of sorting.");
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(100));
		const to = "Courses/Bio/Lecture 5 Sorting.md";
		await app.app.vault.rename(app.app.vault.getFileByPath(NOTE) as never, to);
		await panel.press(t("panel.stop"));
		await until("done", () => !app.plugin.session.isBusy);
		await tick(50);
		expect(app.has(NOTE), "no note made at the old path").toBe(false);
		expect(app.read(to), "transcript in the note").toContain("Bubble sort compares");
		expect(app.read(to), "summary in the note").toContain("Two ways of sorting.");
	});
	it("while the summary is written", async () => {
		let go: () => void = () => undefined;
		const wait = new Promise<void>((r) => (go = r));
		haveOllama(async () => (await wait, "### In one sentence\nTwo ways of sorting."));
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await tick(20);
		await app.app.vault.rename(app.app.vault.getFileByPath(NOTE) as never, "Courses/Bio/2026-03-02 Sorting.md");
		go();
		await until("end", () => !app.plugin.session.isBusy);
		await tick(20);
		expect(app.has(NOTE), "no note made at the old path").toBe(false);
		expect(app.read("Courses/Bio/2026-03-02 Sorting.md")).toContain("Two ways of sorting.");
	});
	it.each(["Courses/Bio/2026-03-02 Sorting.md", "Courses/Bio/Lecture 5 Sorting.md"])("commands on %s", async (path) => {
		haveOllama("### In one sentence\nTwo ways of sorting.");
		const app = await startPlugin({ files: { [path]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		await summarize(app, path);
		expect(section(app.read(path), "Summary")).toContain("Two ways of sorting.");
		expect(app.notices()).not.toContain("Nothing to summarize");
	});
});

describe("headings of the summary", () => {
	it("recorded, and summarized again in the panel", async () => {
		haveWhisper("Bubble sort compares neighbours and swaps them whenever they are out of order again and again.");
		haveOllama("### In one sentence\nTwo ways of sorting.\n\n### Key points\n- Merge sort is faster [0:20]\n\n### Announcements and deadlines\n- Homework 3 is due on Friday [0:20]");
		const app = await startPlugin({ settings: { noteMode: "per-course-section" } });
		await record(app, true);
		const panel = await app.panel();
		await panel.press(new RegExp(`^${t("panel.summarize")}`));
		await until("done", () => !app.plugin.session.isBusy);
		await tick(50);
		const after = app.read("Courses/Bio/Bio.md");
		expect(count(after, "# In one sentence")).toBe(1);
		expect(count(after, "# Key points")).toBe(1);
		expect(count(after, "Homework 3 is due"), "in the summary and on the TODO list").toBe(2);
	});
	it("default layout, second-level headings from the model", async () => {
		haveOllama("# Sorting\n\n## In one sentence\nTwo ways of sorting.\n\n## Key points\n- Merge sort is faster [4:55]");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(app);
		await summarize(app);
		expect(count(app.read(NOTE), "# In one sentence")).toBe(1);
		expect(app.read(NOTE)).toContain("MINE");
	});
});

describe("what stands in the Summary section already", () => {
	it("an empty answer over a good summary", async () => {
		haveOllama("");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "### In one sentence\nGOOD OLD SUMMARY." }) } });
		await summarize(app);
		expect(app.read(NOTE)).toContain("GOOD OLD SUMMARY.");
		expect(app.notices()).not.toBe("");
	});
	it("an empty answer for the waiting list", async () => {
		haveOllama("");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "_The summary will be written after the transcript._" }) } });
		app.plugin.waiting?.add({ path: NOTE, course: "Bio", date: "2026-03-02", owed: { transcript: false, slides: false, summary: true } });
		await app.command("catch-up-waiting");
		await tick(300);
		expect(app.notices()).not.toContain("is finished");
		expect(app.plugin.waiting?.count).toBe(1);
	});
	it("own words under the placeholder", async () => {
		haveWhisper("A for loop repeats its body for every item of the sequence it is given, in order.");
		haveOllama("### In one sentence\nLoops.");
		page.battery = new FakeBattery(0.3);
		const app = await startPlugin({ settings: { batteryTranscribeAbove: 0 } as never });
		await record(app, true);
		const waiting = section(app.read(NOTE), "Summary");
		await app.write(NOTE, app.read(NOTE).replace(waiting, `${waiting}\n\nMY OWN SUMMARY`));
		page.battery.set(0.9);
		await app.command("catch-up-waiting");
		await until("the list", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(app.read(NOTE)).toContain("Loops.");
		expect(app.read(NOTE)).toContain("MY OWN SUMMARY");
	});
});
