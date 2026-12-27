// Flashcards from a summary's review questions: one extra model call answers them from the
// transcript (after a lecture too long for one call, a second one answers from the summary's
// notes what the cut transcript could not), and the cards are written as `Question::Answer`
// lines (the Spaced Repetition plugin's single-line format). Pure functions plus thin calls
// through the Ollama client.

import { extractCitations } from "./faithfulness";
import { sectionBody } from "./notes";
import type { ChatClient, ChatMessage } from "./ollama";
import { charsPerToken, contextBudgetChars, indentOf, timeRange } from "./sectioned";
import { fitToContext, stripThinkTags, type SummaryConfig, tidyAnswer } from "./summarize";
import { hasTypedNotes, withoutTypedNotes } from "./transcript";

export const SECTION_FLASHCARDS = "Flashcards";
/** Tag the Spaced Repetition plugin looks for by default; written at the top of the section. */
export const FLASHCARDS_TAG = "#flashcards";
/** The model's reply for a question the material does not answer; such questions get no card. */
export const NOT_COVERED = "Not covered";

export interface Flashcard {
	question: string;
	answer: string;
}

export interface FlashcardInput {
	course: string;
	date: string;
	/** The summary the review questions come from. */
	summary: string;
	/** Markdown transcript (or the student's notes) to ground the answers in. */
	transcript: string;
	slideText?: string;
	/** The request the summary was just made with and the model's answer to it (`SummaryResult.conversation`). */
	conversation?: ChatMessage[];
}

/** The questions under "Questions to review": numbered or bulleted lines, timestamps and emphasis removed. */
export function extractReviewQuestions(summary: string): string[] {
	const body = sectionBody(summary, "Questions to review") ?? "";
	const out: string[] = [];
	for (const raw of body.split("\n")) {
		const m = /^\s*(?:\d+[.)]|[-*+])\s+(.*)$/.exec(raw);
		const q = m ? cardText(m[1] ?? "") : "";
		if (q && !/^_[^_]*_$/.test(q)) out.push(q);
	}
	return out;
}

