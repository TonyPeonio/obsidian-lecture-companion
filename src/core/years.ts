// Last year's course and this year's often have one name. What tells them apart is the long break: more
// than two months between the last lecture and the day the new course begins, or its first lecture.

import { dateHeading, SECTION_MY_NOTES, SECTION_SLIDES, SECTION_SUMMARY, SECTION_TODO, SECTION_TRANSCRIPT, stripFrontmatter } from "./notes";

const LONG_BREAK_DAYS = 60;

/** The date (YYYY-MM-DD) in the heading of a lecture: a date and any words after it, or as the "Date heading" setting writes it. "" for any other heading. */
export function lectureDateOf(heading: string, template: string): string {
	const date = /\b20\d\d-\d\d-\d\d\b/.exec(heading)?.[0] ?? "";
	return heading.startsWith(date) || heading === dateHeading(template, date).replace(/^#+\s*/, "") ? date : "";
}

/** Does a long break (of more than `days`) lie between the last lecture and this later day (YYYY-MM-DD)? False when one of them is not known. */
export function afterLongBreak(lastLecture: string | undefined, day: string | undefined, days = LONG_BREAK_DAYS): boolean {
	return Date.parse(day ?? "") - Date.parse(lastLecture ?? "") > days * 86_400_000;
}

/** What a note has of a day: nothing but slides, something more, or neither ("": a link to the lecture's own note, or a bare heading). */
export type DayContent = "slides" | "more" | "";

/** What a note has of each of its days: the day it has as its name, and those in its headings (see {@link lectureDateOf}). */
export function contentOfDays(name: string, markdown: string, template: string): Map<string, DayContent> {
	const text = markdown.replace(/\r\n/g, "\n");
	const lines = stripFrontmatter(text).split("\n");
	const headings = headingsOf(lines);
	const properties = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
	return byDay([
		[lectureDateOf(name, template), /^(audio|video):/m.test(properties) ? "more" : contentOf(lines)],
		...headings.flatMap(({ line, level, text: heading }): [string, DayContent][] => {
			const day = lectureDateOf(heading, template);
			if (!day) return [];
			const next = headings.find((h) => h.line > line && h.level <= level);
			const content = contentOf(lines.slice(line + 1, next?.line));
			return [[day, content === "slides" && !endsDay(next?.text, template) ? "more" : content]];
		}),
	]);
}

interface Lines {
	position: { start: { line: number }; end: { line: number } };
}
/** What Obsidian knows of a note without reading it (its CachedMetadata). */
export interface KnownOfNote {
	headings?: (Lines & { heading: string; level: number })[];
	sections?: (Lines & { type: string })[];
	embeds?: Lines[];
	links?: Lines[];
}

/**
 * The same for a note with a section for every lecture, as far as Obsidian knows it without reading it.
 * It has the kind and the lines of each block, not the words: a deck is its embed with its link in the
 * next line, and may have a callout under it. In doubt, a day has more than slides.
 */
export function contentByCache({ headings = [], sections = [], embeds = [], links = [] }: KnownOfNote, template: string): Map<string, DayContent> {
	const begins = (items: Lines[], line: number) => items.some((item) => item.position.start.line === line);
	const isDeck = (block?: Lines & { type: string }) => block?.type === "paragraph" && begins(embeds, block.position.start.line) && block.position.end.line === block.position.start.line + 1 && begins(links, block.position.end.line);
	return byDay(
		headings.flatMap(({ heading, level, position: { start } }, i): [string, DayContent][] => {
			const day = lectureDateOf(heading, template);
			if (!day) return [];
			const next = headings.slice(i + 1).find((h) => h.level <= level);
			const end = next?.position.start.line ?? Infinity;
			const isInside = ({ position }: Lines) => position.start.line > start.line && position.start.line < end;
			const inside = headings.filter(isInside);
			if (inside.length === 0) return [[day, ""]];
			if (!inside.every((h) => h.heading === SECTION_SLIDES) || !endsDay(next?.heading, template)) return [[day, "more"]];
			const blocks = sections.filter((s) => s.type !== "heading" && isInside(s));
			return [[day, blocks.length > 0 && blocks.every((b, n) => isDeck(b) || (b.type === "callout" && isDeck(blocks[n - 1]))) ? "slides" : "more"]];
		}),
	);
}

/** Does this heading end what a note has of a day? The next day does, and the lists of a course note. Another one is the user's, or that of a note that was imported: it belongs to the day. */
function endsDay(heading: string | undefined, template: string): boolean {
	return heading === undefined || lectureDateOf(heading, template) !== "" || ["Lectures", "Meetings", SECTION_TODO].includes(heading);
}

/** A day can be in a note more than once: something more anywhere is what counts, and then slides. */
function byDay(found: [string, DayContent][]): Map<string, DayContent> {
	const days = new Map<string, DayContent>();
	for (const [day, content] of found) if (day && days.get(day) !== "more") days.set(day, content || (days.get(day) ?? ""));
	return days;
}

/**
 * These days without the ones that have nothing but slides and lie around the day a course began: slides
 * are filed for it before its first lecture. `notes`: what each of the notes has of its days.
 */
export function withoutEarlySlides(days: string[], notes: (Map<string, DayContent> | undefined)[], began: string | undefined): string[] {
	return days.filter((day) => {
		if (!began || afterLongBreak(day, began) || afterLongBreak(began, day)) return true;
		const has = notes.map((note) => note?.get(day));
		return has.includes("more") || !has.includes("slides");
	});
}

function headingsOf(lines: string[]): { line: number; level: number; text: string }[] {
	let inFence = false;
	return lines.flatMap((text, line) => {
		if (/^\s*(```|~~~)/.test(text)) inFence = !inFence;
		const m = inFence ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(text);
		return m ? [{ line, level: (m[1] ?? "").length, text: m[2] ?? "" }] : [];
	});
}

/** A deck as slidesToMarkdown writes it: its embed, its link with the title and the source, and its text in a callout. (Another link in that line is the user's.) */
const DECK = /^!\[\[(?:[^\]|\n]*\/)?([^\]|/\n]+)\]\]\n\[\[(?:[^\]|\n]*\/)?\1\|(?![^\n]*\[\[)[^\n]*\]\](?: — Canvas · [^\n]*)?(?:\n+> \[!note\][-+]? Slide text:[^\n]*(?:\n>[^\n]*)*)?$/gm;
/** The link to a lecture's own note in the course note. */
const LECTURE_LINK = /^- \[\[[^\]|\n]+\|20\d\d-\d\d-\d\d lecture\]\]$/gm;

/** The plugin writes a lecture's sections before there is anything for them. Only what it writes for slides is taken for slides: a picture, a recording or a quote among them is the user's. */
function contentOf(lines: string[]): DayContent {
	const [top = "", ...sections] = lines
		.map((l) => l.trim())
		.join("\n")
		.split(/(?:^|\n)#{1,6}[ \t]+/);
	const isEmpty = (text: string) => text.replace(/^_No \w+ yet\._$/gm, "").trim() === "";
	if (!isEmpty(top.replace(LECTURE_LINK, ""))) return "more";
	let content: DayContent = "";
	for (const section of sections) {
		const [heading = "", ...body] = section.split("\n");
		const text = body.join("\n");
		if (![SECTION_SLIDES, SECTION_SUMMARY, SECTION_TRANSCRIPT, SECTION_MY_NOTES].includes(heading)) return "more";
		if (!isEmpty(heading === SECTION_SLIDES ? text.replace(DECK, "") : text)) return "more";
		if (heading === SECTION_SLIDES) content = "slides";
	}
	return content;
}
