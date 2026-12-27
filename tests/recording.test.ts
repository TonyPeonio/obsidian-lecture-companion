// A lecture from Record to the finished note, through the panel's buttons: what is written where, what
// the panel shows on the way, and what happens when something goes wrong in class.

import { describe, expect, it } from "vitest";
import { FakeBattery, page, startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, requestsTo, silence, speech } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { FakeEvent, fakeDocument, press, type } from "./fake-dom";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
/** The plugin, Local Vault Agent and notes of older versions find the sections by these names. */
const HEADINGS = ["## Slides", "## Summary", "## Transcript", "## My notes"];
/** Long enough to be worth a summary, and with a pause, so it goes to Whisper at once. */
const SENTENCE = "Bubble sort compares neighbours and swaps them whenever they are out of order, again and again, until nothing moves any more and the whole list is sorted from the smallest to the largest.";

/** Records in Bio on 2 March: presses Record, and the microphone is there. */
async function record(app: AppUnderTest, course = "Bio", date = "2026-03-02"): Promise<Panel> {
	const panel = await app.panel();
	await panel.type(course, date);
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	return panel;
}
const mic = () => {
	if (!machine.recorder) throw new Error("nothing records");
	return machine.recorder;
};
async function stop(app: AppUnderTest, panel: Panel): Promise<void> {
	await panel.press(t("panel.stop"));
	await until("the end", () => ["done", "error"].includes(app.plugin.session.status));
	await tick();
}
const section = (md: string, heading: string): string => md.split(`## ${heading}\n`)[1]?.split("\n## ")[0]?.trim() ?? "";

describe("a lecture that is recorded", () => {
	it("becomes a note with its transcript, summary, recording and place in the course note", async () => {
		haveWhisper((n) => (n === 0 ? SENTENCE : "Merge sort splits the list in halves, sorts them and merges them again."));
		haveOllama("Two ways of sorting a list were compared.\n\n### Key points\n- Bubble sort swaps neighbours [00:00]\n- Merge sort splits the list [00:20]");
		const app = await startPlugin();
		const panel = await record(app);
		mic().hear(speech(29));
		mic().hear(silence(2));
		mic().hear(speech(55));
		await until("live text", () => panel.text(".lc-transcript").includes("Bubble sort"));
		await stop(app, panel);

		const md = app.read(NOTE);
		expect(md).toMatch(/^---\ncourse: "Bio"\ndate: 2026-03-02\n[\s\S]*?tags:\n\s*- lecture\n[\s\S]*?---\n/);
		expect(md.match(/^## .+$/gm)).toEqual(HEADINGS);
		expect(section(md, "Transcript")).toMatch(/\*\*\[0:00\]\*\* Bubble sort compares neighbours/);
		expect(section(md, "Transcript")).toContain("Merge sort splits the list");
		expect(section(md, "Summary")).toContain("Two ways of sorting");
		// The recording is saved beside the notes and embedded.
		const audio = app.paths().filter((p) => p.endsWith(".webm"));
		expect(audio).toHaveLength(1);
		expect(md).toContain(`![[${audio[0]?.split("/").pop()}]]`);
		// The course note lists the lecture.
		expect(app.read("Courses/Bio/Bio.md")).toContain("2026-03-02");
		expect(app.plugin.session.status).toBe("done");
		// Nothing says "recording" anywhere after it.
		expect(app.app.loadLocalStorage("lecture-companion-open-recording")).toBeFalsy();
		expect(app.stuckNotices()).toEqual([]);
	});

	it("is found again: a second recording on the same day goes below the first", async () => {
		haveWhisper((n) => `Sentence number ${n + 1} of the day.`);
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		for (let i = 0; i < 2; i++) {
			const panel = await record(app);
			mic().hear(speech(12));
			await stop(app, panel);
		}
		const transcript = section(app.read(NOTE), "Transcript");
		expect(transcript.indexOf("number 1")).toBeGreaterThan(-1);
		expect(transcript.indexOf("number 2")).toBeGreaterThan(transcript.indexOf("number 1"));
		expect(app.paths().filter((p) => p.endsWith(".webm"))).toHaveLength(2);
	});

	it("keeps what the student wrote into the note during the lecture", async () => {
		haveWhisper();
		haveOllama("Sorted.");
		const app = await startPlugin();
		const panel = await record(app);
		mic().hear(speech(12));
		await app.write(NOTE, app.read(NOTE).replace("## My notes\n", "## My notes\n\nMy own thought about sorting.\n"));
		await stop(app, panel);
		expect(section(app.read(NOTE), "My notes")).toContain("My own thought about sorting.");
	});

	it("in a note per course goes under the heading of its day", async () => {
		haveWhisper();
		haveOllama("Sorted.");
		const app = await startPlugin({ settings: { noteMode: "per-course-section" } });
		const panel = await record(app);
		mic().hear(speech(12));
		await stop(app, panel);
		expect(app.has(NOTE)).toBe(false);
		const course = app.paths().find((p) => p.endsWith("Bio.md"));
		expect(app.read(course ?? "")).toContain("2026-03-02");
		expect(app.read(course ?? "")).toContain("Bubble sort compares neighbours.");
	});

	it("leaves no recording behind when the audio is not kept", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { keepAudio: false, summarizeOnStop: false } });
		const panel = await record(app);
		mic().hear(speech(12));
		await stop(app, panel);
		expect(app.paths().filter((p) => p.endsWith(".webm"))).toEqual([]);
		expect(app.read(NOTE)).toContain("Bubble sort compares neighbours.");
		expect(app.read(NOTE)).not.toContain("![[");
	});

	it("as a meeting is filed under the meeting folder", async () => {
		haveWhisper("We decided to ship on Friday.");
		haveOllama("Shipping on Friday.");
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Standup", "2026-03-02");
		panel.get(".lc-meeting input").click();
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		mic().hear(speech(12));
		await stop(app, panel);
		expect(app.has("Meetings/Standup/2026-03-02.md")).toBe(true);
		expect(app.saved().meetings).toContain("Standup");
	});
});

