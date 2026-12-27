// What stands under Summary: the student's words are kept, the plugin's own earlier summary gives way.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, page, FakeBattery, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, requestsTo, speech } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

type Any = any;
const NOTE = "Courses/Bio/2026-03-02.md";
const LINE = "_No summary yet._";
const count = (md: string, what: string): number => md.split(what).length - 1;
const hears = (): void => haveWhisper((n: number) => `Sentence number ${n} says that a for loop repeats its body for every item of the sequence, in order.`);

async function summarize(app: AppUnderTest, note = NOTE): Promise<void> {
	app.open(note);
	await app.command("summarize-lecture-note");
	await until("end", () => !app.plugin.session.isBusy);
	await tick(30);
}
async function record(app: AppUnderTest, inClass?: (md: string) => string, note = NOTE): Promise<void> {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	const again = app.plugin.session.status === "done";
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	if (again) expect(app.read(note)).toContain("Sentence number");
	machine.recorder?.hear(speech(100));
	await tick(50);
	if (inClass) {
		const typed = inClass(app.read(note));
		expect(typed).not.toBe(app.read(note));
		await app.write(note, typed);
	}
	await panel.press(t("panel.stop"));
	await until("done", () => !app.plugin.session.isBusy);
	await tick(50);
}
/** Obsidian is closed and started again: the same files, the same storage of this device. */
async function restarted(app: AppUnderTest, settings: Any = {}): Promise<AppUnderTest> {
	const store = [...(app.app as Any).localStorage] as [string, string][];
	const files = Object.fromEntries(app.paths().filter((p: string) => p.endsWith(".md")).map((p: string) => [p, app.read(p)]));
	return startPlugin({ files, settings, before: (next: Any) => store.forEach(([k, v]) => next.localStorage.set(k, v)) });
}

const OWN: [string, string][] = [
	["a heading", "### Exam hints\n\n- MY WORDS chapter 3 comes in the exam"],
	["a time", "MY WORDS he explains the exam at [12:30]"],
	["a bigger heading", "# MY WORDS on loops\n\ntext of mine"],
	["neither", "MY WORDS and no more"],
];

