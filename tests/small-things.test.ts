// What a screen reader reads out during a lecture, and the small player when a note has a window of its own.

import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick } from "./plugin-app";
import { haveWhisper, machine, silence, speech } from "./fake-machine";
import { makeEl, type FakeElement } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT } from "./notes-on-disk";

describe("what is read out by itself while a lecture is recorded", () => {
	it("is the transcript, not a line that ticks", async () => {
		haveWhisper((n) => `Sentence number ${n} of the lecture about sorting.`);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-03-02T09:00:00") });
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press("Start recording");
		await vi.advanceTimersByTimeAsync(3000);
		expect(app.plugin.session.status).toBe("recording");
		const live = panel.el.querySelectorAll("[aria-live]").concat(panel.el.querySelectorAll("[role=alert]"));
		const seen = new Map(live.map((el) => [el, { text: el.textContent, changes: 0 }]));
		for (let i = 0; i < 300; i++) {
			machine.recorder?.hear(i % 60 < 50 ? speech(0.1) : silence(0.1));
			await vi.advanceTimersByTimeAsync(100);
			await tick(2);
			for (const [el, was] of seen) if (el.textContent !== was.text) Object.assign(was, { text: el.textContent, changes: was.changes + 1 });
		}
		const changes = Object.fromEntries([...seen].map(([el, was]) => [el.className, was.changes]));
		// The line itself still says how far the transcript is.
		expect(panel.text(".lc-progress-text")).toMatch(/\d:\d\d/);
		expect(Object.entries(changes).filter(([, n]) => n > 3)).toEqual([]);
	}, 100_000);
});

describe("a time clicked in a note in its own window, which is closed afterwards", () => {
	const NOTE = "Courses/Bio/2026-03-02.md";
	const files = { [NOTE]: lectureOnDisk({ transcript: `![[Bio 2026-03-02.webm]]\n\n${LONG_TRANSCRIPT}` }), "Courses/Bio/attachments/Bio 2026-03-02.webm": new Uint8Array([1, 2, 3]) };
	it("later clicks have a player that can be seen", async () => {
		const app = await startPlugin({ files });
		const main = (globalThis as unknown as { activeDocument: { body: FakeElement } }).activeDocument;
		const other = { body: makeEl("body") };
		const time = (body: FakeElement): FakeElement => {
			const el = makeEl("div", { cls: "markdown-preview-view" });
			body.appendChild(el);
			el.createEl("p", { text: "Merge sort is faster [04:55]." });
			for (const process of (app.plugin as unknown as { postProcessors: ((el: FakeElement, ctx: { sourcePath: string }) => unknown)[] }).postProcessors) process(el, { sourcePath: NOTE });
			const link = el.querySelector(".lc-timestamp");
			if (!link) throw new Error("no time");
			return link;
		};
		const players = (): number[] => [other.body, main.body].map((b) => b.querySelectorAll(".lc-player").length);
		vi.stubGlobal("activeDocument", other);
		time(other.body).click();
		await tick(30);
		expect(players()).toEqual([1, 0]);
		const first = other.body.querySelector(".lc-player audio") as unknown as { paused: boolean };
		vi.stubGlobal("activeDocument", main);
		const link = time(main.body);
		link.click();
		await tick(30);
		expect(players()).toEqual([0, 1]);
		expect(first.paused).toBe(true);
		const now = main.body.querySelector(".lc-player audio") as unknown as { paused: boolean; currentTime: number };
		expect(now).toMatchObject({ paused: false, currentTime: 295 });
		link.click();
		await tick(30);
		expect(players()).toEqual([0, 1]);
		app.unload();
		expect(players()).toEqual([0, 0]);
	});
});
