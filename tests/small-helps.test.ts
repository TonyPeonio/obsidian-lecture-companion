// Small helps on the way: the first start, a missing microphone, time left, copied transcripts, the offer of flashcards.
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { environment } from "./obsidian-mock";
import type { FakeElement } from "./fake-dom";
import { TranscriptionPipeline, isNoiseMarker } from "../src/core/audio/pipeline";
import { parseCaptions } from "../src/core/captions";
import { renderTranscript } from "../src/core/transcript";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const SUMMARY = "### In one sentence\nCells.\n\n### Questions to review\n1. What is a cell?\n2. What is a membrane?";
const words = (n: number): string => `Sentence ${n} of the lecture, with enough words in it to be summarized.`;
/** The button of a notice. */
const noticeButton = (label: string): FakeElement | undefined =>
	environment.notices
		.filter((n) => !n.hidden)
		.flatMap((n) => n.messageEl.querySelectorAll("button"))
		.find((b) => b.textContent === label);
const record = async (app: AppUnderTest, panel: Panel, sec: number): Promise<void> => {
	const s = app.plugin.session;
	await panel.type("Bio", "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => s.status === "recording");
	machine.recorder?.hear(speech(sec));
	await panel.press(t("panel.stop"));
};

describe("the first start", () => {
	it("says that a setup is to be done, until the checklist was open once", async () => {
		const app = await startPlugin({ settings: { setupShown: false } });
		expect(app.notices()).toContain(t("notice.welcome"));
		noticeButton(t("notice.welcomeButton"))?.click();
		await until("the checklist", () => app.modals.length === 1);
		expect(app.saved().setupShown).toBe(true);
		app.unload();
		environment.notices.length = 0;
		const again = await startPlugin({ settings: { setupShown: true } });
		expect(again.notices()).not.toContain(t("notice.welcome"));
	});
});

describe("flashcards", () => {
	it("are offered once, after the first summary with questions", async () => {
		haveWhisper(words);
		haveOllama((r) => (JSON.stringify(r.messages).includes("flashcard") ? "1. The unit of life.\n2. Its skin." : SUMMARY));
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel, 120);
		await until("the summary", () => app.plugin.session.status === "done");
		expect(app.notices()).toContain(t("notice.offerCards"));
		expect(app.read(NOTE)).not.toContain("## Flashcards");
		noticeButton(t("notice.offerCardsButton"))?.click();
		await until("the cards", () => app.read(NOTE).includes("What is a cell?::The unit of life."));
		environment.notices.length = 0;
		await until("the end", () => !app.plugin.session.isBusy);
		await app.plugin.session.summarize();
		expect(app.notices()).not.toContain(t("notice.offerCards"));
	});
	it("are not offered to someone who has them made", async () => {
		haveWhisper(words);
		haveOllama((r) => (JSON.stringify(r.messages).includes("flashcard") ? "1. The unit of life." : SUMMARY));
		const app = await startPlugin({ settings: { flashcards: true } });
		await record(app, await app.panel(), 120);
		await until("the summary", () => app.plugin.session.status === "done");
		expect(app.notices()).not.toContain(t("notice.offerCards"));
	});
});

describe("a lecture that is far behind when it ends", () => {
	it("says how long it still takes, and can go on in the background", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-03-02T10:00:00") });
		haveWhisper();
		machine.audio = 40 * 60;
		let n = 0;
		answer(/\/inference$/, async () => {
			await new Promise((r) => setTimeout(r, 10_000));
			const text = words(n++);
			return { json: { text, segments: [{ start: 0, end: 15, text, no_speech_prob: 0 }] } };
		});
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		const s = app.plugin.session;
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		for (let i = 0; i < 10 && s.status !== "recording"; i++) await vi.advanceTimersByTimeAsync(1000);
		machine.recorder?.hear(speech(40 * 60));
		await tick();
		await panel.press(t("panel.stop"));
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(s.status).toBe("finishing");
		// 40 minutes of speech at ten seconds a piece.
		expect(s.leftSec).toBeGreaterThan(60);
		expect(panel.el.textContent).toContain(t("panel.minutesLeft", { minutes: Math.round((s.leftSec ?? 0) / 60) }));
		await panel.press(t("panel.background"));
		await vi.advanceTimersByTimeAsync(2000);
		expect(s.isBusy).toBe(false);
		expect(app.plugin.waiting?.count).toBe(1);
		expect(panel.buttons()).not.toContain(t("panel.background"));
		for (let i = 0; i < 60 && app.plugin.waiting?.count; i++) await vi.advanceTimersByTimeAsync(60_000);
		expect(app.read(NOTE)).not.toContain("⚠");
		expect(app.plugin.waiting?.count).toBe(0);
	}, 60_000);
});

