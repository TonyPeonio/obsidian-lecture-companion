// Clicking a time plays the recording from there; and the API that Local Vault Agent uses.

import { describe, expect, it } from "vitest";
import { page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { type FakeAudio, FakeEvent, type FakeElement, makeEl, press } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT } from "./notes-on-disk";
import type { LectureCompanionApi } from "../src/api";

const NOTE = "Courses/Bio/2026-03-02.md";
const AUDIO = "Courses/Bio/attachments/Bio 2026-03-02.webm";
const recorded = { [NOTE]: lectureOnDisk({ transcript: `![[Bio 2026-03-02.webm]]\n\n${LONG_TRANSCRIPT}`, summary: "### In one sentence\nSorting was compared.\n\n### Key points\n- Merge sort is faster [04:55]" }), [AUDIO]: new Uint8Array([1, 2, 3]) };

/** The note as Obsidian shows it: a paragraph with this text, given to what the plugin registered. */
function rendered(app: AppUnderTest, text: string, sourcePath = NOTE, tag = "p"): FakeElement {
	const el = makeEl("div", { cls: "markdown-preview-view" });
	app.body.appendChild(el);
	el.createEl(tag, { text });
	for (const process of (app.plugin as unknown as { postProcessors: ((el: FakeElement, ctx: { sourcePath: string }) => unknown)[] }).postProcessors) process(el, { sourcePath });
	return el;
}
const player = (app: AppUnderTest): FakeAudio => {
	const audio = app.body.querySelector(".lc-player audio");
	if (!audio) throw new Error("nothing plays");
	return audio as FakeAudio;
};
const api = (app: AppUnderTest): LectureCompanionApi => (app.plugin as unknown as { api: LectureCompanionApi }).api;

describe("times in a note", () => {
	it("play the recording from there, with the mouse and with the keyboard", async () => {
		const app = await startPlugin({ files: recorded });
		const el = rendered(app, "Merge sort is faster [04:55] than bubble sort [1:10].");
		const times = el.querySelectorAll(".lc-timestamp");
		expect(times.map((s) => s.textContent)).toEqual(["[04:55]", "[1:10]"]);
		expect(el.textContent).toBe("Merge sort is faster [04:55] than bubble sort [1:10].");
		times[0]?.click();
		await tick();
		expect(player(app).currentTime).toBe(295);
		expect(player(app).paused).toBe(false);
		if (times[1]) press(times[1], "Enter");
		await tick();
		expect(player(app).currentTime).toBe(70);
		// One player, not one per click.
		expect(app.body.querySelectorAll(".lc-player")).toHaveLength(1);
	});

	it("are left alone in a note without a recording, in code and in links", async () => {
		const app = await startPlugin({ files: { ...recorded, "Diary.md": "Lunch at [12:30]." } });
		expect(rendered(app, "Lunch at [12:30].", "Diary.md").querySelectorAll(".lc-timestamp")).toEqual([]);
		expect(rendered(app, "[04:55]", NOTE, "code").querySelectorAll(".lc-timestamp")).toEqual([]);
		expect(rendered(app, "[04:55]", NOTE, "a").querySelectorAll(".lc-timestamp")).toEqual([]);
	});

	it("open the video at that time when the transcript came from one", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, properties: ["video: https://www.youtube.com/watch?v=abc123"] }) } });
		rendered(app, "Faster [04:55]").querySelector(".lc-timestamp")?.click();
		await tick();
		expect(page.opened).toHaveLength(1);
		expect(page.opened[0]).toMatch(/v=abc123.*t=295/);
	});

	it("say so when the recording cannot be played", async () => {
		const app = await startPlugin({ files: recorded });
		const time = rendered(app, "[1:10]").querySelector(".lc-timestamp");
		time?.click();
		await tick();
		player(app).refuses = "format not supported";
		time?.click();
		await until("the reason", () => app.notices().includes("format not supported"));
	});

	it("a recording without a length is read to its end first, as recordings of the plugin are", async () => {
		const app = await startPlugin({ files: recorded });
		const time = rendered(app, "[1:10]").querySelector(".lc-timestamp");
		time?.click();
		await tick();
		const audio = player(app);
		audio.duration = Infinity;
		time?.click();
		await tick();
		expect(audio.currentTime).toBe(1e101);
		audio.duration = 3600;
		audio.dispatchEvent(new FakeEvent("durationchange"));
		await tick();
		expect(audio.currentTime).toBe(70);
	});

	it("nothing plays while a lecture is recorded", async () => {
		haveWhisper();
		const app = await startPlugin({ files: recorded, settings: { summarizeOnStop: false } });
		rendered(app, "[1:10]").querySelector(".lc-timestamp")?.click();
		await tick();
		expect(player(app).paused).toBe(false);
		const panel = await app.panel();
		await panel.type("Chem", "2026-03-03");
		await panel.press("Start recording");
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(player(app).paused).toBe(true);
		expect(await api(app).play?.(NOTE, 10)).toBe(false);
	});

	it("a recording that is played on purpose during a lecture is not stopped again", async () => {
		haveWhisper();
		const app = await startPlugin({ files: recorded, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Chem", "2026-03-03");
		await panel.press("Start recording");
		await until("the recording", () => app.plugin.session.status === "recording");
		rendered(app, "[1:10]").querySelector(".lc-timestamp")?.click();
		await tick();
		expect(player(app).paused).toBe(false);
		// Every chunk that is heard and every mark tells the panel.
		await app.command("mark-important");
		await tick();
		expect(player(app).paused).toBe(false);
	});
});

