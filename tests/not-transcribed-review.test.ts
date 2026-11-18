// Second review of the "not transcribed" line and of the echo check. Two rules are tried here from
// the outside: a line never goes without text in its place unless Whisper was sent its audio and
// found nothing said in it, and no text is written twice. Then a lecturer who reads out the list
// of terms, which is also the course vocabulary in front of every prompt: are words that were
// really said taken for the prompt said back? Whisper is a function in every test.

import { describe, expect, it } from "vitest";
import type { AudioChunk } from "../src/core/audio/chunker";
import { TranscriptionPipeline } from "../src/core/audio/pipeline";
import { applyGapFills, fillGaps, gapFillSummary, type GapFillDeps } from "../src/core/retranscribe";
import { findGaps, gapLine, hasGaps, renderTranscript } from "../src/core/transcript";
import { requestPrompt } from "../src/core/vocab";

const RATE = 16000;

/** A voice at an ordinary level that never pauses. */
function voice(seconds: number): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

const secondsOf = (wav: ArrayBuffer): number => (wav.byteLength - 44) / 2 / RATE;
const answer = (text: string) => ({ text, segments: [{ start: 0.5, end: 2, text }] });
const count = (text: string, part: string): number => text.split(part).length - 1;

describe("a line never goes without text in its place", () => {
	/** Whisper answers every request with `Stretch N.`; `sent` holds the seconds of audio of each request. */
	function whisper(pcm: Float32Array | null | "throws"): { deps: GapFillDeps; sent: number[] } {
		const sent: number[] = [];
		const deps: GapFillDeps = {
			sampleRate: RATE,
			loadAudio: async () => {
				if (pcm === "throws") throw new Error("EBUSY: the file is held by a sync client");
				return pcm;
			},
			transcribe: async (wav) => {
				sent.push(secondsOf(wav));
				return answer(`Stretch ${sent.length}.`);
			},
		};
		return { deps, sent };
	}

	it("when the audio file is missing, cannot be decoded or cannot be read: nothing is sent and the section is not touched", async () => {
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 5, end: 9 }), "", "**[0:09]** After.", "", gapLine({ start: 20, end: Infinity })].join("\n");
		for (const pcm of [null, "throws"] as const) {
			const { deps, sent } = whisper(pcm);
			const result = await fillGaps(section, deps);
			expect(sent).toEqual([]);
			expect(result).toMatchObject({ found: 2, filled: 0, failedAgain: 0, noAudio: 2, shortAudio: 0, unsent: 0, fills: [] });
			expect(applyGapFills(section, result.fills)).toBe(section);
		}
	});

	it("when the recording ends before a line begins, also a line that runs to the end: the line stays and is not counted as transcribed", async () => {
		// Stopped by a crash at 0:52, and the audio file holds 40 s: its last slices were never written.
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 52, end: Infinity })].join("\n");
		const { deps, sent } = whisper(voice(40));
		const result = await fillGaps(section, deps);
		expect(sent).toEqual([]);
		expect(result).toMatchObject({ found: 1, filled: 0, noAudio: 1, fills: [] });
		expect(applyGapFills(section, result.fills)).toBe(section);
		expect(gapFillSummary(result)).toBe("Missing parts: 1 part left as it is (the recording is missing, cannot be read, or ends before).");
		// With audio after the line, the same line is filled as before.
		const whole = whisper(voice(60));
		const filled = await fillGaps(section, whole.deps);
		expect(whole.sent).toEqual([8]);
		expect(filled).toMatchObject({ found: 1, filled: 1, noAudio: 0 });
		expect(applyGapFills(section, filled.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:52]** Stretch 1."]);
	});

	it("leaves alone a line the user has written into, before the command or while Whisper works", async () => {
		const line = gapLine({ start: 5, end: 9 });
		const noted = `${line} ask Ana for her notes on this`;
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", noted, "", "**[0:09]** After."].join("\n");
		// Written into before the command ran: it is no longer a line the command knows, and nothing is sent for it.
		const first = whisper(voice(20));
		const result = await fillGaps(section, first.deps);
		expect(first.sent).toEqual([]);
		expect(result).toMatchObject({ found: 0, fills: [] });
		expect(hasGaps(section)).toBe(false);
		// Written into while Whisper worked on the line as it was: the fill finds no line, and the user's words stay.
		const second = whisper(voice(20));
		const before = section.replace(noted, line);
		const filled = await fillGaps(before, second.deps);
		expect(second.sent).toEqual([4]);
		expect(filled.fills).toHaveLength(1);
		expect(applyGapFills(section, filled.fills)).toBe(section);
		// A note written on the next line stays where it is, under the text that takes the line's place.
		const under = ["![[rec.webm]]", "", line, "ask Ana for her notes on this"].join("\n");
		expect(applyGapFills(under, filled.fills)).toBe("![[rec.webm]]\n\n**[0:05]** Stretch 1.\nask Ana for her notes on this");
	});

	it("fills two lines for adjacent times each from its own stretch, and no audio is sent twice", async () => {
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", gapLine({ start: 5, end: 10 }), "", gapLine({ start: 10, end: 15 }), "", "**[0:15]** After."].join("\n");
		const { deps, sent } = whisper(voice(20));
		const result = await fillGaps(section, deps);
		expect(sent).toEqual([5, 5]);
		expect(result).toMatchObject({ found: 2, filled: 2 });
		const after = applyGapFills(section, result.fills);
		expect(after.split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Before.", "**[0:05]** Stretch 1.", "**[0:10]** Stretch 2.", "**[0:15]** After."]);
	});

	it("writes a fill once: applied a second time, or by a second run of the command on the same line, it changes nothing", async () => {
		const line = gapLine({ start: 5, end: 9 });
		const section = ["![[rec.webm]]", "", "**[0:00]** Before.", "", line, "", "**[0:09]** After."].join("\n");
		// The command run twice at once: both runs transcribe the line, the first one writes it.
		const one = await fillGaps(section, whisper(voice(20)).deps);
		const two = await fillGaps(section, whisper(voice(20)).deps);
		const after = applyGapFills(section, one.fills);
		expect(count(after, "Stretch 1.")).toBe(1);
		expect(applyGapFills(after, two.fills)).toBe(after);
		expect(applyGapFills(after, one.fills)).toBe(after);
		// The same line twice under one recording (pasted by hand) and one fill: one of them is filled, the other stays.
		const doubled = ["![[rec.webm]]", "", line, "", line].join("\n");
		expect(findGaps(doubled)).toHaveLength(2);
		expect(applyGapFills(doubled, one.fills).split("\n\n")).toEqual(["![[rec.webm]]", "**[0:05]** Stretch 1.", line]);
	});
});

