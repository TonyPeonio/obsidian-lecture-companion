// "Make a review note": the moments the student marked while recording (❓ confusing, ⭐ important),
// each with the paragraph spoken right after the mark. Against fixture transcripts, as the plugin
// writes them (renderTranscript) and as they sit in a note.

import { describe, expect, it } from "vitest";
import { buildReviewNote, markedMoments, type ReviewLecture } from "../src/core/review";
import { gapLine, parseTranscript, renderTranscript, type MarkKind, type ParsedParagraph } from "../src/core/transcript";

const SUMMARY = "### In one sentence\nKernels let linear methods learn nonlinear boundaries.\n### Key points\n- A kernel is an inner product in a feature space [01:10]";

/** A lecture with a mark in the middle of each kind, as the note holds it. */
const TRANSCRIPT_1 = [
	"![[ML 2026-10-12 1000.webm]]",
	"**[0:00]** Today we look at kernels.",
	"**[1:10]** A kernel is an inner product in a feature space. · [[Lecture 5.pdf#page=3|slide 3]]",
	"**[1:40]** ❓ Confusing",
	"**[1:45]** The kernel trick means we never compute the features themselves,\nonly inner products between pairs of points.",
	"**[5:20]** **Q:** Must a kernel be symmetric?",
	"**[5:31]** ⭐ Important",
	"**[5:40]** Yes, and positive semidefinite: that is Mercer's condition.",
].join("\n\n");

const TRANSCRIPT_2 = ["**[0:00]** Support vector machines maximise the margin.", "**[0:40]** ⭐ Important", "**[0:45]** The margin is the distance to the closest points."].join("\n\n");

const lecture = (date: string, transcript?: string, summary = SUMMARY): ReviewLecture => ({ path: `Courses/ML/${date}.md`, date, summary, ...(transcript === undefined ? {} : { transcript }) });
const note = (lectures: ReviewLecture[]): string => buildReviewNote({ course: "ML", from: "2026-10-01", to: "2026-10-31", lectures });
const moments = (transcript: string) => markedMoments(parseTranscript(transcript));

