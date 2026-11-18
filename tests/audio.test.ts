import { describe, expect, it } from "vitest";
import { Chunker } from "../src/core/audio/chunker";
import { isNoiseMarker, MIN_AUDIO_SEC, normalizeSegments, padToMinimum, TranscriptionPipeline, type TranscribeResult } from "../src/core/audio/pipeline";
import { concatFloat32, encodeWav, resample, rms } from "../src/core/audio/wav";

const RATE = 16000;

function tone(seconds: number, amplitude = 0.3): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

function silence(seconds: number): Float32Array {
	return new Float32Array(Math.round(seconds * RATE));
}

/** Feeds audio in 100 ms frames like the worklet does. */
function feed(chunker: Chunker, pcm: Float32Array) {
	const out = [];
	const frame = RATE / 10;
	for (let i = 0; i < pcm.length; i += frame) out.push(...chunker.push(pcm.subarray(i, Math.min(pcm.length, i + frame))));
	return out;
}

describe("wav", () => {
	it("encodes a valid 16-bit mono header", () => {
		const buf = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1]), RATE);
		const view = new DataView(buf);
		expect(buf.byteLength).toBe(44 + 10);
		expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe("RIFF");
		expect(view.getUint16(22, true)).toBe(1); // mono
		expect(view.getUint32(24, true)).toBe(RATE);
		expect(view.getUint16(34, true)).toBe(16);
		expect(view.getUint32(40, true)).toBe(10);
		expect(view.getInt16(44, true)).toBe(0);
		expect(view.getInt16(50, true)).toBe(0x7fff);
		expect(view.getInt16(52, true)).toBe(-0x8000);
	});

	it("resamples by ratio", () => {
		const out = resample(tone(1), 48000, 16000);
		expect(out.length).toBe(Math.round((1 * RATE) / 3));
		expect(resample(tone(0.1), RATE, RATE).length).toBe(1600);
	});

	it("rms and concat", () => {
		expect(rms(silence(0.1))).toBe(0);
		expect(rms(tone(0.1, 0.5))).toBeCloseTo(0.5 / Math.SQRT2, 1);
		expect(concatFloat32([new Float32Array([1]), new Float32Array([2, 3])])).toEqual(new Float32Array([1, 2, 3]));
	});
});

