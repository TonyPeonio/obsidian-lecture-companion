// A lecture too long for one chat call is summarized in parts: the transcript is split at
// paragraph boundaries into parts that each fit the context budget, every part is turned into
// timestamped notes, and one more call merges the notes. This file holds the arithmetic and the
// string work (budget, split, trimming the notes for the merge, the "left out" note); the
// prompts and the calls are in `summarize.ts`. Pure functions, no I/O.

import { formatTimestamp } from "./notes";
import { hasMarks } from "./transcript";

/** What a token is counted as: fewer characters than in English prose, where it is about four. */
export const CHARS_PER_TOKEN = 3.2;

/** Characters to a token in scripts of which a model knows fewer whole words; counted low, not measured. */
const PER_TOKEN: [RegExp, number][] = [
	[/[\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]|[\ud840-\udbff][\udc00-\udfff]/g, 1.2],
	[/[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/g, 1.5],
	[/[\u0370-\u0dff\u10a0-\u10ff]/g, 2.2],
];

/** Characters to a token in this text: Chinese needs almost a token for each, and a window that counts on 3.2 overflows without a word. */
export function charsPerToken(text: string): number {
	const sample = text.length > 20_000 ? text.slice(0, 10_000) + text.slice(-10_000) : text;
	if (!sample) return CHARS_PER_TOKEN;
	let latin = sample.length;
	let tokens = 0;
	for (const [script, per] of PER_TOKEN) {
		const n = sample.match(script)?.length ?? 0;
		latin -= n;
		tokens += n / per;
	}
	const per = sample.length / (tokens + latin / CHARS_PER_TOKEN);
	// A few Greek letters in a formula change nothing.
	return per > 3 ? CHARS_PER_TOKEN : per;
}

/**
 * Characters of input (slide text plus transcript) one chat call may carry: a token is counted
 * as 3.2 characters, which leaves about a fifth of the window for the system prompt and the
 * answer, and 2500 characters are held back on top of that. Fewer in other scripts, by `text`.
 */
export function contextBudgetChars(numCtx: number, text = ""): number {
	const latin = Math.max(4000, Math.floor(numCtx * CHARS_PER_TOKEN) - 2500);
	return Math.floor((latin * charsPerToken(text)) / CHARS_PER_TOKEN);
}

/** Slide text may take at most this share of the budget of one call. */
export const SLIDE_BUDGET_SHARE = 0.3;

/**
 * A part of a sectioned summary is at most this long (about 50 minutes of speech), also when
 * the context window would take more. Basis and its limit, qwen3.5:9b on the 2.5-hour benchmark
 * transcript: the notes on a part cite the first minutes of each topic in it and little after
 * (two parts of 68,000 characters: nothing cited in the first 44 minutes of the second part,
 * bench/0.3.3-lc-summary-tail.md), and four parts gave about twice the supported citations of
 * two (117 and 132 against 64 and 61). That transcript repeats the same four-minute lectures,
 * so noting each topic once per part gives the same picture: also with parts of 34,000
 * characters the first one is cited only up to 3:10 of its 37 minutes. Whether shorter parts are
 * covered more evenly on a real lecture is not measured; the cap costs more calls.
 */
export const PART_TARGET_CHARS = 45000;

/** The same length of speech in this transcript's script. */
export function partTargetChars(text: string): number {
	return Math.floor((PART_TARGET_CHARS * charsPerToken(text)) / CHARS_PER_TOKEN);
}

/** A transcript part is never planned smaller than this, however small the context window is. */
export const MIN_PART_CHARS = 1000;

export interface TranscriptPart {
	text: string;
	/** Times of the first and the last paragraph marker in the part; null when it has no markers. */
	fromSec: number | null;
	toSec: number | null;
}

const MARKER_PREFIX = /^(?:\*\*)?\[\d{1,3}:\d{2}(?::\d{2})?\](?:\*\*)?\s*/;
const LINE_MARKER = /^\s*(?:\*\*)?\[(\d{1,3}):(\d{2})(?::(\d{2}))?\](?:\*\*)?/;

function markerSeconds(line: string): number | null {
	const m = LINE_MARKER.exec(line);
	if (!m) return null;
	const a = Number(m[1]);
	const b = Number(m[2]);
	return m[3] === undefined ? a * 60 + b : a * 3600 + b * 60 + Number(m[3]);
}

/** First and last marker time of a piece of transcript. */
export function timeRange(text: string): { fromSec: number | null; toSec: number | null } {
	let fromSec: number | null = null;
	let toSec: number | null = null;
	for (const line of text.split("\n")) {
		const sec = markerSeconds(line);
		if (sec === null) continue;
		if (fromSec === null) fromSec = sec;
		toSec = sec;
	}
	return { fromSec, toSec };
}

/** "48:12 to 1:36:02", or "" when the part has no markers. Written without brackets so it is never read as a citation. */
export function rangeLabel(part: { fromSec: number | null; toSec: number | null }): string {
	if (part.fromSec === null || part.toSec === null) return "";
	return `${formatTimestamp(part.fromSec)} to ${formatTimestamp(part.toSec)}`;
}

/**
 * Cuts one paragraph that is longer than `maxChars` into pieces that fit, at the last sentence
 * end in the second half of the room, else at the last space, else mid-word. No text is dropped.
 * Every piece starts with the paragraph's `**[m:ss]**` marker, so a note taken from a later
 * piece still cites a timestamp that exists in the transcript.
 */
export function splitLongParagraph(paragraph: string, maxChars: number): string[] {
	if (paragraph.length <= maxChars) return [paragraph];
	const marker = MARKER_PREFIX.exec(paragraph)?.[0] ?? "";
	// A marker that would take half of every piece is not repeated.
	const prefix = marker && marker.length * 2 < maxChars ? `${marker.trimEnd()} ` : "";
	const room = Math.max(1, maxChars - prefix.length);
	let rest = paragraph.slice(marker.length).trim();
	const out: string[] = [];
	while (rest.length > room) {
		let cut = 0;
		for (const m of rest.slice(0, room + 1).matchAll(/[.!?…]["'”’)\]]*(?=\s)/g)) {
			const end = m.index + m[0].length;
			if (end <= room) cut = end;
		}
		if (cut < room / 2) {
			cut = 0;
			for (let i = room; i > 0; i--) {
				if (/\s/.test(rest[i] ?? "")) {
					cut = i;
					break;
				}
			}
		}
		if (cut <= 0) cut = room;
		out.push(prefix + rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) out.push(prefix + rest);
	return out;
}

/** The transcript's paragraphs (blank-line separated), with any block over `maxChars` cut into lines and then sentences. */
function paragraphsWithin(transcript: string, maxChars: number): string[] {
	const out: string[] = [];
	for (const block of transcript.trim().split(/\n\s*\n/)) {
		const p = block.trim();
		if (!p) continue;
		if (p.length <= maxChars) {
			out.push(p);
			continue;
		}
		for (const line of p.split("\n")) {
			const l = line.trim();
			if (l) out.push(...splitLongParagraph(l, maxChars));
		}
	}
	return out;
}

/**
 * Splits a transcript at paragraph boundaries into the fewest parts of at most `maxChars`
 * characters, about equal in size (so a lecture a little over the budget becomes two halves,
 * not one full part and a scrap). Joined with blank lines the parts give the transcript back.
 * A ⭐/❓ mark line stays with the paragraph before it when it fits.
 */
export function splitTranscript(transcript: string, maxChars: number): TranscriptPart[] {
	const max = Math.max(1, Math.floor(maxChars));
	const paragraphs = paragraphsWithin(transcript, max);
	if (paragraphs.length === 0) return [];
	const total = paragraphs.reduce((n, p) => n + p.length, 0) + 2 * (paragraphs.length - 1);
	const target = Math.ceil(total / Math.ceil(total / max));
	const parts: TranscriptPart[] = [];
	let current: string[] = [];
	let length = 0;
	const flush = (): void => {
		if (current.length === 0) return;
		const text = current.join("\n\n");
		parts.push({ text, ...timeRange(text) });
		current = [];
		length = 0;
	};
	for (const p of paragraphs) {
		const added = current.length ? length + 2 + p.length : p.length;
		if (current.length && (added > max || (length >= target && !hasMarks(p)))) flush();
		length = current.length ? length + 2 + p.length : p.length;
		current.push(p);
	}
	flush();
	return parts;
}

/** A list line: "- x", "* x", "+ x", "1. x". */
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;

/** A code fence on a line of its own, with its language when it opens a block. */
const FENCE = /^\s*(?:`{3,}|~{3,})\s*([\w-]*)\s*$/;

/**
 * Some models wrap a markdown answer in a code fence. Joined into the summary, the opening
 * fence (before any heading) would be dropped and the closing one kept, and everything after it
 * in the note would render as code. Returns the text without a fence that wraps all of it; a
 * code block inside the notes stays (an unlabelled outer fence is only taken off when there is
 * no other fence inside, so two separate code blocks at the start and the end are left alone).
 */
export function stripOuterFence(text: string): string {
	const lines = text.trim().split("\n");
	if (lines.length < 3) return text;
	const open = FENCE.exec(lines[0] ?? "");
	const close = FENCE.exec(lines[lines.length - 1] ?? "");
	if (!open || !close || close[1]) return text;
	const inner = lines.slice(1, -1);
	const label = (open[1] ?? "").toLowerCase();
	if (label !== "markdown" && label !== "md" && inner.some((l) => FENCE.test(l))) return text;
	return inner.join("\n").trim();
}

/** What is a point though it has no list mark: a line that ends with a time, or with a question mark. */
const POINT = /(?:\[\d{1,2}:\d{2}(?::\d{2})?\]\s*[.。]?|[?？؟])\s*$/;

/**
 * Gives the points of a section their list marks where the model wrote them as plain lines (gemma4:e4b
 * the review questions of a long lecture; qwen3.5:4b everything about one in German). Deadlines and
 * flashcards are read from lists, and Obsidian shows lines without marks as one block of text. A section
 * with any list in it stays as it is, and so does a line that is no point ("No deadlines were mentioned.").
 */
export function withListMarks(text: string): string {
	return text
		.split(/^(?=[ \t]*#{1,6}\s)/m)
		.map((section) => {
			const [heading = "", ...lines] = section.split("\n");
			if (!/^\s*#{1,6}\s/.test(heading) || /^[\s#]*(?:in one sentence|overview)\b/i.test(heading) || lines.some((l) => BULLET.test(l))) return section;
			return [heading, ...lines.map((l) => (POINT.test(l) && !/^\s*[>|`]/.test(l) ? `- ${l.trim()}` : l))].join("\n");
		})
		.join("");
}

