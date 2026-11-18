// Word error rate for the transcription benchmark: a word-level edit-distance alignment between
// the reference tokens and the transcript tokens (both from `normalizeForWer`), the error counts
// that fall out of it, and recall of technical terms read off the same alignment. Pure.

import { normalizeForWer } from "./normalize";

export type StepKind = "eq" | "sub" | "del" | "ins";

/**
 * One step of the alignment. `eq` and `sub` pair reference words with transcript words, `del`
 * is a reference word missing from the transcript, `ins` a transcript word with no reference
 * word. A compound written together on one side and apart on the other ("quick sort" /
 * "quicksort") is one `eq` step with a length of 2 on one side.
 */
export interface AlignStep {
	kind: StepKind;
	refStart: number;
	refLen: number;
	hypStart: number;
	hypLen: number;
}

export interface WerResult {
	refWords: number;
	hypWords: number;
	substitutions: number;
	deletions: number;
	insertions: number;
	/** (substitutions + deletions + insertions) / refWords; 0 when both sides are empty, 1 per inserted word when only the reference is. */
	wer: number;
	steps: AlignStep[];
}

const OP_EQ = 1;
const OP_SUB = 2;
const OP_DEL = 3;
const OP_INS = 4;
const OP_JOIN_REF = 5; // two reference words = one transcript word
const OP_JOIN_HYP = 6; // one reference word = two transcript words

/** Below this many cells the whole table is filled; above it a diagonal band is used, widened until the result is provably the best. */
const FULL_TABLE_CELLS = 4_000_000;

/**
 * Minimum-edit alignment of two token lists. Substitution, deletion and insertion cost 1;
 * a compound split or joined costs 0. Ties prefer matches, then substitutions, then deletions,
 * then insertions, so the result is deterministic.
 *
 * @param pieceStart optional, one entry per transcript token: true when the token is the first
 * of a separately transcribed piece (a Whisper segment, a chunk). Two tokens on either side of
 * such a seam are never read as one compound: "euk" + "aryotes" across a seam is a word broken
 * in two, not a spelling variant of "eukaryotes".
 */
export function alignWords(ref: readonly string[], hyp: readonly string[], pieceStart?: ArrayLike<boolean>): AlignStep[] {
	const n = ref.length;
	const m = hyp.length;
	if (n === 0) return splitRun({ kind: "ins", refStart: 0, refLen: 0, hypStart: 0, hypLen: m });
	if (m === 0) return splitRun({ kind: "del", refStart: 0, refLen: n, hypStart: 0, hypLen: 0 });
	const full = Math.max(n, m) + 1;
	if ((n + 1) * (m + 1) <= FULL_TABLE_CELLS) return alignBanded(ref, hyp, full, pieceStart).steps;
	// A path with d errors and c compounds leaves the diagonal by at most d + c words, so a band
	// that wide (plus the length difference, which tilts the diagonal) is sure to contain the best
	// path. d is not known in advance: try a narrow band and widen it to what its own result asks for.
	const slack = Math.abs(n - m) + compoundSites(ref, hyp) + compoundSites(hyp, ref) + 2;
	let half = Math.max(300, slack + 150);
	for (;;) {
		const r = alignBanded(ref, hyp, half, pieceStart);
		if (half >= full || (r.connected && r.errors + slack <= half)) return r.steps;
		half = r.connected ? Math.min(full, r.errors + slack) : Math.min(full, half * 4);
	}
}

/** How many adjacent pairs of `a` spell a single word of `b`: an upper bound on the compounds an alignment can join. */
function compoundSites(a: readonly string[], b: readonly string[]): number {
	const words = new Set(b);
	let count = 0;
	for (let i = 0; i + 1 < a.length; i++) if (words.has((a[i] ?? "") + (a[i + 1] ?? ""))) count++;
	return count;
}

/** Turns one multi-word insertion or deletion run into single-word steps. */
function splitRun(run: AlignStep): AlignStep[] {
	const out: AlignStep[] = [];
	const len = run.kind === "del" ? run.refLen : run.hypLen;
	for (let k = 0; k < len; k++) {
		out.push(run.kind === "del" ? { kind: "del", refStart: run.refStart + k, refLen: 1, hypStart: run.hypStart, hypLen: 0 } : { kind: "ins", refStart: run.refStart, refLen: 0, hypStart: run.hypStart + k, hypLen: 1 });
	}
	return out;
}

