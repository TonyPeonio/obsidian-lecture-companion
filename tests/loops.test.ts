import { describe, expect, it } from "vitest";
import { collapseLoops, echoedWords, findLoop, loopedWords, promptTail, sameStart, splitWords, wordKey } from "../src/core/audio/loops";
import { TranscriptionPipeline, type TranscribeOptions, type TranscriptSegment } from "../src/core/audio/pipeline";

const RATE = 16000;
const pcm = (seconds: number): Float32Array => new Float32Array(Math.round(seconds * RATE)).fill(0.1);
const keys = (text: string): string[] => splitWords(text).map(wordKey);
const seg = (text: string, start = 0, end = 1): TranscriptSegment => ({ start, end, text });

// Taken from the benchmark run 0.3.3-after-join, long-lecture with the glossary, chunks 95 and 166.
const QUESTION = "Professor, what happens if some of the edge weights are negative?";
const ECHO = "Professor, what happens if some of the edges are negative?";
const REAL = "Good question. Dijkstra's algorithm is greedy.";

describe("findLoop", () => {
	it("finds a sentence that follows itself, whatever its punctuation and case", () => {
		const loop = findLoop(keys(`Before that. ${ECHO} ${ECHO} professor what happens if some of the edges are negative ${ECHO} After.`));
		expect(loop).toEqual({ start: 2, period: 10, end: 42 });
	});

	it("counts a last copy that was cut short", () => {
		const loop = findLoop(keys("a b c d e a b c d e a b c d e a b c"));
		expect(loop).toEqual({ start: 0, period: 5, end: 18 });
	});

	it("finds a single word said over and over", () => {
		expect(findLoop(keys("and no no no no no no no no no no then"))).toEqual({ start: 1, period: 1, end: 11 });
	});

	it("leaves ordinary repetition alone", () => {
		// Fewer than eight repeated words, or a phrase that comes back with other words in between.
		expect(findLoop(keys("It is very, very, very important. Yes, yes, yes."))).toBeNull();
		expect(findLoop(keys("the start of a stop codon, and the start of a stop codon."))).toBeNull();
		expect(findLoop(keys("We relax every edge once. Then we look at the queue. We relax every edge once more, and the estimates settle."))).toBeNull();
		expect(findLoop(keys("The energy is h-bar omega times n plus one half, and the momentum is h-bar times k."))).toBeNull();
		expect(findLoop([])).toBeNull();
	});

	it("needs two whole copies: a long sentence whose first words come back is not a loop", () => {
		expect(findLoop(keys("a b c d e f g h i j k l a b c d e f g h i x"))).toBeNull();
		expect(findLoop(keys("a b c d e f g h i j k l a b c d e f g h i j k l"))).toEqual({ start: 0, period: 12, end: 24 });
	});
});

describe("collapseLoops", () => {
	it("keeps the first copy and the words around the loop, across segments", () => {
		const segments = [seg(`Before that. ${ECHO} Professor, what`, 10, 14), seg(`happens if some of the edges are negative? ${ECHO}`, 14, 18), seg(`${ECHO} After.`, 18, 20)];
		const out = collapseLoops(segments);
		expect(out.removed).toBe(30);
		expect(out.segments).toEqual([seg(`Before that. ${ECHO}`, 10, 14), seg("After.", 18, 20)]);
	});

	it("takes out one loop after another", () => {
		// Chunk 168 of the same run: one loop with "Good question.", then one without, then real words.
		const a = `${ECHO} Good question.`;
		const out = collapseLoops([seg(`${a} ${a} ${a} ${ECHO} ${ECHO} shortest paths are not defined.`)]);
		expect(out.segments.map((s) => s.text)).toEqual([`${a} ${ECHO} shortest paths are not defined.`]);
		expect(out.removed).toBe(34);
	});

	it("returns the very same segments when nothing loops", () => {
		const segments = [seg("Good question."), seg("Dijkstra's   algorithm is greedy.")];
		const out = collapseLoops(segments);
		expect(out.removed).toBe(0);
		expect(out.segments).toBe(segments);
		expect(loopedWords(segments)).toBe(0);
	});
});

describe("echoedWords and sameStart", () => {
	it("counts the words at the start of an answer that come from the prompt", () => {
		expect(echoedWords(`${ECHO} ${REAL}`, `the cache. ${QUESTION}`)).toBe(7);
		expect(echoedWords("Translation begins at the start of a codon.", "Translation begins at the start codon, which codes for methionine.")).toBe(5);
		expect(echoedWords(REAL, `the cache. ${QUESTION}`)).toBe(0);
		expect(echoedWords("The cache is small.", `the cache. ${QUESTION}`)).toBe(2);
		expect(echoedWords("", QUESTION)).toBe(0);
		expect(echoedWords(REAL, "")).toBe(0);
	});

	it("compares the first words of two answers", () => {
		expect(sameStart("We know that the function is continuous.", "we know that the function, is differentiable", 5)).toBe(true);
		expect(sameStart("We know that the function is continuous.", "We know that a function is continuous.", 5)).toBe(false);
		expect(sameStart("Too short", "Too short", 5)).toBe(false);
	});
});

describe("promptTail", () => {
	it("starts at a word, not inside one", () => {
		const text = "and physicists still disagree about it.";
		expect(promptTail(text, 27)).toBe("still disagree about it.");
		expect(promptTail(text, 24)).toBe("still disagree about it.");
		expect(promptTail(text, 25)).toBe("still disagree about it.");
		expect(promptTail(text, 500)).toBe(text);
	});

	it("gives nothing for a length of zero, and keeps text written without spaces", () => {
		expect(promptTail("some text", 0)).toBe("");
		expect(promptTail("今日は天気がいいですね", 5)).toBe("いいですね");
	});
});

