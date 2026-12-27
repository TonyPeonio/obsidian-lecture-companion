import { concatFloat32, rms } from "./wav";

/** A slice of the recording ready to be transcribed. `silent` chunks are skipped but still count as progress. */
export interface AudioChunk {
	pcm: Float32Array;
	startSec: number;
	endSec: number;
	silent: boolean;
	/**
	 * Speech below the usual silence level (a distant lecturer, system audio turned down): it is
	 * transcribed, but what Whisper itself calls "no speech" in it is not kept.
	 */
	quiet?: boolean;
	/**
	 * How the chunk ended: at a pause, because the maximum length was reached without one (cut at
	 * the quietest stretch near the end, or at the maximum itself), or with the recording.
	 */
	cut?: "pause" | "limit" | "end";
}

/**
 * The same piece of a recording that is in memory whole (`pcm`, cut from the sample `from` on), as a part of
 * it and not as a copy: all pieces of a file wait at once, and the recording would be held twice.
 */
export function inPlace(chunk: AudioChunk, pcm: Float32Array, sampleRate: number, from = 0): AudioChunk {
	return { ...chunk, pcm: pcm.subarray(from + Math.round(chunk.startSec * sampleRate), from + Math.round(chunk.endSec * sampleRate)) };
}

/** How much of the recording the level of quiet speech is judged from. */
const QUIET_WINDOW_SEC = 20;
/** Nothing is judged from less than this. */
const QUIET_MIN_SEC = 3;
/** Under this the loudest moments are digital silence or a dead input, not a voice. */
const QUIET_FLOOR_RMS = 0.0008;
/** Speech rises and falls; a fan does not. The loud moments must stand this far above the quiet ones. */
const QUIET_CONTRAST = 4;

/** The search for a place to cut measures the level every hundredth of a second, over a tenth of a second. */
const SEEK_HOPS_PER_SEC = 100;
const SEEK_SPAN = 10;
/** A gap between words has at most this share of the average power around it; a steady sound has no such gap. */
const SEEK_DIP = 0.5;
/** Everything within 3 dB of the quietest tenth of a second belongs to the same kind of gap. */
const SEEK_SPREAD = 2;
/** So does everything 40 dB under the average, where digital silence and a faint hiss are the same. */
const SEEK_FLOOR = 1e-4;

export interface ChunkerOptions {
	sampleRate: number;
	/** Never cut before this many seconds, even at a pause. */
	minChunkSec: number;
	/** No chunk is longer than this, even mid-sentence. */
	maxChunkSec: number;
	/** A pause at least this long (after minChunkSec) ends a chunk. */
	silenceCutMs: number;
	/** RMS below which a frame counts as silence. */
	silenceRms: number;
	/**
	 * When the maximum length is reached without a pause, the cut is moved back to the longest gap
	 * between words in the last this many seconds, and what follows the gap starts the next chunk.
	 * 0 cuts at the maximum itself.
	 */
	seekBackSec: number;
}

export const DEFAULT_CHUNKER_OPTIONS: ChunkerOptions = {
	sampleRate: 16000,
	minChunkSec: 4,
	maxChunkSec: 20,
	silenceCutMs: 700,
	silenceRms: 0.01,
	seekBackSec: 5,
};

/**
 * Accumulates PCM frames and cuts them into chunks at natural pauses so each request to
 * Whisper ends on a sentence boundary when possible, and between two words when the lecturer
 * does not pause. Every sample ends up in exactly one chunk. Pure and synchronous.
 */
export class Chunker {
	private frames: Float32Array[] = [];
	/** The level of each buffered frame. */
	private levels: number[] = [];
	/** The silence level in force when each buffered frame arrived: what was speech then is not silence later. */
	private gates: number[] = [];
	private buffered = 0;
	private trailingSilence = 0;
	private peak = 0;
	private chunkStart = 0;
	private total = 0;
	/** The level of each tenth of a second of the last QUIET_WINDOW_SEC seconds, oldest first. */
	private bins: number[] = [];
	private binEnergy = 0;
	private binLength = 0;
	/** The level under which a frame is silence right now; see `judgeSilence`. */
	private silenceNow: number;
	readonly opts: ChunkerOptions;

	constructor(opts: Partial<ChunkerOptions> = {}) {
		this.opts = { ...DEFAULT_CHUNKER_OPTIONS, ...opts };
		this.silenceNow = this.opts.silenceRms;
	}

	/** Seconds of audio pushed so far. */
	get recordedSec(): number {
		return this.total / this.opts.sampleRate;
	}

	/** Seconds currently buffered and not yet cut. */
	get bufferedSec(): number {
		return this.buffered / this.opts.sampleRate;
	}

	/**
	 * Lets the chunker hear what came before the audio it is about to cut, for the level only: none
	 * of `before` ends up in a chunk or counts as recorded. A stretch taken out of the middle of a
	 * recording (a "not transcribed" line that is transcribed again) is then judged against the same
	 * 20 seconds the live recording judged it against, where on its own a quiet voice of under three
	 * seconds would be taken for silence. Not used while recording.
	 */
	prime(before: Float32Array): void {
		const bin = Math.max(1, Math.round(this.opts.sampleRate / 10));
		for (let i = 0; i + bin <= before.length; i += bin) {
			this.bins.push(rms(before.subarray(i, i + bin)));
			if (this.bins.length > QUIET_WINDOW_SEC * 10) this.bins.shift();
		}
		this.silenceNow = this.judgeSilence();
	}

