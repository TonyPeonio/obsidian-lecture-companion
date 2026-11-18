// The cut between two words, the loop guard and the "not transcribed" line were each written and
// tested on their own. These tests run them together: the same chunk goes through all three.

import { describe, expect, it } from "vitest";
import { Chunker, type AudioChunk } from "../src/core/audio/chunker";
import { TranscriptionPipeline, type TranscribeOptions, type TranscribeResult, type TranscriptSegment } from "../src/core/audio/pipeline";
import { applyGapFills, fillGaps } from "../src/core/retranscribe";
import { gapLine, hasGaps, renderTranscript } from "../src/core/transcript";
import { requestPrompt } from "../src/core/vocab";

const RATE = 16000;
const SENTENCE = "If light can behave like a particle, then a particle should behave like a wave.";
const LOOP = `${SENTENCE} ${SENTENCE} ${SENTENCE} ${SENTENCE}`;
const REAL = "Louis de Broglie turned the idea around.";

/**
 * A lecturer who never pauses: words of 0.4 s with 0.05 s between them, and a breath of 0.3 s
 * ending at each of `breaths` (seconds). No pause is long enough to end a chunk (0.7 s).
 */
function talk(seconds: number, breaths: number[]): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) {
		const t = i / RATE;
		if (breaths.some((b) => t >= b - 0.3 && t < b)) continue;
		if (t % 0.45 < 0.4) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
	}
	return out;
}

function tone(seconds: number): Float32Array {
	return talk(seconds, []);
}

/** The chunks a recording of `pcm` is cut into, fed in 100 ms frames as the microphone does. */
function chunksOf(pcm: Float32Array): AudioChunk[] {
	const chunker = new Chunker({ sampleRate: RATE });
	const out: AudioChunk[] = [];
	const frame = RATE / 10;
	for (let i = 0; i < pcm.length; i += frame) out.push(...chunker.push(pcm.subarray(i, Math.min(pcm.length, i + frame))));
	const last = chunker.flush();
	if (last) out.push(last);
	return out;
}

interface Call extends TranscribeOptions {
	n: number;
	/** Seconds of audio in the request. */
	seconds: number;
}

const secondsOf = (wav: ArrayBuffer): number => (wav.byteLength - 44) / 2 / RATE;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("a chunk cut between two words whose answer loops", () => {
	const pcm = talk(30, [17.5]);

	function run(answer: (call: Call) => string) {
		const calls: Call[] = [];
		const pipeline = new TranscriptionPipeline(async (wav, o) => {
			const call = { ...o, n: calls.length, seconds: secondsOf(wav) };
			calls.push(call);
			return { text: answer(call), segments: [] };
		});
		return { calls, pipeline };
	}

	it("is cut at the breath, and the rest starts the next chunk", () => {
		const chunks = chunksOf(pcm);
		expect(chunks.map((c) => c.cut)).toEqual(["limit", "end"]);
		expect(chunks[0]?.endSec).toBeGreaterThan(17.2);
		expect(chunks[0]?.endSec).toBeLessThan(17.5);
		expect(chunks[1]?.startSec).toBe(chunks[0]?.endSec);
		expect(chunks.reduce((n, c) => n + c.pcm.length, 0)).toBe(pcm.length);
	});

	it("is asked for again with the same audio, up to the breath and no further, and the next chunk continues from the second answer", async () => {
		const chunks = chunksOf(pcm);
		const { calls, pipeline } = run((c) => (c.n === 0 ? LOOP : c.plain ? REAL : "The Planck constant."));
		for (const c of chunks) pipeline.enqueue(c);
		await pipeline.drain();
		expect(calls.map((c) => [c.plain === true, c.prompt])).toEqual([
			[false, undefined],
			[true, undefined],
			[false, REAL], // the clean second answer is the next chunk's tail
		]);
		const first = (chunks[0]?.pcm.length ?? 0) / RATE;
		expect(calls[0]?.seconds).toBe(first);
		expect(calls[1]?.seconds).toBe(first);
		// The audio after the breath is sent once, with the next chunk: nothing twice, nothing dropped.
		expect((calls[0]?.seconds ?? 0) + (calls[2]?.seconds ?? 0)).toBeCloseTo(30, 6);
		expect(pipeline.segments.map((s) => [s.start, s.text])).toEqual([
			[0, REAL],
			[chunks[0]?.endSec, "The Planck constant."],
		]);
	});

	it("leaves the transcript out of the next chunk's prompt when the second answer loops too", async () => {
		const chunks = chunksOf(pcm);
		const { calls, pipeline } = run((c) => (c.n === 0 ? LOOP : c.plain ? `${SENTENCE} ${SENTENCE} ${SENTENCE}` : "The Planck constant."));
		for (const c of chunks) pipeline.enqueue(c);
		await pipeline.drain();
		expect(pipeline.segments.map((s) => s.text)).toEqual([SENTENCE, "The Planck constant."]);
		expect(calls[2]?.plain).toBeUndefined();
		expect(calls[2]?.prompt).toBeUndefined();
	});
});

