import type { AudioChunk } from "./chunker";
import { collapseLoops, ECHO_MIN_WORDS, echoedWords, loopedWords, MAX_SPOKEN_WORDS_PER_SEC, promptTail, sameLoop, sameStart, splitWords, wordKey } from "./loops";
import { concatFloat32, encodeWav } from "./wav";
import { JOIN_UP_TO_SEC, SLOW_REQUEST_SEC } from "../whisper/speed";

/**
 * whisper.cpp refuses audio shorter than one second ("input is too short"), and the chunk flushed
 * when a recording stops can be a fraction of a second. Such a chunk is padded with trailing
 * silence to this length before it is sent.
 */
export const MIN_AUDIO_SEC = 1.2;

export function padToMinimum(pcm: Float32Array, sampleRate: number, minSec = MIN_AUDIO_SEC): Float32Array {
	const need = Math.ceil(minSec * sampleRate);
	if (pcm.length >= need) return pcm;
	const out = new Float32Array(need);
	out.set(pcm);
	return out;
}

export interface TranscriptSegment {
	/** Seconds from the start of the recording. */
	start: number;
	end: number;
	text: string;
	/** Whisper's own probability that the segment holds no speech, when the server reports it. */
	noSpeech?: number;
}

/** So few words for so long a piece of sound, twice in a row, are no lecture. */
const STOCK_PHRASE_WORDS = 4;
const STOCK_PHRASE_SEC = 8;

/** In a chunk let through as quiet speech, a segment Whisper itself doubts this much is not kept. */
export const QUIET_NO_SPEECH = 0.6;

export interface TranscribeResult {
	text: string;
	/** Timestamps relative to the audio that was sent. */
	segments: TranscriptSegment[];
}

export interface TranscribeOptions {
	/** The end of the transcript so far, for Whisper to continue from. */
	prompt?: string;
	/**
	 * Set on the second request for a chunk whose first answer looped or repeated the prompt: send
	 * this one with nothing in front of the audio, no course glossary either.
	 */
	plain?: boolean;
	/** The chunk is quiet speech, or a fan: which of the two, `noSpeech` in the answer decides. */
	quiet?: boolean;
}

export type TranscribeFn = (wav: ArrayBuffer, opts: TranscribeOptions) => Promise<TranscribeResult>;

export interface PipelineProgress {
	recordedSec: number;
	transcribedSec: number;
	/** Chunks waiting (not counting the one in flight). */
	queued: number;
	busy: boolean;
}

export interface PipelineCallbacks {
	onSegments?(segments: TranscriptSegment[]): void;
	onProgress?(progress: PipelineProgress): void;
	onError?(error: Error, chunk: AudioChunk): void;
	/**
	 * A chunk with speech in it was not transcribed: its request failed after the retries, or the
	 * pipeline was abandoned with the chunk still waiting, or the pipeline was on hold (`held`: the
	 * chunk was left out on purpose, nothing went wrong). The times are on the recording's timeline.
	 */
	onGap?(gap: { start: number; end: number }, chunk: AudioChunk, held?: boolean): void;
}

export interface PipelineOptions {
	sampleRate: number;
	/** Tail of the accepted transcript passed as `prompt` so chunk boundaries stay coherent. */
	promptChars: number;
	/** Retries per chunk on transport errors. */
	retries: number;
	/**
	 * Ask again without a prompt when an answer loops or starts by repeating the prompt, cut what
	 * still loops, and keep a looped answer out of the next prompt (see loops.ts).
	 */
	loopGuard: boolean;
	/**
	 * When requests are slow and chunks wait, neighbours go out as one request of up to this many
	 * seconds: Whisper takes as long for a short chunk as for a long one, so a computer that would
	 * fall further behind with every chunk catches up. 0: every chunk is a request of its own.
	 */
	joinUpToSec: number;
	/** Milliseconds, for timing the requests. */
	now: () => number;
}

