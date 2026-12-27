// The next class begins while the last lecture is still being finished, and files that are transcribed: nothing is lost, nothing waits.
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, answerSpeech, haveOllama, haveWhisper, machine, requestsTo, speech, type FakeRecorder } from "./fake-machine";
import { FakeEvent } from "./fake-dom";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
async function choose(panel: Panel, name = "lecture.m4a", bytes: BlobPart = new Uint8Array([1, 2, 3])): Promise<void> {
	const input = panel.get("input.lc-file-input");
	Object.assign(input, { files: [new File([bytes], name)] });
	input.dispatchEvent(new FakeEvent("change"));
	await tick();
}
const ready = async (app: AppUnderTest): Promise<Panel> => {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	return panel;
};
const settled = (app: AppUnderTest): Promise<void> => until("the end", () => !app.plugin.session.isBusy && ["done", "error"].includes(app.plugin.session.status), 40_000);
const words = (n: number): string => `Sentence ${n} of the lecture, with enough words in it to be summarized.`;
const said = (text: string) => ({ json: { text, segments: [{ start: 0, end: 15, text, no_speech_prob: 0 }] } });
const api = { speechProvider: "api" as const, speechApiUrl: "https://speech.example/v1", speechApiKey: "test-key" };
const transcript = (app: AppUnderTest): string => section(app.read(NOTE), "Transcript");
const mic = (): FakeRecorder => machine.recorder as unknown as FakeRecorder;

describe("an import when the service goes away", () => {
	it("keeps what is missing for later, and makes no summary of a part", async () => {
		let n = 0;
		let used = true;
		answer(/speech\.example\/v1\/audio\/transcriptions/, () => (++n > 15 && used ? { status: 429, headers: { "retry-after": "1200" }, json: { error: { message: "Rate limit reached for seconds of audio per hour" } } } : said(words(n))));
		const asked: string[] = [];
		haveOllama((r) => (asked.push(r.messages.map((m) => m.content).join("\n")), "**In one sentence:** x"));
		machine.audio = 10 * 60;
		const app = await startPlugin({ settings: api });
		await choose(await ready(app));
		await settled(app);
		expect(transcript(app).split("\n\n").at(-1)).toBe("**[5:00]** ⚠ Not transcribed (5:00–10:00)");
		expect(requestsTo("speech.example").length).toBeLessThan(25);
		expect(asked).toHaveLength(0);
		expect(app.plugin.waiting?.count).toBe(1);
		used = false;
		await app.plugin.waiting?.run(true);
		await until("the list", () => app.plugin.waiting?.count === 0, 20_000);
		expect(transcript(app)).not.toContain("⚠");
		expect(asked).toHaveLength(1);
	}, 90_000);
});

describe("Obsidian is closed while a file is transcribed", () => {
	it("the note says what is missing, and has the recording", async () => {
		haveWhisper();
		let n = 0;
		answer(/\/inference$/, () => (++n > 4 ? new Promise(() => undefined) : said(words(n))));
		machine.audio = 300;
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const app = await startPlugin();
		await choose(await ready(app));
		await until("the fifth chunk", () => n > 4);
		vi.advanceTimersByTime(61_000);
		await tick();
		vi.useRealTimers();
		const files: Record<string, string | Uint8Array> = {};
		for (const p of app.paths()) files[p] = app.read(p);
		const local = Object.fromEntries([...(app.app as unknown as { localStorage: Map<string, string> }).localStorage].map(([k, v]) => [k, JSON.parse(v) as unknown]));
		const again = await startPlugin({ files, local });
		await tick(50);
		expect(transcript(again)).toMatch(/!\[\[lecture\.m4a\]\]/);
		expect(transcript(again)).toContain("**[1:20]** ⚠ Not transcribed (1:20–end)");
		expect(again.plugin.waiting?.count).toBe(1);
		haveOllama("**In one sentence:** x");
		answerSpeech((i) => `Later sentence ${i} of the lecture, with enough words in it.`);
		await again.plugin.waiting?.run(true);
		expect(transcript(again)).not.toContain("⚠");
		app.unload();
	}, 90_000);
	it("an import that ends well reads as before", async () => {
		haveWhisper(words);
		haveOllama("**In one sentence:** x");
		machine.audio = 100;
		const app = await startPlugin();
		await choose(await ready(app));
		await settled(app);
		expect(transcript(app)).toBe(`![[lecture.m4a]]\n\n${[0, 1, 2, 3, 4].map((i) => `**[${Math.floor((i * 20) / 60)}:${String((i * 20) % 60).padStart(2, "0")}]** ${words(i)}`).join("\n\n")}`);
		expect(app.paths().filter((p) => p.endsWith(".m4a"))).toHaveLength(1);
	}, 90_000);
});

