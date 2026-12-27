// Whoever scrolls up in the panel to read what was just said stays there; at the end, the box follows.

import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine, silence, speech } from "./fake-machine";
import { FakeEvent, type FakeElement } from "./fake-dom";

interface Box {
	scrollTop: number;
	height: number;
	end: number;
	shown: boolean;
}
/** Gives a box of the fake page a size: `line` px for each paragraph (or each 10 letters), and a place that is kept inside it. */
function laidOut(el: FakeElement, line: number, of: () => number): Box {
	let top = 0;
	let queued = false;
	const box = { height: 200, shown: true } as Box;
	const full = (): number => (box.shown ? Math.max(box.height, of() * line) : 0);
	const max = (): number => Math.max(0, full() - box.height);
	Object.defineProperties(el, {
		scrollHeight: { get: full },
		clientHeight: { get: () => (box.shown ? box.height : 0) },
		scrollTop: {
			get: () => (box.shown ? Math.min(top, max()) : 0),
			// Without a box (the panel is behind another tab) nothing is scrolled, and no event comes.
			set: (to: number) => {
				if (!box.shown) return;
				const at = Math.max(0, Math.min(to, max()));
				if (at === top) return;
				top = at;
				if (queued) return;
				queued = true;
				// The page says so with its next picture, not at once.
				setImmediate(() => ((queued = false), el.dispatchEvent(new FakeEvent("scroll"))));
			},
		},
	});
	Object.defineProperties(box, { scrollTop: { get: () => (el as unknown as Box).scrollTop, set: (v: number) => ((el as unknown as Box).scrollTop = v) }, end: { get: max } });
	return box;
}

const say = async (app: AppUnderTest, count: number): Promise<void> => {
	for (let i = 0; i < count; i++) {
		const before = app.plugin.session.segments.length;
		machine.recorder?.hear(speech(5));
		machine.recorder?.hear(silence(1));
		await until("the next sentence", () => app.plugin.session.segments.length > before);
		await tick(5);
	}
};
async function recording(): Promise<{ app: AppUnderTest; panel: Panel; box: Box }> {
	haveWhisper((n) => `Sentence number ${n} of the lecture about sorting.`);
	const app = await startPlugin({ settings: { summarizeOnStop: false } });
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	const el = panel.get(".lc-transcript");
	const box = laidOut(el, 60, () => el.children.length);
	await panel.press("Start recording");
	await until("recording", () => app.plugin.session.status === "recording");
	await say(app, 8);
	return { app, panel, box };
}

describe("the transcript in the panel", () => {
	it("follows the lecture while nobody scrolls", async () => {
		const { app, box } = await recording();
		expect(box.end).toBeGreaterThan(200);
		expect(box.scrollTop).toBe(box.end);
		await say(app, 1);
		expect(box.scrollTop).toBe(box.end);
	});

	it("stays where the student scrolled up to, through sentences, marks and typed notes", async () => {
		const { app, box } = await recording();
		box.scrollTop = 60;
		await tick(3);
		await say(app, 1);
		expect(box.scrollTop).toBe(60);
		await app.command("mark-important");
		await say(app, 1);
		expect(box.scrollTop).toBe(60);
	});

	it("follows again once the student is back at the end", async () => {
		const { app, box } = await recording();
		box.scrollTop = 60;
		await tick(3);
		await say(app, 1);
		box.scrollTop = box.end;
		await tick(3);
		await say(app, 2);
		expect(box.scrollTop).toBe(box.end);
	});

	it("goes on following when its box became smaller (Catch me up opened) and when the panel was behind another tab", async () => {
		const { app, box } = await recording();
		box.height = 90;
		await say(app, 1);
		expect(box.scrollTop).toBe(box.end);
		box.shown = false;
		await say(app, 3);
		box.shown = true;
		await say(app, 1);
		expect(box.scrollTop).toBe(box.end);
	});

	it("the next lecture begins at the end again", async () => {
		const { app, panel, box } = await recording();
		box.scrollTop = 60;
		await tick(3);
		await panel.press("Stop and write the note");
		await until("done", () => app.plugin.session.status === "done");
		await panel.type("Bio", "2026-03-03");
		await panel.press("Start recording");
		await until("recording", () => app.plugin.session.status === "recording");
		await say(app, 8);
		expect(box.scrollTop).toBe(box.end);
	});
});

describe("the summary in the panel", () => {
	it("stays where the student scrolled up to while it is written, and the next one is followed again", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		const el = panel.get(".lc-summary");
		const box = laidOut(el, 60, () => el.textContent.length / 10);
		const session = app.plugin.session as unknown as { status: string; emit(): void };
		const view = app.app.workspace.getLeavesOfType(app.plugin.app.workspace.getLeavesOfType("lecture-companion").length ? "lecture-companion" : "lecture-companion-view")[0]?.view as unknown as { appendSummary(d: string): void };
		session.status = "summarizing";
		session.emit();
		for (let i = 0; i < 10; i++) view.appendSummary("Merge sort is faster. ");
		await tick(3);
		expect(box.scrollTop).toBe(box.end);
		box.scrollTop = 120;
		await tick(3);
		view.appendSummary("Bubble sort is not.");
		await tick(3);
		expect(box.scrollTop).toBe(120);
		session.status = "done";
		session.emit();
		await tick();
		session.status = "summarizing";
		session.emit();
		for (let i = 0; i < 10; i++) view.appendSummary("Merge sort is faster. ");
		expect(box.scrollTop).toBe(box.end);
		session.status = "idle";
	});
});
void haveOllama;
