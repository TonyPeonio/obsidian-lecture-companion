// The battery saver's pure parts: the policy (who may run at which level), the waiting list, the
// hold on the transcription pipeline, and the gap fill that can be stopped and keeps what it did.
// The session and the runner that finishes waiting lectures are in battery-session.test.ts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { BatteryMonitor } from "../src/battery-monitor";
import { isAbortError } from "../src/core/abort";
import { TranscriptionPipeline } from "../src/core/audio/pipeline";
import { batteryPercent, batteryPolicy, batteryRulesApply, couldHoldTranscription, describeBattery, describeWaitingFor, HOLD_RELEASE_MARGIN, isSummaryPlaceholder, maySummarize, mayTranscribe, nextHold, parseBatteryReading, summaryPlaceholder, type BatteryPolicy } from "../src/core/battery";
import { looksLikeError } from "../src/core/report";
import { parseOpenRecording, recoveryNotice, type RecoveryResult } from "../src/core/recording";
import { applyGapFills, fillGaps, type GapFill } from "../src/core/retranscribe";
import { gapLine, renderTranscript } from "../src/core/transcript";
import { addWaiting, isRunnable, lectureLabel, nextRunnable, parseWaitingList, removeWaiting, renameWaitingPath, replaceWaiting, type WaitingEntry } from "../src/core/waiting";
import { finishedNotice, givenUpNotice, waitingNotice } from "../src/core/waiting-runner";
import { EN } from "../src/i18n-en";
import { decodeAudioFile } from "../src/recorder";
import { cleanTranscript } from "../src/session";
import { DEFAULT_SETTINGS, migrateSettings } from "../src/settings";

const RATE = 16000;
const POLICY: BatteryPolicy = { enabled: true, transcribeAbove: 50, summaryAtLeast: 80, ignoreWhenCharging: false };
const at = (percent: number, charging = false) => ({ level: percent / 100, charging });

function tone(seconds: number, amplitude = 0.3): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

// ------------------------------------------------------------------- policy

