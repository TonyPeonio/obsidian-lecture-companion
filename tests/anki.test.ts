import { describe, expect, it } from "vitest";
import { ankiFile, ankiTag, flashcardsOfNote } from "../src/core/anki";

describe("flashcards for Anki", () => {
	it("reads the cards under every Flashcards heading, without the scheduling of Spaced Repetition", () => {
		const md = "## Summary\nA::B is not a card here\n\n## Flashcards\n\n#flashcards\n\nWhat is a cell?::The unit of life. <!--SR:!2026-12-01,3,250-->\nstd::vector is::no\n\n## Transcript\nx::y\n\n### Flashcards\nQ2::A2\n";
		expect(flashcardsOfNote(md)).toEqual([
			{ question: "What is a cell?", answer: "The unit of life." },
			{ question: "std", answer: "vector is::no" },
			{ question: "Q2", answer: "A2" },
		]);
		expect(flashcardsOfNote("no cards")).toEqual([]);
	});

	it("writes a file that names its own deck, columns and tags", () => {
		const file = ankiFile("Machine Learning", [
			{ question: "What is a \"kernel\"?", answer: "A\tfunction", date: "2026-09-01" },
			{ question: "#1 rule?", answer: "Normalize", date: "" },
		]);
		expect(file.split("\n")).toEqual([
			"#separator:tab",
			"#html:false",
			"#notetype:Basic",
			"#deck:Machine Learning",
			"#columns:Front\tBack\tTags",
			"#tags column:3",
			"\"What is a \"\"kernel\"\"?\"\tA function\tlecture-companion Machine_Learning 2026-09-01",
			"\"#1 rule?\"\tNormalize\tlecture-companion Machine_Learning",
			"",
		]);
	});

	it("keeps one card for a question that comes up twice, with the later answer", () => {
		const file = ankiFile("C", [
			{ question: "Why?", answer: "old", date: "2026-09-01" },
			{ question: "why?", answer: "new", date: "2026-09-08" },
		]);
		expect(file).toContain("why?\tnew");
		expect(file).not.toContain("old");
	});

	it("makes tags without spaces", () => {
		expect(ankiTag(" Linear  Algebra::2 ")).toBe("Linear_Algebra_2");
	});
});
