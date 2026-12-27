// Which recording a time in a lecture note refers to, for the API's `play(path, seconds)`.
//
// A note can hold several recordings: recording into a note that already has a transcript (the
// lecture recorded in parts, or a second session on the same day) adds the new recording's embed
// to the Transcript section and its paragraphs below it. Every recording's timestamps start at
// 0:00, and no offset between them is stored anywhere, so a time does not say by itself which
// recording it is in. The rule, in this order:
//   0. A `part` given with the time (a `search()` hit's `part`, in a note with several
//      recordings) names the recording: the n-th one with paragraphs, 0 for the first. Nothing
//      plays when that recording was not kept or its file is gone. A `part` the note does not
//      have (it was edited since) is ignored.
//   1. Only recordings whose file exists can play.
//   2. The recording with a paragraph (or "not transcribed" line) at exactly that second, the
//      first one in the note when several have one. A time taken from the transcript, as
//      `search()` and `transcript()` give it and as a chat answer cites it, is such a time. When
//      only a recording that was not kept, or whose file is gone, has a paragraph there, nothing
//      plays: another recording at that second would be another passage.
//   3. Else the first recording whose transcript reaches that time (its last paragraph starts at
//      most 90 seconds before it); nothing plays when that one was not kept or is gone.
//   4. Else the playable recording with the longest transcript (the time is then cut to its
//      length), else the first playable one.
// Paragraphs belong to the recording embedded above them, as for "Transcribe the missing parts"
// (`findGaps`); paragraphs above the first embed belong to the note's `audio:` frontmatter (the
// plugin layer passes the note's own recording when there is none, and only when the section
// embeds no recording: paragraphs above an embed are not that embed's recording).
// Pure functions: the plugin layer resolves the links.

import { markOfLine, parseTimestamp, parseTranscript, type TranscriptMark } from "./transcript";

const AUDIO_EXT = /\.(?:webm|ogg|oga|opus|m4a|mp3|wav|flac|aac|mp4|m4v|mov|mkv|3gp)$/i;
/** Seconds after a recording's last paragraph start that still count as within its transcript (a paragraph is up to ~700 characters). */
export const PART_TAIL_SEC = 90;

export interface RecordingPart {
	/** Link text of the recording (a name or a path), null for paragraphs of a recording that was not kept. */
	audio: string | null;
	/** Seconds of its paragraphs and "not transcribed" lines, in the order they stand. */
	times: number[];
}

/** The link text in a frontmatter `audio:` value (`"[[name.webm]]"`, `[[name|label]]` or a plain path), else null. */
export function audioLinkOfFrontmatter(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const link = value.trim().replace(/^\[\[|\]\]$/g, "").split("|")[0]?.split("#")[0]?.trim();
	return link ? link : null;
}

/**
 * The recordings of a Transcript section, in the order they stand, each with the times of its
 * paragraphs. `initial` is the recording that paragraphs above the first embed belong to (the
 * note's frontmatter `audio:`). As in `findGaps`, a time earlier than the one before it under the
 * same embed starts a recording that was not kept (audio null); mark lines are not looked at.
 */
export function recordingParts(section: string, initial: string | null = null): RecordingPart[] {
	return walkParts(section, initial).map(({ audio, times }) => ({ audio, times }));
}

/** `recordingParts`, each part also with the lines (indexes into `section.split("\n")`) its times stand on. */
function walkParts(section: string, initial: string | null): (RecordingPart & { lines: number[] })[] {
	const parts: (RecordingPart & { lines: number[] })[] = [];
	let current: RecordingPart & { lines: number[] } = { audio: initial, times: [], lines: [] };
	let last = -1;
	const close = (): void => {
		if (current.audio !== null || current.times.length > 0) parts.push(current);
	};
	section.split("\n").forEach((raw, index) => {
		const line = raw.trim();
		const embed = /^!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(line);
		if (embed) {
			const link = (embed[1] ?? "").trim();
			if (AUDIO_EXT.test(link)) {
				close();
				current = { audio: link, times: [], lines: [] };
				last = -1;
			}
			return;
		}
		const marker = /^\*\*\[([\d:]+)\]\*\*/.exec(line);
		const at = marker && markOfLine(line) === null ? parseTimestamp(marker[1] ?? "") : null;
		if (at === null) return;
		if (at < last) {
			close();
			current = { audio: null, times: [], lines: [] };
		}
		current.times.push(at);
		current.lines.push(index);
		last = at;
	});
	close();
	return parts;
}

/**
 * A Transcript section without this recording's embed and what was heard in it, for a recording that
 * is transcribed again. The marks and typed notes that stood in it are given back; a recording
 * without an embed that follows it (its times start again) stays.
 */