/** One line of card text: no timestamps, emphasis or links, no `::` (the card separator), single spaces. */
export function cardText(text: string): string {
	return text
		.replace(/\s*\[\d{1,2}:\d{2}(?::\d{2})?\]/g, "")
		.replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, "$2")
		.replace(/\*\*|__|`/g, "")
		.replace(/:{2,}/g, ":")
		.replace(/\s+/g, " ")
		.trim()
		// "Explain this term:" would make "…:::…", which is another separator.
		.replace(/\s*:$/, "");
}

function systemPrompt(): string {
	return `You write flashcard answers for a student's own review.
You are given the transcript of a lecture (speech recognition output, so names and terms may be misspelled; use the slide text to correct them), the slide text when available, and numbered review questions.
Answer each question in one or two plain sentences (at most 40 words) using only what the transcript or slides say. Do not add anything that is not in them. Write in sentence case, in the language of the lecture, without markdown, bullets, quotes or timestamps.
If the transcript and slides do not answer a question, answer exactly: ${NOT_COVERED}
Output exactly one line per question, in the form "<number>. <answer>", in the same order, and nothing else.`;
}

/** The request that answers the questions from the transcript, cut to the context budget when it does not fit. Unchanged since 0.3.3. */
export function buildFlashcardMessages(input: FlashcardInput, questions: string[], numCtx: number): ChatMessage[] {
	const fitted = fitToContext({ course: input.course, date: input.date, transcript: input.transcript, slideText: input.slideText }, numCtx);
	const parts = [`Course: ${input.course}`, `Date: ${input.date}`];
	if (fitted.slideText) parts.push("", "## Slide text", "", fitted.slideText);
	parts.push("", "## Transcript", "", fitted.transcript, "", "## Questions", "", ...questions.map((q, i) => `${i + 1}. ${q}`));
	return [
		{ role: "system", content: systemPrompt() },
		{ role: "user", content: parts.join("\n") },
	];
}

/**
 * The same request as the next turn of the conversation the summary was just made in, or null when
 * that cannot be. A server that has read the lecture for the summary does not read it again then:
 * without a graphics card reading takes minutes, and a request that begins with other instructions
 * starts over. Not when the student typed notes into the transcript (an answer says what the lecture
 * said, and the conversation holds those lines), nor when the window has no room for one more turn.
 * The server does read its own answer then, so a lecture not much longer than its summary gains
 * nothing (measured: 42 s instead of 50 s to ask on its own after ten minutes of lecture) and is asked about on its own.
 */
export function buildFlashcardFollowUp(input: FlashcardInput, questions: string[], numCtx: number): ChatMessage[] | null {
	const before = input.conversation;
	const answer = before?.[before.length - 1]?.content ?? "";
	if (!before || input.transcript.length < MIN_TIMES_ITS_SUMMARY * answer.length || hasTypedNotes(input.transcript)) return null;
	const ask = [
		"Now write flashcard answers for the student's own review. These are the questions:",
		"",
		...questions.map((q, i) => `${i + 1}. ${q}`),
		"",
		"Answer each question in one or two plain sentences (at most 40 words) using only what the transcript (or the student's notes) and the slides above say. Do not add anything that is not in them. Write in sentence case, in the language of the questions, without markdown, bullets, quotes or timestamps.",
		`If they do not answer a question, answer exactly: ${NOT_COVERED}`,
		'Output exactly one line per question, in the form "<number>. <answer>", in the same order, and nothing else: no sections and no headings this time.',
	].join("\n");
	const messages: ChatMessage[] = [...before, { role: "user", content: ask }];
	return messages.reduce((n, m) => n + m.content.length, ANSWERS_CHARS) <= numCtx * charsPerToken(input.transcript) ? messages : null;
}

const MIN_TIMES_ITS_SUMMARY = 3;

/** Room kept for the answers to five questions of at most 40 words. */
const ANSWERS_CHARS = 1500;

// ------------------------------------------------------------ a lecture too long for one call

/** The sections of a summary that are not notes on the lecture. */
const NOT_NOTES: ReadonlySet<string> = new Set(["in one sentence", "questions to review", "left out of this summary", "flashcards"]);

/** The body of a summary: its sections without the one sentence, the review questions and the "left out" note. */
export function summaryNotes(summary: string): string {
	const out: string[] = [];
	let keep = true;
	for (const line of summary.split("\n")) {
		const heading = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
		if (heading) keep = !NOT_NOTES.has((heading[1] ?? "").toLowerCase());
		if (keep) out.push(line);
	}
	return out.join("\n").trim();
}

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;

/**
 * Makes notes fit `maxChars` by leaving out bullets at even intervals, so every section and every
 * stretch of the lecture keeps some: the bullets of a section are in lecture order, and cutting
 * its end would again drop the end of the lecture. A bullet is left out or kept together with
 * what is indented under it (the lines it was wrapped onto, the bullets nested under it): counted
 * on its own, a nested bullet could stay when its bullet went and would then read as a detail of
 * the bullet before.
 */
export function thinNotes(notes: string, maxChars: number): string {
	if (notes.length <= maxChars) return notes;
	const lines = notes.split("\n");
	for (let keep = 0.9; keep > 0.02; keep *= 0.9) {
		let i = 0;
		/** Indentation of the bullet the indented lines below belong to (-1: none), and whether it is kept. */
		let top = -1;
		let kept = true;
		const text = lines
			.filter((l) => {
				if (top >= 0 && l.trim() && indentOf(l) > top) return kept;
				if (!LIST_LINE.test(l)) {
					if (l.trim()) top = -1;
					return !/^\s+\S/.test(l);
				}
				i++;
				top = indentOf(l);
				kept = Math.floor(i * keep) > Math.floor((i - 1) * keep);
				return kept;
			})
			.join("\n");
		if (text.length <= maxChars) return text;
	}
	return notes.slice(0, maxChars);
}

/**
 * The notes that can answer what the cut transcript cannot, or null when there are none (the
 * transcript fits one call, or the summary holds nothing more than the cut transcript does).
 * A lecture too long for one call was summarized in parts, and the body of that summary is the
 * notes on all its parts, with the review questions written from those notes alone. Cut to the
 * context budget, the transcript ends before the lecture does, and a question about the rest got
 * no card. The notes cover the whole lecture in one call. They count only when they cite a time
 * after the last paragraph the cut transcript holds, which is how a summary made in parts is
 * told from one made by a single cut call (an older summary, or the student's own notes): that
 * one knows nothing the cut transcript does not.
 */
export function flashcardNotes(input: FlashcardInput, numCtx: number): string | null {
	const fitted = fitToContext({ course: input.course, date: input.date, transcript: input.transcript, slideText: input.slideText }, numCtx);
	if (fitted.transcript === input.transcript.trim()) return null;
	const readUntil = timeRange(fitted.transcript).toSec;
	if (readUntil === null) return null;
	const notes = summaryNotes(input.summary);
	return extractCitations(notes).some((c) => c.sec > readUntil) ? notes : null;
}

function notesSystemPrompt(): string {
	return `You write flashcard answers for a student's own review.
The lecture was too long to read at once. You are given the notes taken on its consecutive parts, in lecture order under each heading (the [mm:ss] or [h:mm:ss] at the end of a bullet says where in the lecture it was said), and numbered review questions.
Answer each question in one or two plain sentences (at most 40 words) using only what the notes say. Do not add anything that is not in them. Write in sentence case, in the language of the notes, without markdown, bullets, quotes or timestamps.
If the notes do not answer a question, answer exactly: ${NOT_COVERED}
Output exactly one line per question, in the form "<number>. <answer>", in the same order, and nothing else.`;
}

/** The request that answers, from the notes of a summary made in parts (`flashcardNotes`), the questions the cut transcript left open; notes over the budget are thinned evenly. */
export function buildNotesFlashcardMessages(input: FlashcardInput, notes: string, questions: string[], numCtx: number): ChatMessage[] {
	const numbered = questions.map((q, i) => `${i + 1}. ${q}`);
	const room = Math.max(1000, contextBudgetChars(numCtx, notes) - numbered.join("\n").length - 200);
	const parts = [`Course: ${input.course}`, `Date: ${input.date}`, "", "## Notes on the whole lecture", "", thinNotes(notes, room), "", "## Questions", "", ...numbered];
	return [
		{ role: "system", content: notesSystemPrompt() },
		{ role: "user", content: parts.join("\n") },
	];
}

/**
 * Numbered answers out of the model's reply: `1. …`, `1) …`, `**1.** …`, `A1: …`, `Answer 1: …`;
 * text on the lines after a number belongs to that answer. Returns answers by question number.
 */
export function parseFlashcardAnswers(reply: string, questions = 0): Map<number, string> {
	const out = new Map<number, string>();
	let current: number | null = null;
	const unnumbered: string[] = [];
	for (const raw of stripThinkTags(reply).split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const m = /^(?:\*\*)?(?:(?:Q|A|Answer|Question)\s*)?(\d{1,3})(?:\*\*)?\s*[.):\-–—]\s*(?:\*\*)?\s*(.*)$/i.exec(line);
		if (m) {
			current = Number(m[1]);
			out.set(current, cardText(m[2] ?? ""));
			continue;
		}
		if (current !== null && !/^#{1,6}\s/.test(line)) {
			const prev = out.get(current) ?? "";
			out.set(current, cardText(`${prev} ${line}`));
		} else {
			unnumbered.push(line);
		}
	}
	// qwen3.5:4b leaves out every number now and then in Japanese: one line for each question is in their order.
	if (out.size === 0 && unnumbered.length === questions) unnumbered.forEach((line, i) => out.set(i + 1, cardText(line.replace(/^[-*+]\s+/, ""))));
	return out;
}

/** Pairs questions with their answers; questions the model could not answer get no card. */
export function pairFlashcards(questions: string[], answers: Map<number, string>): Flashcard[] {
	const cards: Flashcard[] = [];
	questions.forEach((question, i) => {
		const answer = answers.get(i + 1)?.trim() ?? "";
		if (!answer || new RegExp(`^${NOT_COVERED}\\b`, "i").test(answer)) return;
		cards.push({ question: cardText(question), answer: cardText(answer) });
	});
	return cards;
}

/**
 * The Flashcards section with these cards in place of the plugin's earlier ones, which answer the review questions
 * of its summaries (this one, and those before it: `made`). Everything else in the section is the student's and stays below.
 */
export function withOwnCards(cards: Flashcard[], section: string, summaries: readonly string[], made: readonly string[] = []): string {
	const asked = new Set([...summaries.flatMap(extractReviewQuestions), ...made]);
	let ours = false;
	const own = section.split("\n").filter((line) => {
		// Under a card, the schedule that Spaced Repetition wrote for it.
		if (ours && /^\s*<!--SR:.*-->\s*$/.test(line)) return false;
		const at = line.indexOf("::");
		ours = line.trim() === FLASHCARDS_TAG || (at > 0 && asked.has(cardText(line.slice(0, at))));
		return !ours;
	});
	return [renderFlashcards(cards), own.join("\n").trim()].filter(Boolean).join("\n\n");
}

/** The `## Flashcards` body: the tag line, then one `Question::Answer` per line. */
export function renderFlashcards(cards: Flashcard[]): string {
	if (cards.length === 0) return "";
	return [FLASHCARDS_TAG, "", ...cards.map((c) => `${cardText(c.question)}::${cardText(c.answer)}`)].join("\n");
}

