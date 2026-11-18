import { describe, expect, it } from "vitest";
import { Chunker } from "../src/core/audio/chunker";
import { analyzeBoundaries, classifyCut, cutKindOf, type CutKind, findBrokenWords, quantile, simulateLiveLag, sumBoundaryReports } from "../src/core/bench/boundaries";
import { alignWords } from "../src/core/bench/wer";

const REF = "a b c d e f g h i j k l m n o p q r s t".split(" ");

/** Builds the transcript tokens and their chunk tags from one string per chunk. */
function chunked(pieces: string[]): { hyp: string[]; hypChunk: number[] } {
	const hyp: string[] = [];
	const hypChunk: number[] = [];
	pieces.forEach((p, i) => {
		for (const w of p.split(" ").filter(Boolean)) {
			hyp.push(w);
			hypChunk.push(i);
		}
	});
	return { hyp, hypChunk };
}

function analyze(pieces: string[], cuts: CutKind[], window = 4): ReturnType<typeof analyzeBoundaries> {
	const { hyp, hypChunk } = chunked(pieces);
	return analyzeBoundaries(REF, hyp, alignWords(REF, hyp), hypChunk, cuts, window);
}

describe("how a chunk ended", () => {
	it("is forced at the maximum length, a pause below it, and the end for the last chunk", () => {
		expect(classifyCut(20, 20, false)).toBe("forced");
		expect(classifyCut(20.1, 20, false)).toBe("forced");
		expect(classifyCut(7.3, 20, false)).toBe("pause");
		expect(classifyCut(20, 20, true)).toBe("end");
	});

	it("is what the chunker says: a forced cut moved back to a gap is shorter than the maximum and still forced", () => {
		expect(cutKindOf({ startSec: 0, endSec: 17.2, cut: "limit" }, 20, false)).toBe("forced");
		expect(cutKindOf({ startSec: 0, endSec: 17.2, cut: "pause" }, 20, false)).toBe("pause");
		expect(cutKindOf({ startSec: 0, endSec: 17.2, cut: "limit" }, 20, true)).toBe("end");
		// A chunk that does not say is judged by its length, as before.
		expect(cutKindOf({ startSec: 3, endSec: 23 }, 20, false)).toBe("forced");
		expect(cutKindOf({ startSec: 3, endSec: 20.2 }, 20, false)).toBe("pause");
	});
});

