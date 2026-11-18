// Audio building blocks for the transcription benchmark's synthetic corpus: reading the WAV
// files the speech synthesiser writes, trimming and joining utterances with chosen pauses, and
// the degradations (room noise at a signal-to-noise ratio, low gain). Everything is
// deterministic: the only randomness is a seeded generator. Pure, no Node and no DOM.

import { concatFloat32, mixToMono, rms } from "../audio/wav";

export interface WavData {
	pcm: Float32Array;
	sampleRate: number;
}

/** Reads a 16-bit PCM WAV file (any channel count, mixed to mono). Walks the chunk list, so extra header chunks are fine. */
export function parseWav(bytes: Uint8Array): WavData {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const ascii = (offset: number): string => String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
	if (bytes.byteLength < 12 || ascii(0) !== "RIFF" || ascii(8) !== "WAVE") throw new Error("Not a WAV file");
	let channels = 0;
	let sampleRate = 0;
	let bits = 0;
	let format = 0;
	let offset = 12;
	while (offset + 8 <= bytes.byteLength) {
		const id = ascii(offset);
		const size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		if (id === "fmt ") {
			format = view.getUint16(body, true);
			channels = view.getUint16(body + 2, true);
			sampleRate = view.getUint32(body + 4, true);
			bits = view.getUint16(body + 14, true);
		} else if (id === "data") {
			if (format !== 1 || bits !== 16 || channels < 1) throw new Error(`Unsupported WAV: format ${format}, ${bits} bits, ${channels} channels (need 16-bit PCM)`);
			const available = Math.min(size, bytes.byteLength - body);
			const frames = Math.floor(available / (2 * channels));
			const parts: Float32Array[] = [];
			for (let c = 0; c < channels; c++) parts.push(new Float32Array(frames));
			for (let i = 0; i < frames; i++) {
				for (let c = 0; c < channels; c++) {
					const part = parts[c];
					if (part) part[i] = view.getInt16(body + (i * channels + c) * 2, true) / 0x8000;
				}
			}
			return { pcm: mixToMono(parts), sampleRate };
		}
		offset = body + size + (size % 2);
	}
	throw new Error("WAV has no data chunk");
}