/**
 * One model call (temperature 0.2, thinking off) that answers the summary's review questions
 * from the transcript. Empty when the summary has no questions or none could be answered.
 * After a lecture too long for one call that request holds the transcript only up to the cut, so
 * a question about the rest comes back "Not covered". Such questions, and only those, are then
 * asked once more in a second call that reads the notes of the summary instead
 * (`flashcardNotes`): the transcript stays the source for everything it can answer, because a
 * card from the notes repeats whatever a note got wrong. A lecture that fits gets the one call
 * it always got. Notes the student typed while recording (`✏` lines) are taken out of the
 * transcript first: an answer says what the lecture said, and those lines are not the lecture.
 * Right after a summary made in one call, the request is the next turn of that conversation
 * (`buildFlashcardFollowUp`).
 */
export async function generateFlashcards(client: ChatClient, cfg: SummaryConfig, given: FlashcardInput, signal?: AbortSignal): Promise<Flashcard[]> {
	const input: FlashcardInput = { ...given, transcript: withoutTypedNotes(given.transcript) };
	const questions = extractReviewQuestions(input.summary);
	if (questions.length === 0 || !input.transcript.trim()) return [];
	const ask = async (messages: ChatMessage[]): Promise<string> =>
		tidyAnswer(
			await client.chat({
				model: cfg.model,
				messages,
				options: { num_ctx: cfg.numCtx, temperature: 0.2 },
				keep_alive: "10m",
				think: false,
				signal,
			}),
		);
	const cards = pairFlashcards(questions, parseFlashcardAnswers(await ask(buildFlashcardFollowUp(given, questions, cfg.numCtx) ?? buildFlashcardMessages(input, questions, cfg.numCtx)), questions.length));
	const notes = flashcardNotes(input, cfg.numCtx);
	if (notes === null) return cards;
	const answered = new Set(cards.map((c) => c.question));
	const open = questions.filter((q) => !answered.has(cardText(q)));
	if (open.length === 0) return cards;
	let reply: string;
	try {
		reply = await ask(buildNotesFlashcardMessages(input, notes, open, cfg.numCtx));
	} catch (err) {
		// Stop ends it. Any other failure of the second call must not cost the cards the first call made.
		if (signal?.aborted || (err instanceof Error && err.name === "AbortError") || cards.length === 0) throw err;
		return cards;
	}
	const more = pairFlashcards(open, parseFlashcardAnswers(reply, open.length));
	// Back in the order of the questions.
	const byQuestion = new Map([...cards, ...more].map((c) => [c.question, c]));
	return questions.flatMap((q) => {
		const card = byQuestion.get(cardText(q));
		return card ? [card] : [];
	});
}
