// Markdown shaping for lecture notes: paths, section upserts, transcript and slide rendering.
// Pure string functions; the plugin layer does the vault I/O.

import type { TranscriptSegment } from "./audio/pipeline";

export interface SlideAttachment {
	/** Vault path of the downloaded file. */
	vaultPath: string;
	title: string;
	/** Extracted text, when the format allowed it. */
	text?: string;
	/** Where it came from, e.g. "Canvas · Module 4". */
	source?: string;
}

export interface LectureNoteInput {
	course: string;
	/** YYYY-MM-DD */
	date: string;
	title?: string;
	slides?: SlideAttachment[];
	transcript?: TranscriptSegment[];
	summary?: string;
	/** Vault path of the saved audio, if kept. */
	audioPath?: string;
	/** Notes the student wrote (imported lectures). */
	myNotes?: string;
	/** A meeting (work, club) gets the `meeting` tag and no Slides section. Default: lecture. */
	kind?: NoteKind;
}

export type NoteKind = "lecture" | "meeting";

export const SECTION_SLIDES = "Slides";
export const SECTION_SUMMARY = "Summary";
export const SECTION_TRANSCRIPT = "Transcript";
export const SECTION_MY_NOTES = "My notes";

/** Local calendar date as YYYY-MM-DD. */
export function toISODate(d: Date = new Date()): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

/** Start of the local day for an ISO date (YYYY-MM-DD). */
export function startOfDay(iso: string): Date {
	const [y, m, d] = iso.split("-").map(Number);
	return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, 0, 0, 0, 0);
}

export function addDays(d: Date, days: number): Date {
	const out = new Date(d);
	out.setDate(out.getDate() + days);
	return out;
}

