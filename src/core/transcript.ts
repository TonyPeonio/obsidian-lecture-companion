// Transcript markdown beyond the basic `**[m:ss]** text` paragraphs: timestamps that can be
// clicked, marks the student set while recording (⭐ important, ❓ confusing, ✏ a note they
// typed), questions from class (`**Q:**`), and parsing the section back into paragraphs. Pure
// string functions.

import type { TranscriptSegment } from "./audio/pipeline";
import { formatTimestamp, stripFrontmatter } from "./notes";

// ------------------------------------------------------------------ timestamps

/** `m:ss`, `mm:ss` or `h:mm:ss` → seconds; null when it is not a time. */
export function parseTimestamp(text: string): number | null {
	const m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
	if (!m) return null;
	const a = Number(m[1]);
	const b = Number(m[2]);
	const c = m[3] === undefined ? null : Number(m[3]);
	if (b >= 60 || (c !== null && c >= 60)) return null;
	return c === null ? a * 60 + b : a * 3600 + b * 60 + c;
}

export interface TimestampMatch {
	/** Offset of the `[` in the text. */
	from: number;
	/** Offset just after the `]`. */
	to: number;
	seconds: number;
}

/**
 * `[m:ss]` / `[mm:ss]` / `[h:mm:ss]` in a line of text: transcript markers (inside `**…**`)
 * and summary citations. Wikilinks (`[[…]]`), markdown links (`[0:12](…)`) and checkboxes are
 * not timestamps.
 */
export function findTimestamps(text: string): TimestampMatch[] {
	const out: TimestampMatch[] = [];
	const re = /\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		const from = m.index;
		const to = from + m[0].length;
		if (text[from - 1] === "[" || text[to] === "]" || text[to] === "(") continue;
		const seconds = parseTimestamp(m[1] ?? "");
		if (seconds !== null) out.push({ from, to, seconds });
	}
	return out;
}

const AUDIO_EXT = /\.(?:webm|ogg|oga|opus|m4a|mp3|wav|flac|aac|mp4|m4v|mov|mkv|3gp)$/i;

/** Whether a link names a recording (and not a picture, a PDF, a note). */
export function isRecordingName(link: string): boolean {
	return AUDIO_EXT.test(link);
}

/** The note's recording: frontmatter `audio:` (a wikilink or a path), else the first audio embed. Returns the link text (name or path). */
export function audioLinkOfNote(markdown: string): string | null {
	const fm = /^---\n([\s\S]*?)\n---/.exec(markdown)?.[1] ?? "";
	const fromFm = /^audio:\s*"?(?:\[\[)?([^\]"|\n]+?)(?:\|[^\]]*)?(?:\]\])?"?\s*$/m.exec(fm)?.[1]?.trim();
	if (fromFm) return fromFm;
	for (const m of stripFrontmatter(markdown).matchAll(/!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
		const link = (m[1] ?? "").trim();
		if (AUDIO_EXT.test(link)) return link;
	}
	return null;
}

// ----------------------------------------------------------------------- marks

/** "note": a line the student typed while recording (see `cleanTypedNote`); its words are in `text`. */
export type MarkKind = "important" | "confusing" | "note";

export interface TranscriptMark {
	/** Seconds into the recording when the student pressed the button (a typed note: when they began to type it). */
	at: number;
	kind: MarkKind;
	/** The words of a typed note (kind "note"), as `cleanTypedNote` leaves them; a ⭐/❓ mark has none. */
	text?: string;
}

export const MARK_LABELS: Record<MarkKind, string> = {
	important: "⭐ Important",
	confusing: "❓ Confusing",
	note: "✏",
};

export function markLine(mark: TranscriptMark): string {
	if (mark.kind === "note") return `${timeMarker(mark.at)} ${MARK_LABELS.note} ${cleanTypedNote(mark.text ?? "")}`.trimEnd();
	return `**[${formatTimestamp(mark.at)}]** ${MARK_LABELS[mark.kind]}`;
}

