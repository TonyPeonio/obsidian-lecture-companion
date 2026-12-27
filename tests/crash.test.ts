// A recording must survive a crash, a quit and a failed request. Obsidian cannot run here, so
// everything is driven through fakes: a recorder that emits slices and frames on demand, a file
// that fails or stops mid-write, a vault and a journal in memory, and a crash that is simply the
// session object dropped without stop() or dispose().

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptionPipeline, type TranscriptSegment } from "../src/core/audio/pipeline";
import { sectionBody, SECTION_TRANSCRIPT, upsertSection } from "../src/core/notes";
import { AudioCopyWriter, CLOSING_GRACE_MS, parseOpenRecording, recoverInterrupted, recoveryNotice, type AudioSink, type OpenRecording, type RecordingJournal, type RecoveryIO } from "../src/core/recording";
import { applyGapFills, fillGaps, gapFillSummary } from "../src/core/retranscribe";
import { findGaps, findTimestamps, gapLine, gapOfLine, hasGaps, parseTranscript, renderTranscript } from "../src/core/transcript";
import { translationChunks } from "../src/core/translate";
import type LectureCompanionPlugin from "../src/main";
import type { LectureRecorder, RecorderCallbacks, RecorderOptions } from "../src/recorder";
import { cleanTranscript, LectureSession } from "../src/session";
import { DEFAULT_SETTINGS } from "../src/settings";

const RATE = 16000;

function tone(seconds: number, amplitude = 0.3): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

function bytes(...values: number[]): ArrayBuffer {
	return new Uint8Array(values).buffer;
}

async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 2000; i++) {
		if (done()) return;
		await new Promise((r) => setTimeout(r, 1));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/** An append-only file that can be told to fail, or to stop in the middle of a write. */
class FakeFile implements AudioSink {
	data: number[] = [];
	/** The next N appends write nothing and throw. */
	failNext = 0;
	/** The next append writes this many bytes, then throws. */
	partialNext: number | null = null;
	dead = false;
	/** Appends fail until the clock reaches this (a sync client or a virus scanner holds the file). */
	lockedUntil = 0;
	statWorks = true;
	appends = 0;

	async append(buffer: ArrayBuffer): Promise<void> {
		this.appends++;
		const b = [...new Uint8Array(buffer)];
		if (this.dead) throw new Error("EIO: the disk is gone");
		if (Date.now() < this.lockedUntil) throw new Error("EBUSY: file is locked");
		if (this.failNext > 0) {
			this.failNext--;
			throw new Error("EBUSY: file is locked");
		}
		if (this.partialNext !== null) {
			this.data.push(...b.slice(0, this.partialNext));
			this.partialNext = null;
			throw new Error("ENOSPC: no space left");
		}
		this.data.push(...b);
	}

	async size(): Promise<number | null> {
		return this.statWorks ? this.data.length : null;
	}
}

// ---------------------------------------------------------------- audio copy

describe("AudioCopyWriter", () => {
	it("appends slices in the order they were recorded, even when a later one is read first", async () => {
		const file = new FakeFile();
		const writer = new AudioCopyWriter(file);
		let first!: (b: ArrayBuffer) => void;
		writer.push(new Promise<ArrayBuffer>((r) => (first = r)));
		writer.push(Promise.resolve(bytes(4, 5)));
		writer.push(bytes(6));
		await new Promise((r) => setTimeout(r, 5));
		expect(file.data).toEqual([]); // nothing overtakes the first slice
		first(bytes(1, 2, 3));
		const result = await writer.close();
		expect(file.data).toEqual([1, 2, 3, 4, 5, 6]);
		expect(result).toEqual({ written: 6, unwritten: [] });
	});

	it("is on disk before close: a crash after a slice was written loses nothing of it", async () => {
		const file = new FakeFile();
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1, 2));
		writer.push(bytes(3));
		await until(() => file.data.length === 3, "the slices to reach the file");
		expect(file.data).toEqual([1, 2, 3]); // close() was never called
		expect(writer.written).toBe(3);
	});

	it("keeps a slice whose write failed and writes it, in order, with the next one", async () => {
		const file = new FakeFile();
		const errors: string[] = [];
		const writer = new AudioCopyWriter(file, (e) => errors.push(e.message));
		file.failNext = 2;
		writer.push(bytes(1, 2));
		await until(() => file.appends === 1, "the first try");
		expect(writer.failing).toBe(true);
		writer.push(bytes(3, 4)); // second try of slice 1 fails too; slice 2 waits behind it
		await until(() => file.appends === 2, "the second try");
		expect(file.data).toEqual([]);
		writer.push(bytes(5));
		const result = await writer.close();
		expect(file.data).toEqual([1, 2, 3, 4, 5]);
		expect(result).toEqual({ written: 5, unwritten: [] });
		expect(errors).toEqual(["EBUSY: file is locked"]); // said once, not per try
	});

	it("continues a write that stopped half-way from the byte the file really ends at", async () => {
		const file = new FakeFile();
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1, 2));
		await until(() => file.data.length === 2, "the first slice");
		file.partialNext = 3;
		writer.push(bytes(3, 4, 5, 6, 7));
		writer.push(bytes(8));
		await until(() => writer.failing, "the write that stops half-way");
		expect(file.data).toEqual([1, 2, 3, 4, 5]); // three of the five bytes are in the file
		expect(writer.written).toBe(5);
		const result = await writer.close();
		expect(file.data).toEqual([1, 2, 3, 4, 5, 6, 7, 8]); // no byte twice, none missing
		expect(result.written).toBe(8);
	});

	it("takes a failed write as not written when the file's length cannot be read", async () => {
		const file = new FakeFile();
		file.statWorks = false;
		file.failNext = 1;
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1, 2));
		writer.push(bytes(3));
		expect((await writer.close()).written).toBe(3);
		expect(file.data).toEqual([1, 2, 3]);
	});

	it("reports what never reached a file that stays broken, in order, and how much did", async () => {
		const file = new FakeFile();
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1, 2));
		await until(() => file.data.length === 2, "the first slice");
		file.dead = true;
		writer.push(bytes(3, 4));
		writer.push(bytes(5));
		const result = await writer.close();
		expect(file.data).toEqual([1, 2]);
		expect(result.written).toBe(2);
		expect(result.unwritten.map((b) => [...new Uint8Array(b)])).toEqual([[3, 4], [5]]);
		expect(result.error?.message).toBe("EIO: the disk is gone");
	});

	it("at close, waits for a file that is held for a moment instead of dropping the end of the recording", async () => {
		const file = new FakeFile();
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1, 2));
		await until(() => file.data.length === 2, "the first slice");
		file.lockedUntil = Date.now() + 40; // held just as Stop is pressed
		writer.push(bytes(3, 4));
		writer.push(bytes(5));
		let pauses = 0;
		const result = await writer.close(4, () => {
			pauses++;
			return new Promise((r) => setTimeout(r, 25));
		});
		expect(file.data).toEqual([1, 2, 3, 4, 5]);
		expect(result).toEqual({ written: 5, unwritten: [] });
		expect(pauses).toBeGreaterThan(0);
		expect(pauses).toBeLessThan(4);
	});

	it("at close, does not wait for a file that never took a byte: all of it is still in memory", async () => {
		const file = new FakeFile();
		file.dead = true;
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1, 2));
		writer.push(bytes(3));
		let pauses = 0;
		const result = await writer.close(4, async () => {
			pauses++;
		});
		expect(pauses).toBe(0);
		expect(result.written).toBe(0);
		expect(result.unwritten.map((b) => [...new Uint8Array(b)])).toEqual([[1, 2], [3]]);
	});

	it("skips a slice that could not be read and ignores slices after close", async () => {
		const file = new FakeFile();
		const writer = new AudioCopyWriter(file);
		writer.push(bytes(1));
		writer.push(Promise.reject(new Error("blob gone")));
		writer.push(bytes(2));
		await writer.close();
		writer.push(bytes(3));
		await new Promise((r) => setTimeout(r, 5));
		expect(file.data).toEqual([1, 2]);
	});
});