// ------------------------------------------------------------ judging the notes on a part

/** A citation in the form the note view and the citation checker read: [m:ss], [mm:ss] or [h:mm:ss]. */
const CITATION = /\[\d{1,2}:\d{2}(?::\d{2})?\]/;

/** Whether a line of notes carries a citation in the form the plugin reads. */
export function hasCitation(line: string): boolean {
	return CITATION.test(line);
}

const TIME = "\\d{1,3}:\\d{2}(?::\\d{2})?";
/** Words a model puts before the time inside the brackets: "[at 12:40]", "[timestamp: 12:40]", "[t=12:40]". */
const LEAD = "(?:(?:at|around|from|timestamp|time|t)\\s*[:=]?\\s*)?";
/** One or more times in square or full-width brackets: a range, a list, a leading word, minutes over 99. */
const IN_BRACKETS = new RegExp(`[\\[【]\\s*${LEAD}(${TIME}(?:\\s*(?:,|;|-|–|—|to|and|&)\\s*${TIME})*)\\s*[\\]】]`, "gi");
/** A time, or a range of two, in round or curly brackets. */
const IN_PARENS = new RegExp(`[(（{]\\s*${LEAD}(${TIME})(?:\\s*(?:-|–|—|to)\\s*${TIME})?\\s*[)）}]`, "gi");
/** A bare time, or a range of two (the start is taken, as in brackets), that ends a line: "… — 12:40", "… at 12:40.", "… 12:40-13:05" */
const BARE_END = new RegExp(`(?:\\s*[-–—,;]\\s*|\\s+(?:at|@)\\s+|\\s+)(${TIME})(?:\\s*(?:-|–|—|to)\\s*${TIME})?(\\.?)\\s*$`, "i");