describe("battery policy", () => {
	it("is on by default with 50 and 40, and the level decides also while charging; an earlier install keeps its 80", () => {
		expect(batteryPolicy(DEFAULT_SETTINGS)).toEqual({ ...POLICY, summaryAtLeast: 40 });
		expect(batteryPolicy(migrateSettings(null))).toEqual({ ...POLICY, summaryAtLeast: 40 });
		// An install from before 0.9.0, also from before the battery saver (0.5.0): nothing changes for it.
		expect(batteryPolicy(migrateSettings({ keepAudio: false }))).toEqual(POLICY);
		expect(batteryPolicy(migrateSettings({ batterySummaryAtLeast: 65 }))).toMatchObject({ summaryAtLeast: 65 });
	});

	it("shows every setting to an earlier install and the short list to a new one, and keeps a choice", () => {
		expect(migrateSettings(null).showAdvanced).toBe(false);
		expect(migrateSettings({ keepAudio: false }).showAdvanced).toBe(true);
		expect(migrateSettings({ showAdvanced: false }).showAdvanced).toBe(false);
		// Saved once by 0.9.0 with the new default: it is a choice now, not a missing value.
		expect(migrateSettings({ showAdvanced: false }).batterySummaryAtLeast).toBe(40);
	});

	it("holds back only what runs on this computer", () => {
		const s = migrateSettings({ keepAudio: false });
		expect(batteryPolicy({ ...s, speechProvider: "api" })).toMatchObject({ transcribeAbove: 0, summaryAtLeast: 80 });
		expect(batteryPolicy({ ...s, remoteWhisperUrl: "http://100.64.0.2:8080" })).toMatchObject({ transcribeAbove: 0, summaryAtLeast: 80 });
		expect(batteryPolicy({ ...s, remoteWhisperUrl: "http://127.0.0.1:8080" })).toMatchObject({ transcribeAbove: 50 });
		expect(batteryPolicy({ ...s, llmProvider: "openai", openaiUrl: "https://api.openai.com/v1" })).toMatchObject({ transcribeAbove: 50, summaryAtLeast: 0 });
		expect(batteryPolicy({ ...s, llmProvider: "openai", openaiUrl: "http://localhost:1234" })).toMatchObject({ summaryAtLeast: 80 });
	});

	it("“Catch up while recording” is on by default, also for an install from before 0.6.0, and a saved “off” is kept", () => {
		expect(DEFAULT_SETTINGS.catchUpWhileRecording).toBe(true);
		expect(migrateSettings({ keepAudio: false }).catchUpWhileRecording).toBe(true);
		expect(migrateSettings(null).catchUpWhileRecording).toBe(true);
		expect(migrateSettings({ catchUpWhileRecording: false }).catchUpWhileRecording).toBe(false);
	});

	it("brings thresholds that are missing or out of range into 0 to 100", () => {
		expect(batteryPolicy({ batterySaver: true, batteryTranscribeAbove: 250, batterySummaryAtLeast: -3, batteryIgnoreWhenCharging: true })).toEqual({ enabled: true, transcribeAbove: 100, summaryAtLeast: 0, ignoreWhenCharging: true });
		expect(batteryPolicy({ batteryTranscribeAbove: Number.NaN })).toMatchObject({ transcribeAbove: 50, summaryAtLeast: 80 });
	});

	it("transcribes only ABOVE 50% and summarizes only AT 80% or more", () => {
		expect(mayTranscribe(POLICY, at(50))).toBe(false);
		expect(mayTranscribe(POLICY, at(51))).toBe(true);
		expect(mayTranscribe(POLICY, at(12))).toBe(false);
		expect(maySummarize(POLICY, at(79))).toBe(false);
		expect(maySummarize(POLICY, at(80))).toBe(true);
		// The level as the system shows it: 0.57 is 57%, whatever floating point makes of 0.57 * 100.
		expect(batteryPercent({ level: 0.57, charging: false })).toBe(57);
	});

	it("applies the level while charging too, unless the setting says a charging battery is free", () => {
		expect(mayTranscribe(POLICY, at(40, true))).toBe(false);
		expect(maySummarize(POLICY, at(60, true))).toBe(false);
		const free = { ...POLICY, ignoreWhenCharging: true };
		expect(mayTranscribe(free, at(40, true))).toBe(true);
		expect(maySummarize(free, at(5, true))).toBe(true);
		expect(mayTranscribe(free, at(40, false))).toBe(false);
	});

	it("never restricts when the battery is not known, the saver is off, or the computer has no battery", () => {
		for (const allowed of [mayTranscribe, maySummarize]) {
			expect(allowed(POLICY, null)).toBe(true);
			expect(allowed({ ...POLICY, enabled: false }, at(3))).toBe(true);
			// A desktop reports "charging, full"; so does a full laptop on its charger.
			expect(allowed({ ...POLICY, transcribeAbove: 100, summaryAtLeast: 100 }, at(100, true))).toBe(true);
		}
		expect(batteryRulesApply(POLICY, null)).toBe(false);
		expect(nextHold(POLICY, null, true)).toBe(false);
		expect(nextHold({ ...POLICY, enabled: false }, at(3), false)).toBe(false);
	});

	it("reads a BatteryManager, and takes anything else for not known", () => {
		expect(parseBatteryReading({ level: 0.42, charging: false, onlevelchange: null })).toEqual({ level: 0.42, charging: false });
		for (const bad of [null, undefined, "50%", {}, { level: "0.5", charging: true }, { level: 1.5, charging: true }, { level: Number.NaN, charging: false }, { level: 0.5 }]) {
			expect(parseBatteryReading(bad)).toBeNull();
		}
		expect(describeBattery(null)).toContain("not known");
		expect(describeBattery(at(42))).toBe("42%, on battery");
	});

	it("holds at or below the threshold and lets go only two points above it", () => {
		expect(HOLD_RELEASE_MARGIN).toBe(2);
		expect(nextHold(POLICY, at(51), false)).toBe(false); // not held: 51% transcribes
		expect(nextHold(POLICY, at(50), false)).toBe(true); // the hold begins
		expect(nextHold(POLICY, at(51), true)).toBe(true); // 51% again: still held, or it would flap
		expect(nextHold(POLICY, at(52), true)).toBe(false); // released
		expect(nextHold(POLICY, at(49), true)).toBe(true);
		// A sequence around the threshold changes state twice, not six times.
		let held = false;
		const states = [53, 51, 50, 51, 50, 51, 52, 51].map((p) => (held = nextHold(POLICY, at(p), held)));
		expect(states).toEqual([false, false, true, true, true, true, false, false]);
		// The margin never asks for more than a full battery.
		expect(nextHold({ ...POLICY, transcribeAbove: 99 }, at(100), true)).toBe(false);
	});

	it("keeps the audio whenever a real battery is known, and not on a computer without one", () => {
		expect(couldHoldTranscription(POLICY, at(95))).toBe(true); // high now, but a lecture is long
		expect(couldHoldTranscription(POLICY, at(60, true))).toBe(true); // the charger may be pulled
		expect(couldHoldTranscription(POLICY, null)).toBe(false);
		expect(couldHoldTranscription(POLICY, at(100, true))).toBe(false);
		expect(couldHoldTranscription({ ...POLICY, enabled: false }, at(20))).toBe(false);
	});

	it("words what the user reads so that it is not taken for a failure, and the note's line counts as empty", () => {
		const said = [
			summaryPlaceholder(POLICY, false),
			summaryPlaceholder(POLICY, true),
			waitingNotice("Bio 2026-11-18", { transcript: true, summary: true }, POLICY),
			waitingNotice("Bio 2026-11-18", { transcript: false, summary: true }, POLICY),
			finishedNotice("Bio 2026-11-18", ["transcript", "summary"]),
			givenUpNotice({ path: "Courses/Bio/2026-11-18.md", course: "Bio", date: "2026-11-18", owed: { transcript: true, slides: true, summary: true }, attempts: 3, addedAt: 0 }, { transcript: "Transcribe the missing parts", summary: "Summarize this lecture note" }),
			"Recording audio only: battery at 42%. The transcript will be written when it is above 50%.",
			"2 lectures waiting for battery (transcript above 50%, summary from 80%)",
			summaryPlaceholder(POLICY, true, false),
			summaryPlaceholder(POLICY, false, false),
			EN["panel.audioOnlyBattery"],
			EN["panel.audioOnlyBatteryRising"],
			EN["panel.waiting"],
			EN["notice.catchingUp"],
			EN["notice.noneWaiting"],
		];
		for (const text of said) expect(looksLikeError(text), text).toBe(false);
		expect(summaryPlaceholder(POLICY, false)).toBe("_The summary will be written when the battery is at 80% or more._");
		// One line in underscores: every reader of a section takes it for an empty one.
		expect(cleanTranscript(summaryPlaceholder(POLICY, false), false)).toBe("");
		expect(cleanTranscript(summaryPlaceholder(POLICY, true), false)).toBe("");
		expect(isSummaryPlaceholder(summaryPlaceholder(POLICY, true))).toBe(true);
		expect(isSummaryPlaceholder("_No summary yet._")).toBe(false);
		// Where the battery is not what the lecture waits for (a computer without one, Whisper that
		// did not start), the line names no battery, and is still the placeholder every reader skips.
		expect(summaryPlaceholder(POLICY, true, false)).toBe("_The summary will be written after the transcript._");
		for (const line of [summaryPlaceholder(POLICY, true, false), summaryPlaceholder(POLICY, false, false)]) {
			expect(line).not.toMatch(/battery|%/);
			expect(isSummaryPlaceholder(line)).toBe(true);
			expect(cleanTranscript(line, false)).toBe("");
		}
		// Inside the two points between hold and release the panel names the level that takes the hold off.
		expect(EN["panel.audioOnlyBatteryRising"]).toContain("{resumeAt}");
		expect(nextHold(POLICY, at(POLICY.transcribeAbove + HOLD_RELEASE_MARGIN - 1), true)).toBe(true);
		expect(nextHold(POLICY, at(POLICY.transcribeAbove + HOLD_RELEASE_MARGIN), true)).toBe(false);
		expect(describeWaitingFor({ transcript: true, summary: true }, POLICY)).toBe("the transcript when the battery is above 50%, the summary at 80% or more");
		expect(waitingNotice("Bio 2026-11-18", { transcript: true, summary: true }, POLICY)).toBe("Bio 2026-11-18: the recording is saved. Lecture Companion will write the transcript when the battery is above 50%, the summary at 80% or more, by itself.");
		expect(givenUpNotice({ path: "Courses/Bio/2026-11-18.md", course: "Bio", date: "2026-11-18", owed: { transcript: false, slides: false, summary: true }, attempts: 3, addedAt: 0 }, { transcript: "T", summary: "S" })).toContain("open 2026-11-18.md and run “S”");
	});
});

