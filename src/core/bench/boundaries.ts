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
	/** Everything outside the boundary windows, for comparison. */
	interior: { refWords: number; errors: number; errorRate: number | null };
	/** A few forced-cut boundaries with errors, written as `reference => before | after`. */
	examples: string[];
}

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
	// 0 = interior, 1 = pause boundary window, 2 = forced boundary window.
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

	let interiorRef = 0;
	let interiorErrors = 0;
	steps.forEach((s, idx) => {
		const m = mark[idx] ?? 0;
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
	for (const r of reports) {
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
		interior: { refWords: interiorRef, errors: interiorErrors, errorRate: interiorRef > 0 ? interiorErrors / interiorRef : null },
		examples,
	};
}

export interface LagInput {
	/** When the chunk was cut, in seconds of recording time. */
	endSec: number;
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
		const done = Math.max(free, c.endSec) + c.serviceSec;
		free = done;
		const lag = done - c.endSec;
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
