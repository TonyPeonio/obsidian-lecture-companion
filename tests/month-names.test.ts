// Dates with the name of a month, in the languages of the plugin and as students write them in file names.
import { describe, expect, it } from "vitest";
import { recordingTime } from "../src/core/inbox";
import { dayComesFirst, detectDate, toISODate } from "../src/core/notes";
import { dateOfNote, isEntryHeader, splitEntries } from "../src/core/split";

const NOW = new Date("2026-12-26T12:00:00");
const table = (rows: Record<string, string | null>, dayFirst = false): void => {
	for (const [text, day] of Object.entries(rows)) expect.soft(detectDate(text, NOW, dayFirst), text).toBe(day);
};

describe("the name of a month", () => {
	it("in English, on either side of the day", () => {
		table({
			"Nov 5 2026": "2026-11-05",
			"November 5, 2026": "2026-11-05",
			"5 November 2026": "2026-11-05",
			"5th Nov": "2026-11-05",
			"Oct. 5th": "2026-10-05",
			"Mon Nov 5": "2026-11-05",
			"Sept5": "2026-09-05",
			"5-Nov-2025": "2025-11-05",
			"5Nov2025": "2025-11-05",
			"Nov_5_2025": "2025-11-05",
			"Nov-5-2025": "2025-11-05",
			"Lecture3_Nov5_Sorting": "2026-11-05",
			"5 Nov 25": "2025-11-05",
		});
	});

	it("after a number that counts the lecture or belongs to the course", () => {
		table({
			"Lecture 4 Nov 5": "2026-11-05",
			"Lecture 4 Nov 5 2025": "2025-11-05",
			"Week 10 Oct 12": "2026-10-12",
			"CS101 Nov 5 2026": "2026-11-05",
			"CS 101 Nov 5": "2026-11-05",
			"4 Nov 5 2026": "2026-11-05",
			"3. Nov 5": "2026-11-05",
		});
	});

	it.each([
		["German", { "5. Oktober 2026": "2026-10-05", "Vorlesung 3 - 12. März 2025": "2025-03-12", "8. Januar 2026": "2026-01-08", "24. Dezember 2025": "2025-12-24", "3 Mai 2026": "2026-05-03", "12 Juni 2026": "2026-06-12", "4 Juli 2026": "2026-07-04" }],
		["Spanish", { "5 de octubre de 2026": "2026-10-05", "Clase 4 - 15 de septiembre de 2025": "2025-09-15", "12 marzo 2026": "2026-03-12", "8 enero 2026": "2026-01-08", "3 agosto 2026": "2026-08-03", "1 de mayo": "2026-05-01", "9 diciembre 2025": "2025-12-09" }],
		["French", { "5 octobre 2026": "2026-10-05", "1er février 2026": "2026-02-01", "12 mars 2026": "2026-03-12", "Cours 3 - 15 septembre 2025": "2025-09-15", "4 août 2026": "2026-08-04", "4 aout 2026": "2026-08-04", "9 décembre 2025": "2025-12-09", "3 juin 2026": "2026-06-03", "3 juillet 2026": "2026-07-03", "3 avril": "2026-04-03" }],
		["Portuguese", { "5 de outubro de 2026": "2026-10-05", "Aula 2 - 3 de março de 2026": "2026-03-03", "8 janeiro 2026": "2026-01-08", "7 de setembro": "2026-09-07", "6 fevereiro 2026": "2026-02-06", "1 dezembro 2025": "2025-12-01", "2 junho 2026": "2026-06-02" }],
		["Italian and Dutch", { "5 ottobre 2026": "2026-10-05", "8 gennaio 2026": "2026-01-08", "12 maart 2026": "2026-03-12", "8 januari 2026": "2026-01-08", "3 mei 2026": "2026-05-03" }],
		["Chinese, Japanese and Korean", { "2026年10月5日": "2026-10-05", "第3讲 10月5日": "2026-10-05", "2025年9月15号 细胞": "2025-09-15", "2026년 10월 5일": "2026-10-05" }],
	])("in %s", (_language, rows) => table(rows));

	it("written with accents of their own (macOS file names)", () => {
		table({ ["9 décembre 2025".normalize("NFD")]: "2025-12-09", ["12. März 2025".normalize("NFD")]: "2025-03-12" });
	});

	it("is no part of another word, and no planet", () => {
		table({
			"Lecture 4 Decision trees": null,
			"Lecture 3 Markov chains": null,
			"Marketing 101 week 1": null,
			"Lecture 2 Separation": null,
			"Lecture 4 Mars rovers": null,
			"Lecture 4 Julius Caesar": null,
			"Week 5 Maya civilization": null,
			"Lecture 3 Marx": null,
			"Lecture 3 Novel": null,
			"Week 2 Octopus": null,
			"Lecture 2 Junior": null,
			"Problem set 4": null,
			"Lecture 3 AVR": null,
			"Decembrists 5": null,
		});
	});

	it("'3. March' is a numbered heading, but a date where the day is written first", () => {
		expect(detectDate("3. March on Washington", NOW)).toBeNull();
		expect(detectDate("3. November", NOW)).toBeNull();
		expect(detectDate("3. November", NOW, true)).toBe("2026-11-03");
		expect(detectDate("3. November 2025", NOW)).toBe("2025-11-03");
	});

	it("goes on to the next one when the first is no date", () => {
		table({ "May Day, 1 May 2026": "2026-05-01", "Exam in Nov, notes of Oct 5": "2026-10-05" });
	});
});