export function withoutRecording(section: string, link: string): { rest: string; marks: TranscriptMark[] } {
	const lines = section.split("\n");
	const from = lines.findIndex((l) => l.trim() === `![[${link}]]`);
	if (from < 0) return { rest: section, marks: [] };
	const starts = walkParts(section, null).map((p) => p.lines[0] ?? -1);
	const next = lines.findIndex((l, i) => i > from && (AUDIO_EXT.test(/^!\[\[([^\]|#]+)/.exec(l.trim())?.[1]?.trim() ?? "") || (starts.includes(i) && lines.slice(from, i).some((_, n) => starts.includes(from + n)))));
	const to = next < 0 ? lines.length : next;
	const marks = parseTranscript(lines.slice(from, to).join("\n")).flatMap((p): TranscriptMark[] => (p.mark ? [{ at: p.start, kind: p.mark, ...(p.mark === "note" ? { text: p.text } : {}) }] : []));
	// What was written or put between the paragraphs by hand stays too, also a mark with words after it.
	const own = lines.slice(from + 1, to).filter((l) => !/^\*\*\[[\d:]+\]\*\*/.test(l.trim()) || (markOfLine(l) === null && /^\*\*\[[\d:]+\]\*\*\s*(?:⭐|❓|✏)/u.test(l.trim())));
	return { rest: [...lines.slice(0, from), ...own, ...lines.slice(to)].join("\n").replace(/\n{3,}/g, "\n\n").trim(), marks };
}

/**
 * Which recording each line with a time belongs to, for `search()` hits (their `part`): the line's
 * index in `section.split("\n")` (as `parseTranscript` counts lines) → the number of its recording
 * among the recordings that have paragraphs, 0 for the first. The frontmatter does not change this
 * number, so it is the `part` that `choosePart` reads. Null when the section holds one such
 * recording or none: then a time cannot mean two recordings.
 */
export function partsOfLines(section: string): Map<number, number> | null {
	const withTimes = walkParts(section, null).filter((p) => p.times.length > 0);
	if (withTimes.length < 2) return null;
	const out = new Map<number, number>();
	withTimes.forEach((p, part) => {
		for (const line of p.lines) out.set(line, part);
	});
	return out;
}

/**
 * The link text of the recording `seconds` refers to (see the rule at the top), or null when there
 * is nothing to play for it: no recording that exists, or the time (or `part`) is that of a
 * recording that was not kept or whose file is gone.
 */
export function choosePart(parts: RecordingPart[], seconds: number, exists: (link: string) => boolean, part?: number): string | null {
	const playable = (p: RecordingPart): p is RecordingPart & { audio: string } => p.audio !== null && exists(p.audio);
	if (typeof part === "number" && Number.isInteger(part) && part >= 0) {
		const named = parts.filter((p) => p.times.length > 0)[part];
		if (named) return playable(named) ? named.audio : null;
	}
	const at = Math.floor(Number.isFinite(seconds) ? Math.max(0, seconds) : 0);
	const exact = parts.find((p) => playable(p) && p.times.includes(at));
	if (exact?.audio) return exact.audio;
	// Only a recording that cannot be played has a paragraph at that second: the time is its.
	if (parts.some((p) => p.times.includes(at))) return null;
	const end = (p: RecordingPart): number => (p.times.length > 0 ? Math.max(...p.times) : -Infinity);
	const reaches = parts.find((p) => p.times.length > 0 && at <= end(p) + PART_TAIL_SEC);
	if (reaches) return playable(reaches) ? reaches.audio : null;
	const usable = parts.filter(playable);
	const first = usable[0];
	if (!first) return null;
	const longest = usable.reduce((best, p) => (end(p) > end(best) ? p : best), first);
	return longest.audio;
}

/**
 * Whether the session's status (`LectureSession.status`) is a recording that captures sound now or
 * may again at once: recording or paused. Then the API's `play()` plays nothing (it resolves
 * false): the floating player's sound would go into the recording, straight in when the recording
 * is of the computer's audio, through the speakers and the microphone otherwise. A file being
 * transcribed (also one from the recording inbox) captures nothing and is not counted.
 */
export function captureRunning(status: string): boolean {
	return status === "recording" || status === "paused";
}

/**
 * Whether the floating player must be paused at this change of the session's status: a recording
 * has just started capturing sound (Record, or Resume after Pause). Something that was playing
 * would be recorded otherwise. The student may start the player again by hand afterwards.
 */
export function captureBegins(before: string, now: string): boolean {
	return now === "recording" && before !== "recording";
}