const DEFAULT_OPTIONS: PipelineOptions = { sampleRate: 16000, promptChars: 200, retries: 1, loopGuard: true, joinUpToSec: JOIN_UP_TO_SEC, now: () => Date.now() };

/**
 * Feeds chunks to Whisper one at a time (whisper-server serialises inference anyway), stitches
 * timestamps back onto the recording's timeline, and reports progress as it goes. Pure: the
 * transcription call and all I/O are injected.
 */
export class TranscriptionPipeline {
	readonly segments: TranscriptSegment[] = [];
	private queue: AudioChunk[] = [];
	private busy = false;
	private recordedSec = 0;
	private transcribedSec = 0;
	private stopped = false;
	/** The last answer looped: the next chunk is sent without the end of the transcript. */
	private skipTail = false;
	private abandoned = false;
	/** The last answer, when it was only a few words. */
	private lastShort = "";
	/** How long the last two answers took, in seconds. */
	private took: number[] = [];
	/** On hold: chunks with speech are not sent to Whisper, they are reported as not transcribed. */
	private hold = false;
	/** The chunk whose request is in flight. */
	private current: AudioChunk | undefined;
	private idleWaiters: (() => void)[] = [];
	private readonly opts: PipelineOptions;

	constructor(
		private transcribe: TranscribeFn,
		private cb: PipelineCallbacks = {},
		opts: Partial<PipelineOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
	}

	get progress(): PipelineProgress {
		return {
			recordedSec: this.recordedSec,
			transcribedSec: this.transcribedSec,
			queued: this.queue.length,
			busy: this.busy,
		};
	}

	/** Seconds the transcript lags behind the recording. */
	get lagSec(): number {
		return Math.max(0, this.recordedSec - this.transcribedSec);
	}

	enqueue(chunk: AudioChunk): void {
		if (this.stopped) {
			if (this.abandoned && !chunk.silent) this.cb.onGap?.({ start: chunk.startSec, end: chunk.endSec }, chunk);
			return;
		}
		this.queue.push(chunk);
		this.recordedSec = Math.max(this.recordedSec, chunk.endSec);
		this.emitProgress();
		void this.pump();
	}

	/** Lets the UI show "recorded" ahead of the chunk boundary. */
	setRecorded(sec: number): void {
		if (sec > this.recordedSec) {
			this.recordedSec = sec;
			this.emitProgress();
		}
	}

	/**
	 * Puts transcription on hold, or takes the hold off (the battery saver). It is looked at when a
	 * chunk's turn comes, not when the chunk arrives: chunks keep their order, the ones waiting when
	 * the hold begins are not sent either, and the request in flight ends as it would have. A chunk
	 * with speech that is held is reported through `onGap` (never `onError`: nothing went wrong),
	 * and it counts as dealt with, so "transcribed up to" keeps pace with the recording and a crash
	 * later does not mark the same stretch a second time.
	 */
	setHold(on: boolean): void {
		this.hold = on;
	}

	get held(): boolean {
		return this.hold;
	}

	/** Plain text of everything transcribed so far. */
	text(): string {
		return joinText(this.segments);
	}

	/** Resolves once every queued chunk has been processed, or reported as missing: an answer that is not used is not waited for. */
	drain(): Promise<void> {
		if (this.abandoned || (!this.busy && this.queue.length === 0)) return Promise.resolve();
		return new Promise((resolve) => this.idleWaiters.push(resolve));
	}

	/** Drops queued chunks; the in-flight request finishes on its own. */
	stop(): void {
		this.stopped = true;
		this.queue = [];
		this.emitProgress();
	}

	/**
	 * Stops for good, when there is no time left to wait (the plugin is being unloaded): every chunk
	 * that is waiting, the one in flight and any that still arrives is reported through `onGap`, so
	 * the transcript can say what is missing. The answer to the request in flight is not used.
	 */
	abandon(): void {
		if (this.abandoned) return;
		this.abandoned = true;
		this.stopped = true;
		const lost = [...(this.current ? [this.current] : []), ...this.queue].filter((c) => !c.silent);
		this.queue = [];
		for (const chunk of lost) this.cb.onGap?.({ start: chunk.startSec, end: chunk.endSec }, chunk);
		this.emitProgress();
		for (const w of this.idleWaiters.splice(0)) w();
	}

