// A recording ends in ways nobody planned: a crash, an empty battery, an update, a second Record right after Stop, a note
// that was changed on another computer. Whatever the note and the plugin's memory say then, nothing that was said is
// missing without a word, nothing stands twice, and nothing the student wrote is gone.
import { describe, expect, it } from "vitest";
import { MANIFEST, startPlugin, tick, until, AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, requestsTo, silence, speech } from "./fake-machine";
import { CANVAS, haveCanvas, pdf, PHOTOSYNTHESIS, SORTING } from "./fake-campus";
import { advance, clock, hear, record } from "./lecture-clock";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";
type Any = any;

const NOTE = "Courses/Bio/2026-03-02.md";
const LIST = "lecture-companion-waiting-lectures", JOURNAL = "lecture-companion-open-recording";
const CUT = /The recording of Bio 2026-03-02 was cut off/g;
const LONG = "says that a for loop repeats its body for every item of the sequence, in order, and that the loop variable holds the last item when it has ended.";
const SORT = (n: number): string => `Sentence number ${n}: bubble sort compares neighbours and swaps them when out of order; merge sort splits halves, recursion merges the sorted pieces.`;
const list = (app: AppUnderTest): Any[] => (app.app as Any).loadLocalStorage(LIST) ?? [];
const kept = (app: AppUnderTest): [string, string][] => [...(app.app as Any).localStorage] as [string, string][];
const files = (app: AppUnderTest): Record<string, string> => Object.fromEntries(app.paths().map((p) => [p, app.read(p)]));
const text = (app: AppUnderTest): string => section(app.read(NOTE), "Transcript");
const base: Any = { slideMatching: "off", summarizeOnStop: false };