describe("own words in place of the line", () => {
	it.each(OWN)("typed in class with %s, summary at Stop", async (_n, words) => {
		hears();
		haveOllama("### In one sentence\nLoops.");
		const app = await startPlugin();
		await record(app, (md) => md.replace(LINE, words));
		expect(section(app.read(NOTE), "Summary")).toContain("Loops.");
		expect(count(app.read(NOTE), "MY WORDS")).toBe(1);
		// Again by hand: nothing is copied twice, and the summary is not taken for the student's.
		await summarize(app);
		expect(count(app.read(NOTE), "MY WORDS")).toBe(1);
		expect(count(app.read(NOTE), "Loops.")).toBe(1);
	});
	it.each(OWN)("typed in class with %s, summary by the waiting list", async (_n, words) => {
		hears();
		haveOllama("### In one sentence\nLoops.");
		const battery = new FakeBattery(0.3);
		page.battery = battery;
		const app = await startPlugin({ settings: { batteryTranscribeAbove: 0 } as Any });
		await record(app, (md) => md.replace(LINE, words));
		battery.set(0.9);
		await app.command("catch-up-waiting");
		await until("the list", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(section(app.read(NOTE), "Summary")).toContain("Loops.");
		expect(count(app.read(NOTE), "MY WORDS")).toBe(1);
	});
	it("the note was given a title before the summary came", async () => {
		hears();
		haveOllama("### In one sentence\nLoops.");
		const battery = new FakeBattery(0.3);
		page.battery = battery;
		const app = await startPlugin({ settings: { batteryTranscribeAbove: 0 } as Any });
		await record(app, (md) => md.replace(LINE, OWN[0]![1]));
		const to = "Courses/Bio/2026-03-02 Loops.md";
		(app.app as Any).vault.config.alwaysUpdateLinks = true;
		await (app.app as Any).fileManager.renameFile((app.app as Any).vault.getAbstractFileByPath(NOTE), to);
		await tick(20);
		battery.set(0.9);
		await app.command("catch-up-waiting");
		await until("the list", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(section(app.read(to), "Summary")).toContain("Loops.");
		expect(count(app.read(to), "MY WORDS")).toBe(1);
	});
	it.each(OWN)("typed after class with %s over \"will be written\", Obsidian started again before the summary", async (_n, words) => {
		hears();
		haveOllama("### In one sentence\nLoops.");
		page.battery = new FakeBattery(0.3);
		const before = await startPlugin({ settings: { batteryTranscribeAbove: 0 } as Any });
		await record(before);
		const line = /^_The summary will be written .*_$/m;
		expect(before.read(NOTE)).toMatch(line);
		await before.write(NOTE, before.read(NOTE).replace(line, words));
		const app = await restarted(before, { batteryTranscribeAbove: 0 });
		page.battery = new FakeBattery(0.9);
		await app.command("catch-up-waiting");
		await until("the list", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(section(app.read(NOTE), "Summary")).toContain("Loops.");
		expect(count(app.read(NOTE), "MY WORDS")).toBe(1);
	});
});

const PLAIN = (n: number): string => `SUMMARY ${n}: the lecture explains for loops and how they repeat a body of statements for every item.\n\nThen it compares them to while loops.`;

describe("a summary without headings and times", () => {
	it("before and after a break, only Record and Stop", async () => {
		hears();
		let n = 0;
		haveOllama(() => PLAIN(++n));
		const app = await startPlugin({ settings: { summaryInstructions: "Write two short paragraphs without headings." } as Any });
		await record(app);
		expect(section(app.read(NOTE), "Summary")).toContain(PLAIN(1));
		await record(app);
		expect(section(app.read(NOTE), "Summary")).toContain(PLAIN(2));
		expect(app.read(NOTE)).not.toContain("SUMMARY 1");
	});
	it("summarized again after Obsidian was started again", async () => {
		let n = 0;
		haveOllama(() => PLAIN(++n));
		const first = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(first);
		const app = await restarted(first);
		await summarize(app);
		expect(section(app.read(NOTE), "Summary")).toContain(PLAIN(2));
		expect(section(app.read(NOTE), "My notes")).toBe("MINE");
	});
	it("typed notes only, three times: the model does not read its own summary as the student's notes", async () => {
		let n = 0;
		haveOllama(() => PLAIN(++n));
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ myNotes: LONG_TRANSCRIPT }) } });
		for (let i = 0; i < 3; i++) await summarize(app);
		const asked = requestsTo("/api/chat").map((r: Any) => r.body as string);
		expect(asked.map((b) => /SUMMARY \d/.test(b))).toEqual([false, false, false]);
		expect(section(app.read(NOTE), "My notes")).toBe(LONG_TRANSCRIPT);
	});
	it("the line of 0.13.6 and earlier for an empty answer", async () => {
		haveOllama("### In one sentence\nLoops.");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "_The model returned an empty summary._", myNotes: "MINE" }) } });
		await summarize(app);
		expect(section(app.read(NOTE), "My notes")).toBe("MINE");
		expect(app.read(NOTE)).not.toContain("empty summary");
	});
	it("words of the student's in place of a summary they deleted are kept", async () => {
		let n = 0;
		haveOllama(() => PLAIN(++n));
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(app);
		await app.write(NOTE, app.read(NOTE).replace(section(app.read(NOTE), "Summary"), "MY WORDS on this"));
		await summarize(app);
		expect(section(app.read(NOTE), "My notes")).toBe("MINE\n\nMY WORDS on this");
	});
	it("one note per course: twice, one summary and nothing in My notes", async () => {
		let n = 0;
		haveOllama(() => PLAIN(++n));
		const P = "Courses/Bio/Bio.md";
		const app = await startPlugin({ settings: { noteMode: "per-course-section" } as Any, files: { [P]: `## 2026-03-02\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n` } });
		await summarize(app, P);
		await summarize(app, P);
		expect(app.read(P)).toContain("SUMMARY 2");
		expect(app.read(P)).not.toContain("SUMMARY 1");
		expect(app.read(P)).not.toContain("My notes");
	});
	it("control: with headings nothing is copied", async () => {
		let n = 0;
		haveOllama(() => `### Key points\n- SUMMARY ${++n} [1:10]`);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(app);
		await summarize(app);
		expect(section(app.read(NOTE), "My notes")).toBe("MINE");
	});
});