// ------------------------------------------------------------ failed chunks

describe("a chunk that was not transcribed", () => {
	it("is reported with its time range when the request fails after the retry", async () => {
		const gaps: { start: number; end: number }[] = [];
		let calls = 0;
		const pipeline = new TranscriptionPipeline(
			async () => {
				calls++;
				if (calls === 2 || calls === 3) throw new Error("ECONNRESET");
				return { text: "ok.", segments: [] };
			},
			{ onGap: (g) => gaps.push(g) },
		);
		pipeline.enqueue({ pcm: tone(2), startSec: 0, endSec: 2, silent: false });
		pipeline.enqueue({ pcm: tone(2), startSec: 2, endSec: 4, silent: false });
		pipeline.enqueue({ pcm: tone(2), startSec: 4, endSec: 6, silent: false });
		await pipeline.drain();
		expect(calls).toBe(4);
		expect(gaps).toEqual([{ start: 2, end: 4 }]);
		expect(pipeline.segments.map((s) => s.start)).toEqual([0, 4]);
	});

	it("abandon() reports the chunk in flight, the ones waiting and any that still arrive, and drops the late answer", async () => {
		const gaps: { start: number; end: number }[] = [];
		const got: TranscriptSegment[] = [];
		let answer!: () => void;
		const pipeline = new TranscriptionPipeline(
			() => new Promise((resolve) => (answer = () => resolve({ text: "late.", segments: [] }))),
			{ onGap: (g) => gaps.push(g), onSegments: (s) => got.push(...s) },
		);
		pipeline.enqueue({ pcm: tone(2), startSec: 0, endSec: 2, silent: false });
		pipeline.enqueue({ pcm: tone(2), startSec: 2, endSec: 4, silent: true });
		pipeline.enqueue({ pcm: tone(2), startSec: 4, endSec: 6, silent: false });
		await until(() => typeof answer === "function", "the request to start");
		pipeline.abandon();
		pipeline.enqueue({ pcm: tone(1), startSec: 6, endSec: 7, silent: false });
		expect(gaps).toEqual([{ start: 0, end: 2 }, { start: 4, end: 6 }, { start: 6, end: 7 }]); // the silent chunk is not a gap
		answer();
		await pipeline.drain();
		expect(got).toEqual([]);
		expect(gaps).toHaveLength(3);
	});

	it("is a transcript line of its own, in the transcript's format, where its text would have been", () => {
		const segments: TranscriptSegment[] = [
			{ start: 0, end: 4, text: "First part." },
			{ start: 750.4, end: 760, text: "After the outage." },
		];
		const out = renderTranscript(segments, { gaps: [{ start: 20.2, end: 40 }, { start: 40, end: 59.5 }, { start: 3725, end: 3745 }] });
		expect(out.split("\n\n")).toEqual([
			"**[0:00]** First part.",
			"**[0:20]** ⚠ Not transcribed (0:20–1:00)", // two chunks in a row are one line; the range is widened to whole seconds
			"**[12:30]** After the outage.",
			"**[1:02:05]** ⚠ Not transcribed (1:02:05–1:02:25)",
		]);
		// Timestamps still parse: every line has one, the gap's is clickable like any other.
		expect(parseTranscript(out).map((p) => p.start)).toEqual([0, 20, 750, 3725]);
		expect(findTimestamps(out.split("\n\n")[1] ?? "").map((t) => t.seconds)).toEqual([20]);
		expect(parseTranscript(out).map((p) => p.gap)).toEqual([undefined, { start: 20, end: 60 }, undefined, { start: 3725, end: 3745 }]);
	});

	it("keeps marks and gaps in time order at the end of a transcript", () => {
		const out = renderTranscript([{ start: 0, end: 4, text: "Words." }], { marks: [{ at: 8, kind: "important" }, { at: 50, kind: "confusing" }], gaps: [{ start: 20, end: 40 }] });
		expect(out.split("\n\n")).toEqual(["**[0:00]** Words.", "**[0:08]** ⭐ Important", "**[0:20]** ⚠ Not transcribed (0:20–0:40)", "**[0:50]** ❓ Confusing"]);
	});

	it("round-trips through gapLine and gapOfLine, and is not taken for speech", () => {
		expect(gapOfLine(gapLine({ start: 65, end: 80 }))).toEqual({ start: 65, end: 80 });
		expect(gapOfLine(gapLine({ start: 3600, end: Infinity }))).toEqual({ start: 3600, end: Infinity });
		expect(gapLine({ start: 3600, end: Infinity })).toBe("**[1:00:00]** ⚠ Not transcribed (1:00:00–end)");
		expect(gapOfLine("**[1:05]** The lecturer said it was not transcribed (1:05–1:20)")).toBeNull();
		expect(gapOfLine("**[1:05]** ⚠ Not transcribed (1:20–1:05)")).toBeNull();
		const section = ["**[0:00]** Real words.", "", gapLine({ start: 20, end: 40 }), "", "a continuation line"].join("\n");
		expect(hasGaps(section)).toBe(true);
		// The model that writes the summary and the translation never sees the line; the note keeps it.
		expect(cleanTranscript(section, false)).toBe("**[0:00]** Real words.\n\na continuation line");
		expect(cleanTranscript(section, true)).toContain("⚠ Not transcribed");
		expect(translationChunks(parseTranscript(section))).toEqual(["**[0:00]** Real words."]);
		// A line without a timestamp after a gap line is not glued to it.
		expect(parseTranscript(section).find((p) => p.gap)?.text).toBe("⚠ Not transcribed (0:20–0:40)");
	});

	it("is found with the recording embedded above it", () => {
		const section = ["![[Bio 2026-11-17 0900.webm]]", "", "**[0:00]** Monday.", "", gapLine({ start: 20, end: 40 }), "", "![[slides.pdf]]", "![[Bio 2026-11-18 0900.webm|player]]", "", gapLine({ start: 5, end: Infinity })].join("\n");
		expect(findGaps(section).map((g) => [g.start, g.end, g.audio, g.line])).toEqual([
			[20, 40, "Bio 2026-11-17 0900.webm", 4],
			[5, Infinity, "Bio 2026-11-18 0900.webm", 9],
		]);
		expect(findGaps(gapLine({ start: 1, end: 2 }))[0]?.audio).toBeNull();
	});
});

