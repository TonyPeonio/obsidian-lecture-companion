// The next start finds a lecture that was cut off, and its note cannot be written: OneDrive or a virus scanner has it
// open, the disk is still full, the drive is away. Nothing may be forgotten then, and nothing thrown away.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MANIFEST, startPlugin, tick, until, AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { advance, clock, hear, record } from "./lecture-clock";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";
type Any = any;

const NOTE = "Courses/Bio/2026-03-02.md", COURSE = "Courses/Bio/Bio.md";
const LIST = "lecture-companion-waiting-lectures", JOURNAL = "lecture-companion-open-recording";
const SEMESTER = "## 2026-02-23\n\n### Transcript\n\n**[0:00]** Last week we looked at cells.\n\n### My notes\n\nask about mitosis\n\n## TODO\n\n- [ ] essay\n";
const LONG = "says that a for loop repeats its body for every item of the sequence, in order, and that the loop variable holds the last item when it has ended.";
const CUT = /The recording of Bio 2026-03-02 was cut off/g;
const flat: Any = { slideMatching: "off", summarizeOnStop: false };
const perCourse: Any = { ...flat, noteMode: "per-course-section" };
const local = (app: AppUnderTest, key: string): Any => (app.app as Any).loadLocalStorage(key);
const kept = (app: AppUnderTest): [string, string][] => [...(app.app as Any).localStorage] as [string, string][];
const files = (app: AppUnderTest): Record<string, string> => Object.fromEntries(app.paths().map((p) => [p, app.read(p)]));
const copies = (): string[] => [...machine.copies.keys()].filter((p) => p.includes("unfinished-note"));
const text = (app: AppUnderTest): string => section(app.read(NOTE), "Transcript");

