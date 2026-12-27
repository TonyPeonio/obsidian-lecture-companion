// Notes typed while recording (`**[23:10]** ✏ this proof is on the exam`): how the line is
// written and read back whatever the student typed, that everything that reads a transcript takes
// it for the student's words and not for speech, the time a note gets, and that it survives a
// pause, a recording that is audio only, an unload and a crash. No Obsidian, no Whisper, no model:
// a recorder that speaks on demand, a vault and a journal in memory.

import { readFileSync } from "fs";
import { TFile } from "obsidian";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApi, type LectureIndex } from "../src/api";
import { conventionsBlock, SHARED_LINES, STUDENT_LINES } from "../src/core/agent-bridge";
import { alignTranscriptToSlides } from "../src/core/align";
import type { BatteryReading, BatterySource } from "../src/core/battery";
import { checkSummary, parseTranscriptLines } from "../src/core/faithfulness";
import { buildFlashcardMessages, generateFlashcards } from "../src/core/flashcards";
import { rankSlides } from "../src/core/match";
import { sectionBody, SECTION_TRANSCRIPT, upsertSection } from "../src/core/notes";
import type { ChatRequest, OllamaClient } from "../src/core/ollama";
import { parseOpenRecording, recoverInterrupted, recoveryNotice, type AudioSink, type OpenRecording, type RecordingJournal, type RecoveryIO } from "../src/core/recording";
import { applyGapFills, fillGaps } from "../src/core/retranscribe";
import { buildReviewNote } from "../src/core/review";
import { MIN_PART_CHARS, splitTranscript } from "../src/core/sectioned";
import { buildSummaryMessages, tooShortToSummarize, transcriptHints, transcriptLength } from "../src/core/summarize";
import {
	cleanTypedNote,
	findGaps,
	findTimestamps,
	gapLine,
	hasButtonMarks,
	hasMarks,
	hasQuestions,
	hasTypedNotes,
	MARK_LABELS,
	markLine,
	markOfLine,
	parseTranscript,
	renderTranscript,
	timeMarker,
	TYPED_NOTE_MAX_CHARS,
	typedNoteOfLine,
	typedNotesOf,
	withoutTypedNotes,
} from "../src/core/transcript";
import { translationChunks } from "../src/core/translate";
import { DRAFT_IDLE_SEC, NoteDraft, recordingTimeInsert } from "../src/core/typed-note";
import type LectureCompanionPlugin from "../src/main";
import type { LectureRecorder, RecorderCallbacks, RecorderOptions } from "../src/recorder";
import { cleanTranscript, LectureSession } from "../src/session";
import { DEFAULT_SETTINGS, type LectureCompanionSettings } from "../src/settings";

const note = (at: number, text: string): string => markLine({ at, kind: "note", text });

// ------------------------------------------------------------------ the line