describe("the same recording again", () => {
	it("its new transcript takes the place of the old one", async () => {
		haveWhisper((n) => `Wrong words number ${n} in English that nobody said here.`);
		const asked: string[] = [];
		haveOllama((r) => (asked.push(r.messages.map((m) => m.content).join("\n")), "**In one sentence:** x"));
		const app = await startPlugin();
		const panel = await ready(app);
		// Recorded live, with a mark and a typed note, and then what the troubleshooting page says.
		const s = app.plugin.session;
		await panel.press(t("panel.record"));
		await until("the recording", () => s.status === "recording");
		mic().hear(speech(50));
		s.mark("important");
		s.note("on the exam");
		mic().hear(speech(50));
		await panel.press(t("panel.stop"));
		await settled(app);
		const audio = app.paths().find((p) => p.endsWith(".webm")) ?? "";
		answerSpeech((n) => `Richtige Worte Nummer ${n} auf Deutsch, wie sie heute in der Vorlesung gesagt wurden.`);
		machine.audio = 100;
		const bytes = app.app.vault.adapter.files.get(audio)?.data as unknown as BlobPart;
		await choose(panel, audio.split("/").pop(), bytes);
		expect(app.modal.contentEl.textContent).toContain(audio.split("/").pop());
		await app.press(t("again.replace"));
		await settled(app);
		expect(transcript(app)).not.toContain("Wrong words");
		expect(transcript(app)).toContain("on the exam");
		expect(transcript(app)).toContain("⭐ Important");
		expect(app.paths().filter((p) => p.endsWith(".webm"))).toHaveLength(1);
		expect(asked.at(-1)).not.toContain("Wrong words");
	}, 90_000);
});