	/**
	 * Leaves what is not transcribed yet for later (it is on the recording): reported through `onGap`
	 * as held, the chunk in flight too, whose answer is not used and not waited for.
	 */
	leaveRest(): void {
		if (this.stopped || !this.busy) return;
		this.abandoned = true;
		this.stopped = true;
		const rest = [...(this.current ? [this.current] : []), ...this.queue].filter((c) => !c.silent);
		this.queue = [];
		for (const chunk of rest) this.cb.onGap?.({ start: chunk.startSec, end: chunk.endSec }, chunk, true);
		this.busy = false;
		this.emitProgress();
		for (const w of this.idleWaiters.splice(0)) w();
	}

	private async pump(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			let next: AudioChunk | undefined;
			while ((next = this.queue.shift()) !== undefined) {
				await this.process(this.withNeighbours(next));
			}
		} finally {
			this.busy = false;
			this.emitProgress();
			const waiters = this.idleWaiters.splice(0);
			for (const w of waiters) w();
		}
	}

	/**
	 * The chunk with the ones that follow it directly, as one, on a computer that is slow and behind.
	 * Two slow answers in a row: the first one of a recording can be slow because the model is loaded.
	 */
	private withNeighbours(first: AudioChunk): AudioChunk {
		if (first.silent || this.hold || this.took.length < 2 || Math.min(...this.took) < SLOW_REQUEST_SEC) return first;
		const parts = [first];
		let end = first.endSec;
		for (let next = this.queue[0]; next; next = this.queue[0]) {
			const follows = Math.abs(next.startSec - end) < 0.01 && !next.silent && !next.quiet === !first.quiet;
			if (!follows || next.endSec - first.startSec > this.opts.joinUpToSec) break;
			parts.push(next);
			end = next.endSec;
			this.queue.shift();
		}
		if (parts.length === 1) return first;
		return { ...first, pcm: concatFloat32(parts.map((p) => p.pcm)), endSec: end, cut: parts[parts.length - 1]?.cut };
	}

	private async process(chunk: AudioChunk): Promise<void> {
		if (!chunk.silent && this.hold) {
			this.cb.onGap?.({ start: chunk.startSec, end: chunk.endSec }, chunk, true);
			// The first chunk after the hold does not continue from text that may be many minutes old.
			this.skipTail = true;
		} else if (!chunk.silent) {
			const wav = encodeWav(padToMinimum(chunk.pcm, this.opts.sampleRate), this.opts.sampleRate);
			// After an answer that looped, the next chunk starts without the transcript so far: the loop
			// may have left its mark on the text before it, and that text is what set it off.
			const tail = this.skipTail ? "" : promptTail(this.text(), this.opts.promptChars);
			const prompt = tail.length > 0 ? tail : undefined;
			let attempt = 0;
			this.current = chunk;
			for (;;) {
				try {
					const began = this.opts.now();
					const result = await this.transcribe(wav, { prompt, ...(chunk.quiet ? { quiet: true } : {}) });
					this.took = [...this.took.slice(-1), (this.opts.now() - began) / 1000];
					if (this.abandoned) break;
					// Answered: the chunk after this one may continue from the transcript again. A chunk
					// that is never answered leaves the looped text at the end of the transcript, and the
					// one after it starts without it as well.
					this.skipTail = false;
					let segs = normalizeSegments(result, chunk);
					if (this.opts.loopGuard) {
						segs = await this.guardLoops(segs, wav, chunk, prompt);
						// Abandoned while the second, prompt-free request was in flight: the chunk has been
						// reported as a gap, so neither answer is used.
						if (this.abandoned) break;
						segs = this.withoutStockPhrase(segs, chunk.endSec - chunk.startSec);
					}
					if (segs.length > 0) {
						this.segments.push(...segs);
						this.cb.onSegments?.(segs);
					}
					break;
				} catch (err) {
					// Abandoned: the chunk has been reported as a gap already.
					if (this.abandoned) break;
					if (attempt++ >= this.opts.retries || this.stopped) {
						this.cb.onError?.(err instanceof Error ? err : new Error(String(err)), chunk);
						this.cb.onGap?.({ start: chunk.startSec, end: chunk.endSec }, chunk);
						break;
					}
				}
			}
			this.current = undefined;
		}
		this.transcribedSec = Math.max(this.transcribedSec, chunk.endSec);
		this.emitProgress();
	}

	/**
	 * Over the noise of a break Whisper answers with a phrase of its own ("Thank you."), piece after
	 * piece. A few words that are the whole answer again are written once, and are no prompt. (Said twice
	 * in a short piece they may well have been said.)
	 */
	private withoutStockPhrase(segs: TranscriptSegment[], sec: number): TranscriptSegment[] {
		const words = splitWords(joinText(segs)).map(wordKey).filter(Boolean);
		const all = words.length > 0 && words.length <= STOCK_PHRASE_WORDS && sec >= STOCK_PHRASE_SEC ? words.join(" ") : "";
		const again = all !== "" && all === this.lastShort;
		this.lastShort = all;
		if (!again) return segs;
		this.skipTail = true;
		return [];
	}

	/**
	 * An answer that loops, or that starts with words of the prompt, is asked for again with nothing
	 * in front of the audio. The second answer is taken unless it loops more than the first, or it
	 * starts with the same words (then they were really said, and the first answer, made with the
	 * glossary, stands). What still loops is cut down to one copy, with one exception: a repetition
	 * that both answers hold alike, and that can be spoken in the time of the chunk, was said (a
	 * definition read twice, "CAG, CAG, CAG…"), and it is kept as it is.
	 */
	private async guardLoops(first: TranscriptSegment[], wav: ArrayBuffer, chunk: AudioChunk, prompt: string | undefined): Promise<TranscriptSegment[]> {
		const firstText = joinText(first);
		const looped = loopedWords(first);
		const echoed = prompt ? echoedWords(firstText, prompt) : 0;
		const echo = echoed >= ECHO_MIN_WORDS ? echoed : 0;
		if (looped === 0 && echo === 0) return first;
		let segs = first;
		/** Why there is no second answer to compare with: nothing more is sent, or the request failed. */
		let unanswered: Error | null = this.stopped ? new Error("Whisper answered with its prompt, and no second request is sent any more") : null;
		// Once stopped nothing more is sent: the first answer stands, less its loops.
		if (!this.stopped) {
			try {
				const again = normalizeSegments(await this.transcribe(wav, { plain: true, ...(chunk.quiet ? { quiet: true } : {}) }), chunk);
				const againText = joinText(again);
				// Without a prompt there is nothing to repeat but the audio. In the benchmark none of the
				// 13 answers asked for this way looped; a lecturer who repeats a sentence gives the same
				// repetition both times.
				const speakable = splitWords(againText).length <= MAX_SPOKEN_WORDS_PER_SEC * (chunk.endSec - chunk.startSec);
				if (looped > 0 && speakable && sameLoop(firstText, againText)) return echo > 0 ? again : first;
				const reallySaid = looped === 0 && sameStart(againText, firstText, echo);
				// Nothing at all without a prompt, when the first answer had words of its own, is not better.
				const lostAll = again.length === 0 && splitWords(firstText).length > looped + echo;
				if (!reallySaid && !lostAll && loopedWords(again) <= looped + echo) segs = again;
			} catch (err) {
				// The first answer stands, less its loops (but see below).
				unanswered = err instanceof Error ? err : new Error(String(err));
			}
		}
		const cleaned = collapseLoops(segs);
		// With no second answer, a first one that is nothing but words of the prompt, in the prompt's
		// order, is the end of the transcript said back and not the audio: written down, the last
		// sentence would stand twice and what was said in this chunk nowhere. The chunk fails like any
		// request that fails (asked again, then a "not transcribed" line), so it can be done again.
		if (unanswered && prompt && onlyEcho(joinText(cleaned.segments), prompt)) throw unanswered;
		if (cleaned.removed > 0) this.skipTail = true;
		return cleaned.segments;
	}

	private emitProgress(): void {
		this.cb.onProgress?.(this.progress);
	}
}