describe("errors at chunk boundaries", () => {
	it("finds nothing wrong in a clean transcript", () => {
		const r = analyze(["a b c d e f g h i j", "k l m n o p q r s t"], ["forced", "end"]);
		expect(r.forced).toMatchObject({ boundaries: 1, refWords: 8, lost: 0, inserted: 0, substituted: 0, errorRate: 0 });
		expect(r.pause.boundaries).toBe(0);
		expect(r.interior).toEqual({ refWords: 12, errors: 0, errorRate: 0 });
		expect(r.examples).toEqual([]);
	});

	it("counts a word lost at a forced cut, and keeps it out of the interior", () => {
		const r = analyze(["a b c d e f g h i", "k l m n o p q r s t"], ["forced", "end"]);
		expect(r.forced).toMatchObject({ boundaries: 1, lost: 1, inserted: 0, substituted: 0 });
		expect(r.forced.errorRate).toBeCloseTo(1 / r.forced.refWords);
		expect(r.interior.errors).toBe(0);
		expect(r.examples).toHaveLength(1);
		expect(r.examples[0]).toContain(" | ");
		expect(r.examples[0]).toContain("j");
	});

	it("counts a word repeated across the cut as inserted and duplicated", () => {
		const r = analyze(["a b c d e f g h i j", "j k l m n o p q r s t"], ["forced", "end"]);
		expect(r.forced).toMatchObject({ lost: 0, inserted: 1, duplicated: 1, substituted: 0 });
	});

	it("does not call an unrelated extra word a duplicate", () => {
		const r = analyze(["a b c d e f g h i j", "zzz k l m n o p q r s t"], ["forced", "end"]);
		expect(r.forced).toMatchObject({ inserted: 1, duplicated: 0 });
	});

	it("counts a word mangled at the cut as substituted", () => {
		const r = analyze(["a b c d e f g h i jay", "k l m n o p q r s t"], ["forced", "end"]);
		expect(r.forced).toMatchObject({ lost: 0, inserted: 0, substituted: 1 });
	});

	it("files a boundary under pause when the chunk ended at a pause", () => {
		const r = analyze(["a b c d e f g h i", "k l m n o p q r s t"], ["pause", "end"]);
		expect(r.pause).toMatchObject({ boundaries: 1, lost: 1 });
		expect(r.forced.boundaries).toBe(0);
		expect(r.examples).toEqual([]);
	});

	it("leaves errors far from any boundary in the interior", () => {
		const r = analyze(["a x c d e f g h i j", "k l m n o p q r s t"], ["forced", "end"]);
		expect(r.forced.errorRate).toBe(0);
		expect(r.interior.errors).toBe(1);
		expect(r.interior.refWords).toBe(12);
	});

	it("treats a boundary across a skipped chunk as forced when any chunk in between was", () => {
		const { hyp } = chunked(["a b c d e f g h", "", "m n o p q r s t"]);
		const hypChunk = hyp.map((_, i) => (i < 8 ? 0 : 2));
		const r = analyzeBoundaries(REF, hyp, alignWords(REF, hyp), hypChunk, ["pause", "forced", "end"], 4);
		expect(r.forced.boundaries).toBe(1);
		expect(r.forced.lost).toBe(4);
	});

	it("honours the window size", () => {
		const narrow = analyze(["a b c d e f g x i j", "k l m n o p q r s t"], ["forced", "end"], 2);
		expect(narrow.forced.substituted).toBe(0);
		expect(narrow.interior.errors).toBe(1);
		const wide = analyze(["a b c d e f g x i j", "k l m n o p q r s t"], ["forced", "end"], 4);
		expect(wide.forced.substituted).toBe(1);
	});

	it("handles an empty transcript and a single chunk", () => {
		const none = analyzeBoundaries(REF, [], alignWords(REF, []), [], ["end"]);
		expect(none.forced.boundaries + none.pause.boundaries).toBe(0);
		// Everything missing is one dropped stretch, not twenty scattered errors.
		expect(none.stretches).toEqual({ droppedRuns: 1, droppedWords: 20, addedRuns: 0, addedWords: 0 });
		expect(none.interior).toEqual({ refWords: 0, errors: 0, errorRate: null });
		const one = analyze([REF.join(" ")], ["end"]);
		expect(one.interior.errorRate).toBe(0);
	});

	it("counts a dropped chunk and a repetition loop as stretches, apart from boundaries and the rest", () => {
		// Chunk 1 (words i to p) came back empty.
		const dropped = chunked(["a b c d e f g h", "q r s t"]);
		const r = analyzeBoundaries(REF, dropped.hyp, alignWords(REF, dropped.hyp), dropped.hypChunk.map((c) => (c === 1 ? 2 : c)), ["forced", "forced", "end"]);
		expect(r.stretches).toEqual({ droppedRuns: 1, droppedWords: 8, addedRuns: 0, addedWords: 0 });
		expect(r.forced).toMatchObject({ boundaries: 1, refWords: 4, lost: 0, inserted: 0 });
		expect(r.interior).toEqual({ refWords: 8, errors: 0, errorRate: 0 });
		// The last chunk says its last words three times over.
		const loop = chunked(["a b c d e f g h i j k l", "m n o p q r s t q r s t q r s t"]);
		const r1 = analyzeBoundaries(REF, loop.hyp, alignWords(REF, loop.hyp), loop.hypChunk, ["pause", "end"]);
		expect(r1.stretches).toEqual({ droppedRuns: 0, droppedWords: 0, addedRuns: 1, addedWords: 8 });
		expect(r1.interior.errors).toBe(0);
		expect(r1.pause.errorRate).toBe(0);
		// Seven in a row is still scattered errors.
		const short = chunked(["a b c d e f g h", "p q r s t"]);
		const r2 = analyzeBoundaries(REF, short.hyp, alignWords(REF, short.hyp), short.hypChunk, ["pause", "end"]);
		expect(r2.stretches.droppedRuns).toBe(0);
		expect(r2.pause.lost + r2.interior.errors).toBe(7);
	});

	it("adds reports up", () => {
		const a = analyze(["a b c d e f g h i", "k l m n o p q r s t"], ["forced", "end"]);
		const b = analyze(["a b c d e f g h i j", "j k l m n o p q r s t"], ["forced", "end"]);
		const sum = sumBoundaryReports([a, b]);
		expect(sum.forced).toMatchObject({ boundaries: 2, lost: 1, inserted: 1, duplicated: 1 });
		expect(sum.forced.refWords).toBe(a.forced.refWords + b.forced.refWords);
		expect(sum.forced.errorRate).toBeCloseTo(2 / sum.forced.refWords);
		expect(sum.interior.refWords).toBe(a.interior.refWords + b.interior.refWords);
		expect(sum.window).toBe(4);
		expect(sumBoundaryReports([analyze([""], ["end"]), analyze([""], ["end"])]).stretches).toEqual({ droppedRuns: 2, droppedWords: 40, addedRuns: 0, addedWords: 0 });
		expect(sumBoundaryReports([]).forced.errorRate).toBeNull();
	});
});

