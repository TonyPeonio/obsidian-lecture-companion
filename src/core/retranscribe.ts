// "Transcribe the missing parts again": every "not transcribed" line of a transcript is replaced
// by the transcript of that stretch of the saved recording. Pure: decoding the audio file and the
// request to Whisper are injected; the chunker and the pipeline are the ones a live recording uses.

import { Chunker, inPlace, type AudioChunk, type ChunkerOptions } from "./audio/chunker";
import { TranscriptionPipeline, type TranscribeFn, type TranscriptSegment } from "./audio/pipeline";
import { findGaps, renderTranscript, type TranscriptGap } from "./transcript";
import { abortError } from "./abort";

export interface GapFillDeps {
	/** The recording an embed names as mono PCM at `sampleRate`; null when it cannot be found or decoded. */
	loadAudio(link: string): Promise<Float32Array | null>;
	transcribe: TranscribeFn;
	sampleRate: number;
	chunker?: Partial<ChunkerOptions>;
	markQuestions?: boolean;
	/** Called before each gap: its index and how many there are. */
	onProgress?(index: number, total: number): void;
	/**
	 * Called while a stretch is transcribed, after each of its chunks: the stretch's index, how many
	 * there are, the seconds of this stretch that are done, and its length in seconds.
	 */
	onStretchProgress?(index: number, total: number, doneSec: number, lengthSec: number): void;
	/**
	 * Stops the work: nothing more is sent to Whisper (the request in flight ends on its own), and
	 * the stretch that was being transcribed is given back as far as it got, with a line for the rest.
	 */
	signal?: AbortSignal;
	/**
	 * Whether a failed request says only that the service is not there (no connection, a used-up
	 * limit). Twice in a row, and the work stops: what was transcribed is kept (`onFill`), and
	 * `fillGaps` rejects with that error. Asking on for the rest of a lecture would only turn one
	 * line into one for every chunk. Left out: every failure is the chunk's own.
	 */
	notReady?(err: unknown): boolean;
	/**
	 * Called with each fill as soon as its stretch is done, and waited for: the caller writes it into
	 * the note then, so work that is interrupted later keeps what was finished.
	 */
	onFill?(fill: GapFill): void | Promise<void>;
}

export interface GapFill {
	/** The "not transcribed" line as it stands in the section. */
	line: string;
	/** What replaces it: transcript paragraphs, "" when nothing was said there, or lines for what failed again. */
	text: string;
	/**
	 * Link text of the recording the line stands under (see `findGaps`). Two recordings in one note
	 * can each have a line with the same range, and the text belongs under the one it was said in.
	 * Left out: the first line that reads the same takes the fill.
	 */
	audio?: string | null;
}

export interface GapFillResult {
	/** "Not transcribed" lines in the section. */
	found: number;
	/** Lines replaced by their transcript (or removed: Whisper found nothing said there, or the recording ends where the line begins). */
	filled: number;
	/** Lines where a request failed again; what did work is written, the rest stays marked. */
	failedAgain: number;
	/**
	 * Lines left alone because their recording is missing, cannot be decoded, or ends before them
	 * (also a "from here to the end" line that begins after the recording has ended).
	 */
	noAudio: number;
	/**
	 * Lines whose recording ends inside them: what the recording holds is written, and the rest of
	 * the stretch keeps a line of its own, because nothing says what was said there.
	 */
	shortAudio: number;
	/**
	 * Lines left alone because nothing of their audio was sent to Whisper: all of it is under the
	 * level of speech, also judged against the 20 seconds before it. Whether something was said
	 * there is not known, so the line is not removed.
	 */
	unsent: number;
	/**
	 * Those of `noAudio` and `unsent` that run to the end of a recording that was cut off, where it
	 * could be read and holds nothing more to transcribe: a later run would find the same. Left out: none.
	 */
	nothingMore?: number;
	/** The work was stopped through `signal` before every line had its turn; lines not reached are in no count. */
	aborted: boolean;
	fills: GapFill[];
}

