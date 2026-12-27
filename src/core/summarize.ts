import { toDollars } from "./maths";
import { english, type Translate } from "../i18n-en";
import { citeFromTranscript } from "./cite";
import { lectureLanguage } from "./language";
import { tfidfSimilarities } from "./match";
import type { ChatClient, ChatMessage } from "./ollama";
import { closeFence, formatTimestamp, headingsBelow, sectionBody } from "./notes";
import { betterNotes, contextBudgetChars, judgeNotes, leftOutNote, mergePartNotes, MIN_PART_CHARS, normalizeCitations, notesLackCitations, partTargetChars, rangeLabel, SLIDE_BUDGET_SHARE, splitTranscript, stripOuterFence, trimNotesToBudget, withListMarks, withThousands, type TranscriptPart } from "./sectioned";
import { hasButtonMarks, hasQuestions, hasTypedNotes, markOfLine } from "./transcript";

/**
 * A transcript with less speech than this is not summarized: with 20 seconds of speech and
 * twenty pages of slide text the model summarizes the slides and the summary stops being a
 * record of the lecture. Both limits must be met; seconds are estimated from the paragraph
 * markers (see `transcriptLength`).
 */
export const MIN_TRANSCRIPT_SEC = 45;
export const MIN_TRANSCRIPT_CHARS = 300;
/**
 * Slide text handed to the model is capped at max(SLIDE_TEXT_FLOOR_CHARS, SLIDE_TEXT_RATIO ×
 * transcript characters), keeping the slides whose terms overlap the transcript, so the slides
 * support the transcript instead of replacing it. Not applied when summarizing the student's
 * own notes, where the slides are the fuller source.
 */
export const SLIDE_TEXT_FLOOR_CHARS = 3000;
export const SLIDE_TEXT_RATIO = 3;
/** Speaking rate used to estimate how long the last transcript paragraph lasted (chars per second). */
const CHARS_PER_SECOND = 15;

export interface SummaryInput {
	course: string;
	date: string;
	/** Markdown transcript with [mm:ss] markers, or the student's own notes (see `source`). */
	transcript: string;
	slideText?: string;
	extraInstructions?: string;
	/** What `transcript` is: speech-to-text output (default) or notes the student typed in class. */
	source?: "transcript" | "notes";
	/** A meeting (work, club) is summarized as decisions and action items instead of course material. */
	kind?: "lecture" | "meeting";
	/** Write the summary in this language (empty: the lecture's language). */
	language?: string;
	/** The language that speech recognition is set to, by its English name: for lectures whose words do not tell theirs. */
	spoken?: string;
}

/**
 * The language to ask for a summary in: the one that is set, else the lecture's by name. Asked for
 * "in the language of the lecture" alone, every model tried answered in English (docs/measured.md).
 * "" for a lecture in English, and where the words do not say which language it is.
 */
function summaryLanguage(input: SummaryInput): string {
	const set = input.language?.trim();
	if (set) return set;
	const spoken = lectureLanguage(input.transcript, input.spoken);
	return spoken === "English" ? "" : spoken;
}

/** What the instructions say about it. Deadlines, flashcards and the course note find the summary's parts by the headings. */
function languageRule(input: SummaryInput, language: string): string {
	if (!language) return "";
	const rule = `${languageInstruction(language)} Copy the section headings (###) exactly as they are given above, do not translate them.`;
	return !input.language?.trim() && input.extraInstructions?.trim() ? `${rule} Only if the additional instructions ask for another language, write in that one.` : rule;
}

/** The instruction that sets the output language, or "" for the lecture's own language. */
export function languageInstruction(language: string | undefined): string {
	const l = language?.trim();
	return l ? `Write your whole answer in ${l}, whatever language the source is in; keep names, formulas and [mm:ss] citations as they are.` : "";
}

/** Said again after the transcript, before the student's own instructions: told only at the start, qwen3.5:9b began some summaries in English. */
const languageReminder = (language: string): string[] => (language ? ["", "## Language", "", `Write your answer in ${language}, from the first line on. The section headings (###) stay as they are given.`] : []);

export interface SummaryConfig {
	model: string;
	numCtx: number;
	temperature: number;
	think?: boolean;
}

function systemPrompt(source: "transcript" | "notes", language: string): string {
	const given =
		source === "notes"
			? "You are given the notes a student typed during the lecture (terse, with abbreviations and gaps; expand abbreviations when the meaning is clear) and, when available, the text of the slides."
			: "You are given a transcript (speech recognition output, so names and terms may be misspelled; use the slide text to correct them) and, when available, the text of the slides.";
	const faithful =
		source === "notes"
			? "Do not invent content that is not in the notes or the slides."
			: "The transcript is the only source of what was taught: include nothing that was not said in it. Use the slide text only to spell names and terms correctly and to state precisely what the lecturer was explaining; do not summarize slides the lecturer did not discuss. A short transcript gets a short summary.";
	const timestamps =
		source === "notes"
			? ""
			: `
Every bullet, definition, example, announcement and question ends with the timestamp of the transcript paragraph it comes from, in the form [mm:ss], copied exactly from that paragraph's marker. Never invent, round or interpolate a timestamp, and never cite slides.`;
	return `You summarize university lectures for a student's own notes.
${given}
Write in markdown, in ${language || "the language of the lecture"}, in sentence case (capitalize only the first word of a sentence, bullet or term; names and abbreviations keep the capitals they usually have). Do not add a title or front matter.
${faithful}${timestamps}
Output exactly these sections:
### In one sentence
One plain sentence (at most 25 words, no timestamp) saying what this lecture covered.
### Key points
5 to 12 bullets covering what was taught, in lecture order (fewer when the transcript is short).
### Terms and definitions
Bullets of "**term** — definition" for concepts introduced or defined. Omit the section if there are none.
### Worked examples and formulas
Bullets for any examples, derivations or formulas (use LaTeX between $ signs for math). Omit the section if there are none.
### Announcements and deadlines
Anything about homework, exams, readings or logistics. Omit the section if there are none.
### Questions from class
Questions someone in the room asked and how the lecturer answered, one bullet each ("question → answer"). Omit the section if there are none.
### Questions to review
2 to 5 questions a student should be able to answer after this lecture.`;
}

