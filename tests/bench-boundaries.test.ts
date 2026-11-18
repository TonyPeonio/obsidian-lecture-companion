import { describe, expect, it } from "vitest";
import { analyzeBoundaries, classifyCut, type CutKind, quantile, simulateLiveLag, sumBoundaryReports } from "../src/core/bench/boundaries";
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
		expect(none.interior).toEqual({ refWords: 20, errors: 20, errorRate: 1 });
		const one = analyze([REF.join(" ")], ["end"]);
		expect(one.interior.errorRate).toBe(0);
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
		expect(sumBoundaryReports([]).forced.errorRate).toBeNull();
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