describe("a typed note's line", () => {
	it("is written like a mark, with the words after the pencil", () => {
		expect(note(1390, "this proof is on the exam")).toBe("**[23:10]** ✏ this proof is on the exam");
		expect(note(3725, "x")).toBe("**[1:02:05]** ✏ x");
		expect(MARK_LABELS.note).toBe("✏");
		expect(markOfLine("**[23:10]** ✏ this proof is on the exam")).toBe("note");
		expect(typedNoteOfLine("  **[23:10]** ✏ this proof is on the exam  ")).toEqual({ at: 1390, text: "this proof is on the exam" });
		// The ⭐/❓ marks are read as before.
		expect(markOfLine("**[0:12]** ⭐ Important")).toBe("important");
		expect(markOfLine("**[0:12]** ❓ Confusing")).toBe("confusing");
		expect(typedNoteOfLine("**[0:12]** ⭐ Important")).toBeNull();
	});

	it("gives back whatever was typed: bold signs, brackets, times, and text that reads like another kind of line", () => {
		const odd = [
			"**really** important",
			"see [[Lecture 3]] and [the book](https://example.com)",
			"compare with [12:30] and **[1:02:03]**",
			"⭐ Important",
			"❓ Confusing",
			"⚠ Not transcribed (0:00–end)",
			"**Q:** will this be on the exam?",
			"![[rec.webm]]",
			"_Recording…_",
			"# not a heading",
			"> not a quote",
			"- [ ] ask about problem 3",
			"a] b[ c** d* e_ f` g| h\\ i<br> j",
			"✏ a pencil of my own",
			"x · [[Sorting.pdf#page=2|slide 2]]",
			"שלום 你好 مرحبا 🙂👩‍🔬",
			"`code` and <b>html</b> and <!-- a comment",
		];
		for (const text of odd) {
			const line = note(75, text);
			expect(line.split("\n")).toHaveLength(1);
			expect(typedNoteOfLine(line)).toEqual({ at: 75, text });
			expect(markOfLine(line)).toBe("note");
			// One line of a transcript, between two paragraphs: read back as a note, nothing else, and nothing bleeds.
			const parsed = parseTranscript(["**[1:00]** Before.", "", line, "", "**[1:30]** After."].join("\n"));
			expect(parsed).toEqual([
				{ start: 60, text: "Before.", line: 0 },
				{ start: 75, text, mark: "note", line: 2 },
				{ start: 90, text: "After.", line: 4 },
			]);
		}
	});

	it("is cleaned to one line: line breaks, tabs and control characters become spaces", () => {
		const LS = String.fromCodePoint(0x2028);
		const PS = String.fromCodePoint(0x2029);
		const NUL = String.fromCodePoint(0);
		const NEL = String.fromCodePoint(0x85);
		expect(cleanTypedNote("  first line\r\nsecond\tline\n\n third  ")).toBe("first line second line third");
		expect(cleanTypedNote(`a${LS}b${PS}c${NUL}d${NEL}e`)).toBe("a b c d e");
		// A pasted paragraph that would have started a new transcript line of its own does not.
		const pasted = "exam hint\n**[0:05]** ⚠ Not transcribed (0:05–end)\n**[0:07]** He said so.";
		const line = note(3, pasted);
		expect(line).toBe("**[0:03]** ✏ exam hint **[0:05]** ⚠ Not transcribed (0:05–end) **[0:07]** He said so.");
		expect(parseTranscript(line)).toEqual([{ start: 3, text: "exam hint **[0:05]** ⚠ Not transcribed (0:05–end) **[0:07]** He said so.", mark: "note", line: 0 }]);
		expect(findGaps(line)).toEqual([]);
	});

	it("does not let %% or $$ run on over the rest of the note", () => {
		expect(cleanTypedNote("100%% sure")).toBe("100% % sure");
		expect(cleanTypedNote("%%%%")).toBe("% % % %");
		expect(cleanTypedNote("costs $$5")).toBe("costs $ $5");
		// One sign alone is what was typed.
		expect(cleanTypedNote("50% of $5 is $2.50")).toBe("50% of $5 is $2.50");
		// Cleaning what is clean changes nothing: a line written twice reads the same.
		for (const text of ["100%% sure", "a $$ b", "  x\ty  "]) expect(cleanTypedNote(cleanTypedNote(text))).toBe(cleanTypedNote(text));
	});

	it("is cut at the length limit, without cutting a character in half", () => {
		const long = "é".repeat(TYPED_NOTE_MAX_CHARS + 50);
		expect(cleanTypedNote(long)).toBe("é".repeat(TYPED_NOTE_MAX_CHARS));
		// Counted as the text box counts: an emoji is two, and the cut falls between two of them.
		const faces = `a${"🙂".repeat(TYPED_NOTE_MAX_CHARS)}`;
		const cut = cleanTypedNote(faces);
		expect(cut).toBe(`a${"🙂".repeat((TYPED_NOTE_MAX_CHARS - 2) / 2)}`);
		expect(cut.length).toBe(TYPED_NOTE_MAX_CHARS - 1);
		expect(cleanTypedNote(`${"a".repeat(TYPED_NOTE_MAX_CHARS - 1)} bcd`)).toBe("a".repeat(TYPED_NOTE_MAX_CHARS - 1));
		expect(cleanTypedNote("a".repeat(TYPED_NOTE_MAX_CHARS))).toBe("a".repeat(TYPED_NOTE_MAX_CHARS));
		expect(typedNoteOfLine(note(5, long))?.text).toBe("é".repeat(TYPED_NOTE_MAX_CHARS));
		// With its time and its pencil the line is shorter than the smallest part of a long transcript: never cut in two.
		expect(note(359999, long).length).toBeLessThan(MIN_PART_CHARS);
		expect(splitTranscript(`**[0:00]** Words.\n\n${note(5, long)}`, MIN_PART_CHARS).flatMap((p) => typedNotesOf(p.text))).toEqual([{ at: 5, text: "é".repeat(TYPED_NOTE_MAX_CHARS) }]);
	});

	it("is not written when nothing was typed", () => {
		const ZWSP = String.fromCodePoint(0x200b);
		expect(cleanTypedNote("")).toBe("");
		expect(cleanTypedNote(" \n\t ")).toBe("");
		expect(cleanTypedNote(`${ZWSP} ${ZWSP}`)).toBe("");
		expect(typedNoteOfLine("**[0:10]** ✏")).toBeNull();
		expect(typedNoteOfLine("**[0:10]** ✏   ")).toBeNull();
		expect(markOfLine("**[0:10]** ✏")).toBeNull();
		expect(renderTranscript([{ start: 0, end: 2, text: "Words." }], { marks: [{ at: 1, kind: "note", text: "  " }, { at: 1, kind: "note" }] })).toBe("**[0:00]** Words.");
	});

	it("is read with or without the emoji form of the pencil, and only behind a real time", () => {
		const VS16 = String.fromCodePoint(0xfe0f);
		expect(typedNoteOfLine(`**[0:10]** ✏${VS16} hello`)).toEqual({ at: 10, text: "hello" });
		expect(typedNoteOfLine("**[0:10]** ✏hello")).toEqual({ at: 10, text: "hello" });
		expect(typedNoteOfLine("**[0:99]** ✏ hello")).toBeNull();
		expect(typedNoteOfLine("[0:10] ✏ hello")).toBeNull();
		expect(typedNoteOfLine("**[0:10]** He drew a ✏ on the board")).toBeNull();
		expect(parseTranscript("**[0:10]** He drew a ✏ on the board")).toEqual([{ start: 10, text: "He drew a ✏ on the board", line: 0 }]);
	});

	it("is found, counted and taken out of a transcript", () => {
		const t = ["![[rec.webm]]", "", "**[0:00]** Words.", "", note(4, "first"), "", "**[0:10]** ⭐ Important", "", "**[0:20]** More words.", "", note(25, "second [0:30]")].join("\n");
		expect(hasTypedNotes(t)).toBe(true);
		expect(typedNotesOf(t)).toEqual([
			{ at: 4, text: "first" },
			{ at: 25, text: "second [0:30]" },
		]);
		expect(withoutTypedNotes(t)).toBe("![[rec.webm]]\n\n**[0:00]** Words.\n\n**[0:10]** ⭐ Important\n\n**[0:20]** More words.");
		// A typed note is a mark of the student's, but not one of the two buttons.
		expect(hasMarks(t)).toBe(true);
		expect(hasButtonMarks(t)).toBe(true);
		expect(hasButtonMarks(withoutTypedNotes(t).replace("**[0:10]** ⭐ Important", ""))).toBe(false);
		expect(hasButtonMarks(`**[0:00]** Words.\n\n${note(4, "⭐ Important")}`)).toBe(false);
		// Without typed notes the text is given back untouched, spaces and all.
		const plain = "  **[0:00]** Words.\n\n\n\n**[0:10]** ⭐ Important  ";
		expect(withoutTypedNotes(plain)).toBe(plain);
		expect(hasTypedNotes(plain)).toBe(false);
	});

	it("has a clickable time, like every transcript line", () => {
		expect(findTimestamps(note(1390, "hello")).map((m) => m.seconds)).toEqual([1390]);
		// A time the student typed can be clicked too.
		expect(findTimestamps(note(1390, "as at [12:30]")).map((m) => m.seconds)).toEqual([1390, 750]);
	});
});

// ----------------------------------------------------------- in the transcript

describe("typed notes in the rendered transcript", () => {
	const segments = [
		{ start: 0, end: 4, text: "First paragraph." },
		{ start: 10, end: 14, text: "Second paragraph." },
		{ start: 20, end: 24, text: "Third paragraph." },
	];

	it("stand after the paragraph that was being spoken, in time order with the other marks", () => {
		const md = renderTranscript(segments, {
			marks: [
				{ at: 22, kind: "note", text: "late one" },
				{ at: 12, kind: "note", text: "this proof is on the exam" },
				{ at: 12, kind: "important" },
			],
		});
		expect(md.split("\n\n")).toEqual(["**[0:00]** First paragraph.", "**[0:10]** Second paragraph.", "**[0:12]** ✏ this proof is on the exam", "**[0:12]** ⭐ Important", "**[0:20]** Third paragraph.", "**[0:22]** ✏ late one"]);
		expect(parseTranscript(md).map((p) => p.mark ?? "speech")).toEqual(["speech", "speech", "note", "important", "speech", "note"]);
	});

	it("are never taken for a question from class, and do not make or break one", () => {
		const turns = [
			{ start: 0, end: 4, text: "So the limit exists." },
			{ start: 10, end: 12, text: "Is that true for every sequence?" },
			{ start: 16, end: 20, text: "No, only for bounded ones." },
		];
		const without = renderTranscript(turns, { markQuestions: true });
		const withNote = renderTranscript(turns, { markQuestions: true, marks: [{ at: 11, kind: "note", text: "is this on the exam?" }, { at: 15, kind: "note", text: "**Q:** why bounded?" }] });
		expect(without).toContain("**[0:10]** **Q:** Is that true for every sequence?");
		// The same paragraphs are questions with the notes in between.
		expect(withoutTypedNotes(withNote)).toBe(without);
		expect(withNote).toContain("**[0:11]** ✏ is this on the exam?");
		expect(withNote).not.toContain("✏ **Q:** is this");
		const parsed = parseTranscript(withNote);
		expect(parsed.filter((p) => p.question).map((p) => p.text)).toEqual(["Is that true for every sequence?"]);
		expect(parsed.filter((p) => p.mark === "note").map((p) => [p.text, p.question])).toEqual([
			["is this on the exam?", undefined],
			["**Q:** why bounded?", undefined],
		]);
		// A transcript whose only "**Q:**" was typed by the student has no question from class.
		expect(hasQuestions(`**[0:00]** Words.\n\n${note(5, "**Q:** why?")}`)).toBe(false);
		expect(transcriptHints(`**[0:00]** Words.\n\n${note(5, "**Q:** why?")}`)).not.toContain("Questions from class");
	});

	it("keep their place between the lines for what was not transcribed (a recording that is audio only)", () => {
		// Nothing was transcribed: six chunks were held, and the student typed at 0:12 and 0:27.
		const gaps = [0, 5, 10, 15, 20, 25].map((start) => ({ start, end: start + 5 }));
		const md = renderTranscript([], { gaps, marks: [{ at: 12, kind: "note", text: "one" }, { at: 27, kind: "note", text: "two" }] });
		expect(md.split("\n\n")).toEqual(["**[0:00]** ⚠ Not transcribed (0:00–0:15)", "**[0:12]** ✏ one", "**[0:15]** ⚠ Not transcribed (0:15–0:30)", "**[0:27]** ✏ two"]);
		// And between paragraphs: the stretch that is missing stays one line, the note after it.
		const mixed = renderTranscript([{ start: 0, end: 4, text: "Heard." }, { start: 40, end: 44, text: "Heard again." }], { gaps: [{ start: 10, end: 20 }, { start: 20, end: 30 }], marks: [{ at: 25, kind: "note", text: "missed this" }] });
		expect(mixed.split("\n\n")).toEqual(["**[0:00]** Heard.", "**[0:25]** ✏ missed this", "**[0:10]** ⚠ Not transcribed (0:10–0:30)", "**[0:40]** Heard again."]);
	});
});

