// The exact limits of small rules: the first and the last value on each side. A "<" that becomes
// "<=" is seen here and nowhere else.

import { describe, expect, it } from "vitest";
import { CanvasClient } from "../src/core/canvas";
import { deadlineBullets } from "../src/core/deadlines";
import { guessCourse } from "../src/core/inbox";
import { slideLikeness } from "../src/core/match";
import { detectDate } from "../src/core/notes";
import { isOwnNetwork } from "../src/core/providers";
import { parseSaidQuery, scoreParagraph } from "../src/core/said";
import { parseWeeklySchedule } from "../src/core/schedule";
import { isEntryHeader } from "../src/core/split";
import { translationChunks } from "../src/core/translate";
import { parseTranscript } from "../src/core/transcript";
import { formatBytes } from "../src/core/whisper/models";

describe("sizes", () => {
	it.each([
		[999, "999 B"],
		[1000, "1 kB"],
		[999_000, "999 kB"],
		[1_000_000, "1 MB"],
		[488_000_000, "488 MB"],
		[1_000_000_000, "1.00 GB"],
		[1_620_000_000, "1.62 GB"],
	])("%i bytes are %s", (bytes, text) => expect(formatBytes(bytes)).toBe(text));
});

describe("dates in a name", () => {
	it.each([
		["2026-03-01", "2026-03-01"],
		["2026-12-31", "2026-12-31"],
		["2026-01-01", "2026-01-01"],
		["March 1, 2026", "2026-03-01"],
		["2000-01-01", "2000-01-01"],
		["2100-12-31", "2100-12-31"],
		["2026-03-00", null],
		["2026-03-32", null],
		["2026-13-01", null],
		["2026-00-10", null],
		["1999-12-31", null],
		["2101-01-01", null],
	])("%s is %s", (text, date) => expect(detectDate(text, new Date("2026-03-02T12:00:00"))).toBe(date));
});

describe("addresses of the own network", () => {
	it.each([
		["http://100.64.0.1", true],
		["http://100.127.255.1", true],
		["http://100.63.0.1", false],
		["http://100.128.0.1", false],
		["http://172.16.0.1", true],
		["http://172.31.0.1", true],
		["http://172.15.0.1", false],
		["http://172.32.0.1", false],
		["http://192.168.0.1", true],
		["http://192.169.0.1", false],
		["http://10.255.0.1", true],
		["http://11.0.0.1", false],
	])("%s: %s", (url, own) => expect(isOwnNetwork(url)).toBe(own));
});

describe("the class a recording belongs to", () => {
	const classes = parseWeeklySchedule("Bio = Mon 10:00-11:00").classes;
	const at = (h: number, m: number, kind: "start" | "end") => guessCourse(classes, { at: new Date(2026, 2, 2, h, m), kind });
	it.each([
		[9, 39, null],
		[9, 40, "Bio"],
		[10, 55, "Bio"],
		[10, 56, null],
	])("started at %i:%i", (h, m, course) => expect(at(h, m, "start")).toBe(course));
	it.each([
		[10, 4, null],
		[10, 5, "Bio"],
		[11, 20, "Bio"],
		[11, 21, null],
	])("ended at %i:%i", (h, m, course) => expect(at(h, m, "end")).toBe(course));
});

describe("what looks like a deck", () => {
	const pages = (n: number): string => Array.from({ length: n }, (_, i) => `--- Page ${i + 1} ---\nTitle ${i + 1}\nA short point`).join("\n");
	it("is judged by its pages: from four on it may be one, from eight on it is one", () => {
		const [three, four, seven, eight] = [3, 4, 7, 8].map((n) => slideLikeness("week3.pdf", pages(n)));
		expect(three).toBeCloseTo(0.5);
		expect(four).toBeCloseTo(0.8);
		expect(seven).toBeCloseTo(0.8);
		expect(eight).toBeCloseTo(1);
	});
});

describe("the heading of an entry", () => {
	it("has fourteen words at most", () => {
		const words = (n: number): string => ["Lecture", "3:", ...Array.from({ length: n - 2 }, () => "word")].join(" ");
		expect(isEntryHeader(words(14))).toBe(true);
		expect(isEntryHeader(words(15))).toBe(false);
	});
});

describe("deadlines in a summary", () => {
	it("a wrapped line belongs to its bullet; one after an empty line does not", () => {
		const summary = (between: string): string => `### Announcements and deadlines\n- Homework 3 is due\n${between}  on Friday\n- Exam on 20 March`;
		expect(deadlineBullets(summary(""))).toEqual(["Homework 3 is due on Friday", "Exam on 20 March"]);
		expect(deadlineBullets(summary("\n"))).toEqual(["Homework 3 is due", "Exam on 20 March"]);
	});
});

describe("a transcript that is translated in parts", () => {
	it("each paragraph is in exactly one of them", () => {
		const md = Array.from({ length: 9 }, (_, i) => `**[${i}:00]** Sentence number ${i} of the lecture.`).join("\n\n");
		const chunks = translationChunks(parseTranscript(md), 120);
		expect(chunks.length).toBeGreaterThan(2);
		expect(chunks.join("\n\n")).toBe(md);
	});
});

describe("words that are looked for", () => {
	it("near each other score higher than far apart, in whatever order they were said", () => {
		const query = parseSaidQuery("bubble sort");
		if (!query) throw new Error("no query");
		const score = (text: string): number => scoreParagraph(text, query) ?? -1;
		const far = score("sort is a word that comes long before the other one which is bubble");
		expect(score("a sort called bubble and then nothing else that matters here at all")).toBeGreaterThan(far);
		expect(score("a bubble moves up in every sort and then nothing else matters here")).toBeGreaterThan(far);
		expect(far).toBeGreaterThan(0);
	});
});

describe("what Canvas answers when it refuses", () => {
	const canvasErrorOf = async (status: number, answer: unknown): Promise<string> => {
		const client = new CanvasClient(() => "https://school.example", () => "test-token", async () => ({ status, headers: {}, text: JSON.stringify(answer), arrayBuffer: new ArrayBuffer(0) }));
		return client.self().then(() => "no error", (err: Error) => err.message);
	};
	it("is passed on in its own words, and without any there is a sentence all the same", async () => {
		expect(await canvasErrorOf(403, { errors: [{ message: "user not authorized" }] })).toContain("user not authorized");
		const silent = await canvasErrorOf(403, {});
		expect(silent).not.toMatch(/undefined|: *$/);
		expect(silent.length).toBeGreaterThan(20);
		expect(await canvasErrorOf(500, { message: "maintenance" })).toMatch(/500: maintenance/);
		expect(await canvasErrorOf(500, {})).toMatch(/500(?!:)/);
	});
});