describe("the panel while recording", () => {
	it("offers what makes sense: before, during, paused and after", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		expect(panel.text(".lc-status-text")).toBe(t("status.ready"));
		expect(panel.buttons()).toContain(t("panel.record"));
		expect(panel.buttons()).not.toContain(t("panel.stop"));
		await record(app);
		expect(panel.buttons()).toEqual(expect.arrayContaining([t("panel.stop"), t("panel.pause"), t("panel.important"), t("panel.confusing"), t("panel.catchUp")]));
		expect(panel.buttons()).not.toContain(t("panel.record"));
		expect(panel.course.disabled).toBe(true);
		await panel.press(t("panel.pause"));
		expect(panel.text(".lc-status-text")).toBe(`${t("status.paused")} · Bio 2026-03-02`);
		expect(mic().paused).toBe(true);
		await panel.press(t("panel.resume"));
		expect(mic().paused).toBe(false);
		await stop(app, panel);
		expect(panel.text(".lc-status-text")).toBe(`${t("status.done")} · Bio 2026-03-02`);
		expect(panel.buttons()).toContain(t("panel.record"));
		expect(panel.course.disabled).toBe(false);
	});

	it("does not start without a course, and says so", async () => {
		haveWhisper();
		const app = await startPlugin();
		const panel = await app.panel();
		app.button(new RegExp(t("panel.record")), panel.el).click();
		await tick();
		expect(app.plugin.session.status).toBe("idle");
		expect(app.notices()).toContain(t("notice.needCourse"));
	});

	it("marks and typed notes land in the transcript at their time", async () => {
		haveWhisper((n) => `Sentence ${n + 1}.`);
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await record(app);
		mic().hear(speech(5));
		await panel.press(t("panel.important"));
		const box = panel.get(".lc-note-input");
		type(box, "this is on the exam");
		press(box, "Enter");
		await tick();
		expect(box.value).toBe("");
		mic().hear(speech(5));
		await panel.press(t("panel.confusing"));
		await stop(app, panel);
		const transcript = section(app.read(NOTE), "Transcript");
		expect(transcript).toMatch(/\*\*\[0:05\]\*\* ⭐/);
		expect(transcript).toMatch(/\*\*\[0:05\]\*\* ✏ this is on the exam/);
		expect(transcript).toMatch(/\*\*\[0:10\]\*\* ❓/);
	});

	it("a note that was typed and not entered is not lost at Stop", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await record(app);
		mic().hear(speech(5));
		type(panel.get(".lc-note-input"), "half a thought");
		await stop(app, panel);
		expect(app.read(NOTE)).toContain("✏ half a thought");
	});

	it("Catch me up summarizes the last minutes and can be added to the notes", async () => {
		haveWhisper("The lecturer explains how bubble sort compares every pair of neighbours in the list.");
		haveOllama("You missed bubble sort.");
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await record(app);
		mic().hear(speech(40));
		await until("live text", () => panel.text(".lc-transcript").includes("bubble sort"));
		await panel.press(t("panel.catchUp"));
		await until("the catch-up", () => panel.el.textContent.includes("You missed bubble sort."));
		await panel.press(t("panel.catchUpAdd"));
		await until("the note", () => section(app.read(NOTE), "My notes").includes("You missed bubble sort."));
		await stop(app, panel);
		expect(section(app.read(NOTE), "My notes")).toContain("You missed bubble sort.");
	});

	it("the commands do the same as the buttons", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		for (const id of ["pause-resume-recording", "stop-recording", "mark-important", "mark-confusing", "catch-up"]) expect(app.offers(id)).toBe(false);
		// The command brings the panel up with the course ready to be typed; Record is one key away.
		await app.command("start-recording");
		expect(fakeDocument.activeElement).toBe(panel.course);
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(app.offers("start-recording")).toBe(false);
		await app.command("pause-resume-recording");
		expect(app.plugin.session.status).toBe("paused");
		await app.command("pause-resume-recording");
		mic().hear(speech(70));
		await app.command("mark-important");
		await app.command("mark-confusing");
		const typed: string[] = [];
		await app.command("insert-recording-time", { getCursor: () => ({ line: 3, ch: 0 }), setCursor: () => undefined, replaceRange: (s: string) => typed.push(s) });
		expect(typed.join("")).toContain("1:10");
		await app.command("stop-recording");
		await until("the end", () => app.plugin.session.status === "done");
		expect(section(app.read(NOTE), "Transcript")).toMatch(/\[1:10\]\*\* ⭐[\s\S]*\[1:10\]\*\* ❓/);
	});
});