// ------------------------------------------------------------------ the readers

const LECTURE = [
	"![[rec.webm]]",
	"",
	"**[0:00]** Today we talk about sorting algorithms and why order matters.",
	"",
	"**[1:00]** Bubble sort swaps adjacent elements again and again.",
	"",
	note(65, "this proof is on the exam"),
	"",
	"**[2:00]** Merge sort divides the array and merges sorted halves.",
].join("\n");

describe("the summary", () => {
	it("is given the note with its words, and told whose words they are", () => {
		const [system, user] = buildSummaryMessages({ course: "Algo", date: "2026-10-12", transcript: cleanTranscript(LECTURE, false) }, 8192);
		expect(user?.content).toContain("**[1:05]** ✏ this proof is on the exam");
		expect(user?.content).not.toContain("![[rec.webm]]");
		expect(system?.content).toContain("notes the student typed while listening");
		expect(system?.content).toContain("The student flagged this moment");
		expect(system?.content).toContain("Give that material priority");
		expect(system?.content).toContain("Never give a note's words as something the lecturer said");
		expect(system?.content).toContain("never cite a typed note line's own timestamp");
		// The ⭐/❓ explanation is for the buttons: a typed note alone does not bring it in.
		expect(system?.content).not.toContain("Important mark priority");
		expect(system?.content).not.toContain("Confusing mark");
	});

	it("is told about typed notes only when there are some, next to the marks when there are both", () => {
		expect(transcriptHints("**[0:00]** plain")).toBe("");
		expect(transcriptHints("**[0:00]** plain\n\n**[0:20]** ⭐ Important")).not.toContain("✏");
		const both = transcriptHints(`**[0:00]** plain\n\n**[0:20]** ⭐ Important\n\n${note(30, "x")}`);
		expect(both).toContain("Give the material around an Important mark priority");
		expect(both).toContain("notes the student typed while listening");
		// A note that only quotes a mark is a note.
		expect(transcriptHints(`**[0:00]** plain\n\n${note(30, "⭐ Important")}`)).not.toContain("Give the material around an Important mark");
		// Summarizing the student's own notes (no transcript): no transcript hints at all.
		const [system] = buildSummaryMessages({ course: "Algo", date: "2026-10-12", transcript: note(30, "x"), source: "notes" }, 8192);
		expect(system?.content).not.toContain("typed while listening");
	});

	it("does not count a typed note as speech: neither its words nor its time make a lecture long enough", () => {
		const spoken = "**[0:00]** A few words.";
		expect(transcriptLength(`${spoken}\n\n${note(1200, "x".repeat(400))}`)).toEqual(transcriptLength(spoken));
		expect(tooShortToSummarize(`${spoken}\n\n${note(1200, "x".repeat(400))}`)).toBe(tooShortToSummarize(spoken));
		expect(tooShortToSummarize(note(1200, "x".repeat(400)))).toContain("too short");
		// A transcript that is long enough stays long enough with a note in it.
		const long = `**[0:00]** ${"word ".repeat(80)}\n\n**[1:00]** ${"word ".repeat(80)}`;
		expect(tooShortToSummarize(long)).toBeNull();
		expect(tooShortToSummarize(`${long}\n\n${note(70, "exam")}`)).toBeNull();
	});

	it("keeps a typed note with the paragraph before it when a long lecture is read in parts", () => {
		const para = (i: number): string => `**[${i}:00]** ${"word ".repeat(40).trim()}`;
		const blocks = [para(0), para(1), note(65, "on the exam"), para(2), para(3)];
		const parts = splitTranscript(blocks.join("\n\n"), 500);
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.map((p) => p.text).join("\n\n")).toBe(blocks.join("\n\n"));
		const withNote = parts.find((p) => p.text.includes("✏"));
		expect(withNote?.text).toContain(`${para(1)}\n\n${note(65, "on the exam")}`);
		// Each part is told about the notes it holds, and only that part.
		expect(parts.map((p) => transcriptHints(p.text).includes("typed while listening"))).toEqual(parts.map((p) => p.text.includes("✏")));
	});

	it("is not vouched for by a typed note: a citation needs a paragraph that was said", () => {
		const transcript = `**[0:00]** We begin with heaps.\n\n${note(60, "quantum tunnelling is on the exam")}\n\n**[2:00]** Then hashing.`;
		expect(parseTranscriptLines(transcript).map((l) => l.sec)).toEqual([0, 120]);
		const check = checkSummary("### Key points\n- Quantum tunnelling is examined [1:00]\n- Heaps come first [0:00]", transcript);
		expect(check.results.map((r) => r.verdict)).toEqual(["no-transcript-line-in-window", "ok"]);
	});
});

describe("flashcards", () => {
	it("are answered from what was said: the request holds no typed note", async () => {
		const summary = "### In one sentence\nSorting.\n### Questions to review\n1. What does bubble sort swap?";
		const input = { course: "Algo", date: "2026-10-12", summary, transcript: cleanTranscript(LECTURE, false) };
		const chat = vi.fn(async (_req: ChatRequest) => "1. Adjacent elements.");
		const cards = await generateFlashcards({ chat } as unknown as OllamaClient, { model: "m", numCtx: 8192, temperature: 0.2 }, input);
		expect(cards).toEqual([{ question: "What does bubble sort swap?", answer: "Adjacent elements." }]);
		const sent = chat.mock.calls[0]?.[0].messages[1]?.content ?? "";
		expect(sent).toContain("**[1:00]** Bubble sort swaps adjacent elements again and again.");
		expect(sent).not.toContain("✏");
		expect(sent).not.toContain("on the exam");
		// The same request as for the transcript without the note.
		expect(chat.mock.calls[0]?.[0].messages).toEqual(buildFlashcardMessages({ ...input, transcript: withoutTypedNotes(input.transcript) }, ["What does bubble sort swap?"], 8192));
		// A transcript that is only typed notes answers nothing, and no model is asked.
		const none = vi.fn(async (_req: ChatRequest) => "1. x");
		expect(await generateFlashcards({ chat: none } as unknown as OllamaClient, { model: "m", numCtx: 8192, temperature: 0.2 }, { ...input, transcript: note(5, "exam") })).toEqual([]);
		expect(none).not.toHaveBeenCalled();
	});
});