	push(frame: Float32Array): AudioChunk[] {
		if (frame.length === 0) return [];
		this.total += frame.length;
		const level = rms(frame);
		// Frames come in any size (a sample at a time in the tests): the level is kept per tenth of
		// a second, and silence is judged again only when a tenth is complete.
		this.binEnergy += level * level * frame.length;
		this.binLength += frame.length;
		if (this.binLength >= this.opts.sampleRate / 10) {
			this.bins.push(Math.sqrt(this.binEnergy / this.binLength));
			if (this.bins.length > QUIET_WINDOW_SEC * 10) this.bins.shift();
			this.binEnergy = 0;
			this.binLength = 0;
			this.silenceNow = this.judgeSilence();
		}
		const out: AudioChunk[] = [];
		// What a cut at the maximum length leaves over is taken in again, frame by frame, as the
		// beginning of the next chunk.
		let waiting: Float32Array[] = [frame];
		let levels: number[] = [level];
		let gates: number[] = [this.silenceNow];
		for (let i = 0; i < waiting.length; i++) {
			const next = waiting[i] ?? frame;
			const nextLevel = levels[i] ?? 0;
			this.frames.push(next);
			this.levels.push(nextLevel);
			this.gates.push(gates[i] ?? this.silenceNow);
			this.buffered += next.length;
			const silenceRms = this.silenceNow;
			if (nextLevel < silenceRms) this.trailingSilence += next.length;
			else this.trailingSilence = 0;
			if (nextLevel > this.peak) this.peak = nextLevel;

			const bufferedSec = this.buffered / this.opts.sampleRate;
			const silenceMs = (this.trailingSilence / this.opts.sampleRate) * 1000;
			const hasSpeech = this.peak >= silenceRms;
			if (bufferedSec >= this.opts.maxChunkSec) {
				const rest = this.cutAtLimit(out);
				waiting = rest.frames.concat(waiting.slice(i + 1));
				levels = rest.levels.concat(levels.slice(i + 1));
				gates = rest.gates.concat(gates.slice(i + 1));
				i = -1;
			} else if (hasSpeech && bufferedSec >= this.opts.minChunkSec && silenceMs >= this.opts.silenceCutMs) {
				// Cut at a pause only when the buffer holds speech; pure silence waits for the max length.
				out.push(this.emit(concatFloat32(this.frames), this.peak, "pause"));
			}
		}
		return out;
	}

	/** Emits whatever is buffered (end of recording). */
	flush(): AudioChunk | null {
		if (this.buffered === 0) return null;
		return this.emit(concatFloat32(this.frames), this.peak, "end");
	}

	/**
	 * The buffer has reached the maximum length with no pause to cut at. Cutting right there usually
	 * lands in the middle of a word, and Whisper then invents an ending for the half word before
	 * the cut and a beginning for the half after it: in the benchmark the words around such a cut
	 * were wrong about 20% of the time, against 2% at a pause. So the cut goes to the
	 * longest gap between words in the last `seekBackSec` seconds, and the audio after the gap is
	 * handed back as the beginning of the next chunk: nothing is dropped and nothing is sent twice.
	 * Without such a gap (a steady tone, or a buffer of silence) the cut is at the maximum itself.
	 */
	private cutAtLimit(out: AudioChunk[]): { frames: Float32Array[]; levels: number[]; gates: number[] } {
		const rate = this.opts.sampleRate;
		const all = concatFloat32(this.frames);
		const limit = Math.max(1, Math.min(all.length, Math.round(this.opts.maxChunkSec * rate)));
		const from = Math.max(Math.round(this.opts.minChunkSec * rate), limit - Math.round(this.opts.seekBackSec * rate), 1);
		const at = this.peak >= this.silenceNow ? quietestGap(all, from, limit, rate) : limit;
		const rest: Float32Array[] = [];
		const restLevels: number[] = [];
		const restGates: number[] = [];
		let peak = 0;
		// Whether anything before the cut was speech by the silence level of the moment it arrived. A
		// quiet voice is judged against itself only until an ordinary one follows, and from then on
		// the usual level counts again: cut apart from the ordinary voice here, the quiet one would be
		// under that level on its own and be skipped, where a cut at the maximum sent the two together.
		let heard = false;
		let offset = 0;
		this.frames.forEach((f, i) => {
			const level = this.levels[i] ?? 0;
			const gate = this.gates[i] ?? this.silenceNow;
			const end = offset + f.length;
			if (end <= at) {
				peak = Math.max(peak, level);
				if (level >= gate) heard = true;
			} else if (offset >= at) {
				rest.push(f);
				restLevels.push(level);
				restGates.push(gate);
			} else {
				// The cut falls inside this frame: its two parts are judged on their own.
				const tail = f.subarray(at - offset);
				const head = rms(f.subarray(0, at - offset));
				peak = Math.max(peak, head);
				if (head >= gate) heard = true;
				rest.push(tail);
				restLevels.push(rms(tail));
				restGates.push(gate);
			}
			offset = end;
		});
		out.push(this.emit(at === all.length ? all : all.slice(0, at), peak, "limit", heard));
		return { frames: rest, levels: restLevels, gates: restGates };
	}