function secondsOf(time: string): number {
	const n = time.split(":").map(Number);
	return n.length === 3 ? (n[0] ?? 0) * 3600 + (n[1] ?? 0) * 60 + (n[2] ?? 0) : (n[0] ?? 0) * 60 + (n[1] ?? 0);
}

/**
 * Rewrites timestamps a model wrote in another form into the form the plugin reads, so they are
 * cited instead of lost. Read whatever the time is: several times or a range in one pair of
 * square brackets ("[12:40, 13:05]" becomes "[12:40] [13:05]"; of a range "[12:40-13:05]" the
 * start is kept), a word before the time ("[at 12:40]"), full-width brackets, minutes past 99
 * ("[100:05]" becomes "[1:40:05]"). Read only when the time is a paragraph marker of `partText`,
 * because the same characters can be a clock time or a ratio from the lecture: a time in round or
 * curly brackets ("(12:40)") and a bare time that ends a bullet ("… — 12:40"). A timestamp
 * already in the expected form is left exactly as it is.
 */
export function normalizeCitations(notes: string, partText = ""): string {
	const markers = new Set<number>();
	for (const line of partText.split("\n")) {
		const sec = markerSeconds(line);
		if (sec !== null) markers.add(sec);
	}
	const cite = (time: string): string => `[${formatTimestamp(secondsOf(time))}]`;
	return notes
		.split("\n")
		.map((raw) => {
			let line = raw.replace(IN_BRACKETS, (whole: string, inner: string) => {
				if (/^\[\d{1,2}:\d{2}(?::\d{2})?\]$/.test(whole)) return whole;
				const out: string[] = [];
				let range = false;
				for (const token of inner.split(new RegExp(`(${TIME})`))) {
					if (/^\d+:\d/.test(token)) {
						if (!range) out.push(cite(token));
						range = false;
					} else {
						range = /-|–|—|to/i.test(token);
					}
				}
				return out.join(" ");
			});
			if (markers.size === 0) return line;
			line = line.replace(IN_PARENS, (whole: string, time: string) => (markers.has(secondsOf(time)) ? cite(time) : whole));
			if (BULLET.test(line) && !CITATION.test(line)) {
				const m = BARE_END.exec(line);
				if (m?.[1] && markers.has(secondsOf(m[1]))) line = `${line.slice(0, m.index).trimEnd()} ${cite(m[1])}${m[2] ?? ""}`;
			}
			return line;
		})
		.join("\n");
}

