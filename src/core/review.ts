// Exam review notes: one note that gathers a course's lectures in a date range: each lecture's
// one-sentence summary and key points, every term defined, and every review question, each with a
// link back to its lecture, then the moments the student marked confusing or important while
// recording. Optionally an overview written by the model goes on top. Pure.

import type { ChatMessage } from "./ollama";
import { formatTimestamp, oneLineSummary, sectionBody } from "./notes";
import { languageInstruction } from "./summarize";
import { parseTranscript, type ParsedParagraph } from "./transcript";

export interface ReviewLecture {
	/** Vault path of the lecture note. */
	path: string;
	date: string;
	/** The lecture's Summary section. */
	summary: string;
	/** The lecture's Transcript section, read for the moments the student marked (⭐ / ❓). Left out or empty: no marks. */
	transcript?: string;
}

/** A moment the student marked while recording, with what was being said. */
export interface MarkedMoment {
	/** The mark's kind as the transcript has it ("important", "confusing"; a kind this file does not know is carried along and not printed). */
	kind: string;
	/** Seconds into the recording when the mark was set. */
	at: number;
	/** The paragraph spoken right after the mark, else the nearest one; empty when the transcript has no words around it. */
	text: string;
}

/** The sections of the review note that list marks, in the order they are written. */
const MARK_SECTIONS: readonly { kind: string; heading: string }[] = [
	{ kind: "confusing", heading: "Marked confusing" },
	{ kind: "important", heading: "Marked important" },
];

/**
 * The marks of a parsed transcript (`parseTranscript`), each with the paragraph it is about.
 * A mark line is written after the paragraph that was being said when the button was pressed, so
 * the paragraph spoken right after the mark is the one below it: that one is taken. When there is
 * none (the mark is the last line, or a "not transcribed" line or another recording follows), the
 * paragraph above is. A mark set before the first words is written after them: then they are
 * what was spoken right after it. Other marks and "not transcribed" lines are never quoted.
 */
export function markedMoments(paragraphs: ParsedParagraph[]): MarkedMoment[] {
	const spoken = (p: ParsedParagraph | undefined): p is ParsedParagraph => !!p && !p.mark && !p.gap;
	const out: MarkedMoment[] = [];
	paragraphs.forEach((p, i) => {
		if (!p.mark) return;
		const kind: string = p.mark;
		let before: ParsedParagraph | undefined;
		for (let j = i - 1; j >= 0 && !before; j--) if (spoken(paragraphs[j])) before = paragraphs[j];
		// The next line that is not a mark; a paragraph that starts earlier than the mark belongs to another recording in the same note.
		let next: ParsedParagraph | undefined;
		for (let j = i + 1; j < paragraphs.length && !next; j++) if (!paragraphs[j]?.mark) next = paragraphs[j];
		const after = spoken(next) && next.start >= p.start ? next : undefined;
		let later: ParsedParagraph | undefined;
		for (let j = i + 1; j < paragraphs.length && !later; j++) {
			const q = paragraphs[j];
			if (spoken(q) && q.start >= p.start) later = q;
		}
		const pick = before && before.start >= p.start ? before : (after ?? before ?? later);
		out.push({ kind, at: p.start, text: pick?.text.replace(/\s+/g, " ").trim() ?? "" });
	});
	return out;
}

export interface ReviewInput {
	course: string;
	from: string;
	to: string;
	lectures: ReviewLecture[];
	overview?: string;
}

/** `<folder>/<course>/Review <from>–<to>.md` (the course folder, as `courseDir`). */
export function reviewNotePath(courseDir: string, from: string, to: string): string {
	return `${courseDir.replace(/\/+$/, "")}/Review ${from}–${to}.md`;
}

/** Lectures whose date is within [from, to] (inclusive, ISO dates; empty bounds are open). */
export function lecturesInRange<T extends { date: string }>(lectures: T[], from: string, to: string): T[] {
	return lectures.filter((l) => (!from || l.date >= from) && (!to || l.date <= to)).sort((a, b) => a.date.localeCompare(b.date));
}

/** Bullet lines of a summary subsection, without `[mm:ss]` citations (they point into the lecture's own recording). */
export function sectionBullets(summary: string, heading: string): string[] {
	const body = sectionBody(summary, heading);
	if (!body) return [];
	return body
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => /^[-*+]\s+/.test(l) && !/^_[^_]*_$/.test(l))
		.map((l) => l.replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "").replace(/\s*\[\d{1,3}:\d{2}(?::\d{2})?\]/g, "").trim())
		.filter(Boolean);
}