/** The mark kind of a transcript line written by `markLine`, else null. A typed note's line is "note". */
export function markOfLine(line: string): MarkKind | null {
	const m = /^\*\*\[[\d:]+\]\*\*\s+(⭐ Important|❓ Confusing)\s*$/u.exec(line.trim());
	if (!m) return typedNoteOfLine(line) ? "note" : null;
	return m[1]?.startsWith("⭐") ? "important" : "confusing";
}

// ----------------------------------------------------------------- typed notes

/** `**[23:10]**`: the marker a transcript line starts with, and what "Insert the current recording time" writes. */
export function timeMarker(seconds: number): string {
	return `**[${formatTimestamp(seconds)}]**`;
}

/**
 * A typed note is one line; longer text is cut here. Counted as a text box counts its `maxlength`
 * (an emoji is two), so the panel's box and this agree, and a note is always shorter than the
 * smallest part a long transcript is read in (`MIN_PART_CHARS`): it is never cut in two there.
 */
export const TYPED_NOTE_MAX_CHARS = 500;

/**
 * What the student typed, made safe to stand on one transcript line: line breaks, tabs and other
 * control characters become spaces, runs of spaces become one, and the text is cut at
 * `TYPED_NOTE_MAX_CHARS`. `%%` and `$$` are written with a space between them: left as they are
 * they open an Obsidian comment or a formula that runs on over the paragraphs below, and the rest
 * of the note would not be shown. Everything else stays as typed, `**`, `[`, `]` and times like
 * `[12:30]` included: the line is known by its beginning, and all that follows the ✏ is the note.
 * "" when nothing is left to write.
 */
export function cleanTypedNote(raw: string): string {
	let text = raw.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
	text = text.replace(/%(?=%)/g, "% ").replace(/\$(?=\$)/g, "$ ");
	if (text.length > TYPED_NOTE_MAX_CHARS) {
		// Whole characters only: an emoji is two units of length, and half of one is not written.
		let cut = "";
		for (const char of text) {
			if (cut.length + char.length > TYPED_NOTE_MAX_CHARS) break;
			cut += char;
		}
		text = cut.trimEnd();
	}
	// Only characters that are not seen (zero-width, direction marks): there is no note.
	return text.replace(/\p{Cf}/gu, "").trim() ? text : "";
}

export interface TypedNote {
	/** Seconds into the recording. */
	at: number;
	text: string;
}

/**
 * The time and the words of a typed note's line (`**[23:10]** ✏ this proof is on the exam`), else
 * null. Everything after the ✏ is the note, whatever it holds; a line with nothing after it is
 * not a note.
 */
export function typedNoteOfLine(line: string): TypedNote | null {
	const m = /^\*\*\[([\d:]+)\]\*\*\s+✏\uFE0F?\s*(.*)$/u.exec(line.trim());
	if (!m) return null;
	const at = parseTimestamp(m[1] ?? "");
	const text = (m[2] ?? "").trim();
	return at === null || !text ? null : { at, text };
}

/** The typed notes of a transcript, in the order of their lines. */
export function typedNotesOf(transcript: string): TypedNote[] {
	return transcript.split("\n").flatMap((l) => typedNoteOfLine(l) ?? []);
}

/** True when a transcript holds notes the student typed. */
export function hasTypedNotes(transcript: string): boolean {
	return transcript.split("\n").some((l) => typedNoteOfLine(l) !== null);
}

/**
 * A transcript without the lines the student typed: what was said, for readers that must not take
 * the student's words for the lecturer's. Given back as it is when it holds no typed note.
 */