/** How well the notes on a part are cited: its bullets (its lines, when the model wrote no list) and how many carry a timestamp. */
export interface NotesJudgement {
	items: number;
	cited: number;
}

/** How far a line is indented, in characters. */
export const indentOf = (line: string): number => /^\s*/.exec(line)?.[0].length ?? 0;

/**
 * Counts the bullets of a part's notes and those that cite a time. A bullet is a list line that
 * is not indented under another one; the lines indented under it (the rest of a wrapped bullet,
 * bullets nested under it) belong to it, so a timestamp on any of them cites the bullet and a
 * nested bullet without one of its own does not count as uncited: in the summary those lines
 * stay with their bullet (`mergePartNotes`).
 */
export function judgeNotes(notes: string): NotesJudgement {
	const lines = notes.split("\n").filter((l) => l.trim() && !FENCE.test(l));
	const isHeading = (l: string): boolean => /^\s*#{1,6}\s/.test(l);
	if (!lines.some((l) => BULLET.test(l))) {
		const text = lines.filter((l) => !isHeading(l));
		return { items: text.length, cited: text.filter((l) => CITATION.test(l)).length };
	}
	let items = 0;
	let cited = 0;
	/** Indentation of the bullet the next indented lines belong to; -1 when there is none. */
	let top = -1;
	let uncited = false;
	for (const line of lines) {
		if (isHeading(line)) {
			top = -1;
			continue;
		}
		const indent = indentOf(line);
		if (BULLET.test(line) && (top < 0 || indent <= top)) {
			items++;
			top = indent;
			uncited = !CITATION.test(line);
			if (!uncited) cited++;
		} else if (top >= 0 && indent > top) {
			if (uncited && CITATION.test(line)) {
				cited++;
				uncited = false;
			}
		} else {
			top = -1; // a line of prose between the bullets
		}
	}
	return { items, cited };
}