// ------------------------------------------------------------- waiting list

describe("waiting list", () => {
	const entry = (path: string, owed: Partial<WaitingEntry["owed"]>, more: Partial<WaitingEntry> = {}): WaitingEntry => ({ path, course: "Bio", date: "2026-11-18", owed: { transcript: false, slides: false, summary: false, ...owed }, attempts: 0, addedAt: 0, ...more });

	it("adds a lecture, and a second recording into the same note adds to what it owes", () => {
		let list = addWaiting([], entry("a.md", { summary: true }, { addedAt: 10, attempts: 2 }));
		list = addWaiting(list, entry("b.md", { transcript: true }, { addedAt: 20 }));
		list = addWaiting(list, entry("a.md", { transcript: true, slides: true }, { addedAt: 30 }));
		expect(list).toHaveLength(2);
		// Its place in the queue is kept, and the count of failed runs starts again: there is new work.
		expect(list[0]).toMatchObject({ path: "a.md", owed: { transcript: true, slides: true, summary: true }, addedAt: 10, attempts: 0 });
		// Nothing owed is not an entry.
		expect(addWaiting(list, entry("c.md", {}))).toBe(list);
	});

	it("tells two date sections of one course note apart", () => {
		let list = addWaiting([], entry("Courses/Bio/Bio.md", { summary: true }, { parentHeading: "## 2026-11-17" }));
		list = addWaiting(list, entry("Courses/Bio/Bio.md", { transcript: true }, { parentHeading: "## 2026-11-18" }));
		expect(list).toHaveLength(2);
		expect(removeWaiting(list, { path: "Courses/Bio/Bio.md", parentHeading: "## 2026-11-17" })).toEqual([list[1]]);
	});

	it("takes the transcript strictly first, and the lecture that has waited longest", () => {
		const both = entry("a.md", { transcript: true, slides: true, summary: true }, { addedAt: 1 });
		const summaryOnly = entry("b.md", { summary: true }, { addedAt: 2 });
		const slidesOnly = entry("c.md", { slides: true }, { addedAt: 3 });
		// At 40%: nothing of a lecture that still owes its transcript, not even its slides.
		expect(isRunnable(both, { transcribe: false, summarize: false })).toBe(false);
		expect(isRunnable(both, { transcribe: false, summarize: true })).toBe(false);
		expect(isRunnable(summaryOnly, { transcribe: true, summarize: false })).toBe(false);
		expect(isRunnable(slidesOnly, { transcribe: false, summarize: false })).toBe(true);
		const list = [summaryOnly, both, slidesOnly];
		expect(nextRunnable(list, { transcribe: true, summarize: true })).toBe(both);
		expect(nextRunnable(list, { transcribe: false, summarize: true })).toBe(summaryOnly);
		expect(nextRunnable(list, { transcribe: true, summarize: true }, (e) => e === both)).toBe(summaryOnly);
		expect(nextRunnable([both, summaryOnly], { transcribe: false, summarize: false })).toBeNull();
	});

	it("drops an entry once it owes nothing, and keeps the stored note target as it was", () => {
		const e = entry("Courses/Bio/Bio.md", { summary: true }, { parentHeading: "## 2026-11-18" });
		expect(replaceWaiting([e], { ...e, owed: { transcript: false, slides: false, summary: false } })).toEqual([]);
		expect(replaceWaiting([e], { ...e, attempts: 2 })[0]).toMatchObject({ path: "Courses/Bio/Bio.md", parentHeading: "## 2026-11-18", attempts: 2 });
	});

	it("follows a renamed note and a renamed course folder", () => {
		const list = [entry("Courses/Bio/2026-11-18.md", { transcript: true }), entry("Courses/Biology/2026-11-18.md", { summary: true }, { course: "Biology" }), entry("Courses/Bio.md", { summary: true })];
		const moved = renameWaitingPath(list, "Courses/Bio", "Courses/Cell Biology", "Cell Biology");
		// Only what lies inside the folder: "Courses/Biology" and "Courses/Bio.md" merely begin with the same letters.
		expect(moved.map((e) => [e.path, e.course])).toEqual([["Courses/Cell Biology/2026-11-18.md", "Cell Biology"], ["Courses/Biology/2026-11-18.md", "Biology"], ["Courses/Bio.md", "Bio"]]);
		expect(renameWaitingPath(list, "Courses/Bio.md", "Archive/Bio.md")[2]).toMatchObject({ path: "Archive/Bio.md", course: "Bio" });
		expect(renameWaitingPath(list, "Elsewhere/x.md", "y.md")).toEqual(list);
	});

	it("reads back what it stored, and survives anything else in storage", () => {
		const list = [entry("a.md", { transcript: true, summary: true }, { parentHeading: "## 2026-11-18", attempts: 2, addedAt: 1700000000000 })];
		expect(parseWaitingList(JSON.parse(JSON.stringify(list)) as unknown)).toEqual(list);
		expect(parseWaitingList(JSON.stringify(list))).toEqual(list); // a string, as some storage hands it back
		for (const bad of [null, undefined, 7, "not json {", {}, { path: "a.md" }, [null, 3, "x", {}, { path: "" }, { path: 5, owed: { transcript: true } }]]) {
			expect(parseWaitingList(bad)).toEqual([]);
		}
		// An entry that owes nothing is dropped; missing fields get harmless values; a duplicate is one lecture.
		expect(
			parseWaitingList([
				{ path: "a.md", owed: { transcript: false } },
				{ path: "b.md", owed: { summary: true }, attempts: "many", addedAt: null, course: 4 },
				{ path: "b.md", owed: { transcript: true }, attempts: 2, addedAt: 5 },
			]),
		).toEqual([{ path: "b.md", course: "", date: "", owed: { transcript: true, slides: false, summary: true }, attempts: 0, addedAt: 0 }]);
	});

	it("a recording cut off while it was audio only is known as such after the crash, and the notice asks for nothing", () => {
		const entry = parseOpenRecording({ audioPath: "a.webm", notePath: "n.md", course: "Bio", date: "2026-11-18", transcribedSec: 65, heldForLater: true });
		expect(entry).toMatchObject({ heldForLater: true });
		// Entries written before 0.5.0, or with anything else in the field, are not.
		expect(parseOpenRecording({ audioPath: "a.webm", notePath: "n.md", heldForLater: "yes" })).not.toHaveProperty("heldForLater");
		if (!entry) throw new Error("not parsed");
		const result: RecoveryResult = { entry, audioKept: true, audioBytes: 9, noteFound: true, hasTranscript: true, embedAdded: false, gapAdded: true };
		expect(recoveryNotice(result, "Transcribe the missing parts again", true)).toBe(
			"The recording of Bio (2026-11-18) was cut off before it was stopped. Its audio was saved as it was recorded and is in the note with the transcript written so far. The rest of the transcript will be written from it by itself when the battery allows it.",
		);
		// On a computer where no battery rule applies (Whisper had not started), no battery is named.
		expect(recoveryNotice(result, "Transcribe the missing parts again", true, false)).toMatch(/will be written from it by itself\.$/);
		// Without the waiting list the notice is the one from 0.4.0.
		expect(recoveryNotice(result, "Transcribe the missing parts again")).toContain("open the note and run “Transcribe the missing parts again”");
	});

	it("names a lecture by course and date, never by its whole path", () => {
		expect(lectureLabel({ path: "Courses/Bio/2026-11-18.md", course: "Bio", date: "2026-11-18" })).toBe("Bio 2026-11-18");
		expect(lectureLabel({ path: "Courses/Bio/2026-11-18.md", course: "", date: "" })).toBe("2026-11-18");
	});
});

