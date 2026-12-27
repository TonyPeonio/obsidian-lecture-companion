// Splits a running class note ("Lecture 1 - 8.24.26 … Lecture 2 - 8.26.26 … Meeting with
// Caleb - 8.28.26 …") into one entry per header so each day becomes its own lecture note.

import { dayComesFirst, detectDate, stripFrontmatter } from "./notes";

export interface NoteEntry {
	/** The header line, without markdown heading marks. */
	title: string;
	/** YYYY-MM-DD when the header carries a date. */
	date: string | null;
	/** Body lines below the header (trimmed), without the header itself. */
	text: string;
	/** 0-based line numbers in the source. */
	startLine: number;
	endLine: number;
	/** Text before the first header. */
	preamble: boolean;
	/** The header had no date, so the previous entry's date was assumed (same day, continued). */
	inherited: boolean;
}

const KEYWORD = /^(lecture|lec|lect|class|session|meeting|week|day|seminar|lab|recitation|discussion|tutorial|workshop|office hours?)\b/i;

/** True for a line that starts a new entry. `dayFirst`: "5. Oktober" is a date, not the fifth item of a list. */
export function isEntryHeader(line: string, dayFirst = false): boolean {
	const t = line.trim();
	if (!t || t.length > 110) return false;
	const numbered = /^\d+[.)]\s/.test(t) && !(/^\d{1,2}\.\s\p{L}+\.?(?:\s\d{4})?$/u.test(t) && detectDate(t, undefined, dayFirst) !== null);
	if (/^[-*+]\s/.test(t) || numbered) return false; // list item
	if (/^(>|\||```|~~~|!\[|\[\[)/.test(t)) return false;
	if (/[📅🛫✅⏳➕]/u.test(t)) return false; // task metadata
	const plain = t.replace(/^#{1,6}\s+/, "").replace(/[*_`]+/g, "").trim();
	if (!plain) return false;
	const words = plain.split(/\s+/).length;
	if (words > 14) return false;
	// A keyword alone ("Meeting Overview") is a section title inside an entry; a header also
	// carries a number, a date or a separator ("Lecture 3", "Lecture Summary: …", "Meeting - 8/28").
	if (KEYWORD.test(plain)) return /\d/.test(plain) || /[:\-–—|]/.test(plain) || detectDate(plain, undefined, dayFirst) !== null;
	// A short line that is mostly a date ("8/28/26", "2026-09-11 — exam review").
	return detectDate(plain, undefined, dayFirst) !== null && words <= 8 && !/[.!?]$/.test(plain);
}

/**
 * The date a note gives for itself: its `date` or `created` property, else one in its first line,
 * in a heading near the top or in a line there that says it is the date. Dates elsewhere in the text are deadlines and exams.
 */
export function dateOfNote(markdown: string, now: Date = new Date(), dayFirst = false): string | null {
	const properties = /^---\n([\s\S]*?)\n---/.exec(markdown)?.[1] ?? "";
	const own = detectDate(/^(?:date|created)[\w -]*:(.*)$/im.exec(properties)?.[1] ?? "", now, dayFirst);
	if (own) return own;
	const lines = stripFrontmatter(markdown).slice(0, 400).split("\n").filter((l) => l.trim());
	for (const [i, line] of lines.entries()) {
		// "Created: October 5, 2026 9:41 AM" is what Notion writes for a property; or a line that is only a date.
		const given = /^[*_]*(?:(?:class |lecture )?date|created(?: at| on| time)?|datum|erstellt|fecha|creado|data|criado)[*_]*\s*:/i.test(line.trim()) || /^[*_]*\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}[*_]*$/.test(line.trim());
		const date = given || ((i === 0 || /^#{1,6}\s/.test(line)) && isEntryHeader(line, dayFirst)) ? detectDate(line, now, dayFirst) : null;
		if (date) return date;
	}
	return null;
}

/** `plan`: a day without a year is read next to the one above it, so that the coming lectures of the semester are of this semester. */
export function splitEntries(markdown: string, now: Date = new Date(), dayFirst = false, plan = true): NoteEntry[] {
	const lines = markdown.replace(/^---\n[\s\S]*?\n---\n?/, "").split("\n");
	// "05.10.2026" above "19.10.2026" is 5 October.
	const dayIsFirst = dayComesFirst(lines.filter((line) => isEntryHeader(line, dayFirst)), dayFirst, now);
	const entries: NoteEntry[] = [];
	let current: NoteEntry | null = null;
	let buffer: string[] = [];
	let inFence = false;
	let lastDate: string | null = null;
	let near = "";
	const flush = (endLine: number): void => {
		const text = buffer.join("\n").trim();
		if (current) {
			current.text = text;
			current.endLine = endLine;
			if (current.preamble ? text.length > 0 : true) entries.push(current);
		}
		buffer = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
		if (!inFence && isEntryHeader(line, dayFirst)) {
			flush(i - 1);
			const title = line.trim().replace(/^#{1,6}\s+/, "").replace(/[*_`]+/g, "").trim();
			const own = detectDate(title, now, dayIsFirst, plan ? near : "");
			current = { title, date: own ?? lastDate, text: "", startLine: i, endLine: i, preamble: false, inherited: own === null && lastDate !== null };
			if (own) lastDate = own;
			// Not the day of last year's exam: the lectures below it are of this semester.
			if (own && Math.abs(new Date(`${own}T00:00`).getTime() - now.getTime()) < 183 * 86_400_000) near = own;
			continue;
		}
		if (!current) current = { title: "(before the first entry)", date: null, text: "", startLine: 0, endLine: 0, preamble: true, inherited: false };
		buffer.push(line);
	}
	flush(lines.length - 1);
	// Nobody has notes on next year's lectures: in September, "Jan 12" below last year's "Dec 8" is of last January.
	if (plan && entries.some((e) => e.text.length > 200 && (e.date ?? "") > `${now.getFullYear() + 1}`)) return splitEntries(markdown, now, dayFirst, false);
	return entries;
}

/** Entries grouped by date, in source order; undated and excluded entries are left out. */
export function groupEntriesByDate(entries: NoteEntry[], include: (e: NoteEntry) => boolean = () => true): { date: string; title: string; text: string }[] {
	const groups = new Map<string, { date: string; title: string; text: string }>();
	for (const e of entries) {
		if (!e.date || !include(e)) continue;
		const block = `### ${e.title}\n\n${e.text}`.trim();
		const g = groups.get(e.date);
		if (g) {
			g.text += `\n\n${block}`;
		} else {
			groups.set(e.date, { date: e.date, title: e.title, text: block });
		}
	}
	return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
}