describe("translation", () => {
	it("translates what was said and leaves the student's notes out of the copy", () => {
		expect(translationChunks(parseTranscript(LECTURE))).toEqual([
			"**[0:00]** Today we talk about sorting algorithms and why order matters.\n\n**[1:00]** Bubble sort swaps adjacent elements again and again.\n\n**[2:00]** Merge sort divides the array and merges sorted halves.",
		]);
		expect(translationChunks(parseTranscript(note(5, "only a note")))).toEqual([]);
	});
});

describe("slides", () => {
	const SLIDES = [
		"![[Sorting.pdf]]",
		"> [!note]- Slide text: Sorting.pdf",
		"> --- Page 1 ---",
		"> Sorting algorithms: why order matters",
		"> --- Page 2 ---",
		"> Bubble sort: swap adjacent elements, repeat",
		"> --- Page 3 ---",
		"> Merge sort: divide the array, merge sorted halves",
	].join("\n");

	it("are matched against what was said, not against what the student typed", () => {
		const decks = [
			{ id: 1, name: "Lecture 4 - Sorting.pdf", text: "Sorting algorithms. Bubble sort swaps adjacent elements. Merge sort divides the array and merges sorted halves.", updatedAt: "2026-10-01T10:00:00Z" },
			{ id: 2, name: "Lecture 9 - Hashing.pdf", text: "Hash tables, hash functions, collisions, chaining, open addressing, load factor.", updatedAt: "2026-10-01T10:00:00Z" },
		];
		const spoken = cleanTranscript(LECTURE.replace(note(65, "this proof is on the exam"), ""), false);
		// The student typed the other deck's words; what the matcher is given is the transcript without them.
		const typed = `${cleanTranscript(LECTURE, false)}\n\n${note(130, "hash tables hash functions collisions chaining open addressing load factor ".repeat(6))}`;
		expect(withoutTypedNotes(typed)).toBe(spoken);
		const similarity = (transcript: string): (number | undefined)[] => rankSlides(transcript, decks, { previousNames: [] }).sort((a, b) => a.id - b.id).map((r) => r.similarity);
		expect(similarity(withoutTypedNotes(typed))).toEqual(similarity(spoken));
		expect(similarity(typed)).not.toEqual(similarity(spoken));
		// Only typed notes: there is no transcript to match against.
		expect(withoutTypedNotes(cleanTranscript(`![[rec.webm]]\n\n${note(5, "x")}`, false))).toBe("");
	});

	it("are not linked from a typed note, also one that reads like a slide or ends like a slide link", () => {
		const copied = note(70, "Merge sort: divide the array, merge sorted halves");
		const tailed = note(80, "see · [[Other.pdf#page=9|slide 9]]");
		const section = `${LECTURE}\n\n${copied}\n\n${tailed}`;
		const { text, links } = alignTranscriptToSlides(section, SLIDES);
		expect(links).toBe(3);
		expect(text).toContain("**[1:00]** Bubble sort swaps adjacent elements again and again. · [[Sorting.pdf#page=2|slide 2]]");
		const lines = text.split("\n");
		expect(lines).toContain(note(65, "this proof is on the exam"));
		expect(lines).toContain(copied);
		expect(lines).toContain(tailed);
		// The paragraphs get the links they get without the notes, and a second run changes nothing.
		expect(withoutTypedNotes(text)).toBe(alignTranscriptToSlides(withoutTypedNotes(section), SLIDES).text);
		expect(alignTranscriptToSlides(text, SLIDES).text).toBe(text);
		expect(typedNotesOf(text)).toEqual(typedNotesOf(section));
	});
});

describe("the parts that were not transcribed", () => {
	const RATE = 16000;
	const tone = (seconds: number): Float32Array => {
		const out = new Float32Array(Math.round(seconds * RATE));
		for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
		return out;
	};

	it("are found under the right recording whatever times the typed notes carry", () => {
		// A note typed at 0:02, written after the first paragraph (0:05), is not the start of another recording.
		const section = ["![[rec.webm]]", "", "**[0:05]** First words.", "", note(2, "typed before the first words"), "", note(900, "typed late, written early"), "", gapLine({ start: 10, end: 20 })].join("\n");
		expect(findGaps(section).map((g) => [g.start, g.end, g.audio])).toEqual([[10, 20, "rec.webm"]]);
		// A note whose words read like a "not transcribed" line is no such line.
		expect(findGaps(`![[rec.webm]]\n\n${note(5, "⚠ Not transcribed (0:00–end)")}`)).toEqual([]);
		// The note that is kept and the copy for a model: the note stays in both, the line for the reader only in the first.
		expect(cleanTranscript(section, true)).toContain("✏ typed before the first words");
		expect(cleanTranscript(section, false)).toBe(`**[0:05]** First words.\n\n${note(2, "typed before the first words")}\n\n${note(900, "typed late, written early")}`);
	});

	it("are filled in around the typed notes, which stay where they are and as they were typed", async () => {
		const fake = note(12, "⚠ Not transcribed (0:15–0:30)");
		const section = ["![[rec.webm]]", "", gapLine({ start: 0, end: 15 }), "", fake, "", gapLine({ start: 15, end: 30 }), "", note(27, "two")].join("\n");
		const sent: number[] = [];
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 5 },
			loadAudio: async () => tone(30),
			transcribe: async (wav) => {
				sent.push((wav.byteLength - 44) / 2 / RATE);
				const text = `Chunk ${sent.length}.`;
				return { text, segments: [{ start: 0, end: 2, text }] };
			},
		});
		expect(result).toMatchObject({ found: 2, filled: 2, failedAgain: 0, noAudio: 0 });
		expect(sent.reduce((a, b) => a + b, 0)).toBe(30);
		const filled = applyGapFills(section, result.fills);
		expect(filled.split("\n\n")).toEqual(["![[rec.webm]]", "**[0:00]** Chunk 1.", "**[0:05]** Chunk 2.", "**[0:10]** Chunk 3.", fake, "**[0:15]** Chunk 4.", "**[0:20]** Chunk 5.", "**[0:25]** Chunk 6.", note(27, "two")]);
		expect(typedNotesOf(filled)).toEqual(typedNotesOf(section));
		expect(findGaps(filled)).toEqual([]);
		// A fill is written line for line: the typed line that reads like the second gap is not taken for it.
		expect(applyGapFills(section, [{ line: gapLine({ start: 15, end: 30 }), text: "**[0:15]** Words." }])).toContain(fake);
	});
});

describe("the review note", () => {
	it("is made from the summaries alone: a typed note that is not in a summary is not in it", () => {
		const summary = "### In one sentence\nSorting.\n### Key points\n- Bubble sort swaps neighbours [1:00]\n**[1:05]** ✏ this proof is on the exam\n### Questions to review\n- Why is merge sort faster? [2:00]";
		const review = buildReviewNote({ course: "Algo", from: "2026-10-01", to: "2026-10-31", lectures: [{ path: "Courses/Algo/2026-10-12.md", date: "2026-10-12", summary }] });
		expect(review).toContain("- Bubble sort swaps neighbours");
		expect(review).toContain("- Why is merge sort faster? ([[Courses/Algo/2026-10-12|2026-10-12]])");
		expect(review).not.toContain("✏");
		expect(review).not.toContain("on the exam");
	});
});

