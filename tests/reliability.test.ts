// Interrupting a recording or a transcription at any point must not lose or duplicate audio or
// text: every sample ends up in exactly one chunk, every chunk is transcribed exactly once and in
// order, and what was written to the note before a crash is a prefix of the final transcript.

import { describe, expect, it } from "vitest";
import { Chunker } from "../src/core/audio/chunker";
import { TranscriptionPipeline, type TranscriptSegment } from "../src/core/audio/pipeline";
import { parseTranscript, renderTranscript } from "../src/core/transcript";

const RATE = 16000;

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number): () => number {
	let a = seed;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Speech-like audio: bursts of tone separated by pauses of random length. */
function lecture(seconds: number, rand: () => number): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	let i = 0;
	while (i < out.length) {
		const talk = Math.round((1 + rand() * 6) * RATE);
		for (let j = 0; j < talk && i < out.length; j++, i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
		i += Math.round(rand() * 1.5 * RATE);
	}
	return out;
}

describe("chunker: stopping at any point loses no audio", () => {
	for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
		it(`seed ${seed}`, () => {
			const rand = rng(seed);
			const pcm = lecture(40 + rand() * 60, rand);
			const stopAt = Math.floor(rand() * pcm.length);
			const maxChunkSec = 5 + Math.floor(rand() * 20);
			const chunker = new Chunker({ maxChunkSec, silenceCutMs: 300 + Math.floor(rand() * 1000) });
			const chunks = [];
			// Frames of varying size, as the audio thread delivers them.
			for (let i = 0; i < stopAt; ) {
				const n = Math.min(stopAt - i, 400 + Math.floor(rand() * 3000));
				chunks.push(...chunker.push(pcm.subarray(i, i + n)));
				i += n;
			}
			const last = chunker.flush();
			if (last) chunks.push(last);
			expect(chunker.flush()).toBeNull();
			const total = chunks.reduce((s, c) => s + c.pcm.length, 0);
			expect(total).toBe(stopAt);
			for (let k = 1; k < chunks.length; k++) expect(chunks[k]?.startSec).toBeCloseTo(chunks[k - 1]?.endSec ?? -1, 6);
			if (chunks.length) expect(chunks[chunks.length - 1]?.endSec).toBeCloseTo(stopAt / RATE, 6);
			// Every sample is the original one, in order.
			let offset = 0;
			for (const c of chunks) {
				expect(Array.from(c.pcm.subarray(0, 5))).toEqual(Array.from(pcm.subarray(offset, offset + Math.min(5, c.pcm.length))));
				offset += c.pcm.length;
			}
			expectExactCover(chunks, pcm.subarray(0, stopAt), maxChunkSec);
		});
	}
});

type Chunk = ReturnType<Chunker["push"]>[number];

/** The chunks, laid end to end, are the recording sample for sample; none is longer than the maximum; each says how it ended. */
function expectExactCover(chunks: Chunk[], pcm: Float32Array, maxChunkSec: number): void {
	let offset = 0;
	let different = 0;
	chunks.forEach((c, k) => {
		expect(c.startSec).toBeCloseTo(offset / RATE, 9);
		expect(c.pcm.length).toBeGreaterThan(0);
		expect(c.pcm.length).toBeLessThanOrEqual(Math.round(maxChunkSec * RATE));
		expect(c.endSec).toBeCloseTo((offset + c.pcm.length) / RATE, 9);
		expect(c.cut).toBe(k === chunks.length - 1 ? "end" : c.cut === "limit" ? "limit" : "pause");
		for (let i = 0; i < c.pcm.length; i++) if (c.pcm[i] !== pcm[offset + i]) different++;
		offset += c.pcm.length;
	});
	expect(offset).toBe(pcm.length);
	expect(different).toBe(0);
}