describe("marked moments of a transcript", () => {
	it("takes the paragraph spoken right after each mark", () => {
		expect(moments(TRANSCRIPT_1)).toEqual([
			{ kind: "confusing", at: 100, text: "The kernel trick means we never compute the features themselves, only inner products between pairs of points." },
			{ kind: "important", at: 331, text: "Yes, and positive semidefinite: that is Mercer's condition." },
		]);
	});

	it("a mark at the very end of the transcript takes the paragraph before it", () => {
		const end = "**[0:00]** First words.\n\n**[9:50]** The exam covers chapters one to four.\n\n**[9:58]** ⭐ Important";
		expect(moments(end)).toEqual([{ kind: "important", at: 598, text: "The exam covers chapters one to four." }]);
		// Two marks at the end, one after the other: both are about the last paragraph, and neither quotes the other.
		expect(moments(`${end}\n\n**[10:02]** ❓ Confusing`).map((m) => [m.kind, m.text])).toEqual([
			["important", "The exam covers chapters one to four."],
			["confusing", "The exam covers chapters one to four."],
		]);
	});

	it("two marks in a row are both about the paragraph that follows", () => {
		const twice = "**[0:00]** Before.\n\n**[0:20]** ⭐ Important\n\n**[0:22]** ❓ Confusing\n\n**[0:30]** After.";
		expect(moments(twice).map((m) => m.text)).toEqual(["After.", "After."]);
	});

	it("a mark set before the first words, written after them, is about those words", () => {
		// renderTranscript puts a mark that has no paragraph before it after the first one.
		const rendered = renderTranscript(
			[
				{ start: 30, end: 40, text: "The first thing said." },
				{ start: 60, end: 70, text: "The second thing said." },
			],
			{ marks: [{ at: 10, kind: "confusing" }] },
		);
		expect(rendered.split("\n\n")[1]).toBe("**[0:10]** ❓ Confusing");
		expect(moments(rendered)).toEqual([{ kind: "confusing", at: 10, text: "The first thing said." }]);
	});

	it("does not quote a stretch that was not transcribed, nor another recording's first words", () => {
		const gap = `**[0:00]** Before the gap.\n\n**[0:20]** ⭐ Important\n\n${gapLine({ start: 25, end: 600 })}\n\n**[10:00]** Ten minutes later.`;
		expect(moments(gap)).toEqual([{ kind: "important", at: 20, text: "Before the gap." }]);
		const second = "![[a.webm]]\n\n**[0:00]** First recording.\n\n**[30:00]** Its last words.\n\n**[30:10]** ❓ Confusing\n\n![[b.webm]]\n\n**[0:00]** Second recording.";
		expect(moments(second)).toEqual([{ kind: "confusing", at: 1810, text: "Its last words." }]);
	});

	it("a mark with no words around it is still listed, without text", () => {
		expect(moments("**[0:05]** ⭐ Important")).toEqual([{ kind: "important", at: 5, text: "" }]);
		expect(moments(`${gapLine({ start: 0, end: Infinity })}\n\n**[0:05]** ❓ Confusing`)).toEqual([{ kind: "confusing", at: 5, text: "" }]);
	});

	it("a kind of mark this version does not know is carried along, never quoted, and does not break the others", () => {
		const unknown = "note" as unknown as MarkKind;
		const paragraphs: ParsedParagraph[] = [
			{ start: 0, text: "Before.", line: 0 },
			{ start: 20, text: "⭐ Important", mark: "important", line: 2 },
			{ start: 22, text: "✏ ask about Mercer", mark: unknown, line: 4 },
			{ start: 30, text: "After.", line: 6 },
		];
		expect(markedMoments(paragraphs)).toEqual([
			{ kind: "important", at: 20, text: "After." },
			{ kind: "note", at: 22, text: "After." },
		]);
		expect(markedMoments([])).toEqual([]);
	});
});