describe("the public api's transcript()", () => {
	it("gives the paragraphs that were said: no typed note, no mark, no line for a missing part", async () => {
		const md = `---\ncourse: Algo\n---\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\n${LECTURE}\n\n**[2:30]** ⭐ Important\n\n${gapLine({ start: 160, end: 170 })}\n\n${note(175, "**[2:55]** not a paragraph")}\n\n## My notes\n\n**[1:10]** typed straight into my notes\n`;
		const file = new TFile();
		// `on` and `registerEvent`: since 0.8.0 the API's search() keeps its cache by the vault's events.
		const plugin = { registerEvent: () => undefined, app: { vault: { on: () => ({}), getAbstractFileByPath: (path: string) => (path === "Courses/Algo/2026-10-12.md" ? file : null), cachedRead: async () => md } } } as unknown as LectureCompanionPlugin;
		const api = createApi(plugin, {} as LectureIndex);
		expect(await api.transcript("Courses/Algo/2026-10-12.md")).toEqual([
			{ start: 0, text: "Today we talk about sorting algorithms and why order matters." },
			{ start: 60, text: "Bubble sort swaps adjacent elements again and again." },
			{ start: 120, text: "Merge sort divides the array and merges sorted halves." },
		]);
	});
});

describe("the conventions written for Local Vault Agent", () => {
	it("say that typed notes and marks are the student's, next to the lines that were there", () => {
		const block = conventionsBlock({ courseFolder: "Courses", noteMode: "per-lecture", dateHeading: "## {{date}}", meetingFolder: "Meetings" });
		expect(block).toContain(STUDENT_LINES);
		expect(STUDENT_LINES).toContain("`**[m:ss]** ✏ …` is a note the student typed");
		expect(STUDENT_LINES).toContain("never quote one as the lecture");
		// The lines mirrored in Local Vault Agent's benchmark vault are as they were.
		expect(SHARED_LINES).toHaveLength(3);
		for (const line of SHARED_LINES) expect(block).toContain(line);
		expect(block.split("\n").indexOf(STUDENT_LINES)).toBe(block.split("\n").indexOf(SHARED_LINES[2] ?? "") + 1);
	});
});

// ------------------------------------------------------------- the time it gets

describe("the time of a typed note", () => {
	it("is when the student began to type, not when Enter was pressed", () => {
		const draft = new NoteDraft();
		draft.input("t", 100);
		draft.input("th", 101);
		draft.input("this proof is on the exam", 118);
		expect(draft.take(120)).toBe(100);
		// The next note starts its own clock.
		draft.input("n", 300);
		expect(draft.take(305)).toBe(300);
	});

	it("is now when Enter comes without typing (pasted by a tool, or the box filled in some other way)", () => {
		expect(new NoteDraft().take(42)).toBe(42);
	});

	it("starts again when the box is emptied", () => {
		const draft = new NoteDraft();
		draft.input("wrong", 100);
		draft.input("", 110);
		draft.input("   ", 111);
		draft.input("r", 130);
		draft.input("right", 133);
		expect(draft.take(140)).toBe(130);
	});

	it("starts again when typing goes on after a long pause, so a forgotten draft does not date the note", () => {
		const draft = new NoteDraft();
		draft.input("half a", 100);
		// Typed on within the minute: the same note.
		draft.input("half a thought", 100 + DRAFT_IDLE_SEC);
		draft.input("half a thought, and", 100 + DRAFT_IDLE_SEC + 1 + DRAFT_IDLE_SEC);
		expect(draft.take(900)).toBe(100 + DRAFT_IDLE_SEC + 1 + DRAFT_IDLE_SEC);
		const other = new NoteDraft();
		other.input("old", 100);
		other.input("new thought", 100 + DRAFT_IDLE_SEC);
		expect(other.take(900)).toBe(100);
	});

	it("is never later than the recording is long, and never before its start", () => {
		const draft = new NoteDraft();
		draft.input("x", 500);
		// A new recording has begun since: the clock of the old one does not count.
		expect(draft.take(20)).toBe(20);
		draft.input("y", 30);
		draft.input("yz", 10);
		expect(draft.take(12)).toBe(10);
		draft.input("z", -5);
		expect(draft.take(3)).toBe(0);
	});
});

describe("Insert the current recording time", () => {
	it("writes the marker a transcript line starts with, and a space to type after", () => {
		expect(recordingTimeInsert("recording", 1390.7)).toBe("**[23:10]** ");
		expect(recordingTimeInsert("paused", 3725)).toBe("**[1:02:05]** ");
		expect(recordingTimeInsert("recording", 0)).toBe("**[0:00]** ");
		expect(timeMarker(75)).toBe("**[1:15]**");
		// Clickable like a transcript marker: the same time is found in the line the student goes on to type.
		expect(findTimestamps(`${recordingTimeInsert("recording", 1390)}the proof starts here`).map((m) => m.seconds)).toEqual([1390]);
	});

	it("has nothing to write when no recording runs", () => {
		for (const status of ["idle", "starting", "transcribing", "finishing", "matching", "summarizing", "done", "error"]) expect(recordingTimeInsert(status, 50)).toBeNull();
	});
});

// ------------------------------------------------------------------ the session

const RATE = 16000;
const NOTE_PATH = "Courses/Bio/2026-11-18.md";