describe("when something goes wrong", () => {
	it("no microphone: nothing is left behind, and the reason is said", async () => {
		haveWhisper();
		machine.captureError = new Error("Permission denied");
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the reason", () => app.notices().includes("Permission denied"));
		expect(["error", "idle"]).toContain(app.plugin.session.status);
		expect(app.app.loadLocalStorage("lecture-companion-open-recording")).toBeFalsy();
		machine.captureError = null;
		await record(app);
	});

	it("a microphone that does not answer: the student is told, and it records once it does", async () => {
		haveWhisper();
		let allow: () => void = () => undefined;
		machine.microphoneAnswers = new Promise((resolve) => (allow = resolve));
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		const said = () => environment.notices.filter((n) => n.text === t("notice.microphoneNoAnswer"));
		await until("the notice", () => said().length > 0);
		expect(said()[0]).toMatchObject({ duration: 0, hidden: false });
		allow();
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(said().map((n) => n.hidden)).toEqual([true]);
	});

	it("a microphone that never answers: Record comes back, with what to do", async () => {
		haveWhisper();
		machine.microphoneAnswers = Promise.reject(Object.assign(new Error("The microphone did not answer."), { name: "NoAnswerError" }));
		machine.microphoneAnswers.catch(() => undefined);
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the reason", () => app.notices().includes(t("err.microphoneNoAnswer")));
		expect(app.plugin.session.status).toBe("error");
		expect(environment.notices.filter((n) => n.text === t("notice.microphoneNoAnswer")).map((n) => n.hidden)).toEqual([true]);
		// No empty recording stays behind.
		expect(app.paths().filter((p) => p.endsWith(".webm"))).toEqual([]);
		machine.microphoneAnswers = null;
		await record(app);
	});

	it("a microphone that answers after the plugin was switched off is let go of again", async () => {
		haveWhisper();
		let allow: () => void = () => undefined;
		machine.microphoneAnswers = new Promise((resolve) => (allow = resolve));
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the question", () => app.notices().includes(t("notice.microphoneNoAnswer")));
		const recorder = mic();
		const { session } = app.plugin;
		await app.unload();
		allow();
		await until("the end", () => !recorder.active && session.status !== "starting");
		await tick();
		expect(recorder.active).toBe(false);
		expect(session.status).toBe("error");
	});

	it("no Whisper: the lecture is recorded, waits, and is transcribed once Whisper is there", async () => {
		haveOllama("Sorted.");
		const app = await startPlugin();
		const panel = await record(app);
		expect(app.notices()).toContain(t("notice.whisperDidNotStart", { reason: "" }).split("(")[0]);
		expect(panel.el.textContent).toContain(t("panel.audioOnlyWhisper"));
		mic().hear(speech(90));
		await stop(app, panel);
		expect(app.paths().some((p) => p.endsWith(".webm"))).toBe(true);
		expect(app.plugin.waiting?.count).toBe(1);
		expect(app.read(NOTE)).toContain("⚠ Not transcribed");
		// It is in the panel's list, which says why it waits.
		panel.get(".lc-queue").open = true;
		panel.get(".lc-queue").dispatchEvent(new FakeEvent("toggle"));
		expect(panel.text(".lc-queue")).toContain("Bio");
		haveWhisper(SENTENCE);
		machine.audio = 90;
		await app.command("catch-up-waiting");
		await until("the transcript", () => app.read(NOTE).includes("Bubble sort compares neighbours"));
		await until("the summary", () => section(app.read(NOTE), "Summary").includes("Sorted."));
		await until("the list", () => app.plugin.waiting?.count === 0);
	});

	it("no chat model: the note is written, and its summary comes by itself later", async () => {
		haveWhisper(SENTENCE);
		const app = await startPlugin();
		const panel = await record(app);
		mic().hear(speech(90));
		await stop(app, panel);
		expect(app.plugin.session.status).toBe("done");
		expect(app.notices()).toContain("Cannot reach Ollama at http://localhost:11434");
		expect(app.read(NOTE)).toContain("Bubble sort compares neighbours");
		expect(app.plugin.waiting?.count).toBe(1);
		haveOllama("Sorted.");
		await app.command("catch-up-waiting");
		await until("the summary", () => section(app.read(NOTE), "Summary").includes("Sorted."));
	});

	it("the microphone is unplugged: the recording ends by itself and the note is written", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		await record(app);
		mic().hear(speech(12));
		mic().lose("microphone");
		await until("the end", () => app.plugin.session.status === "done");
		expect(app.notices()).toContain(t("notice.autoStopMicrophone"));
		expect(app.read(NOTE)).toContain("Bubble sort compares neighbours.");
	});

	it("Obsidian is closed during a recording: the note keeps what was heard so far", async () => {
		haveWhisper();
		const first = await startPlugin({ settings: { summarizeOnStop: false } });
		await record(first);
		mic().hear(speech(12));
		mic().hear(silence(2));
		await until("live text", () => first.plugin.session.segments.length > 0);
		first.unload();
		await tick(50);
		expect(first.read(NOTE)).toContain("Bubble sort compares neighbours.");
		expect(first.paths().some((p) => p.endsWith(".webm"))).toBe(true);
		expect(machine.started.every((p) => !p.running)).toBe(true);
	});

	it("Obsidian crashed during a recording: the next start tells and repairs the note", async () => {
		haveWhisper();
		const first = await startPlugin({ settings: { summarizeOnStop: false } });
		await record(first);
		mic().hear(speech(12));
		mic().hear(silence(2));
		await until("live text", () => first.plugin.session.segments.length > 0);
		const journal = first.app.loadLocalStorage("lecture-companion-open-recording");
		expect(journal).toBeTruthy();
		// As the disk was at the crash.
		const files = Object.fromEntries([...first.app.vault.adapter.files].filter(([p]) => !p.startsWith(".obsidian")).map(([p, f]) => [p, f.data]));
		first.unload();
		const second = await startPlugin({ files, local: { "lecture-companion-open-recording": journal }, settings: { summarizeOnStop: false } });
		await second.plugin.recoverInterruptedRecording(true);
		await tick();
		expect(second.app.loadLocalStorage("lecture-companion-open-recording")).toBeFalsy();
		expect(second.read(NOTE)).toMatch(/!\[\[.*\.webm\]\]/);
		expect(second.notices()).toContain("2026-03-02");
	});

	it("a chunk Whisper fails on leaves a marked gap that can be transcribed again", async () => {
		haveWhisper();
		let fail = true;
		answer(/\/inference$/, () => (fail ? { status: 500, text: "out of memory" } : { json: { text: "Now it worked.", segments: [{ start: 0, end: 5, text: "Now it worked.", no_speech_prob: 0.01 }] } }));
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await record(app);
		mic().hear(speech(12));
		await stop(app, panel);
		expect(app.read(NOTE)).toContain("⚠ Not transcribed");
		fail = false;
		machine.audio = 12;
		app.open(NOTE);
		await app.command("retranscribe-missing");
		await until("the text", () => app.read(NOTE).includes("Now it worked."));
		expect(app.read(NOTE)).not.toContain("⚠ Not transcribed");
	});

	it("in a course note the missing part of an earlier lecture is found, too: the one the cursor is in first, else the last that has one", async () => {
		haveWhisper((n) => `Filled in ${n}.`);
		const day = (date: string, gap: boolean): string => `## ${date}\n\n### Transcript\n\n![[${date}.webm]]\n\n**[0:00]** ${gap ? "⚠ Not transcribed (0:00–0:10)" : "All of it is here."}\n`;
		const days = ["2026-02-02", "2026-02-09", "2026-02-16"];
		const note = "Courses/Bio/Bio.md";
		const audio = Object.fromEntries(days.map((d) => [`Courses/Bio/attachments/${d}.webm`, "sound"]));
		const app = await startPlugin({ files: { [note]: `${day("2026-02-02", true)}\n${day("2026-02-09", true)}\n${day("2026-02-16", false)}`, ...audio }, settings: { noteMode: "per-course-section" } });
		const left = (): string[] => days.filter((d) => app.read(note).split(`## ${d}`)[1]?.split("\n## ")[0]?.includes("Not transcribed"));
		app.open(note);
		await app.command("retranscribe-missing");
		await until("the later one", () => left().length === 1);
		expect(left()).toEqual(["2026-02-02"]);
		await until("the end", () => /transcribed/i.test(app.notices()));
		await app.command("retranscribe-missing");
		await until("the earlier one", () => left().length === 0);
		expect(app.read(note).match(/All of it is here\./g)).toHaveLength(1);
		await tick(20);
		app.clearNotices();
		await app.command("retranscribe-missing");
		await until("the answer", () => app.notices().includes("This transcript has no parts marked as not transcribed."));
	});

	it("a full disk: the recording goes on and the reason is said", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await record(app);
		const audio = app.paths().find((p) => p.endsWith(".webm"));
		app.app.vault.adapter.broken.write.add(audio ?? "");
		mic().hear(speech(12));
		await tick(50);
		app.app.vault.adapter.broken.write.clear();
		await stop(app, panel);
		expect(app.read(NOTE)).toContain("Bubble sort compares neighbours.");
	});
});