/** 100 s are transcribed and in the note. */
async function recording(settings: Any = flat, f: Record<string, string> = {}): Promise<{ app: AppUnderTest; session: Any }> {
	haveOllama("### In one sentence\nLoops repeat.");
	haveWhisper((n) => `Sentence number ${n} ${LONG}`);
	const app = await startPlugin({ settings, files: f });
	const session = app.plugin.session as Any;
	await session.start("Bio", "2026-03-02");
	machine.recorder?.hear(speech(100));
	await until("the first sentences", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
	await session.flushPartial();
	return { app, session };
}
/** Another program has the note open: writing it fails while `held.is`, and nothing in it is changed. */
function hold(a: Any, path: string): { is: boolean; refused: number } {
	const held = { is: true, refused: 0 };
	const real = a.vault.process.bind(a.vault);
	a.vault.process = async (file: Any, change: Any) => {
		if (!held.is || file.path !== path) return real(file, change);
		held.refused++;
		throw Object.assign(new Error("EBUSY: resource busy or locked, open"), { code: "EBUSY" });
	};
	return held;
}
/** The window is gone, and Obsidian starts again. */
async function next(from: { files: Record<string, string>; local: [string, string][] }, settings: Any, before?: (a: Any) => void): Promise<AppUnderTest> {
	machine.audio = 160;
	haveWhisper((n) => `Again number ${n} ${LONG}`);
	return startPlugin({ settings, files: from.files, before: (a: Any) => (from.local.forEach(([k, v]) => a.localStorage.set(k, v)), before?.(a)) });
}
/** From here on the clock is the test's. */
const now = (): void => clock(new Date().toISOString());
const disk = (app: AppUnderTest) => ({ files: files(app), local: kept(app) });
async function finished(app: AppUnderTest): Promise<void> {
	await (app.plugin as Any).waiting.run();
	await until("the list", () => (local(app, LIST) ?? []).length === 0);
	await tick(50);
}
/** The student types while the note is held, and the computer goes off: the words are in the journal only. */
async function crash(): Promise<ReturnType<typeof disk>> {
	const { app, session } = await recording();
	hold(app.app, NOTE);
	session.note("this proof is on the exam");
	await tick(20);
	expect(app.read(NOTE)).not.toContain("on the exam");
	expect(local(app, JOURNAL).typed).toHaveLength(1);
	app.clearNotices();
	return disk(app);
}
/** The window is gone in the middle of a write of the course note. */
async function emptied(): Promise<ReturnType<typeof disk>> {
	const { app, session } = await recording(perCourse, { [COURSE]: SEMESTER });
	machine.recorder?.hear(speech(20));
	await until("more", () => session.pipeline.lagSec === 0);
	const vault = app.app.vault as Any;
	let cut = false;
	vault.process = async (file: Any, change: (md: string) => string) => {
		const before = await vault.read(file);
		if (cut || change(before) === before) return cut ? new Promise(() => undefined) : before;
		cut = true;
		vault.adapter.put(file.path, "");
		return new Promise(() => undefined);
	};
	void session.flushPartial();
	await until("the cut", () => cut);
	expect([app.read(COURSE), copies().length]).toEqual(["", 1]);
	app.clearNotices();
	return disk(app);
}

afterEach(() => vi.useRealTimers());

describe("the note is held when a lecture that was cut off is to be finished", () => {
	it("for a moment: it is finished a little later, and said once", async () => {
		const from = await crash();
		now();
		let held = { is: true, refused: 0 };
		const two = await next(from, flat, (a) => (held = hold(a, NOTE)));
		await advance(1);
		expect(held.refused).toBeGreaterThan(0);
		expect(two.notices()).not.toMatch(CUT);
		expect(local(two, JOURNAL)).not.toBeNull();
		held.is = false;
		for (let i = 0; i < 30; i++) await advance(1);
		expect(two.notices().match(CUT)).toHaveLength(1);
		expect(text(two)).toContain("this proof is on the exam");
		expect(text(two)).toContain("Again number 0");
		expect(text(two)).not.toMatch(/_Recording|Not transcribed/);
		expect([local(two, JOURNAL), local(two, LIST) ?? []]).toEqual([null, []]);
	});

	it("for long: the student is told once where the recording is and what they typed, other lectures go on, and it is finished when the note is free", async () => {
		const from = await crash();
		now();
		const other = "Courses/Chem/2026-03-01.md";
		from.files[other] = "---\ncourse: Chem\ndate: 2026-03-01\n---\n\n## Transcript\n\n![[c.webm]]\n\n**[0:00]** ⚠ Not transcribed (0:00–end)\n";
		from.files["Courses/Chem/attachments/c.webm"] = "sound";
		from.local.push([LIST, JSON.stringify([{ path: other, course: "Chem", date: "2026-03-01", owed: { transcript: true, slides: false, summary: false }, attempts: 0, addedAt: 0 }])]);
		let held = { is: true, refused: 0 };
		const two = await next(from, flat, (a) => (held = hold(a, NOTE)));
		for (let i = 0; i < 90; i++) await advance(5);
		const told = two.notices().match(/Its audio is in Courses\/Bio\/[^;]+\.webm; the note Courses\/Bio\/2026-03-02\.md could not be written\. The notes you typed during it: \[1:40\] this proof is on the exam\./g);
		expect(told).toHaveLength(1);
		expect(two.read(other)).toContain("Again number 0");
		expect(local(two, JOURNAL)).not.toBeNull();
		held.is = false;
		for (let i = 0; i < 60; i++) await advance(2);
		expect(text(two)).toContain("this proof is on the exam");
		expect(text(two)).toMatch(/Again number \d/);
		expect(text(two)).not.toMatch(/_Recording|Not transcribed/);
		expect(local(two, JOURNAL)).toBeNull();
	});

	it("when Record is pressed for the next lecture: that one begins, and the student is told where the other one is", async () => {
		const from = await crash();
		from.local = from.local.map(([k, v]) => [k, k === JOURNAL ? JSON.stringify({ ...JSON.parse(v), closingAt: Date.now() }) : v]);
		const two = await next(from, flat, (a) => hold(a, NOTE));
		const session = two.plugin.session as Any;
		await session.start("Chem", "2026-03-02");
		expect(session.status).toBe("recording");
		expect(two.notices()).toContain("the note Courses/Bio/2026-03-02.md could not be written. The notes you typed during it: [1:40] this proof is on the exam.");
		machine.recorder?.hear(speech(60));
		await until("words", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
		expect(local(two, JOURNAL)).toMatchObject({ course: "Chem" });
		await session.stop();
		await until("done", () => session.status === "done");
		expect(two.read("Courses/Chem/2026-03-02.md")).toContain("Again number 0");
	});

	it("the disk fills up during the lecture, and is still full at the next start", async () => {
		const { app, session } = await recording();
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		machine.copyError = "ENOSPC: no space left on device, write";
		session.note("this proof is on the exam");
		await tick(20);
		const before = app.read(NOTE);
		app.unload();
		await until("the end", () => session.status === "error");
		expect(app.read(NOTE)).toBe(before);
		const from = disk(app);
		from.local = from.local.map(([k, v]) => [k, k === JOURNAL ? JSON.stringify({ ...JSON.parse(v), closingAt: Date.now() - 3_600_000 }) : v]);
		app.clearNotices();
		const two = await next(from, flat);
		await tick(50);
		expect(two.read(NOTE)).toBe(before);
		const three = await next(disk(two), flat, () => (machine.copyError = ""));
		await finished(three);
		expect(text(three)).toContain("this proof is on the exam");
		expect(text(three)).toContain("Again number 0");
		expect(text(three)).not.toMatch(/_Recording|Not transcribed/);
	});
});

describe("a course note that a crash has emptied is held at the next start", () => {
	it("its text comes back when it is free, with the lecture in it", async () => {
		const from = await emptied();
		now();
		let held = { is: true, refused: 0 };
		const two = await next(from, perCourse, (a) => (held = hold(a, COURSE)));
		for (let i = 0; i < 8; i++) await advance(1);
		expect([two.read(COURSE), copies().length]).toEqual(["", 1]);
		held.is = false;
		for (let i = 0; i < 30; i++) await advance(1);
		expect(two.read(COURSE).startsWith(SEMESTER.slice(0, 80))).toBe(true);
		expect(two.read(COURSE)).toContain("ask about mitosis");
		expect(two.read(COURSE)).toContain("- [ ] essay");
		expect(two.read(COURSE)).toContain("Sentence number 0");
		expect(two.read(COURSE)).toContain("Again number 0");
		expect(two.read(COURSE).match(/^## 2026-03-02$/gm)).toHaveLength(1);
		expect(copies()).toEqual([]);
	});

	it("held for long, the student is told not to write into it; what they write all the same stays, and so does the text", async () => {
		const from = await emptied();
		now();
		const two = await next(from, perCourse, (a) => hold(a, COURSE));
		for (let i = 0; i < 60; i++) await advance(5);
		expect(two.notices().match(/The text of Courses\/Bio\/Bio\.md is safe, but it could not be put back into the note yet: EBUSY/g)).toHaveLength(1);
		(two.app.vault as Any).adapter.put(COURSE, "ask for the slides\n");
		const three = await next(disk(two), perCourse);
		for (let i = 0; i < 30; i++) await advance(1);
		for (const words of ["ask about mitosis", "- [ ] essay", "Sentence number 0", "ask for the slides"]) expect(three.read(COURSE)).toContain(words);
		expect(copies()).toEqual([]);
	});

	it("whatever writes into it first: the conventions in AGENT.md do not take the place of the student's rules", async () => {
		const app = await startPlugin({ files: { "AGENT.md": "# How I work\n\nmy own rules\n" }, settings: { agentBridge: false } as Any });
		const vault = app.app.vault as Any;
		vault.process = async (file: Any, change: Any) => (change(app.read(file.path)), vault.adapter.put(file.path, ""), new Promise(() => undefined));
		void app.plugin.syncAgentConventions(true);
		await tick();
		const two = await startPlugin({ files: { "AGENT.md": app.read("AGENT.md") }, settings: { agentBridge: true } as Any });
		await tick(50);
		expect(two.read("AGENT.md")).toContain("my own rules");
		expect(two.read("AGENT.md").match(/lecture-companion:start/g)).toHaveLength(1);
		expect(copies()).toEqual([]);
	});
});

describe("properties of a note", () => {
	const LECTURE = "---\ncourse: Bio\ndate: 2026-03-02\n---\n\n# Bio\n\n## My notes\n\nask about mitosis\n\n## Transcript\n\n**[0:00]** Cells.\n";

	it("Obsidian is closed while a course is renamed: it waits for the note, and one that was cut off is whole again", async () => {
		const app = await startPlugin({ files: { [NOTE]: LECTURE, [COURSE]: "# Bio\n" }, settings: { noteMode: "per-lecture" } as Any });
		const manager = app.app.fileManager as Any;
		const real = manager.processFrontMatter.bind(manager);
		let cut = "";
		manager.processFrontMatter = async (file: Any, change: Any) => {
			if (!app.read(file.path).includes("ask about mitosis")) return real(file, change);
			cut = file.path;
			change({ course: "Bio" }); // Obsidian asks for the change, and then empties the file.
			(app.app.vault as Any).adapter.put(file.path, "");
			return new Promise(() => undefined);
		};
		void app.plugin.renameCourse("Bio", "Biology").catch(() => undefined);
		await until("the write", () => cut !== "");
		const tasks: Promise<unknown>[] = [];
		(app.app.workspace as Any).trigger("quit", { addPromise: (p: Promise<unknown>) => tasks.push(p) });
		expect(tasks).toHaveLength(1);
		const two = await startPlugin({ files: files(app), settings: { noteMode: "per-lecture" } as Any });
		expect(two.read(cut)).toBe(LECTURE);
		expect(copies()).toEqual([]);
	});
});

describe("what the next start makes of the note", () => {
	it("the window is gone in the middle of the last write after Stop: the note is whole, and its last paragraph is not written twice", async () => {
		const { app, session } = await recording();
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		const vault = app.app.vault as Any;
		const process = vault.process.bind(vault);
		let then: (ReturnType<typeof disk> & { copies: Map<string, string> }) | undefined;
		vault.process = async (file: Any, change: (s: string) => string) => {
			const now = app.read(NOTE);
			if (file.path === NOTE && !then && change(now) !== now) then = { files: { ...files(app), [NOTE]: "" }, local: kept(app), copies: new Map(machine.copies) };
			return process(file, change);
		};
		await session.stop();
		await until("done", () => session.status === "done");
		const whole = text(app);
		if (!then) throw new Error("no last write");
		expect(then.local.map(([k]) => k)).toContain(JOURNAL);
		machine.copies = then.copies;
		const two = await next(then, flat);
		await finished(two);
		expect(text(two)).toBe(whole);
	});

	it("a picture that the student put under the last paragraph is no other recording: one line for what is missing, and it is filled", async () => {
		const { app } = await recording();
		const from = disk(app);
		from.files[NOTE] = from.files[NOTE].replace(/(_Recording…[^\n]*_)/, "![[Pasted image 20260302.png]]\nthe board\n\n$1");
		const two = await next(from, flat);
		expect(text(two).match(/Not transcribed/g)).toHaveLength(1);
		await finished(two);
		expect(text(two)).toContain("Again number 0");
		expect(text(two)).toContain("![[Pasted image 20260302.png]]\nthe board");
		expect(text(two)).not.toContain("Not transcribed");
	});

	it("a version of the note from the first of two recordings came back: nothing of the second one is missing without a word", async () => {
		const { app, session } = await recording();
		const older = app.read(NOTE);
		await session.stop();
		await until("done", () => session.status === "done");
		await session.start("Bio", "2026-03-02");
		machine.recorder?.hear(speech(160));
		await until("sentences", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
		await session.flushPartial();
		const from = disk(app);
		from.files[NOTE] = older;
		const two = await next(from, flat);
		const [, first, second] = text(two).split(/!\[\[Bio [^\]]*\.webm\]\]/);
		expect(first).toContain("Not transcribed (1:40–end)");
		expect(second).toContain("Not transcribed (0:00–end)");
		expect(text(two)).not.toContain("_Recording");
	});

	it("no audio is kept, and Obsidian is closed after Stop while the end is still to be transcribed: the next start says that it is lost", async () => {
		const settings = { slideMatching: "off", keepAudio: false };
		const { app, session } = await recording(settings);
		answer(/\/inference$/, () => new Promise<never>(() => undefined));
		machine.recorder?.hear(speech(300));
		await tick(50);
		void session.stop();
		await until("finishing", () => session.status === "finishing");
		app.unload();
		await until("done", () => session.status === "done");
		expect(text(app)).toMatch(/Not transcribed/);
		app.clearNotices();
		const two = await next(disk(app), settings);
		await tick(50);
		expect(two.notices()).toContain("was cut off before it was stopped. The transcript written so far is in the note; no audio was saved.");
		const three = await next(disk(two), settings);
		three.clearNotices();
		await tick(50);
		expect(three.notices()).not.toContain("cut off");
	});
});

describe("two that know the same memory", () => {
	it("the plugin is updated while it records, and Record is pressed before the old version has saved: the new recording stays remembered", async () => {
		clock();
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper((n) => `Sentence number ${n} ${LONG}`);
		const one = await startPlugin({ settings: flat });
		await record(one, await one.panel());
		await hear(60);
		const mic = machine.recorder as Any;
		const end = mic.stop.bind(mic);
		mic.stop = () => new Promise<void>((r) => setTimeout(() => void end().then(r), 3000));
		one.unload();
		const { default: Plugin } = await import("../src/main");
		const plugin = new (Plugin as Any)(one.app, MANIFEST);
		await plugin.onload();
		await tick(50);
		const two = new AppUnderTest(one.app, plugin);
		await record(two, await two.panel());
		await hear(90);
		expect(two.plugin.session.status).toBe("recording");
		expect(local(two, JOURNAL)).toMatchObject({ notePath: NOTE });
		expect(local(two, JOURNAL).closingAt).toBeUndefined();
		two.unload();
	});

	it("a computer that was set up as a copy of this one does not take over what this one records", async () => {
		const { app } = await recording();
		const [f, l] = [files(app), kept(app)];
		now();
		const remembered = [...machine.copies];
		app.clearNotices();
		machine.mark = "another-computer";
		const copied = l.filter(([k]) => k === "lecture-companion-device").map(([k, v]): [string, string] => [k, JSON.stringify({ ...JSON.parse(v), at: 1000 })]);
		const other = await startPlugin({ settings: flat, files: f, lag: true, before: (a: Any) => copied.forEach(([k, v]) => a.localStorage.set(k, v)) });
		await advance(5);
		expect(other.notices()).not.toContain("cut off");
		expect(other.read(NOTE)).toBe(f[NOTE]);
		for (const [path, value] of remembered) expect(machine.copies.get(path)).toBe(value);
	});
});

/** Every write that `which` picks out empties the note and fails, `failures` times. */
function emptying(app: AppUnderTest, failures: number, which: (path: string, after: string) => boolean): { left: number; whole: string } {
	const vault = app.app.vault as Any;
	const real = vault.process.bind(vault);
	const state = { left: failures, whole: "" };
	vault.process = async (file: Any, change: Any) => {
		const before = app.read(file.path);
		const after = change(before);
		if (state.left <= 0 || after === before || (state.left === failures ? !which(file.path, after) : before !== "")) return real(file, change);
		if (state.left-- === failures) state.whole = before;
		vault.adapter.put(file.path, "");
		throw new Error("ENOSPC: no space left on device, write");
	};
	return state;
}

describe("a write fails while Obsidian goes on running", () => {
	it.each([[4], [90]])("and leaves the course note empty for %i tries: its text comes back by itself, and the student is told when that takes long", async (failures) => {
		clock();
		haveOllama("### In one sentence\nLoops repeat.\n\n### Announcements and deadlines\n- Sheet 4 is due on Friday. [0:10]\n");
		haveWhisper((n) => `Sentence number ${n} ${LONG}`);
		const app = await startPlugin({ files: { [COURSE]: "## TODO\n\n- [ ] hand in sheet 3\n- [x] read chapter 1\n" }, settings: { slideMatching: "off" } as Any });
		await record(app, await app.panel());
		await hear(120);
		const state = emptying(app, failures, (path, after) => path === COURSE && after.includes("Sheet 4"));
		void (app.plugin.session as Any).stop();
		for (let i = 0; i < 30; i++) await advance(1);
		expect(app.read(COURSE) === "").toBe(failures > 4);
		for (let i = 0; i < 200; i++) await advance(60);
		expect(state.whole).toContain("hand in sheet 3");
		expect(app.read(COURSE)).toContain(state.whole.trimEnd());
		expect(app.notices().match(/The text of Courses\/Bio\/Bio\.md is safe, but/g) ?? []).toHaveLength(failures > 4 ? 1 : 0);
		expect(copies()).toEqual([]);
	});

	it("Stop could not write the note: the end of the lecture is missing with a line that says so, whatever the student did to the note", async () => {
		const { app, session } = await recording();
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		hold(app.app, NOTE);
		await session.stop().catch(() => undefined);
		expect(session.status).toBe("error");
		expect(local(app, JOURNAL).lastWrite).toBeUndefined();
		app.unload();
		await app.write(NOTE, app.read(NOTE).replace(/_Recording… \(written up to 1:40\)_\n?/, ""));
		const from = disk(app);
		from.local = from.local.map(([k, v]) => [k, k === JOURNAL ? JSON.stringify({ ...JSON.parse(v), closingAt: Date.now() - 3_600_000 }) : v]);
		const two = await next(from, flat);
		await finished(two);
		expect(text(two)).toMatch(/Again number/);
	});

	it("Stop could not write the note: the lecture is finished by itself when that works again, with what was typed and its summary", async () => {
		const { app, session } = await recording({ ...flat, summarizeOnStop: true });
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		const held = hold(app.app, NOTE);
		session.note("bring the lab book");
		await tick(20);
		await session.stop().catch(() => undefined);
		expect(session.status).toBe("error");
		machine.audio = 160;
		held.is = false;
		await until("the note", () => text(app).includes("bring the lab book"));
		await finished(app);
		expect(text(app)).toMatch(/\[1:40\]\*\* Sentence number/);
		expect(text(app)).not.toMatch(/_Recording|Not transcribed/);
		expect(section(app.read(NOTE), "Summary")).toContain("Loops repeat.");
		expect(app.notices().match(CUT)).toHaveLength(1);
		expect(local(app, JOURNAL)).toBeNull();
	});

	it.each(["Bio", "Chem"])("Stop could not write the note, and the microphone refuses at the next Record (%s): the first recording is finished all the same", async (course) => {
		const { app, session } = await recording({ ...flat, summarizeOnStop: true });
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		const held = hold(app.app, NOTE);
		await session.stop().catch(() => undefined);
		machine.captureError = Object.assign(new Error("Could not start audio source"), { name: "NotReadableError" });
		await session.start(course, "2026-03-02").catch(() => undefined);
		expect(session.status).toBe("error");
		expect(local(app, JOURNAL)).toMatchObject({ notePath: NOTE });
		machine.audio = 160;
		held.is = false;
		await until("the journal", () => local(app, JOURNAL) === null);
		await finished(app);
		expect(text(app)).toMatch(/\[1:40\]\*\* Sentence number/);
		expect(section(app.read(NOTE), "Summary")).toContain("Loops repeat.");
	});

	it("a recording from the phone goes into the lecture whose note was held at Stop, and the note is free in the middle of it: both are in it, with what was typed", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-02T12:00:00") });
		const { app, session } = await recording({ ...flat, recordingInboxFolder: "Inbox" }, { "Inbox/Recording 20260302 100200.m4a": "phone" });
		const held = hold(app.app, NOTE);
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		session.note("bring the lab book");
		await tick(20);
		await session.stop().catch(() => undefined);
		const plugin = app.plugin as Any;
		await until("a look", () => plugin.failedLooks > 0);
		plugin.failedLooks = 10; // Twenty seconds have passed: other work goes on.
		plugin.lookAgain(10);
		await until("the eleventh look", () => plugin.failedLooks > 10);
		let go!: () => void;
		const slow = new Promise<void>((r) => (go = r));
		answer(/\/inference$/, async () => (await slow, { json: { text: `The phone heard this ${LONG}`, segments: [{ start: 0, end: 5, text: `The phone heard this ${LONG}`, no_speech_prob: 0.01 }] } }));
		machine.audio = 30;
		vi.setSystemTime(new Date("2026-03-02T12:10:00"));
		await app.command("look-at-recording-inbox");
		await until("the list", () => app.modals.length > 0 && app.modal.contentEl.querySelectorAll(".lc-inbox-buttons").length === 1);
		await app.press(app.buttons().some((b) => b.textContent === t("inbox.choose")) ? t("inbox.choose") : t("inbox.other"));
		await app.type("input[list]", "Bio");
		await app.type("input[type=date]", "2026-03-02");
		await app.press(t("inbox.transcribe"));
		await until("the phone's file", () => session.status === "transcribing");
		held.is = false;
		plugin.lookAgain(20); // The next look comes while Whisper works.
		await tick(200);
		expect(local(app, JOURNAL)).not.toBeNull();
		go();
		await until("the end", () => session.status === "done");
		machine.audio = 160;
		await until("the look after it", () => local(app, JOURNAL) === null);
		await finished(app);
		expect(text(app)).toContain("bring the lab book");
		expect(text(app)).toMatch(/!\[\[Bio 2026-03-02 [\d-]+\.webm\]\]/);
		expect(text(app)).toContain("The phone heard this");
		expect(text(app)).not.toMatch(/_Recording|_Transcribing|Not transcribed/);
	});

	it("the disk is full at Stop and at the next Record: the first lecture stays remembered, and is finished when there is room", async () => {
		const { app, session } = await recording();
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		machine.copyError = "ENOSPC: no space left on device, write";
		session.note("bring the lab book");
		await tick(20);
		await session.stop().catch(() => undefined);
		await session.start("Chem", "2026-03-02").catch(() => undefined);
		expect(session.status).toBe("error");
		await tick(20);
		expect(local(app, JOURNAL)).toMatchObject({ notePath: NOTE });
		expect(app.paths().some((p) => /Bio .*\.webm$/.test(p))).toBe(true);
		machine.copyError = "";
		machine.audio = 160;
		await session.start("Chem", "2026-03-02");
		expect(session.status).toBe("recording");
		expect(local(app, JOURNAL)).toMatchObject({ course: "Chem" });
		expect(text(app)).toContain("bring the lab book");
		expect(text(app)).toMatch(/Not transcribed/);
	});

	it("Stop could not write the note, then a recording from the phone: the lectures that wait go on", async () => {
		const other = "Courses/Chem/2026-03-01.md";
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-03T12:00:00") });
		const { app, session } = await recording({ ...flat, recordingInboxFolder: "Inbox" }, {
			[other]: "---\ncourse: Chem\ndate: 2026-03-01\n---\n\n## Transcript\n\n![[c.webm]]\n\n**[0:00]** ⚠ Not transcribed (0:00–end)\n",
			"Courses/Chem/attachments/c.webm": "sound",
			"Inbox/Recording 20260303 100200.m4a": "phone",
		});
		const held = hold(app.app, NOTE);
		await session.stop().catch(() => undefined);
		expect(session.status).toBe("error");
		held.is = false;
		machine.audio = 30;
		vi.setSystemTime(new Date("2026-03-03T12:10:00"));
		await app.command("look-at-recording-inbox");
		await until("the list", () => app.modals.length > 0 && app.modal.contentEl.querySelectorAll(".lc-inbox-buttons").length === 1);
		await app.press(t("inbox.choose"));
		await app.type("input[list]", "Phys");
		await app.type("input[type=date]", "2026-03-03");
		await app.press(t("inbox.transcribe"));
		await until("the phone's note", () => app.has("Courses/Phys/2026-03-03.md") && session.status === "done");
		await tick(50);
		(app.plugin as Any).waiting.add({ path: other, course: "Chem", date: "2026-03-01", owed: { transcript: true, slides: false, summary: false } });
		(app.plugin as Any).waitingStarted = true;
		await (app.plugin as Any).waiting.run();
		await tick(100);
		expect(section(app.read(other), "Transcript")).toContain("Sentence number");
		expect(local(app, JOURNAL)).toBeNull();
	});
});

describe("what the student does while a note is held", () => {
	it.each(["the note", "the course folder", "the audio"])("%s is renamed: the lecture is finished there", async (what) => {
		const from = await crash();
		now();
		machine.copyError = "ENOSPC: no space left on device, write";
		const two = await next(from, flat);
		for (let i = 0; i < 10; i++) await advance(5);
		const vault = two.app.vault as Any;
		const rename = (path: string, to: string): Promise<void> => vault.rename(vault.getAbstractFileByPath(path), to);
		let path = NOTE;
		if (what === "the note") await rename(NOTE, (path = "Courses/Bio/2026-03-02 Loops.md"));
		else if (what === "the course folder") {
			await rename("Courses/Bio", "Courses/Biology");
			path = "Courses/Biology/2026-03-02.md";
		} else {
			const audio = two.paths().find((p) => p.endsWith(".webm")) as string;
			await rename(audio, audio.replace(/[^/]+$/, "loops.webm"));
			// Obsidian changes the link in the note.
			vault.adapter.put(NOTE, two.read(NOTE).replace(/!\[\[[^\]]*\.webm\]\]/, "![[loops.webm]]"));
		}
		machine.copyError = "";
		for (let i = 0; i < 40; i++) await advance(5);
		const written = section(two.read(path), "Transcript");
		expect(written).toContain("this proof is on the exam");
		expect(written).toContain("Again number 0");
		expect(written).not.toMatch(/_Recording|Not transcribed/);
	});

	it("the course folder is renamed while the course note waits for its text", async () => {
		const from = await emptied();
		now();
		let held = { is: true, refused: 0 };
		const two = await next(from, perCourse, (a) => (held = hold(a, COURSE)));
		for (let i = 0; i < 10; i++) await advance(5);
		const vault = two.app.vault as Any;
		await vault.rename(vault.getAbstractFileByPath("Courses/Bio"), "Courses/Biology");
		held.is = false;
		for (let i = 0; i < 40; i++) await advance(5);
		for (const words of ["ask about mitosis", "- [ ] essay", "Again number"]) expect(two.read("Courses/Biology/Bio.md")).toContain(words);
		expect(copies()).toEqual([]);
	});

	it("Record is pressed for the rest of the same lecture: the end of the first part is missing with a line, and is filled", async () => {
		const { app, session } = await recording();
		machine.recorder?.hear(speech(60));
		await until("more", () => session.pipeline.lagSec === 0);
		let held = { is: true, refused: 0 };
		const two = await next(disk(app), flat, (a) => (held = hold(a, NOTE)));
		const s2 = two.plugin.session as Any;
		await s2.start("Bio", "2026-03-02");
		held.is = false;
		machine.recorder?.hear(speech(60));
		await until("words", () => s2.segments.length > 0 && s2.pipeline.lagSec === 0);
		await s2.flushPartial();
		const first = (): string => text(two).split(/!\[\[Bio [^\]]*\.webm\]\]/)[1] as string;
		expect(first()).toMatch(/Not transcribed \(1:40–end\)/);
		await s2.stop();
		await until("done", () => s2.status === "done");
		await finished(two);
		expect(first()).toMatch(/\[1:40\]/);
		expect(text(two)).not.toMatch(/_Recording|Not transcribed/);
	});

	it.each([5, 19])("Record is pressed %i s after the start, while the emptied note is held: the student is told once of each", async (sec) => {
		const from = await emptied();
		now();
		const two = await next(from, perCourse, (a) => hold(a, COURSE));
		for (let i = 0; i < sec; i++) await advance(1);
		void (two.plugin.session as Any).start("Chem", "2026-03-02");
		for (let i = 0; i < 60; i++) await advance(5);
		expect(two.plugin.session.status).toBe("recording");
		expect(two.notices().match(/The text of Courses\/Bio\/Bio\.md is safe, but/g)).toHaveLength(1);
		expect(two.notices().match(/the note Courses\/Bio\/Bio\.md could not be written/g)).toHaveLength(1);
		two.unload();
	});
});

describe("no audio is kept, and an earlier recording of the day has some", () => {
	it.each([false, true])("a crash (the note is held at the next Record: %s): the end is not filled from the earlier one", async (isHeld) => {
		const { app, session } = await recording();
		await session.stop();
		await until("done", () => session.status === "done");
		app.plugin.settings.keepAudio = false;
		await session.start("Bio", "2026-03-02");
		machine.recorder?.hear(speech(100));
		await until("words", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
		await session.flushPartial();
		expect(text(app)).toMatch(/_Recording… \(written up to 1:40\)_$/m);
		const two = await next(disk(app), { ...flat, keepAudio: false }, (a) => {
			if (isHeld) hold(a, NOTE);
		});
		await tick(50);
		if (isHeld) await (two.plugin.session as Any).start("Bio", "2026-03-02");
		const written = (): string => (isHeld ? (two.plugin.session as Any).priorTranscript : text(two));
		expect(written()).toContain("Sentence number 0");
		expect(written()).not.toMatch(/_Recording/);
		// The end is lost, and the line says so.
		expect(written()).toMatch(/Not transcribed \(1:40–end\)/);
		if (isHeld) return expect(local(two, LIST) ?? []).toEqual([]);
		two.open(NOTE);
		await two.command("retranscribe-missing");
		await until("the answer", () => /could not be|no saved|not kept|no audio|stay/i.test(two.notices()));
		expect(written()).not.toContain("Again number");
	});
});

describe("a note that another computer was recording into", () => {
	it("its line for the missing end stays, and the summary of the recording made here does not wait for that computer's audio", async () => {
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper((n) => `Sentence number ${n} ${LONG}`);
		const there = "---\ncourse: Bio\ndate: 2026-03-02\n---\n\n# Bio\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\n![[Bio 2026-03-02 0900.webm]]\n\n**[0:00]** Said there.\n\n_Recording… (written up to 1:00)_\n";
		const app = await startPlugin({ files: { [NOTE]: there }, settings: { ...flat, summarizeOnStop: true } });
		const session = app.plugin.session as Any;
		await session.start("Bio", "2026-03-02");
		machine.recorder?.hear(speech(160));
		await until("words", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
		await session.stop();
		await until("done", () => session.status === "done");
		expect(text(app)).toContain("Said there.");
		expect(text(app)).toMatch(/Not transcribed \(1:00–end\)/);
		expect(section(app.read(NOTE), "Summary")).toContain("Loops repeat.");
		expect(local(app, LIST) ?? []).toEqual([]);
	});
});
