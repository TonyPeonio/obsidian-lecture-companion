import { describe, expect, it } from "vitest";
import { normalizeForWer } from "../src/core/bench/normalize";
import { alignWords, scoreAlignment, termRecall, werOfTokens, wordErrorRate } from "../src/core/bench/wer";

const norm = (text: string): string => normalizeForWer(text).join(" ");

describe("text normalisation for word error rate", () => {
	it("drops case and punctuation, splits hyphens, keeps the letters of contractions", () => {
		expect(norm("Dijkstra's algorithm runs in O(E log V)!")).toBe("dijkstras algorithm runs in o e log v");
		expect(norm("It's a non-negative, well-defined weight.")).toBe("its a non negative well defined weight");
		expect(norm("the students’ notes — “quoted”")).toBe("the students notes quoted");
	});

	it("drops accents, bracketed annotations and hesitation sounds", () => {
		expect(norm("the Schrödinger equation")).toBe("the schrodinger equation");
		expect(norm("[BLANK_AUDIO] So, um, the heap, uh, is full.")).toBe("so the heap is full");
		// Real words that look like fillers stay.
		expect(norm("the ER membrane is 5 mm wide")).toBe("the er membrane is 5 mm wide");
	});

	it("writes spoken numbers as digits", () => {
		expect(norm("three")).toBe("3");
		expect(norm("twenty-one")).toBe("21");
		expect(norm("one hundred and five")).toBe("105");
		expect(norm("four hundred six")).toBe("406");
		expect(norm("ten thousand vertices and fifty thousand edges")).toBe("10000 vertices and 50000 edges");
		expect(norm("one hundred twenty-five million basic steps")).toBe("125000000 basic steps");
		expect(norm("two thousand and six")).toBe("2006");
		expect(norm("zero")).toBe("0");
	});

	it("reads years spoken as two pairs", () => {
		expect(norm("in nineteen fifty-nine")).toBe("in 1959");
		expect(norm("twenty twenty six")).toBe("2026");
		expect(norm("nineteen hundred")).toBe("1900");
		expect(norm("two thousand twenty six")).toBe("2026");
		expect(norm("nineteen oh five")).toBe("19 oh 5");
	});

	it("does not join numbers across punctuation or read digit lists as one number", () => {
		expect(norm("twenty, thirty")).toBe("20 30");
		expect(norm("one two three")).toBe("1 2 3");
		expect(norm("by only one or two nucleotides")).toBe("by only 1 or 2 nucleotides");
		expect(norm("five hundred and the rest")).toBe("500 and the rest");
	});

	it("brings digits with separators, scales, decimals and percent to the same form as words", () => {
		expect(norm("10,000 vertices")).toBe("10000 vertices");
		expect(norm("1,250,000")).toBe("1250000");
		expect(norm("3.2 billion base pairs")).toBe(norm("three point two billion base pairs"));
		expect(norm("3.2 billion")).toBe("3200000000");
		expect(norm("125 million")).toBe("125000000");
		expect(norm("1.5% of it")).toBe("1.5 percent of it");
		expect(norm("one point five percent of it")).toBe("1.5 percent of it");
		expect(norm("zero point one two nanometers")).toBe("0.12 nanometers");
		expect(norm("about zero point zero five three")).toBe("about 0.053");
		expect(norm("sections two point one through two point four")).toBe(norm("sections 2.1 through 2.4"));
		expect(norm("in 1959, 300 people")).toBe("in 1959 300 people");
	});

	it("handles 'a hundred', ordinals and clock times", () => {
		expect(norm("almost a hundred years old")).toBe("almost 100 years old");
		expect(norm("one part in a billion")).toBe(norm("1 part in a billion"));
		expect(norm("October twenty-second")).toBe(norm("October 22nd"));
		expect(norm("the first and the third")).toBe("the 1st and the 3rd");
		expect(norm("one second")).toBe(norm("1 second"));
		expect(norm("at ten thirty")).toBe(norm("at 10:30"));
		expect(norm("one hundredth")).toBe("100th");
		expect(norm("the eleventh")).toBe("the 11th");
	});

	it("unifies a few equivalent spellings and symbols", () => {
		expect(norm("OK, alright")).toBe("okay all right");
		expect(norm("E + V log V")).toBe("e plus v log v");
		expect(norm("R&D")).toBe("r and d");
		expect(norm("58° today")).toBe("58 degrees today");
	});

	it("gives nothing for empty or punctuation-only text", () => {
		expect(normalizeForWer("")).toEqual([]);
		expect(normalizeForWer(" ... — !")).toEqual([]);
	});
});

