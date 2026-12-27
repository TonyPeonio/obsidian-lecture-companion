// What the student types below a finished summary goes to My notes when the summary is written again.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";

const NOTE = "Courses/Bio/2026-03-02.md";
const COURSE = "Courses/Bio/Bio.md";
/** The last line of the summary; the plugin puts a time behind it. */
const LAST = /^2\. Why is merge sort fast\?.*$/m;
const count = (md: string, what: string): number => md.split(what).length - 1;
/** Every summary is another one, and all of them end with a list. */
function model(last = "### Questions to review\n1. What is bubble sort, Q#?\n2. Why is merge sort fast?"): void {
	let n = 0;
	haveOllama(() => (n++, `### In one sentence\nSUMMARY ${n}.\n\n### Key points\n- Merge sort is faster [4:55]\n\n${last.replace("#", String(n))}`));
}
async function summarize(app: AppUnderTest, note = NOTE): Promise<string> {
	(app as unknown as { app: { workspace: { activeEditor: unknown } } }).app.workspace.activeEditor = undefined;
	app.open(note);
	await app.command("summarize-lecture-note");
	await until("the end", () => !app.plugin.session.isBusy && app.stuckNotices().length === 0);
	await tick(60);
	return app.read(note);
}
const start = (note = ""): Promise<AppUnderTest> => startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: note }) } });

describe("words typed below a summary", () => {
	it.each([
		["a paragraph", "\nMY WORDS: chapters 1 to 4 only.\n"],
		["a paragraph right below the last question", "MY WORDS: chapters 1 to 4 only.\n"],
		["a question of one's own", "3. MY WORDS, will heap sort be asked?\n"],
		["a heading with a list and times", "\n### MY WORDS\n\n- see [2:30]\n- and the book\n"],
		["a task", "\n- [ ] MY WORDS: ask in the exercise\n"],
	])("%s", async (_what, typed) => {
		model();
		const app = await start("BEFORE.");
		await summarize(app);
		await app.write(NOTE, app.read(NOTE).replace(LAST, (line) => `${line}\n${typed.replace(/\n$/, "")}`));
		const again = await summarize(app);
		expect(section(again, "Summary")).toContain("SUMMARY 2.");
		expect(section(again, "Summary")).not.toContain("MY WORDS");
		expect(section(again, "My notes")).toBe(`BEFORE.\n\n${typed.trim()}`);
		// Once more: nothing is added again.
		const third = await summarize(app);
		expect(count(third, "MY WORDS")).toBe(1);
		expect(section(third, "Summary")).toContain("SUMMARY 3.");
	});

	it("nothing typed: My notes stay as they are, also when a line above is corrected", async () => {
		model();
		const app = await start();
		await summarize(app);
		await app.write(NOTE, app.read(NOTE).replace("Merge sort is faster", "Merge sort is much faster"));
		expect(section(await summarize(app), "My notes")).toBe("");
	});

	it("below action items, of which the last is ticked", async () => {
		model("### Action items\n- [ ] Ada sends the slides [1:10]\n- [ ] Sam books a room [2:30]");
		const app = await start();
		await summarize(app);
		await app.write(NOTE, app.read(NOTE).replace(/^- \[ \] (Sam books a room.*)$/m, "- [x] $1\n\nMY WORDS"));
		expect(section(app.read(NOTE), "Summary")).toMatch(/- \[x\] Sam books a room.*\n\nMY WORDS$/);
		expect(section(await summarize(app), "My notes")).toBe("MY WORDS");
	});

	it("after a restart and a new name of the note", async () => {
		model();
		const first = await start();
		await summarize(first);
		const to = "Courses/Bio/2026-03-02 Sorting.md";
		const vault = first.app as unknown as { vault: { config: Record<string, unknown>; getAbstractFileByPath(p: string): unknown }; fileManager: { renameFile(f: unknown, to: string): Promise<void> }; localStorage: Map<string, unknown> };
		vault.vault.config.alwaysUpdateLinks = true;
		await vault.fileManager.renameFile(vault.vault.getAbstractFileByPath(NOTE), to);
		await tick(20);
		const kept = [...vault.localStorage];
		const files = Object.fromEntries(first.paths().filter((p) => p.endsWith(".md")).map((p) => [p, first.read(p)]));
		files[to] = (files[to] ?? "").replace(LAST, (line) => `${line}\n\nMY WORDS`);
		const app = await startPlugin({ files, before: (a) => kept.forEach(([k, v]) => (a as unknown as { localStorage: Map<string, unknown> }).localStorage.set(k, v)) });
		expect(section(await summarize(app, to), "My notes")).toBe("MY WORDS");
	});

	it("one note per course: the end of the day is below the summary", async () => {
		model();
		const app = await startPlugin({ settings: { noteMode: "per-course-section" }, files: { [COURSE]: `## 2026-03-02\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n` } });
		await summarize(app, COURSE);
		await app.write(COURSE, `${app.read(COURSE).split("\n## TODO")[0]?.trimEnd()}\n\nMY WORDS on the day.\n`);
		const again = await summarize(app, COURSE);
		expect(again).toContain("SUMMARY 2.");
		expect(again).not.toContain("SUMMARY 1.");
		expect(again).toContain("### My notes\n\nMY WORDS on the day.");
		expect(count(await summarize(app, COURSE), "MY WORDS")).toBe(1);
	});
});