describe("on battery", () => {
	it("low: only the sound is recorded; plugged in, the lecture is finished by itself", async () => {
		const battery = (page.battery = new FakeBattery(0.12));
		haveWhisper();
		haveOllama("Sorted.");
		const app = await startPlugin();
		await until("the battery", () => app.plugin.battery?.reading() !== null);
		const panel = await record(app);
		expect(panel.el.textContent).toContain("12%");
		mic().hear(speech(12));
		await stop(app, panel);
		expect(requestsTo("/inference")).toEqual([]);
		expect(app.plugin.waiting?.count).toBe(1);
		machine.audio = 12;
		battery.set(0.95, true);
		await app.command("catch-up-waiting");
		await until("the transcript", () => app.read(NOTE).includes("Bubble sort compares neighbours."));
	});

	it("rises during the class: live text comes back", async () => {
		const battery = (page.battery = new FakeBattery(0.12));
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		await until("the battery", () => app.plugin.battery?.reading() !== null);
		const panel = await record(app);
		mic().hear(speech(12));
		battery.set(0.9, true);
		mic().hear(speech(12));
		await until("live text", () => panel.text(".lc-transcript").includes("Bubble sort"));
		await stop(app, panel);
	});
});

describe("with a service in place of Whisper", () => {
	it("sends the sound there with the key, and nowhere else", async () => {
		answer(/speech\.example\/v1\/audio\/transcriptions/, () => ({ json: { text: "From the service.", segments: [{ start: 0, end: 5, text: "From the service.", no_speech_prob: 0 }] } }));
		const app = await startPlugin({ settings: { speechProvider: "api", speechApiUrl: "https://speech.example/v1", speechApiKey: "test-key", summarizeOnStop: false } });
		const panel = await record(app);
		mic().hear(speech(12));
		await stop(app, panel);
		expect(app.read(NOTE)).toContain("From the service.");
		expect(machine.started).toEqual([]);
		expect(new Set(machine.requests.map((r) => new URL(r.url).host))).toEqual(new Set(["speech.example"]));
		expect(JSON.stringify(requestsTo("speech.example")[0]?.headers)).toContain("Bearer test-key");
	});
});

describe("what is said in other languages stays out of the note's structure", () => {
	it("the note's headings are the same in a German Obsidian", async () => {
		environment.language = "de";
		haveWhisper();
		haveOllama("Sortiert.");
		const app = await startPlugin();
		const panel = await record(app);
		mic().hear(speech(12));
		await stop(app, panel);
		expect(app.read(NOTE).match(/^## .+$/gm)).toEqual(HEADINGS);
	});
});
