// Whether this computer keeps up with speech, measured and not guessed. Whisper takes in 30 seconds
// at a time and pads what is shorter, so a request costs about the same for 4 seconds of speech as
// for 28: what counts is the time of one request. (On a 4-thread computer in CI, 3, 6.5 and 7 s of
// speech took 7.5 s each.) Pure.

import { encodeWav } from "../audio/wav";

/** The most speech that goes into one request when a slow computer has fallen behind (Whisper's own window is 30 s). */
export const JOIN_UP_TO_SEC = 28;

/** A computer that is slower than this for a request does not keep up: some room is left for a lecture that never pauses. */
export const KEEPS_UP_SEC = 20;

/** Requests quicker than this leave nothing to gain. */
export const SLOW_REQUEST_SEC = 3;

export function keepsUp(requestSec: number): boolean {
	return requestSec <= KEEPS_UP_SEC;
}

/** The model to go down to, or null when there is nothing worth going down to. */
export function fasterModel(model: string): string | null {
	const english = model.includes(".en");
	if (/^(?:large|medium)/.test(model)) return english ? "small.en" : "small-q8_0";
	if (/^small/.test(model)) return english ? "base.en" : "base";
	return null;
}

/** The model to suggest: the recommended one, or a smaller one where that one was measured to be too slow. */
export function suggestedModel(recommended: string, speeds: Record<string, number>): string {
	let model = recommended;
	for (;;) {
		const sec = speeds[model];
		const smaller = sec !== undefined && !keepsUp(sec) ? fasterModel(model) : null;
		if (!smaller) return model;
		model = smaller;
	}
}

/** The quickest of the large models on every processor that was measured. */
const EIGHT_BIT = "large-v3-turbo-q8_0";

/** What the models' speeds compare like: on Apple silicon the graphics part does the work, on the others the processor. */
export type Processor = "apple" | "arm" | "x64";

export function processorOf(platform: string, arch: string): Processor {
	return arch !== "arm64" ? "x64" : platform === "darwin" ? "apple" : "arm";
}

/** How many times as long the other large models take at least, measured in CI: 1.35 to 1.6 on Intel and AMD; on ARM 1.1 or 3 (5-bit), 2.5 or 9 (full). */
function eightBitGain(model: string, processor: Processor): number {
	if (processor === "apple") return 1;
	if (processor === "x64") return 1.3;
	return model.includes("q5") ? 1.1 : 2.4;
}

/**
 * How long a request to a large model takes at most where a small one takes `sec`. Measured in CI
 * (docs/measured.md): the 8-bit one 4.2 to 6 times as long, on Apple silicon twice as long; the
 * full one 1.6 times as long as that, on ARM 9 times.
 */
function largeAtMost(model: string, sec: number, processor: Processor): number {
	const eightBit = sec * (processor === "apple" ? 2.5 : 6);
	return model === EIGHT_BIT ? eightBit : eightBit * (processor === "arm" ? 9.5 : 1.6);
}

/** The large and medium models read the sound in about equally slowly; what sets them apart is how they write it down. */
function sizeClass(model: string): number {
	return /^(?:large|medium)/.test(model) ? 2 : /^small/.test(model) ? 1 : 0;
}

/**
 * The model the checklist offers in place of the one in use, or null. What was measured counts for
 * more than what the processor suggests: a model that keeps up is not to be given up for a smaller
 * one, and one that does not is not to be changed for another of its size that nobody has timed,
 * except for the 8-bit one where that is quick enough. For a small model that leaves room a large
 * one is offered where that one keeps up by the measured ratios: it is better in noise and in other
 * languages than English (docs/measured.md).
 */
export function offeredModel(current: string, recommended: string, speeds: Record<string, number>, processor: Processor = "x64"): string | null {
	const sec = speeds[current];
	const suggested = suggestedModel(recommended, speeds);
	if (sec === undefined) return suggested === current ? null : suggested;
	if (keepsUp(sec)) {
		if (sizeClass(current) === 1) return [suggested, EIGHT_BIT].find((m) => sizeClass(m) === 2 && keepsUp(speeds[m] ?? largeAtMost(m, sec, processor))) ?? null;
		return sizeClass(suggested) > sizeClass(current) ? suggested : null;
	}
	if (/^large/.test(current) && current !== EIGHT_BIT) {
		const eightBit = speeds[EIGHT_BIT] ?? sec / eightBitGain(current, processor);
		if (keepsUp(eightBit)) return EIGHT_BIT;
	}
	const timed = speeds[suggested];
	if ((timed !== undefined && keepsUp(timed)) || sizeClass(suggested) < sizeClass(current)) return suggested;
	const smaller = fasterModel(current);
	return smaller && suggestedModel(smaller, speeds);
}

/** What the device's storage holds: seconds per request, by model. Anything else in it is left out. */
export function parseSpeeds(raw: unknown): Record<string, number> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]) && e[1] >= 0));
}

/** The middle one, so that one slow request (another program, the model being loaded) decides nothing. */
export function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? null;
}

/**
 * Five seconds of faint noise. Reading the sound in is nearly all of the work on a processor, and it
 * is the same whatever is said, so no recording of a voice is needed to time it.
 */
export function testClip(sampleRate = 16000): ArrayBuffer {
	const pcm = new Float32Array(5 * sampleRate);
	let seed = 1;
	for (let i = 0; i < pcm.length; i++) {
		seed = (seed * 16807) % 2147483647;
		pcm[i] = (seed / 2147483647 - 0.5) * 0.002;
	}
	return encodeWav(pcm, sampleRate);
}