/** Transcribes the stretches a Transcript section marks as not transcribed. Does not change the section: see `applyGapFills`. */
export async function fillGaps(section: string, deps: GapFillDeps): Promise<GapFillResult> {
	const { signal } = deps;
	if (!deps.notReady) return fillEach(section, deps);
	const stop = new AbortController();
	const follow = (): void => stop.abort();
	signal?.addEventListener("abort", follow);
	if (signal?.aborted) stop.abort();
	const service: { misses: number; error?: Error } = { misses: 0 };
	try {
		const result = await fillEach(section, {
			...deps,
			signal: stop.signal,
			transcribe: async (wav, opts) => {
				try {
					const answer = await deps.transcribe(wav, opts);
					service.misses = 0;
					return answer;
				} catch (err) {
					if (!deps.notReady?.(err)) service.misses = 0;
					else if (++service.misses >= 2) {
						service.error = err instanceof Error ? err : new Error(String(err));
						stop.abort();
					}
					throw err;
				}
			},
		});
		if (service.error && !signal?.aborted) throw service.error;
		return result;
	} finally {
		signal?.removeEventListener("abort", follow);
	}
}

async function fillEach(section: string, deps: GapFillDeps): Promise<GapFillResult> {
	const gaps = findGaps(section);
	const result: GapFillResult = { found: gaps.length, filled: 0, failedAgain: 0, noAudio: 0, shortAudio: 0, unsent: 0, aborted: false, fills: [] };
	const audio = new Map<string, Float32Array | null>();
	const rate = deps.sampleRate;
	const signal = deps.signal;
	for (const [index, gap] of gaps.entries()) {
		if (signal?.aborted) {
			result.aborted = true;
			break;
		}
		deps.onProgress?.(index, gaps.length);
		if (!gap.audio) {
			result.noAudio++;
			continue;
		}
		if (!audio.has(gap.audio)) audio.set(gap.audio, await deps.loadAudio(gap.audio).catch(() => null));
		const pcm = audio.get(gap.audio);
		if (!pcm) {
			result.noAudio++;
			continue;
		}
		const from = Math.floor(gap.start * rate);
		const to = Number.isFinite(gap.end) ? Math.min(pcm.length, Math.ceil(gap.end * rate)) : pcm.length;
		/**
		 * The line of a recording that was cut off, and the recording ends where the transcript does: the
		 * plugin did not remember that the note was whole. Nothing is missing, and the line goes.
		 */
		const nothingMissing = gap.end === Infinity && Math.abs(pcm.length / rate - gap.start) < SHORT_AUDIO_SEC;
		const takeAway = async (): Promise<void> => {
			result.filled++;
			const fill: GapFill = { line: gap.text, audio: gap.audio, text: "" };
			result.fills.push(fill);
			await deps.onFill?.(fill);
		};
		if (from >= to && nothingMissing) {
			await takeAway();
			continue;
		}
		if (from >= to) {
			// The recording does not reach the line: that audio is not there. This holds for "from
			// here to the end" too. The file is shorter than the transcript only when its last slices
			// were never written, and then the lecture went on where the file stops: the line is the
			// only thing that says so, and nothing was heard that could take its place. It stays.
			result.noAudio++;
			if (gap.end === Infinity) result.nothingMore = (result.nothingMore ?? 0) + 1;
			continue;
		}
		// The recording ends inside the stretch (its last slices were never written): what it holds is
		// transcribed, and the rest keeps a line. A line gives its end in whole seconds, rounded up, and
		// a decoded file can be a little shorter than what was recorded, so under two seconds is not
		// counted as missing. The line for the rest begins at the next whole second after the audio,
		// so that it is not sent again as a stretch of its own the next time.
		const audioEnd = pcm.length / rate;
		const rest: TranscriptGap | null = Number.isFinite(gap.end) && gap.end - audioEnd >= SHORT_AUDIO_SEC ? { start: Math.ceil(audioEnd), end: gap.end } : null;
		const offset = from / rate;
		/** Cuts the stretch and sends it; `sent` counts the chunks that went to Whisper (silence is skipped unsent). */
		const transcribeStretch = async (withHistory: boolean): Promise<{ segments: TranscriptSegment[]; failed: TranscriptGap[]; sent: number; asked: number; doneSec: number }> => {
			const segments: TranscriptSegment[] = [];
			const failed: TranscriptGap[] = [];
			let sent = 0;
			let asked = 0;
			const pipeline = new TranscriptionPipeline(
				// Once stopped, no request is begun: after an unload a request would start the server again.
				async (wav, opts) => {
					if (signal?.aborted) throw abortError();
					asked++;
					return deps.transcribe(wav, opts);
				},
				{
					onSegments: (segs) => segments.push(...segs.map((s) => ({ ...s, start: s.start + offset, end: s.end + offset }))),
					onGap: (g) => failed.push({ start: g.start + offset, end: g.end + offset }),
					// A pass that sends nothing reports nothing when a second pass can follow it (the first
					// one of a stretch that does not begin the recording): every chunk judged silent counts
					// as done at once, and the stretch would read 100% for as long as the pass that really
					// asks Whisper then takes. A first pass that does send something reports from its first
					// chunk with speech on (`sent` is counted before the chunk is queued), and to its end.
					onProgress: (p) => {
						if (withHistory || from === 0 || sent > 0) deps.onStretchProgress?.(index, gaps.length, Math.min(p.transcribedSec, (to - from) / rate), (to - from) / rate);
					},
				},
				{ sampleRate: rate },
			);
			// Stopped: the chunks still waiting are dropped, and the pipeline does not ask twice for the one in flight.
			const onAbort = (): void => pipeline.stop();
			signal?.addEventListener("abort", onAbort);
			if (signal?.aborted) pipeline.stop();
			const chunker = new Chunker({ ...deps.chunker, sampleRate: rate });
			if (withHistory) chunker.prime(pcm.subarray(Math.max(0, from - HISTORY_SEC * rate), from));
			const enqueue = (chunk: AudioChunk): void => {
				if (!chunk.silent) sent++;
				pipeline.enqueue(inPlace(chunk, pcm, rate, from));
			};
			// 100 ms frames, so chunks end at pauses exactly as they do for the microphone.
			const frame = Math.max(1, Math.round(rate / 10));
			for (let i = from; i < to; i += frame) {
				for (const chunk of chunker.push(pcm.subarray(i, Math.min(to, i + frame)))) enqueue(chunk);
			}
			const last = chunker.flush();
			if (last) enqueue(last);
			await pipeline.drain();
			signal?.removeEventListener("abort", onAbort);
			return { segments, failed, sent, asked, doneSec: pipeline.progress.transcribedSec };
		};
		let run = await transcribeStretch(false);
		// Stopped in the middle of this stretch (a whole lecture can be one stretch): what was
		// transcribed up to here is kept, and a line says from where on the rest is still missing.
		// Only when something was really asked of Whisper: audio that was merely skipped as silent
		// never removes any part of a line.
		if (signal?.aborted && run.doneSec < (to - from) / rate - 0.05) {
			result.aborted = true;
			// Nothing came back (the service went away with the first request): the line already says all of it.
			const nothingNew = run.segments.length === 0 && run.failed.length > 0;
			if (run.asked > 0 && run.doneSec > 0 && !nothingNew) {
				const fill: GapFill = { line: gap.text, audio: gap.audio, text: renderTranscript(run.segments, { gaps: [...run.failed, { start: offset + run.doneSec, end: gap.end }], markQuestions: deps.markQuestions }) };
				result.fills.push(fill);
				await deps.onFill?.(fill);
			}
			break;
		}
		// Nothing was sent: every chunk was under the silence level. The live recording did send this
		// stretch (or there would be no line), and it judged a quiet voice against the 20 seconds
		// before it, which the stretch on its own does not have. So it is judged once more with them.
		if (run.sent === 0 && from > 0) {
			run = await transcribeStretch(true);
			// Stopped during this second pass: `sent` already counts chunks that were dropped unsent,
			// so a fill made now would take the line away with nothing to mark what was not reached.
			// The line stays as it is, and the stretch is done again on a later run.
			if (signal?.aborted && run.doneSec < (to - from) / rate - 0.05) {
				result.aborted = true;
				break;
			}
		}
		if (run.sent === 0 && nothingMissing) {
			await takeAway();
			continue;
		}
		if (run.sent === 0) {
			// Still nothing to send. A line is only ever removed for text written in its place or for
			// audio that was sent and came back empty, never for audio that was not sent: it stays.
			result.unsent++;
			if (gap.end === Infinity) result.nothingMore = (result.nothingMore ?? 0) + 1;
			continue;
		}
		const fill: GapFill = { line: gap.text, audio: gap.audio, text: renderTranscript(run.segments, { gaps: rest ? [...run.failed, rest] : run.failed, markQuestions: deps.markQuestions }) };
		result.fills.push(fill);
		if (run.failed.length > 0) result.failedAgain++;
		else if (rest) result.shortAudio++;
		else result.filled++;
		await deps.onFill?.(fill);
	}
	return result;
}