/** Extra instructions when the transcript carries the student's marks or detected questions. */
export function transcriptHints(transcript: string): string {
	const out: string[] = [];
	if (hasButtonMarks(transcript)) {
		out.push(
			'Lines "**[m:ss]** ⭐ Important" and "**[m:ss]** ❓ Confusing" are marks the student set while listening; they come right after the paragraph that was being said (the mark time is when the button was pressed, so the material is usually in the paragraph just before). Give the material around an Important mark priority in Key points. Explain the material around a Confusing mark more thoroughly than the rest, in plain words and step by step, from what was said (in Key points or Worked examples); add a review question about it. Never cite a mark line\'s own timestamp; cite the paragraph\'s.',
		);
	}
	// A typed note is told like an Important mark (the student flagged this moment), with its words.
	if (hasTypedNotes(transcript)) {
		out.push(
			'Lines "**[m:ss]** ✏ …" are notes the student typed while listening: everything after the ✏ is the student\'s own words, not something that was said. The student flagged this moment as one that matters to them, and the note says why (for example that it will be on the exam, or what they did not follow). A typed note comes right after the paragraph that was being said when the student began to type, so the material it is about is usually in that paragraph or the one before. Give that material priority, and let the note tell you what matters about it: when the note says something will be on the exam or is due, say so with that material; when it says the student did not follow, explain that material in plain words from what was said. Never give a note\'s words as something the lecturer said, never take a fact from a typed note alone, and never cite a typed note line\'s own timestamp; cite the paragraph\'s.',
		);
	}
	if (hasQuestions(transcript)) {
		out.push(
			'Paragraphs that start with "**Q:**" were detected as questions from someone in class (a short turn ending in "?" after a pause; speakers are not identified, so some may be the lecturer asking the room). List the real ones under Questions from class with the lecturer\'s answer from the following paragraphs.',
		);
	}
	return out.join("\n");
}

function meetingPrompt(source: "transcript" | "notes", language: string): string {
	const given =
		source === "notes"
			? "You are given the notes someone typed during the meeting (terse, with abbreviations and gaps; expand abbreviations when the meaning is clear)."
			: "You are given a transcript of the meeting (speech recognition output, so names and terms may be misspelled, and speakers are not labelled; attribute something to a person only when the transcript makes it clear who).";
	const timestamps =
		source === "notes"
			? ""
			: `
Every discussion bullet, decision, action item and open question ends with the timestamp of the transcript paragraph it comes from, in the form [mm:ss], copied exactly from that paragraph's marker. Never invent, round or interpolate a timestamp.`;
	const material = source === "notes" ? "the notes" : "the transcript";
	return `You summarize meetings (work, clubs, project teams) for one attendee's own notes.
${given}
Write in markdown, in ${language || "the language of the meeting"}, in sentence case (capitalize only the first word of a sentence or bullet; names and abbreviations keep the capitals they usually have). Include nothing that is not in ${material}. Do not add a title or front matter.${timestamps}
Output exactly these sections:
### In one sentence
One plain sentence (at most 25 words, no timestamp) saying what this meeting was about and its main outcome.
### Overview
2 to 4 sentences: what the meeting was for and where things stand now.
### Discussion
4 to 10 bullets on the topics discussed, in order.
### Decisions
Bullets for what was agreed or decided. Omit the section if nothing was decided.
### Action items
One checkbox per task someone agreed to do, in the form "- [ ] **Owner** — task (due date if one was said)". Leave out the owner when it is not clear who. Omit the section if there are none.
### Open questions
Things left unresolved or to follow up on. Omit the section if there are none.`;
}

/**
 * How much speech a markdown transcript holds: characters of spoken text (markers and audio
 * embeds removed) and an estimate of seconds, the last paragraph's start plus its length at
 * `CHARS_PER_SECOND` (paragraph markers give start times only). The times of a second recording in
 * the same note begin at 0:00 again: the lengths of all recordings are added up.
 */
export function transcriptLength(transcript: string): { seconds: number; chars: number } {
	let chars = 0;
	let before = 0;
	let lastStart = 0;
	let lastChars = 0;
	for (const raw of transcript.split("\n")) {
		const line = raw.trim();
		if (!line || /^!\[\[[^\]]*\]\]$/.test(line) || /^_[^_]*_$/.test(line)) continue;
		// What the student typed or marked is not speech: neither its words nor its time say how much was said.
		if (markOfLine(line)) continue;
		const m = /^(?:\*\*)?\[(\d{1,2}):(\d{2})(?::(\d{2}))?\](?:\*\*)?\s*(.*)$/.exec(line);
		const text = m ? (m[4] ?? "") : line;
		if (m) {
			const [a, b, c] = [Number(m[1]), Number(m[2]), m[3] === undefined ? null : Number(m[3])];
			const start = c === null ? a * 60 + b : a * 3600 + b * 60 + c;
			// The next recording begins.
			if (start === 0 || start < lastStart) before += lastStart + lastChars / CHARS_PER_SECOND;
			lastStart = start;
			lastChars = 0;
		}
		chars += text.length;
		lastChars += text.length;
	}
	return { seconds: before + lastStart + lastChars / CHARS_PER_SECOND, chars };
}