describe("TranscriptionPipeline loop guard", () => {
	interface Call extends TranscribeOptions {
		n: number;
	}

	/** A pipeline whose transcribe function answers from `answer(call)`; returns the calls it saw. */
	function run(answer: (call: Call) => string, opts: { loopGuard?: boolean } = {}) {
		const calls: Call[] = [];
		const pipeline = new TranscriptionPipeline(
			async (_wav, o) => {
				const call = { ...o, n: calls.length };
				calls.push(call);
				return { text: answer(call), segments: [] };
			},
			{},
			opts,
		);
		return { calls, pipeline };
	}

	it("asks again without a prompt when the answer repeats the prompt, and takes the second answer", async () => {
		const { calls, pipeline } = run((c) => (c.n === 0 ? `to the cache. ${QUESTION}` : c.plain ? REAL : c.n === 1 ? `${ECHO} ${ECHO} ${ECHO} ${ECHO}` : "Once a vertex leaves the queue."));
		pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		pipeline.enqueue({ pcm: pcm(2), startSec: 2, endSec: 4, silent: false });
		pipeline.enqueue({ pcm: pcm(2), startSec: 4, endSec: 6, silent: false });
		await pipeline.drain();
		expect(calls.map((c) => [c.plain === true, c.prompt !== undefined])).toEqual([
			[false, false],
			[false, true],
			[true, false],
			[false, true],
		]);
		expect(pipeline.segments[1]).toEqual({ start: 2, end: 4, text: REAL });
		// The clean second answer is in the next prompt as usual.
		expect(calls[3]?.prompt?.endsWith(REAL)).toBe(true);
	});

	it("asks again for an echo that does not loop, and keeps the first answer when the words were really said", async () => {
		const said = "Professor, what happens if some of the edges are zero?";
		const first = run((c) => (c.n === 0 ? QUESTION : c.plain ? "professor what happens if some of the edges are zero" : said));
		first.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		first.pipeline.enqueue({ pcm: pcm(2), startSec: 2, endSec: 4, silent: false });
		await first.pipeline.drain();
		expect(first.calls.length).toBe(3);
		expect(first.pipeline.segments[1]?.text).toBe(said);

		const second = run((c) => (c.n === 0 ? QUESTION : c.plain ? REAL : `${ECHO} ${REAL}`));
		second.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		second.pipeline.enqueue({ pcm: pcm(2), startSec: 2, endSec: 4, silent: false });
		await second.pipeline.drain();
		expect(second.pipeline.segments[1]?.text).toBe(REAL);
	});

	it("cuts a loop that comes back without a prompt, and leaves it out of the next prompt", async () => {
		const sentence = "If light can behave like a particle, then a particle should behave like a wave.";
		const { calls, pipeline } = run((c) => (c.n < 2 ? `Louis de Broglie turned the idea around. ${sentence} ${sentence} ${sentence}` : "The Planck constant."));
		pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		pipeline.enqueue({ pcm: pcm(2), startSec: 2, endSec: 4, silent: false });
		pipeline.enqueue({ pcm: pcm(2), startSec: 4, endSec: 6, silent: false });
		await pipeline.drain();
		expect(pipeline.segments[0]?.text).toBe(`Louis de Broglie turned the idea around. ${sentence}`);
		expect(calls.map((c) => [c.plain === true, c.prompt !== undefined])).toEqual([
			[false, false],
			[true, false],
			[false, false], // no transcript tail right after a loop
			[false, true],
		]);
		expect(calls[3]?.prompt?.endsWith("The Planck constant.")).toBe(true);
	});

	it("keeps the first answer, less its loop, when the second request fails or comes back worse", async () => {
		const loop = `${REAL} ${ECHO} ${ECHO} ${ECHO}`;
		const failing = run((c) => {
			if (c.plain) throw new Error("server went away");
			return loop;
		});
		failing.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		await failing.pipeline.drain();
		expect(failing.pipeline.segments.map((s) => s.text)).toEqual([`${REAL} ${ECHO}`]);

		const empty = run((c) => (c.plain ? "" : loop));
		empty.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		await empty.pipeline.drain();
		expect(empty.pipeline.segments.map((s) => s.text)).toEqual([`${REAL} ${ECHO}`]);

		const worse = run((c) => (c.plain ? `${loop} ${ECHO} ${ECHO} ${ECHO}` : loop));
		worse.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		await worse.pipeline.drain();
		expect(worse.pipeline.segments.map((s) => s.text)).toEqual([`${REAL} ${ECHO}`]);
	});

	it("does nothing when switched off, and sends one request for an ordinary answer", async () => {
		const off = run(() => `${ECHO} ${ECHO} ${ECHO}`, { loopGuard: false });
		off.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		await off.pipeline.drain();
		expect(off.calls.length).toBe(1);
		expect(off.pipeline.segments[0]?.text).toBe(`${ECHO} ${ECHO} ${ECHO}`);

		const plainAnswer = run((c) => `Sentence number ${c.n} is new.`);
		plainAnswer.pipeline.enqueue({ pcm: pcm(2), startSec: 0, endSec: 2, silent: false });
		plainAnswer.pipeline.enqueue({ pcm: pcm(2), startSec: 2, endSec: 4, silent: false });
		await plainAnswer.pipeline.drain();
		expect(plainAnswer.calls.length).toBe(2);
	});
});