describe("a quiet chunk whose answer loops", () => {
	const quiet: AudioChunk = { pcm: tone(8), startSec: 0, endSec: 8, silent: false, quiet: true, cut: "pause" };
	const first: TranscribeResult = {
		text: "",
		segments: [
			{ start: 0, end: 2, text: ` ${REAL}`, noSpeech: 0.1 },
			{ start: 2, end: 8, text: ` ${LOOP}`, noSpeech: 0.2 },
		],
	};

	it("gets the same doubt on the second answer: what Whisper calls no speech there is not kept", async () => {
		const pipeline = new TranscriptionPipeline(async (_wav, o) =>
			o.plain
				? { text: "", segments: [{ start: 0, end: 1, text: " Thank you.", noSpeech: 0.9 }, { start: 1, end: 8, text: ` ${REAL} ${SENTENCE}`, noSpeech: 0.1 }] }
				: first,
		);
		pipeline.enqueue(quiet);
		await pipeline.drain();
		expect(pipeline.segments.map((s) => s.text)).toEqual([`${REAL} ${SENTENCE}`]);
	});

	it("keeps the first answer, less its loop, when all of the second one is doubted", async () => {
		const pipeline = new TranscriptionPipeline(async (_wav, o) => (o.plain ? { text: "", segments: [{ start: 0, end: 8, text: " Thank you.", noSpeech: 0.9 }] } : first));
		pipeline.enqueue(quiet);
		await pipeline.drain();
		expect(pipeline.segments.map((s) => s.text)).toEqual([REAL, SENTENCE]);
	});
});

describe("the second, prompt-free request and the \"not transcribed\" line", () => {
	// No chunk but the last of a recording is shorter than four seconds.
	const chunk = (start: number): AudioChunk => ({ pcm: tone(5), startSec: start, endSec: start + 5, silent: false });

	it("a second request that fails leaves no line: the chunk has its first answer, once", async () => {
		const gaps: { start: number; end: number }[] = [];
		const errors: Error[] = [];
		const seen: TranscribeOptions[] = [];
		const pipeline = new TranscriptionPipeline(
			async (_wav, o) => {
				seen.push(o);
				// The first request fails once and is sent again; its answer loops; the request without a prompt fails.
				if (seen.length === 1 || o.plain) throw new Error("ECONNRESET");
				return { text: `${REAL} ${LOOP}`, segments: [] };
			},
			{ onGap: (g) => gaps.push(g), onError: (e) => errors.push(e) },
		);
		pipeline.enqueue(chunk(0));
		await pipeline.drain();
		expect(seen.map((o) => o.plain === true)).toEqual([false, false, true]);
		expect(gaps).toEqual([]);
		expect(errors).toEqual([]);
		expect(pipeline.segments.map((s) => s.text)).toEqual([`${REAL} ${SENTENCE}`]);
		expect(hasGaps(renderTranscript(pipeline.segments, { gaps }))).toBe(false);
	});

	it("a chunk whose every request fails after a looped one gets one line, not two", async () => {
		const gaps: { start: number; end: number }[] = [];
		let n = 0;
		const pipeline = new TranscriptionPipeline(
			async (_wav, o) => {
				n++;
				if (n === 1) return { text: LOOP, segments: [] };
				if (o.plain) throw new Error("server went away");
				if (n <= 4) throw new Error("still away"); // the second chunk and its retry
				return { text: "Back again.", segments: [] };
			},
			{ onGap: (g) => gaps.push(g) },
		);
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(5));
		pipeline.enqueue(chunk(10));
		await pipeline.drain();
		expect(n).toBe(5);
		expect(gaps).toEqual([{ start: 5, end: 10 }]);
		expect(renderTranscript(pipeline.segments, { gaps }).split("\n\n")).toEqual([`**[0:00]** ${SENTENCE}`, "**[0:05]** ⚠ Not transcribed (0:05–0:10)", "**[0:10]** Back again."]);
	});

	it("abandoned while the second request is in flight, the chunk is a line and neither answer is text", async () => {
		const gaps: { start: number; end: number }[] = [];
		const got: TranscriptSegment[] = [];
		const seen: TranscribeOptions[] = [];
		const answers: ((r: TranscribeResult) => void)[] = [];
		const pipeline = new TranscriptionPipeline(
			(_wav, o) => {
				seen.push(o);
				return new Promise((resolve) => answers.push(resolve));
			},
			{ onGap: (g) => gaps.push(g), onSegments: (s) => got.push(...s) },
		);
		pipeline.enqueue(chunk(0));
		answers[0]?.({ text: LOOP, segments: [] });
		await settle();
		expect(seen.map((o) => o.plain === true)).toEqual([false, true]);
		pipeline.abandon();
		expect(gaps).toEqual([{ start: 0, end: 5 }]);
		answers[1]?.({ text: REAL, segments: [] });
		await pipeline.drain();
		expect(got).toEqual([]);
		expect(pipeline.segments).toEqual([]);
		expect(gaps).toHaveLength(1);
	});
});