/** Whether every word of `text` repeats words of `prompt`, in order, and there are enough of them to call it an echo. */
function onlyEcho(text: string, prompt: string): boolean {
	const words = splitWords(text).map(wordKey).filter(Boolean).length;
	return words >= ECHO_MIN_WORDS && echoedWords(text, prompt) >= words;
}

function joinText(segments: TranscriptSegment[]): string {
	return segments
		.map((s) => s.text.trim())
		.filter((t) => t.length > 0)
		.join(" ");
}

/** Shifts chunk-relative timestamps onto the recording timeline and drops Whisper's noise markers. */
export function normalizeSegments(result: TranscribeResult, chunk: AudioChunk): TranscriptSegment[] {
	const duration = chunk.endSec - chunk.startSec;
	const raw =
		result.segments.length > 0
			? result.segments
			: result.text.trim().length > 0
				? [{ start: 0, end: duration, text: result.text }]
				: [];
	// Whisper writes the space before a word, not after it, and it may end a segment in the middle
	// of a word: " ...carried by hemoglo" then "bin in red blood cells". Joined like any two
	// segments that is "hemoglo bin", two words that are not words; in the benchmark this broke 63
	// words in 100 minutes, most of them the technical terms. A segment that begins inside a word is
	// therefore glued to the one before it. Only when the server sends its spaces at all: with none
	// in the whole answer there is nothing to tell a new word from the rest of one.
	const spaced = raw.some((s) => /^\s/.test(s.text));
	const out: TranscriptSegment[] = [];
	let before: string | null = null;
	for (const s of raw) {
		const text = s.text.trim();
		// Below the usual silence level a murmur and a fan are hard to tell apart, and Whisper writes
		// "Thank you." over a fan: there its own doubt decides.
		const doubted = chunk.quiet === true && typeof s.noSpeech === "number" && s.noSpeech > QUIET_NO_SPEECH;
		if (!text || isNoiseMarker(text) || doubted) {
			before = null;
			continue;
		}
		const start = clamp(Number.isFinite(s.start) ? s.start : 0, 0, duration);
		const end = clamp(Number.isFinite(s.end) ? s.end : duration, start, duration);
		const prev = out[out.length - 1];
		if (spaced && prev && before !== null && ENDS_IN_WORD.test(before) && STARTS_IN_WORD.test(s.text)) {
			prev.text += text;
			prev.end = chunk.startSec + end;
		} else out.push({ start: chunk.startSec + start, end: chunk.startSec + end, text });
		before = s.text;
	}
	return out;
}

// Letters and digits of the scripts written with spaces between words (Latin, Greek, Cyrillic),
// the apostrophe and the hyphen. Scripts written without spaces are never glued.
const ENDS_IN_WORD = /[A-Za-z0-9À-ɏͰ-ϿЀ-ԯ'’-]$/;
const STARTS_IN_WORD = /^[A-Za-z0-9À-ɏͰ-ϿЀ-ԯ'’-]/;

/** Whisper emits things like "[BLANK_AUDIO]", "(music)" or "♪" for non-speech; they are not transcript. */
export function isNoiseMarker(text: string): boolean {
	const t = text.trim();
	if (/^(?:(?:[[(][^\])]*[\])]|\*[^*]+\*)\s*)+$/.test(t)) return true;
	if (/^[\s.♪♫*-]*$/.test(t)) return true;
	return false;
}

function clamp(n: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, n));
}
