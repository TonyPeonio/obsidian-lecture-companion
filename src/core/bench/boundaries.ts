// What happens to words at chunk boundaries, for the transcription benchmark. The recording is
// cut into chunks (at a pause when there is one, by force at the maximum length when there is
// not) and every chunk is transcribed on its own, so a word that straddles a cut can be lost,
// mangled, or written twice. This module reads those errors off the word alignment: the few
// alignment steps on each side of every boundary are compared with the rest of the transcript.
// Pure.

import type { AlignStep } from "./wer";

/** How a chunk ended: at a pause, by force at the maximum length, or with the recording. */
export type CutKind = "pause" | "forced" | "end";

/** Decides how a chunk ended from its length. The chunker cuts by force once the buffer reaches the maximum. */
export function classifyCut(durationSec: number, maxChunkSec: number, isLast: boolean): CutKind {
	if (isLast) return "end";
	return durationSec >= maxChunkSec - 1e-6 ? "forced" : "pause";
}

/**
 * How a chunk ended, as the chunker itself says. A chunk that reached the maximum length with no
 * pause is a forced cut wherever the chunker then put the cut: it moves it back to a gap between
 * words, so such a chunk is shorter than the maximum and its length no longer tells. A chunk that
 * does not say is judged by its length.
 */
export function cutKindOf(chunk: { startSec: number; endSec: number; cut?: "pause" | "limit" | "end" }, maxChunkSec: number, isLast: boolean): CutKind {
	if (isLast) return "end";
	if (chunk.cut === "limit") return "forced";
	if (chunk.cut === "pause") return "pause";
	return classifyCut(chunk.endSec - chunk.startSec, maxChunkSec, false);
}

export interface BoundaryStats {
	/** Boundaries of this kind that have transcript text on both sides. */
	boundaries: number;
	/** Reference words inside the windows around those boundaries. */
	refWords: number;
	/** Reference words with no counterpart in the transcript. */
	lost: number;
	/** Transcript words with no counterpart in the reference. */
	inserted: number;
	/** Inserted words that repeat a word from the other side of the same boundary. */
	duplicated: number;
	/** Reference words replaced by something else. */
	substituted: number;
	/** (lost + inserted + substituted) / refWords, or null without reference words. */
	errorRate: number | null;
}

export interface BoundaryReport {
	/** Words on each side of a boundary that count as "at the boundary". */
	window: number;
	forced: BoundaryStats;
	pause: BoundaryStats;
	/**
	 * Whole stretches gone wrong, counted apart from everything else: runs of STRETCH_MIN or more
	 * consecutive missing words (a chunk skipped as silent, dropped, or cut off) and runs of as many
	 * consecutive extra words (Whisper repeating itself or inventing a passage).
	 */
	stretches: Stretches;
	/** Everything outside the boundary windows and the stretches, for comparison. */
	interior: { refWords: number; errors: number; errorRate: number | null };
	/** A few forced-cut boundaries with errors, written as `reference => before | after`. */
	examples: string[];
}

export interface Stretches {
	droppedRuns: number;
	droppedWords: number;
	addedRuns: number;
	addedWords: number;
}

/** A run of this many missing (or extra) words in a row is a stretch, not scattered errors. */
export const STRETCH_MIN = 8;

function emptyStats(): BoundaryStats {
	return { boundaries: 0, refWords: 0, lost: 0, inserted: 0, duplicated: 0, substituted: 0, errorRate: null };
}

/**
 * @param hypChunk for every transcript token, the index of the chunk it came from (non-decreasing)
 * @param cuts for every chunk index, how that chunk ended
 * @param window alignment steps on each side of a boundary that count as "at the boundary"
 */