// ----------------------------------------- transcribe the missing parts again

describe("fillGaps", () => {
	const answer = (text: string) => ({ text, segments: [{ start: 0.5, end: 2, text }] });

	it("replaces each line by the transcript of that stretch of the saved recording, on the recording's timeline", async () => {
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 30, end: 36 }), "", "**[0:36]** After.", "", gapLine({ start: 50, end: Infinity })].join("\n");
		const sent: number[] = [];
		const loads: string[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async (link) => {
				loads.push(link);
				return tone(58);
			},
			transcribe: async (wav) => {
				sent.push((wav.byteLength - 44) / 2 / RATE);
				return answer(sent.length === 1 ? "The missing middle." : "The missing end.");
			},
		});
		expect(loads).toEqual(["rec.webm"]); // decoded once for both gaps
		expect(sent).toEqual([6, 8]); // 0:30–0:36, and 0:50 to the end of the 58 s recording
		expect(result).toMatchObject({ found: 2, filled: 2, failedAgain: 0, noAudio: 0 });
		expect(applyGapFills(section, result.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:30]** The missing middle.", "**[0:36]** After.", "**[0:50]** The missing end."]);
		expect(gapFillSummary(result)).toBe("Missing parts: 2 parts transcribed from the recording.");
	});

	it("leaves a line as it is when its recording is missing, and marks again what fails again", async () => {
		const lost = gapLine({ start: 10, end: 20 });
		const section = [lost, "", "![[rec.webm]]", "", gapLine({ start: 0, end: 30 }), "", gapLine({ start: 500, end: 520 }), "", gapLine({ start: 600, end: Infinity })].join("\n");
		let calls = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 10 },
			loadAudio: async () => tone(30),
			// The first 10 s chunk works, the second fails twice (one retry), the third works.
			transcribe: async () => {
				calls++;
				if (calls === 2 || calls === 3) throw new Error("still down");
				return answer(`Chunk at call ${calls}.`);
			},
		});
		expect(result).toMatchObject({ found: 4, filled: 0, failedAgain: 1, noAudio: 3 });
		const after = applyGapFills(section, result.fills);
		expect(after.split("\n\n")).toEqual([
			lost, // no recording above it
			"![[rec.webm]]",
			"**[0:00]** Chunk at call 1.",
			"**[0:10]** ⚠ Not transcribed (0:10–0:20)",
			"**[0:20]** Chunk at call 4.",
			"**[8:20]** ⚠ Not transcribed (8:20–8:40)", // the 30 s recording does not reach it
			// "10:00 to the end" of a recording that ends before 10:00: nothing was heard that could
			// take the line's place, so it stays too (it used to be removed and counted as transcribed).
			"**[10:00]** ⚠ Not transcribed (10:00–end)",
		]);
		expect(gapFillSummary(result)).toBe("Missing parts: 1 part failed again and is still marked; 3 parts left as they are (the recording is missing, cannot be read, or ends before).");
	});

	it("keeps a line for the rest of a stretch when the recording ends inside it", async () => {
		// 0:17–0:40 was not transcribed, and the audio file holds 24.4 s: its last slices were never written.
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 17, end: 40 }), "", "**[0:40]** After."].join("\n");
		const sent: number[] = [];
		const deps = {
			sampleRate: RATE,
			loadAudio: async () => tone(24.4),
			transcribe: async (wav: ArrayBuffer) => {
				sent.push(Math.round(((wav.byteLength - 44) / 2 / RATE) * 10) / 10);
				return answer("What the file still holds.");
			},
		};
		const result = await fillGaps(section, deps);
		expect(sent).toEqual([7.4]);
		expect(result).toMatchObject({ found: 1, filled: 0, failedAgain: 0, noAudio: 0, shortAudio: 1, unsent: 0 });
		const after = applyGapFills(section, result.fills);
		// The 15.6 s the file does not hold are still marked, from the next whole second on.
		expect(after.split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:17]** What the file still holds.", "**[0:25]** ⚠ Not transcribed (0:25–0:40)", "**[0:40]** After."]);
		expect(gapFillSummary(result)).toBe("Missing parts: 1 part transcribed as far as the recording goes, the rest is still marked (the recording ends before the part does).");
		// Run again, the line for the rest is left as it is and nothing is sent a second time.
		const again = await fillGaps(after, deps);
		expect(sent).toEqual([7.4]);
		expect(again).toMatchObject({ found: 1, filled: 0, noAudio: 1, shortAudio: 0 });
		expect(applyGapFills(after, again.fills)).toBe(after);
	});

	it("does not call a stretch cut short for the second a line's end is rounded up by", async () => {
		// Recorded to 29.3 s, so the line says 0:30; the decoded file is another half second shorter.
		const section = ["![[rec.webm]]", "", gapLine({ start: 17.2, end: 29.3 })].join("\n");
		expect(section).toContain("(0:17–0:30)");
		const result = await fillGaps(section, { sampleRate: RATE, loadAudio: async () => tone(28.8), transcribe: async () => answer("The last words.") });
		expect(result).toMatchObject({ found: 1, filled: 1, shortAudio: 0, noAudio: 0 });
		expect(applyGapFills(section, result.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:17]** The last words."]);
	});

	it("keeps edits made to the note while Whisper worked", () => {
		const line = gapLine({ start: 5, end: 9 });
		const edited = ["**[0:00]** Before, corrected by hand.", "", line, "", "A new line."].join("\n");
		expect(applyGapFills(edited, [{ line, text: "**[0:05]** Filled." }])).toBe("**[0:00]** Before, corrected by hand.\n\n**[0:05]** Filled.\n\nA new line.");
		expect(applyGapFills("**[0:00]** The line was deleted meanwhile.", [{ line, text: "**[0:05]** Filled." }])).toBe("**[0:00]** The line was deleted meanwhile.");
	});

	/** A voice 30 dB down: a second of words, half a second of pause. Told from silence only against itself (see the chunker). */
	function quietVoice(seconds: number): Float32Array {
		const out = new Float32Array(Math.round(seconds * RATE));
		for (let i = 0; i < out.length; i++) if ((i / RATE) % 1.5 < 1) out[i] = 0.004 * Math.sin((2 * Math.PI * 220 * i) / RATE);
		return out;
	}

	it("judges a quiet stretch of two seconds against the 20 seconds before it, as while recording, and sends it", async () => {
		const pcm = quietVoice(30);
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 20, end: 22 }), "", "**[0:22]** After."].join("\n");
		const sent: number[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => pcm,
			transcribe: async (wav) => {
				sent.push((wav.byteLength - 44) / 2 / RATE);
				return answer("The quiet words.");
			},
		});
		// On its own, two seconds are too short to tell a quiet voice from silence, and nothing was sent.
		expect(sent).toEqual([2]);
		expect(result).toMatchObject({ found: 1, filled: 1, failedAgain: 0, noAudio: 0, unsent: 0 });
		expect(applyGapFills(section, result.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:20]** The quiet words.", "**[0:22]** After."]);
	});

	it("never removes a line because its audio was skipped unsent", async () => {
		// The quiet voice at the very start of a recording, with nothing before it to judge it against, then digital silence.
		const pcm = new Float32Array(30 * RATE);
		pcm.set(quietVoice(2));
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 2 }), "", "**[0:02]** Text.", "", gapLine({ start: 10, end: Infinity })].join("\n");
		let calls = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => pcm,
			transcribe: async () => {
				calls++;
				return answer("Never asked for.");
			},
		});
		expect(calls).toBe(0);
		expect(result).toMatchObject({ found: 2, filled: 0, failedAgain: 0, noAudio: 0, unsent: 2 });
		expect(result.fills).toEqual([]);
		// Both lines are still there: whether something was said in them is not known.
		expect(applyGapFills(section, result.fills)).toBe(section);
		expect(gapFillSummary(result)).toBe("Missing parts: 2 parts left as they are (the recording is too quiet there to tell speech from silence, so nothing was sent; delete the line if nothing was said).");
	});

	it("removes a line when its audio was sent and Whisper found nothing said in it", async () => {
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 5, end: 11 }), "", "**[0:11]** After."].join("\n");
		let calls = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => tone(20),
			transcribe: async () => {
				calls++;
				return { text: "[BLANK_AUDIO]", segments: [] };
			},
		});
		expect(calls).toBe(1);
		expect(result).toMatchObject({ found: 1, filled: 1, failedAgain: 0, noAudio: 0, unsent: 0 });
		expect(applyGapFills(section, result.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:11]** After."]);
	});
});