describe("Chunker", () => {
	it("cuts at a pause after the minimum length", () => {
		const chunker = new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 });
		const chunks = feed(chunker, concatFloat32([tone(5), silence(1), tone(2)]));
		expect(chunks.length).toBe(1);
		expect(chunks[0]?.startSec).toBe(0);
		expect(chunks[0]?.endSec).toBeCloseTo(5.7, 0);
		expect(chunks[0]?.silent).toBe(false);
		expect(chunker.bufferedSec).toBeCloseTo(2.3, 0);
		expect(chunker.recordedSec).toBeCloseTo(8, 5);
	});

	it("forces a cut at the maximum length and marks silent chunks", () => {
		const chunker = new Chunker({ minChunkSec: 4, maxChunkSec: 10, silenceCutMs: 700 });
		const chunks = feed(chunker, concatFloat32([tone(25), silence(12)]));
		// 25 s of tone → cuts at 10, 20; tone 20-25 + 0.7 s pause → cut; pure silence waits for the 10 s max
		expect(chunks.map((c) => [Math.round(c.startSec), Math.round(c.endSec), c.silent])).toEqual([
			[0, 10, false],
			[10, 20, false],
			[20, 26, false],
			[26, 36, true],
		]);
		const last = chunker.flush();
		expect(last?.silent).toBe(true);
		expect(chunker.flush()).toBeNull();
	});

	it("moves a forced cut back to the longest gap between words in the last five seconds, and carries the rest over", () => {
		const chunker = new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 });
		// Gaps at 12.0 s (0.5 s, too early), 17.0 s (0.3 s) and 18.8 s (0.15 s); none is a pause of 0.7 s.
		const pcm = concatFloat32([tone(12), silence(0.5), tone(4.5), silence(0.3), tone(1.5), silence(0.15), tone(6)]);
		const chunks = feed(chunker, pcm);
		expect(chunks.length).toBe(1);
		expect(chunks[0]?.cut).toBe("limit");
		expect(chunks[0]?.silent).toBe(false);
		// The middle of the 0.3 s gap, not the limit at 20 s and not the shorter gap nearer to it.
		expect(chunks[0]?.endSec).toBeCloseTo(17.15, 2);
		expect(chunks[0]?.pcm.length).toBe(Math.round((chunks[0]?.endSec ?? 0) * RATE));
		// What followed the gap is the beginning of the next chunk.
		expect(chunker.bufferedSec).toBeCloseTo(pcm.length / RATE - 17.15, 2);
		const rest = chunker.flush();
		expect(rest?.startSec).toBe(chunks[0]?.endSec);
		expect(rest?.endSec).toBeCloseTo(pcm.length / RATE, 6);
		expect(rest?.cut).toBe("end");
		expect(Array.from(rest?.pcm.subarray(0, 4000) ?? [])).toEqual(Array.from(pcm.subarray(chunks[0]?.pcm.length ?? 0, (chunks[0]?.pcm.length ?? 0) + 4000)));
	});

	it("finds the gap in a noisy room, where no frame is under the silence level", () => {
		const chunker = new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 });
		const pcm = concatFloat32([tone(16.4), silence(1.2), tone(8)]);
		// A hiss 16 dB under the voice, everywhere: the pause at 16.4 to 17.6 s is not silence to the chunker.
		let seed = 7;
		for (let i = 0; i < pcm.length; i++) {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			pcm[i] = (pcm[i] ?? 0) + 0.06 * (seed / 0x40000000 - 1);
		}
		const chunks = feed(chunker, pcm);
		expect(chunks.map((c) => c.cut)).toEqual(["limit"]);
		expect(chunks[0]?.endSec).toBeGreaterThan(16.6);
		expect(chunks[0]?.endSec).toBeLessThan(17.4);
	});

	it("leaves a forced cut at the maximum when the last seconds have no gap, and when the buffer is silence", () => {
		const steady = new Chunker({ minChunkSec: 4, maxChunkSec: 10, silenceCutMs: 700 });
		expect(feed(steady, tone(25)).map((c) => [c.startSec, c.endSec, c.cut])).toEqual([
			[0, 10, "limit"],
			[10, 20, "limit"],
		]);
		// Silence, then a voice two seconds before the maximum: the silence goes (skipped), the voice stays whole.
		const late = new Chunker({ minChunkSec: 4, maxChunkSec: 10, silenceCutMs: 700 });
		const chunks = feed(late, concatFloat32([silence(8), tone(6), silence(1)]));
		expect(chunks.map((c) => [c.silent, c.cut])).toEqual([
			[true, "limit"],
			[false, "pause"],
		]);
		expect(chunks[0]?.endSec).toBeGreaterThanOrEqual(5);
		expect(chunks[0]?.endSec).toBeLessThan(8);
		expect(chunks[1]?.endSec).toBeCloseTo(14.7, 1);
	});

	/** A hiss of steady level: every frame has the same loudness. */
	function hiss(seconds: number, level: number): Float32Array {
		const out = new Float32Array(Math.round(seconds * RATE));
		for (let i = 0; i < out.length; i++) out[i] = i % 2 === 0 ? level : -level;
		return out;
	}

	it("transcribes a voice that never reaches the usual silence level, and still cuts it at its pauses", () => {
		// Thirty decibels down: the level is about 0.0067, under the 0.01 that used to mean silence.
		// Syllables with gaps between them, as a voice has: 0.3 s of sound, 0.1 s of nothing.
		const quiet = (seconds: number) => {
			const out = tone(seconds, 0.0095);
			for (let i = 0; i < out.length; i++) if ((i / RATE) % 0.4 >= 0.3) out[i] = 0;
			return out;
		};
		const chunker = new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 });
		const chunks = feed(chunker, concatFloat32([quiet(6), silence(1), quiet(5), silence(1), quiet(5), silence(1)]));
		expect(chunks.length).toBe(3);
		for (const c of chunks) {
			expect(c.silent).toBe(false);
			expect(c.quiet).toBe(true);
		}
		// Cut at the pauses, not at the maximum length.
		expect(chunks.map((c) => Math.round(c.endSec - c.startSec))).toEqual([7, 6, 6]);
		expect(chunks.map((c) => c.cut)).toEqual(["pause", "pause", "pause"]);

		// The same voice without a pause: cut by the maximum length, between two syllables, and still quiet speech.
		const runOn = new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 });
		const forced = feed(runOn, quiet(50));
		expect(forced.map((c) => [c.silent, c.quiet, c.cut])).toEqual([
			[false, true, "limit"],
			[false, true, "limit"],
		]);
		for (const c of forced) {
			expect(c.endSec - c.startSec).toBeLessThanOrEqual(20);
			expect(c.endSec - c.startSec).toBeGreaterThan(15);
			// Inside the 0.1 s of nothing that follows every 0.3 s of sound.
			expect((c.endSec + 1e-6) % 0.4).toBeGreaterThan(0.3 - 0.005);
		}
		const tail = runOn.flush();
		expect([tail?.silent, tail?.quiet, tail?.cut]).toEqual([false, true, "end"]);
	});

	it("keeps a quiet voice when the maximum length cuts between it and an ordinary voice that follows without a pause", () => {
		const quiet = (seconds: number) => {
			const out = tone(seconds, 0.0095);
			for (let i = 0; i < out.length; i++) if ((i / RATE) % 0.4 >= 0.3) out[i] = 0;
			return out;
		};
		// A question from the back of the room, sixteen seconds of it, and the lecturer answering at once.
		const pcm = concatFloat32([quiet(16), tone(14)]);
		// Cut at the maximum itself, question and answer are one chunk, and it is sent.
		const atLimit = feed(new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700, seekBackSec: 0 }), pcm);
		expect(atLimit.map((c) => [c.startSec, c.endSec, c.silent])).toEqual([[0, 20, false]]);
		// Cut at the gap between the two, the question is a chunk of its own. By the time of the cut the
		// answer has made the usual silence level count again, and under it the question is silence:
		// but it was speech when it came in, and must not be skipped now.
		const chunker = new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 });
		const chunks = feed(chunker, pcm);
		expect(chunks.length).toBe(1);
		expect(chunks[0]?.endSec).toBeGreaterThan(15.9);
		expect(chunks[0]?.endSec).toBeLessThan(16);
		expect([chunks[0]?.silent, chunks[0]?.quiet, chunks[0]?.cut]).toEqual([false, true, "limit"]);
		const rest = chunker.flush();
		expect([rest?.startSec, rest?.endSec, rest?.silent, rest?.quiet]).toEqual([chunks[0]?.endSec, 30, false, undefined]);

		// A faint steady hiss before the voice was never speech, and is still skipped.
		const hissy = feed(new Chunker({ minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700 }), concatFloat32([hiss(16, 0.004), silence(0.3), tone(14)]));
		expect(hissy.map((c) => [c.silent, c.cut])).toEqual([[true, "limit"]]);
	});

	it("still skips a steady hum, digital silence, and the pause after speech at an ordinary level", () => {
		const hum = new Chunker({ minChunkSec: 4, maxChunkSec: 10, silenceCutMs: 700 });
		expect(feed(hum, hiss(30, 0.004)).map((c) => c.silent)).toEqual([true, true, true]);
		const nothing = new Chunker({ minChunkSec: 4, maxChunkSec: 10, silenceCutMs: 700 });
		expect(feed(nothing, silence(20)).map((c) => c.silent)).toEqual([true, true]);
		// Ordinary speech, then a room with a faint hiss: nothing changes from before.
		const room = new Chunker({ minChunkSec: 4, maxChunkSec: 10, silenceCutMs: 700 });
		const chunks = feed(room, concatFloat32([tone(6), hiss(30, 0.002)]));
		expect(chunks.map((c) => [c.silent, c.quiet ?? false])).toEqual([
			[false, false],
			[true, false],
			[true, false],
		]);
		expect(room.flush()?.silent).toBe(true);
	});
});

