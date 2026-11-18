// A lecture too long for one chat call is summarized in parts: the transcript is split at
// paragraph boundaries into parts that each fit the context budget, every part is turned into
// timestamped notes, and one more call merges the notes. This file holds the arithmetic and the
// string work (budget, split, trimming the notes for the merge, the "left out" note); the
// prompts and the calls are in `summarize.ts`. Pure functions, no I/O.

import { formatTimestamp } from "./notes";
import { hasMarks } from "./transcript";

/**
 * Characters of input (slide text plus transcript) one chat call may carry: a token is counted
 * as 3.2 characters, which leaves about a fifth of the window for the system prompt and the
 * answer, and 2500 characters are held back on top of that.
 */
export function contextBudgetChars(numCtx: number): number {
	return Math.max(4000, Math.floor(numCtx * 3.2) - 2500);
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

/**
 * Joins the notes on all parts into the body of the summary without rewriting anything: under
 * each of `sections`, in that order, the lines every part wrote under that heading, parts in
 * lecture order. A timestamp is therefore exactly what the part's notes cited. Bullets under a
 * heading that is not in `sections`, or before any heading, go under the first section; other
 * text there (an introduction, a closing remark) is dropped. A bullet that repeats an earlier
 * one word for word, or defines a term (`**term** — …`) that is already defined, is left out.
 * A part whose notes hold no list line and nothing under a known heading (the model answered in
 * prose) is not dropped: its lines go under the first section as they are, or that stretch of
 * the lecture would be missing from the summary without a word.
 * Sections nobody wrote are omitted; "" when there is nothing.
 */
export function mergePartNotes(notes: string[], sections: readonly string[]): string {
	const key = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
	const names = new Map(sections.map((s) => [key(s), s]));
	const lines = new Map<string, string[]>(sections.map((s) => [s, []]));
	const main = sections[0] ?? "";
	const seen = new Set<string>();
	for (const text of notes) {
		let current: string | null = null;
		let keeping = false;
		/** What this part adds, as [section, line]; `read` counts its lines taken as notes (kept, or left out as repeats). */
		const own: [string, string][] = [];
		const loose: [string, string][] = [];
		let read = 0;
		for (const raw of text.split("\n")) {
			const line = raw.trimEnd();
			if (!line.trim()) continue;
			const heading = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
			// "**Key points**" or "Key points:" on a line of its own is a heading too.
			const named = heading ? names.get(key(heading[1] ?? "")) : BULLET.test(line) ? undefined : names.get(key(line));
			if (heading || named) {
				current = named ?? null;
				keeping = false;
				continue;
			}
			loose.push([main, line]);
			if (BULLET.test(line)) {
				const term = /^\s*[-*+]\s+\*\*(.+?)\*\*/.exec(line)?.[1];
				const id = term && current === "Terms and definitions" ? `term ${key(term)}` : key(line);
				keeping = !seen.has(id);
				seen.add(id);
				read++;
			} else if (current === null && !/^\s/.test(line)) {
				keeping = false; // prose outside the known sections
			} else if (current !== null && !/^\s/.test(line)) {
				keeping = true; // a plain line under a known section (a formula on its own line)
				read++;
			}
			if (keeping) own.push([current ?? main, line]);
		}
		for (const [section, line] of read === 0 ? loose : own) lines.get(section)?.push(line);
	}
	return sections
		.filter((s) => (lines.get(s)?.length ?? 0) > 0)
		.map((s) => `### ${s}\n${(lines.get(s) ?? []).join("\n")}`)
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
			let best = -1;
			let bestCount = 0;
			let last = -1;
			let count = 0;
			let lastOfBest = -1;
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
					continue;
				}
				if (BULLET.test(line)) {
					count++;
					last = i;
				}
			}
			if (best < 0 || lastOfBest < 0) break;
			// A bullet's continuation lines (indented text under it) go with it.
			let end = lastOfBest + 1;
			while (end < lines.length && /^\s+\S/.test(lines[end] ?? "") && !BULLET.test(lines[end] ?? "")) end++;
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
