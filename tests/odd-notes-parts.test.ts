// The functions behind odd-notes.test.ts, at their edges.
import { describe, expect, it } from "vitest";
import * as N from "../src/core/notes";
import * as F from "../src/core/flashcards";
import { newDeadlines, withOffered } from "../src/core/deadlines";
import { splitEntries } from "../src/core/split";
import { recordingTime } from "../src/core/inbox";

const JANUARY = new Date(2027, 0, 10, 12);

describe("dates", () => {
	it.each([
		["Oct 14 Cells", "2026-10-14"], ["5 Nov", "2026-11-05"], ["9月5日 笔记", "2026-09-05"], ["Jan 8", "2027-01-08"], ["Jan 20", "2027-01-20"], ["Feb 5", "2027-02-05"],
		["2026-9-5 Intro", "2026-09-05"], ["2026.9.9 Water", "2026-09-09"], ["2026/9/12", "2026-09-12"], ["2026_9_12", "2026-09-12"], ["2026-11-05", "2026-11-05"], ["20261105", "2026-11-05"], ["Nov 5 2025", "2025-11-05"],
		["CSCI 2050 3-1", null], ["Lecture 2026", null], ["2026-13-5", null], ["Theorem 13.2.10", null], ["IP 192.168.1.10", null], ["1.2.2026-9", "2026-01-02"],
	])("%s is %s in January 2027", (text, day) => expect(N.detectDate(text, JANUARY)).toBe(day));
	it("a running note of last autumn is split into last autumn's days", () => {
		expect(splitEntries("## Oct 14\ncells\n## Nov 5\nenzymes", JANUARY).map((e) => e.date)).toEqual(["2026-10-14", "2026-11-05"]);
	});
	it("a recording named after a day of last autumn", () => {
		const at = recordingTime("Oct 14.m4a", JANUARY.getTime(), JANUARY).at;
		expect(N.toISODate(at)).toBe("2026-10-14");
	});
});

describe("sections", () => {
	const mine = "\n\nroom\n\n\n\n```python\na\n\n\nb\n```\n";
	it("the rest of the note stays to the letter", () => {
		const md = `---\na: 1\n---\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\nx\n\n## My notes${mine}`;
		for (const h of ["Summary", "Transcript"]) for (const mode of ["append", "replace"] as const) expect(N.upsertSection(md, h, "New.\n\n\n\nMore.", mode).endsWith(`## My notes${mine}`)).toBe(true);
		const out = N.upsertSection(md, "Summary", "New.", "replace");
		expect(N.upsertSection(out, "Summary", "New.", "replace")).toBe(out);
		expect(N.upsertSection(md, "My notes", "More.")).toBe(`${md.trimEnd()}\n\nMore.\n`);
	});
	it("placeholders of the plugin go, italics of the student stay", () => {
		for (const own of ["_No slides yet._", "_No summary yet._", "_No transcript yet._", "_Only tasks; see the course TODO list._"]) expect(N.upsertSection(`## A\n\n${own}\n`, "A", "x")).toBe("## A\n\nx\n");
		for (const theirs of ["_exam: 1 to 4_", "_No calculators_", "_a_ and _b_"]) expect(N.upsertSection(`## A\n\n${theirs}\n`, "A", "x")).toBe(`## A\n\n${theirs}\n\nx\n`);
	});
	it("an empty section gets no growing gap", () => {
		let md = N.ensureTodoSection("");
		for (let i = 0; i < 5; i++) md = N.ensureTodoSection(N.addLectureLink(md, "2026-11-05", "[[a]]"));
		expect(md).not.toMatch(/\n{4,}/);
		expect(N.addTodos(md, ["- [ ] a"])).toContain("## TODO\n\n- [ ] a\n");
	});
	it("a day's section: own notes end at the plugin's next heading", () => {
		const day = "### My notes\n\na\n\n### Cells\n\nb\n\n#### Summary\n\nc\n\n### Summary\n\nd";
		expect(N.ownNotes(day, 3)).toBe("a\n\n### Cells\n\nb\n\n#### Summary\n\nc");
		expect(N.ownNotes("## My notes\n\na\n\n### Summary\n\nb\n\n## Flashcards\n\nc")).toBe("a\n\n### Summary\n\nb");
	});
	it("the headings of imported notes go below, the title with them", () => {
		expect(N.headingsBelow("# Cells\n\na\n\n## Pumps\n\n```\n# no heading\n```", 3, true)).toBe("#### Cells\n\na\n\n##### Pumps\n\n```\n# no heading\n```");
		expect(N.headingsBelow("# Cells\n\na\n\n## Pumps", 3)).not.toContain("Cells");
	});
});

