// A summary made on another computer comes with a sync; then this computer writes its own.
import { expect, it, describe } from "vitest";
import { startPlugin, tick, until, page, FakeBattery, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";
type Any = any;
const NOTE = "Courses/Bio/2026-03-02.md";
const HOME = "### In one sentence\nLoops HOME.\n\n### Key points\n- HOME point a loop repeats [00:00]\n\n### Questions to review\n- HOME question? [00:20]";
const HERE = "### In one sentence\nLoops HERE.\n\n### Key points\n- HERE point [00:00]";
const WAITS = /^_The summary will be written .*_$/m;
async function record(app: AppUnderTest): Promise<void> {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(100));
	await tick(50);
	await panel.press(t("panel.stop"));
	await until("done", () => !app.plugin.session.isBusy);
	await tick(50);
}
const ends = (): void => void haveWhisper((n: number) => `Sentence number ${n} says that a for loop repeats its body for every item of the sequence, in order.`);
async function list(app: AppUnderTest, battery: FakeBattery): Promise<void> {
	battery.set(0.9);
	await app.command("catch-up-waiting");
	await until("the list", () => app.plugin.waiting?.count === 0);
	await tick(50);
}
describe("the default settings but for the battery level", () => {
	it("low battery, summary from home, then the list", async () => {
		ends();
		haveOllama(HERE);
		const battery = (page.battery = new FakeBattery(0.3));
		const app = await startPlugin({ settings: { batteryTranscribeAbove: 0 } as Any });
		await record(app);
		expect(app.read(NOTE)).toMatch(WAITS);
		await app.write(NOTE, app.read(NOTE).replace(WAITS, HOME));
		await list(app, battery);
		expect(section(app.read(NOTE), "Summary")).toContain("HERE");
		expect(app.read(NOTE)).not.toContain("HOME");
	});
	it("no summary at Stop (setting off), summary from home, then Summarize here", async () => {
		ends();
		haveOllama(HERE);
		const app = await startPlugin({ settings: { summarizeOnStop: false } as Any });
		await record(app);
		expect(section(app.read(NOTE), "Summary")).toBe("_No summary yet._");
		await app.write(NOTE, app.read(NOTE).replace("_No summary yet._", HOME));
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await until("end", () => !app.plugin.session.isBusy);
		await tick(30);
		expect(section(app.read(NOTE), "Summary")).toContain("HERE");
		expect(app.read(NOTE)).not.toContain("HOME");
	});
	it("one note per course", async () => {
		ends();
		haveOllama(HERE);
		const battery = (page.battery = new FakeBattery(0.3));
		const app = await startPlugin({ settings: { batteryTranscribeAbove: 0, noteMode: "per-course-section" } as Any });
		await record(app);
		const P = "Courses/Bio/Bio.md";
		expect(app.read(P)).toMatch(WAITS);
		await app.write(P, app.read(P).replace(WAITS, HOME.replace(/^### /gm, "#### ")));
		await list(app, battery);
		expect(app.read(P)).toContain("HERE");
		expect(app.read(P)).not.toContain("HOME");
	});
	it.each(["### Exam hints\n- MY WORDS [00:12]", "MY WORDS alone", "### Overview\nMY WORDS on it"])("control: the student's words in its place stay: %j", async (words) => {
		ends();
		haveOllama(HERE);
		const battery = (page.battery = new FakeBattery(0.3));
		const app = await startPlugin({ settings: { batteryTranscribeAbove: 0 } as Any });
		await record(app);
		await app.write(NOTE, app.read(NOTE).replace(WAITS, words));
		await list(app, battery);
		expect(section(app.read(NOTE), "My notes")).toContain("MY WORDS");
	});
});
