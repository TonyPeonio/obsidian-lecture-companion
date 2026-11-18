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
}

/** How much of the recording the level of quiet speech is judged from. */
const QUIET_WINDOW_SEC = 20;
/** Nothing is judged from less than this. */
const QUIET_MIN_SEC = 3;
/** Under this the loudest moments are digital silence or a dead input, not a voice. */
const QUIET_FLOOR_RMS = 0.0008;
/** Speech rises and falls; a fan does not. The loud moments must stand this far above the quiet ones. */
const QUIET_CONTRAST = 4;

export interface ChunkerOptions {
	sampleRate: number;
	/** Never cut before this many seconds, even at a pause. */
	minChunkSec: number;
	/** Always cut at this length, even mid-sentence. */
	maxChunkSec: number;
	/** A pause at least this long (after minChunkSec) ends a chunk. */
	silenceCutMs: number;
	/** RMS below which a frame counts as silence. */
	silenceRms: number;
}

export const DEFAULT_CHUNKER_OPTIONS: ChunkerOptions = {
	sampleRate: 16000,
	minChunkSec: 4,
	maxChunkSec: 20,
	silenceCutMs: 700,
	silenceRms: 0.01,
};

/**
 * Accumulates PCM frames and cuts them into chunks at natural pauses so each request to
 * Whisper ends on a sentence boundary when possible. Pure and synchronous.
 */
export class Chunker {
	private frames: Float32Array[] = [];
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

	push(frame: Float32Array): AudioChunk[] {
		if (frame.length === 0) return [];
		this.frames.push(frame);
		this.buffered += frame.length;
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
		const silenceRms = this.silenceNow;
		if (level < silenceRms) this.trailingSilence += frame.length;
		else this.trailingSilence = 0;
		if (level > this.peak) this.peak = level;

		const bufferedSec = this.buffered / this.opts.sampleRate;
		const silenceMs = (this.trailingSilence / this.opts.sampleRate) * 1000;
		const hasSpeech = this.peak >= silenceRms;
		// Cut at a pause only when the buffer holds speech; pure silence waits for the max length.
		if (bufferedSec >= this.opts.maxChunkSec || (hasSpeech && bufferedSec >= this.opts.minChunkSec && silenceMs >= this.opts.silenceCutMs)) {
			return [this.cut()];
		}
		return [];
	}

	/** Emits whatever is buffered (end of recording). */
	flush(): AudioChunk | null {
		if (this.buffered === 0) return null;
		return this.cut();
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

	private cut(): AudioChunk {
		const pcm = concatFloat32(this.frames);
		const silent = this.peak < this.silenceNow;
		const chunk: AudioChunk = {
			pcm,
			startSec: this.chunkStart / this.opts.sampleRate,
			endSec: (this.chunkStart + this.buffered) / this.opts.sampleRate,
			silent,
		};
		if (!silent && this.peak < this.opts.silenceRms) chunk.quiet = true;
		this.chunkStart += this.buffered;
		this.frames = [];
		this.buffered = 0;
		this.trailingSilence = 0;
		this.peak = 0;
		return chunk;
	}
}
