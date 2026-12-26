// A click on a time plays the recording it stands under, when a note holds several.
import { EditorState, StateField } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine, speech, type FakeRecorder, answerSpeech } from "./fake-machine";
import { editorInfoField } from "./obsidian-mock";
import { type FakeElement, makeEl } from "./fake-dom";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
/** A click on the n-th time that reads like this in the note, as in live preview. */
async function click(app: AppUnderTest, path: string, time: string, nth = 0): Promise<string> {
	const doc = app.read(path);
	let at = -1;
	for (let i = 0; i <= nth; i++) at = doc.indexOf(`[${time}]`, at + 1);
	if (at < 0) throw new Error(`no [${time}] in ${doc}`);
	const [, clicks] = (app.plugin as unknown as { editorExtensions: { domEventHandlers?: { mousedown(e: unknown, view: EditorView): boolean } }[][] }).editorExtensions[0] ?? [];
	const state = EditorState.create({ doc, extensions: [(editorInfoField as unknown as StateField<unknown>).init(() => ({ file: app.app.vault.getFileByPath(path) }))] });
	const view = { state, visibleRanges: [{ from: 0, to: 10 }], posAtDOM: () => at } as unknown as EditorView;
	const p = time.split(":").map(Number);
	const target = makeEl("span", { cls: "lc-timestamp", attr: { "data-lc-seconds": String(p.reduce((a, b) => a * 60 + b, 0)), "data-lc-at": String(at) } });
	clicks?.domEventHandlers?.mousedown({ target, altKey: false, button: 0, preventDefault: () => undefined }, view);
	await tick();
	return app.body.querySelector(".lc-player .lc-player-label")?.textContent ?? "none";
}
async function record(app: AppUnderTest, sec: number, words: string): Promise<void> {
	answerSpeech((n) => `${words} ${n}, with enough words in it to be read again.`);
	const panel = await app.panel();
	const s = app.plugin.session;
	await panel.press(t("panel.record"));
	await until("the recording", () => s.status === "recording");
	(machine.recorder as unknown as FakeRecorder).hear(speech(sec));
	await panel.press(t("panel.stop"));
	await until("the end", () => s.status === "done");
}

describe("two recordings, made by the student", () => {
	it("a test of ten seconds, then the lecture: what plays", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await record(app, 10, "Test");
		await record(app, 100, "Lecture");
		const md = app.read(NOTE);
		const embeds = [...md.matchAll(/!\[\[([^\]]+)\]\]/g)].map((m) => m[1]);
		expect(await click(app, NOTE, "1:20")).toBe(embeds[1]);
		expect(await click(app, NOTE, "0:00", 0)).toBe(embeds[0]);
		expect(await click(app, NOTE, "0:00", 1)).toBe(embeds[1]);
		// reading view
		const el = makeEl("div", { text: "**[1:20]** Lecture" });
		for (const process of (app.plugin as unknown as { postProcessors: ((el: FakeElement, ctx: { sourcePath: string }) => unknown)[] }).postProcessors) process(el, { sourcePath: NOTE });
		el.querySelector(".lc-timestamp")?.click();
		await tick();
		expect(app.body.querySelector(".lc-player .lc-player-label")?.textContent).toBe(embeds[1]);
	});
	it("one course note with a section for each day", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false, noteMode: "per-course-section" } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await record(app, 60, "Monday");
		await panel.type("Bio", "2026-03-04");
		await record(app, 100, "Wednesday");
		const path = app.paths().find((p) => p.endsWith("Bio.md")) ?? "";
		const md = app.read(path);
		const embeds = [...md.matchAll(/!\[\[([^\]]+webm)\]\]/g)].map((m) => m[1]);
		expect(await click(app, path, "1:20")).toBe(embeds[1]);
		expect(await click(app, path, "0:20", 1)).toBe(embeds[1]);
		expect(await click(app, path, "0:20", 0)).toBe(embeds[0]);
	});
});