describe("transcribing the missing parts again", () => {
	// 0:10 to 0:45 was not transcribed; the lecturer takes a breath at 0:27.5.
	const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 10, end: 45 }), "", "**[0:45]** After."].join("\n");
	const recording = talk(60, [27.5]);

	async function fill(second: "answers" | "fails") {
		const calls: Call[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => recording,
			transcribe: async (wav, o) => {
				const call = { ...o, n: calls.length, seconds: secondsOf(wav) };
				calls.push(call);
				if (o.plain && second === "fails") throw new Error("ECONNRESET");
				const text = call.n === 0 ? LOOP : o.plain ? "The missing first part." : "The missing second part.";
				return { text, segments: [{ start: 0.5, end: call.seconds - 0.5, text }] };
			},
		});
		return { calls, result };
	}

	it("goes through the cut between words and the loop guard like a recording", async () => {
		const { calls, result } = await fill("answers");
		expect(calls.map((c) => c.plain === true)).toEqual([false, true, false]);
		// The stretch is cut at the breath, 17.5 s into it, not at 20 s; both requests for the first chunk carry the same audio.
		expect(calls[0]?.seconds).toBeGreaterThan(17.2);
		expect(calls[0]?.seconds).toBeLessThan(17.5);
		expect(calls[1]?.seconds).toBe(calls[0]?.seconds);
		expect((calls[0]?.seconds ?? 0) + (calls[2]?.seconds ?? 0)).toBeCloseTo(35, 6);
		expect(result).toMatchObject({ found: 1, filled: 1, failedAgain: 0, noAudio: 0 });
		expect(applyGapFills(section, result.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:10]** The missing first part. The missing second part.", "**[0:45]** After."]);
	});

	it("is not marked as missing again when only the request without a prompt fails", async () => {
		const { calls, result } = await fill("fails");
		expect(calls.map((c) => c.plain === true)).toEqual([false, true, false]);
		expect(result).toMatchObject({ found: 1, filled: 1, failedAgain: 0 });
		const after = applyGapFills(section, result.fills);
		expect(hasGaps(after)).toBe(false);
		expect(after.split("\n\n")[2]).toBe(`**[0:10]** ${SENTENCE} The missing second part.`);
	});
});