describe("word error rate", () => {
	it("is zero for identical text and ignores formatting differences", () => {
		const r = wordErrorRate("Merge sort splits the array in half.", "merge sort splits the array in half");
		expect(r.wer).toBe(0);
		expect(r.refWords).toBe(7);
		expect(r.steps.every((s) => s.kind === "eq")).toBe(true);
	});

	it("counts substitutions, deletions and insertions", () => {
		expect(wordErrorRate("the cat sat on the mat", "the cat sit on the mat")).toMatchObject({ substitutions: 1, deletions: 0, insertions: 0 });
		expect(wordErrorRate("the cat sat on the mat", "the cat on the mat")).toMatchObject({ substitutions: 0, deletions: 1, insertions: 0 });
		expect(wordErrorRate("the cat sat on the mat", "the cat sat down on the mat")).toMatchObject({ substitutions: 0, deletions: 0, insertions: 1 });
		const r = wordErrorRate("alpha beta gamma delta epsilon zeta eta theta", "alpha bravo gamma delta zeta eta theta iota");
		expect([r.substitutions, r.deletions, r.insertions]).toEqual([1, 1, 1]);
		expect(r.wer).toBeCloseTo(3 / 8);
		expect(r.hypWords).toBe(8);
	});

	it("treats a compound written together or apart as the same", () => {
		expect(wordErrorRate("quick sort is fast", "quicksort is fast").wer).toBe(0);
		expect(wordErrorRate("the dataset is small", "the data set is small").wer).toBe(0);
		expect(wordErrorRate("a back propagation step", "a backpropagation step").steps.find((s) => s.refLen === 2)?.kind).toBe("eq");
		// Not a compound: two different words stay two errors.
		expect(wordErrorRate("quick sort", "quickest").wer).toBe(1);
	});

	it("does not forgive a word broken in two across a seam between separately transcribed pieces", () => {
		const ref = ["in", "eukaryotes", "the", "dataset", "is", "small"];
		const hyp = ["in", "euk", "aryotes", "the", "data", "set", "is", "small"];
		// No seams known: both are read as compounds.
		expect(werOfTokens(ref, hyp).wer).toBe(0);
		// A seam before "aryotes" (it starts a new segment): that one is an error, "data set" still is not.
		const seams = hyp.map((w) => w === "aryotes");
		const steps = alignWords(ref, hyp, seams);
		const score = scoreAlignment(steps, ref.length, hyp.length);
		expect(score.substitutions + score.deletions + score.insertions).toBe(2);
		expect(steps.some((s) => s.kind === "eq" && s.hypLen === 2 && hyp[s.hypStart] === "data")).toBe(true);
	});

	it("handles an empty transcript and an empty reference", () => {
		const dropped = wordErrorRate("one whole chunk was dropped", "");
		expect(dropped.deletions).toBe(5);
		expect(dropped.wer).toBe(1);
		const extra = wordErrorRate("", "thank you for watching");
		expect(extra.insertions).toBe(4);
		expect(extra.refWords).toBe(0);
		expect(wordErrorRate("", "").wer).toBe(0);
	});

	it("can exceed 1 when the transcript is much longer than the reference", () => {
		expect(wordErrorRate("hello", "hello hello hello hello").wer).toBe(3);
	});

	it("aligns deterministically, substitution before deletion and insertion", () => {
		const steps = alignWords(["a", "b", "c"], ["a", "x", "c"]);
		expect(steps.map((s) => s.kind)).toEqual(["eq", "sub", "eq"]);
		expect(alignWords(["a", "b", "c"], ["a", "x", "c"])).toEqual(steps);
	});

	it("gives steps that cover both sequences exactly once, in order", () => {
		const ref = normalizeForWer("the quick brown fox jumps over the lazy dog near the river bank");
		const hyp = normalizeForWer("a quick brown fox jumped over lazy dogs near the the riverbank");
		const steps = alignWords(ref, hyp);
		let r = 0;
		let h = 0;
		for (const s of steps) {
			expect(s.refStart).toBe(r);
			expect(s.hypStart).toBe(h);
			r += s.refLen;
			h += s.hypLen;
		}
		expect(r).toBe(ref.length);
		expect(h).toBe(hyp.length);
		const score = scoreAlignment(steps, ref.length, hyp.length);
		expect(score.substitutions + score.deletions + score.insertions).toBe(5);
	});
});

/** A tiny repeatable generator of numbers in [0, 1). */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

