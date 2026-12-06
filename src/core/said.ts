// "What was said about X, and when": a words-only search over transcript paragraphs, for the
// API's `search()` (Local Vault Agent's /said). No model and no network: whole words, compared
// without case and without accents, all of them in one paragraph. Pure functions; the plugin
// layer (src/said-index.ts) reads the notes and keeps the parsed paragraphs.

import { partsOfLines } from "./play-target";
import { parseTranscript } from "./transcript";

export interface SaidParagraph {
	/** Seconds from the start of the recording (the paragraph's `**[m:ss]**`). */
	start: number;
	/** The paragraph as `transcript()` gives it. */
	text: string;
	/** `text` lowercased, without accents (see `foldText`), kept so a search does not redo it. */
	folded: string;
	/** Only in a note with several recordings: which one the paragraph is in (see core/play-target `partsOfLines`). */
	part?: number;
}

export interface SaidNote {
	path: string;
	course: string;
	/** YYYY-MM-DD */
	date: string;
	paragraphs: SaidParagraph[];
}

export interface SaidHit {
	path: string;
	course: string;
	date: string;
	start: number;
	text: string;
	score: number;
	/**
	 * Only in a note with several recordings (recorded in parts), whose times each start at 0:00:
	 * which recording the paragraph is in, 0 for the first. `play(path, start, { part })` plays that
	 * one; `start` alone could name a paragraph of another part at the same second.
	 */
	part?: number;
}

/**
 * What a query asks for: every unit must be in the paragraph. A unit is one word, or several
 * words that must follow each other: a quoted "phrase", and a word that punctuation splits
 * (`don't`, `x-ray`, `3.5`), which is read as the words it is made of, next to each other.
 */
export interface SaidQuery {
	units: string[][];
}

export const SAID_DEFAULT_LIMIT = 20;
export const SAID_MAX_LIMIT = 100;
/** A unit is counted at most this often in one paragraph, so a word said over and over does not outweigh the rest. */
const MAX_COUNT = 5;
/** Weight of closeness (1 when the units stand next to each other) against the counts. */
const CLOSENESS = 2;

/** Lowercase, without accents and other combining marks ("Élan" → "elan"), curly quotes made straight. */
export function foldText(text: string): string {
	return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/[‘’ʼ]/g, "'").replace(/[“”„]/g, '"').toLowerCase();
}

/** The words of folded text: runs of letters and digits; everything else (apostrophes too) separates them. */
export function tokenize(folded: string): string[] {
	return folded.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** The paragraphs a transcript section can be searched in: those `transcript()` returns (no marks, no "not transcribed" lines, no empty ones). */
export function saidParagraphs(section: string): SaidParagraph[] {
	const parts = partsOfLines(section);
	return parseTranscript(section)
		.filter((p) => !p.mark && !p.gap && p.text.trim())
		.map((p) => {
			const part = parts?.get(p.line);
			return { start: p.start, text: p.text, folded: foldText(p.text), ...(part !== undefined ? { part } : {}) };
		});
}

/** The query's units; null when it holds no word at all (empty, only spaces or punctuation). */
export function parseSaidQuery(query: string): SaidQuery | null {
	const folded = foldText(typeof query === "string" ? query : "");
	const units: string[][] = [];
	const add = (words: string[]): void => {
		if (words.length === 0) return;
		const key = words.join(" ");
		if (!units.some((u) => u.join(" ") === key)) units.push(words);
	};
	// A quoted phrase is one unit; a quote left open is ignored and its words count one by one.
	const rest = folded.replace(/"([^"]*)"/g, (_, phrase: string) => {
		add(tokenize(phrase));
		return " ";
	});
	for (const word of rest.replace(/"/g, " ").split(/\s+/)) add(tokenize(word));
	return units.length > 0 ? { units } : null;
}

/** Where a unit stands in the words of a paragraph: the index of each occurrence's first word. */
function occurrences(words: string[], unit: string[]): number[] {
	const out: number[] = [];
	for (let i = 0; i + unit.length <= words.length; i++) {
		let all = true;
		for (let k = 0; k < unit.length; k++) {
			if (words[i + k] !== unit[k]) {
				all = false;
				break;
			}
		}
		if (all) out.push(i);
	}
	return out;
}

/** The fewest words that hold one occurrence of every unit (a unit of n words takes n). */
function smallestWindow(found: { at: number[]; length: number }[]): number {
	const events = found.flatMap((f, unit) => f.at.map((at) => ({ unit, at, end: at + f.length }))).sort((a, b) => a.at - b.at);
	let best = Infinity;
	for (let i = 0; i < events.length; i++) {
		const seen = new Set<number>();
		let end = 0;
		for (let j = i; j < events.length; j++) {
			const e = events[j];
			if (!e) break;
			seen.add(e.unit);
			end = Math.max(end, e.end);
			if (seen.size === found.length) {
				best = Math.min(best, end - (events[i]?.at ?? 0));
				break;
			}
		}
	}
	return best;
}

/**
 * The score of a paragraph (folded text), or null when one of the units is missing. The score is
 * how often the units occur (each counted at most 5 times) plus, for two units or more, up to 2
 * for how close they stand: 2 × (words of the units) / (words of the smallest stretch that holds
 * all of them), so 2 when they stand together. Rounded to two decimals.
 */
export function scoreParagraph(folded: string, query: SaidQuery): number | null {
	// Cheap test first: a paragraph that does not even contain the letters is not split into words.
	for (const unit of query.units) for (const w of unit) if (!folded.includes(w)) return null;
	const words = tokenize(folded);
	const found: { at: number[]; length: number }[] = [];
	for (const unit of query.units) {
		const at = occurrences(words, unit);
		if (at.length === 0) return null;
		found.push({ at, length: unit.length });
	}
	let score = found.reduce((n, f) => n + Math.min(f.at.length, MAX_COUNT), 0);
	if (found.length > 1) {
		const needed = found.reduce((n, f) => n + f.length, 0);
		score += CLOSENESS * Math.min(1, needed / smallestWindow(found));
	}
	return Math.round(score * 100) / 100;
}

/** `limit` as asked, made a whole number from 1 to 100; 20 when it is not a number. */
export function clampLimit(limit: unknown): number {
	if (typeof limit !== "number" || !Number.isFinite(limit)) return SAID_DEFAULT_LIMIT;
	return Math.min(SAID_MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/**
 * Every paragraph of `notes` that holds all of the query's units, best first: higher score, then
 * the newer lecture, then by path, then earlier in the lecture. At most `limit` (see `clampLimit`).
 */
export function searchNotes(notes: Iterable<SaidNote>, query: string | SaidQuery, limit?: number): SaidHit[] {
	const q = typeof query === "string" ? parseSaidQuery(query) : query;
	if (!q) return [];
	const hits: SaidHit[] = [];
	for (const note of notes) {
		for (const p of note.paragraphs) {
			const score = scoreParagraph(p.folded, q);
			if (score !== null) hits.push({ path: note.path, course: note.course, date: note.date, start: p.start, text: p.text, score, ...(p.part !== undefined ? { part: p.part } : {}) });
		}
	}
	hits.sort((a, b) => b.score - a.score || b.date.localeCompare(a.date) || a.path.localeCompare(b.path) || a.start - b.start);
	return hits.slice(0, clampLimit(limit));
}
