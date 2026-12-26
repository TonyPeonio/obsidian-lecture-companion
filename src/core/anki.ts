// Flashcards out of the notes, as a text file Anki imports (File → Import). The file says itself
// which deck and columns it has, so there is nothing to set in Anki's dialog, and importing it
// again updates the cards that are there (Anki matches on the first field). Pure.

import { toAnkiMath } from "./maths";
import { SECTION_FLASHCARDS, type Flashcard } from "./flashcards";

/**
 * The `Question::Answer` lines under every Flashcards heading of a note (a course note that holds
 * its lectures as date sections has one for each). The scheduling comments the Spaced Repetition
 * plugin adds are not part of a card.
 */
export function flashcardsOfNote(markdown: string): Flashcard[] {
	const out: Flashcard[] = [];
	let inside = false;
	for (const raw of markdown.split(/\r?\n/)) {
		const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
		if (heading) {
			inside = (heading[1] ?? "").toLowerCase() === SECTION_FLASHCARDS.toLowerCase();
			continue;
		}
		if (!inside) continue;
		const line = raw.replace(/<!--.*?-->/g, "").trim();
		const at = line.indexOf("::");
		if (at <= 0) continue;
		const question = line.slice(0, at).trim();
		const answer = line.slice(at + 2).replace(/^:/, "").trim();
		if (question && answer) out.push({ question, answer });
	}
	return out;
}

export interface AnkiNote extends Flashcard {
	/** YYYY-MM-DD, or "". */
	date: string;
}

/** Anki's tags hold no spaces. */
export function ankiTag(text: string): string {
	return text.trim().replace(/[\s"]+/g, "_").replace(/::+/g, "_").replace(/^_+|_+$/g, "");
}

function field(text: string): string {
	const one = toAnkiMath(text.replace(/[\t\r\n]+/g, " ").trim());
	// A field with a quote, or a line that starts like a header, is quoted the way CSV does it.
	return /"/.test(one) || one.startsWith("#") ? `"${one.replace(/"/g, '""')}"` : one;
}

/** The import file for one course. A question that comes up in two lectures is one card, the later answer. */
export function ankiFile(course: string, notes: AnkiNote[]): string {
	const byQuestion = new Map<string, AnkiNote>();
	for (const n of notes) byQuestion.set(n.question.toLowerCase(), n);
	const deck = course.replace(/::+/g, ":").replace(/[\t\r\n]+/g, " ").trim() || "Lectures";
	const head = ["#separator:tab", "#html:false", "#notetype:Basic", `#deck:${deck}`, "#columns:Front\tBack\tTags", "#tags column:3"];
	const lines = [...byQuestion.values()].map((n) => [field(n.question), field(n.answer), ["lecture-companion", ankiTag(course), n.date].filter(Boolean).join(" ")].join("\t"));
	return `${[...head, ...lines].join("\n")}\n`;
}