/** Why a transcript is too short to summarize (see MIN_TRANSCRIPT_SEC), or null when it is long enough. */
export function tooShortToSummarize(transcript: string, tr: Translate = english): string | null {
	const { seconds, chars } = transcriptLength(transcript);
	if (seconds >= MIN_TRANSCRIPT_SEC && chars >= MIN_TRANSCRIPT_CHARS) return null;
	return tr("notice.tooShort", { seconds: Math.round(seconds) });
}

/**
 * Caps slide text at `maxChars`, keeping whole slides (`--- Page n ---` / `--- Slide n ---`
 * blocks, else paragraphs) in order of TF-IDF overlap with the transcript, then restoring
 * document order. Returns the text unchanged when it fits.
 */
export function capSlideText(slideText: string, transcript: string, maxChars: number): string {
	const text = slideText.trim();
	if (text.length <= maxChars) return text;
	const blocks = slideBlocks(text);
	return renderSlides(blocks, pickSlides(blocks, transcript, maxChars));
}

/** Whole slides (`--- Page n ---` / `--- Slide n ---` blocks, else paragraphs) of a slide text. */
function slideBlocks(text: string): string[] {
	return text.split(/\n(?=--- (?:Page|Slide) \d+ ---)/).flatMap((b) => (b.includes("--- ") ? [b] : b.split(/\n{2,}/))).map((b) => b.trim()).filter(Boolean);
}

/** Indices of the slides that fit `maxChars`, taken in order of TF-IDF overlap with the transcript. */
function pickSlides(blocks: string[], transcript: string, maxChars: number): Set<number> {
	const scores = tfidfSimilarities(transcript, blocks);
	const order = blocks.map((_, i) => i).sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0) || a - b);
	const keep = new Set<number>();
	let used = 0;
	for (const i of order) {
		const len = (blocks[i] ?? "").length + 1;
		if (used + len > maxChars) continue;
		keep.add(i);
		used += len;
	}
	return keep;
}

function renderSlides(blocks: string[], keep: Set<number>): string {
	const kept = blocks.filter((_, i) => keep.has(i));
	return `${kept.join("\n")}${kept.length < blocks.length ? `\n(… ${blocks.length - kept.length} slides without overlap with the transcript left out)` : ""}`;
}

/**
 * What a single call carries: the old one-call path, kept for input that fits (see
 * `planSummary`, which decides between one call and a sectioned summary and reports what a cut
 * here leaves out) and for flashcards. Budget: `contextBudgetChars`.
 * For a transcript (not notes) the slide text is first capped relative to the transcript (SLIDE_TEXT_RATIO).
 */
export function fitToContext(input: SummaryInput, numCtx: number): { transcript: string; slideText: string; truncated: boolean } {
	const budgetChars = contextBudgetChars(numCtx, input.transcript);
	let slideText = input.slideText?.trim() ?? "";
	let transcript = input.transcript.trim();
	let truncated = false;
	if (input.source !== "notes" && slideText) {
		const capped = capSlideText(slideText, transcript, Math.max(SLIDE_TEXT_FLOOR_CHARS, SLIDE_TEXT_RATIO * transcript.length));
		if (capped !== slideText) truncated = true;
		slideText = capped;
	}
	const slideBudget = Math.min(slideText.length, Math.floor(budgetChars * SLIDE_BUDGET_SHARE));
	if (slideText.length > slideBudget) {
		slideText = `${slideText.slice(0, slideBudget)}\n(… slide text truncated)`;
		truncated = true;
	}
	const transcriptBudget = budgetChars - slideText.length;
	if (transcript.length > transcriptBudget) {
		transcript = `${transcript.slice(0, transcriptBudget)}\n(… transcript truncated here)`;
		truncated = true;
	}
	return { transcript, slideText, truncated };
}

export function buildSummaryMessages(input: SummaryInput, numCtx: number): ChatMessage[] {
	const fitted = fitToContext(input, numCtx);
	const meeting = input.kind === "meeting";
	const parts = [meeting ? `Meeting: ${input.course}` : `Course: ${input.course}`, `Date: ${input.date}`];
	if (fitted.slideText) parts.push("", "## Slide text", "", fitted.slideText);
	const language = summaryLanguage(input);
	parts.push("", input.source === "notes" ? (meeting ? "## Notes" : "## Student's notes") : "## Transcript", "", fitted.transcript, ...languageReminder(language));
	if (input.extraInstructions?.trim()) parts.push("", meeting ? "## Additional instructions" : "## Additional instructions from the student", "", input.extraInstructions.trim());
	const source = input.source ?? "transcript";
	const hints = source === "transcript" ? transcriptHints(fitted.transcript) : "";
	const system = [meeting ? meetingPrompt(source, language) : systemPrompt(source, language), languageRule(input, language)].filter(Boolean).join("\n");
	return [
		{ role: "system", content: hints ? `${system}\n${hints}` : system },
		{ role: "user", content: parts.join("\n") },
	];
}

// ------------------------------------------------------------ sectioned summary