export function withoutTypedNotes(transcript: string): string {
	if (!hasTypedNotes(transcript)) return transcript;
	return transcript
		.split("\n")
		.filter((l) => typedNoteOfLine(l) === null)
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// ------------------------------------------------------------------------ gaps

/** A stretch of the recording that was not transcribed (the request failed, or the recording was cut off). */
export interface TranscriptGap {
	start: number;
	/** Infinity: up to the end of the recording. */
	end: number;
}

export const GAP_LABEL = "⚠ Not transcribed";

/**
 * `**[12:30]** ⚠ Not transcribed (12:30–12:50)`: a transcript line like any other (its timestamp
 * is clickable and plays the recording there), with the range in whole seconds, widened outwards.
 */
export function gapLine(gap: TranscriptGap): string {
	const start = formatTimestamp(gap.start);
	const end = Number.isFinite(gap.end) ? formatTimestamp(Math.ceil(Math.max(gap.end, gap.start))) : "end";
	return `**[${start}]** ${GAP_LABEL} (${start}–${end})`;
}

/** The range of a line written by `gapLine`, else null. */
export function gapOfLine(line: string): TranscriptGap | null {
	const m = /^\*\*\[([\d:]+)\]\*\*\s+⚠ Not transcribed \(([\d:]+)[–-]([\d:]+|end)\)\s*$/u.exec(line.trim());
	if (!m) return null;
	const start = parseTimestamp(m[2] ?? "");
	const end = m[3] === "end" ? Infinity : parseTimestamp(m[3] ?? "");
	if (start === null || end === null || end < start) return null;
	return { start, end };
}

export interface FoundGap extends TranscriptGap {
	/** Index of the line in the section body. */
	line: number;
	/** The line as written. */
	text: string;
	/** Link text of the recording it belongs to: the nearest audio embed above it (null: none). */
	audio: string | null;
}

/**
 * The "not transcribed" lines of a Transcript section, each with the recording embedded above it.
 * A recording made with "Keep the audio" off has no embed, and written into a note that holds an
 * earlier recording its lines follow that one's with nothing between them. They are told apart by
 * the time: within one recording the paragraphs and the "not transcribed" lines only go forward,
 * so a line whose time is earlier than the one before it starts another recording, one that has no
 * audio (null). ⭐/❓ mark lines are not looked at: a mark set before the first words is written
 * after them. What this cannot see: a second recording whose first line is later than the last
 * line of the first.
 */
export function findGaps(section: string): FoundGap[] {
	const out: FoundGap[] = [];
	let audio: string | null = null;
	/** Time of the last paragraph or "not transcribed" line under the current embed; -1 before the first. */
	let last = -1;
	section.split("\n").forEach((raw, line) => {
		const embed = /^!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(raw.trim());
		if (embed) {
			const link = (embed[1] ?? "").trim();
			if (AUDIO_EXT.test(link)) {
				audio = link;
				last = -1;
			}
			return;
		}
		const marker = /^\*\*\[([\d:]+)\]\*\*/.exec(raw.trim());
		const at = marker && markOfLine(raw) === null ? parseTimestamp(marker[1] ?? "") : null;
		if (at !== null) {
			if (at < last) audio = null;
			last = at;
		}
		const gap = gapOfLine(raw);
		if (gap) out.push({ ...gap, line, text: raw, audio });
	});
	return out;
}

/** True when a transcript holds "not transcribed" lines. */
export function hasGaps(transcript: string): boolean {
	return transcript.split("\n").some((l) => gapOfLine(l) !== null);
}

// ------------------------------------------------------------------ paragraphs

export interface Paragraph {
	start: number;
	end: number;
	text: string;
	/** Seconds of silence before it (Infinity for the first). */
	gapBefore: number;
}

/** Same grouping as `transcriptToMarkdown`: a new paragraph after a pause of `gapSec` or at ~`maxChars`. */
export function groupParagraphs(segments: TranscriptSegment[], gapSec = 2.5, maxChars = 700): Paragraph[] {
	const out: Paragraph[] = [];
	let current: Paragraph | null = null;
	for (const seg of segments) {
		const text = seg.text.trim();
		if (!text) continue;
		const gap: number = current ? seg.start - current.end : Infinity;
		if (!current || gap > gapSec || current.text.length + text.length > maxChars) {
			if (current) out.push(current);
			current = { start: seg.start, end: seg.end, text, gapBefore: gap };
		} else {
			current.text += (!/\s$/.test(current.text) && !/^[,.;:!?)]/.test(text) ? " " : "") + text;
			current.end = seg.end;
		}
	}
	if (current) out.push(current);
	return out;
}