describe("the course property", () => {
	it.each([
		['course: "Bio"', "Bio"], ["course: Bio", "Bio"], ["course: 'Bio'", "Bio"], ["course:", ""], ["course: ", ""], ['course: ""', ""], ["course: # none", ""], ["course: Bio  # first year", "Bio"], ["course: C# Basics", "C# Basics"],
		['course: "Topics: \\"Free Will\\""', 'Topics: "Free Will"'], [`course: 'Topics: "Free Will"'`, 'Topics: "Free Will"'], ["course: 'Gödel''s proof'", "Gödel's proof"], ['course: "Topics: "Free Will""', 'Topics: "Free Will"'], ['course: "[[Bio]]"', "[[Bio]]"], ["course:\n  - Bio", ""],
	])("%s", (line, name) => {
		for (const eol of ["\n", "\r\n"]) expect(N.courseProperty(`---\n${line}\ndate: 2026-03-02\n---\ntext\ncourse: no`.replace(/\n/g, eol))).toBe(name);
	});
	it("what the plugin writes is read again", () => {
		for (const course of ['Topics: "Free Will"', "Bio", "It's C#", "a 'b' \"c\""]) expect(N.courseProperty(N.renderLectureNote({ course, date: "2026-03-02" }))).toBe(course);
	});
});

describe("file names", () => {
	it("a long one keeps its type, everything else is as before", () => {
		const long = "x".repeat(130);
		expect(N.safeFileName(`${long}.pdf`)).toBe(`${"x".repeat(116)}.pdf`);
		expect(N.safeFileName(`${long}.pptx`)).toHaveLength(120);
		expect(N.safeFileName(long)).toBe("x".repeat(120));
		expect(N.safeFileName("Week 3: Sorting.pdf")).toBe("Week 3- Sorting.pdf");
		expect(N.safeFileName("...")).toBe("untitled");
		expect(N.safeFileName(N.safeFileName(`${long}.pdf`))).toBe(N.safeFileName(`${long}.pdf`));
	});
});

describe("flashcards", () => {
	const summary = "### Questions to review\n1. **What** is a heap? [1:20]\n2. Why?";
	const cards = [{ question: "What is a heap?", answer: "A tree." }];
	it("the plugin's cards give way with their schedule, the student's stay with theirs", () => {
		const old = "#flashcards\n\nWhat is a heap?::Old.\n<!--SR:!2026-04-02,31,270-->\nWhy?::Because. <!--SR:!2026-04-02,31,270-->\nMine::one\n<!--SR:!2026-05-02,31,270-->\n\nWhy?\n?\nMy long answer";
		expect(F.withOwnCards(cards, old, [summary])).toBe("#flashcards\n\nWhat is a heap?::A tree.\n\nMine::one\n<!--SR:!2026-05-02,31,270-->\n\nWhy?\n?\nMy long answer");
		expect(F.withOwnCards(cards, "", [summary])).toBe(F.renderFlashcards(cards));
		expect(F.withOwnCards(cards, F.renderFlashcards(cards), [summary, ""])).toBe(F.renderFlashcards(cards));
	});
});

describe("deadlines that begin with a day", () => {
	it("count by their day, also against the list of an earlier lecture", () => {
		const summary = "### Announcements and deadlines\n- 5. Oktober: Blatt abgeben [0:00]\n1. 12. Oktober: Blatt abgeben [1:10]\n- Quiz [2:00]";
		const todo = "## TODO\n\n- [ ] 5. Oktober: Blatt abgeben [9:00] ([[Courses/Bio/2026-09-28|2026-09-28]])\n";
		expect(newDeadlines(todo, { summary, lecture: "Courses/Bio/2026-10-01", label: "x" }).map((l) => l.slice(6, 18))).toEqual(["12. Oktober:", "Quiz [2:00] "]);
		expect(withOffered([], "a", summary)[0]?.keys).toEqual(["5 oktober blatt abgeben", "12 oktober blatt abgeben", "quiz"]);
	});
});

describe("tasks", () => {
	it("no task, nothing touched; only tasks; a note without My notes", () => {
		const md = "## Transcript\n\n- [ ] said\n\n## My notes\n\n\n\nwords\n";
		expect(N.takeOwnTodos(md)).toEqual({ markdown: md, todos: [] });
		expect(N.takeOwnTodos("## My notes\n\n- [ ] a\n")).toEqual({ markdown: "## My notes\n", todos: ["- [ ] a"] });
		expect(N.takeOwnTodos("- [ ] a")).toEqual({ markdown: "- [ ] a", todos: [] });
	});
});