describe("words broken in two", () => {
	const ref = "in eukaryotes the first product has three nucleotides so we design guides".split(" ");

	function broken(segmentsPerChunk: string[][]): ReturnType<typeof findBrokenWords> {
		const hyp: string[] = [];
		const hypChunk: number[] = [];
		const pieceStart: boolean[] = [];
		segmentsPerChunk.forEach((segments, chunk) => {
			for (const seg of segments) {
				seg.split(" ").forEach((w, k) => {
					hyp.push(w);
					hypChunk.push(chunk);
					pieceStart.push(k === 0);
				});
			}
		});
		return findBrokenWords(ref, hyp, alignWords(ref, hyp, pieceStart), pieceStart, hypChunk);
	}

	it("finds a word split between two segments of one chunk", () => {
		const r = broken([["in euk", "aryotes the first product has three nucleotides so we design guides"]]);
		expect(r).toEqual({ atSegment: 1, atChunk: 0, examples: ["euk aryotes"] });
	});

	it("finds a word split by a chunk boundary and tells the two kinds apart", () => {
		const r = broken([["in euk", "aryotes the first product has three nucleot"], ["ides so we design guides"]]);
		expect(r.atSegment).toBe(1);
		expect(r.atChunk).toBe(1);
		expect(r.examples).toEqual(["euk aryotes", "nucleot ides"]);
	});

	it("reports nothing for clean seams or for words that are merely wrong", () => {
		expect(broken([["in eukaryotes the first", "product has three nucleotides"], ["so we design guides"]])).toEqual({ atSegment: 0, atChunk: 0, examples: [] });
		expect(broken([["in you carry", "oats the first product has three nucleotides so we design guides"]]).atSegment).toBe(0);
	});

	it("caps the examples", () => {
		const r = broken([["in euk", "aryotes the first product has three nucleot", "ides so we design guides"]]);
		expect(findBrokenWords(ref, [], [], [], []).examples).toEqual([]);
		expect(r.atSegment).toBe(2);
	});
});

describe("live lag from measured chunk times", () => {
	it("is just the transcription time when whisper keeps up", () => {
		const r = simulateLiveLag([{ endSec: 10, serviceSec: 2 }, { endSec: 20, serviceSec: 3 }, { endSec: 30, serviceSec: 1 }]);
		expect(r).toEqual({ maxLagSec: 3, meanLagSec: 2, finalLagSec: 1 });
	});

	it("builds up when a chunk takes longer than the next one takes to arrive", () => {
		const r = simulateLiveLag([{ endSec: 10, serviceSec: 2 }, { endSec: 20, serviceSec: 15 }, { endSec: 30, serviceSec: 1 }]);
		// done at 12, 35, 36
		expect(r.maxLagSec).toBe(15);
		expect(r.finalLagSec).toBe(6);
		expect(r.meanLagSec).toBeCloseTo(23 / 3);
	});

	it("does not send a chunk cut back from the maximum length before the maximum is reached", () => {
		// The first chunk ends at a gap at 15 s but exists only at 20 s, when the maximum is reached;
		// whisper needs 6 s for it. The second is cut at a pause at 22 s.
		const r = simulateLiveLag([{ endSec: 15, cutSec: 20, serviceSec: 6 }, { endSec: 22, serviceSec: 1 }]);
		// done at 26 and 27 (not at 21 and 23): the second chunk waits for the first.
		expect(r).toEqual({ maxLagSec: 6, meanLagSec: 5.5, finalLagSec: 5 });
		// With whisper keeping up, the lag is the transcription time, counted from the cut.
		expect(simulateLiveLag([{ endSec: 15.3, cutSec: 20, serviceSec: 0.5 }, { endSec: 33, cutSec: 35.3, serviceSec: 0.25 }])).toEqual({ maxLagSec: 0.5, meanLagSec: 0.375, finalLagSec: 0.25 });
	});

	it("takes the cut time from the chunker: a forced cut moved back ends before it is made", () => {
		const rate = 16000;
		const pcm = new Float32Array(30 * rate);
		// Speech without a pause, with a gap of 0.3 s at 17 s.
		for (let i = 0; i < pcm.length; i++) pcm[i] = i >= 17 * rate && i < 17.3 * rate ? 0 : 0.3 * Math.sin((2 * Math.PI * 220 * i) / rate);
		const chunker = new Chunker({ maxChunkSec: 20 });
		const cuts: { endSec: number; cutSec: number }[] = [];
		for (let i = 0; i < pcm.length; i += 1600) for (const c of chunker.push(pcm.subarray(i, i + 1600))) cuts.push({ endSec: c.endSec, cutSec: chunker.recordedSec });
		expect(cuts.length).toBe(1);
		expect(cuts[0]?.endSec).toBeCloseTo(17.15, 2);
		expect(cuts[0]?.cutSec).toBe(20);
		// The 2.85 s after the gap wait for the next chunk, which is cut no later than 20 s after the gap.
		expect(chunker.bufferedSec).toBeCloseTo(30 - 17.15, 2);
	});

	it("grows without bound when whisper is slower than real time", () => {
		const chunks = Array.from({ length: 10 }, (_, i) => ({ endSec: (i + 1) * 20, serviceSec: 30 }));
		expect(simulateLiveLag(chunks).finalLagSec).toBe(20 + 10 * 30 - 200);
		expect(simulateLiveLag([])).toEqual({ maxLagSec: 0, meanLagSec: 0, finalLagSec: 0 });
	});
});

describe("quantile", () => {
	it("uses the nearest rank", () => {
		const v = [5, 1, 4, 2, 3];
		expect(quantile(v, 0.5)).toBe(3);
		expect(quantile(v, 0.95)).toBe(5);
		expect(quantile(v, 1)).toBe(5);
		expect(quantile(v, 0)).toBe(1);
		expect(quantile([], 0.5)).toBe(0);
	});
});