/** Things the lecturer says to the room that end in "?" but are not questions from class. */
const RHETORICAL = /^(?:(?:so|and|okay|ok|alright|all right|now|well)[,\s]+)*(?:any (?:more |other |further )?questions|questions|(?:does|did) (?:that|this|it|everyone|everybody|anyone|anybody) (?:make sense|get (?:it|that))|(?:is|was) (?:that|this|everyone|everybody) (?:clear|okay|ok|good|with me)|(?:are )?(?:we|you|y'all) (?:all )?(?:good|okay|ok|with me|following)|who knows|anyone|anybody|everyone|everybody|what else)\b/i;

/**
 * Conservative "someone in the room asked a question" test: a short paragraph (3–45 words)
 * that ends in "?", started after a real pause (so it is its own turn, not the middle of the
 * lecturer's monologue), is not a stock check-in ("Any questions?", "Does that make sense?"),
 * and is followed by another paragraph (the answer). Speakers are not identified: a question the
 * lecturer puts to the class can be marked too.
 */
export function isQuestionTurn(p: Paragraph, next: Paragraph | undefined, gapSec = 2.5): boolean {
	const text = p.text.trim();
	if (!next || !text.endsWith("?")) return false;
	if (p.gapBefore !== Infinity && p.gapBefore <= gapSec) return false;
	const words = text.split(/\s+/).length;
	if (words < 3 || words > 45) return false;
	if (RHETORICAL.test(text)) return false;
	return true;
}

export const QUESTION_PREFIX = "**Q:**";

export interface RenderOptions {
	marks?: TranscriptMark[];
	/** Stretches that were not transcribed; each becomes a line where the text is missing. */
	gaps?: TranscriptGap[];
	/** Prefix questions from class with `**Q:**` (see `isQuestionTurn`). */
	markQuestions?: boolean;
	gapSec?: number;
	maxChars?: number;
}

/**
 * Transcript markdown with marks and questions: paragraphs as `**[m:ss]** text`, a question
 * from class as `**[m:ss]** **Q:** text`, and each mark on its own line after the paragraph
 * that was being spoken when it was set (`**[m:ss]** ⭐ Important`). A stretch that was not
 * transcribed is a line of its own where its text would have been (`**[m:ss]** ⚠ Not transcribed
 * (m:ss–m:ss)`); stretches with no paragraph between them are one line.
 */
export function renderTranscript(segments: TranscriptSegment[], opts: RenderOptions = {}): string {
	const gapSec = opts.gapSec ?? 2.5;
	const paragraphs = groupParagraphs(segments, gapSec, opts.maxChars ?? 700);
	const marks = [...(opts.marks ?? [])].sort((a, b) => a.at - b.at);
	// `at` is the paragraph's start, or the mark's time; `para` tells them apart.
	const blocks: { text: string; at: number; para: boolean }[] = [];
	let mi = 0;
	const pushMark = (mark: TranscriptMark | undefined): void => {
		// A typed note with nothing in it is not written.
		if (mark && (mark.kind !== "note" || cleanTypedNote(mark.text ?? ""))) blocks.push({ text: markLine(mark), at: mark.at, para: false });
	};
	paragraphs.forEach((p, i) => {
		// Marks set before this paragraph started belong after the previous one.
		while (mi < marks.length && (marks[mi]?.at ?? 0) < p.start && blocks.length > 0) pushMark(marks[mi++]);
		const q = opts.markQuestions && isQuestionTurn(p, paragraphs[i + 1], gapSec);
		blocks.push({ text: `**[${formatTimestamp(p.start)}]** ${q ? `${QUESTION_PREFIX} ` : ""}${p.text}`, at: p.start, para: true });
	});
	while (mi < marks.length) pushMark(marks[mi++]);

	// Each gap goes in front of the first paragraph that starts after it began; gaps that land in
	// the same place (ten chunks in a row failed while the server was down) are one line.
	const merged = new Map<number, TranscriptGap>();
	for (const gap of [...(opts.gaps ?? [])].sort((a, b) => a.start - b.start)) {
		let at = blocks.findIndex((b) => b.para && b.at >= gap.start);
		if (at < 0) {
			at = blocks.length;
			while (at > 0 && blocks[at - 1]?.para === false && (blocks[at - 1]?.at ?? 0) >= gap.start) at--;
		}
		const have = merged.get(at);
		if (have) have.end = Math.max(have.end, gap.end);
		else merged.set(at, { start: gap.start, end: gap.end });
	}
	const out: string[] = [];
	for (let i = 0; i <= blocks.length; i++) {
		const gap = merged.get(i);
		if (gap) out.push(gapLine(gap));
		const block = blocks[i];
		if (block) out.push(block.text);
	}
	return out.join("\n\n");
}

/** A slide link added by transcript ↔ slide alignment at the end of a paragraph. */
export const SLIDE_LINK_TAIL = / · \[\[[^\]|]+\|slide \d+\]\]$/;

export interface ParsedParagraph {
	start: number;
	text: string;
	/** Set on mark lines (`⭐ Important`, `❓ Confusing`) and on a note the student typed (`✏ …`, "note": `text` is what they typed). */
	mark?: MarkKind;
	/** The paragraph was marked as a question from class. */
	question?: boolean;
	/** Set on "not transcribed" lines (see `gapLine`): the stretch that is missing. */
	gap?: TranscriptGap;
	/** Index of the line in the section body. */
	line: number;
}

/**
 * Paragraphs of a Transcript section: every line starting with `**[m:ss]**`, with the marker,
 * the `**Q:**` prefix and an alignment slide link removed from `text`. Lines that continue a
 * paragraph (no marker) are joined to it; embeds and placeholders are skipped.
 */
export function parseTranscript(section: string): ParsedParagraph[] {
	const out: ParsedParagraph[] = [];
	section.split("\n").forEach((raw, line) => {
		const t = raw.trim();
		if (!t || /^!\[\[[^\]]*\]\]$/.test(t) || /^_[^_]*_$/.test(t)) return;
		const m = /^\*\*\[([\d:]+)\]\*\*\s*(.*)$/.exec(t);
		const seconds = m ? parseTimestamp(m[1] ?? "") : null;
		if (!m || seconds === null) {
			const last = out[out.length - 1];
			if (last && !last.mark && !last.gap && !t.startsWith("#")) last.text = `${last.text} ${t.replace(SLIDE_LINK_TAIL, "")}`.trim();
			return;
		}
		const gap = gapOfLine(t);
		if (gap) {
			out.push({ start: seconds, text: (m[2] ?? "").trim(), gap, line });
			return;
		}
		// Before anything is taken off the line: a typed note is the student's words as they stand.
		const typed = typedNoteOfLine(t);
		if (typed) {
			out.push({ start: seconds, text: typed.text, mark: "note", line });
			return;
		}
		const mark = markOfLine(t);
		if (mark) {
			out.push({ start: seconds, text: MARK_LABELS[mark], mark, line });
			return;
		}
		let text = (m[2] ?? "").replace(SLIDE_LINK_TAIL, "");
		const question = text.startsWith(QUESTION_PREFIX);
		if (question) text = text.slice(QUESTION_PREFIX.length).trim();
		out.push({ start: seconds, text, ...(question ? { question } : {}), line });
	});
	return out;
}

/** True when a transcript holds student marks (⭐, ❓, or a typed note). */
export function hasMarks(transcript: string): boolean {
	return transcript.split("\n").some((l) => markOfLine(l) !== null);
}

/** True when a transcript holds ⭐ Important or ❓ Confusing marks (typed notes are not counted: see `hasTypedNotes`). */
export function hasButtonMarks(transcript: string): boolean {
	return transcript.split("\n").some((l) => {
		const kind = markOfLine(l);
		return kind !== null && kind !== "note";
	});
}

/** True when a transcript holds `**Q:**` questions from class. */
export function hasQuestions(transcript: string): boolean {
	return /^\*\*\[[\d:]+\]\*\*\s+\*\*Q:\*\*/m.test(transcript);
}

/** Plain text of the last `minutes` of a live transcript (segments on the recording timeline). */
export function recentText(segments: TranscriptSegment[], nowSec: number, minutes: number): string {
	const since = nowSec - minutes * 60;
	return segments
		.filter((s) => s.end >= since)
		.map((s) => s.text.trim())
		.filter(Boolean)
		.join(" ");
}