/**
 * Notes are asked for once more when fewer than this share of their bullets carry a timestamp.
 * Basis, qwen3.5:9b on the 2.5-hour benchmark transcript (the eight saved answers of
 * bench/0.3.3-lc-summary-thirds-joined and bench/0.3.3-merged-summary): six cite every bullet,
 * one cites none of 39 (0%), one leaves its 11 definitions uncited (20 of 31, 65%); a limit of
 * three quarters asks again for those two and for none of the six.
 */
export const MIN_CITED_SHARE = 0.75;

/** Whether the notes on a part should be asked for again: nothing came back, or too few of the bullets cite a time. */
export function notesLackCitations(j: NotesJudgement): boolean {
	return j.items === 0 || j.cited < j.items * MIN_CITED_SHARE;
}

/**
 * Of two answers for the same part, the one to keep: an answer with text over an empty one, then
 * the one with more cited bullets, then the one with fewer uncited bullets; the first when they
 * are equal.
 */
export function betterNotes(first: string, second: string): string {
	if (!second.trim()) return first;
	if (!first.trim()) return second;
	const a = judgeNotes(first);
	const b = judgeNotes(second);
	if (b.cited !== a.cited) return b.cited > a.cited ? second : first;
	return b.items - b.cited < a.items - a.cited ? second : first;
}

const wordKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The term a "Terms and definitions" bullet defines, as a key that ignores case, emphasis and
 * punctuation ("**Non-homologous end-joining** — …" and "non-homologous end joining — …" give the
 * same key): the bold text the bullet starts with, else the text before the first dash or colon.
 * null for a bullet that is not written as a definition.
 */
export function termKey(line: string): string | null {
	if (!BULLET.test(line)) return null;
	const text = line.replace(BULLET, "");
	const term = /^\*\*(.+?)\*\*/.exec(text)?.[1] ?? /^(.{1,80}?)\s+[—–-]\s+\S/.exec(text)?.[1] ?? /^([^:]{1,80}?):\s+\S/.exec(text)?.[1];
	return (term && wordKey(term)) || null;
}

const TERMS_SECTION = "Terms and definitions";

/**
 * Joins the notes on all parts into the body of the summary without rewriting anything: under
 * each of `sections`, in that order, the lines every part wrote under that heading, parts in
 * lecture order. A timestamp is therefore exactly what the part's notes cited. Bullets under a
 * heading that is not in `sections`, or before any heading, go under the first section; other
 * text there (an introduction, a closing remark) is dropped. A bullet that repeats an earlier
 * one word for word is left out.
 * A term defined in more than one part (`termKey`: bold or not, any case) comes out once: the
 * first definition in lecture order is kept, where the term was introduced, and the later ones
 * are left out. One exception: when the kept definition cites no time and a later one does, the
 * later one takes its place, so the definition in the summary can be looked up in the transcript.
 * A bullet nested under another one (indented deeper) goes with that bullet, kept or left out,
 * and is not compared with anything.
 * A part whose notes hold no list line and nothing under a known heading (the model answered in
 * prose) is not dropped: its lines go under the first section as they are, or that stretch of
 * the lecture would be missing from the summary without a word.
 * Sections nobody wrote are omitted; "" when there is nothing.
 */