// ------------------------------------------------------------ pipeline hold

describe("pipeline: on hold", () => {
	function harness() {
		const sent: number[] = [];
		const gaps: { start: number; end: number; held: boolean | undefined }[] = [];
		const errors: string[] = [];
		const prompts: (string | undefined)[] = [];
		let release: (() => void) | null = null;
		const state = { slow: false };
		const pipeline = new TranscriptionPipeline(
			async (wav, opts) => {
				sent.push((wav.byteLength - 44) / 2 / RATE);
				prompts.push(opts.prompt);
				if (state.slow) await new Promise<void>((r) => (release = r));
				return { text: "", segments: [{ start: 0, end: 1, text: `chunk ${sent.length}` }] };
			},
			{ onGap: (gap, _chunk, held) => gaps.push({ ...gap, held }), onError: (err) => errors.push(err.message) },
			{ sampleRate: RATE },
		);
		const chunk = (start: number, silent = false) => ({ pcm: new Float32Array(5 * RATE), startSec: start, endSec: start + 5, silent });
		return { pipeline, sent, gaps, errors, prompts, state, chunk, answer: () => release?.() };
	}

	it("held chunks become gaps without an error, and the transcript still keeps pace", async () => {
		const h = harness();
		h.pipeline.setHold(true);
		h.pipeline.enqueue(h.chunk(0));
		h.pipeline.enqueue(h.chunk(5, true)); // silence is no gap, held or not
		h.pipeline.enqueue(h.chunk(10));
		await h.pipeline.drain();
		expect(h.sent).toEqual([]);
		expect(h.errors).toEqual([]);
		expect(h.gaps).toEqual([{ start: 0, end: 5, held: true }, { start: 10, end: 15, held: true }]);
		// Dealt with: nothing is "behind", and a crash now would mark only what comes after 0:15.
		expect(h.pipeline.progress).toMatchObject({ transcribedSec: 15, queued: 0, busy: false });
		expect(h.pipeline.lagSec).toBe(0);
		// In the note the stretch is one line.
		expect(renderTranscript([], { gaps: h.gaps })).toBe(gapLine({ start: 0, end: 15 }));
	});

	it("resumes when the hold is released, without the old end of the transcript as a prompt", async () => {
		const h = harness();
		h.pipeline.enqueue(h.chunk(0));
		await h.pipeline.drain();
		h.pipeline.setHold(true);
		h.pipeline.enqueue(h.chunk(5));
		await h.pipeline.drain();
		h.pipeline.setHold(false);
		h.pipeline.enqueue(h.chunk(10));
		h.pipeline.enqueue(h.chunk(15));
		await h.pipeline.drain();
		expect(h.sent).toEqual([5, 5, 5]);
		expect(h.gaps).toEqual([{ start: 5, end: 10, held: true }]);
		expect(h.pipeline.segments.map((s) => s.start)).toEqual([0, 10, 15]);
		// The first chunk after the hold does not continue from text many minutes old; the next one does.
		expect(h.prompts[1]).toBeUndefined();
		expect(h.prompts[2]).toContain("chunk 2");
	});

	it("looks at the hold when a chunk's turn comes: the backlog is not sent, the request in flight ends normally", async () => {
		const h = harness();
		h.state.slow = true;
		h.pipeline.enqueue(h.chunk(0)); // in flight
		h.pipeline.enqueue(h.chunk(5)); // waiting
		h.pipeline.enqueue(h.chunk(10)); // waiting
		await new Promise((r) => setTimeout(r, 5));
		expect(h.sent).toHaveLength(1);
		// The battery drops, and Stop follows: draining must not send the two that wait.
		h.pipeline.setHold(true);
		const drained = h.pipeline.drain();
		h.answer();
		await drained;
		expect(h.sent).toHaveLength(1);
		expect(h.pipeline.segments.map((s) => s.text)).toEqual(["chunk 1"]);
		expect(h.gaps).toEqual([{ start: 5, end: 10, held: true }, { start: 10, end: 15, held: true }]);
		expect(h.errors).toEqual([]);
		expect(h.pipeline.progress.transcribedSec).toBe(15);
	});

	it("a failed request is still a gap that is not marked as held", async () => {
		const gaps: (boolean | undefined)[] = [];
		const pipeline = new TranscriptionPipeline(
			async () => {
				throw new Error("down");
			},
			{ onGap: (_g, _c, held) => gaps.push(held) },
			{ sampleRate: RATE },
		);
		pipeline.enqueue({ pcm: new Float32Array(RATE), startSec: 0, endSec: 1, silent: false });
		await pipeline.drain();
		expect(gaps).toEqual([undefined]);
	});
});

