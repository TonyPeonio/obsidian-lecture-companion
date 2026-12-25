// Times in a note that is being edited (live preview): marked in the editor, and clicked there. The
// editor's own state is used, with the little of its view that the plugin asks for.

import { EditorState, StateField } from "@codemirror/state";
import type { DecorationSet, EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { page, startPlugin, tick, type AppUnderTest } from "./plugin-app";
import { editorInfoField } from "./obsidian-mock";
import { type FakeAudio, makeEl } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT } from "./notes-on-disk";

const NOTE = "Courses/Bio/2026-03-02.md";
const files = { [NOTE]: lectureOnDisk({ transcript: `![[Bio 2026-03-02.webm]]\n\n${LONG_TRANSCRIPT}` }), "Courses/Bio/attachments/Bio 2026-03-02.webm": new Uint8Array([1]), "Diary.md": "Lunch at [12:30]." };

interface Marks {
	decorations: DecorationSet;
	update(u: { docChanged: boolean; viewportChanged: boolean; view: EditorView }): void;
}
interface Registered {
	create(view: EditorView): Marks;
	domEventHandlers?: { mousedown(e: unknown, view: EditorView): boolean };
}

/** The editor with this text of this note; `shown`: the part that is on the screen. */
function editor(app: AppUnderTest, text: string, path: string | null, shown?: { from: number; to: number }) {
	const [marks, clicks] = (app.plugin as unknown as { editorExtensions: Registered[][] }).editorExtensions[0] ?? [];
	if (!marks || !clicks?.domEventHandlers) throw new Error("no editor extension is registered");
	const state = EditorState.create({ doc: text, extensions: [(editorInfoField as unknown as StateField<unknown>).init(() => (path ? { file: app.app.vault.getFileByPath(path) } : null))] });
	const view = { state, visibleRanges: [shown ?? { from: 0, to: text.length }] } as unknown as EditorView;
	const value = marks.create(view);
	const marked = (from: Marks = value, doc = text): string[] => {
		const out: string[] = [];
		from.decorations.between(0, doc.length, (a, b, d) => void out.push(`${doc.slice(a, b)} ${String((d.spec as { attributes: Record<string, string> }).attributes["data-lc-seconds"])}`));
		return out;
	};
	const click = (seconds: string | null, o: { altKey?: boolean; button?: number } = {}): boolean => {
		const target = makeEl("span", seconds === null ? {} : { cls: "lc-timestamp", attr: { "data-lc-seconds": seconds } });
		return clicks.domEventHandlers?.mousedown({ target, altKey: false, button: 0, preventDefault: () => undefined, ...o }, view) ?? false;
	};
	return { value, view, marked, click };
}

describe("times in the editor", () => {
	it("are marked with their seconds, only where the text is on the screen", async () => {
		const app = await startPlugin({ files });
		const text = "Faster [04:55], slower [1:10].";
		expect(editor(app, text, NOTE).marked()).toEqual(["[04:55] 295", "[1:10] 70"]);
		expect(editor(app, text, NOTE, { from: 0, to: 16 }).marked()).toEqual(["[04:55] 295"]);
	});

	it("are not marked in a note without a recording, or in an editor without a file", async () => {
		const app = await startPlugin({ files });
		expect(editor(app, "Lunch at [12:30].", "Diary.md").marked()).toEqual([]);
		expect(editor(app, "[12:30]", null).marked()).toEqual([]);
	});

	it("follow what is typed", async () => {
		const app = await startPlugin({ files });
		const { value, view, marked } = editor(app, "[1:10]", NOTE);
		const now = "[1:10] and [2:31]";
		const state = view.state.update({ changes: { from: 6, insert: " and [2:31]" } }).state;
		const next = { state, visibleRanges: [{ from: 0, to: now.length }] } as unknown as EditorView;
		value.update({ docChanged: false, viewportChanged: false, view: next });
		expect(marked(value, now)).toHaveLength(1);
		value.update({ docChanged: true, viewportChanged: false, view: next });
		expect(marked(value, now)).toEqual(["[1:10] 70", "[2:31] 151"]);
	});

	it("a click plays from there; with Alt, or beside a time, the cursor is placed as usual", async () => {
		const app = await startPlugin({ files });
		const { click } = editor(app, "[04:55]", NOTE);
		expect(click("295", { altKey: true })).toBe(false);
		expect(click("295", { button: 2 })).toBe(false);
		expect(click(null)).toBe(false);
		await tick();
		expect(app.body.querySelector(".lc-player")).toBeNull();
		expect(click("295")).toBe(true);
		await tick();
		expect((app.body.querySelector(".lc-player audio") as FakeAudio | null)?.currentTime).toBe(295);
		expect(page.opened).toEqual([]);
	});

	it("the player is closed with its button, and gone with the plugin", async () => {
		const app = await startPlugin({ files });
		editor(app, "[04:55]", NOTE).click("295");
		await tick();
		const wrap = app.body.querySelector(".lc-player");
		wrap?.querySelector(".lc-player-close")?.click();
		expect(wrap?.hasClass("is-hidden")).toBe(true);
		expect((wrap?.querySelector("audio") as FakeAudio | null)?.paused).toBe(true);
		app.unload();
		expect(app.body.querySelector(".lc-player")).toBeNull();
	});
});