// ------------------------------------------------------- the session, with fakes

interface HttpCall {
	url: string;
}

/** A vault, a journal and a whisper-server in memory; they outlive the session, as the disk does. */
class World {
	notes = new Map<string, string>();
	files = new Map<string, number[]>();
	/** What localStorage holds (a string, as there). */
	stored: string | null = null;
	appendFails = false;
	createFails = false;
	httpCalls: HttpCall[] = [];
	/** What the whisper-server does with the next request. */
	whisper: (n: number) => Promise<{ status: number; text: string }> = async (n) => ({ status: 200, text: JSON.stringify({ text: ` Part ${n}.`, segments: [{ start: 0, end: 2, text: ` Part ${n}.` }] }) });
	notePath = "Courses/Bio/2026-11-18.md";

	journal: RecordingJournal = {
		read: () => parseOpenRecording(this.stored === null ? null : (JSON.parse(this.stored) as unknown)),
		write: (entry) => {
			this.stored = entry === null ? null : JSON.stringify(entry);
		},
	};

	vault = {
		readSection: async (target: { path: string }, heading: string) => {
			const md = this.notes.get(target.path);
			return md === undefined ? null : sectionBody(md, heading);
		},
		writeSection: async (target: { path: string }, heading: string, body: string, mode: "append" | "replace") => {
			this.notes.set(target.path, upsertSection(this.notes.get(target.path) ?? "", heading, body, mode));
		},
		attachmentPath: async (name: string) => `Courses/Bio/attachments/${name}`,
		createBinary: async (path: string, data: ArrayBuffer) => {
			if (this.createFails) throw new Error("EPERM: cannot create");
			this.files.set(path, [...new Uint8Array(data)]);
		},
		audioSink: (path: string): AudioSink => ({
			append: async (data) => {
				if (this.appendFails) throw new Error("EBUSY: file is locked");
				this.files.set(path, [...(this.files.get(path) ?? []), ...new Uint8Array(data)]);
			},
			size: async () => this.files.get(path)?.length ?? null,
		}),
		fileSize: async (path: string) => this.files.get(path)?.length ?? null,
		removeFile: async (path: string) => {
			this.files.delete(path);
		},
		journal: () => this.journal,
	};

	recoveryIO: RecoveryIO = {
		fileSize: (path) => this.vault.fileSize(path),
		readSection: (target, heading) => this.vault.readSection(target, heading),
		writeSection: (target, heading, body) => this.vault.writeSection(target, heading, body, "replace"),
		removeFile: (path) => this.vault.removeFile(path),
	};

	plugin(): LectureCompanionPlugin {
		const fake = {
			offerFlashcards: () => undefined,
			settings: { ...DEFAULT_SETTINGS, chunkSeconds: 5, summarizeOnStop: false, alignSlides: false, keepAudio: true },
			vault: this.vault,
			startServer: async () => "http://127.0.0.1:1",
			learnCourseAlias: async () => undefined,
			courseNamed: (name: string) => name.trim(),
			ensureLectureNote: async () => {
				if (!this.notes.has(this.notePath)) this.notes.set(this.notePath, "## Summary\n\n_No summary yet._\n\n## Transcript\n\n_No transcript yet._\n");
				return { path: this.notePath };
			},
			courseVocabulary: async () => [],
			server: { ensureRunning: async () => "http://127.0.0.1:1", touch: () => undefined },
			http: async (opts: { url: string }) => {
				this.httpCalls.push({ url: opts.url });
				const res = await this.whisper(this.httpCalls.length);
				return { status: res.status, headers: {}, text: res.text, arrayBuffer: new ArrayBuffer(0) };
			},
			matchSlidesForSession: async () => undefined,
			readOwnDecks: async () => [],
			alignSlidesInNote: async () => 0,
			// As in main.ts, without the notice.
			recoverInterruptedRecording: async (force = false) => {
				await recoverInterrupted(this.journal, this.recoveryIO, Date.now(), { force });
			},
		};
		return fake as unknown as LectureCompanionPlugin;
	}

	transcript(): string {
		return sectionBody(this.notes.get(this.notePath) ?? "", SECTION_TRANSCRIPT) ?? "";
	}

	audioName(): string {
		return [...this.files.keys()][0]?.split("/").pop() ?? "";
	}

	audio(): number[] {
		return [...this.files.values()][0] ?? [];
	}
}

/** A recorder that records nothing by itself: the test says when a slice or speech arrives. */
class FakeRecorder implements LectureRecorder {
	active = false;
	keepAudio = false;
	startError: Error | null = null;
	/** What the MediaRecorder hands out when it is stopped. */
	lastSlice: number[] | null = [99];
	private cb?: RecorderCallbacks;

	audioFormat() {
		return { mime: "audio/webm;codecs=opus", extension: "webm" };
	}

	async start(options: RecorderOptions, cb: RecorderCallbacks): Promise<void> {
		if (this.startError) throw this.startError;
		this.active = true;
		this.keepAudio = options.keepAudio;
		this.cb = cb;
	}

	pause(): void {}
	resume(): void {}

	async stop(): Promise<void> {
		if (!this.active) return;
		if (this.lastSlice) this.slice(...this.lastSlice);
		this.active = false;
	}

	slice(...values: number[]): void {
		if (this.keepAudio) this.cb?.onAudio?.(new Blob([new Uint8Array(values)]));
	}

