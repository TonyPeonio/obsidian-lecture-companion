// The microphone does not answer, the plugin is switched off and on, the next recording runs, and then the first start gives up.
import { expect, it, vi } from "vitest";
import { startPlugin, tick, until, MANIFEST, AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
type Any = any;
const JOURNAL = "lecture-companion-open-recording";
const NOTE = "Courses/Bio/2026-03-02.md";
const journal = (a: AppUnderTest): Any => a.app.loadLocalStorage(JOURNAL);
async function on(one: AppUnderTest): Promise<AppUnderTest> {
	const { default: Plugin } = await import("../src/main");
	const plugin = new (Plugin as Any)(one.app, MANIFEST);
	await plugin.onload();
	await tick(50);
	return new AppUnderTest(one.app, plugin);
}
function basics(): void {
	haveWhisper((n: number) => `Sentence number ${n} says that a for loop repeats its body for every item.`);
	haveOllama("### In one sentence\nLoops.");
}
/** The real recorder, on a microphone that never answers; its 60 s are over when `minute()` is called. */
async function realRecorderHangs(app: AppUnderTest): Promise<() => boolean> {
	const real = await vi.importActual<typeof import("../src/recorder")>("../src/recorder");
	const mic = new real.MicRecorder();
	mic.audioFormat = () => ({ mime: "audio/webm", extension: "webm" });
	(app.plugin.session as Any).recorder = mic;
	(navigator as Any).mediaDevices.getUserMedia = () => new Promise(() => undefined);
	const w = window as Any;
	const before = w.setTimeout;
	let fire: (() => void) | null = null;
	w.setTimeout = (fn: () => void, ms?: number) => (ms === 60_000 ? ((fire = fn), 0) : before(fn, ms));
	return () => (w.setTimeout = before, fire ? (fire(), true) : false);
}

it("never answers: the real recorder gives up after 60 s, the second recording began in the same minute", async () => {
	basics();
	const one = await startPlugin();
	const minute = await realRecorderHangs(one);
	const first = (one.plugin.session as Any).start("Bio", "2026-03-02").then(() => "started", (e: Error) => `gave up: ${e.message}`);
	await until("the journal", () => journal(one));
	await tick(50);
	one.unload();
	await tick(20);
	const two = await on(one);
	const s = two.plugin.session as Any;
	await s.start("Bio", "2026-03-02");
	machine.recorder!.hear(speech(20));
	await tick(50);
	const audio = s.audioPath as string;
	const had = JSON.stringify(journal(two));
	const fired = minute();
	await tick(100);
	machine.recorder!.hear(speech(20));
	await tick(50);
	const running = JSON.stringify(journal(two));
	await s.stop();
	await until("done", () => !s.isBusy);
	two.unload();
	expect(two.read(audio)).toBe("sliceslicelast");
	expect(had).toContain(audio);
	expect(fired).toBe(true);
	expect(await first).toContain("gave up");
	expect(running).toContain(audio);
});

it("answers late, after the second recording began", async () => {
	basics();
	const one = await startPlugin();
	let answer: () => void = () => undefined;
	machine.microphoneAnswers = new Promise((yes) => (answer = yes));
	const first = (one.plugin.session as Any).start("Bio", "2026-03-02").then(() => "started", (e: Error) => `ended: ${e.message}`);
	await until("the journal", () => journal(one));
	await tick(50);
	one.unload();
	await tick(20);
	machine.microphoneAnswers = null;
	const two = await on(one);
	const s = two.plugin.session as Any;
	await s.start("Bio", "2026-03-02");
	const mic = machine.recorder!;
	mic.hear(speech(20));
	await tick(50);
	const audio = s.audioPath as string;
	answer();
	await tick(100);
	mic.hear(speech(20));
	await tick(50);
	const running = JSON.stringify(journal(two));
	await s.stop();
	await until("done", () => !s.isBusy);
	two.unload();
	expect(two.read(audio)).toBe("sliceslicelast");
	expect(running).toContain(audio);
});

it("switched off and left off, then on again another day: nothing empty stays", async () => {
	basics();
	const one = await startPlugin();
	const minute = await realRecorderHangs(one);
	void (one.plugin.session as Any).start("Bio", "2026-03-02").catch(() => undefined);
	await until("the journal", () => journal(one));
	await tick(50);
	one.unload();
	await tick(20);
	minute();
	await tick(100);
	const kept = journal(one);
	if (kept) one.app.saveLocalStorage(JOURNAL, { ...kept, closingAt: kept.closingAt - 3_600_000 });
	const two = await on(one);
	await two.finishLoading();
	await tick(50);
	expect(two.paths().filter((p) => p.endsWith(".webm"))).toEqual([]);
	expect(journal(two)).toBeNull();
	expect(two.read(NOTE)).not.toContain(".webm");
	two.unload();
});