// ------------------------------------------------- gap fill: stop and keep

describe("fillGaps: stopped part-way, and written as it goes", () => {
	const answer = (text: string) => ({ text, segments: [{ start: 0.5, end: 2, text }] });

	it("hands over each stretch as soon as it is done, so the note has it before the next one starts", async () => {
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 6 }), "", "**[0:06]** Middle.", "", gapLine({ start: 20, end: 26 })].join("\n");
		let note = section;
		const noteAtEachRequest: string[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => tone(30),
			transcribe: async () => {
				noteAtEachRequest.push(note);
				return answer(`Part ${noteAtEachRequest.length}.`);
			},
			onFill: async (fill) => {
				note = applyGapFills(note, [fill]);
			},
		});
		expect(result).toMatchObject({ found: 2, filled: 2, aborted: false });
		// When the second stretch was sent, the first was in the note already.
		expect(noteAtEachRequest[1]).toContain("**[0:00]** Part 1.");
		expect(note.split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Part 1.", "**[0:06]** Middle.", "**[0:20]** Part 2."]);
		// The same as applying everything at the end.
		expect(applyGapFills(section, result.fills)).toBe(note);
	});

	it("stopped between two stretches: the first is kept, the second is not begun and not counted as failed", async () => {
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 6 }), "", gapLine({ start: 20, end: 26 })].join("\n");
		const abort = new AbortController();
		const written: GapFill[] = [];
		let calls = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => tone(30),
			transcribe: async () => {
				calls++;
				return answer("First.");
			},
			signal: abort.signal,
			onFill: (fill) => {
				written.push(fill);
				abort.abort(); // the battery falls just as the first stretch is written
			},
		});
		expect(calls).toBe(1);
		expect(result).toMatchObject({ found: 2, filled: 1, failedAgain: 0, aborted: true });
		expect(applyGapFills(section, written).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** First.", gapLine({ start: 20, end: 26 })]);
	});

	it("stopped in the middle of one long stretch: what was transcribed is kept, and a line marks the rest", async () => {
		// A whole lecture recorded on a low battery is one line, "0:00 to the end".
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: Infinity })].join("\n");
		const abort = new AbortController();
		const written: GapFill[] = [];
		let calls = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 10 },
			loadAudio: async () => tone(40),
			transcribe: async () => {
				calls++;
				if (calls === 2) abort.abort(); // stopped while the second chunk is with Whisper
				return answer(`Chunk ${calls}.`);
			},
			signal: abort.signal,
			onFill: (fill) => void written.push(fill),
		});
		expect(calls).toBe(2); // chunks three and four were never sent
		expect(result).toMatchObject({ found: 1, filled: 0, failedAgain: 0, aborted: true });
		expect(written).toHaveLength(1);
		const after = applyGapFills(section, written);
		expect(after.split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Chunk 1.", "**[0:10]** Chunk 2.", "**[0:20]** ⚠ Not transcribed (0:20–end)"]);
		// The next run picks up exactly there.
		const sent: number[] = [];
		const rest = await fillGaps(after, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 10 },
			loadAudio: async () => tone(40),
			transcribe: async (wav) => {
				sent.push((wav.byteLength - 44) / 2 / RATE);
				return answer(`Later ${sent.length}.`);
			},
		});
		expect(sent).toEqual([10, 10]);
		expect(rest).toMatchObject({ found: 1, filled: 1, aborted: false });
		expect(applyGapFills(after, rest.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Chunk 1.", "**[0:10]** Chunk 2.", "**[0:20]** Later 1.", "**[0:30]** Later 2."]);
	});

	it("stopped before anything was asked: nothing is sent and nothing changes", async () => {
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 12 })].join("\n");
		const abort = new AbortController();
		abort.abort();
		let calls = 0;
		let loads = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => {
				loads++;
				return tone(20);
			},
			transcribe: async () => {
				calls++;
				return answer("Never.");
			},
			signal: abort.signal,
		});
		expect([calls, loads]).toEqual([0, 0]);
		expect(result).toMatchObject({ found: 1, filled: 0, failedAgain: 0, noAudio: 0, unsent: 0, aborted: true, fills: [] });
	});

	it("a request that is cut off by the stop is not asked twice", async () => {
		// After an unload the request in flight fails (the server is gone); asking again would start the server once more.
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 10 })].join("\n");
		const abort = new AbortController();
		let calls = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 5 },
			loadAudio: async () => tone(10),
			transcribe: async () => {
				calls++;
				abort.abort();
				throw new Error("socket hang up");
			},
			signal: abort.signal,
		});
		expect(calls).toBe(1);
		expect(result.aborted).toBe(true);
		expect(result.failedAgain).toBe(0);
	});

	it("stopped during the second look at a quiet stretch: the line stays as it is, and nothing is written", async () => {
		// A voice 30 dB down, told from silence only against the 20 seconds before it: the first pass
		// sends nothing, the second (with those seconds) cuts two chunks. Stopped while the first is
		// with Whisper, the second is dropped unsent, and a fill would take the line away over it.
		const pcm = new Float32Array(30 * RATE);
		for (let i = 0; i < pcm.length; i++) if ((i / RATE) % 1.5 < 1) pcm[i] = 0.004 * Math.sin((2 * Math.PI * 220 * i) / RATE);
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 20, end: 22 }), "", "**[0:22]** After."].join("\n");
		const run = async (stop: boolean) => {
			const abort = new AbortController();
			const written: GapFill[] = [];
			let calls = 0;
			const result = await fillGaps(section, {
				sampleRate: RATE,
				chunker: { maxChunkSec: 1 },
				loadAudio: async () => pcm,
				transcribe: async () => {
					calls++;
					if (stop) abort.abort();
					return answer(`Quiet ${calls}.`);
				},
				signal: abort.signal,
				onFill: (fill) => void written.push(fill),
			});
			return { result, written, calls };
		};
		// Not stopped, the stretch is two requests and one fill: the case really is the second pass.
		const whole = await run(false);
		expect(whole.calls).toBe(2);
		expect(whole.result).toMatchObject({ filled: 1, unsent: 0, aborted: false });
		const stopped = await run(true);
		expect(stopped.calls).toBe(1);
		expect(stopped.result).toMatchObject({ found: 1, filled: 0, failedAgain: 0, unsent: 0, aborted: true, fills: [] });
		expect(stopped.written).toEqual([]);
		expect(applyGapFills(section, stopped.result.fills)).toBe(section);
	});

	it("reports how far a stretch is: which stretch of how many, and the seconds of it that are transcribed", async () => {
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 6 }), "", "**[0:06]** Middle.", "", gapLine({ start: 20, end: 40 })].join("\n");
		const seen: { index: number; total: number; doneSec: number; lengthSec: number }[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 10 },
			loadAudio: async () => tone(40),
			transcribe: async () => answer("Words."),
			onStretchProgress: (index, total, doneSec, lengthSec) => seen.push({ index, total, doneSec, lengthSec }),
		});
		expect(result).toMatchObject({ found: 2, filled: 2, aborted: false });
		expect(seen.length).toBeGreaterThan(0);
		for (const p of seen) {
			expect(p.total).toBe(2);
			expect(p.lengthSec).toBe(p.index === 0 ? 6 : 20);
			expect(p.doneSec).toBeGreaterThanOrEqual(0);
			expect(p.doneSec).toBeLessThanOrEqual(p.lengthSec); // never "110%"
		}
		// The first stretch, then the second, and within each the seconds only grow, up to its length.
		expect(seen.map((p) => p.index)).toEqual([...seen.map((p) => p.index)].sort());
		for (const index of [0, 1]) {
			const done = seen.filter((p) => p.index === index).map((p) => p.doneSec);
			expect(done).toEqual([...done].sort((a, b) => a - b));
			expect(done[done.length - 1]).toBe(index === 0 ? 6 : 20);
		}
		// The second stretch is two requests: it was reported half-way, not only at its end.
		expect(seen.some((p) => p.index === 1 && p.doneSec === 10)).toBe(true);
	});

	it("a quiet stretch that is cut a second time is reported once, from 0 to its end: the pass that sends nothing reports nothing", async () => {
		// The audio of "stopped during the second look at a quiet stretch": the first pass judges every
		// chunk silent (that is the whole stretch "done" at once), the second sends two chunks.
		const pcm = new Float32Array(30 * RATE);
		for (let i = 0; i < pcm.length; i++) if ((i / RATE) % 1.5 < 1) pcm[i] = 0.004 * Math.sin((2 * Math.PI * 220 * i) / RATE);
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 20, end: 22 }), "", "**[0:22]** After."].join("\n");
		let calls = 0;
		const seen: { doneSec: number; lengthSec: number; calls: number }[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 1 },
			loadAudio: async () => pcm,
			transcribe: async () => {
				calls++;
				return answer(`Quiet ${calls}.`);
			},
			onStretchProgress: (_index, _total, doneSec, lengthSec) => seen.push({ doneSec, lengthSec, calls }),
		});
		expect(calls).toBe(2); // the case really is the second pass
		expect(result).toMatchObject({ filled: 1, unsent: 0, aborted: false });
		expect(seen.length).toBeGreaterThan(0);
		for (const p of seen) expect(p.lengthSec).toBe(2);
		// Never backwards, and so never "100%" followed by "0%".
		const done = seen.map((p) => p.doneSec);
		expect(done).toEqual([...done].sort((a, b) => a - b));
		// Half-way is reported: the percent moves while Whisper works.
		expect(seen.some((p) => p.doneSec > 0 && p.doneSec < p.lengthSec)).toBe(true);
		// And the whole stretch is not reported as done before anything was asked of Whisper.
		expect(seen.filter((p) => p.doneSec >= p.lengthSec).every((p) => p.calls > 0)).toBe(true);
		expect(done[done.length - 1]).toBe(2);
	});

	it("knows a cancelled step from a failed one", () => {
		const cancelled = new Error("Cancelled");
		cancelled.name = "AbortError";
		expect(isAbortError(cancelled)).toBe(true);
		expect(isAbortError(new Error("whisper-server exited"))).toBe(false);
		expect(isAbortError(null)).toBe(false);
	});
});