describe("review note: marked moments", () => {
	it("lists them under Marked confusing and Marked important, with the lecture's date, the time and a link", () => {
		const md = note([lecture("2026-10-12", TRANSCRIPT_1), lecture("2026-10-14", TRANSCRIPT_2)]);
		expect(md).toContain("## Marked confusing\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [1:40] — The kernel trick means we never compute the features themselves, only inner products between pairs of points.\n");
		// The time is the mark's own (0:40), not the start of the paragraph quoted (0:45).
		expect(md).toContain(
			"## Marked important\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [5:31] — Yes, and positive semidefinite: that is Mercer's condition.\n- [[Courses/ML/2026-10-14|2026-10-14]] [0:40] — The margin is the distance to the closest points.\n",
		);
		// After what the note had before, confusing first.
		expect(md.indexOf("## Lectures")).toBeLessThan(md.indexOf("## Marked confusing"));
		expect(md.indexOf("## Marked confusing")).toBeLessThan(md.indexOf("## Marked important"));
		expect(md.endsWith("closest points.\n")).toBe(true);
		// The slide link and the question prefix of the transcript are not carried over.
		expect(md).not.toContain("slide 3");
		expect(md).not.toContain("**Q:**");
	});

	it("leaves out a section that would be empty", () => {
		const onlyImportant = note([lecture("2026-10-14", TRANSCRIPT_2)]);
		expect(onlyImportant).toContain("## Marked important");
		expect(onlyImportant).not.toContain("## Marked confusing");
		const onlyConfusing = note([lecture("2026-10-12", "**[0:00]** Words.\n\n**[0:10]** ❓ Confusing\n\n**[0:20]** More words.")]);
		expect(onlyConfusing).toContain("## Marked confusing\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [0:10] — More words.");
		expect(onlyConfusing).not.toContain("## Marked important");
	});

	it("a lecture with no transcript, an empty one or one without marks adds nothing, and the note is as before", () => {
		const before = note([{ path: "Courses/ML/2026-10-12.md", date: "2026-10-12", summary: SUMMARY }]);
		expect(before).not.toContain("Marked");
		for (const transcript of [undefined, "", "_No transcript yet._", "![[rec.webm]]\n\n_Nothing was transcribed._", "**[0:00]** Words without any mark.\n\n**[0:30]** More of them."]) {
			expect(note([lecture("2026-10-12", transcript)]), String(transcript)).toBe(before);
		}
		// Not summarized and not transcribed: still only what the note said before.
		const bare = note([lecture("2026-10-12", "", "")]);
		expect(bare).toContain("_Not summarized yet._");
		expect(bare).not.toContain("Marked");
	});

	it("a lecture that was recorded but not summarized still gives its marks", () => {
		const md = note([lecture("2026-10-14", TRANSCRIPT_2, "")]);
		expect(md).toContain("_Not summarized yet._");
		expect(md).toContain("## Marked important\n\n- [[Courses/ML/2026-10-14|2026-10-14]] [0:40] — The margin is the distance to the closest points.");
	});

	it("only marks of lectures in the range are listed, in lecture order", () => {
		const md = note([lecture("2026-10-12", TRANSCRIPT_1), lecture("2026-10-14", TRANSCRIPT_2)]);
		const important = md.slice(md.indexOf("## Marked important"));
		expect(important.indexOf("2026-10-12")).toBeLessThan(important.indexOf("2026-10-14"));
		expect(note([lecture("2026-10-14", TRANSCRIPT_2)])).not.toContain("Mercer");
	});

	it("a mark at the end of the transcript and one with nothing around it are written without breaking the list", () => {
		const md = note([lecture("2026-10-12", "**[0:00]** The exam covers chapters one to four.\n\n**[0:08]** ⭐ Important"), lecture("2026-10-14", "**[0:05]** ⭐ Important")]);
		expect(md).toContain("## Marked important\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [0:08] — The exam covers chapters one to four.\n- [[Courses/ML/2026-10-14|2026-10-14]] [0:05]\n");
	});

	it("a typed note line of a later version (✏) is not listed and does not stop the marks", () => {
		// Written when typed notes were another branch; since they are merged (0.7.0) the line is read as the student's, see below.
		const md = note([lecture("2026-10-12", "**[0:00]** Words.\n\n**[0:10]** ✏ ask about Mercer\n\n**[0:12]** ❓ Confusing\n\n**[0:20]** More words.")]);
		expect(md).toContain("## Marked confusing\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [0:12] — More words.");
		expect(md).not.toContain("## Marked important");
		expect(md.match(/^## .*$/gm)).toEqual(["## Lectures", "## Marked confusing"]);
	});

	// 0.7.0, with typed notes merged: a ✏ line is the student's words, never what is quoted for a mark.
	it("a typed note right after a mark, or right before a mark at the end, is never quoted as what was said", () => {
		const after = note([lecture("2026-10-12", "**[0:00]** Words.\n\n**[0:10]** ⭐ Important\n\n**[0:11]** ✏ this proof is on the exam\n\n**[0:20]** The proof goes by induction.")]);
		expect(after).toContain("## Marked important\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [0:10] — The proof goes by induction.\n");
		const atEnd = note([lecture("2026-10-12", "**[0:00]** The exam covers chapters one to four.\n\n**[0:07]** ✏ ask which chapters exactly\n\n**[0:08]** ❓ Confusing")]);
		expect(atEnd).toContain("## Marked confusing\n\n- [[Courses/ML/2026-10-12|2026-10-12]] [0:08] — The exam covers chapters one to four.\n");
		for (const md of [after, atEnd]) {
			expect(md).not.toContain("✏");
			expect(md).not.toMatch(/on the exam|which chapters exactly/);
			expect(md.match(/^## Marked .*$/gm)).toHaveLength(1);
		}
	});
});