describe("normalizeSegments", () => {
	const chunk = { pcm: new Float32Array(0), startSec: 100, endSec: 110, silent: false };

	it("offsets timestamps and drops noise markers", () => {
		const res: TranscribeResult = {
			text: "",
			segments: [
				{ start: 0, end: 2.5, text: " Hello there. " },
				{ start: 2.5, end: 4, text: "[BLANK_AUDIO]" },
				{ start: 4, end: 99, text: "(music)" },
				{ start: 4, end: 99, text: "Overrun." },
			],
		};
		expect(normalizeSegments(res, chunk)).toEqual([
			{ start: 100, end: 102.5, text: "Hello there." },
			{ start: 104, end: 110, text: "Overrun." },
		]);
	});

	it("glues a segment that begins in the middle of a word to the segment before it", () => {
		const res: TranscribeResult = {
			text: "",
			segments: [
				{ start: 0, end: 3, text: " Oxygen is carried by hemoglo" },
				{ start: 3, end: 5, text: "bin in red blood cells." },
				{ start: 5, end: 7, text: " That is Dijkstra" },
				{ start: 7, end: 8, text: "'s algorithm," },
				{ start: 8, end: 9, text: " and a new word." },
			],
		};
		expect(normalizeSegments(res, chunk)).toEqual([
			{ start: 100, end: 105, text: "Oxygen is carried by hemoglobin in red blood cells." },
			{ start: 105, end: 108, text: "That is Dijkstra's algorithm," },
			{ start: 108, end: 109, text: "and a new word." },
		]);
	});

	it("does not glue after punctuation, across a dropped marker, in scripts without spaces, or when the server sends no spaces at all", () => {
		const texts = (segments: string[]) => normalizeSegments({ text: "", segments: segments.map((text, i) => ({ start: i, end: i + 1, text })) }, chunk).map((s) => s.text);
		expect(texts([" It ends here.", "Then this."])).toEqual(["It ends here.", "Then this."]);
		expect(texts([" before", "[BLANK_AUDIO]", "after"])).toEqual(["before", "after"]);
		expect(texts([" 今日は", "天気が"])).toEqual(["今日は", "天気が"]);
		// A server that trims its segments gives no way to tell: every boundary stays a word boundary.
		expect(texts(["the cat", "sat down"])).toEqual(["the cat", "sat down"]);
	});

	it("drops what Whisper itself doubts is speech, but only in a chunk let through as quiet", () => {
		const res: TranscribeResult = {
			text: "",
			segments: [
				{ start: 0, end: 3, text: " The eigenvalues are real.", noSpeech: 0.05 },
				{ start: 3, end: 5, text: " Thank you.", noSpeech: 0.93 },
			],
		};
		expect(normalizeSegments(res, { ...chunk, quiet: true }).map((s) => s.text)).toEqual(["The eigenvalues are real."]);
		expect(normalizeSegments(res, chunk).map((s) => s.text)).toEqual(["The eigenvalues are real.", "Thank you."]);
	});

	it("falls back to plain text spanning the chunk", () => {
		expect(normalizeSegments({ text: " just text ", segments: [] }, chunk)).toEqual([{ start: 100, end: 110, text: "just text" }]);
		expect(normalizeSegments({ text: "   ", segments: [] }, chunk)).toEqual([]);
	});

	it("recognises noise markers", () => {
		expect(isNoiseMarker("[BLANK_AUDIO]")).toBe(true);
		expect(isNoiseMarker("♪")).toBe(true);
		expect(isNoiseMarker("...")).toBe(true);
		expect(isNoiseMarker("[inaudible] but then words")).toBe(false);
		expect(isNoiseMarker("Real sentence.")).toBe(false);
	});
});