// ------------------------------------------------------- decoding a recording

describe("decodeAudioFile: a whole lecture is decoded at 16 kHz, not at the device's rate", () => {
	afterEach(() => vi.unstubAllGlobals());

	/** An AudioContext that decodes to one second at its own rate, as Chromium's does; each channel has its own level. */
	function fakeContext(refuseRate: boolean, levels: number[] = [0.25]): { asked: (number | undefined)[]; decoded: Float32Array[] } {
		const asked: (number | undefined)[] = [];
		const decoded: Float32Array[] = [];
		class FakeAudioContext {
			sampleRate: number;
			constructor(options?: { sampleRate?: number }) {
				asked.push(options?.sampleRate);
				if (refuseRate && options?.sampleRate !== undefined) throw new Error("NotSupportedError");
				this.sampleRate = options?.sampleRate ?? 48000;
			}
			async decodeAudioData(): Promise<{ numberOfChannels: number; length: number; sampleRate: number; getChannelData(c: number): Float32Array }> {
				decoded.push(...levels.map((level) => new Float32Array(this.sampleRate).fill(level)));
				return { numberOfChannels: levels.length, length: this.sampleRate, sampleRate: this.sampleRate, getChannelData: (c) => decoded[c] ?? new Float32Array(0) };
			}
			async close(): Promise<void> {}
		}
		vi.stubGlobal("AudioContext", FakeAudioContext);
		return { asked, decoded };
	}

	it("asks for a 16 kHz context, so the decoded samples are a third of the size and are not copied again", async () => {
		const { asked } = fakeContext(false);
		const pcm = await decodeAudioFile(new ArrayBuffer(8));
		expect(asked).toEqual([RATE]);
		expect(pcm.length).toBe(RATE);
	});

	it("mixes a stereo recording into its first channel in place, without a third array of that length", async () => {
		const { decoded } = fakeContext(false, [0.25, 0.75]);
		const pcm = await decodeAudioFile(new ArrayBuffer(8));
		expect(pcm).toBe(decoded[0]); // the decoded channel itself, not a copy
		expect(pcm.length).toBe(RATE);
		expect([pcm[0], pcm[RATE / 2], pcm[RATE - 1]]).toEqual([0.5, 0.5, 0.5]); // the mean of the two
		// A mono recording comes back untouched.
		const mono = fakeContext(false);
		const same = await decodeAudioFile(new ArrayBuffer(8));
		expect(same).toBe(mono.decoded[0]);
		expect(same[0]).toBe(0.25);
	});

	it("falls back to the device's rate where a 16 kHz context is refused, and resamples as before", async () => {
		const { asked } = fakeContext(true);
		const pcm = await decodeAudioFile(new ArrayBuffer(8));
		expect(asked).toEqual([RATE, undefined]);
		expect(pcm.length).toBe(RATE);
	});
});