	/** Speech without a pause, in the 100 ms frames the worklet delivers. */
	speak(seconds: number): void {
		const pcm = tone(seconds);
		for (let i = 0; i < pcm.length; i += RATE / 10) this.cb?.onFrame(pcm.subarray(i, i + RATE / 10));
	}
}

describe("LectureSession: a recording survives", () => {
	/** The session's timers: they fire only when the test says a minute has passed. */
	let intervals: { fn: () => void; ms: number }[] = [];
	const minutePasses = (): void => intervals.filter((t) => t.ms === 60_000).forEach((t) => t.fn());

	beforeEach(() => {
		intervals = [];
		vi.stubGlobal("window", {
			setInterval: (fn: () => void, ms: number) => intervals.push({ fn, ms }),
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const idle = (session: LectureSession): Promise<void> => until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");

	it("writes the audio to its file while the lecture runs, and embeds it in the note from the start", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");

		expect(world.audioName()).toMatch(/^Bio 2026-11-18 \d{4}\.webm$/); // the final name, in the attachment folder
		expect(world.audio()).toEqual([]);
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n_Recording…_`);
		expect(world.journal.read()).toMatchObject({ audioPath: `Courses/Bio/attachments/${world.audioName()}`, notePath: world.notePath, course: "Bio", date: "2026-11-18", transcribedSec: 0 });

		recorder.slice(1, 2, 3);
		recorder.slice(4, 5);
		await until(() => world.audio().length === 5, "the slices to reach the file");
		expect(world.audio()).toEqual([1, 2, 3, 4, 5]); // on disk, and the recording is still running
		expect(session.status).toBe("recording");

		await session.stop();
		expect(world.audio()).toEqual([1, 2, 3, 4, 5, 99]); // plus the slice the recorder hands out when it stops
		expect(world.journal.read()).toBeNull(); // closed properly: nothing to recover
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n_Nothing was transcribed._`);
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBeNull();
	});

	it("after a crash the audio and the transcript written so far are there, and the next start finishes the note once", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		let session: LectureSession | null = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2, 3);
		recorder.speak(5);
		await idle(session);
		minutePasses(); // the transcript is written to the note every minute
		await until(() => world.transcript().includes("Part 1."), "the minute's write");
		recorder.slice(4, 5, 6);
		recorder.speak(5); // transcribed, but the crash comes before the next minute
		await idle(session);
		await until(() => world.audio().length === 6, "the second slice");

		// The crash: no stop(), no dispose(). Only what is on disk is left.
		session = null;
		const name = world.audioName();
		expect(world.audio()).toEqual([1, 2, 3, 4, 5, 6]);
		expect(world.transcript()).toBe(`![[${name}]]\n\n**[0:00]** Part 1.\n\n_Recording… (written up to 0:05)_`);

		// Obsidian starts again.
		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		if (!result || result === "closing") throw new Error("the cut-off recording was not found");
		expect(result).toMatchObject({ audioKept: true, audioBytes: 6, noteFound: true, hasTranscript: true, embedAdded: false, gapAdded: true });
		expect(world.transcript()).toBe(`![[${name}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** ⚠ Not transcribed (0:05–end)`);
		expect(recoveryNotice(result, "Transcribe the missing parts again")).toBe(
			"The recording of Bio (2026-11-18) was cut off before it was stopped. Its audio was saved as it was recorded and is in the note with the transcript written so far. To transcribe the rest, open the note and run “Transcribe the missing parts again”.",
		);
		// Once: the journal is cleared, the next start says nothing.
		expect(world.journal.read()).toBeNull();
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBeNull();

		// And the rest of the lecture can be transcribed from the saved audio.
		const fills = await fillGaps(world.transcript(), {
			sampleRate: RATE,
			loadAudio: async (link) => (link === name ? tone(10) : null),
			transcribe: async () => ({ text: "Part 2.", segments: [{ start: 0, end: 2, text: "Part 2." }] }),
		});
		expect(applyGapFills(world.transcript(), fills.fills)).toBe(`![[${name}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** Part 2.`);
	});

	it("a journal that is older than the note: nothing that is in the note is transcribed a second time", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		// Chromium writes local storage up to a minute later than the plugin asks for it: this is what the crash leaves of it.
		const onDisk = world.journal.read();
		recorder.slice(1, 2, 3);
		recorder.speak(5);
		await idle(session);
		recorder.speak(5);
		await idle(session);
		minutePasses();
		await until(() => world.transcript().includes("Part 2."), "the minute's write");
		const crashed = new World();
		crashed.files = world.files;
		crashed.notes = world.notes;
		crashed.journal.write(onDisk);
		expect(onDisk?.transcribedSec).toBe(0);
		const name = world.audioName();
		expect(await recoverInterrupted(crashed.journal, crashed.recoveryIO)).toMatchObject({ audioKept: true, hasTranscript: true, gapAdded: true });
		expect(crashed.transcript()).toBe(`![[${name}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** Part 2.\n\n**[0:10]** ⚠ Not transcribed (0:10–end)`);
	});

	it.each(["_Recording… (written up to 0:05)_", "*Recording… (written up to 0:05)*", "_Recording…_", "*Recording…*"])("a note that ends with %s is not whole, whoever tidied it", async (line) => {
		const world = new World();
		const entry: OpenRecording = { audioPath: "Courses/Bio/attachments/a.webm", notePath: "Courses/Bio/2026-11-18.md", course: "Bio", date: "2026-11-18", transcribedSec: 5 };
		world.journal.write(entry);
		world.files.set(entry.audioPath, [1, 2, 3]);
		world.notes.set(entry.notePath, `## Transcript\n\n![[a.webm]]\n\n**[0:00]** Words.\n\n${line}\n`);
		await recoverInterrupted(world.journal, world.recoveryIO);
		expect(world.transcript()).toBe("![[a.webm]]\n\n**[0:00]** Words.\n\n**[0:05]** ⚠ Not transcribed (0:05–end)");
	});

	it("a window that closed after its last write of the note and before that of the journal: what is written is not asked for again", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		const ok = world.whisper;
		world.whisper = (n) => (n === 1 ? ok(n) : new Promise(() => undefined));
		await session.start("Bio", "2026-11-18");
		const onDisk = world.journal.read();
		recorder.slice(1, 2, 3);
		recorder.speak(5);
		await idle(session);
		recorder.speak(8);
		await until(() => world.httpCalls.length === 2, "the second request");
		await session.dispose();
		const whole = `![[${world.audioName()}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** ⚠ Not transcribed (0:05–0:13)`;
		expect(world.transcript()).toBe(whole);
		world.journal.write(onDisk);
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toMatchObject({ audioKept: true, noteFound: true });
		expect(world.transcript()).toBe(`${whole}\n\n**[0:13]** ⚠ Not transcribed (0:13–end)`);
	});

	// What the note holds when Obsidian starts again, what the journal says, and what has to come of it.
	const A = "![[a.webm]]", B = "![[b.webm]]", gap = (from: string) => `**[${from}]** ⚠ Not transcribed (${from}–end)`;
	it.each([
		["the line was deleted, Whisper was behind", `${A}\n\n**[0:00]** One.\n\n**[1:00]** Two.`, 100, `${A}\n\n**[0:00]** One.\n\n**[1:00]** Two.\n\n${gap("1:40")}`],
		["the line was deleted, the journal is older: a paragraph may come twice, nothing is missing", `${A}\n\n**[0:00]** One.\n\n**[1:00]** Two.`, 20, `${A}\n\n**[0:00]** One.\n\n**[1:00]** Two.\n\n${gap("1:00")}`],
		["the student went on writing behind the line", `${A}\n\n**[0:00]** One.\n\n_Recording… (written up to 1:40)_ ask about this`, 100, `${A}\n\n**[0:00]** One.\n\nask about this\n\n${gap("1:40")}`],
		["the note is older than the journal: another computer's version came back", `${A}\n\n**[0:00]** One.\n\n_Recording… (written up to 1:40)_`, 200, `${A}\n\n**[0:00]** One.\n\n${gap("1:40")}`],
		["the note has nothing of the recording", "**[0:00]** Yesterday's words.", 100, `**[0:00]** Yesterday's words.\n\n${A}\n\n${gap("0:00")}`],
		["an hour is written with its hour", `${A}\n\n**[59:00]** One.\n\n_Recording… (written up to 1:02:03)_`, 60, `${A}\n\n**[59:00]** One.\n\n${gap("1:02:03")}`],
		["another computer has recorded the second half since", `${A}\n\n**[0:00]** One.\n\n_Recording… (written up to 0:20)_\n\n${B}\n\n**[0:00]** Second half.`, 20, `${A}\n\n**[0:00]** One.\n\n${gap("0:20")}\n\n${B}\n\n**[0:00]** Second half.`],
		["a line of the student's own begins with the same word", `${A}\n\n**[0:00]** One.\n\n*Recording stopped here for the break*\n\n_Transcribing the board took a while_\n\n_Recording… (written up to 0:20)_`, 20, `${A}\n\n**[0:00]** One.\n\n*Recording stopped here for the break*\n\n_Transcribing the board took a while_\n\n${gap("0:20")}`],
		["a file was being transcribed when the window closed", `${A}\n\n**[0:00]** One.\n\n**[1:00]** ⚠ Not transcribed (1:00–2:40)`, 80, `${A}\n\n**[0:00]** One.\n\n**[1:00]** ⚠ Not transcribed (1:00–2:40)\n\n${gap("2:40")}`],
	])("the next start: %s", async (_, note, transcribedSec, expected) => {
		const world = new World();
		const entry: OpenRecording = { audioPath: "Courses/Bio/attachments/a.webm", notePath: "Courses/Bio/2026-11-18.md", course: "Bio", date: "2026-11-18", transcribedSec };
		world.journal.write(entry);
		world.files.set(entry.audioPath, [1, 2, 3]);
		world.notes.set(entry.notePath, `## Transcript\n\n${note}\n`);
		await recoverInterrupted(world.journal, world.recoveryIO);
		expect(world.transcript()).toBe(expected);
	});

	it("after a crash in the first minute the embed is put back if the note lost it", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2);
		await until(() => world.audio().length === 2, "the slice");
		expect(session.status).toBe("recording");
		// The note was overwritten from outside (sync, another device) before the crash.
		world.notes.set(world.notePath, "## Transcript\n\n_No transcript yet._\n");

		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		expect(result).toMatchObject({ audioKept: true, embedAdded: true, hasTranscript: false });
		expect(world.transcript()).toBe(`_No transcript yet._\n\n![[${world.audioName()}]]\n\n**[0:00]** ⚠ Not transcribed (0:00–end)`);
	});

	it("unloading the plugin during a recording stops and saves it instead of throwing it away", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		// The second request never comes back: the whisper-server is being stopped with the plugin.
		const ok = world.whisper;
		world.whisper = (n) => (n === 1 ? ok(n) : new Promise(() => undefined));
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2, 3);
		recorder.speak(5);
		await idle(session);
		recorder.speak(5); // in flight when the plugin is unloaded
		recorder.speak(3); // not yet a chunk
		await until(() => world.httpCalls.length === 2, "the second request");

		const unloading = session.dispose();
		// At once, before anything is awaited: a plugin update loads the new version while this one saves.
		expect(world.journal.read()?.closingAt).toBeTypeOf("number");
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBe("closing");
		await unloading; // does not wait for the request that never answers

		expect(recorder.active).toBe(false);
		expect(world.audio()).toEqual([1, 2, 3, 99]); // the last slice too
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** ⚠ Not transcribed (0:05–0:13)`);
		expect(session.status).toBe("done");
		expect(world.journal.read()).toBeNull(); // saved properly: the next start has nothing to recover
	});

	it("an unload that never finished (Obsidian quit) is recovered at the next start, after the grace period", async () => {
		const entry: OpenRecording = { audioPath: "Courses/Bio/attachments/a.webm", notePath: "Courses/Bio/2026-11-18.md", course: "Bio", date: "2026-11-18", transcribedSec: 65, closingAt: 1_000_000 };
		const world = new World();
		world.journal.write(entry);
		world.files.set(entry.audioPath, [1, 2, 3]);
		world.notes.set(entry.notePath, "## Transcript\n\n![[a.webm]]\n\n**[0:00]** Words.\n");
		expect(await recoverInterrupted(world.journal, world.recoveryIO, 1_000_000 + CLOSING_GRACE_MS - 1)).toBe("closing");
		expect(world.journal.read()).toMatchObject({ closingAt: 1_000_000 });
		expect(await recoverInterrupted(world.journal, world.recoveryIO, 1_000_000 + CLOSING_GRACE_MS)).toMatchObject({ audioKept: true, gapAdded: true });
		expect(world.transcript()).toBe("![[a.webm]]\n\n**[0:00]** Words.\n\n**[1:05]** ⚠ Not transcribed (1:05–end)");
	});

	it("a chunk whose request failed leaves a line with its time range, and the audio of it is in the file", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		const ok = world.whisper;
		let down = false;
		world.whisper = (n) => (down ? Promise.resolve({ status: 500, text: "model crashed" }) : ok(n));
		await session.start("Bio", "2026-11-18");
		recorder.speak(5);
		await idle(session);
		down = true;
		recorder.speak(5);
		await idle(session);
		expect(world.httpCalls).toHaveLength(3); // the failed chunk was tried twice
		expect(session.gaps).toEqual([{ start: 5, end: 10 }]);
		minutePasses();
		await until(() => world.transcript().includes("Not transcribed"), "the minute's write"); // visible while still recording
		down = false;
		recorder.speak(5);
		await idle(session);
		recorder.slice(7, 8);
		await session.stop();

		const name = world.audioName();
		expect(world.transcript()).toBe(`![[${name}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** ⚠ Not transcribed (0:05–0:10)\n\n**[0:10]** Part 4.`);
		expect(parseTranscript(world.transcript()).map((p) => p.start)).toEqual([0, 5, 10]);
		expect(findGaps(world.transcript())).toMatchObject([{ start: 5, end: 10, audio: name }]);
		expect(world.audio()).toEqual([7, 8, 99]);
		expect(session.error).toContain("A chunk could not be transcribed");
		expect(session.status).toBe("done");
	});

	it("a file that cannot be written for a while loses nothing; one that never can is written in one piece at stop", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2);
		await until(() => world.audio().length === 2, "the first slice");
		world.appendFails = true; // the sync client or a virus scanner holds the file
		recorder.slice(3, 4);
		recorder.slice(5);
		await new Promise((r) => setTimeout(r, 10));
		expect(world.audio()).toEqual([1, 2]);
		world.appendFails = false;
		recorder.slice(6);
		await until(() => world.audio().length === 6, "the slices that waited");
		expect(world.audio()).toEqual([1, 2, 3, 4, 5, 6]);
		await session.stop();
		expect(world.audio()).toEqual([1, 2, 3, 4, 5, 6, 99]);

		// Appending never works (and creating the empty file did not either): as before this change, one write at stop.
		const second = new World();
		second.appendFails = true;
		second.createFails = true;
		const rec2 = new FakeRecorder();
		const session2 = new LectureSession(second.plugin(), rec2);
		await session2.start("Bio", "2026-11-18");
		rec2.slice(1, 2);
		rec2.slice(3);
		expect(second.files.size).toBe(0);
		second.createFails = false;
		await session2.stop();
		expect(second.audio()).toEqual([1, 2, 3, 99]);
		expect(second.transcript()).toContain(`![[${second.audioName()}]]`);
		expect(second.journal.read()).toBeNull();
	});

	it("a recording that fails to start leaves no empty file, no embed and nothing to recover", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		recorder.startError = new Error("Permission denied");
		const session = new LectureSession(world.plugin(), recorder);
		await expect(session.start("Bio", "2026-11-18")).rejects.toThrow();
		expect(world.files.size).toBe(0);
		expect(world.transcript()).toBe("_No transcript yet._");
		expect(world.journal.read()).toBeNull();
		expect(session.audioPath).toBeUndefined();
		expect(session.status).toBe("error");
	});

	it("pressing Stop while the file is held for a moment still saves the end of the recording", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2);
		await until(() => world.audio().length === 2, "the first slice");
		world.appendFails = true; // the sync client takes the file just before Stop and lets go 40 ms later
		setTimeout(() => (world.appendFails = false), 40);
		recorder.slice(3);
		await session.stop();
		expect(world.audio()).toEqual([1, 2, 3, 99]);
		expect(world.transcript()).toContain(`![[${world.audioName()}]]`);
		expect(world.journal.read()).toBeNull();
	});

	it("a look for a cut-off recording that was put off does not touch a recording started since", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		expect(session.ownsJournal).toBe(false);
		await session.start("Bio", "2026-11-18");
		const name = world.audioName();
		const path = `Courses/Bio/attachments/${name}`;
		expect(session.ownsJournal).toBe(true);
		// The plugin was updated 31 s ago while a recording ran; the look that was put off then
		// runs now, and the entry it finds belongs to the recording that is running.
		const io: RecoveryIO = { ...world.recoveryIO, recordingNow: () => session.ownsJournal };
		expect(await recoverInterrupted(world.journal, io, Date.now() + CLOSING_GRACE_MS + 1000)).toBeNull();
		expect(world.files.get(path)).toEqual([]); // still empty in its first seconds, and not removed
		expect(world.transcript()).toBe(`![[${name}]]\n\n_Recording…_`);
		expect(world.journal.read()).toMatchObject({ audioPath: path, notePath: world.notePath });

		recorder.slice(1, 2);
		await session.stop();
		expect(world.files.get(path)).toEqual([1, 2, 99]);
		expect(world.journal.read()).toBeNull();
		expect(session.ownsJournal).toBe(false);
	});

	it("a recording started within the grace period of an unload that never finished finishes that one first", async () => {
		const world = new World();
		// Obsidian was quit during a recording and started again a few seconds later.
		const old: OpenRecording = { audioPath: "Courses/Bio/attachments/old.webm", notePath: "Courses/Bio/2026-11-17.md", course: "Bio", date: "2026-11-17", transcribedSec: 65, closingAt: Date.now() - 5000 };
		world.journal.write(old);
		world.files.set(old.audioPath, [1, 2, 3]);
		world.notes.set(old.notePath, "## Transcript\n\n![[old.webm]]\n\n**[0:00]** Words.\n");
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBe("closing"); // at start-up: look again later

		const session = new LectureSession(world.plugin(), new FakeRecorder());
		await session.start("Bio", "2026-11-18");
		// The new recording's entry took the slot, so the old one had to be finished before that.
		expect(sectionBody(world.notes.get(old.notePath) ?? "", SECTION_TRANSCRIPT)).toBe("![[old.webm]]\n\n**[0:00]** Words.\n\n**[1:05]** ⚠ Not transcribed (1:05–end)");
		expect(world.files.get(old.audioPath)).toEqual([1, 2, 3]);
		expect(world.journal.read()).toMatchObject({ notePath: world.notePath, date: "2026-11-18" });
		expect(world.journal.read()?.closingAt).toBeUndefined();
	});

	it("a second recording into the note of a cut-off one keeps that one's audio, embed and 'not transcribed' line", async () => {
		const world = new World();
		const old: OpenRecording = { audioPath: "Courses/Bio/attachments/old.webm", notePath: world.notePath, course: "Bio", date: "2026-11-18", transcribedSec: 65, closingAt: Date.now() - 5000 };
		world.journal.write(old);
		world.files.set(old.audioPath, [1, 2, 3]);
		world.notes.set(world.notePath, "## Transcript\n\n![[old.webm]]\n\n**[0:00]** Words.\n");
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		const path = world.journal.read()?.audioPath ?? "";
		const name = path.split("/").pop() ?? "";
		expect(name).toMatch(/^Bio 2026-11-18 \d{4}\.webm$/);
		const first = "![[old.webm]]\n\n**[0:00]** Words.\n\n**[1:05]** ⚠ Not transcribed (1:05–end)";
		expect(world.transcript()).toBe(`${first}\n\n![[${name}]]\n\n_Recording…_`);
		recorder.slice(7);
		await session.stop();
		expect(world.transcript()).toBe(`${first}\n\n![[${name}]]`);
		expect(world.files.get(old.audioPath)).toEqual([1, 2, 3]); // the first recording's file is not appended to
		expect(world.files.get(path)).toEqual([7, 99]);
		expect(world.files.size).toBe(2);
	});

	it("a start that fails before the recording is open leaves another recording's journal entry alone", async () => {
		const world = new World();
		const old: OpenRecording = { audioPath: "Courses/Bio/attachments/old.webm", notePath: "Courses/Bio/2026-11-17.md", course: "Bio", date: "2026-11-17", transcribedSec: 65, closingAt: Date.now() - 5000 };
		world.journal.write(old);
		const plugin = world.plugin();
		plugin.startServer = async () => {
			throw new Error("whisper-server is not installed");
		};
		// Since 0.5.0 a Whisper that does not start no longer stops a recording whose audio can be
		// kept (see battery.test.ts). It still does when no audio copy can be made, as here.
		const recorder = new FakeRecorder();
		(recorder as unknown as { audioFormat: () => null }).audioFormat = () => null;
		const session = new LectureSession(plugin, recorder);
		await expect(session.start("Bio", "2026-11-18")).rejects.toThrow();
		expect(world.journal.read()).toMatchObject({ notePath: old.notePath, closingAt: old.closingAt });
	});

	it("unloading while a stopped recording is still being transcribed is not taken for a cut-off recording", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		const ok = world.whisper;
		let fail!: (e: Error) => void;
		world.whisper = (n) => (n === 1 ? ok(n) : new Promise((_, reject) => (fail = reject)));
		await session.start("Bio", "2026-11-18");
		recorder.slice(1);
		recorder.speak(5);
		await idle(session);
		recorder.speak(5);
		await until(() => world.httpCalls.length === 2, "the second request");
		const stopping = session.stop(); // waits for Whisper to catch up
		await until(() => world.audio().length === 2, "the audio to be closed");
		expect(session.status).toBe("finishing");

		// The plugin is updated now: the old version is unloaded, the new one looks at once.
		const unloading = session.dispose();
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBe("closing");
		await unloading;
		fail(new Error("ECONNRESET")); // the whisper-server is stopped with the plugin
		await stopping;
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** ⚠ Not transcribed (0:05–0:10)`);
		expect(world.audio()).toEqual([1, 99]);
		expect(world.journal.read()).toBeNull();
	});

	it("with 'Keep the audio' off a cut-off recording is still noticed, without an audio file", async () => {
		const world = new World();
		const plugin = world.plugin();
		plugin.settings.keepAudio = false;
		const recorder = new FakeRecorder();
		const session = new LectureSession(plugin, recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2);
		recorder.speak(5);
		await idle(session);
		minutePasses();
		await until(() => world.transcript().includes("Part 1."), "the minute's write");
		expect(world.files.size).toBe(0);

		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		if (!result || result === "closing") throw new Error("the cut-off recording was not found");
		expect(result).toMatchObject({ audioKept: false, noteFound: true, hasTranscript: true, gapAdded: false });
		expect(world.transcript()).toBe("**[0:00]** Part 1."); // untouched
		expect(recoveryNotice(result, "x")).toBe("The recording of Bio (2026-11-18) was cut off before it was stopped. The transcript written so far is in the note; no audio was saved.");
	});
});