	/**
	 * The level under which a frame is silence right now. It is the configured level whenever the
	 * last 20 seconds reach it, so speech at an ordinary level is cut exactly as before. A stretch
	 * that never does (the benchmark's lecture 30 dB down was skipped whole, 552 words) is judged
	 * against itself instead: when its loudest moments stand well above its quietest, that is a
	 * quiet voice, and silence is a quarter of its level. A steady hum or hiss has no such
	 * contrast and stays silence. Chunks let through this way are marked `quiet`.
	 */
	private judgeSilence(): number {
		const base = this.opts.silenceRms;
		if (this.bins.length < QUIET_MIN_SEC * 10) return base;
		const levels = this.bins.slice().sort((a, b) => a - b);
		const at = (q: number) => levels[Math.min(levels.length - 1, Math.floor(levels.length * q))] ?? 0;
		const loud = at(0.95);
		if (loud >= base) return base;
		const low = at(0.2);
		if (loud < QUIET_FLOOR_RMS || loud < QUIET_CONTRAST * low) return base;
		return Math.max(loud / 4, low * 2);
	}

	/**
	 * Makes a chunk of `pcm`, the beginning of the buffer whose loudest frame is `peak`, and empties
	 * the buffer. `heard`: some of it was speech when it arrived, whatever the silence level is now.
	 */
	private emit(pcm: Float32Array, peak: number, cut: "pause" | "limit" | "end", heard = false): AudioChunk {
		const silent = peak < this.silenceNow && !heard;
		const chunk: AudioChunk = {
			pcm,
			startSec: this.chunkStart / this.opts.sampleRate,
			endSec: (this.chunkStart + pcm.length) / this.opts.sampleRate,
			silent,
			cut,
		};
		if (!silent && peak < this.opts.silenceRms) chunk.quiet = true;
		this.chunkStart += pcm.length;
		this.frames = [];
		this.levels = [];
		this.gates = [];
		this.buffered = 0;
		this.trailingSilence = 0;
		this.peak = 0;
		return chunk;
	}
}

/**
 * Where to cut `pcm` between the samples `from` and `to` when no pause has ended the chunk: the
 * middle of the longest gap between words there, or `to` when there is none.
 *
 * The level is taken over a tenth of a second, every hundredth. A gap is a run of such tenths at
 * the level of the quietest one (within 3 dB of it, or 40 dB under the average, whichever is
 * higher), so a pause in a noisy room counts as much as digital silence does. The longest run
 * wins, the later one among equals: between a breath of 0.3 s and the closure of a "t" the breath
 * is taken. When even the quietest tenth has more than half the average power there is no gap at
 * all, only a steady sound, and the cut stays where it was.
 */
export function quietestGap(pcm: Float32Array, from: number, to: number, sampleRate: number): number {
	const hop = Math.max(1, Math.round(sampleRate / SEEK_HOPS_PER_SEC));
	const hops = Math.floor((to - from) / hop);
	const windows = hops - SEEK_SPAN + 1;
	if (windows < 2) return to;
	// The hops end exactly at `to`, so the last tenth of a second before the limit is looked at too.
	const first = to - hops * hop;
	const energy = new Float64Array(hops);
	for (let h = 0; h < hops; h++) {
		let e = 0;
		for (let i = first + h * hop, end = i + hop; i < end; i++) e += (pcm[i] ?? 0) * (pcm[i] ?? 0);
		energy[h] = e;
	}
	const level = new Float64Array(windows);
	let quietest = Infinity;
	let sum = 0;
	for (let w = 0; w < windows; w++) {
		let e = 0;
		for (let k = 0; k < SEEK_SPAN; k++) e += energy[w + k] ?? 0;
		level[w] = e;
		sum += e;
		if (e < quietest) quietest = e;
	}
	const mean = sum / windows;
	if (!(mean > 0) || quietest > mean * SEEK_DIP) return to;
	const gap = Math.max(quietest * SEEK_SPREAD, mean * SEEK_FLOOR);
	let best = 0;
	let bestLength = 0;
	for (let w = 0; w < windows; ) {
		if ((level[w] ?? 0) > gap) {
			w++;
			continue;
		}
		let end = w;
		while (end < windows && (level[end] ?? 0) <= gap) end++;
		if (end - w >= bestLength) {
			best = w;
			bestLength = end - w;
		}
		w = end;
	}
	// Windows best .. best+bestLength-1 cover the hops best .. best+bestLength+SEEK_SPAN-2.
	const middle = first + Math.round((best + (bestLength + SEEK_SPAN - 1) / 2) * hop);
	return Math.min(to, Math.max(from, middle));
}