describe("notes with such dates", () => {
	it("a semester note in German, French and Spanish is split at its dates", () => {
		const days = (md: string, dayFirst = true): (string | null)[] => splitEntries(md, NOW, dayFirst).map((e) => e.date);
		expect(days("5. Oktober 2026\nZellen.\n\n12. Oktober 2026\nEnzyme.\n")).toEqual(["2026-10-05", "2026-10-12"]);
		expect(days("## 5. Oktober\nZellen.\n\n## 12. Oktober\nEnzyme.\n")).toEqual(["2026-10-05", "2026-10-12"]);
		expect(days("## 5 octobre 2026\nCellules.\n\n## 12 octobre 2026\nEnzymes.\n")).toEqual(["2026-10-05", "2026-10-12"]);
		expect(days("Clase 1 - 5 de octubre de 2026\nCélulas.\n\nClase 2 - 12 de octubre de 2026\nEnzimas.\n")).toEqual(["2026-10-05", "2026-10-12"]);
	});

	it("a numbered list is no row of lectures", () => {
		expect(isEntryHeader("3. March on Washington")).toBe(false);
		expect(isEntryHeader("5. Oktober 2026 war ein Montag, an dem viel passierte", true)).toBe(false);
		expect(isEntryHeader("5. Aufgabe", true)).toBe(false);
	});

	it("the line of a property below the title says the day (Notion), a deadline does not", () => {
		for (const [md, day] of [
			["# Cells\n\nClass: Biology\nCreated: October 5, 2026 9:41 AM\nType: Lecture\n\nSmall.", "2026-10-05"],
			["# Cells\n\n**Date:** 2026-10-05\n\nSmall.", "2026-10-05"],
			["Biology 101\n10/5/2026\n\nSmall.", "2026-10-05"],
			["# Zellen\n\nDatum: 5. Oktober 2026\n\nKlein.", "2026-10-05"],
			["# Cells\n\nDue date: 3/20/2026\n", null],
			["# Cells\n\nDate due: 3/20/2026\n", null],
			["# Enzymes\n\nReading: chapter 4. Problem set due 3/20/2026.", null],
			["# Cells\n\nExam: 10/14/2026", null],
			["Midterm is on October 14.\n\nCells.", null],
		] as const)
			expect.soft(dateOfNote(md, NOW), md).toBe(day);
	});

	it("'Theorem 13.2.10' does not tell the order of the other dates", () => {
		expect(dayComesFirst(["Lecture 2 - Theorem 13.2.10"], false, NOW)).toBe(false);
		expect(splitEntries("## Lecture 1 - 9/8/2026\na\n\n## Lecture 2 - Theorem 13.2.10\nb\n\n## Lecture 3 - 9/15/2026\nc", NOW).map((e) => e.date)).toEqual(["2026-09-08", "2026-09-08", "2026-09-15"]);
	});
});

describe("a recording named with such a date", () => {
	const mailed = new Date("2026-12-26T11:00:00").getTime();
	const day = (name: string, dayFirst = false): string => toISODate(recordingTime(name, mailed, NOW, dayFirst).at);
	it("belongs to that day", () => {
		expect(day("Vorlesung 5. Oktober 2026.m4a", true)).toBe("2026-10-05");
		expect(day("Cours du 5 octobre 2026.m4a", true)).toBe("2026-10-05");
		expect(day("CS101 Nov 5.m4a")).toBe("2026-11-05");
		expect(day("Mark 12.m4a")).toBe("2026-12-26");
	});
	it("in digits, with the day first where it is written so", () => {
		expect(day("05.10.2026 Analysis.m4a", true)).toBe("2026-10-05");
		expect(day("05.10.2026 Analysis.m4a")).toBe("2026-05-10");
	});
});