describe("the order of requests after a looped or echoed answer", () => {
	const QUESTION = "Professor, what happens if some of the edge weights are negative?";
	const chunk = (i: number): AudioChunk => ({ pcm: tone(5), startSec: i * 5, endSec: i * 5 + 5, silent: false, cut: "pause" });

	function run(answer: (call: Call) => string) {
		const calls: Call[] = [];
		const gaps: { start: number; end: number }[] = [];
		const errors: string[] = [];
		const pipeline = new TranscriptionPipeline(
			async (wav, o) => {
				const call = { ...o, n: calls.length, seconds: secondsOf(wav) };
				calls.push(call);
				return { text: answer(call), segments: [] };
			},
			{ onGap: (g) => gaps.push(g), onError: (e) => errors.push(e.message) },
		);
		return { calls, gaps, errors, pipeline };
	}
	const down = (): string => {
		throw new Error("server down");
	};

	it("a chunk that fails after a looped answer does not hand the looped text to the chunk after it", async () => {
		const { calls, gaps, pipeline } = run((c) => {
			if (c.n === 0) return LOOP; // the first chunk loops,
			if (c.n === 1) return `${SENTENCE} ${SENTENCE} ${SENTENCE}`; // and again without a prompt: one copy is kept
			if (c.n === 2 || c.n === 3) return down(); // the second chunk and its retry
			return "The Planck constant.";
		});
		for (const i of [0, 1, 2]) pipeline.enqueue(chunk(i));
		await pipeline.drain();
		expect(gaps).toEqual([{ start: 5, end: 10 }]);
		expect(pipeline.segments.map((s) => s.text)).toEqual([SENTENCE, "The Planck constant."]);
		// The chunk after the loop was never answered, so the end of the transcript is still the looped
		// sentence: the third chunk starts without it, as the second one did.
		expect(calls.map((c) => [c.plain === true, c.prompt])).toEqual([
			[false, undefined],
			[true, undefined],
			[false, undefined],
			[false, undefined],
			[false, undefined],
		]);
	});

	it("an answer that is nothing but the prompt again, whose second request fails, is a chunk that was not transcribed", async () => {
		const { calls, gaps, errors, pipeline } = run((c) => (c.plain ? down() : QUESTION));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		// The question was said once. The second chunk is asked for again (the usual retry), and marked as missing.
		expect(pipeline.segments.map((s) => s.text)).toEqual([QUESTION]);
		expect(gaps).toEqual([{ start: 5, end: 10 }]);
		expect(errors).toEqual(["server down"]);
		expect(calls.map((c) => [c.plain === true, c.prompt])).toEqual([
			[false, undefined],
			[false, QUESTION],
			[true, undefined],
			[false, QUESTION],
			[true, undefined],
		]);
		expect(renderTranscript(pipeline.segments, { gaps }).split("\n\n")).toEqual([`**[0:00]** ${QUESTION}`, gapLine({ start: 5, end: 10 })]);
	});

	it("is written from the second request when that one works on the retry", async () => {
		let plain = 0;
		const { gaps, pipeline } = run((c) => (!c.plain ? QUESTION : ++plain === 1 ? down() : "Good question. Dijkstra's algorithm is greedy."));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		expect(gaps).toEqual([]);
		expect(pipeline.segments.map((s) => s.text)).toEqual([QUESTION, "Good question. Dijkstra's algorithm is greedy."]);
	});

	it("an answer with words of its own after the echo still stands when the second request fails", async () => {
		const mixed = `${QUESTION} Good question. Dijkstra's algorithm is greedy.`;
		const { calls, gaps, pipeline } = run((c) => (c.plain ? down() : c.n === 0 ? QUESTION : mixed));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		expect(gaps).toEqual([]);
		expect(calls).toHaveLength(3);
		expect(pipeline.segments.map((s) => s.text)).toEqual([QUESTION, mixed]);
	});

	it.todo("known gap: an answer that repeats the course glossary is not recognised, because the pipeline compares with the end of the transcript only; recognising it would send a second request for answers that begin with glossary terms");
});

describe("requestPrompt", () => {
	it("puts the vocabulary in front of the transcript tail, and nothing at all in a plain request", () => {
		expect(requestPrompt(["ELBO", "Dijkstra"], { prompt: "and so on." })).toBe("Glossary: ELBO, Dijkstra. and so on.");
		expect(requestPrompt(["ELBO"], {})).toBe("Glossary: ELBO.");
		expect(requestPrompt([], {})).toBeUndefined();
		// What the loop guard sends the second time: no glossary, whoever composes the request.
		expect(requestPrompt(["ELBO", "Dijkstra"], { plain: true })).toBeUndefined();
		expect(requestPrompt(["ELBO"], { plain: true, prompt: "and so on." })).toBeUndefined();
	});
});