export function formatTimestamp(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const r = s % 60;
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

/** Characters that are illegal or awkward in vault file names. */
export function safeFileName(name: string): string {
	const clean = name
		.replace(/[\\/:*?"<>|#^[\]]/g, "-")
		.replace(/\s+/g, " ")
		.replace(/^[\s.-]+|[\s.-]+$/g, "");
	if (clean.length <= 120) return clean || "untitled";
	// A deck keeps its file type: without it Obsidian cannot open the file.
	const type = /\.[A-Za-z0-9]{1,5}$/.exec(clean)?.[0] ?? "";
	return clean.slice(0, 120 - type.length) + type;
}

/** True when a note already has the lecture layout (frontmatter tag or the four sections). */
export function isLectureNote(markdown: string): boolean {
	const fm = /^---\n([\s\S]*?)\n---/.exec(markdown)?.[1] ?? "";
	if (/^\s*-\s*(?:lecture|meeting)\s*$/m.test(fm)) return true;
	const lines = markdown.split("\n");
	return !!(findSection(lines, SECTION_TRANSCRIPT) && findSection(lines, SECTION_SUMMARY) && findSection(lines, SECTION_MY_NOTES));
}

/** Two digits that can be the year of a student's note. */
const recentYear = (yy: string, now: Date): boolean => yy.length === 2 && 2000 + +yy >= now.getFullYear() - 5 && 2000 + +yy <= now.getFullYear() + 1;

/** Whether numeric dates in these names have the day first: told by a name in which only one order is a date, else `otherwise`. */
export function dayComesFirst(names: readonly string[], otherwise: boolean, now: Date = new Date()): boolean {
	// "25-09-15": a first number over 12 is the year when it can be one and the last number cannot.
	const recent = (yy: string): boolean => recentYear(yy, now);
	for (const name of names) {
		const [, a = "", b = "", c = ""] = NUMERIC_DATE.exec(name) ?? [];
		if (+a > 12 && +b <= 12) {
			// "Theorem 13.2.10" is no date (see `detectDate`), so it does not tell the order either.
			if (c.length === 2 && !recent(a) && !recent(c)) continue;
			if (c.length > 2 || !recent(a)) return true;
			if (!recent(c)) return false;
		} else if (+b > 12 && +a <= 12) return false;
	}
	return otherwise;
}

const NUMERIC_DATE = /(?<!\d)(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})(?!\d)/;

/**
 * A note's text with plain line ends. Obsidian hands over what is in the file, and a note from Notepad, another
 * Windows program or Git can end its lines with "\r\n": its headings, lists and properties would not be found.
 */
export function plainLines(text: string): string {
	return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** First date in a file name or text: 2026-11-05, 2026_11_05, 20261105, 11-05-2026, 11/5/26, "Nov 5 2026", "5 November 2026", "5. Oktober 2026", "2026年11月5日". `dayFirst`: 5/11/26 is 5 November. `near`: see `yearOf`. */
export function detectDate(text: string, now: Date = new Date(), dayFirst = false, near = ""): string | null {
	const iso = /(\d{4})[-_.]?(\d{2})[-_.]?(\d{2})(?!\d)/.exec(text);
	if (iso && valid(+iso[1], +iso[2], +iso[3])) return `${iso[1]}-${iso[2]}-${iso[3]}`;
	// "2026-9-5", "2026.9.9"; "Unity 2022.3.10f1" is a version
	const [, isoYear = "", mark, isoMonth = "", isoDate = ""] = /(?<!\d)(\d{4})([-_./])(\d{1,2})\2(\d{1,2})(?!\d|[abfp]\d)/.exec(text) ?? [];
	// Not "MATH 2030-1-3", "Room 1010-2-3"; and "IntelliJ 2024.1.2" is a version.
	const age = now.getFullYear() - +isoYear;
	if (age >= -1 && age <= (mark === "." ? 1 : 5) && valid(+isoYear, +isoMonth, +isoDate)) return isoDay(+isoYear, +isoMonth, +isoDate);
	const num = NUMERIC_DATE.exec(text);
	// "Theorem 13.2.10": neither end can be the year, so it is no date.
	if (num && !(+num[1] > 12 && num[3].length === 2 && !recentYear(num[1], now) && !recentYear(num[3], now))) {
		const year = (s: string): number => (s.length === 2 ? 2000 + +s : +s);
		const [y, m, d] = dayComesFirst([num[0]], dayFirst, now) ? [year(num[3]), +num[2], +num[1]] : +num[1] > 12 && num[3].length === 2 ? [year(num[1]), +num[2], +num[3]] : [year(num[3]), +num[1], +num[2]];
		if (valid(y, m, d)) return `${y}-${pad(m)}-${pad(d)}`;
	}
	// "2026年10月5日", "10月5日"
	const [, cjkYear, cjkMonth = "", cjkDay = ""] = /(?:(\d{4})\s*[年년]\s*)?(\d{1,2})\s*[月월]\s*(\d{1,2})\s*[日号號일]/.exec(text) ?? [];
	const cjk = [cjkYear ? +cjkYear : yearOf(+cjkMonth, +cjkDay, now, near), +cjkMonth, +cjkDay] as const;
	if (valid(...cjk)) return isoDay(...cjk);
	return namedDate(text.normalize("NFC"), now, dayFirst, near);
}

/**
 * The months as they are written in English, German, Spanish, French, Portuguese, Italian and Dutch. Short forms
 * only where they are no other word; "mars" is a planet too and counts only before a year.
 */
const MONTHS = [
	"jan(?:uar[yi]?|vier|eiro)?|enero|gennaio",
	"feb(?:ruar[yi]?|rero|braio)?|fevereiro|f[ée]vr(?:ier)?",
	"mar(?:ch|zo|ço|s(?=[\\s_-]+\\d{4}))?|märz|mrz|maart|mrt",
	"apr(?:ile?)?|avril|abril",
	"may|mayo|mai|maio|mei|maggio",
	"jun[ei]?|junio|junho|juin|giugno",
	"jul[yi]?|julio|julho|juillet|luglio",
	"aug(?:ust(?:us)?)?|ao[ûu]t|agosto",
	"sep(?:t(?:ember|embre|embro|iembre)?)?|setembro|settembre",
	"o[ck]t(?:ober|obre|ubre)?|outubro|ottobre",
	"nov(?:ember|embre|embro|iembre)?",
	"de[cz](?:ember|embro)?|d[ée]c(?:embre)?|diciembre|dicembre",
];

/** A month as a word of its own: "Decision", "Markov", "Separation" and "Marketing" are none. */
export const MONTH_WORD = new RegExp(`(?<!\\p{L})(?:${MONTHS.join("|")})(?!\\p{L})`, "iu");

// 1 the number before the month, 2 what stands behind it, 3 to 14 the months, 15 the number after, 16 the year
const NAMED_DATE = new RegExp(
	`(?:(?<![\\p{L}\\d])(\\d{1,2})(st|nd|rd|th|er|[.ºª°])?(?:\\s+(?:de\\s+)?|[-_])?)?(?<!\\p{L})(?:${MONTHS.map((m) => `(${m})`).join("|")})(?!\\p{L})\\.?` +
		"(?:[-_]|\\s*)(?:(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?)?(?:[-_]|,?\\s*(?:del?\\s+)?)((?:19|20)\\d{2}(?!\\d))?",
	"giu",
);

/** What a number belongs to in "Lecture 4 Nov 5" and "Week 10 Oct 12". */
const COUNTED = /(?<!\p{L})(?:lecture|lect?|class|session|week|wk|day|seminar|lab|recitation|discussion|tutorial|workshop|chapter|ch|part|unit|module|topic|nr|no|vorlesung|vl|woche|kapitel|cours|séance|semaine|clase|semana|aula|tema)[\s#.:]*$/iu;

/**
 * The year of a day that is written without one. Notes are of days gone by: in January, "Oct 14" was last autumn.
 * But below "Oct 13" (`near`, YYYY-MM-DD), "Dec 1" is a lecture to come: a year later where that is nearer.
 */
function yearOf(month: number, day: number, now: Date, near: string): number {
	const on = (year: number): number => new Date(year, month - 1, day).getTime();
	const away = (year: number): number => Math.abs(on(year) - new Date(`${near}T00:00`).getTime());
	const thisYear = now.getFullYear();
	const year = on(thisYear) > addDays(now, 30).getTime() ? thisYear - 1 : thisYear;
	// Not over a pause of half a year: "Mar 26" below "Oct 2" is of last spring.
	return near && away(year + 1) < Math.min(away(year), 125 * 86_400_000) ? year + 1 : year;
}

/** "Nov 5 2026", "5 November 2026", "5. Oktober", "5 de octubre de 2026", "5-Nov-2026". */
function namedDate(text: string, now: Date, dayFirst: boolean, near: string): string | null {
	for (const found of text.matchAll(NAMED_DATE)) {
		const [before, mark] = [found[1], found[2]];
		const month = MONTHS.findIndex((_, i) => found[3 + i] !== undefined) + 1;
		const [after, year] = [found[15], found[16]];
		let day = before ?? after ?? "";
		let y = year ? +year : 0;
		if (before && after) {
			// "Lecture 4 Nov 5", "4 Nov 5 2026", "3. Nov 5": the first number counts something. "5 Nov 25" ends with its year.
			if (year || mark === "." || COUNTED.test(text.slice(0, found.index))) day = after;
			else if (recentYear(after, now)) y = 2000 + +after;
		} else if (mark === "." && !year && !dayFirst) continue; // "3. March on Washington" is a numbered heading
		if (!y) y = yearOf(month, +day, now, near);
		if (valid(y, month, +day)) return isoDay(y, month, +day);
	}
	return null;
}

function isoDay(y: number, m: number, d: number): string {
	return `${y}-${pad(m)}-${pad(d)}`;
}

function valid(y: number, m: number, d: number): boolean {
	return y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
}

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/** The `course` property of a note as YAML means it (`"a \"b\""`, `'a "b"'`, `a`); "" when there is none or it is empty. */
export function courseProperty(markdown: string): string {
	const properties = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] ?? "";
	const raw = /^course:[ \t]*(.*?)[ \t]*$/m.exec(properties)?.[1] ?? "";
	const [, double, single] = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(?:\s+#.*)?$/.exec(raw) ?? [];
	if (double !== undefined) return double.replace(/\\(["\\])/g, "$1").trim();
	if (single !== undefined) return single.replace(/''/g, "'").trim();
	return raw.replace(/(?:^|\s+)#.*$/, "").replace(/^"(.*)"$/, "$1").trim();
}

/** Body of a note without its frontmatter. */
export function stripFrontmatter(markdown: string): string {
	return markdown.replace(/^---\n[\s\S]*?\n---\n?/, "");
}

export function dateHeading(template: string, date: string): string {
	const t = template.includes("{{date}}") ? template.replace(/\{\{date\}\}/g, date) : `${template.trim()} ${date}`;
	return t.trim();
}

export function lectureNotePath(folder: string, course: string, date: string): string {
	return `${trimSlashes(folder)}/${safeFileName(course)}/${date}.md`;
}

/** The course's overview note, inside the course's own folder: `<folder>/<course>/<course>.md`. */
export function courseNotePath(folder: string, course: string): string {
	const name = safeFileName(course);
	return `${trimSlashes(folder)}/${name}/${name}.md`;
}

/** Where the course note lived before 0.1.19: next to the course folder, `<folder>/<course>.md`. */
export function legacyCourseNotePath(folder: string, course: string): string {
	return `${trimSlashes(folder)}/${safeFileName(course)}.md`;
}

/**
 * Points wikilinks and embeds at a moved note: `[[from]]`, `[[from|label]]`, `[[from#heading]]`,
 * `![[from]]` become `to`. Paths are vault paths without `.md`. Links by bare name (`[[Name]]`)
 * are rewritten only when the name itself changed. Other text is untouched.
 */
export function retargetLinks(markdown: string, from: string, to: string): string {
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const swap = (text: string, a: string, b: string) => text.replace(new RegExp(`(!?\\[\\[)${esc(a)}(?:\\.md)?(?=\\]\\]|\\||#)`, "g"), (_m, open: string) => `${open}${b}`);
	let out = swap(markdown, from, to);
	const fromBase = from.split("/").pop() ?? from;
	const toBase = to.split("/").pop() ?? to;
	if (fromBase !== toBase) out = swap(out, fromBase, toBase);
	// Markdown links by vault path: `[text](Courses/Bio.md)`, `[text](<Courses/Bio.md>)`, and the
	// URL-encoded form Obsidian writes for spaces (`Courses/ML%20Old/x.md`), with or without `.md`.
	const pairs = [[from, to], [encodeURI(from), encodeURI(to)]].filter((p, i, all) => i === 0 || p[0] !== all[0]?.[0]);
	for (const [a, b] of pairs) {
		out = out.replace(new RegExp(`(\\]\\(<?)${esc(a ?? "")}(\\.md)?(?=[#>)])`, "g"), (_m, open: string, ext: string | undefined) => `${open}${b ?? ""}${ext ?? ""}`);
	}
	return out;
}

/**
 * Plans repairs for links left pointing at a course folder's old name (Rename a course before
 * 0.3.1 could leave them, and so can renaming a course folder by hand). Only broken links into a
 * course/meeting root are considered (`<root>/<old folder>/<name>`), and only in notes inside a
 * course folder: the new target is `<root>/<that note's own course folder>/<name>.md`, used only
 * when that file exists. Links in notes elsewhere are left alone, since a lecture name (a date)
 * can exist in several courses and the right one cannot be told. Paths are vault paths;
 * `unresolved` are link targets as Obsidian lists them.
 */
export function planCourseLinkRepairs(
	notes: { path: string; unresolved: string[] }[],
	roots: string[],
	files: ReadonlySet<string>,
): { path: string; swaps: [from: string, to: string][] }[] {
	const rootList = roots.map((r) => trimSlashes(r)).filter(Boolean);
	const out: { path: string; swaps: [string, string][] }[] = [];
	for (const note of notes) {
		const swaps: [string, string][] = [];
		for (const raw of note.unresolved) {
			const link = raw.replace(/\.md$/, "");
			const root = rootList.find((r) => link.startsWith(`${r}/`));
			if (!root) continue;
			const parts = link.slice(root.length + 1).split("/");
			if (parts.length !== 2) continue;
			const own = note.path.startsWith(`${root}/`) ? note.path.slice(root.length + 1).split("/") : null;
			if (!own || own.length < 2) continue;
			const target = `${root}/${own[0]}/${parts[1]}`;
			if (target !== link && files.has(`${target}.md`)) swaps.push([link, target]);
		}
		if (swaps.length) out.push({ path: note.path, swaps });
	}
	return out;
}

function trimSlashes(p: string): string {
	return p.replace(/^\/+|\/+$/g, "");
}

/**
 * Groups segments into paragraphs (new paragraph after a pause of `gapSec` or ~700 chars) and
 * prefixes each with its start time, so a line in the summary can point back into the lecture.
 */
export function transcriptToMarkdown(segments: TranscriptSegment[], gapSec = 2.5, maxChars = 700): string {
	const paragraphs: { start: number; text: string }[] = [];
	let current: { start: number; end: number; text: string } | null = null;
	for (const seg of segments) {
		const text = seg.text.trim();
		if (!text) continue;
		const startsNew = !current || seg.start - current.end > gapSec || current.text.length + text.length > maxChars;
		if (startsNew) {
			if (current) paragraphs.push({ start: current.start, text: current.text });
			current = { start: seg.start, end: seg.end, text };
		} else if (current) {
			current.text += (needsSpace(current.text, text) ? " " : "") + text;
			current.end = seg.end;
		}
	}
	if (current) paragraphs.push({ start: current.start, text: current.text });
	return paragraphs.map((p) => `**[${formatTimestamp(p.start)}]** ${p.text}`).join("\n\n");
}

function needsSpace(a: string, b: string): boolean {
	return !/\s$/.test(a) && !/^[,.;:!?)]/.test(b);
}

/** A deck's text as the folded callout under it: what the summary and the slide links read. */
export function slideTextCallout(title: string, text: string): string[] {
	return [`> [!note]- Slide text: ${title}`, ...text.trim().split("\n").map((l) => `> ${l}`)];
}

/** Embed + link for each slide file, with the extracted text in a folded callout. */
export function slidesToMarkdown(slides: SlideAttachment[]): string {
	return slides
		.map((s) => {
			const name = s.vaultPath.split("/").pop() ?? s.vaultPath;
			const lines = [`![[${name}]]`, `[[${name}|${s.title}]]${s.source ? ` — ${s.source}` : ""}`];
			if (s.text && s.text.trim()) {
				lines.push("", ...slideTextCallout(s.title, s.text));
			}
			return lines.join("\n");
		})
		.join("\n\n");
}

/** No H1: Obsidian shows the file name as the inline title, so a heading would repeat it. */
export function renderLectureNote(input: LectureNoteInput): string {
	const meeting = input.kind === "meeting";
	const fm = [
		"---",
		`course: "${input.course.replace(/"/g, '\\"')}"`,
		`date: ${input.date}`,
		"tags:",
		meeting ? "  - meeting" : "  - lecture",
	];
	if (input.audioPath) fm.push(`audio: "[[${input.audioPath.split("/").pop() ?? input.audioPath}]]"`);
	if (input.title?.trim()) fm.push(`title: "${input.title.trim().replace(/"/g, '\\"')}"`);
	fm.push("---");
	const slides = meeting ? [] : [`## ${SECTION_SLIDES}`, "", input.slides?.length ? slidesToMarkdown(input.slides) : "_No slides yet._", ""];
	const sections = [
		...slides,
		`## ${SECTION_SUMMARY}`,
		"",
		input.summary?.trim() || "_No summary yet._",
		"",
		`## ${SECTION_TRANSCRIPT}`,
		"",
		input.transcript?.length ? transcriptToMarkdown(input.transcript) : "_No transcript yet._",
		"",
		`## ${SECTION_MY_NOTES}`,
		"",
		input.myNotes?.trim() ?? "",
		"",
	];
	return `${fm.join("\n")}\n\n${sections.join("\n")}`;
}

export interface SectionRange {
	/** Index of the heading line. */
	headingLine: number;
	level: number;
	/** First line after the heading. */
	bodyStart: number;
	/** Exclusive end: next heading of the same or higher level, or EOF. */
	bodyEnd: number;
}

function headingText(line: string): { level: number; text: string } | null {
	const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
	return m ? { level: m[1]?.length ?? 1, text: (m[2] ?? "").trim() } : null;
}

function normalizeHeading(h: string): string {
	return h.replace(/^#+\s*/, "").trim().toLowerCase();
}

/** A line that can open or close a fenced block. It may follow blockquote and list markers ("> ```", "- ```js", "1. ```py"). */
const FENCE_LINE = /^[ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})([^\r\n]*)\r?$/;

/** Which lines are part of a fenced block, by the rule of `codeRanges`, and the line of a fence that never closes (it is no block). */
function fences(lines: readonly string[]): { code: boolean[]; open: number | null } {
	const code = lines.map(() => false);
	let open: { marks: string; at: number; quoted: boolean } | null = null;
	for (const [i, line] of lines.entries()) {
		const quoted = /^[ \t]*>/.test(line);
		// A block in a quote ends with the quote (slide text in its callout), closed or not.
		if (open?.quoted && !quoted) open = null;
		const m = FENCE_LINE.exec(line);
		if (!m) continue;
		const marks = m[1] ?? "";
		const rest = m[2] ?? "";
		if (!open) {
			if (!(marks[0] === "`" && rest.includes("`"))) open = { marks, at: i, quoted };
		} else if (marks[0] === open.marks[0] && marks.length >= open.marks.length && rest.trim() === "") {
			code.fill(true, open.at, i + 1);
			open = null;
		}
	}
	return { code, open: open?.at ?? null };
}

/** Closes a code block that a text leaves open (an answer that was cut off), so that what follows it in a note is no code. */
export function closeFence(markdown: string): string {
	const lines = markdown.split("\n");
	const { open } = fences(lines);
	if (open === null) return markdown;
	const line = lines[open] ?? "";
	const marks = FENCE_LINE.exec(line)?.[1] ?? "```";
	// As far in as the fence that is open: a list item's code block is closed inside the item.
	return `${markdown}\n${line.slice(0, line.indexOf(marks)).replace(/[^\s>]/g, " ")}${marks}`;
}

/**
 * Finds a heading by text (case-insensitive), skipping code fences. Written with leading `#`s
 * ("## Lectures") the level must match too; without them any level matches.
 */
export function findSection(lines: string[], heading: string): SectionRange | null {
	const want = normalizeHeading(heading);
	const wantLevel = /^(#{1,6})\s/.exec(heading.trim())?.[1]?.length;
	const { code } = fences(lines);
	let found: { line: number; level: number } | null = null;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (code[i]) continue;
		const h = headingText(line);
		if (!h) continue;
		if (!found) {
			if (h.text.toLowerCase() === want && (wantLevel === undefined || h.level === wantLevel)) found = { line: i, level: h.level };
			continue;
		}
		if (h.level <= found.level) {
			return { headingLine: found.line, level: found.level, bodyStart: found.line + 1, bodyEnd: i };
		}
	}
	if (!found) return null;
	return { headingLine: found.line, level: found.level, bodyStart: found.line + 1, bodyEnd: lines.length };
}

/**
 * Appends to or replaces the body of a section. When the heading is missing it is appended at
 * the end of the note. The plugin's placeholders (`_No … yet._`) are replaced even in append mode; any other
 * line in italics is the student's. The rest of the note stays as it is, blank lines and all.
 */
export function upsertSection(markdown: string, heading: string, body: string, mode: "append" | "replace" = "append"): string {
	const lines = markdown.split("\n");
	const headingLine = heading.trim().startsWith("#") ? heading.trim() : `## ${heading.trim()}`;
	const range = findSection(lines, heading);
	const newBody = body.replace(/\s+$/, "");
	if (!range) {
		const trimmed = markdown.replace(/\s+$/, "");
		return `${trimmed ? `${trimmed}\n\n` : ""}${headingLine}\n\n${newBody}\n`;
	}
	const existing = lines.slice(range.bodyStart, range.bodyEnd).join("\n").replace(/^\s+|\s+$/g, "");
	const placeholder = /^_(?:No (?:slides|summary|transcript) yet\.|Only tasks; see the course TODO list\.)_$/.test(existing);
	const parts = [mode === "replace" || placeholder ? "" : existing, newBody.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n")].filter(Boolean);
	const before = lines.slice(0, range.bodyStart);
	const after = lines.slice(range.bodyEnd);
	return [...before, "", ...parts.flatMap((p) => [p, ""]), ...after].join("\n");
}

/** Body text of a section (without the heading), or null. */
export function sectionBody(markdown: string, heading: string): string | null {
	const lines = markdown.split("\n");
	const range = findSection(lines, heading);
	if (!range) return null;
	return lines.slice(range.bodyStart, range.bodyEnd).join("\n").trim();
}

/** A section of the plugin's own in a lecture note, as it can stand below My notes (flashcards, a translated transcript). */
const OWN_SECTION = new RegExp(`^(#+)\\s+(?:${SECTION_SLIDES}|${SECTION_SUMMARY}|${SECTION_TRANSCRIPT}(?: \\([^)]*\\))?|Flashcards)\\s*$`, "i");

/** The lines of what the student wrote under My notes: with all of their own headings, up to the plugin's next section (its headings are of this level). */
function ownLines(lines: string[], level: number): [start: number, end: number] | null {
	const range = findSection(lines, SECTION_MY_NOTES);
	if (!range) return null;
	const end = lines.findIndex((l, i) => i >= range.bodyStart && OWN_SECTION.exec(l)?.[1]?.length === level);
	return [range.bodyStart, end < 0 ? lines.length : end];
}

/** What the student wrote under My notes of a lecture note, or of a day's section in a course note (`level` 3). */
export function ownNotes(markdown: string, level = 2): string | null {
	const lines = markdown.split("\n");
	const own = ownLines(lines, level);
	return own && lines.slice(...own).join("\n").trim();
}

/** A text's headings, moved down to stand under a heading of `level` (never up); a title line above them is dropped (a summary's; the student's is kept). */
export function headingsBelow(markdown: string, level: number, keepTitle = false): string {
	const lines = markdown.split("\n");
	const { code } = fences(lines);
	let at = lines.flatMap((l, i) => (code[i] ? [] : (headingText(l)?.level ?? 0) > 0 ? [{ i, level: headingText(l)?.level ?? 0 }] : []));
	const title = at[0];
	if (!keepTitle && title?.level === 1 && at.length > 1 && at.slice(1).every((h) => h.level > 1)) {
		lines[title.i] = "";
		at = at.slice(1);
	}
	const by = level + 1 - Math.min(...at.map((h) => h.level));
	if (by > 0) for (const h of at) lines[h.i] = `${"#".repeat(Math.min(6, h.level + by))}${(lines[h.i] ?? "").slice(h.level)}`;
	return lines.join("\n").trim();
}

/** The parts of a summary, as versions up to 0.13.6 wrote them into a date section: beside "### Summary", not under it. */
const OLD_PART = /^### (?:In one sentence|Overview|Key points|Discussion|Decisions|Action items|Open questions|Terms and definitions|Worked examples and formulas|Announcements and deadlines|Questions from class|Questions to review|Left out of this summary)\s*$/i;

/** What a list line begins with: "1.", "-", "- [ ]"; "" for any other line. */
const listMark = (line: string): string => (/^\s*(?:\d+[.)]|[-*+](?:\s+\[[ xX]\])?)\s/.exec(line)?.[0] ?? "").replace(/\d+/, "1").replace(/x/i, " ").trim();

/**
 * A date section without such a summary: from "In one sentence" right behind "Summary" to the first heading that is no part of it.
 * The day ended there, so what was typed below its last list (another kind of line, one without a time, or anything after an empty line) goes to My notes.
 */
function withoutOldSummary(section: string): string {
	const lines = section.split("\n");
	const from = findSection(lines, `### ${SECTION_SUMMARY}`)?.bodyEnd ?? lines.length;
	let [to, last] = [from, from];
	if (/^### In one sentence\s*$/i.test(lines[from] ?? "")) while (OLD_PART.test(lines[to] ?? "")) to += findSection(lines.slice((last = to)), lines[to] ?? "")?.bodyEnd ?? 1;
	if (to === from) return section;
	const first = lines.findIndex((l, i) => i > last && l.trim());
	const mark = listMark(lines[first] ?? "");
	const timed = (l: string): boolean => /\[\d{1,2}:\d{2}(?::\d{2})?\]/.test(l);
	// A model that leaves a line empty between its points does so from the first one on.
	const loose = mark && !lines[first + 1]?.trim();
	const own = lines.findIndex((l, i) => i > first && i < to && l.trim() && ((mark && (listMark(l) !== mark || (timed(lines[first] ?? "") && !timed(l)))) || (!loose && !lines[i - 1]?.trim())));
	const rest = [...lines.slice(0, from), ...lines.slice(to)].join("\n");
	return own < 0 ? rest : upsertSection(rest, `### ${SECTION_MY_NOTES}`, lines.slice(own, to).join("\n"), "append");
}

/**
 * Upserts `childHeading` inside the body of `parentHeading` (used for the per-course-note
 * layout: `## 2026-11-05` → `### Transcript`). Creates the parent at the end when missing.
 * The child heading is written one level deeper than the parent.
 */
export function upsertNestedSection(
	markdown: string,
	parentHeading: string,
	childHeading: string,
	body: string,
	mode: "append" | "replace" = "append",
): string {
	let lines = markdown.split("\n");
	let parent = findSection(lines, parentHeading);
	if (!parent) {
		const withParent = upsertSection(markdown, parentHeading, "");
		lines = withParent.split("\n");
		parent = findSection(lines, parentHeading);
		if (!parent) return withParent;
	}
	const childLevel = Math.min(6, parent.level + 1);
	const childLine = `${"#".repeat(childLevel)} ${childHeading.replace(/^#+\s*/, "").trim()}`;
	const inner = lines.slice(parent.bodyStart, parent.bodyEnd).join("\n");
	// A new summary takes the place of the whole old one; the line that says it is still to come does not.
	const newSummary = mode === "replace" && childLine === `### ${SECTION_SUMMARY}` && !/^_[^_\n]*_$/.test(body.trim());
	const updated = upsertSection(newSummary ? withoutOldSummary(inner) : inner, childLine, body, mode);
	const before = lines.slice(0, parent.bodyStart);
	const after = lines.slice(parent.bodyEnd);
	// Blank line after the parent heading, then the (updated) body, then a blank line before what follows.
	return [...before, "", ...updated.replace(/^\s+|\s+$/g, "").split("\n"), "", ...after].join("\n");
}

export function nestedSectionBody(markdown: string, parentHeading: string, childHeading: string): string | null {
	const lines = markdown.split("\n");
	const parent = findSection(lines, parentHeading);
	if (!parent) return null;
	// The plugin's own sections are one level below the date: a "Summary" deeper down is a heading in the student's notes.
	const heading = OWN_SECTION.test(`# ${childHeading}`) ? `${"#".repeat(Math.min(6, parent.level + 1))} ${childHeading}` : childHeading;
	return sectionBody(lines.slice(parent.bodyStart, parent.bodyEnd).join("\n"), heading);
}

/**
 * Course-note layout: one `## Lectures` section with a `### YYYY-MM-DD` subheading per day.
 * Adds the link unless it is already there.
 */
export function addLectureLink(markdown: string, date: string, link: string, listHeading = "## Lectures"): string {
	if (markdown.includes(link)) return markdown;
	return upsertNestedSection(markdown, listHeading, date, `- ${link}`, "append");
}

/**
 * One sentence for the course note, from a written summary: its "In one sentence" section, else
 * (summaries written before that section existed) the first Key point or the Overview's first
 * sentence. Timestamps, markdown emphasis and links are dropped; null when nothing usable.
 */
export function oneLineSummary(summary: string): string | null {
	const pick = (heading: string, firstSentence = false): string | null => {
		const body = sectionBody(summary, heading);
		if (!body) return null;
		// Not a line that only announces the next one: "**In one sentence**", "Here is a summary:".
		const announces = (l: string): boolean => firstSentence && /^\*\*[^*]*[^*.!?。！？]\*\*$|[:：]\**$/.test(l);
		const line = body.split("\n").map((l) => l.trim()).find((l) => l.length > 0 && !/^_[^_]*_$/.test(l) && !announces(l));
		if (!line) return null;
		let text = line.replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "");
		if (firstSentence) text = /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
		return text;
	};
	const raw = pick("In one sentence") ?? pick("Key points") ?? pick("Overview", true);
	if (!raw) return null;
	const clean = raw
		.replace(/\s*\[\d{1,2}:\d{2}(?::\d{2})?\]/g, "")
		.replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!clean) return null;
	return clean.length > 240 ? `${clean.slice(0, 237).replace(/\s+\S*$/, "")}…` : clean;
}

/**
 * Puts ` — sentence` after the lecture link in the course note's list, in place of an earlier one.
 * Unchanged when the link is not there. Other words in the line are the student's and stay: those
 * after `before`, the sentence of the summary that is replaced, and those right after the link.
 */
export function setLectureLinkSummary(markdown: string, link: string, sentence: string, before: string | null = null): string {
	const one = sentence.replace(/\s+/g, " ").trim();
	return markdown
		.split("\n")
		.map((line) => {
			const at = line.indexOf(link);
			if (at < 0 || !/^\s*[-*+]\s+$/.test(line.slice(0, at))) return line;
			const rest = line.slice(at + link.length);
			const known = [before, one].find((s) => s && rest.startsWith(` — ${s}`));
			const theirs = known ? rest.slice(known.length + 3) : rest.startsWith(" — ") ? "" : rest;
			return `${line.slice(0, at)}${link}${one ? ` — ${one}` : ""}${theirs.trimEnd()}`;
		})
		.join("\n");
}

/**
 * Converts the pre-0.1.6 layout (`## <date>` → `### Lectures` → links) to the Lectures-first layout.
 * A date section is removed only when it holds nothing but that lecture list, so notes the user
 * added under a date are kept.
 */
export function migrateCourseIndex(markdown: string): string {
	const lines = markdown.split("\n");
	const links: { date: string; link: string }[] = [];
	const keep: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		const m = /^##\s+(\d{4}-\d{2}-\d{2})\s*$/.exec(line);
		if (!m) {
			keep.push(line);
			i++;
			continue;
		}
		// Collect the section body up to the next ## heading.
		let j = i + 1;
		while (j < lines.length && !/^##\s/.test(lines[j] ?? "")) j++;
		const body = lines.slice(i + 1, j);
		const nonEmpty = body.map((l) => l.trim()).filter((l) => l.length > 0);
		const onlyLectures = nonEmpty.length > 0 && nonEmpty[0] === "### Lectures" && nonEmpty.slice(1).every((l) => /^-\s*\[\[.*\]\]\s*$/.test(l));
		if (onlyLectures) {
			for (const l of nonEmpty.slice(1)) links.push({ date: m[1] ?? "", link: l.replace(/^-\s*/, "") });
			i = j;
		} else {
			keep.push(...lines.slice(i, j));
			i = j;
		}
	}
	let out = keep.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	for (const { date, link } of links.sort((a, b) => a.date.localeCompare(b.date))) out = addLectureLink(out, date, link);
	out = out.replace(/\s+$/, "");
	return out ? `${out}\n` : "";
}

/**
 * Where the text is code, as `[start, end)` offsets: fenced blocks (``` or ~~~, up to the closing
 * fence or the end of the note) and inline `code` spans. Obsidian sees no links there.
 */
export function codeRanges(markdown: string): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	// Inline code between `from` and `to`: a run of backticks up to the next run of the same length,
	// in the same paragraph; a run without one is plain text.
	const inline = (from: number, to: number): void => {
		const runs = [...markdown.slice(from, to).matchAll(/`+/g)].map((m) => ({ at: from + (m.index ?? 0), len: m[0].length }));
		for (let i = 0; i < runs.length; i++) {
			const open = runs[i];
			if (!open) continue;
			for (let j = i + 1; j < runs.length; j++) {
				const close = runs[j];
				if (!close || close.len !== open.len) continue;
				if (/\n[ \t]*\r?\n/.test(markdown.slice(open.at, close.at))) break;
				out.push([open.at, close.at + close.len]);
				i = j;
				break;
			}
		}
	};
	let fence: { char: string; len: number; start: number } | null = null;
	let textStart = 0;
	let pos = 0;
	for (const line of markdown.split("\n")) {
		const end = pos + line.length;
		// A fence may follow blockquote and list markers ("> ```", "- ```js", "1. ```py").
		const m = /^[ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})([^\r\n]*)\r?$/.exec(line);
		const marks = m?.[1] ?? "";
		const rest = m?.[2] ?? "";
		if (fence) {
			if (m && marks[0] === fence.char && marks.length >= fence.len && rest.trim() === "") {
				out.push([fence.start, end]);
				fence = null;
				textStart = end + 1;
			}
		} else if (m && !(marks[0] === "`" && rest.includes("`"))) {
			inline(textStart, pos);
			fence = { char: marks[0] ?? "`", len: marks.length, start: pos };
		}
		pos = end + 1;
	}
	// A fence that never closes is not taken for code: a line misread as a fence must not hide
	// every recording embed below it from a rename. Inline code after it is still found.
	inline(fence ? fence.start : textStart, markdown.length);
	return out.sort((a, b) => a[0] - b[0]);
}

/** A reference to a file in a note: the part of the text that holds the file's path. */
interface AttachmentRef {
	start: number;
	end: number;
	/** The path as written (`folder/name` or `name`), decoded for a markdown link. */
	linkpath: string;
	/** The file name, lowercased. */
	key: string;
	/** The text that replaces `start..end` to point at another file name. */
	to(newName: string): string;
}

/** `[[target#subpath|alias]]`, also with a table-escaped `\|`; `![[…]]` embeds the same way. */
const WIKI_REF = /\[\[([^[\]|#\n]*?)(#[^[\]|\n]*?)?(\\?\||\]\])/g;
/** The target of `[text](target)` / `![](target)`: `<…>` or a bare (URL-encoded) path, one level of parentheses allowed. */
const MD_REF = /\]\([ \t]*(<[^<>\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))+)/g;

function decodeLink(path: string): string {
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

/**
 * The references in a note to a file of one of `keys` (lowercased file names), in text order:
 * wiki links and embeds (`[[name]]`, `[[folder/name]]`, `[[name#t=90]]`, `[[name|label]]`,
 * `[[name\|label]]`) and markdown links and embeds (`![](name%20x.webm)`, `[](<name x.webm>)`).
 * The name is matched without regard to case, as Obsidian resolves it. Code is skipped.
 */
function attachmentRefs(markdown: string, keys: ReadonlySet<string>): AttachmentRef[] {
	const refs: AttachmentRef[] = [];
	for (const m of markdown.matchAll(WIKI_REF)) {
		const target = m[1] ?? "";
		const key = (target.split("/").pop() ?? "").toLowerCase();
		if (!keys.has(key)) continue;
		const start = (m.index ?? 0) + 2;
		refs.push({ start, end: start + target.length, linkpath: target, key, to: (name) => name });
	}
	for (const m of markdown.matchAll(MD_REF)) {
		const target = m[1] ?? "";
		const angled = target.startsWith("<");
		const inner = angled ? target.slice(1, -1) : target;
		const path = inner.split("#")[0] ?? "";
		if (/^[a-z][a-z0-9+.-]*:/i.test(path)) continue;
		const linkpath = angled ? path : decodeLink(path);
		const key = (linkpath.split("/").pop() ?? "").toLowerCase();
		if (!keys.has(key)) continue;
		const start = (m.index ?? 0) + m[0].length - target.length + (angled ? 1 : 0);
		refs.push({ start, end: start + path.length, linkpath, key, to: (name) => (angled ? name : encodeURI(name).replace(/\(/g, "%28").replace(/\)/g, "%29")) });
	}
	if (refs.length === 0) return refs;
	const code = codeRanges(markdown);
	return refs.filter((r) => !code.some(([s, e]) => r.start >= s && r.start < e)).sort((a, b) => a.start - b.start);
}

/**
 * Points every reference to a file named `oldName` at `newName` (file names, not paths); see
 * {@link renameAttachmentRefs}.
 */
export function replaceAttachmentRefs(markdown: string, oldName: string, newName: string, stillResolves?: (linkpath: string) => boolean): string {
	return renameAttachmentRefs(markdown, [{ oldName, newName }], stillResolves);
}

/**
 * Points the references to renamed files at their new names, all in one pass: each reference is
 * changed once, to the new name of the file it named, so a new name that is another file's old
 * name is not renamed again. Only the file name changes (a folder in front of it is dropped, since
 * it can be out of date); the subpath, label, `!` and link form stay as written. References in
 * code are left alone. `stillResolves`, when given, is asked for each reference's link path
 * (`folder/old` or `old`): a reference that still finds a file is about another file of that
 * name and is left as it is.
 */
export function renameAttachmentRefs(markdown: string, renames: ReadonlyArray<{ oldName: string; newName: string }>, stillResolves?: (linkpath: string) => boolean): string {
	const next = new Map<string, string>();
	for (const r of renames) if (!next.has(r.oldName.toLowerCase())) next.set(r.oldName.toLowerCase(), r.newName);
	let out = "";
	let last = 0;
	for (const ref of attachmentRefs(markdown, new Set(next.keys()))) {
		const name = next.get(ref.key);
		if (name === undefined || ref.start < last || stillResolves?.(ref.linkpath)) continue;
		out += markdown.slice(last, ref.start) + ref.to(name);
		last = ref.end;
	}
	return out + markdown.slice(last);
}

/** Whether the note refers to a file of one of these names, in any form {@link renameAttachmentRefs} rewrites. */
export function refersToAttachment(markdown: string, names: string | readonly string[]): boolean {
	const keys = new Set((typeof names === "string" ? [names] : names).map((n) => n.toLowerCase()));
	return attachmentRefs(markdown, keys).length > 0;
}

/**
 * New name for an attachment when its course is renamed: recordings are named
 * `<course> <date> <time>.ext`, so a file whose name starts with the old course name followed by
 * a space (or `-`/`_`) gets the new name in its place. Null when the name does not start with it.
 */
export function renamedAttachment(fileName: string, fromCourse: string, toCourse: string): string | null {
	const from = safeFileName(fromCourse);
	const to = safeFileName(toCourse);
	if (from === to || fileName.length <= from.length) return null;
	if (fileName.slice(0, from.length).toLowerCase() !== from.toLowerCase()) return null;
	if (!/^[ _-]/.test(fileName.slice(from.length))) return null;
	return `${to}${fileName.slice(from.length)}`;
}

export const SECTION_TODO = "TODO";
/** A marker of the Tasks plugin with its date: a check mark alone is also how people write pros and cons. */
const TASK_DATE = /(?:📅|🛫|✅|⏳|➕|❌)\uFE0F?\s*\d{4}-\d{2}-\d{2}/u;

/**
 * Pulls task lines out of notes: `- [ ] …` / `- [x] …` checkboxes and bullets carrying
 * Tasks-plugin markers (📅 due, 🛫 start, ✅ done, …). Returns the notes without them and the
 * tasks normalised to checkbox items (✅ or [x] → checked), metadata kept.
 */
export function extractTodos(markdown: string): { remaining: string; todos: string[] } {
	const todos: string[] = [];
	const kept: string[] = [];
	for (const line of markdown.split("\n")) {
		const m = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
		const body = m?.[3]?.trim() ?? "";
		const isCheckbox = m?.[2] !== undefined;
		const isTask = !!m && body.length > 0 && (isCheckbox || TASK_DATE.test(body));
		if (!isTask) {
			kept.push(line);
			continue;
		}
		const done = m[2]?.toLowerCase() === "x" || /✅/u.test(body);
		todos.push(`- [${done ? "x" : " "}] ${body}`);
	}
	return { remaining: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), todos };
}

/** Takes the tasks out of what the student wrote under My notes of a lecture note, also those under headings of their own. */
export function takeOwnTodos(markdown: string): { markdown: string; todos: string[] } {
	const lines = markdown.split("\n");
	const own = ownLines(lines, 2);
	const { remaining, todos } = extractTodos(own ? lines.slice(...own).join("\n") : "");
	if (!own || todos.length === 0) return { markdown, todos };
	return { markdown: [...lines.slice(0, own[0]), "", ...(remaining ? [remaining, ""] : []), ...lines.slice(own[1])].join("\n"), todos };
}

/**
 * Appends tasks to the `## TODO` section (created at the end when missing), skipping ones already
 * there. `again`: an open task is added also when the list has a ticked one in the same words (last
 * week's "Do the reading"); for tasks that are taken out of a note, which would be nowhere otherwise.
 */
export function addTodos(markdown: string, todos: string[], again = false): string {
	const existing = sectionBody(markdown, `## ${SECTION_TODO}`) ?? "";
	const words = (l: string): string => l.replace(/^-\s*\[[ xX]\]\s*/, "").trim();
	const isDone = (l: string): boolean => /^-\s*\[[xX]\]/.test(l);
	const there = existing.split("\n").filter((l) => words(l));
	const fresh = todos.filter((t) => !there.some((l) => words(l) === words(t) && !(again && isDone(l) && !isDone(t))));
	if (fresh.length === 0) return ensureTodoSection(markdown);
	// Replace rather than append so the list stays one contiguous block (no blank line between items).
	const merged = [...existing.split("\n").filter((l) => l.trim().length > 0), ...fresh];
	return upsertSection(markdown, `## ${SECTION_TODO}`, merged.join("\n"), "replace");
}

/** Makes sure the course note ends with a `## TODO` section. */
export function ensureTodoSection(markdown: string): string {
	if (findSection(markdown.split("\n"), `## ${SECTION_TODO}`)) return markdown;
	return upsertSection(markdown, `## ${SECTION_TODO}`, "");
}