/** Small, fast, seedable generator (mulberry32): the same seed always gives the same sequence of numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A stable 32-bit number for a string (FNV-1a), used to derive seeds from ids. */
export function hashString(text: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

/** Cuts leading and trailing samples quieter than `threshold`, keeping `keepSec` of them at each end. */
export function trimSilence(pcm: Float32Array, sampleRate: number, threshold = 0.004, keepSec = 0.02): Float32Array {
	let first = 0;
	while (first < pcm.length && Math.abs(pcm[first] ?? 0) < threshold) first++;
	if (first === pcm.length) return new Float32Array(0);
	let last = pcm.length - 1;
	while (last > first && Math.abs(pcm[last] ?? 0) < threshold) last--;
	const keep = Math.round(keepSec * sampleRate);
	return pcm.slice(Math.max(0, first - keep), Math.min(pcm.length, last + 1 + keep));
}

/**
 * Shortens every pause longer than `maxPauseSec` to that length, so speech runs on without a
 * break long enough for the chunker to cut at. A pause is a run of 10 ms frames whose level is
 * under `silenceRms`.
 */
export function squeezePauses(pcm: Float32Array, sampleRate: number, maxPauseSec: number, silenceRms = 0.004): Float32Array {
	const frame = Math.round(sampleRate / 100);
	const maxFrames = Math.max(1, Math.round(maxPauseSec * 100));
	const parts: Float32Array[] = [];
	let run = 0;
	for (let i = 0; i < pcm.length; i += frame) {
		const piece = pcm.subarray(i, Math.min(pcm.length, i + frame));
		if (rms(piece) < silenceRms) {
			run++;
			if (run > maxFrames) continue;
		} else {
			run = 0;
		}
		parts.push(piece);
	}
	return concatFloat32(parts);
}

export interface Placed {
	startSec: number;
	endSec: number;
}

/** Joins utterances with `gapsSec[i]` of silence after utterance i. Returns the audio and where each utterance landed. */
export function joinWithGaps(utterances: readonly Float32Array[], gapsSec: readonly number[], sampleRate: number): { pcm: Float32Array; placed: Placed[] } {
	const parts: Float32Array[] = [];
	const placed: Placed[] = [];
	let samples = 0;
	utterances.forEach((u, i) => {
		placed.push({ startSec: samples / sampleRate, endSec: (samples + u.length) / sampleRate });
		parts.push(u);
		samples += u.length;
		const gap = Math.max(0, Math.round((gapsSec[i] ?? 0) * sampleRate));
		if (gap > 0) {
			parts.push(new Float32Array(gap));
			samples += gap;
		}
	});
	return { pcm: concatFloat32(parts), placed };
}

/** Level of the speech itself: the RMS over the 100 ms frames that are louder than `floor` (pauses do not count). */
export function speechLevel(pcm: Float32Array, sampleRate: number, floor = 0.01): number {
	const frame = Math.round(sampleRate / 10);
	let sum = 0;
	let count = 0;
	for (let i = 0; i + frame <= pcm.length; i += frame) {
		const piece = pcm.subarray(i, i + frame);
		if (rms(piece) < floor) continue;
		for (let k = 0; k < piece.length; k++) {
			const s = piece[k] ?? 0;
			sum += s * s;
		}
		count += piece.length;
	}
	return count > 0 ? Math.sqrt(sum / count) : 0;
}

/**
 * Steady room noise with unit RMS: pink-ish broadband noise (ventilation, a full room) plus a
 * faint mains hum. Not speech babble. The same seed gives the same samples.
 */
export function roomNoise(length: number, sampleRate: number, seed: number): Float32Array {
	const rand = seededRandom(seed);
	const out = new Float32Array(length);
	// Paul Kellet's economy pink filter over white noise.
	let b0 = 0;
	let b1 = 0;
	let b2 = 0;
	const hum = (2 * Math.PI * 120) / sampleRate;
	for (let i = 0; i < length; i++) {
		const white = rand() * 2 - 1;
		b0 = 0.99765 * b0 + white * 0.099046;
		b1 = 0.963 * b1 + white * 0.2965164;
		b2 = 0.57 * b2 + white * 1.0526913;
		out[i] = b0 + b1 + b2 + white * 0.1848 + 0.15 * Math.sin(hum * i);
	}
	const level = rms(out);
	if (level > 0) for (let i = 0; i < length; i++) out[i] = (out[i] ?? 0) / level;
	return out;
}

/**
 * Adds room noise so that speech is `snrDb` decibels above it (speech level as in `speechLevel`).
 * If the sum would clip, the whole mix is turned down, which keeps the ratio.
 */
export function addNoise(pcm: Float32Array, sampleRate: number, snrDb: number, seed: number): Float32Array {
	const speech = speechLevel(pcm, sampleRate);
	const noise = roomNoise(pcm.length, sampleRate, seed);
	const noiseLevel = speech / Math.pow(10, snrDb / 20);
	const out = new Float32Array(pcm.length);
	let peak = 0;
	for (let i = 0; i < pcm.length; i++) {
		const v = (pcm[i] ?? 0) + (noise[i] ?? 0) * noiseLevel;
		out[i] = v;
		const a = Math.abs(v);
		if (a > peak) peak = a;
	}
	if (peak > 0.98) {
		const scale = 0.98 / peak;
		for (let i = 0; i < out.length; i++) out[i] = (out[i] ?? 0) * scale;
	}
	return out;
}

/** Multiplies every sample by `10^(db/20)`: -20 dB is a tenth of the level. */
export function applyGainDb(pcm: Float32Array, db: number): Float32Array {
	const gain = Math.pow(10, db / 20);
	const out = new Float32Array(pcm.length);
	for (let i = 0; i < pcm.length; i++) out[i] = (pcm[i] ?? 0) * gain;
	return out;
}