export function analyzeBoundaries(
	ref: readonly string[],
	hyp: readonly string[],
	steps: readonly AlignStep[],
	hypChunk: readonly number[],
	cuts: readonly CutKind[],
	window = 4,
	maxExamples = 3,
): BoundaryReport {
	const stepOfHyp = new Int32Array(hyp.length).fill(-1);
	steps.forEach((s, idx) => {
		for (let k = 0; k < s.hypLen; k++) stepOfHyp[s.hypStart + k] = idx;
	});
	// 0 = interior, 1 = pause boundary window, 2 = forced boundary window, 3 = part of a stretch.
	const mark = new Uint8Array(steps.length);
	const forced = emptyStats();
	const pause = emptyStats();
	const examples: string[] = [];
	const duplicatedSteps = new Set<number>();

	for (let p = 1; p < hyp.length; p++) {
		const a = hypChunk[p - 1] ?? 0;
		const b = hypChunk[p] ?? 0;
		if (a === b) continue;
		let kind: 1 | 2 = 1;
		for (let k = a; k < b; k++) if (cuts[k] === "forced") kind = 2;
		const at = stepOfHyp[p] ?? -1;
		if (at < 0) continue;
		const from = Math.max(0, at - window);
		const to = Math.min(steps.length - 1, at + window - 1);
		(kind === 2 ? forced : pause).boundaries++;
		let hasError = false;
		for (let s = from; s <= to; s++) {
			if ((mark[s] ?? 0) < kind) mark[s] = kind;
			const step = steps[s];
			if (!step) continue;
			if (step.kind !== "eq") hasError = true;
			if (step.kind !== "ins") continue;
			// A repeat across the boundary: the same word within `window` tokens on the other side of it.
			const h = step.hypStart;
			const word = hyp[h];
			const lo = h < p ? p : Math.max(0, p - window);
			const hi = h < p ? Math.min(hyp.length, p + window) : p;
			for (let k = lo; k < hi; k++) {
				if (k !== h && hyp[k] === word) {
					duplicatedSteps.add(s);
					break;
				}
			}
		}
		if (kind === 2 && hasError && examples.length < maxExamples) examples.push(renderExample(ref, hyp, steps, from, to, p));
	}

	// Stretches win over boundary windows: a dropped chunk is one event, not four words lost at a boundary.
	const stretches: Stretches = { droppedRuns: 0, droppedWords: 0, addedRuns: 0, addedWords: 0 };
	for (let i = 0; i < steps.length; ) {
		const kind = steps[i]?.kind;
		let j = i + 1;
		while (j < steps.length && steps[j]?.kind === kind) j++;
		if ((kind === "del" || kind === "ins") && j - i >= STRETCH_MIN) {
			for (let k = i; k < j; k++) mark[k] = 3;
			if (kind === "del") {
				stretches.droppedRuns++;
				stretches.droppedWords += j - i;
			} else {
				stretches.addedRuns++;
				stretches.addedWords += j - i;
			}
		}
		i = j;
	}

	let interiorRef = 0;
	let interiorErrors = 0;
	steps.forEach((s, idx) => {
		const m = mark[idx] ?? 0;
		if (m === 3) return;
		if (m === 0) {
			interiorRef += s.refLen;
			if (s.kind !== "eq") interiorErrors++;
			return;
		}
		const stats = m === 2 ? forced : pause;
		stats.refWords += s.refLen;
		if (s.kind === "del") stats.lost++;
		else if (s.kind === "sub") stats.substituted++;
		else if (s.kind === "ins") {
			stats.inserted++;
			if (duplicatedSteps.has(idx)) stats.duplicated++;
		}
	});
	for (const stats of [forced, pause]) {
		stats.errorRate = stats.refWords > 0 ? (stats.lost + stats.inserted + stats.substituted) / stats.refWords : null;
	}
	return {
		window,
		forced,
		pause,
		stretches,
		interior: { refWords: interiorRef, errors: interiorErrors, errorRate: interiorRef > 0 ? interiorErrors / interiorRef : null },
		examples,
	};
}

function renderExample(ref: readonly string[], hyp: readonly string[], steps: readonly AlignStep[], from: number, to: number, boundaryHyp: number): string {
	const refWords: string[] = [];
	const before: string[] = [];
	const after: string[] = [];
	for (let s = from; s <= to; s++) {
		const step = steps[s];
		if (!step) continue;
		for (let k = 0; k < step.refLen; k++) refWords.push(ref[step.refStart + k] ?? "");
		for (let k = 0; k < step.hypLen; k++) (step.hypStart + k < boundaryHyp ? before : after).push(hyp[step.hypStart + k] ?? "");
	}
	return `${refWords.join(" ")} => ${before.join(" ")} | ${after.join(" ")}`;
}

/** Adds the counts of several reports (same window). */
export function sumBoundaryReports(reports: readonly BoundaryReport[]): BoundaryReport {
	const forced = emptyStats();
	const pause = emptyStats();
	let interiorRef = 0;
	let interiorErrors = 0;
	const examples: string[] = [];
	const stretches: Stretches = { droppedRuns: 0, droppedWords: 0, addedRuns: 0, addedWords: 0 };
	for (const r of reports) {
		stretches.droppedRuns += r.stretches.droppedRuns;
		stretches.droppedWords += r.stretches.droppedWords;
		stretches.addedRuns += r.stretches.addedRuns;
		stretches.addedWords += r.stretches.addedWords;
		for (const [into, from] of [[forced, r.forced], [pause, r.pause]] as const) {
			into.boundaries += from.boundaries;
			into.refWords += from.refWords;
			into.lost += from.lost;
			into.inserted += from.inserted;
			into.duplicated += from.duplicated;
			into.substituted += from.substituted;
		}
		interiorRef += r.interior.refWords;
		interiorErrors += r.interior.errors;
		for (const e of r.examples) if (examples.length < 5) examples.push(e);
	}
	for (const stats of [forced, pause]) {
		stats.errorRate = stats.refWords > 0 ? (stats.lost + stats.inserted + stats.substituted) / stats.refWords : null;
	}
	return {
		window: reports[0]?.window ?? 0,
		forced,
		pause,
		stretches,
		interior: { refWords: interiorRef, errors: interiorErrors, errorRate: interiorRef > 0 ? interiorErrors / interiorRef : null },
		examples,
	};
}