/** Obsidian starts again. `lag`: local storage is older than the plugin's own file; else that file is not there either. */
async function next(f: Record<string, string>, local: [string, string][], more: Any = {}, lag = false): Promise<AppUnderTest> {
	haveWhisper((n) => `Again number ${n} ${LONG}`);
	return startPlugin({ settings: { ...base, ...more }, files: f, lag, before: (a: Any) => local.forEach(([k, v]) => a.localStorage.set(k, v)) });
}
async function finished(app: AppUnderTest): Promise<void> {
	await (app.plugin as Any).waiting.run();
	await until("the list", () => list(app).length === 0);
	await tick(50);
}
/** 100 s are transcribed and in the note. */
async function recording(more: Any = {}): Promise<{ app: AppUnderTest; session: Any }> {
	haveOllama("### In one sentence\nLoops repeat.");
	haveWhisper((n) => `Sentence number ${n} ${LONG}`);
	const app = await startPlugin({ settings: { ...base, ...more } });
	const session = app.plugin.session as Any;
	await session.start("Bio", "2026-03-02");
	machine.recorder?.hear(speech(100));
	await until("the first sentences", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
	await session.flushPartial();
	return { app, session };
}
const stop = async (session: Any): Promise<void> => {
	await session.stop();
	await until("done", () => session.status === "done");
};

describe("the note does not say any more that it was being written", () => {
	it.each([
		["deleted", () => ""],
		["written on", (l: string) => `${l} ask about this on Friday`],
	])("the student has %s that line while Whisper was minutes behind: the rest is still written", async (_name, change) => {
		const { app, session } = await recording();
		answer(/\/inference$/, () => new Promise<never>(() => undefined));
		machine.recorder?.hear(speech(300));
		void session.stop();
		await tick(50);
		expect(session.status).toBe("finishing");
		expect(app.read(NOTE)).toContain("_Recording… (written up to 1:40)_");
		await app.write(NOTE, app.read(NOTE).replace(/_Recording… \(written up to 1:40\)_/, change));
		machine.audio = 400;
		const two = await next(files(app), kept(app));
		expect(text(two)).toContain("(1:40–end)");
		await finished(two);
		expect(text(two)).toContain("Again number 0");
		expect(text(two)).not.toContain("Not transcribed");
		if (_name === "written on") expect(text(two)).toContain("ask about this on Friday");
	});

	it.each([
		["moved, so that its link has a folder", (s: string) => s.replace(/!\[\[(Bio [^\]]*)\]\]/, "![[Courses/Bio/attachments/$1]]")],
		["taken out", (s: string) => s.replace(/!\[\[(Bio [^\]]*)\]\]/, "")],
	])("the audio's link was %s: what is written is not written twice", async (_name, change) => {
		const { app } = await recording();
		const f = files(app);
		f[NOTE] = change(f[NOTE]);
		const two = await next(f, kept(app));
		expect(text(two)).toContain("(1:40–end)");
		expect(text(two).match(/!\[\[/g)).toHaveLength(1);
	});
});

describe("the note is another computer's version", () => {
	it("one of two minutes ago: from there on it is written again", async () => {
		const { app, session } = await recording();
		const before = files(app)[NOTE];
		machine.recorder?.hear(speech(100));
		await until("more", () => session.pipeline.lagSec === 0);
		await session.flushPartial();
		machine.audio = 200;
		expect(text(await next({ ...files(app), [NOTE]: before }, kept(app)))).toContain("(1:40–end)");
	});

	it("one without the recording: all of it is written", async () => {
		const { app } = await recording();
		const f = files(app);
		f[NOTE] = f[NOTE].replace(text(app), "_No transcript yet._");
		expect(text(await next(f, kept(app)))).toContain("(0:00–end)");
	});
});

describe("a second recording for the same note", () => {
	it.each([[true, true], [false, true], [true, false], [false, false]])("begun after a Stop by mistake, then a crash within the minute (written into the note yet: %s, remembered: %s)", async (written, remembered) => {
		const { app, session } = await recording();
		const local = kept(app);
		await stop(session);
		const first = text(app);
		await session.start("Bio", "2026-03-02");
		machine.recorder?.hear(speech(40));
		await until("a sentence", () => session.segments.length > 0);
		if (written) await session.flushPartial();
		machine.audio = remembered ? 50 : 100;
		// The plugin's own file knows the second recording; local storage knows still the first.
		const two = await next(files(app), local, {}, remembered);
		await finished(two);
		expect(text(two).startsWith(first)).toBe(true);
		expect(text(two)).toContain("Again number 0");
		expect(text(two)).not.toContain("Not transcribed");
	});

	it.each(["*Recording stopped here for the break, he explained recursion on the board*", "*Transcribing the formula by hand: T(n) = 2T(n/2) + n*", "*Recording after the break*"])("the student's own line between the two stays: %s", async (own) => {
		const { app, session } = await recording();
		await stop(session);
		await app.write(NOTE, app.read(NOTE).replace("\n## My notes", `${own}\n\n## My notes`));
		await session.start("Bio", "2026-03-02");
		machine.recorder?.hear(speech(60));
		await until("a sentence", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
		await session.flushPartial();
		expect(text(app)).toContain(own);
		const two = await next(files(app), kept(app));
		expect(text(two)).toContain("Not transcribed");
		expect(text(two)).toContain(own);
	});
});

describe("stopped, all done, and the power goes within the minute", () => {
	it.each(["the recording", "the summary"])("local storage is as old as %s: nothing is said, and the student's words in the summary stay", async (since) => {
		const { app, session } = await recording({ summarizeOnStop: true });
		let old = kept(app);
		if (since === "the summary") {
			const was = session.summarize.bind(session);
			session.summarize = (...a: Any[]) => ((old = kept(app)), was(...a));
		}
		await stop(session);
		await tick(50);
		const f = files(app);
		f[NOTE] = f[NOTE].replace("Loops repeat.", "Loops repeat. MY OWN WORDS");
		expect(f[NOTE]).toContain("MY OWN WORDS");
		const asked = requestsTo("/api/chat").length, heard = requestsTo("/inference").length;
		app.clearNotices();
		const two = await next(f, old, { summarizeOnStop: true }, true);
		await finished(two);
		expect(section(two.read(NOTE), "Summary")).toContain("MY OWN WORDS");
		expect(text(two)).toBe(text(app));
		expect(two.notices()).not.toMatch(CUT);
		expect([requestsTo("/api/chat").length, requestsTo("/inference").length]).toEqual([asked, heard]);
	});
});

describe("a file that is transcribed", () => {
	const file = { name: "x.webm", bytes: new ArrayBuffer(10) };

	it.each([["", 30], [`Sentence ${LONG}`, 100]])("says at its end nothing about being transcribed (heard: %j)", async (heard, sec) => {
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper(heard);
		const app = await startPlugin({ settings: base });
		await app.plugin.session.transcribeAudio("Bio", "2026-03-02", speech(sec), file);
		await tick(30);
		expect(text(app)).not.toMatch(/Transcribing|written up to/);
	});

	it("Obsidian is closed meanwhile, and the plugin's memory is older than the note: one line for what is missing, and it is filled", async () => {
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper("");
		const app = await startPlugin({ settings: base });
		let asked = 0;
		let gone: () => void = () => undefined;
		const said = (n: number) => ({ json: { text: `Sentence number ${n} ${LONG}`, segments: [{ start: 0, end: 5, text: `Sentence number ${n} ${LONG}` }] } });
		answer(/\/inference$/, () => (asked++ < 3 ? said(asked) : new Promise<never>((_, no) => (gone = () => no(new TypeError("Failed to fetch"))))));
		const done = app.plugin.session.transcribeAudio("Bio", "2026-03-02", speech(160), file).catch(() => undefined);
		await until("the first pieces", () => asked >= 4);
		const local = kept(app);
		app.unload();
		gone();
		await done;
		await tick(50);
		machine.audio = 160;
		const two = await next(files(app), local);
		// (What is behind the last thing written is looked at too; there is nothing.)
		expect([...text(two).matchAll(/Not transcribed \((.*)\)/g)].map((m) => m[1])).toEqual(["1:00–2:40", "2:40–end"]);
		await finished(two);
		expect(text(two)).not.toContain("Not transcribed");
	});
});

describe("closed while it records", () => {
	it("Whisper is not installed and the window is gone at once: said at one start, not at two", async () => {
		haveOllama("### In one sentence\nLoops repeat.");
		const one = await startPlugin({ settings: { slideMatching: "off" } });
		const s = one.plugin.session as Any;
		await s.start("Bio", "2026-03-02");
		await until("no whisper", () => s.whisperDown);
		machine.recorder?.hear(speech(100));
		await tick(50);
		one.unload();
		const f = files(one);
		const old = kept(one).map(([k, v]): [string, string] => [k, k === JOURNAL ? JSON.stringify({ ...JSON.parse(v), closingAt: Date.now() - 3_600_000 }) : v]);
		expect(old.map(([k]) => k)).toContain(JOURNAL);
		// (That window is gone in truth: what it still writes here is not what the next start finds.)
		await until("the old window", () => s.status === "done");
		await tick(30);
		one.clearNotices();
		const start = (from: Record<string, string>, local: [string, string][]) => startPlugin({ settings: { slideMatching: "off" }, files: from, before: (a: Any) => local.forEach(([k, v]) => a.localStorage.set(k, v)) });
		const two = await start(f, old);
		await tick(50);
		expect(two.notices().match(CUT)).toHaveLength(1);
		const [f2, local2] = [files(two), kept(two)];
		two.unload();
		two.clearNotices();
		const three = await start(f2, local2);
		await tick(50);
		expect(three.notices()).not.toMatch(CUT);
	});

	it.each(["the window saves it", "the window is gone at once"])("the audio is not kept, %s: the next start says that it was cut off", async (how) => {
		const settings = { slideMatching: "off", keepAudio: false, summarizeOnStop: true };
		const { app, session } = await recording(settings);
		answer(/\/inference$/, () => new Promise<never>(() => undefined));
		machine.recorder?.hear(speech(60));
		await tick(30);
		let disk = [files(app), kept(app)] as const;
		app.unload();
		await until("the note", () => session.status === "done");
		await tick(30);
		if (how === "the window saves it") disk = [files(app), kept(app)];
		app.clearNotices();
		const two = await next(disk[0], disk[1], settings);
		await tick(50);
		expect(two.notices().match(/was cut off/g)).toHaveLength(1);
		await finished(two);
	});

	it("fifteen seconds of noise and no word: the lecture is done with, and nothing says that it failed three times", async () => {
		clock();
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper("");
		const one = await startPlugin({ settings: { slideMatching: "off" } });
		await record(one, await one.panel());
		await hear(15);
		one.unload();
		await advance(2);
		machine.audio = 15;
		one.clearNotices();
		const [f, local] = [files(one), kept(one)];
		const two = await startPlugin({ settings: { slideMatching: "off" }, files: f, before: (a: Any) => local.forEach(([k, v]) => a.localStorage.set(k, v)) });
		await advance(120);
		expect(list(two)).toEqual([]);
		for (let i = 0; i < 40; i++) await advance(60);
		expect(two.notices()).not.toContain("tried 3 times");
		two.unload();
	});
});

describe("closed right after Stop", () => {
	it.each([
		["the last piece was silence", {}, true],
		["the audio is not kept, the last piece is with Whisper", { keepAudio: false }, false],
	])("%s: the slides and the summary are still owed", async (_name, more, quiet) => {
		const { app, session } = await recording({ summarizeOnStop: true, ...more });
		if (quiet) machine.recorder?.hear(silence(10));
		await until("the sentences", () => session.pipeline.progress.queued === 0 && !session.pipeline.progress.busy);
		let killed: (e: Error) => void = () => undefined;
		if (!quiet) answer(/\/inference$/, () => new Promise<never>((_, no) => (killed = no)));
		if (!quiet) machine.recorder?.hear(speech(5));
		const stopped = session.stop();
		if (!quiet) await tick(20);
		expect(session.status).toBe("finishing");
		app.unload();
		killed(new TypeError("Failed to fetch"));
		await stopped;
		await tick(30);
		expect(list(app)).toMatchObject([{ path: NOTE, owed: { slides: true, summary: true } }]);
	});
});

describe("the plugin is loaded again in the same Obsidian", () => {
	/** An update, or off and on. */
	async function on(one: AppUnderTest): Promise<AppUnderTest> {
		const { default: Plugin } = await import("../src/main");
		const plugin = new (Plugin as Any)(one.app, MANIFEST);
		await plugin.onload();
		await tick(50);
		return new AppUnderTest(one.app, plugin);
	}
	async function updatedWhileRecording(): Promise<AppUnderTest> {
		clock();
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper(SORT);
		const one = await startPlugin({ settings: { slideMatching: "off" } });
		await record(one, await one.panel());
		await hear(60);
		machine.recorder?.hear(speech(5));
		machine.audio = 65;
		// Saving takes a second (a slow disk, a synced folder): the new version is loaded before that.
		const mic = machine.recorder as Any;
		const end = mic.stop.bind(mic);
		mic.stop = () => new Promise<void>((r) => setTimeout(() => void end().then(r), 1000));
		one.unload();
		const two = await on(one);
		await advance(3);
		expect((one.plugin.session as Any).status).toBe("done");
		return two;
	}

	it("while it records: the student is told, and the lecture is finished at once", async () => {
		const two = await updatedWhileRecording();
		for (let i = 0; i < 90; i++) await advance(1);
		expect(two.notices().match(CUT)).toHaveLength(1);
		expect(list(two)).toEqual([]);
		expect(section(two.read(NOTE), "Summary")).toContain("Loops repeat.");
		two.unload();
	});

	it("while it records, and Record is pressed again at once: nothing about it comes in the middle of the new recording", async () => {
		const two = await updatedWhileRecording();
		await record(two, await two.panel());
		expect(two.notices().match(CUT)).toHaveLength(1);
		await hear(90);
		expect(two.notices().match(CUT)).toHaveLength(1);
		expect(two.plugin.session.status).toBe("recording");
		two.unload();
	});

	it("while the slides are matched after Stop: the deck stands in the note once", async () => {
		clock();
		haveOllama("### In one sentence\nLoops repeat.");
		haveCanvas([{ id: 1, name: "Bio", code: "BIO", decks: [SORTING, PHOTOSYNTHESIS] }]);
		let sec = 1;
		answer(/school\.example\/download\//, async ({ url }) => {
			await new Promise((r) => setTimeout(r, sec * 1000));
			return { headers: { "content-type": "application/pdf" }, bytes: pdf(...(url.endsWith("/11") ? SORTING : PHOTOSYNTHESIS).pages).buffer as ArrayBuffer };
		});
		haveWhisper(SORT);
		const one = await startPlugin({ settings: { ...CANVAS, slideMatching: "auto" } });
		const panel = await one.panel();
		await record(one, panel);
		await hear(150);
		sec = 20;
		await panel.press(t("panel.stop"));
		await advance(5);
		one.unload();
		const two = await on(one);
		sec = 1;
		for (let i = 0; i < 120; i++) await advance(1);
		expect(section(two.read(NOTE), "Slides").match(/!\[\[[^\]]*\.pdf/g) ?? []).toHaveLength(1);
		two.unload();
	});
});

it("closed in the middle, the rest recorded later, and Skip in the choice of slides: nothing says that nobody was asked", async () => {
	clock();
	haveOllama("### In one sentence\nLoops repeat.");
	haveWhisper(SORT);
	haveCanvas([{ id: 1, name: "Bio", code: "BIO", decks: [SORTING, PHOTOSYNTHESIS] }]);
	const one = await startPlugin({ settings: { ...CANVAS } });
	await record(one, await one.panel());
	await hear(120);
	one.unload();
	await advance(2);
	const [f, local] = [files(one), kept(one)];
	one.clearNotices();
	const two = await startPlugin({ settings: { ...CANVAS }, files: f, before: (a: Any) => local.forEach(([k, v]) => a.localStorage.set(k, v)) });
	const again = await two.panel();
	await record(two, again);
	await hear(150);
	await again.press(t("panel.stop"));
	for (let i = 0; i < 20 && two.modals.length === 0; i++) await advance(1);
	await two.press(t("pick.skip"));
	for (let i = 0; i < 60; i++) await advance(1);
	expect(two.notices()).not.toContain("you are not asked which ones");
	two.unload();
});
