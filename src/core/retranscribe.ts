// "Transcribe the missing parts again": every "not transcribed" line of a transcript is replaced
// by the transcript of that stretch of the saved recording. Pure: decoding the audio file and the
// request to Whisper are injected; the chunker and the pipeline are the ones a live recording uses.

import { Chunker, type AudioChunk, type ChunkerOptions } from "./audio/chunker";
import { TranscriptionPipeline, type TranscribeFn, type TranscriptSegment } from "./audio/pipeline";
import { findGaps, renderTranscript, type TranscriptGap } from "./transcript";

export interface GapFillDeps {
	/** The recording an embed names as mono PCM at `sampleRate`; null when it cannot be found or decoded. */
	loadAudio(link: string): Promise<Float32Array | null>;
	transcribe: TranscribeFn;
	sampleRate: number;
	chunker?: Partial<ChunkerOptions>;
	markQuestions?: boolean;
	/** Called before each gap: its index and how many there are. */
	onProgress?(index: number, total: number): void;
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
	/** Lines replaced by their transcript (or removed: the audio was sent and Whisper found nothing said there). */
	filled: number;
	/** Lines where a request failed again; what did work is written, the rest stays marked. */
	failedAgain: number;
	/**
	 * Lines left alone because their recording is missing, cannot be decoded, or ends before them
	 * (also a "from here to the end" line that begins where the recording has already ended).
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
	fills: GapFill[];
}

/** Transcribes the stretches a Transcript section marks as not transcribed. Does not change the section: see `applyGapFills`. */
export async function fillGaps(section: string, deps: GapFillDeps): Promise<GapFillResult> {
	const gaps = findGaps(section);
	const result: GapFillResult = { found: gaps.length, filled: 0, failedAgain: 0, noAudio: 0, shortAudio: 0, unsent: 0, fills: [] };
	const audio = new Map<string, Float32Array | null>();
	const rate = deps.sampleRate;
	for (const [index, gap] of gaps.entries()) {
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
		if (from >= to) {
			// The recording does not reach the line: that audio is not there. This holds for "from
			// here to the end" too. The file is shorter than the transcript only when its last slices
			// were never written, and then the lecture went on where the file stops: the line is the
			// only thing that says so, and nothing was heard that could take its place. It stays.
			result.noAudio++;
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
		const transcribeStretch = async (withHistory: boolean): Promise<{ segments: TranscriptSegment[]; failed: TranscriptGap[]; sent: number }> => {
			const segments: TranscriptSegment[] = [];
			const failed: TranscriptGap[] = [];
			let sent = 0;
			const pipeline = new TranscriptionPipeline(
				deps.transcribe,
				{
					onSegments: (segs) => segments.push(...segs.map((s) => ({ ...s, start: s.start + offset, end: s.end + offset }))),
					onGap: (g) => failed.push({ start: g.start + offset, end: g.end + offset }),
				},
				{ sampleRate: rate },
			);
			const chunker = new Chunker({ ...deps.chunker, sampleRate: rate });
			if (withHistory) chunker.prime(pcm.subarray(Math.max(0, from - HISTORY_SEC * rate), from));
			const enqueue = (chunk: AudioChunk): void => {
				if (!chunk.silent) sent++;
				pipeline.enqueue(chunk);
			};
			// 100 ms frames, so chunks end at pauses exactly as they do for the microphone.
			const frame = Math.max(1, Math.round(rate / 10));
			for (let i = from; i < to; i += frame) {
				for (const chunk of chunker.push(pcm.subarray(i, Math.min(to, i + frame)))) enqueue(chunk);
			}
			const last = chunker.flush();
			if (last) enqueue(last);
			await pipeline.drain();
			return { segments, failed, sent };
		};
		let run = await transcribeStretch(false);
		// Nothing was sent: every chunk was under the silence level. The live recording did send this
		// stretch (or there would be no line), and it judged a quiet voice against the 20 seconds
		// before it, which the stretch on its own does not have. So it is judged once more with them.
		if (run.sent === 0 && from > 0) run = await transcribeStretch(true);
		if (run.sent === 0) {
			// Still nothing to send. A line is only ever removed for text written in its place or for
			// audio that was sent and came back empty, never for audio that was not sent: it stays.
			result.unsent++;
			continue;
		}
		result.fills.push({ line: gap.text, audio: gap.audio, text: renderTranscript(run.segments, { gaps: rest ? [...run.failed, rest] : run.failed, markQuestions: deps.markQuestions }) });
		if (run.failed.length > 0) result.failedAgain++;
		else if (rest) result.shortAudio++;
		else result.filled++;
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