/** Seconds of the recording before a stretch that its level is judged against, as while recording (the chunker's own window). */
const HISTORY_SEC = 20;
/** A recording that ends this many seconds or more before the end of a line does not hold the end of that stretch. */
const SHORT_AUDIO_SEC = 2;

/** One sentence for the notice after `fillGaps`. */
export function gapFillSummary(r: GapFillResult): string {
	if (r.found === 0) return "This transcript has no parts marked as not transcribed.";
	const parts: string[] = [];
	const n = (count: number): string => `${count} part${count === 1 ? "" : "s"}`;
	if (r.filled > 0) parts.push(`${n(r.filled)} transcribed from the recording`);
	if (r.failedAgain > 0) parts.push(`${n(r.failedAgain)} failed again and ${r.failedAgain === 1 ? "is" : "are"} still marked`);
	if (r.shortAudio > 0) parts.push(`${n(r.shortAudio)} transcribed as far as the recording goes, the rest ${r.shortAudio === 1 ? "is" : "are"} still marked (the recording ends before the part does)`);
	if (r.noAudio > 0) parts.push(`${n(r.noAudio)} left as ${r.noAudio === 1 ? "it is" : "they are"} (the recording is missing, cannot be read, or ends before)`);
	if (r.unsent > 0) parts.push(`${n(r.unsent)} left as ${r.unsent === 1 ? "it is" : "they are"} (the recording is too quiet there to tell speech from silence, so nothing was sent; delete the line if nothing was said)`);
	return `Missing parts: ${parts.join("; ")}.`;
}

/**
 * Puts the fills into a section (read again just before writing, so edits made in the meantime
 * are kept): each "not transcribed" line that is still there as it was is replaced by its text.
 * Two recordings in one note can each have a line with the same range, and not every line gets a
 * fill (a recording that cannot be read gives none): a fill goes to the line that reads the same
 * and stands under the same recording, never to the first line that merely reads the same, or the
 * words of one recording would be written into the transcript of the other.
 */
export function applyGapFills(section: string, fills: GapFill[]): string {
	const waiting = fills.map((f) => ({ key: f.line.trim(), audio: f.audio, text: f.text }));
	const audioOfLine = new Map(findGaps(section).map((g) => [g.line, g.audio]));
	const out: string[] = [];
	section.split("\n").forEach((raw, index) => {
		const audio = audioOfLine.get(index);
		const key = raw.trim();
		// Only a "not transcribed" line is ever replaced; fills are used in order.
		const at = audio === undefined ? -1 : waiting.findIndex((f) => f.key === key && (f.audio === undefined || f.audio === audio));
		const fill = at < 0 ? undefined : waiting.splice(at, 1)[0];
		if (!fill) out.push(raw);
		else if (fill.text) out.push(fill.text);
	});
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