export function mergePartNotes(notes: string[], sections: readonly string[]): string {
	interface Entry {
		text: string;
	}
	const names = new Map(sections.map((s) => [wordKey(s), s]));
	const lines = new Map<string, Entry[]>(sections.map((s) => [s, []]));
	const main = sections[0] ?? "";
	const seen = new Set<string>();
	const terms = new Map<string, { entry: Entry; cited: boolean }>();
	for (const text of notes) {
		let current: string | null = null;
		let keeping = false;
		/** The bullet that indented lines below it continue. */
		let bullet: Entry | null = null;
		/** Indentation of the last bullet that is not nested under another one (kept or left out); -1 when there is none. */
		let top = -1;
		/** What this part adds, as [section, line]; `read` counts its lines taken as notes (kept, or left out as repeats). */
		const own: [string, Entry][] = [];
		const loose: [string, Entry][] = [];
		let read = 0;
		for (const raw of text.split("\n")) {
			const line = raw.trimEnd();
			if (!line.trim()) continue;
			const heading = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
			// "**Key points**" or "Key points:" on a line of its own is a heading too.
			const named = heading ? names.get(wordKey(heading[1] ?? "")) : BULLET.test(line) ? undefined : names.get(wordKey(line));
			if (heading || named) {
				current = named ?? null;
				keeping = false;
				bullet = null;
				top = -1;
				continue;
			}
			loose.push([main, { text: line }]);
			// A bullet nested under another one is part of that bullet, like any indented line below:
			// it goes where its bullet goes and is left out with it, and it is never read as a term
			// of its own ("  - Example: …" under two different terms is not one term defined twice).
			const nested = top >= 0 && indentOf(line) > top;
			if (BULLET.test(line) && !nested) {
				top = indentOf(line);
				read++;
				const term = current === TERMS_SECTION ? termKey(line) : null;
				const defined = term ? terms.get(term) : undefined;
				if (term && defined) {
					keeping = false;
					bullet = null;
					if (!defined.cited && CITATION.test(line)) {
						// The cited definition replaces the uncited one, in its place.
						defined.entry.text = line;
						defined.cited = true;
						bullet = defined.entry;
					}
					continue;
				}
				const id = term ? `term ${term}` : wordKey(line);
				keeping = !seen.has(id);
				seen.add(id);
				bullet = null;
				if (keeping) {
					bullet = { text: line };
					own.push([current ?? main, bullet]);
					if (term) terms.set(term, { entry: bullet, cited: CITATION.test(line) });
				}
				continue;
			}
			if (/^\s/.test(line)) {
				// An indented line belongs to the bullet above it and goes where that bullet goes.
				if (bullet) bullet.text += `\n${line}`;
				else if (keeping) own.push([current ?? main, { text: line }]);
				continue;
			}
			bullet = null;
			top = -1;
			if (current === null) {
				keeping = false; // prose outside the known sections
			} else {
				keeping = true; // a plain line under a known section (a formula on its own line)
				read++;
				own.push([current, { text: line }]);
			}
		}
		for (const [section, entry] of read === 0 ? loose : own) lines.get(section)?.push(entry);
	}
	return sections
		.filter((s) => (lines.get(s)?.length ?? 0) > 0)
		.map((s) => `### ${s}\n${(lines.get(s) ?? []).map((e) => e.text).join("\n")}`)
		.join("\n\n");
}

export interface TrimmedNotes {
	notes: string[];
	/** Bullets (list lines) in the notes before and after trimming. */
	totalBullets: number;
	droppedBullets: number;
	/** Characters cut from notes that were still too long without their bullets (the model wrote prose). */
	droppedChars: number;
}

function countBullets(text: string): number {
	return text.split("\n").filter((l) => BULLET.test(l)).length;
}

/** Removes headings that have nothing left under them. */
function dropEmptyHeadings(lines: string[]): string[] {
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (/^\s*#{1,6}\s/.test(line)) {
			let j = i + 1;
			while (j < lines.length && !(lines[j] ?? "").trim()) j++;
			if (j >= lines.length || /^\s*#{1,6}\s/.test(lines[j] ?? "")) continue;
		}
		out.push(line);
	}
	return out;
}