export interface BrokenWords {
	/** Words written in two pieces because two Whisper segments of one chunk were joined with a space. */
	atSegment: number;
	/** Words written in two pieces because a chunk boundary fell inside them. */
	atChunk: number;
	/** The first few, as written in the transcript ("euk aryotes"). */
	examples: string[];
}

/**
 * Words the transcript has in two pieces ("euk aryotes" for "eukaryotes") where the pieces sit
 * on either side of a seam between two separately produced texts. Found by gluing the two
 * tokens around every seam and looking for that word in the reference at the aligned position.
 *
 * @param pieceStart for every transcript token, true when it is the first token of a segment
 * @param hypChunk for every transcript token, the index of the chunk it came from
 */
export function findBrokenWords(
	ref: readonly string[],
	hyp: readonly string[],
	steps: readonly AlignStep[],
	pieceStart: ArrayLike<boolean>,
	hypChunk: readonly number[],
	maxExamples = 5,
): BrokenWords {
	const stepOfHyp = new Int32Array(hyp.length).fill(-1);
	steps.forEach((s, idx) => {
		for (let k = 0; k < s.hypLen; k++) stepOfHyp[s.hypStart + k] = idx;
	});
	const out: BrokenWords = { atSegment: 0, atChunk: 0, examples: [] };
	for (let j = 1; j < hyp.length; j++) {
		if (!pieceStart[j]) continue;
		const glued = (hyp[j - 1] ?? "") + (hyp[j] ?? "");
		let found = false;
		for (const idx of [stepOfHyp[j - 1] ?? -1, stepOfHyp[j] ?? -1]) {
			const step = idx >= 0 ? steps[idx] : undefined;
			if (!step) continue;
			// The reference words of the step and one neighbour on each side.
			for (let k = step.refStart - 1; k <= step.refStart + step.refLen; k++) if (ref[k] === glued) found = true;
		}
		if (!found) continue;
		if (hypChunk[j - 1] === hypChunk[j]) out.atSegment++;
		else out.atChunk++;
		if (out.examples.length < maxExamples) out.examples.push(`${hyp[j - 1] ?? ""} ${hyp[j] ?? ""}`);
	}
	return out;
}

export interface LagInput {
	/** Where the chunk ends, in seconds of recording time. */
	endSec: number;
	/**
	 * When the chunker handed the chunk out, in seconds of recording time. A chunk that reached the
	 * maximum length is cut back at a gap between words, so it ends up to `seekBackSec` before the
	 * moment it was cut; it cannot be sent before that moment. Absent: at `endSec`.
	 */
	cutSec?: number;
	/** Seconds whisper took for it (0 for a chunk that was skipped as silent). */
	serviceSec: number;
}

export interface LagReport {
	/** Longest wait between a chunk being cut and its text arriving. */
	maxLagSec: number;
	meanLagSec: number;
	/** The wait for the last chunk: how long "finishing" takes after pressing stop. */
	finalLagSec: number;
}

/**
 * What the transcript's lag would have been had the audio arrived live: chunks become available
 * when they are cut and are transcribed one at a time, each taking as long as it was measured
 * to take. Lets an offline run (audio fed as fast as possible) report live behaviour.
 */
export function simulateLiveLag(chunks: readonly LagInput[]): LagReport {
	let free = 0;
	let max = 0;
	let sum = 0;
	let final = 0;
	for (const c of chunks) {
		// The lag counts from the cut: the seconds a chunk cut back from the maximum was held before
		// that are the chunker's doing, not Whisper's, and no audio waits longer than the maximum for them.
		const cut = Math.max(c.endSec, c.cutSec ?? c.endSec);
		const done = Math.max(free, cut) + c.serviceSec;
		free = done;
		const lag = done - cut;
		if (lag > max) max = lag;
		sum += lag;
		final = lag;
	}
	return { maxLagSec: max, meanLagSec: chunks.length ? sum / chunks.length : 0, finalLagSec: final };
}

/** The q-quantile (0-1) of a list by nearest rank; 0 for an empty list. */
export function quantile(values: readonly number[], q: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
	return sorted[idx] ?? 0;
}
