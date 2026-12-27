// A recording that was cut off when nothing more was said.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine, requestsTo, silence, speech } from "./fake-machine";
import { advance, clock, hear, NOTE, record, sentence, slowOllama, take } from "./lecture-clock";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";

/** What the recording really holds, instead of the fake machine's "speech throughout"; null: it cannot be decoded. */
const holds = (app: AppUnderTest, pcm: Float32Array | null): void => {
	const vault = app.app.vault as unknown as { readBinary: (f: { path: string }) => unknown };
	const real = vault.readBinary.bind(vault);
	vault.readBinary = (f) => (f.path.endsWith(".webm") ? { then: () => (pcm ? Promise.resolve(pcm) : Promise.reject(new Error("Unable to decode audio data"))) } : real(f));
};
const join = (...parts: Float32Array[]): Float32Array => {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) { out.set(p, at); at += p.length; }
	return out;
};
async function killed(quiet: number, paused = false) {
	clock();
	haveWhisper(sentence);
	slowOllama();
	const app = await startPlugin();
	const panel = await app.panel();
	await record(app, panel);
	await hear(300);
	if (paused) { await panel.press(t("panel.pause")); await advance(75); }
	for (let i = 0; i < quiet; i += 15) { machine.recorder?.hear(silence(15)); await advance(15); }
	const left = take(app);
	app.unload();
	await advance(5);
	return left;
}

describe("a recording that was cut off", () => {
	for (const quiet of [90, 600])
		it(`after ${quiet} s of silence: the summary is written`, async () => {
			const left = await killed(quiet);
			const again = await startPlugin(left);
			holds(again, join(speech(300), silence(quiet)));
			await again.panel();
			for (let i = 0; i < 120; i++) await advance(30);
			expect(again.notices()).not.toContain("3 times");
			expect(section(again.read(NOTE), "Summary")).toContain("A summary number");
			expect(again.plugin.waiting?.count).toBe(0);
			// What says that something may be missing stays. After ten minutes the last write of the note was
			// where the recording ends: nothing is missing.
			if (quiet === 90) expect(section(again.read(NOTE), "Transcript")).toMatch(/⚠ Not transcribed \(\d+:\d\d–end\)/);
			else expect(section(again.read(NOTE), "Transcript")).not.toContain("⚠");
		});
	it("in a pause: the summary is written", async () => {
		const left = await killed(0, true);
		const again = await startPlugin(left);
		holds(again, speech(300));
		await again.panel();
		for (let i = 0; i < 120; i++) await advance(30);
		expect(section(again.read(NOTE), "Summary")).toContain("A summary number");
	});
	it("whose audio cannot be read: still given up, with no summary of a part", async () => {
		const left = await killed(90);
		const again = await startPlugin(left);
		holds(again, null);
		await again.panel();
		for (let i = 0; i < 120; i++) await advance(30);
		expect(again.notices()).toContain("3 times");
		expect(requestsTo("/api/chat")).toHaveLength(0);
	});
	it("with words after the last write: they are transcribed, and the summary is written", async () => {
		const left = await killed(0);
		const again = await startPlugin(left);
		holds(again, speech(345));
		await again.panel();
		for (let i = 0; i < 120; i++) await advance(30);
		expect(section(again.read(NOTE), "Transcript")).not.toContain("⚠");
		expect(section(again.read(NOTE), "Summary")).toContain("A summary number");
	});
	it("a few seconds after the last write, when the file ends before the last words written", async () => {
		const left = await killed(0);
		const again = await startPlugin(left);
		holds(again, speech(292));
		await again.panel();
		for (let i = 0; i < 120; i++) await advance(30);
		await tick();
		expect(section(again.read(NOTE), "Summary")).toContain("A summary number");
	});
});