describe("the next class", () => {
	const pending: (() => void)[] = [];
	function slowWhisper(): void {
		haveWhisper();
		pending.length = 0;
		answer(/\/inference$/, () => new Promise((resolve) => pending.push(() => resolve(said("Some words that were said.")))));
	}
	const answers = async (times: number): Promise<void> => {
		for (let i = 0; i < times; i++) {
			pending.splice(0).forEach((f) => f());
			await tick();
		}
	};
	/** Presses Record for the next class. */
	async function nextClass(app: AppUnderTest, panel: Panel): Promise<void> {
		const s = app.plugin.session;
		expect(panel.buttons()).toContain(t("panel.record"));
		expect(panel.course.disabled).toBe(false);
		expect(app.offers("start-recording")).toBe(true);
		await panel.type("Chem", "2026-03-02");
		await panel.press(t("panel.record"));
		// The request in flight is not answered: the class does not wait for it.
		await until("the next recording", () => s.status === "recording" && s.course === "Chem", 3_000);
		expect([s.status, s.course]).toEqual(["recording", "Chem"]);
	}
	it("is recorded while the last one is still being written down", async () => {
		slowWhisper();
		const app = await startPlugin();
		const panel = await ready(app);
		const s = app.plugin.session;
		await panel.press(t("panel.record"));
		await until("the recording", () => s.status === "recording");
		mic().hear(speech(10 * 60));
		await tick();
		await panel.press(t("panel.stop"));
		await until("finishing", () => s.status === "finishing" && pending.length > 0);
		await nextClass(app, panel);
		expect(app.plugin.waiting?.count).toBe(1);
		expect(transcript(app)).toContain("⚠ Not transcribed (0:00–10:00)");
		mic().hear(speech(30));
		answerSpeech("Chemistry words that were said in class.");
		await answers(20);
		await panel.press(t("panel.stop"));
		await answers(60);
		await until("the end", () => !s.isBusy, 10_000);
		expect(section(app.read("Courses/Chem/2026-03-02.md"), "Transcript")).toContain("Chemistry words");
		// The answer that came late is in neither note.
		expect(section(app.read("Courses/Chem/2026-03-02.md"), "Transcript")).not.toContain("Some words that were said");
	}, 90_000);
	it("is recorded while a file is transcribed", async () => {
		slowWhisper();
		machine.audio = 10 * 60;
		const app = await startPlugin();
		const panel = await ready(app);
		await choose(panel, "last-week.m4a");
		await until("transcribing", () => app.plugin.session.status === "transcribing" && pending.length > 0);
		await nextClass(app, panel);
		expect(app.plugin.waiting?.count).toBe(1);
		expect(transcript(app)).toBe("![[last-week.m4a]]\n\n**[0:00]** ⚠ Not transcribed (0:00–10:00)");
	}, 90_000);
	it("is asked about while the last one is still being written down", async () => {
		slowWhisper();
		const app = await startPlugin();
		const panel = await ready(app);
		const s = app.plugin.session;
		await panel.press(t("panel.record"));
		await until("the recording", () => s.status === "recording");
		mic().hear(speech(5 * 60));
		await panel.press(t("panel.stop"));
		await until("finishing", () => s.status === "finishing" && pending.length > 0);
		await app.plugin.recordNow("Chem");
		await until("the next recording", () => s.status === "recording" && s.course === "Chem", 2_000);
		expect(s.course).toBe("Chem");
	}, 90_000);
	it("is recorded while the summary of the last one is being written", async () => {
		haveWhisper(words);
		let summaries = 0;
		answer(/\/api\/chat$/, (r) => {
			summaries++;
			return new Promise((_, reject) => r.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
		});
		answer(/\/api\/tags$/, () => ({ json: { models: [{ name: "qwen3.5:9b" }] } }));
		const app = await startPlugin();
		const panel = await ready(app);
		const s = app.plugin.session;
		await panel.press(t("panel.record"));
		await until("the recording", () => s.status === "recording");
		mic().hear(speech(5 * 60));
		await panel.press(t("panel.stop"));
		await until("the summary", () => s.status === "summarizing" && summaries > 0);
		await nextClass(app, panel);
		expect(app.plugin.waiting?.count).toBe(1);
	}, 90_000);
	it("is recorded while the student is still asked which slides it was", async () => {
		haveWhisper(words);
		haveOllama("**In one sentence:** x");
		const app = await startPlugin();
		const panel = await ready(app);
		const s = app.plugin.session;
		let answered: () => void = () => undefined;
		app.plugin.matchSlidesForSession = () => new Promise<void>((resolve) => (answered = resolve));
		await panel.press(t("panel.record"));
		await until("the recording", () => s.status === "recording");
		mic().hear(speech(5 * 60));
		await panel.press(t("panel.stop"));
		await until("the slides", () => s.status === "matching");
		await nextClass(app, panel);
		// The list matches the slides and writes the summary beside the recording.
		await until("the summary", () => section(app.read(NOTE), "Summary").includes("In one sentence") && app.plugin.waiting?.count === 0, 10_000);
		expect(s.status).toBe("recording");
		answered();
	}, 90_000);
	it("a double click on Stop does not begin a recording", async () => {
		haveWhisper(words);
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await ready(app);
		const s = app.plugin.session;
		await panel.press(t("panel.record"));
		await until("the recording", () => s.status === "recording");
		mic().hear(speech(30));
		await panel.press(t("panel.stop"));
		await settled(app);
		const record = panel.el.querySelectorAll("button").find((b) => b.getAttribute("aria-label") === t("panel.record") || b.textContent === t("panel.recordShort"));
		record?.dispatchEvent(Object.assign(new FakeEvent("click"), { detail: 2 }));
		await tick();
		expect(record).toBeDefined();
		expect(s.status).toBe("done");
	}, 90_000);
});