describe("a lecturer who reads out the list of terms", () => {
	const VOCAB = ["ELBO", "Dijkstra", "KL divergence", "posterior", "prior"];
	const GLOSSARY = "Glossary: ELBO, Dijkstra, KL divergence, posterior, prior.";
	const INTRO = "The terms for today are ELBO, Dijkstra, KL divergence, posterior and prior.";
	const LIST = "ELBO, Dijkstra, KL divergence, posterior and prior.";
	const chunk = (i: number): AudioChunk => ({ pcm: voice(5), startSec: i * 5, endSec: i * 5 + 5, silent: false, cut: "pause" });

	interface Call {
		n: number;
		plain: boolean;
		/** The prompt as it goes to Whisper: the vocabulary in front of the end of the transcript, as the session composes it. */
		sent: string | undefined;
	}

	function lecture(reply: (call: Call) => string) {
		const calls: Call[] = [];
		const gaps: { start: number; end: number }[] = [];
		const pipeline = new TranscriptionPipeline(
			async (_wav, o) => {
				const call = { n: calls.length, plain: o.plain === true, sent: requestPrompt(VOCAB, o) };
				calls.push(call);
				return { text: reply(call), segments: [] };
			},
			{ onGap: (g) => gaps.push(g) },
		);
		return { calls, gaps, pipeline };
	}
	const down = (): string => {
		throw new Error("server down");
	};

	it("words of the vocabulary alone are no echo: the list read out for the first time is written from one request", async () => {
		const { calls, gaps, pipeline } = lecture((c) => (c.n === 0 ? "Let us begin with the vocabulary of this chapter." : "ELBO, Dijkstra, KL divergence, posterior, prior."));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		// The answer is the glossary word for word, and the glossary is in the prompt; the check compares with the transcript only.
		expect(calls.map((c) => [c.plain, c.sent])).toEqual([
			[false, GLOSSARY],
			[false, `${GLOSSARY} Let us begin with the vocabulary of this chapter.`],
		]);
		expect(gaps).toEqual([]);
		expect(pipeline.segments.map((s) => s.text)).toEqual(["Let us begin with the vocabulary of this chapter.", "ELBO, Dijkstra, KL divergence, posterior, prior."]);
	});

	it("the list read out a second time, word for word, is asked for again without a prompt and written when Whisper hears it again", async () => {
		const { calls, gaps, pipeline } = lecture((c) => (c.n === 0 ? INTRO : LIST));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		expect(calls.map((c) => [c.plain, c.sent])).toEqual([
			[false, GLOSSARY],
			[false, `${GLOSSARY} ${INTRO}`],
			[true, undefined],
		]);
		expect(gaps).toEqual([]);
		expect(pipeline.segments.map((s) => s.text)).toEqual([INTRO, LIST]);
	});

	it("when that second request fails, the list is marked as not transcribed, not thrown away, and is written once from the recording", async () => {
		const { calls, gaps, pipeline } = lecture((c) => (c.plain ? down() : c.n === 0 ? INTRO : LIST));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		// The chunk and its one retry: each time the answer is words of the transcript's end and the request without a prompt fails.
		expect(calls.map((c) => c.plain)).toEqual([false, false, true, false, true]);
		expect(pipeline.segments.map((s) => s.text)).toEqual([INTRO]);
		expect(gaps).toEqual([{ start: 5, end: 10 }]);
		const section = ["![[rec.webm]]", "", renderTranscript(pipeline.segments, { gaps })].join("\n");
		expect(section.split("\n\n")).toEqual(["![[rec.webm]]", `**[0:00]** ${INTRO}`, gapLine({ start: 5, end: 10 })]);

		// "Transcribe the missing parts again": the stretch is sent with the vocabulary and no transcript
		// in front of it, so there is nothing it could be an echo of, and what Whisper hears is written.
		const sent: (string | undefined)[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			loadAudio: async () => voice(10),
			transcribe: async (_wav, o) => {
				sent.push(requestPrompt(VOCAB, o));
				return answer(LIST);
			},
		});
		expect(sent).toEqual([GLOSSARY]);
		expect(result).toMatchObject({ found: 1, filled: 1, failedAgain: 0 });
		const after = applyGapFills(section, result.fills);
		// The introduction once and the list once, each where it was said.
		expect(after.split("\n\n")).toEqual(["![[rec.webm]]", `**[0:00]** ${INTRO}`, `**[0:05]** ${LIST}`]);
	});

	it("a term said again inside a sentence of its own is never an echo, whatever the second request does", async () => {
		const said = "ELBO, Dijkstra, KL divergence, posterior and prior are on the exam.";
		const { calls, gaps, pipeline } = lecture((c) => (c.plain ? down() : c.n === 0 ? INTRO : said));
		pipeline.enqueue(chunk(0));
		pipeline.enqueue(chunk(1));
		await pipeline.drain();
		expect(calls.map((c) => c.plain)).toEqual([false, false, true]);
		expect(gaps).toEqual([]);
		expect(pipeline.segments.map((s) => s.text)).toEqual([INTRO, said]);
	});
});