/** Textbook edit distance, for checking the banded alignment on long inputs. */
function levenshtein(a: string[], b: string[]): number {
	let prev = Int32Array.from({ length: b.length + 1 }, (_, j) => j);
	let cur = new Int32Array(b.length + 1);
	for (let i = 1; i <= a.length; i++) {
		cur[0] = i;
		for (let j = 1; j <= b.length; j++) {
			cur[j] = Math.min((prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1), (prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1);
		}
		[prev, cur] = [cur, prev];
	}
	return prev[b.length] ?? 0;
}

describe("alignment of long transcripts (banded)", () => {
	// Tokens like "w17" never concatenate into another token, so the compound rule cannot apply.
	const words = (n: number, seed: number): string[] => {
		const rand = seededRandom(seed);
		return Array.from({ length: n }, () => `w${Math.floor(rand() * 400)}`);
	};
	const errors = (ref: string[], hyp: string[]): number => {
		const r = werOfTokens(ref, hyp);
		return r.substitutions + r.deletions + r.insertions;
	};

	it("matches the textbook distance with scattered errors", () => {
		const ref = words(2150, 1);
		const rand = seededRandom(2);
		const hyp: string[] = [];
		for (const w of ref) {
			const x = rand();
			if (x < 0.03) continue;
			hyp.push(x < 0.07 ? "zz" : w);
			if (x > 0.97) hyp.push("extra");
		}
		expect((ref.length + 1) * (hyp.length + 1)).toBeGreaterThan(4_000_000);
		expect(errors(ref, hyp)).toBe(levenshtein(ref, hyp));
	}, 60_000);

	it("still finds the best path when whole stretches are missing or added (dropped chunks)", () => {
		const ref = words(2150, 3);
		// 400 words missing near the start and 380 unrelated words added near the end: the path runs far from the diagonal.
		const hyp = [...ref.slice(0, 200), ...ref.slice(600, 1900), ...words(380, 99).map((w) => `x${w}`), ...ref.slice(1900)];
		expect((ref.length + 1) * (hyp.length + 1)).toBeGreaterThan(4_000_000);
		const found = errors(ref, hyp);
		expect(found).toBe(levenshtein(ref, hyp));
		expect(found).toBeLessThanOrEqual(780);
		expect(found).toBeGreaterThan(650);
	}, 60_000);
});

describe("technical-term recall", () => {
	const terms = ["Dijkstra", "priority queue", "binary heap", "Fibonacci heap", "negative cycle"];

	it("counts an occurrence as recalled only when all its words were matched in place", () => {
		const ref = normalizeForWer("Dijkstra's algorithm uses a priority queue, usually a binary heap. Dijkstra is greedy.");
		const hyp = normalizeForWer("Dexter's algorithm uses a priority queue, usually a binary heat. Dijkstra is greedy.");
		const r = termRecall(ref, hyp, alignWords(ref, hyp), terms);
		expect(r.total).toBe(4);
		expect(r.hit).toBe(2);
		expect(r.recall).toBe(0.5);
		const byTerm = Object.fromEntries(r.terms.map((t) => [t.term, t]));
		expect(byTerm.Dijkstra).toMatchObject({ total: 2, hit: 1, heard: ["dexters"] });
		expect(byTerm["binary heap"]).toMatchObject({ total: 1, hit: 0, heard: ["binary heat"] });
		expect(byTerm["priority queue"]).toMatchObject({ total: 1, hit: 1 });
		// Not in the reference: not scored at all.
		expect(byTerm["Fibonacci heap"]).toBeUndefined();
	});

	it("accepts a plural or possessive s, and a compound written together", () => {
		const ref = normalizeForWer("it detects negative cycles in a priority queue");
		const hyp = normalizeForWer("it detects negative cycles in a priorityqueue");
		const r = termRecall(ref, hyp, alignWords(ref, hyp), terms);
		expect(r.total).toBe(2);
		expect(r.hit).toBe(2);
	});

	it("reports dropped terms as heard nothing, and null recall without terms", () => {
		const ref = normalizeForWer("then the binary heap wins");
		const hyp = normalizeForWer("then wins");
		const r = termRecall(ref, hyp, alignWords(ref, hyp), terms);
		expect(r.terms[0]).toMatchObject({ term: "binary heap", total: 1, hit: 0, heard: [""] });
		expect(termRecall(ref, hyp, alignWords(ref, hyp), ["quantum"]).recall).toBeNull();
	});

	it("does not credit a term that only appears somewhere else in the transcript", () => {
		const ref = normalizeForWer("first the binary heap then a long stretch of other words follows here");
		const hyp = normalizeForWer("first the tree then a long stretch of other words follows here binary heap");
		const r = termRecall(ref, hyp, alignWords(ref, hyp), ["binary heap"]);
		expect(r.hit).toBe(0);
	});
});