describe("recoverInterrupted", () => {
	function setup(entry: Partial<OpenRecording>, note: string | null, audio: number[] | null) {
		const world = new World();
		const full: OpenRecording = { audioPath: "Courses/Bio/attachments/a.webm", notePath: world.notePath, course: "Bio", date: "2026-11-18", transcribedSec: 0, ...entry };
		world.journal.write(full);
		if (note !== null) world.notes.set(world.notePath, note);
		if (audio !== null) world.files.set(full.audioPath, audio);
		return world;
	}

	it("does nothing and says nothing when no recording was open", async () => {
		const world = new World();
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBeNull();
	});

	it("removes an audio file that holds nothing, and its embed, and stays quiet when there is no transcript either", async () => {
		const world = setup({}, "## Transcript\n\n![[a.webm]]\n\n_Recording…_\n", []);
		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		if (!result || result === "closing") throw new Error("no result");
		expect(result).toMatchObject({ audioKept: false, hasTranscript: false });
		expect(world.files.size).toBe(0);
		expect(world.transcript()).toBe("_Nothing was transcribed._");
		expect(recoveryNotice(result, "x")).toBe("");
		expect(world.journal.read()).toBeNull();
	});

	it("keeps the audio and says where it is when the note is gone", async () => {
		const world = setup({}, null, [1, 2]);
		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		if (!result || result === "closing") throw new Error("no result");
		expect(result).toMatchObject({ audioKept: true, noteFound: false });
		expect(world.files.get("Courses/Bio/attachments/a.webm")).toEqual([1, 2]);
		expect(recoveryNotice(result, "x")).toContain("Its audio is in Courses/Bio/attachments/a.webm; the note Courses/Bio/2026-11-18.md was not found.");
		expect(world.journal.read()).toBeNull();
	});

	it("leaves an earlier recording's transcript in the same note alone and does not add the line twice", async () => {
		const note = ["## Transcript", "", "![[first.webm]]", "", "**[0:00]** The first recording.", "", "![[a.webm]]", "", "**[0:00]** The second.", "", "**[0:40]** ⚠ Not transcribed (0:40–end)", ""].join("\n");
		const world = setup({ transcribedSec: 40 }, note, [1]);
		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		expect(result).toMatchObject({ audioKept: true, embedAdded: false, gapAdded: false });
		expect(world.notes.get(world.notePath)).toBe(note);
	});

	it.each(["readSection", "writeSection"] as const)("a note that is held by another program for a moment (%s): the recording is remembered, and finished at the next look", async (what) => {
		const world = setup({ transcribedSec: 40, typed: [{ at: 45, text: "on the exam" }] }, "## Transcript\n\n![[a.webm]]\n\n**[0:00]** Heard.\n", [1]);
		const before = world.notes.get(world.notePath);
		const io: RecoveryIO = { ...world.recoveryIO, [what]: async () => Promise.reject(new Error("EBUSY: resource busy or locked")) };
		for (const force of [false, true]) await expect(recoverInterrupted(world.journal, io, Date.now(), { force })).rejects.toThrow("EBUSY");
		expect(world.journal.read()).not.toBeNull();
		expect(world.notes.get(world.notePath)).toBe(before);
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toMatchObject({ noteFound: true, gapAdded: true, typedRestored: 1 });
		expect(world.notes.get(world.notePath)).toContain("on the exam");
		expect(world.journal.read()).toBeNull();
	});

	it("the entry of a recording that was begun while the note was written stays", async () => {
		const world = setup({ transcribedSec: 40, run: "one" }, "## Transcript\n\n![[a.webm]]\n\n**[0:00]** Heard.\n", [1]);
		const mine = { ...(world.journal.read() as OpenRecording), run: "two", audioPath: "Courses/Bio/attachments/b.webm" };
		await recoverInterrupted(world.journal, {
			...world.recoveryIO,
			writeSection: async (...args) => {
				await world.recoveryIO.writeSection(...args);
				world.journal.write(mine);
			},
		});
		expect(world.journal.read()).toEqual(mine);
	});

	it("ignores what is not a journal entry", () => {
		expect(parseOpenRecording("recording")).toBeNull();
		expect(parseOpenRecording({ audioPath: "a.webm" })).toBeNull();
		expect(parseOpenRecording({ audioPath: "", notePath: "n.md", transcribedSec: "x" })).toEqual({ audioPath: "", notePath: "n.md", course: "", date: "", transcribedSec: 0 });
	});
});