/**
 * Makes the notes on all parts fit the merge call (`maxChars` in total). Notes that fit are
 * returned unchanged. Otherwise every part gets an equal share (room a short part does not use
 * goes to the others) and a part over its share loses bullets from the end of its longest
 * section first, so every section keeps something; the counts say how much went.
 */
export function trimNotesToBudget(notes: string[], maxChars: number): TrimmedNotes {
	const totalBullets = notes.reduce((n, t) => n + countBullets(t), 0);
	const size = (list: string[]): number => list.reduce((n, t) => n + t.length, 0);
	if (notes.length === 0 || size(notes) <= maxChars) return { notes, totalBullets, droppedBullets: 0, droppedChars: 0 };
	// Equal shares, then hand the room that short notes leave to the long ones.
	let share = Math.floor(maxChars / notes.length);
	for (let pass = 0; pass < 3; pass++) {
		const short = notes.filter((t) => t.length <= share);
		const long = notes.length - short.length;
		if (long === 0) break;
		share = Math.floor((maxChars - size(short)) / long);
	}
	let droppedChars = 0;
	const out = notes.map((text) => {
		if (text.length <= share) return text;
		let lines = text.split("\n");
		const length = (): number => lines.reduce((n, l) => n + l.length + 1, -1);
		while (length() > share) {
			// The section (run of lines after a heading) with the most bullets gives up its last one.
			// A bullet nested under another one (indented deeper, as in `judgeNotes` and
			// `mergePartNotes`) is part of that bullet: it is not counted and not taken out on its own.
			let best = -1;
			let bestCount = 0;
			let last = -1;
			let count = 0;
			let lastOfBest = -1;
			/** Indentation of the last bullet that is not nested under another one; -1 when there is none. */
			let top = -1;
			for (let i = 0; i <= lines.length; i++) {
				const line = lines[i];
				if (line === undefined || /^\s*#{1,6}\s/.test(line)) {
					if (count > bestCount) {
						bestCount = count;
						best = i;
						lastOfBest = last;
					}
					count = 0;
					last = -1;
					top = -1;
					continue;
				}
				if (BULLET.test(line)) {
					if (top >= 0 && indentOf(line) > top) continue;
					top = indentOf(line);
					count++;
					last = i;
				} else if (/^\S/.test(line)) {
					top = -1; // a line of prose between the bullets
				}
			}
			if (best < 0 || lastOfBest < 0) break;
			// What is indented under the bullet goes with it: the lines it was wrapped onto and the
			// bullets nested under it, so none of them is left under the bullet before.
			const own = indentOf(lines[lastOfBest] ?? "");
			let end = lastOfBest + 1;
			while (end < lines.length && /^\s+\S/.test(lines[end] ?? "") && (!BULLET.test(lines[end] ?? "") || indentOf(lines[end] ?? "") > own)) end++;
			lines.splice(lastOfBest, end - lastOfBest);
		}
		lines = dropEmptyHeadings(lines);
		let kept = lines.join("\n").trim();
		if (kept.length > share) {
			droppedChars += kept.length - share;
			kept = kept.slice(0, share);
		}
		return kept;
	});
	const keptBullets = out.reduce((n, t) => n + countBullets(t), 0);
	return { notes: out, totalBullets, droppedBullets: totalBullets - keptBullets, droppedChars };
}

/** 12345 → "12,345" (the same in every locale, so the note and the tests agree). */
export function withThousands(n: number): string {
	return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export const LEFT_OUT_HEADING = "### Left out of this summary";

/**
 * The block appended to a summary when something could not be given to the model: one bullet
 * per omission, saying what and how much. "" when nothing was left out.
 */
export function leftOutNote(omissions: string[]): string {
	if (omissions.length === 0) return "";
	return [LEFT_OUT_HEADING, ...omissions.map((o) => `- ${o}`)].join("\n");
}