/** One part of a transcript too long for one call, with the slide text that goes with it. */
export interface PlannedPart extends TranscriptPart {
	slideText: string;
}

export interface SummaryPlan {
	/** "single": one call with the usual prompt. "sectioned": notes on each part, then one merging call. */
	mode: "single" | "sectioned";
	/** Characters of input one call may carry (`contextBudgetChars`). */
	budgetChars: number;
	/** The parts of a sectioned summary, in order; empty for a single call. */
	parts: PlannedPart[];
	/** What cannot be given to the model, one sentence each; written under the summary. */
	omissions: string[];
}

/**
 * Decides how a lecture is summarized. Input that fits the budget of one call gets that one
 * call, exactly as before. A transcript that does not fit is split at paragraph boundaries into
 * parts of at most PART_TARGET_CHARS that each fit next to their slide text (the slides that
 * overlap that part most, up to SLIDE_BUDGET_SHARE of the budget). Whatever still cannot be given to the model is listed in
 * `omissions` with its size. The student's own notes carry no timestamps and stay on the single
 * call; a cut there is reported instead.
 */
export function planSummary(input: SummaryInput, numCtx: number): SummaryPlan {
	const budgetChars = contextBudgetChars(numCtx, input.transcript);
	const transcript = input.transcript.trim();
	const slides = input.slideText?.trim() ?? "";
	const notes = input.source === "notes";
	const slideBudget = Math.floor(budgetChars * SLIDE_BUDGET_SHARE);
	const window = `the context window of ${numCtx} tokens`;
	const fitted = fitToContext(input, numCtx);
	const transcriptCut = fitted.transcript !== transcript;
	if (notes || !transcriptCut) {
		const omissions: string[] = [];
		let relevant = slides;
		if (!notes && slides) {
			// The cap that keeps slides from replacing a short transcript (see SLIDE_TEXT_RATIO) leaves slides out too.
			const cap = Math.max(SLIDE_TEXT_FLOOR_CHARS, SLIDE_TEXT_RATIO * transcript.length);
			relevant = capSlideText(slides, transcript, cap);
			if (relevant !== slides) {
				const blocks = slideBlocks(slides);
				const kept = pickSlides(blocks, transcript, cap);
				const chars = blocks.reduce((n, b, i) => (kept.has(i) ? n : n + b.length), 0);
				omissions.push(`Slide text: ${blocks.length - kept.size} of ${blocks.length} slides (${withThousands(chars)} of ${withThousands(slides.length)} characters) were not given to the model: slide text may be at most ${SLIDE_TEXT_RATIO} times as long as the transcript, and these share the fewest terms with it.`);
			}
		}
		if (relevant.length > slideBudget) {
			omissions.push(`Slide text: the last ${withThousands(relevant.length - slideBudget)} of ${withThousands(relevant.length)} characters were not given to the model; slides may take ${Math.round(SLIDE_BUDGET_SHARE * 100)}% of ${window}.`);
		}
		if (transcriptCut) {
			const kept = Math.max(0, budgetChars - fitted.slideText.length);
			omissions.push(`Notes: the last ${withThousands(transcript.length - kept)} of ${withThousands(transcript.length)} characters were not read; they did not fit ${window}.`);
		}
		return { mode: "single", budgetChars, parts: [], omissions };
	}
	const extra = input.extraInstructions?.trim().length ?? 0;
	const partBudget = Math.max(MIN_PART_CHARS, Math.min(partTargetChars(input.transcript), budgetChars - Math.min(slides.length, slideBudget) - extra));
	const blocks = slides ? slideBlocks(slides) : [];
	const used = new Set<number>();
	const parts = splitTranscript(transcript, partBudget).map((part): PlannedPart => {
		if (!slides) return { ...part, slideText: "" };
		const cap = Math.min(slideBudget, Math.max(SLIDE_TEXT_FLOOR_CHARS, SLIDE_TEXT_RATIO * part.text.length));
		const keep = slides.length <= cap ? new Set(blocks.map((_, i) => i)) : pickSlides(blocks, part.text, cap);
		for (const i of keep) used.add(i);
		return { ...part, slideText: slides.length <= cap ? slides : renderSlides(blocks, keep) };
	});
	const omissions: string[] = [];
	const unused = blocks.filter((_, i) => !used.has(i));
	if (unused.length > 0) {
		const chars = unused.reduce((n, b) => n + b.length, 0);
		omissions.push(`Slide text: ${unused.length} of ${blocks.length} slides (${withThousands(chars)} of ${withThousands(slides.length)} characters) were not given to the model with any part of the transcript; slides may take ${Math.round(SLIDE_BUDGET_SHARE * 100)}% of ${window}.`);
	}
	return { mode: "sectioned", budgetChars, parts, omissions };
}

const PART_TIMESTAMPS = "ends with the timestamp of the transcript paragraph it comes from, in the form [mm:ss] or [h:mm:ss], copied exactly from that paragraph's marker. Never invent, round or interpolate a timestamp";

