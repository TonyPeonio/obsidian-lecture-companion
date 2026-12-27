// Obsidian is closed (or the plugin updated) in the middle of a recording, and the window is there long enough to save it,
// as it mostly is on Windows: the next start says so, finishes the lecture, and nothing stands in the note twice.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { section } from "./notes-on-disk";
import { nestedSectionBody } from "../src/core/notes";
type Any = any;

const NOTE = "Courses/Bio/2026-03-02.md";
const COURSE = "Courses/Bio/Bio.md";
const CUT = /The recording of Bio 2026-03-02 was cut off/g;
const list = (app: AppUnderTest): Any[] => (app.app as Any).loadLocalStorage("lecture-companion-waiting-lectures") ?? [];
const journal = (app: AppUnderTest): Any => (app.app as Any).loadLocalStorage("lecture-companion-open-recording");
const sentences = (md: string): number[] => [...md.matchAll(/Sentence number (\d+) /g)].map((m) => Number(m[1]));
const LONG = "says that a for loop repeats its body for every item of the sequence, in order, and that the loop variable holds the last item when it has ended.";

/** Records `sec` seconds, then the last sentence is still with Whisper when everything ends (`cut`). */
async function closedWhileRecording(settings: Any, cut: boolean, sec = 100): Promise<AppUnderTest> {
	haveOllama("### In one sentence\nLoops repeat.");
	haveWhisper((n) => `Sentence number ${n} ${LONG}`);
	const app = await startPlugin({ settings });
	const session = app.plugin.session as Any;
	await session.start("Bio", "2026-03-02");
	machine.recorder?.hear(speech(sec));
	await until("the first sentences", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
	if (cut) {
		answer(/\/inference$/, () => new Promise<never>(() => undefined));
		machine.recorder?.hear(speech(60));
		await tick(30);
	}
	app.unload();
	await until("the note", () => session.status === "done");
	await tick(30);
	expect(journal(app)).toBeNull();
	return app;
}
/** The next start, with the same vault and local storage. */
async function again(app: AppUnderTest, settings: Any): Promise<AppUnderTest> {
	const kept = [...(app.app as Any).localStorage] as [string, string][];
	haveWhisper((n) => `Sentence number ${100 + n} ${LONG}`);
	return startPlugin({ settings, files: Object.fromEntries(app.paths().map((p) => [p, app.read(p)])), before: (a: Any) => kept.forEach(([k, v]) => a.localStorage.set(k, v)) });
}
async function finished(app: AppUnderTest): Promise<void> {
	await (app.plugin as Any).waiting.run();
	await until("the list", () => list(app).length === 0);
	await tick(50);
}

describe.each([["per-lecture", NOTE], ["per-course-section", COURSE]])("closed while it records, notes %s", (noteMode, path) => {
	const settings = { noteMode, slideMatching: "off" };
	const part = (app: AppUnderTest, name: string): string => (noteMode === "per-lecture" ? section(app.read(path), name) : (nestedSectionBody(app.read(path), "2026-03-02", name) ?? "").trim());

	it("with a sentence still at Whisper: said once, finished, nothing twice", async () => {
		const one = await closedWhileRecording(settings, true);
		expect(part(one, "Transcript")).toMatch(/⚠ Not transcribed \(\d+:\d\d–\d+:\d\d\)$/);
		expect(part(one, "Transcript")).not.toContain("_Recording");
		machine.audio = 160;
		const two = await again(one, settings);
		expect(two.notices().match(CUT)).toHaveLength(1);
		expect(two.notices()).toContain("the missing part of the transcript is now written from it");
		await finished(two);
		const text = part(two, "Transcript");
		expect(text).not.toContain("Not transcribed");
		expect(new Set(sentences(text)).size).toBe(sentences(text).length);
		expect(part(two, "Summary")).toContain("Loops repeat.");
		two.unload();
		const three = await again(two, settings);
		// (The notices of all three starts.)
		expect(three.notices().match(CUT)).toHaveLength(1);
	});

	it("with the whole transcript in the note: the summary is still written", async () => {
		const one = await closedWhileRecording(settings, false);
		const said = part(one, "Transcript");
		expect(said).not.toContain("Not transcribed");
		expect(list(one)).toMatchObject([{ path, owed: { transcript: false, summary: true } }]);
		const two = await again(one, settings);
		// Nothing of the transcript is missing, so nothing is said to be.
		expect(two.notices()).not.toMatch(CUT);
		await finished(two);
		expect(part(two, "Transcript")).toBe(said);
		expect(part(two, "Summary")).toContain("Loops repeat.");
		expect(two.notices()).toContain("Bio 2026-03-02 is finished");
	});

	it("without a summary after Stop: the student hears that the lecture is finished", async () => {
		const mine = { ...settings, summarizeOnStop: false };
		const two = await again(await closedWhileRecording(mine, false), mine);
		await finished(two);
		expect(two.notices()).toContain("Bio 2026-03-02 is finished");
		expect(part(two, "Summary")).not.toContain("Loops");
	});

	it("right after Stop, while the slides are matched: they are matched at the next start", async () => {
		haveOllama("### In one sentence\nLoops repeat.");
		haveWhisper((n) => `Sentence number ${n} ${LONG}`);
		const app = await startPlugin({ settings });
		const session = app.plugin.session as Any;
		let go: () => void = () => undefined;
		const matched: string[] = [];
		(app.plugin as Any).matchSlidesForSession = () => new Promise<void>((r) => (go = r));
		await session.start("Bio", "2026-03-02");
		machine.recorder?.hear(speech(100));
		await until("the first sentences", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
		const stopped = session.stop();
		await until("matching", () => session.status === "matching");
		expect(list(app)).toMatchObject([{ path, owed: { transcript: false, slides: true, summary: true } }]);
		// What is on the disk when the window is gone now: the next start matches them, then writes the summary.
		const kept = [...(app.app as Any).localStorage] as [string, string][];
		const files = Object.fromEntries(app.paths().map((p) => [p, app.read(p)]));
		go();
		await stopped;
		expect(list(app)).toEqual([]);
		const two = await startPlugin({ settings, files, before: (a: Any) => kept.forEach(([k, v]) => a.localStorage.set(k, v)) });
		(two.plugin as Any).slidesForWaiting = async (e: Any) => void matched.push(e.path);
		await finished(two);
		expect(matched).toEqual([path]);
		expect(part(two, "Summary")).toContain("Loops repeat.");
	});

	it("before anything was said: nothing waits", async () => {
		haveWhisper(() => "");
		const app = await startPlugin({ settings });
		await (app.plugin.session as Any).start("Bio", "2026-03-02");
		app.unload();
		await until("the note", () => (app.plugin.session as Any).status === "done");
		expect(list(app)).toEqual([]);
		expect(journal(app)).toBeNull();
	});
});