/** A lecturer who never pauses: syllables of 0.15 to 0.6 s with gaps of 0.04 to 0.3 s, over a hiss when `noise` is given. */
function runOn(seconds: number, rand: () => number, noise = 0): { pcm: Float32Array; speech: Uint8Array } {
	const pcm = new Float32Array(Math.round(seconds * RATE));
	const speech = new Uint8Array(pcm.length);
	let i = 0;
	while (i < pcm.length) {
		const talk = Math.round((0.15 + rand() * 0.45) * RATE);
		for (let j = 0; j < talk && i < pcm.length; j++, i++) {
			pcm[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
			speech[i] = 1;
		}
		i += Math.round((0.04 + rand() * 0.26) * RATE);
	}
	if (noise > 0) for (let k = 0; k < pcm.length; k++) pcm[k] = (pcm[k] ?? 0) + noise * (rand() * 2 - 1);
	return { pcm, speech };
}

describe("chunker: a cut forced by the maximum length loses and repeats nothing, and falls between words", () => {
	for (const seed of [21, 22, 23, 24, 25, 26]) {
		it(`seed ${seed}`, () => {
			const rand = rng(seed);
			// Seeds 25 and 26: a noisy room, where no frame is ever under the silence level.
			const { pcm, speech } = runOn(50 + rand() * 40, rand, seed >= 25 ? 0.05 : 0);
			const maxChunkSec = 8 + Math.floor(rand() * 15);
			const chunker = new Chunker({ maxChunkSec, silenceCutMs: 700 });
			const chunks: Chunk[] = [];
			// Seed 24: the whole recording arrives as one frame.
			const frameMax = seed === 24 ? pcm.length : 3000;
			for (let i = 0; i < pcm.length; ) {
				const n = Math.min(pcm.length - i, seed === 24 ? frameMax : 1 + Math.floor(rand() * frameMax));
				chunks.push(...chunker.push(pcm.subarray(i, i + n)));
				i += n;
			}
			const last = chunker.flush();
			if (last) chunks.push(last);
			expect(chunker.flush()).toBeNull();
			expectExactCover(chunks, pcm, maxChunkSec);
			// Speech that never pauses for 0.7 s is cut by the maximum length only, and never inside a syllable.
			const forced = chunks.filter((c) => c.cut === "limit");
			expect(forced.length).toBe(chunks.length - 1);
			expect(forced.length).toBeGreaterThanOrEqual(Math.floor(pcm.length / RATE / maxChunkSec));
			for (const c of forced) {
				const at = Math.round(c.endSec * RATE);
				expect(speech[at - 1]).toBe(0);
				expect(speech[at]).toBe(0);
				// The cut is looked for in the last 5 seconds only.
				expect(c.endSec - c.startSec).toBeGreaterThanOrEqual(maxChunkSec - 5 - 1e-9);
			}
		});
	}

	it("with nothing to look back over, the cut is at the maximum itself", () => {
		const { pcm } = runOn(65, rng(31));
		const chunker = new Chunker({ maxChunkSec: 20, seekBackSec: 0 });
		const chunks: Chunk[] = [];
		for (let i = 0; i < pcm.length; i += 1600) chunks.push(...chunker.push(pcm.subarray(i, Math.min(pcm.length, i + 1600))));
		const last = chunker.flush();
		if (last) chunks.push(last);
		expect(chunks.map((c) => [c.startSec, c.endSec, c.cut])).toEqual([
			[0, 20, "limit"],
			[20, 40, "limit"],
			[40, 60, "limit"],
			[60, 65, "end"],
		]);
		expectExactCover(chunks, pcm, 20);
	});
});

describe("pipeline: every chunk is transcribed once, in order, whatever the timing", () => {
	for (const seed of [11, 12, 13, 14, 15]) {
		it(`seed ${seed}`, async () => {
			const rand = rng(seed);
			let n = 0;
			let lastFailed = false;
			const pipeline = new TranscriptionPipeline(
				async () => {
					await new Promise((r) => setTimeout(r, Math.floor(rand() * 3)));
					// A transport error now and then (never twice in a row): the retry must not duplicate or drop the chunk.
					if (!lastFailed && rand() < 0.2) {
						lastFailed = true;
						throw new Error("connection reset");
					}
					lastFailed = false;
					const id = n++;
					return { text: "", segments: [{ start: 0, end: 1, text: `chunk-${id}` }] };
				},
				{},
				{ sampleRate: RATE, retries: 1 },
			);
			const expected: number[] = [];
			let t = 0;
			for (let k = 0; k < 25; k++) {
				const len = 1 + Math.floor(rand() * 5);
				pipeline.enqueue({ pcm: new Float32Array(len * RATE), startSec: t, endSec: t + len, silent: false });
				expected.push(t);
				t += len;
				// Stop/drain at arbitrary moments in between (like stop() racing with new frames).
				if (rand() < 0.3) await pipeline.drain();
			}
			await pipeline.drain();
			expect(pipeline.segments.map((s) => s.start)).toEqual(expected);
			expect(pipeline.progress.transcribedSec).toBe(t);
			expect(new Set(pipeline.segments.map((s) => s.text)).size).toBe(expected.length);
		});
	}
});

describe("partial writes are prefixes of the final transcript", () => {
	it("text written every minute is never taken back", () => {
		const rand = rng(99);
		const segments: TranscriptSegment[] = [];
		let at = 0;
		for (let i = 0; i < 120; i++) {
			const len = 1 + rand() * 6;
			const words = Array.from({ length: 3 + Math.floor(rand() * 12) }, (_, k) => `w${i}_${k}`).join(" ");
			segments.push({ start: at, end: at + len, text: rand() < 0.1 ? `${words}?` : `${words}.` });
			at += len + (rand() < 0.3 ? 3 : 0.2);
		}
		const full = parseTranscript(renderTranscript(segments, { markQuestions: true })).map((p) => p.text).join(" ");
		for (let cut = 1; cut < segments.length; cut += 7) {
			const partial = parseTranscript(renderTranscript(segments.slice(0, cut), { markQuestions: true })).map((p) => p.text).join(" ");
			expect(full.startsWith(partial)).toBe(true);
		}
	});
});