/** System prompt for the notes on one part of a long lecture or meeting. */
function partPrompt(kind: "lecture" | "meeting", index: number, count: number, language: string): string {
	if (kind === "meeting") {
		return `You take notes on one part of a long meeting (work, clubs, project teams) for one attendee. The meeting is too long to read at once: this is part ${index + 1} of ${count}, and your bullets go into the summary as they are, next to those of the other parts, so each must stand on its own.
You are given this part of the transcript (speech recognition output, so names and terms may be misspelled, and speakers are not labelled; attribute something to a person only when the transcript makes it clear who).
Write in markdown, in ${language || "the language of the meeting"}, in sentence case (capitalize only the first word of a sentence or bullet; names and abbreviations keep the capitals they usually have). Include nothing that is not in the transcript. Do not add a title, an introduction or a closing remark.
Every bullet ${PART_TIMESTAMPS}.
Output these sections, leaving out any that has nothing in this part:
### Discussion
4 to 10 bullets on the topics discussed in this part, in order, spread over the whole part.
### Decisions
Bullets for what was agreed or decided.
### Action items
One checkbox per task someone agreed to do, in the form "- [ ] **Owner** — task (due date if one was said)", followed by the timestamp. Leave out the owner when it is not clear who.
### Open questions
Things left unresolved or to follow up on.`;
	}
	return `You take notes on one part of a long university lecture for a student. The lecture is too long to read at once: this is part ${index + 1} of ${count}, and your bullets go into the summary as they are, next to those of the other parts, so each must stand on its own.
You are given this part of the transcript (speech recognition output, so names and terms may be misspelled; use the slide text to correct them) and, when available, the text of the slides.
Write in markdown, in ${language || "the language of the lecture"}, in sentence case (capitalize only the first word of a sentence, bullet or term; names and abbreviations keep the capitals they usually have). Do not add a title, an introduction or a closing remark.
The transcript is the only source of what was taught: include nothing that was not said in it. Use the slide text only to spell names and terms correctly and to state precisely what the lecturer was explaining; do not summarize slides the lecturer did not discuss.
Every bullet ${PART_TIMESTAMPS}, and never cite slides.
Output these sections, leaving out any that has nothing in this part:
### Key points
5 to 10 bullets covering what was taught in this part, in lecture order, spread over the whole part.
### Terms and definitions
Bullets of "**term** — definition" for concepts introduced or defined.
### Worked examples and formulas
Bullets for any examples, derivations or formulas (use LaTeX between $ signs for math).
### Announcements and deadlines
Anything about homework, exams, readings or logistics.
### Questions from class
Questions someone in the room asked and how the lecturer answered, one bullet each ("question → answer").`;
}

/** The sections the notes on a part have; their bullets go into the summary as they are (`mergePartNotes`). */
const LECTURE_PART_SECTIONS = ["Key points", "Terms and definitions", "Worked examples and formulas", "Announcements and deadlines", "Questions from class"] as const;
const MEETING_PART_SECTIONS = ["Discussion", "Decisions", "Action items", "Open questions"] as const;

/**
 * System prompt for the last call of a sectioned summary. The cited bullets of the summary are
 * the notes on the parts, joined in code, so no timestamp passes through the model a second
 * time (a 9B model asked to rewrite the notes of four parts invented timestamps for 8 of 49
 * citations; bench/0.3.3-lc-summary-thirds-45k.md). The model writes only what needs the whole lecture: the one
 * sentence and the review questions (for a meeting, the sentence and the overview).
 */
function closingPrompt(kind: "lecture" | "meeting", count: number, language: string): string {
	const given = (what: string): string =>
		`This ${what} was too long to read at once. You are given the notes taken on its ${count} consecutive parts; they are already the body of the summary. Write only the two sections that are still missing, in markdown, in ${language || "the language of the notes"}, in sentence case. Use nothing that is not in the notes, do not repeat the notes and do not write timestamps.`;
	if (kind === "meeting") {
		return `You summarize meetings (work, clubs, project teams) for one attendee's own notes.
${given("meeting")}
Output exactly these two sections and nothing else:
### In one sentence
One plain sentence (at most 25 words) saying what this meeting was about and its main outcome.
### Overview
2 to 4 sentences: what the meeting was for and where things stand now, from its first part to its last.`;
	}
	return `You summarize university lectures for a student's own notes.
${given("lecture")}
Output exactly these two sections and nothing else:
### In one sentence
One plain sentence (at most 25 words) saying what this lecture covered, from its first part to its last.
### Questions to review
3 to 6 questions a student should be able to answer after this lecture, spread over all its parts.`;
}

/**
 * The summary of a sectioned run: the sentence (and a meeting's overview) the last call wrote,
 * the merged notes as the body, then the review questions. A section the model did not write is
 * left out; an answer without headings is taken as the sentence.
 */