describe("the computer while a lecture is finished", () => {
	it("is kept awake until the note is written, and only then", async () => {
		const locks: { released: boolean }[] = [];
		haveWhisper(words);
		let done: () => void = () => undefined;
		haveOllama(() => new Promise((resolve) => (done = () => resolve(SUMMARY))));
		const app = await startPlugin();
		Object.assign(navigator, { wakeLock: { request: async () => (locks.push({ released: false, release: async function (this: { released: boolean }) { this.released = true; } } as never), locks.at(-1)) } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(locks).toHaveLength(0);
		machine.recorder?.hear(speech(120));
		await panel.press(t("panel.stop"));
		await until("the summary", () => app.plugin.session.status === "summarizing");
		await tick();
		expect(locks.filter((l) => !l.released)).toHaveLength(1);
		done();
		await until("the end", () => app.plugin.session.status === "done");
		await tick();
		expect(locks.filter((l) => !l.released)).toHaveLength(0);
	});
});

describe("a transcript copied from Teams, Word or Otter", () => {
	const copied = "Ada Lovelace   0:03\nGood morning, today we sort.\n\nSam Lee   0:10\nIs it stable?\nAda Lovelace\t0:14\nYes it is.\n";
	it("has the name before the time", () => {
		expect(parseCaptions(copied)).toMatchObject({
			speakers: ["Ada Lovelace", "Sam Lee"],
			segments: [
				{ start: 3, text: "Ada Lovelace: Good morning, today we sort." },
				{ start: 10, text: "Sam Lee: Is it stable?" },
				{ start: 14, text: "Ada Lovelace: Yes it is." },
			],
		});
	});
	it("is told from notes with times in them", () => {
		expect(parseCaptions("Meet at the library  3:15\nBring the book\n", true)).toBeNull();
		expect(parseCaptions("We meet at 3:15\nand leave at 4:10")).toBeNull();
	});
	// The web pages of Teams and Zoom put the name above the time.
	const above = "Ada Lovelace\n0:03\nGood morning, today we sort.\nWe begin with lists.\n\nSam Lee\n0:10\nIs it stable?\n\nAda Lovelace\n0:14\nYes it is.\n\nSam Lee\n0:20\nThank you.\n\nAda Lovelace\n0:25\nThen we go on.\n";
	const same = {
		speakers: ["Ada Lovelace", "Sam Lee"],
		segments: [
			{ start: 3, text: "Ada Lovelace: Good morning, today we sort. We begin with lists." },
			{ start: 10, text: "Sam Lee: Is it stable?" },
			{ start: 14, text: "Ada Lovelace: Yes it is." },
			{ start: 20, text: "Sam Lee: Thank you." },
			{ start: 25, text: "Ada Lovelace: Then we go on." },
		],
	};
	it("has the name above the time", () => {
		expect(parseCaptions(above)).toMatchObject(same);
		expect(parseCaptions(above, true)).toMatchObject(same);
		const once = above.split("\n").slice(0, 9).join("\n");
		// Each of the two speaks once: a name cannot be told from words.
		expect(parseCaptions(once)?.speakers).toEqual([]);
	});
	it("has the time in words beside it, for screen readers", () => {
		const spoken = above.replace(/^(.+)\n0:(\d+)$/gm, (_all, name: string, sec: string) => `${name}\n0 minutes ${Number(sec)} seconds\n0:${sec}\n${name} 0 minutes ${Number(sec)} seconds`);
		expect(spoken).toContain("Sam Lee 0 minutes 10 seconds");
		expect(parseCaptions(spoken)).toMatchObject(same);
	});
	it("one person who speaks throughout is not named in the text", () => {
		const alone = "Ada Lovelace\n0:03\nGood morning.\nAda Lovelace\n0:09\nWe sort lists today.\nAda Lovelace\n1:04\nBubble sort is slow.";
		expect(parseCaptions(alone)).toMatchObject({ speakers: ["Ada Lovelace"], segments: [{ text: "Good morning." }, { text: "We sort lists today." }, { text: "Bubble sort is slow." }] });
	});
	it("a video's words between the times are no names", () => {
		const video = "0:00\nwelcome back everyone\ntoday we sort\n0:05\nokay\nso bubble sort\n0:11\nokay\ntoday we sort\n0:16\nis slow";
		expect(parseCaptions(video)?.segments.map((s) => s.text)).toEqual(["welcome back everyone today we sort", "okay so bubble sort", "okay today we sort", "is slow"]);
	});
});

describe("Whisper over the noise of a break", () => {
	const run = async (answers: string[]): Promise<{ text: string; prompts: (string | undefined)[] }> => {
		const prompts: (string | undefined)[] = [];
		const n = answers.length;
		const p = new TranscriptionPipeline(async (_w, o) => {
			prompts.push(o.prompt);
			const text = answers.shift() ?? "";
			return { text, segments: [{ start: 0, end: 15, text }] };
		});
		for (let i = 0; i < n; i++) p.enqueue({ pcm: new Float32Array(15 * 16000).fill(0.1), startSec: i * 15, endSec: (i + 1) * 15, silent: false });
		await p.drain();
		return { text: renderTranscript(p.segments), prompts };
	};
	it("the same few words again and again are written once, and do not lead the next words", async () => {
		const r = await run(["So much for sorting, we take a break.", ...Array<string>(12).fill("Thank you."), "Now we look at graphs and trees."]);
		expect(r.text.match(/Thank you\./g)).toHaveLength(1);
		expect(r.text).toContain("Now we look at graphs");
		expect(r.prompts.at(-1)).toBeUndefined();
	});
	it("longer sentences and other words stay", async () => {
		const r = await run(["Yes.", "No.", "Yes.", "The next node is visited now.", "The next node is visited now."]);
		expect(r.text.match(/Yes\./g)).toHaveLength(2);
	});
	it("sounds in stars and several in a row are no words", () => {
		for (const s of ["*Musik*", "[BLANK_AUDIO] [BLANK_AUDIO]", "(music) *applause*"]) expect(isNoiseMarker(s), s).toBe(true);
		for (const s of ["*x* is a variable", "(a) is the first case", "2 * 3 * 4"]) expect(isNoiseMarker(s), s).toBe(false);
	});
});
