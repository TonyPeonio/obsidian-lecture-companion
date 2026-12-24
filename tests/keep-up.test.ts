import { describe, expect, it } from "vitest";
import { TranscriptionPipeline, type PipelineOptions, type TranscriptSegment } from "../src/core/audio/pipeline";
import type { AudioChunk } from "../src/core/audio/chunker";
import { fasterModel, JOIN_UP_TO_SEC, keepsUp, median, offeredModel, parseSpeeds, processorOf, suggestedModel, testClip } from "../src/core/whisper/speed";
import { findModel } from "../src/core/whisper/models";

const RATE = 100;

/** A lecture of six-second chunks on a computer that needs `requestSec` for every request, however long. */
async function lecture(requestSec: number, chunks: number, opts: Partial<PipelineOptions> & { silentAt?: number[]; fail?: (n: number) => boolean } = {}) {
	const { silentAt = [], fail, ...options } = opts;
	let clock = 0;
	const requests: number[] = [];
	const gaps: { start: number; end: number }[] = [];
	const segments: TranscriptSegment[] = [];
	let worstLag = 0;
	let next = 0;
	const chunk = (i: number): AudioChunk => ({ pcm: new Float32Array(6 * RATE).fill((i + 1) / 1000), startSec: i * 6, endSec: i * 6 + 6, silent: silentAt.includes(i) });
	/** What the lecturer said up to now is in the queue. */
	const speak = (): void => {
		while (next < chunks && (next + 1) * 6 <= clock) pipeline.enqueue(chunk(next++));
	};
	const pipeline = new TranscriptionPipeline(
		async (wav) => {
			const samples = (wav.byteLength - 44) / 2;
			requests.push(samples / RATE);
			clock += requestSec;
			await Promise.resolve();
			speak();
			worstLag = Math.max(worstLag, clock - pipeline.progress.transcribedSec);
			if (fail?.(requests.length)) throw new Error("no answer");
			// One segment per chunk in the audio, so that the times can be checked.
			return { text: "", segments: Array.from({ length: Math.round(samples / RATE / 6) }, (_, k) => ({ start: k * 6, end: k * 6 + 6, text: ` words ${requests.length}-${k}.` })) };
		},
		{ onSegments: (s) => segments.push(...s), onGap: (g) => gaps.push(g) },
		{ sampleRate: RATE, now: () => clock * 1000, ...options },
	);
	while (next < chunks) {
		clock = Math.max(clock, (next + 1) * 6);
		speak();
		await pipeline.drain();
	}
	return { requests, gaps, segments, worstLag, behindAtEnd: clock - chunks * 6 };
}