/**
 * Edit distance restricted to the cells within `half` columns of the straight line from the
 * top-left to the bottom-right corner. `errors` is the cost of the best path inside the band;
 * `connected` is false when the band was too narrow to join the corners at all.
 */
function alignBanded(ref: readonly string[], hyp: readonly string[], half: number, pieceStart?: ArrayLike<boolean>): { steps: AlignStep[]; errors: number; connected: boolean } {
	const n = ref.length;
	const m = hyp.length;
	const width = 2 * half + 1;
	const INF = 0x3fffffff;
	const center = (i: number): number => Math.round((i * m) / n);
	const lo = (i: number): number => Math.max(0, center(i) - half);
	const hi = (i: number): number => Math.min(m, center(i) + half);
	const ops = new Uint8Array((n + 1) * width);
	// Three rolling rows of costs, each indexed by column offset within its own band.
	let prev2 = new Int32Array(width).fill(INF);
	let prev = new Int32Array(width).fill(INF);
	let cur = new Int32Array(width).fill(INF);
	const at = (row: Int32Array, i: number, j: number): number => {
		if (i < 0 || j < lo(i) || j > hi(i)) return INF;
		return row[j - lo(i)] ?? INF;
	};
	for (let i = 0; i <= n; i++) {
		cur.fill(INF);
		const l = lo(i);
		const h = hi(i);
		for (let j = l; j <= h; j++) {
			let best = INF;
			let op = 0;
			if (i === 0 && j === 0) {
				best = 0;
			} else {
				if (i > 0 && j > 0) {
					const same = ref[i - 1] === hyp[j - 1];
					const c = at(prev, i - 1, j - 1) + (same ? 0 : 1);
					if (same && c < best) {
						best = c;
						op = OP_EQ;
					}
					if (i > 1) {
						const c2 = at(prev2, i - 2, j - 1);
						if (c2 < best && (ref[i - 2] ?? "") + (ref[i - 1] ?? "") === hyp[j - 1]) {
							best = c2;
							op = OP_JOIN_REF;
						}
					}
					if (j > 1) {
						const c3 = at(prev, i - 1, j - 2);
						if (c3 < best && !pieceStart?.[j - 1] && (hyp[j - 2] ?? "") + (hyp[j - 1] ?? "") === ref[i - 1]) {
							best = c3;
							op = OP_JOIN_HYP;
						}
					}
					if (!same && c < best) {
						best = c;
						op = OP_SUB;
					}
				}
				if (i > 0) {
					const c = at(prev, i - 1, j) + 1;
					if (c < best) {
						best = c;
						op = OP_DEL;
					}
				}
				if (j > 0) {
					const c = (cur[j - 1 - l] ?? INF) + 1;
					if (j - 1 >= l && c < best) {
						best = c;
						op = OP_INS;
					}
				}
			}
			cur[j - l] = best;
			ops[i * width + (j - l)] = op;
		}
		const spare = prev2;
		prev2 = prev;
		prev = cur;
		cur = spare;
	}

	const steps: AlignStep[] = [];
	// After the last rotation `prev` holds row n.
	const errors = at(prev, n, m);
	let connected = errors < INF;
	let i = n;
	let j = m;
	while (i > 0 || j > 0) {
		const l = lo(i);
		const op = ops[i * width + (j - l)] ?? 0;
		if (op === OP_EQ || op === OP_SUB) {
			steps.push({ kind: op === OP_EQ ? "eq" : "sub", refStart: i - 1, refLen: 1, hypStart: j - 1, hypLen: 1 });
			i--;
			j--;
		} else if (op === OP_JOIN_REF) {
			steps.push({ kind: "eq", refStart: i - 2, refLen: 2, hypStart: j - 1, hypLen: 1 });
			i -= 2;
			j--;
		} else if (op === OP_JOIN_HYP) {
			steps.push({ kind: "eq", refStart: i - 1, refLen: 1, hypStart: j - 2, hypLen: 2 });
			i--;
			j -= 2;
		} else if (op === OP_DEL) {
			steps.push({ kind: "del", refStart: i - 1, refLen: 1, hypStart: j, hypLen: 0 });
			i--;
		} else if (op === OP_INS) {
			steps.push({ kind: "ins", refStart: i, refLen: 0, hypStart: j - 1, hypLen: 1 });
			j--;
		} else {
			// Unreachable cell: the band was too narrow to connect the corners.
			connected = false;
			break;
		}
	}
	steps.reverse();
	return { steps, errors, connected };
}