function link(path: string, label: string): string {
	return `[[${path.replace(/\.md$/, "")}|${label}]]`;
}

/** The review note's markdown. */
export function buildReviewNote(input: ReviewInput): string {
	const lines: string[] = [
		"---",
		`course: "${input.course.replace(/"/g, '\\"')}"`,
		`from: ${input.from}`,
		`to: ${input.to}`,
		"tags:",
		"  - review",
		"---",
		"",
	];
	if (input.overview?.trim()) lines.push("## Overview", "", input.overview.trim(), "");
	lines.push("## Lectures", "");
	const terms: { term: string; def: string; refs: string[] }[] = [];
	const questions: string[] = [];
	const classQuestions: string[] = [];
	const marked: { kind: string; line: string }[] = [];
	if (input.lectures.length === 0) lines.push("_No lectures in this range._", "");
	for (const l of input.lectures) {
		const ref = link(l.path, l.date);
		lines.push(`### ${ref}`, "");
		const sentence = oneLineSummary(l.summary);
		if (sentence) lines.push(sentence, "");
		const points = sectionBullets(l.summary, "Key points");
		if (points.length) lines.push(...points.map((p) => `- ${p}`), "");
		if (!sentence && !points.length) lines.push("_Not summarized yet._", "");
		for (const t of sectionBullets(l.summary, "Terms and definitions")) {
			const m = /^\*\*([^*]+)\*\*\s*[—–:-]+\s*(.*)$/.exec(t);
			const term = (m?.[1] ?? t).trim();
			const def = (m?.[2] ?? "").trim();
			const existing = terms.find((x) => x.term.toLowerCase() === term.toLowerCase());
			if (existing) {
				if (!existing.refs.includes(ref)) existing.refs.push(ref);
				if (!existing.def && def) existing.def = def;
			} else terms.push({ term, def, refs: [ref] });
		}
		for (const q of sectionBullets(l.summary, "Questions to review")) questions.push(`- ${q} (${ref})`);
		for (const q of sectionBullets(l.summary, "Questions from class")) classQuestions.push(`- ${q} (${ref})`);
		// The time is the mark's own, as in the lecture's transcript, where clicking it plays the recording.
		for (const m of l.transcript ? markedMoments(parseTranscript(l.transcript)) : []) marked.push({ kind: m.kind, line: `- ${ref} [${formatTimestamp(m.at)}]${m.text ? ` — ${m.text}` : ""}` });
	}
	if (terms.length) {
		lines.push("## Terms and definitions", "");
		for (const t of terms.sort((a, b) => a.term.localeCompare(b.term))) lines.push(`- **${t.term}**${t.def ? ` — ${t.def}` : ""} (${t.refs.join(", ")})`);
		lines.push("");
	}
	if (questions.length) lines.push("## Questions to review", "", ...questions, "");
	if (classQuestions.length) lines.push("## Questions from class", "", ...classQuestions, "");
	// One section per kind of mark, left out when the range has none of that kind. A kind without a section here is not written.
	for (const section of MARK_SECTIONS) {
		const rows = marked.filter((m) => m.kind === section.kind).map((m) => m.line);
		if (rows.length) lines.push(`## ${section.heading}`, "", ...rows, "");
	}
	return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

/** Prompt for the overview at the top of a review note: from the lectures' summaries only. */
export function buildReviewOverviewMessages(input: Omit<ReviewInput, "overview">, maxChars = 24_000, language?: string): ChatMessage[] {
	const parts: string[] = [`Course: ${input.course}`, `Lectures from ${input.from} to ${input.to}`, ""];
	for (const l of input.lectures) {
		const s = [oneLineSummary(l.summary) ?? "", ...sectionBullets(l.summary, "Key points").map((p) => `- ${p}`)].filter(Boolean).join("\n");
		if (s) parts.push(`## ${l.date}`, s, "");
	}
	let user = parts.join("\n");
	if (user.length > maxChars) user = `${user.slice(0, maxChars)}\n(… truncated)`;
	return [
		{
			role: "system",
			content:
				`You help a student review for an exam. From the lecture summaries given, write an overview of what this part of the course covered: 1 short paragraph on the big picture and how the lectures connect, then 4 to 8 bullets naming the main themes a student should master, in course order. Use only what is in the summaries. Markdown, sentence case, no title, no timestamps.${language?.trim() ? ` ${languageInstruction(language)}` : ""}`,
		},
		{ role: "user", content: user },
	];
}