export function assembleSummary(written: string, body: string, kind: "lecture" | "meeting"): string {
	const answer = withListMarks(stripOuterFence(written));
	const given = answer.split(/^\s*#{1,6}\s+/m).slice(1);
	const asked = ["In one sentence", kind === "meeting" ? "Overview" : "Questions to review"];
	const section = (heading: string): string => {
		const named = sectionBody(answer, heading)?.trim();
		if (named || given.length !== asked.length) return named ?? "";
		// Two sections were asked for and two were written, this one under another heading (a translated one).
		const [title = "", ...lines] = given[asked.indexOf(heading)]?.split("\n") ?? [];
		return asked.some((h) => h.toLowerCase() === title.trim().toLowerCase()) ? "" : lines.join("\n").trim();
	};
	const bare = given.length > 0 ? "" : (answer.split("\n").find((l) => l.trim())?.trim() ?? "");
	const sentence = section("In one sentence") || bare;
	const out: string[] = [];
	if (sentence) out.push(`### In one sentence\n${sentence}`);
	if (kind === "meeting" && section("Overview")) out.push(`### Overview\n${section("Overview")}`);
	if (body) out.push(body);
	if (kind === "lecture" && section("Questions to review")) out.push(`### Questions to review\n${section("Questions to review")}`);
	return out.join("\n\n");
}

function partHeading(index: number, count: number, part: { fromSec: number | null; toSec: number | null }): string {
	const range = rangeLabel(part);
	return `part ${index + 1} of ${count}${range ? ` (${range})` : ""}`;
}

/** The rule the second request for a part's notes repeats (it is in the system prompt of both requests), with the part's own first marker as the example. */
export function partReminder(part: { fromSec: number | null }): string {
	const example = part.fromSec === null ? "" : ` For example, a bullet taken from the first paragraph of this part ends with [${formatTimestamp(part.fromSec)}].`;
	return `Every bullet in every section, the definitions included, must end with the timestamp of the transcript paragraph it comes from, in square brackets, copied from that paragraph's marker: [mm:ss] or [h:mm:ss].${example}`;
}

/** At most this much of the first answer is shown back to the model in the second request (less with a small context window). */
const PREVIOUS_NOTES_CHARS = 1500;

/**
 * The second request for a part's notes, made when the first answer came back empty or with too
 * few timestamps (`previous` is that answer). With an answer to show, the first request is
 * followed by the start of that answer as the model's turn and by a turn that says how many of
 * its bullets lack a timestamp and asks for the notes again. With an empty answer, or for a part
 * without paragraph markers (nothing to cite), it is the first request as it was.
 * Basis (bench/0.4.0-retry-probe.md, qwen3.5:9b, part 2 of the benchmark transcript, three
 * answers per form): shown its uncited answer and told what is missing, the model cited every
 * bullet in 3 of 3 answers; asked the first request again unchanged, in 2 of 3; with the rule
 * repeated in a section after the transcript, in none of 3 (1 bullet of 110), which is why the
 * rule is not appended to the first request.
 */
export function buildPartRetryMessages(input: SummaryInput, part: PlannedPart, index: number, count: number, previous: string, numCtx: number): ChatMessage[] {
	const first = buildPartMessages(input, part, index, count);
	const [system, user] = first;
	const j = judgeNotes(previous);
	// Headings with nothing under them are an empty answer too: there is no bullet to count.
	if (part.fromSec === null || j.items === 0 || !system || !user) return first;
	const room = Math.min(PREVIOUS_NOTES_CHARS, Math.floor(contextBudgetChars(numCtx, part.text) / 20));
	const shown: string[] = [];
	let length = 0;
	for (const line of previous.trim().split("\n")) {
		if (length + line.length + 1 > room) break;
		shown.push(line);
		length += line.length + 1;
	}
	const cut = shown.length < previous.trim().split("\n").length;
	return [
		system,
		user,
		{ role: "assistant", content: `${shown.join("\n")}${cut ? "\n…" : ""}`.trim() || "…" },
		{ role: "user", content: `These notes cannot be used: ${j.items - j.cited} of their ${j.items} ${j.items === 1 ? "bullet has" : "bullets have"} no timestamp. Write the notes on this part again, from the transcript above, with the same sections. ${partReminder(part)}` },
	];
}

/** The messages that turn part `index` (0-based) of a sectioned summary into timestamped notes. */
export function buildPartMessages(input: SummaryInput, part: PlannedPart, index: number, count: number): ChatMessage[] {
	const meeting = input.kind === "meeting";
	const user = [meeting ? `Meeting: ${input.course}` : `Course: ${input.course}`, `Date: ${input.date}`];
	if (part.slideText) user.push("", "## Slide text", "", part.slideText);
	const language = summaryLanguage(input);
	user.push("", `## Transcript, ${partHeading(index, count, part)}`, "", part.text, ...languageReminder(language));
	if (input.extraInstructions?.trim()) user.push("", meeting ? "## Additional instructions" : "## Additional instructions from the student", "", input.extraInstructions.trim());
	const system = [partPrompt(meeting ? "meeting" : "lecture", index, count, language), languageRule(input, language), transcriptHints(part.text)].filter(Boolean).join("\n");
	return [
		{ role: "system", content: system },
		{ role: "user", content: user.join("\n") },
	];
}

/** The messages of the last call of a sectioned summary: the notes on all parts (`notes[i]` belongs to `parts[i]`) and the request for the sentence and the review questions. */
export function buildMergeMessages(input: SummaryInput, parts: { fromSec: number | null; toSec: number | null }[], notes: string[]): ChatMessage[] {
	const meeting = input.kind === "meeting";
	const user = [meeting ? `Meeting: ${input.course}` : `Course: ${input.course}`, `Date: ${input.date}`];
	notes.forEach((text, i) => {
		const part = parts[i] ?? { fromSec: null, toSec: null };
		user.push("", `## Notes on ${partHeading(i, notes.length, part)}`, "", text.trim() || "(no notes for this part)");
	});
	const language = summaryLanguage(input);
	user.push(...languageReminder(language));
	if (input.extraInstructions?.trim()) user.push("", meeting ? "## Additional instructions" : "## Additional instructions from the student", "", input.extraInstructions.trim());
	const system = [closingPrompt(meeting ? "meeting" : "lecture", notes.length, language), languageRule(input, language)].filter(Boolean).join("\n");
	return [
		{ role: "system", content: system },
		{ role: "user", content: user.join("\n") },
	];
}

/** Where a sectioned summary is: reading one part, or merging the notes. Not reported for a single call. */
export interface SummaryProgress {
	step: "part" | "merge";
	/** The part being read, from 1 (for "merge": the number of parts). */
	part: number;
	parts: number;
	/** The stretch of the lecture the part covers (first and last paragraph marker). */
	fromSec: number | null;
	toSec: number | null;
	/** The part is being read a second time: its first notes came back empty or with too few timestamps. */
	again?: boolean;
	/** With `again`: the first answer held no notes at all (else it had too few timestamps). */
	empty?: boolean;
}

/** "Reading part 2 of 3 (48:12 to 1:36:02)" / "Reading part 2 of 3 again (…): the first notes had too few timestamps" / "… again (…): the first answer was empty" / "Merging the notes on 3 parts into one summary". */
export function progressLabel(p: SummaryProgress, tr: Translate = english): string {
	if (p.step === "merge") return tr("panel.merging", { parts: p.parts });
	const range = p.fromSec === null || p.toSec === null ? "" : tr("panel.range", { from: formatTimestamp(p.fromSec), to: formatTimestamp(p.toSec) });
	return tr(!p.again ? "panel.reading" : p.empty ? "panel.readingAgainEmpty" : "panel.readingAgain", { part: p.part, parts: p.parts, range });
}

export interface SummaryResult {
	/** The summary, with a "Left out of this summary" block at the end when something was left out. */
	text: string;
	/** Chat calls made. */
	calls: number;
	/** Parts the transcript was read in (1 for a single call, 0 when there was nothing to summarize). */
	parts: number;
	/** What was not given to the model, as written under the summary. */
	omissions: string[];
	/** The notes on each part of a sectioned summary (empty for a single call). */
	partNotes: string[];
	/** The parts (from 1) whose notes were asked for a second time. */
	askedAgain: number[];
	/** The request of a summary made in one call and the model's answer to it, for what is asked next. */
	conversation?: ChatMessage[];
}

/**
 * Summarizes a lecture or meeting: one call when the input fits the context budget, else notes
 * on each part of the transcript (see `planSummary`), which become the body of the summary, and
 * one more call for the one-sentence summary and the review questions. Only the last call
 * streams through `onDelta`; `onProgress` says which part is being read.
 * The notes on a part are judged as they come back (`judgeNotes`): timestamps in another form
 * are rewritten (`normalizeCitations`), points without one, or with one
 * at which nothing of them was said, get the time of the paragraph their words are in (`citeFromTranscript`), and when nothing came back or fewer than MIN_CITED_SHARE
 * of the bullets cite a time even so, the part is asked for once more (`buildPartRetryMessages`: the
 * model is shown its answer and told what is missing); the better of the two answers is kept (`betterNotes`), and when that one still
 * falls short the summary says so at its end. A part of a transcript without paragraph markers
 * has nothing to cite and is asked again only when it came back empty.
 * A part is asked for at most twice, so a summary in N parts makes at most 2N + 1 calls. When the
 * second request fails for another reason than Stop, the first answer is kept and the summary
 * goes on; Stop (the signal) rejects with the client's AbortError at whichever request is running.
 */
export async function summarizeLectureDetailed(
	client: ChatClient,
	cfg: SummaryConfig,
	input: SummaryInput,
	onDelta?: (text: string) => void,
	signal?: AbortSignal,
	onProgress?: (progress: SummaryProgress) => void,
): Promise<SummaryResult> {
	if (!input.transcript.trim() && !input.slideText?.trim()) return { text: "", calls: 0, parts: 0, omissions: [], partNotes: [], askedAgain: [] };
	let calls = 0;
	/** The last answer ended because the server had no room for more. */
	let cutOff = false;
	const chat = async (messages: ChatMessage[], stream: boolean): Promise<string> => {
		calls++;
		cutOff = false;
		const text = await client.chat({
			model: cfg.model,
			messages,
			options: { num_ctx: cfg.numCtx, temperature: cfg.temperature },
			keep_alive: "10m",
			think: cfg.think,
			signal,
			onDelta: stream ? onDelta : undefined,
			onCutOff: () => (cutOff = true),
		});
		// The fence around the whole answer comes off first: with it, the last fence would look like a block that is left open.
		// Twice for one that was cut off in a code block inside that fence: the first pass closes the outer one, the second the inner.
		const unwrap = (answer: string): string => closeFence(stripOuterFence(answer));
		return unwrap(unwrap(tidyAnswer(text).trim()));
	};
	const endMissing = (what: string): string => `${what} was cut off by the chat server before it was complete, most often because the context window is too small (${cfg.numCtx} tokens are asked for); its end is missing.`;
	const withNote = (text: string, omissions: string[]): string => (text && omissions.length > 0 ? `${headingsBelow(text, 2)}\n\n${leftOutNote(omissions)}` : text);
	const plan = planSummary(input, cfg.numCtx);
	if (plan.mode === "single") {
		const messages = buildSummaryMessages(input, cfg.numCtx);
		const written = await chat(messages, true);
		const answer = stripOuterFence(written);
		const text = input.source === "notes" ? answer : withTimes(answer, input.transcript);
		const omissions = [...plan.omissions, ...(cutOff ? [endMissing("The summary")] : [])];
		return { text: withNote(text, omissions), calls, parts: 1, omissions, partNotes: [], askedAgain: [], conversation: [...messages, { role: "assistant", content: written }] };
	}
	const count = plan.parts.length;
	const omissions = [...plan.omissions];
	const partNotes: string[] = [];
	const askedAgain: number[] = [];
	for (let i = 0; i < count; i++) {
		const part = plan.parts[i];
		if (!part) continue;
		const progress = { step: "part" as const, part: i + 1, parts: count, fromSec: part.fromSec, toSec: part.toSec };
		const ask = async (messages: ChatMessage[]): Promise<string> => {
			const text = withTimes(stripOuterFence(await chat(messages, false)), part.text);
			// Headings with nothing under them are no notes: nothing of them would reach the summary.
			return judgeNotes(text).items === 0 ? "" : text;
		};
		// A part without paragraph markers has no timestamp to cite: only an empty answer is short of anything.
		const short = (text: string): boolean => (part.fromSec === null ? !text : notesLackCitations(judgeNotes(text)));
		onProgress?.(progress);
		let notes = await ask(buildPartMessages(input, part, i, count));
		/** The answer that is kept was cut off. */
		let cut = cutOff;
		/** Why the second request gave no answer, when it failed. */
		let failed = "";
		if (short(notes)) {
			askedAgain.push(i + 1);
			onProgress?.({ ...progress, again: true, empty: !notes });
			try {
				const kept = betterNotes(notes, await ask(buildPartRetryMessages(input, part, i, count, notes, cfg.numCtx)));
				if (kept !== notes) cut = cutOff;
				notes = kept;
			} catch (err) {
				// Stop ends the summary here. Any other failure of the second request must not cost the
				// first answer, which is in hand: it is kept, and the summary says what happened.
				if (signal?.aborted || (err instanceof Error && err.name === "AbortError") || !notes) throw err;
				failed = err instanceof Error ? err.message : String(err);
			}
		}
		if (notes && cut) omissions.push(endMissing(`The answer about ${partHeading(i, count, part)}`));
		if (!notes) {
			omissions.push(`The model returned no notes for ${partHeading(i, count, part)}, so that stretch is missing from the summary.`);
		} else if (short(notes)) {
			const j = judgeNotes(notes);
			const second = failed ? `and the second request for this part failed (${failed})` : "also after asking the model a second time";
			omissions.push(`Timestamps: ${j.items - j.cited} of the ${j.items} ${j.items === 1 ? "line" : "lines"} of notes on ${partHeading(i, count, part)} cite no time, ${second}; they are in the summary as the model wrote them.`);
		}
		partNotes.push(notes);
	}
	if (partNotes.every((n) => !n)) return { text: "", calls, parts: count, omissions, partNotes, askedAgain };
	const kind = input.kind === "meeting" ? "meeting" : "lecture";
	// The body of the summary: every bullet of every part under its section, as the model wrote it, timestamps untouched.
	const body = mergePartNotes(partNotes, kind === "meeting" ? MEETING_PART_SECTIONS : LECTURE_PART_SECTIONS) || partNotes.filter(Boolean).join("\n\n");
	// The last call only reads the notes to write the sentence and the questions; notes too long
	// for it are trimmed for that reading alone, the summary keeps every bullet. The room for the
	// notes is the budget less the rest of that message: a heading per part (dozens of parts with
	// a small window) and the student's instructions.
	const frame = (buildMergeMessages(input, plan.parts, partNotes.map((n) => (n ? "x" : "")))[1]?.content ?? "").length;
	const view = trimNotesToBudget(partNotes, Math.max(MIN_PART_CHARS, plan.budgetChars - frame)).notes;
	const last = plan.parts[count - 1];
	onProgress?.({ step: "merge", part: count, parts: count, fromSec: plan.parts[0]?.fromSec ?? null, toSec: last?.toSec ?? null });
	const written = await chat(buildMergeMessages(input, plan.parts, view), true);
	if (cutOff) omissions.push(endMissing("The last answer (the one-sentence summary and what is asked for with it)"));
	return { text: withNote(assembleSummary(written, body, kind), omissions), calls, parts: count, omissions, partNotes, askedAgain };
}

/** The model's timestamps in the form the plugin reads, points as lists, and a time for the points it gave none or a wrong one. */
export function withTimes(text: string, transcript: string): string {
	return citeFromTranscript(withListMarks(normalizeCitations(text, transcript)), transcript).text;
}

/** `summarizeLectureDetailed`, returning only the summary text. */
export async function summarizeLecture(
	client: ChatClient,
	cfg: SummaryConfig,
	input: SummaryInput,
	onDelta?: (text: string) => void,
	signal?: AbortSignal,
	onProgress?: (progress: SummaryProgress) => void,
): Promise<string> {
	return (await summarizeLectureDetailed(client, cfg, input, onDelta, signal, onProgress)).text;
}

/**
 * Some models leak <think>…</think> into content when thinking is not separated. With the opening tag
 * in the model's template only the closing one arrives; without a closing one the answer never came.
 */
export function stripThinkTags(text: string): string {
	return text
		// Not a tag between backticks: that is the lecture speaking about it.
		.replace(/(?:(?<!`)<think>|<think>(?!`))[\s\S]*?(?:(?<!`)<\/think>|<\/think>(?!`))\s*/g, "")
		.replace(/^[\s\S]*(?:(?<!`)<\/think>|<\/think>(?!`))\s*/, "")
		.replace(/^\s*<think>[\s\S]*$/, "");
}

/** An answer as the note takes it: no reasoning, formulas between $ signs, headings that are only headings ("### **Key points**"). */
export function tidyAnswer(text: string): string {
	return toDollars(stripThinkTags(text)).replace(/^(#{1,6}[ \t]+)\*\*([^*\n]+?):?\*\*:?[ \t]*$/gm, "$1$2");
}