describe("a computer that is slower than the lecture", () => {
	it("falls further and further behind with a request per chunk, and catches up when neighbours go together", async () => {
		// 15 s for every 6 s of speech, for ten minutes.
		const apart = await lecture(15, 100, { joinUpToSec: 0 });
		expect(apart.behindAtEnd).toBeGreaterThan(800);
		const joined = await lecture(15, 100);
		expect(joined.worstLag).toBeLessThan(60);
		expect(joined.behindAtEnd).toBeLessThan(40);
		expect(Math.max(...joined.requests)).toBeLessThanOrEqual(JOIN_UP_TO_SEC);
		expect(joined.requests.length).toBeLessThan(apart.requests.length / 2);
		// Every chunk's words are there once, at the time they were said.
		expect(joined.segments.map((s) => s.start)).toEqual(Array.from({ length: 100 }, (_, i) => i * 6));
	});

	it("sends every chunk on its own on a computer that is quick, also when several wait", async () => {
		const quick = await lecture(0.5, 40);
		expect(new Set(quick.requests)).toEqual(new Set([6]));
		expect(quick.requests).toHaveLength(40);
	});

	it("does not join over silence, and marks the whole stretch when the joined request fails", async () => {
		const run = await lecture(15, 30, { silentAt: [10], retries: 0, fail: (n) => n === 4 });
		expect(run.segments.some((s) => s.start === 60)).toBe(false);
		expect(run.gaps).toHaveLength(1);
		const gap = run.gaps[0] ?? { start: 0, end: 0 };
		const inGap = (sec: number): boolean => sec >= gap.start && sec < gap.end;
		const expected = Array.from({ length: 30 }, (_, i) => i * 6).filter((sec) => sec !== 60 && !inGap(sec));
		expect(run.segments.map((s) => s.start)).toEqual(expected);
		expect(gap.end - gap.start).toBeGreaterThan(6);
	});

	it("judges by the middle request and suggests a model that exists", () => {
		expect(median([])).toBeNull();
		expect(median([90, 5, 6])).toBe(6);
		expect([keepsUp(7), keepsUp(36)]).toEqual([true, false]);
		for (const id of ["large-v3-turbo", "large-v3-turbo-q5_0", "medium.en", "small", "small.en"]) {
			const next = fasterModel(id) ?? "";
			expect(findModel(next)?.bytes ?? Infinity).toBeLessThan(findModel(id)?.bytes ?? 0);
			expect(next.includes(".en")).toBe(id.includes(".en"));
		}
		expect(fasterModel("base")).toBeNull();
		expect(parseSpeeds({ base: 7.5, small: "8", medium: null, x: Number.NaN })).toEqual({ base: 7.5 });
		expect([parseSpeeds(null), parseSpeeds([1]), parseSpeeds("x")]).toEqual([{}, {}, {}]);
		// The recommended model until a measurement says otherwise; then the first smaller one that is not known to be too slow.
		expect(suggestedModel("large-v3-turbo", {})).toBe("large-v3-turbo");
		expect(suggestedModel("large-v3-turbo", { "large-v3-turbo": 9 })).toBe("large-v3-turbo");
		expect(suggestedModel("large-v3-turbo", { "large-v3-turbo": 40 })).toBe("small-q8_0");
		expect(suggestedModel("large-v3-turbo", { "large-v3-turbo": 90, "small-q8_0": 25, base: 21 })).toBe("base");
		// Not measured: what the processor suggests.
		expect(offeredModel("large-v3-turbo", "large-v3-turbo", {})).toBeNull();
		expect(offeredModel("large-v3-turbo", "small-q8_0", {})).toBe("small-q8_0");
		// Measured, and it keeps up: no smaller one, but a better one still.
		expect(offeredModel("large-v3-turbo", "small-q8_0", { "large-v3-turbo": 12 })).toBeNull();
		expect(offeredModel("small-q8_0", "large-v3-turbo", { "small-q8_0": 2 })).toBe("large-v3-turbo");
		expect(offeredModel("small-q8_0", "large-v3-turbo", { "small-q8_0": 4, "large-v3-turbo": 40 })).toBeNull();
		// A small model with room to spare: the large one that keeps up by the measured ratios, if any.
		expect(offeredModel("small-q8_0", "small-q8_0", { "small-q8_0": 1.6 })).toBe("large-v3-turbo-q8_0");
		expect(offeredModel("small-q8_0", "small-q8_0", { "small-q8_0": 4.4 })).toBeNull();
		expect(offeredModel("small-q8_0", "small-q8_0", { "small-q8_0": 1.6, "large-v3-turbo-q8_0": 25 })).toBeNull();
		expect(offeredModel("small.en", "large-v3-turbo", { "small.en": 3 })).toBe("large-v3-turbo-q8_0");
		expect(offeredModel("small-q8_0", "large-v3-turbo", { "small-q8_0": 1.8 }, "arm")).toBe("large-v3-turbo-q8_0");
		expect(offeredModel("small-q8_0", "large-v3-turbo", { "small-q8_0": 4 }, "apple")).toBe("large-v3-turbo");
		expect([processorOf("win32", "x64"), processorOf("linux", "arm64"), processorOf("darwin", "arm64"), processorOf("darwin", "x64")]).toEqual(["x64", "arm", "apple", "x64"]);
		// Measured, and too slow: a smaller one, not another large one, unless that is known to keep up.
		expect(offeredModel("large-v3-turbo", "large-v3-turbo-q5_0", { "large-v3-turbo": 40 })).toBe("small-q8_0");
		expect(offeredModel("large-v3-turbo", "large-v3-turbo-q5_0", { "large-v3-turbo": 40, "large-v3-turbo-q5_0": 15 })).toBe("large-v3-turbo-q5_0");
		expect(offeredModel("base", "small-q8_0", { base: 30 })).toBeNull();
		// The 8-bit large one first, where it is quick enough: much is gained on ARM, a third elsewhere.
		expect(offeredModel("large-v3-turbo", "large-v3-turbo", { "large-v3-turbo": 24 })).toBe("large-v3-turbo-q8_0");
		expect(offeredModel("large-v3-turbo", "large-v3-turbo-q8_0", { "large-v3-turbo": 40 }, "arm")).toBe("large-v3-turbo-q8_0");
		expect(offeredModel("large-v3-turbo", "large-v3-turbo-q8_0", { "large-v3-turbo": 40, "large-v3-turbo-q8_0": 30 }, "arm")).toBe("small-q8_0");
		expect(offeredModel("large-v3-turbo-q8_0", "large-v3-turbo-q8_0", { "large-v3-turbo-q8_0": 24 }, "arm")).toBe("small-q8_0");
		expect(testClip().byteLength).toBe(44 + 5 * 16000 * 2);
	});
});