describe("one note per course, a summary written by 0.13.6 or earlier", () => {
	const P = "Courses/Bio/Bio.md";
	const NEW = "### In one sentence\nNEW SENTENCE.\n\n### Key points\n- A loop [1:10]";
	const OLD = "### In one sentence\nOLD SENTENCE.\n\n### Key points\n- OLD POINT [00:20]\n\n### Terms and definitions\n- **OLD TERM** — x [00:20]\n\n### Worked examples and formulas\n- OLD EXAMPLE [00:20]\n\n### Announcements and deadlines\n- OLD DEADLINE on Friday [01:10]\n\n### Questions from class\n- OLD ASKED → x [01:10]\n\n### Questions to review\n1. OLD QUESTION?";
	const note = (after: string, summary = OLD, before = ""): string => `## 2026-02-23\n\n### Summary\n\n### In one sentence\nOTHER DAY.\n\n### Key points\n- OTHER DAY too\n\n## 2026-03-02\n\n${before}### Slides\n\n_No slides yet._\n\n### Summary\n\n${summary}\n\n${after}## TODO\n\n- [ ] MY TASK\n`;
	const run = async (md: string, times = 1): Promise<string> => {
		haveOllama(NEW);
		const app = await startPlugin({ settings: { noteMode: "per-course-section" } as Any, files: { [P]: md } });
		(app as Any).app.workspace.activeEditor = undefined;
		for (let i = 0; i < times; i++) await summarize(app, P);
		return app.read(P);
	};
	it("is replaced as a whole", async () => {
		const md = await run(note(`### Transcript\n\n${LONG_TRANSCRIPT}\n\n### My notes\n\nMINE\n\n`));
		expect(md).toContain("NEW SENTENCE.");
		expect(md.match(/OLD [A-Z]+/g) ?? []).toEqual([]);
		expect(count(md, "OTHER DAY")).toBe(2);
		expect(md).toContain("MINE");
		expect(md).toContain("MY TASK");
	});
	it("what the student wrote below it stays, also below a heading of their own", async () => {
		const md = await run(note(`### Exam hints\n\n- MY HINT\n\n### Key points\n- MY OWN POINTS\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n### Flashcards\n\nCARD::KEEP\n\n`));
		expect(md.match(/OLD [A-Z]+/g) ?? []).toEqual([]);
		expect(md).toContain("MY HINT");
		expect(md).toContain("MY OWN POINTS");
		expect(md).toContain("CARD::KEEP");
	});
	it("the line \"will be written\" does not take the old summary away before there is a new one", async () => {
		hears();
		haveOllama(NEW);
		const battery = new FakeBattery(0.3);
		page.battery = battery;
		const app = await startPlugin({ settings: { noteMode: "per-course-section", batteryTranscribeAbove: 0 } as Any, files: { [P]: note(`### Transcript\n\n${LONG_TRANSCRIPT}\n\n`) } });
		await record(app, undefined, P);
		expect(app.read(P)).toContain("OLD QUESTION");
		battery.set(0.9);
		await app.command("catch-up-waiting");
		await until("the list", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(app.read(P)).toContain("NEW SENTENCE.");
		expect(app.read(P).match(/OLD [A-Z]+/g) ?? []).toEqual([]);
		expect(count(app.read(P), "OTHER DAY")).toBe(2);
	});
	it("control: today's own summary in a date section is replaced, and twice is as once", async () => {
		const today = OLD.replace(/^### /gm, "#### ");
		const md = await run(note(`### Transcript\n\n${LONG_TRANSCRIPT}\n\n### My notes\n\nMINE\n\n`, today), 2);
		expect(md.match(/OLD [A-Z]+/g) ?? []).toEqual([]);
		expect(count(md, "NEW SENTENCE.")).toBe(1);
	});
});