/** Error counts of an alignment. */
export function scoreAlignment(steps: readonly AlignStep[], refWords: number, hypWords: number): WerResult {
	let substitutions = 0;
	let deletions = 0;
	let insertions = 0;
	for (const s of steps) {
		if (s.kind === "sub") substitutions++;
		else if (s.kind === "del") deletions++;
		else if (s.kind === "ins") insertions++;
	}
	const errors = substitutions + deletions + insertions;
	const wer = refWords > 0 ? errors / refWords : errors;
	return { refWords, hypWords, substitutions, deletions, insertions, wer, steps: [...steps] };
}

/** Word error rate of already-normalised token lists. */
export function werOfTokens(ref: readonly string[], hyp: readonly string[]): WerResult {
	return scoreAlignment(alignWords(ref, hyp), ref.length, hyp.length);
}

/** Word error rate of two texts after `normalizeForWer`. */
export function wordErrorRate(reference: string, hypothesis: string): WerResult {
	return werOfTokens(normalizeForWer(reference), normalizeForWer(hypothesis));
}

export interface TermScore {
	term: string;
	/** Times the term occurs in the reference. */
	total: number;
	/** Occurrences whose every word the transcript got right. */
	hit: number;
	/** What the transcript had in place of the missed occurrences (most are short). */
	heard: string[];
}

export interface TermRecall {
	total: number;
	hit: number;
	/** hit / total, or null when no term occurs in the reference. */
	recall: number | null;
	terms: TermScore[];
}

/**
 * Recall of technical terms: every occurrence of a term in the reference counts once and is a
 * hit when the alignment matched all of its words. A trailing "s" on the last word (plural or
 * possessive) is the same term. Position matters: the right word somewhere else does not count.
 */
export function termRecall(ref: readonly string[], hyp: readonly string[], steps: readonly AlignStep[], terms: readonly string[]): TermRecall {
	const matched = new Uint8Array(ref.length);
	const stepOfRef = new Int32Array(ref.length).fill(-1);
	steps.forEach((s, idx) => {
		for (let k = 0; k < s.refLen; k++) {
			stepOfRef[s.refStart + k] = idx;
			if (s.kind === "eq") matched[s.refStart + k] = 1;
		}
	});
	const scores: TermScore[] = [];
	let total = 0;
	let hit = 0;
	const seen = new Set<string>();
	for (const term of terms) {
		const words = normalizeForWer(term);
		const key = words.join(" ");
		if (words.length === 0 || seen.has(key)) continue;
		seen.add(key);
		const score: TermScore = { term, total: 0, hit: 0, heard: [] };
		for (let i = 0; i + words.length <= ref.length; i++) {
			if (!termAt(ref, i, words)) continue;
			score.total++;
			let ok = true;
			for (let k = 0; k < words.length; k++) if (!matched[i + k]) ok = false;
			if (ok) score.hit++;
			else score.heard.push(heardFor(hyp, steps, stepOfRef, i, words.length));
			i += words.length - 1;
		}
		if (score.total > 0) scores.push(score);
		total += score.total;
		hit += score.hit;
	}
	return { total, hit, recall: total > 0 ? hit / total : null, terms: scores };
}

function termAt(ref: readonly string[], i: number, words: readonly string[]): boolean {
	for (let k = 0; k < words.length; k++) {
		const r = ref[i + k];
		const w = words[k];
		if (r === w) continue;
		if (k === words.length - 1 && r === `${w ?? ""}s`) continue;
		return false;
	}
	return true;
}

/** The transcript words aligned to reference words [start, start + len). Empty string when they were dropped. */
function heardFor(hyp: readonly string[], steps: readonly AlignStep[], stepOfRef: Int32Array, start: number, len: number): string {
	const out: string[] = [];
	let lastStep = -1;
	for (let k = 0; k < len; k++) {
		const idx = stepOfRef[start + k] ?? -1;
		if (idx < 0 || idx === lastStep) continue;
		lastStep = idx;
		const s = steps[idx];
		if (!s) continue;
		for (let h = 0; h < s.hypLen; h++) out.push(hyp[s.hypStart + h] ?? "");
	}
	return out.join(" ");
}