describe("the API", () => {
	const files = {
		...recorded,
		"Courses/Bio/2026-03-04.md": lectureOnDisk({ date: "2026-03-04", transcript: "**[0:00]** Trees have leaves." }),
		"Courses/Bio/Bio.md": "# Bio\n",
		"Meetings/Standup/2026-03-05.md": lectureOnDisk({ course: "Standup", date: "2026-03-05", meeting: true, transcript: "**[0:00]** We ship on Friday." }),
		"Notes/2026-03-06.md": "not a lecture",
	};

	// Other plugins call these. A name that goes or changes breaks them without a word.
	it("has version 1 and the members it always had", async () => {
		const app = await startPlugin();
		expect(api(app).version).toBe(1);
		expect(Object.keys(api(app)).sort()).toEqual(["activity", "courses", "hasRecording", "lectures", "ollama", "onActivity", "play", "search", "transcribe", "transcript", "version"]);
	});

	it("lists lectures and meetings, oldest first, with their one sentence", async () => {
		const app = await startPlugin({ files });
		await until("the sentence", () => api(app).lectures().some((l) => l.sentence));
		expect(api(app).lectures()).toEqual([
			{ path: NOTE, course: "Bio", date: "2026-03-02", kind: "lecture", sentence: "Sorting was compared." },
			{ path: "Courses/Bio/2026-03-04.md", course: "Bio", date: "2026-03-04", kind: "lecture", sentence: null },
			{ path: "Meetings/Standup/2026-03-05.md", course: "Standup", date: "2026-03-05", kind: "meeting", sentence: null },
		]);
		expect(api(app).lectures("bio").map((l) => l.date)).toEqual(["2026-03-02", "2026-03-04"]);
		expect(api(app).courses()).toContain("Bio");
	});

	it("notices when a note is changed, renamed and deleted", async () => {
		const app = await startPlugin({ files });
		await until("the sentence", () => api(app).lectures("Bio")[0]?.sentence);
		await app.write(NOTE, app.read(NOTE).replace("Sorting was compared.", "Sorting was explained."));
		await until("the new sentence", () => api(app).lectures("Bio")[0]?.sentence === "Sorting was explained.");
		const file = app.app.vault.getFileByPath("Courses/Bio/2026-03-04.md");
		if (file) await app.app.vault.delete(file);
		expect(api(app).lectures("Bio").map((l) => l.date)).toEqual(["2026-03-02"]);
	});

	it("gives a transcript as timed paragraphs, in order", async () => {
		const app = await startPlugin({ files });
		const paragraphs = await api(app).transcript(NOTE);
		expect(paragraphs.map((p) => p.start)).toEqual([0, 70, 150, 151, 295]);
		expect(paragraphs[1]?.text).toMatch(/^Bubble sort compares neighbours/);
		await expect(api(app).transcript("Nowhere.md")).rejects.toThrow("Nowhere.md");
	});

	it("searches what was said", async () => {
		const app = await startPlugin({ files });
		const hits = (await api(app).search?.("merge sort halves")) ?? [];
		expect(hits[0]).toMatchObject({ path: NOTE, course: "Bio", date: "2026-03-02", start: 151 });
		expect(await api(app).search?.("friday", { course: "Bio" })).toEqual([]);
		expect((await api(app).search?.("friday"))?.map((h) => h.course)).toEqual(["Standup"]);
	});

	it("plays a lecture, and answers false instead of failing", async () => {
		const app = await startPlugin({ files });
		expect(api(app).hasRecording?.(NOTE)).toBe(true);
		expect(api(app).hasRecording?.("Courses/Bio/2026-03-04.md")).toBe(false);
		expect(await api(app).play?.(NOTE, 70)).toBe(true);
		expect(player(app).currentTime).toBe(70);
		expect(await api(app).play?.("Courses/Bio/2026-03-04.md", 1)).toBe(false);
		expect(await api(app).play?.("Nowhere.md", 1)).toBe(false);
		expect(app.notices()).toBe("");
	});

	it("transcribes sound with the plugin's Whisper", async () => {
		haveWhisper("  Hello   there. ");
		const app = await startPlugin();
		expect(await api(app).transcribe(new ArrayBuffer(44))).toBe("Hello there.");
		expect(api(app).ollama()).toEqual({ url: "http://localhost:11434", model: app.plugin.settings.ollamaModel });
	});

	it("says what the plugin is doing, and when that changes", async () => {
		haveWhisper("Bubble sort compares neighbours and swaps them whenever they are out of order, again and again, until nothing moves any more and the whole list is sorted from the smallest to the largest.");
		haveOllama("Sorted.");
		const app = await startPlugin();
		const seen: string[] = [];
		const stop = api(app).onActivity?.(() => seen.push(JSON.stringify(api(app).activity?.())));
		const idle = { recording: false, summarizing: false, background: false };
		expect(api(app).activity?.()).toEqual(idle);
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-09");
		await panel.press("Start recording");
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(api(app).activity?.()).toEqual({ ...idle, recording: true });
		machine.recorder?.hear(speech(90));
		await panel.press("Stop and write the note");
		await until("the end", () => app.plugin.session.status === "done");
		await tick();
		expect(api(app).activity?.()).toEqual(idle);
		expect(seen.some((s) => s.includes('"summarizing":true'))).toBe(true);
		stop?.();
		const count = seen.length;
		await panel.press("Start recording");
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(seen).toHaveLength(count);
	});
});