// ------------------------------------------------------------------ monitor

/** Chromium's BatteryManager, as far as the monitor uses it. */
class FakeManager {
	level = 0.42;
	charging = false;
	listeners = new Map<string, Set<() => void>>();

	addEventListener(type: string, fn: () => void): void {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)?.add(fn);
	}

	removeEventListener(type: string, fn: () => void): void {
		this.listeners.get(type)?.delete(fn);
	}

	fire(type: "levelchange" | "chargingchange"): void {
		for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
	}

	count(): number {
		return [...this.listeners.values()].reduce((n, set) => n + set.size, 0);
	}
}

/** Lets the promise of getBattery() be answered. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("BatteryMonitor: reading navigator.getBattery without ever throwing", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("the reading is not known when the API is missing, when it refuses, and when there is no window at all", async () => {
		vi.stubGlobal("window", { navigator: {} });
		const missing = new BatteryMonitor();
		expect(() => missing.start()).not.toThrow();
		expect(missing.reading()).toBeNull();

		vi.stubGlobal("window", { navigator: { getBattery: () => Promise.reject(new Error("NotAllowedError")) } });
		const refused = new BatteryMonitor();
		refused.start();
		await settle();
		expect(refused.reading()).toBeNull();

		vi.stubGlobal("window", {
			navigator: {
				getBattery: () => {
					throw new Error("not in this window");
				},
			},
		});
		const throwing = new BatteryMonitor();
		expect(() => throwing.start()).not.toThrow();
		expect(throwing.reading()).toBeNull();

		vi.unstubAllGlobals();
		const nowhere = new BatteryMonitor();
		expect(() => nowhere.start()).not.toThrow();
		expect(nowhere.reading()).toBeNull();
		expect(() => nowhere.stop()).not.toThrow();
		// Not known is never a restriction.
		expect(mayTranscribe(POLICY, nowhere.reading())).toBe(true);
		expect(maySummarize(POLICY, nowhere.reading())).toBe(true);
	});

	it("an answer that is not a battery is not known either, and gets no listener", async () => {
		const odd = new FakeManager();
		(odd as unknown as { level: unknown }).level = "full";
		vi.stubGlobal("window", { navigator: { getBattery: () => Promise.resolve(odd) } });
		const monitor = new BatteryMonitor();
		monitor.start();
		await settle();
		expect(monitor.reading()).toBeNull();
		expect(odd.count()).toBe(0);
	});

	it("reads the level, tells its listeners of every change, and takes its listeners back when stopped", async () => {
		const manager = new FakeManager();
		vi.stubGlobal("window", { navigator: { getBattery: () => Promise.resolve(manager) } });
		const monitor = new BatteryMonitor();
		let heard = 0;
		const unsubscribe = monitor.subscribe(() => heard++);
		// One listener's mistake does not keep the others from hearing.
		monitor.subscribe(() => {
			throw new Error("a listener's own mistake");
		});
		let second = 0;
		monitor.subscribe(() => second++);
		monitor.start();
		expect(monitor.reading()).toBeNull(); // not answered yet
		await settle();
		expect(monitor.reading()).toEqual({ level: 0.42, charging: false });
		expect(heard).toBe(1); // the first reading is a change from "not known"
		expect(second).toBe(1);

		manager.level = 0.55;
		manager.fire("levelchange");
		expect(monitor.reading()).toEqual({ level: 0.55, charging: false });
		manager.charging = true;
		manager.fire("chargingchange");
		expect(monitor.reading()).toEqual({ level: 0.55, charging: true });
		expect(heard).toBe(3);

		unsubscribe();
		manager.fire("levelchange");
		expect(heard).toBe(3);
		expect(second).toBe(4);

		monitor.stop();
		expect(manager.count()).toBe(0);
		expect(monitor.reading()).toBeNull();
		manager.fire("levelchange");
		expect(second).toBe(4);
	});

	it("stopped before the battery answered, it leaves no listener behind", async () => {
		const manager = new FakeManager();
		vi.stubGlobal("window", { navigator: { getBattery: () => Promise.resolve(manager) } });
		const monitor = new BatteryMonitor();
		monitor.start();
		monitor.stop();
		await settle();
		expect(manager.count()).toBe(0);
		expect(monitor.reading()).toBeNull();
	});

	it("a desktop's answer (charging, full) is a reading that restricts nothing and keeps no audio by itself", async () => {
		const manager = new FakeManager();
		manager.level = 1;
		manager.charging = true;
		vi.stubGlobal("window", { navigator: { getBattery: () => Promise.resolve(manager) } });
		const monitor = new BatteryMonitor();
		monitor.start();
		await settle();
		expect(mayTranscribe(POLICY, monitor.reading())).toBe(true);
		expect(maySummarize(POLICY, monitor.reading())).toBe(true);
		expect(couldHoldTranscription(POLICY, monitor.reading())).toBe(false);
		monitor.stop();
	});
});