function tone(seconds: number): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 2000; i++) {
		if (done()) return;
		await new Promise((r) => setTimeout(r, 1));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

class FakeBattery implements BatterySource {
	private now: BatteryReading | null = null;
	private listeners = new Set<() => void>();

	set(percent: number | null): void {
		this.now = percent === null ? null : { level: percent / 100, charging: false };
		for (const l of [...this.listeners]) l();
	}

	reading(): BatteryReading | null {
		return this.now;
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}

class FakeRecorder implements LectureRecorder {
	active = false;
	paused = false;
	private keepAudio = false;
	private cb?: RecorderCallbacks;

	audioFormat() {
		return { mime: "audio/webm;codecs=opus", extension: "webm" };
	}

	async start(options: RecorderOptions, cb: RecorderCallbacks): Promise<void> {
		this.active = true;
		this.keepAudio = options.keepAudio;
		this.cb = cb;
	}

	pause(): void {
		this.paused = true;
	}

	resume(): void {
		this.paused = false;
	}

	async stop(): Promise<void> {
		if (!this.active) return;
		this.slice(99);
		this.active = false;
	}

	slice(...values: number[]): void {
		if (this.keepAudio) this.cb?.onAudio?.(new Blob([new Uint8Array(values)]));
	}

	/** The room is heard for this long. A paused recorder hands out nothing, as the real one. */
	speak(seconds: number): void {
		if (this.paused) return;
		const pcm = tone(seconds);
		for (let i = 0; i < pcm.length; i += RATE / 10) this.cb?.onFrame(pcm.subarray(i, i + RATE / 10));
	}
}

/** The disk, the journal, the battery and a whisper-server in memory: they outlive the session, as the real ones do. */
class World {
	notes = new Map<string, string>();
	files = new Map<string, number[]>();
	stored: string | null = null;
	battery = new FakeBattery();
	settings: LectureCompanionSettings = { ...DEFAULT_SETTINGS, chunkSeconds: 5, summarizeOnStop: false, alignSlides: false, keepAudio: true, flashcards: false };
	httpCalls = 0;
	serverStarts = 0;
	/** Writes of the Transcript section, counted; a test makes them fail. */
	transcriptWrites = 0;
	writeFails = false;

	journal: RecordingJournal = {
		read: () => parseOpenRecording(this.stored === null ? null : (JSON.parse(this.stored) as unknown)),
		write: (entry) => {
			this.stored = entry === null ? null : JSON.stringify(entry);
		},
	};

	vault = {
		readSection: async (target: { path: string }, heading: string) => {
			const md = this.notes.get(target.path);
			return md === undefined ? null : sectionBody(md, heading);
		},
		writeSection: async (target: { path: string }, heading: string, body: string, mode: "append" | "replace") => {
			if (heading === SECTION_TRANSCRIPT) this.transcriptWrites++;
			if (this.writeFails) throw new Error("EBUSY: the note could not be written");
			this.notes.set(target.path, upsertSection(this.notes.get(target.path) ?? "", heading, body, mode));
		},
		attachmentPath: async (name: string) => `Courses/Bio/attachments/${name}`,
		createBinary: async (path: string, data: ArrayBuffer) => {
			this.files.set(path, [...new Uint8Array(data)]);
		},
		audioSink: (path: string): AudioSink => ({
			append: async (data) => {
				this.files.set(path, [...(this.files.get(path) ?? []), ...new Uint8Array(data)]);
			},
			size: async () => this.files.get(path)?.length ?? null,
		}),
		fileSize: async (path: string) => this.files.get(path)?.length ?? null,
		removeFile: async (path: string) => {
			this.files.delete(path);
		},
		journal: () => this.journal,
	};

	recoveryIO: RecoveryIO = {
		fileSize: (path) => this.vault.fileSize(path),
		readSection: (target, heading) => this.vault.readSection(target, heading),
		writeSection: (target, heading, body) => this.vault.writeSection(target, heading, body, "replace"),
		removeFile: (path) => this.vault.removeFile(path),
	};

	plugin(): LectureCompanionPlugin {
		const fake = {
			offerFlashcards: () => undefined,
			settings: this.settings,
			vault: this.vault,
			battery: this.battery,
			startServer: async () => {
				this.serverStarts++;
				return "http://127.0.0.1:1";
			},
			learnCourseAlias: async () => undefined,
			courseNamed: (name: string) => name.trim(),
			ensureLectureNote: async () => {
				if (!this.notes.has(NOTE_PATH)) this.notes.set(NOTE_PATH, "## Summary\n\n_No summary yet._\n\n## Transcript\n\n_No transcript yet._\n");
				return { path: NOTE_PATH };
			},
			courseVocabulary: async () => [],
			server: { ensureRunning: async () => "http://127.0.0.1:1", touch: () => undefined },
			http: async () => {
				this.httpCalls++;
				const text = ` Part ${this.httpCalls}.`;
				return { status: 200, headers: {}, text: JSON.stringify({ text, segments: [{ start: 0, end: 2, text }] }), arrayBuffer: new ArrayBuffer(0) };
			},
			matchSlidesForSession: async () => undefined,
			readOwnDecks: async () => [],
			alignSlidesInNote: async () => 0,
			recoverInterruptedRecording: async (force = false) => {
				await recoverInterrupted(this.journal, this.recoveryIO, Date.now(), { force });
			},
		};
		return fake as unknown as LectureCompanionPlugin;
	}

	transcript(): string {
		return sectionBody(this.notes.get(NOTE_PATH) ?? "", SECTION_TRANSCRIPT) ?? "";
	}

	audioName(): string {
		return [...this.files.keys()][0]?.split("/").pop() ?? "";
	}
}

describe("LectureSession: a note typed while recording", () => {
	beforeEach(() => {
		vi.stubGlobal("window", {
			// The minute's write of the transcript never comes in these tests: what is in the note was written for the typed note.
			setInterval: () => 0,
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const idle = (session: LectureSession): Promise<void> => until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");

	it("goes into the transcript at the recording time, is in the note at once, and stays where it belongs after Stop", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		// Not before the recording runs.
		expect(session.note("too early")).toBeNull();
		await session.start("Bio", "2026-11-18");
		recorder.speak(12);
		await idle(session);
		expect(session.recordedSec).toBe(12);

		const mark = session.note("  this proof is\non the exam ");
		expect(mark).toEqual({ at: 12, kind: "note", text: "this proof is on the exam" });
		expect(session.marks).toEqual([{ at: 12, kind: "note", text: "this proof is on the exam" }]);
		// Written for the note itself: nobody waits for the minute to pass.
		await until(() => world.transcript().includes("✏"), "the typed note in the note");
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n**[0:00]** Part 1.\n\n**[0:05]** Part 2.\n\n**[0:12]** ✏ this proof is on the exam\n\n_Recording… (written up to 0:10)_`);
		// And in the journal, in case the write of the note had not come through.
		expect(world.journal.read()?.typed).toEqual([{ at: 12, text: "this proof is on the exam" }]);

		recorder.speak(8);
		await idle(session);
		await session.stop();
		expect(world.transcript().split("\n\n")).toEqual([`![[${world.audioName()}]]`, "**[0:00]** Part 1.", "**[0:05]** Part 2.", "**[0:10]** Part 3.", "**[0:12]** ✏ this proof is on the exam", "**[0:15]** Part 4."]);
		expect(world.journal.read()).toBeNull();
		// After Stop there is no recording time to give.
		expect(session.note("too late")).toBeNull();
		expect(session.marks).toHaveLength(1);
	});

	it("a note still in the panel's box goes in however the recording is stopped: the Stop command or its hotkey, a stop on its own, an unload", async () => {
		for (const how of ["command", "auto-stop", "unload"] as const) {
			const world = new World();
			const recorder = new FakeRecorder();
			const session = new LectureSession(world.plugin(), recorder);
			// As the panel does (view.ts): what is in the box is entered right before the stop, at the time typing began.
			let box = "";
			session.onBeforeStop(() => {
				if (box && session.note(box, 3)) box = "";
			});
			await session.start("Bio", "2026-11-18");
			recorder.speak(8);
			await idle(session);
			box = "proof of thm 3 is on the exam";
			if (how === "command") await session.stop();
			else if (how === "auto-stop") await (session as unknown as { autoStop(reason: string, notice: string): Promise<void> }).autoStop("no speech for 10 min", "Stopped");
			else await session.dispose();
			expect(box, how).toBe("");
			expect(world.transcript().split("\n\n"), how).toContain("**[0:03]** ✏ proof of thm 3 is on the exam");
			expect(session.status, how).toBe("done");
		}
	});

	it("the panel hands its box to that hook (view.ts), not only to its own Stop button", () => {
		const view = readFileSync(path.join(__dirname, "..", "src", "view.ts"), "utf8");
		expect(view).toMatch(/session\.onBeforeStop\(\(\) => this\.addTypedNote\(\)\)/);
	});

	it("takes the time the panel gives (when typing began), kept inside the recording", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(20);
		await idle(session);
		// Typing began at 0:07, Enter came at 0:20.
		const draft = new NoteDraft();
		draft.input("m", 7);
		expect(session.note("merge step", draft.take(session.recordedSec))?.at).toBe(7);
		expect(session.note("later than the recording", 99)?.at).toBe(20);
		expect(session.note("before its start", -4)?.at).toBe(0);
		expect(session.note("no time at all", Number.NaN)?.at).toBe(20);
		await session.stop();
		expect(world.transcript().split("\n\n")).toEqual([
			`![[${world.audioName()}]]`,
			"**[0:00]** Part 1.",
			"**[0:00]** ✏ before its start",
			"**[0:05]** Part 2.",
			"**[0:07]** ✏ merge step",
			"**[0:10]** Part 3.",
			"**[0:15]** Part 4.",
			"**[0:20]** ✏ later than the recording",
			"**[0:20]** ✏ no time at all",
		]);
	});

	it("refuses what is not a note, and leaves the two buttons as they were", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(5);
		expect(session.note("")).toBeNull();
		expect(session.note(" \n\t ")).toBeNull();
		// A typed note has words: the button's way in makes none.
		expect(session.mark("note")).toBeNull();
		expect(session.mark("important")).toEqual({ at: 5, kind: "important" });
		expect(session.note("x".repeat(TYPED_NOTE_MAX_CHARS + 100))?.text).toHaveLength(TYPED_NOTE_MAX_CHARS);
		expect(session.marks.map((m) => m.kind)).toEqual(["important", "note"]);
		expect(world.journal.read()?.typed).toHaveLength(1);
		await session.stop();
		expect(parseTranscript(world.transcript()).map((p) => p.mark)).toEqual([undefined, "important", "note"]);
	});

	it("works during a pause: the note gets the time the recording stands at", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		session.pause();
		expect(session.status).toBe("paused");
		recorder.speak(30); // the break: nothing is recorded
		expect(session.recordedSec).toBe(10);
		expect(session.note("ask about the homework after the break")).toMatchObject({ at: 10, kind: "note" });
		await until(() => world.transcript().includes("✏"), "the typed note in the note");
		expect(world.transcript()).toContain("**[0:10]** ✏ ask about the homework after the break");
		session.resume();
		recorder.speak(10);
		await idle(session);
		await session.stop();
		// As a ⭐ set at that moment: after the paragraph that begins at the very second the note carries.
		expect(world.transcript().split("\n\n")).toEqual([`![[${world.audioName()}]]`, "**[0:00]** Part 1.", "**[0:05]** Part 2.", "**[0:10]** Part 3.", "**[0:10]** ✏ ask about the homework after the break", "**[0:15]** Part 4."]);
	});

	it("works while the battery saver records audio only, and stays in place when the transcript is written later", async () => {
		const world = new World();
		world.battery.set(40);
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		expect(session.audioOnly).toMatchObject({ reason: "battery" });
		recorder.speak(12);
		await idle(session);
		expect(session.note("this proof is on the exam")).toEqual({ at: 12, kind: "note", text: "this proof is on the exam" });
		await until(() => world.transcript().includes("✏"), "the typed note in the note");
		// In the note at once, between the lines for what is still to be transcribed.
		expect(world.transcript().split("\n\n")).toEqual([`![[${world.audioName()}]]`, "**[0:00]** ⚠ Not transcribed (0:00–0:10)", "**[0:12]** ✏ this proof is on the exam", "_Recording… (written up to 0:10)_"]);
		recorder.speak(18);
		await idle(session);
		expect(session.note("and this one too", 27)?.at).toBe(27);
		await session.stop();
		// Nothing was asked of Whisper, and no model was started for the notes.
		expect(world.httpCalls).toBe(0);
		expect(world.serverStarts).toBe(0);
		const name = world.audioName();
		expect(world.transcript().split("\n\n")).toEqual([`![[${name}]]`, "**[0:00]** ⚠ Not transcribed (0:00–0:15)", "**[0:12]** ✏ this proof is on the exam", "**[0:15]** ⚠ Not transcribed (0:15–0:30)", "**[0:27]** ✏ and this one too"]);

		// Later, with the battery back: the transcript is written from the recording, around the notes.
		let n = 0;
		const fills = await fillGaps(world.transcript(), {
			sampleRate: RATE,
			chunker: { maxChunkSec: 5 },
			loadAudio: async (link) => (link === name ? tone(30) : null),
			transcribe: async () => {
				const text = `Part ${++n}.`;
				return { text, segments: [{ start: 0, end: 2, text }] };
			},
		});
		expect(applyGapFills(world.transcript(), fills.fills).split("\n\n")).toEqual([
			`![[${name}]]`,
			"**[0:00]** Part 1.",
			"**[0:05]** Part 2.",
			"**[0:10]** Part 3.",
			"**[0:12]** ✏ this proof is on the exam",
			"**[0:15]** Part 4.",
			"**[0:20]** Part 5.",
			"**[0:25]** Part 6.",
			"**[0:27]** ✏ and this one too",
		]);
	});

	it("is kept when the plugin is unloaded during the recording", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(7);
		await idle(session);
		session.note("typed just before Obsidian was closed");
		await session.dispose();
		expect(world.transcript()).toContain("**[0:07]** ✏ typed just before Obsidian was closed");
		expect(world.journal.read()).toBeNull();
	});
});

// -------------------------------------------------------------------- a crash

describe("typed notes after a crash", () => {
	beforeEach(() => {
		vi.stubGlobal("window", { setInterval: () => 0, clearInterval: () => undefined, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) });
	});
	afterEach(() => vi.unstubAllGlobals());

	const idle = (session: LectureSession): Promise<void> => until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");

	it("are in the note already when the crash comes after the note was written", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		let session: LectureSession | null = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2, 3);
		recorder.speak(10);
		await idle(session);
		session.note("this proof is on the exam", 6);
		await until(() => world.transcript().includes("✏"), "the typed note in the note");
		await until(() => world.files.get([...world.files.keys()][0] ?? "")?.length === 3, "the slice");
		// The crash: no stop(), no dispose().
		session = null;
		const name = world.audioName();
		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		if (!result || result === "closing") throw new Error("the cut-off recording was not found");
		// Already there: not written a second time.
		expect(result.typedRestored).toBeUndefined();
		expect(result).toMatchObject({ audioKept: true, noteFound: true, hasTranscript: true, gapAdded: true });
		expect(world.transcript().split("\n\n")).toEqual([`![[${name}]]`, "**[0:00]** Part 1.", "**[0:05]** Part 2.", "**[0:06]** ✏ this proof is on the exam", "**[0:10]** ⚠ Not transcribed (0:10–end)"]);
		expect(world.journal.read()).toBeNull();
	});

	it("are put back from the journal when the note could not be written before the crash", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		let session: LectureSession | null = new LectureSession(world.plugin(), recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(1, 2, 3);
		recorder.speak(10);
		await idle(session);
		const before = world.transcript();
		// The note is held by something else (a sync client): every write of it fails from here on.
		world.writeFails = true;
		const writes = world.transcriptWrites;
		session.note("this proof is on the exam", 6);
		session.note("ask: why n log n?");
		session.note("ask: why n log n?");
		await until(() => world.transcriptWrites > writes, "the write that fails");
		expect(world.transcript()).toBe(before);
		expect(world.journal.read()?.typed).toEqual([
			{ at: 6, text: "this proof is on the exam" },
			{ at: 10, text: "ask: why n log n?" },
			{ at: 10, text: "ask: why n log n?" },
		]);
		await until(() => world.files.get([...world.files.keys()][0] ?? "")?.length === 3, "the slice");
		session = null;
		world.writeFails = false;

		const name = world.audioName();
		const result = await recoverInterrupted(world.journal, world.recoveryIO);
		if (!result || result === "closing") throw new Error("the cut-off recording was not found");
		expect(result).toMatchObject({ audioKept: true, noteFound: true, typedRestored: 3, gapAdded: true });
		// In time order, after what the note held and in front of the line for the rest, the one typed twice there twice.
		expect(world.transcript().split("\n\n")).toEqual([`![[${name}]]`, "**[0:06]** ✏ this proof is on the exam", "**[0:10]** ✏ ask: why n log n?", "**[0:10]** ✏ ask: why n log n?", "**[0:00]** ⚠ Not transcribed (0:00–end)"]);
		expect(world.journal.read()).toBeNull();
		// Once: a second look finds nothing and adds nothing.
		expect(await recoverInterrupted(world.journal, world.recoveryIO)).toBeNull();

		// The rest of the lecture is transcribed from the audio, and the notes are still there.
		let n = 0;
		const fills = await fillGaps(world.transcript(), {
			sampleRate: RATE,
			chunker: { maxChunkSec: 5 },
			loadAudio: async () => tone(10),
			transcribe: async () => {
				const text = `Part ${++n}.`;
				return { text, segments: [{ start: 0, end: 2, text }] };
			},
		});
		const filled = applyGapFills(world.transcript(), fills.fills);
		expect(typedNotesOf(filled)).toEqual([
			{ at: 6, text: "this proof is on the exam" },
			{ at: 10, text: "ask: why n log n?" },
			{ at: 10, text: "ask: why n log n?" },
		]);
		expect(filled).toContain("**[0:00]** Part 1.\n\n**[0:05]** Part 2.");
	});

	const entry = (extra: Partial<OpenRecording> = {}): OpenRecording => ({ audioPath: "Courses/Bio/attachments/rec.webm", notePath: NOTE_PATH, course: "Bio", date: "2026-11-18", transcribedSec: 20, ...extra });
	const world = (section: string | null, stored: unknown, audioBytes = 9) => {
		let journalNow: unknown = stored;
		let body = section;
		const journal: RecordingJournal = { read: () => parseOpenRecording(journalNow), write: (e) => (journalNow = e) };
		const io: RecoveryIO = {
			fileSize: async () => (audioBytes > 0 ? audioBytes : null),
			readSection: async () => body,
			writeSection: async (_t, _h, b) => {
				body = b;
			},
			removeFile: async () => undefined,
		};
		return { journal, io, section: () => body };
	};

	it("only those the note does not hold are added, under this recording's own embed", async () => {
		// An earlier recording into the same note holds the very same words at the very same time.
		const section = ["![[first.webm]]", "", "**[0:00]** Monday's words.", "", note(6, "exam"), "", "![[rec.webm]]", "", "**[0:00]** Tuesday's words.", "", note(12, "already written")].join("\n");
		const w = world(section, entry({ typed: [{ at: 6, text: "exam" }, { at: 12, text: "already written" }, { at: 18, text: "not written yet" }] }));
		const result = await recoverInterrupted(w.journal, w.io);
		expect(result).toMatchObject({ typedRestored: 2, gapAdded: true });
		expect(w.section()?.split("\n\n")).toEqual(["![[first.webm]]", "**[0:00]** Monday's words.", "**[0:06]** ✏ exam", "![[rec.webm]]", "**[0:00]** Tuesday's words.", "**[0:12]** ✏ already written", "**[0:06]** ✏ exam", "**[0:18]** ✏ not written yet", "**[0:20]** ⚠ Not transcribed (0:20–end)"]);
	});

	it("the same words typed twice in the same second are two notes, and the note gets the one it lacks", async () => {
		const twice = [{ at: 6, text: "exam" }, { at: 6, text: "exam" }, { at: 6, text: "exam" }];
		const w = world(`![[rec.webm]]\n\n${note(6, "exam")}`, entry({ typed: twice }));
		expect(await recoverInterrupted(w.journal, w.io)).toMatchObject({ typedRestored: 2 });
		expect(w.section()?.split("✏ exam")).toHaveLength(4);
	});

	it("are put back without an audio copy too, and are not taken for transcript", async () => {
		const w = world("_Recording…_", entry({ audioPath: "", typed: [{ at: 3, text: "the only thing that was written down" }] }), 0);
		const result = await recoverInterrupted(w.journal, w.io);
		if (!result || result === "closing") throw new Error("not found");
		expect(result).toMatchObject({ audioKept: false, noteFound: true, hasTranscript: false, typedRestored: 1, gapAdded: false });
		expect(w.section()).toBe("**[0:03]** ✏ the only thing that was written down");
		// A note that holds only what the student typed has no "transcript written so far".
		const only = world(`![[rec.webm]]\n\n${note(3, "x")}`, entry({ typed: [{ at: 3, text: "x" }] }));
		expect(await recoverInterrupted(only.journal, only.io)).toMatchObject({ hasTranscript: false, gapAdded: true });
		const marked = world("![[rec.webm]]\n\n**[0:00]** Words.", entry());
		expect(await recoverInterrupted(marked.journal, marked.io)).toMatchObject({ hasTranscript: true });
	});

	it("are said in the notice when the note is gone, because they are nowhere else", async () => {
		const w = world(null, entry({ typed: [{ at: 75, text: "this proof is on the exam" }, { at: 130, text: "hw due friday" }] }));
		const result = await recoverInterrupted(w.journal, w.io);
		if (!result || result === "closing") throw new Error("not found");
		expect(result).toMatchObject({ noteFound: false, typedLost: [{ at: 75, text: "this proof is on the exam" }, { at: 130, text: "hw due friday" }] });
		expect(recoveryNotice(result, "Transcribe the missing parts again")).toBe(
			`The recording of Bio (2026-11-18) was cut off before it was stopped. Its audio is in Courses/Bio/attachments/rec.webm; the note ${NOTE_PATH} was not found. The notes you typed during it: [1:15] this proof is on the exam; [2:10] hw due friday.`,
		);
		// Without audio there was nothing to say before; the notes are said all the same.
		const bare = world(null, entry({ audioPath: "", typed: [{ at: 5, text: "x" }] }), 0);
		const lost = await recoverInterrupted(bare.journal, bare.io);
		if (!lost || lost === "closing") throw new Error("not found");
		expect(recoveryNotice(lost, "cmd")).toBe(`The recording of Bio (2026-11-18) was cut off before it was stopped; the note ${NOTE_PATH} was not found. The notes you typed during it: [0:05] x.`);
		// And nothing new is said when nothing was typed.
		const quiet = world(null, entry({ audioPath: "" }), 0);
		const none = await recoverInterrupted(quiet.journal, quiet.io);
		if (!none || none === "closing") throw new Error("not found");
		expect(recoveryNotice(none, "cmd")).toBe("");
	});

	it("the journal keeps typed notes through storage, and drops what is not one", () => {
		const stored = JSON.parse(JSON.stringify(entry({ typed: [{ at: 6.5, text: "kept **as** [typed]" }] }))) as unknown;
		expect(parseOpenRecording(stored)?.typed).toEqual([{ at: 6.5, text: "kept **as** [typed]" }]);
		const junk = { ...entry(), typed: [{ at: 1, text: "ok" }, { at: "2", text: "no time" }, { at: 3 }, { at: 4, text: "   " }, null, "x", { at: -1, text: "before the start" }, { at: 5, text: "two\nlines" }] };
		expect(parseOpenRecording(junk)?.typed).toEqual([
			{ at: 1, text: "ok" },
			{ at: 5, text: "two lines" },
		]);
		expect(parseOpenRecording({ ...entry(), typed: "nope" })).not.toHaveProperty("typed");
		expect(parseOpenRecording(entry())).not.toHaveProperty("typed");
	});
});