describe("TranscriptionPipeline", () => {
	it("processes chunks in order with prompt carry-over and progress", async () => {
		const calls: { prompt?: string; bytes: number }[] = [];
		const progress: number[] = [];
		const pipeline = new TranscriptionPipeline(
			async (wav, { prompt }) => {
				calls.push({ prompt, bytes: wav.byteLength });
				await new Promise((r) => setTimeout(r, 5));
				return { text: `chunk ${calls.length} text.`, segments: [] };
			},
			{ onProgress: (p) => progress.push(p.transcribedSec) },
			{ promptChars: 12 },
		);
		pipeline.enqueue({ pcm: tone(1), startSec: 0, endSec: 1, silent: false });
		pipeline.enqueue({ pcm: tone(1), startSec: 1, endSec: 2, silent: true });
		pipeline.enqueue({ pcm: tone(1), startSec: 2, endSec: 3, silent: false });
		expect(pipeline.progress.queued).toBeGreaterThanOrEqual(1);
		await pipeline.drain();
		expect(calls.length).toBe(2); // silent chunk skipped
		expect(calls[0]?.prompt).toBeUndefined();
		expect(calls[0]?.bytes).toBe(44 + Math.ceil(MIN_AUDIO_SEC * RATE) * 2); // a 1 s chunk is padded to whisper's safe minimum
		expect(calls[1]?.prompt).toBe("1 text."); // the last 12 characters, from the first whole word
		expect(pipeline.segments.map((s) => [s.start, s.end, s.text])).toEqual([
			[0, 1, "chunk 1 text."],
			[2, 3, "chunk 2 text."],
		]);
		expect(pipeline.progress).toEqual({ recordedSec: 3, transcribedSec: 3, queued: 0, busy: false });
		expect(progress[progress.length - 1]).toBe(3);
		expect(pipeline.lagSec).toBe(0);
	});

	it("retries once then reports the error and moves on", async () => {
		let attempts = 0;
		const errors: string[] = [];
		const pipeline = new TranscriptionPipeline(
			async () => {
				attempts++;
				throw new Error("boom");
			},
			{ onError: (e) => errors.push(e.message) },
			{ retries: 1 },
		);
		pipeline.enqueue({ pcm: tone(0.5), startSec: 0, endSec: 0.5, silent: false });
		await pipeline.drain();
		expect(attempts).toBe(2);
		expect(errors).toEqual(["boom"]);
		expect(pipeline.progress.transcribedSec).toBe(0.5);
	});

	it("pads a chunk shorter than whisper's one-second minimum with silence, and keeps its timeline", async () => {
		const bytes: number[] = [];
		const pipeline = new TranscriptionPipeline(async (wav) => {
			bytes.push(wav.byteLength);
			return { text: "bye.", segments: [{ start: 0, end: 0.4, text: "bye." }] };
		});
		pipeline.enqueue({ pcm: tone(0.4), startSec: 30, endSec: 30.4, silent: false });
		pipeline.enqueue({ pcm: tone(2), startSec: 30.4, endSec: 32.4, silent: false });
		await pipeline.drain();
		expect(bytes[0]).toBe(44 + Math.ceil(MIN_AUDIO_SEC * RATE) * 2);
		expect(bytes[1]).toBe(44 + 2 * RATE * 2);
		expect(pipeline.segments[0]).toMatchObject({ start: 30, end: 30.4, text: "bye." });
		expect(padToMinimum(tone(3), RATE)).toHaveLength(3 * RATE);
		const padded = padToMinimum(new Float32Array([0.5, 0.5]), 10, 1);
		expect(Array.from(padded)).toEqual([0.5, 0.5, 0, 0, 0, 0, 0, 0, 0, 0]);
	});

	it("drain resolves immediately when idle and setRecorded raises lag", () => {
		const pipeline = new TranscriptionPipeline(async () => ({ text: "", segments: [] }));
		pipeline.setRecorded(12);
		expect(pipeline.lagSec).toBe(12);
		return expect(pipeline.drain()).resolves.toBeUndefined();
	});
});
