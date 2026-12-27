// Transcripts and dates that were made by other programs: speakers, video files, short years, timetables among
// pasted notes, and the same recording transcribed again.
import { describe, expect, it } from "vitest";
import { parseCaptions } from "../src/core/captions";
import { dayComesFirst, detectDate, toISODate } from "../src/core/notes";
import { splitEntries } from "../src/core/split";
import { withoutRecording } from "../src/core/play-target";
import { findGaps } from "../src/core/transcript";
import { recordingTime } from "../src/core/inbox";

const NOW = new Date("2026-12-26T12:00:00");
const clock = (s: number): string => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;
const vtt = (lines: string[]): string => `WEBVTT\n\n${lines.map((l, i) => `${i + 1}\n${clock(i * 5)} --> ${clock(i * 5 + 4)}\n${l}\n\n`).join("")}`;
const texts = (x: ReturnType<typeof parseCaptions>): string[] | undefined => x?.segments.map((s) => s.text);

describe("names in the captions of one lecturer", () => {
	const ada = (n: number): string => `Ada Lovelace: Sentence ${n}.`;
	for (const other of ["Sam Lee (he/him): Why is that?", "sam: Why is that?", "张伟: Why is that?", "Why is that?"]) {
		const lines = [...Array.from({ length: 10 }, (_, i) => ada(i)), other, ...Array.from({ length: 10 }, (_, i) => ada(10 + i))];
		it(`${other}`, () => {
			const got = texts(parseCaptions(vtt(lines)));
			expect(got?.filter((l) => l.startsWith("Ada Lovelace:")).length).toBeLessThan(3);
			expect(got).toContain(other);
		});
	}
	it("every name is known", () => {
		const got = texts(parseCaptions(vtt([ada(1), ada(2), ada(3), "Sam Lee: Why is that?", ada(4)])));
		expect(got).toEqual(["Sentence 1.", "Sentence 2.", "Sentence 3.", "Sam Lee: Why is that?", "Sentence 4."]);
	});
});

describe("a video that waits for its transcript", () => {
	const section = (f: string): string => `![[${f}]]\n\n**[0:00]** Words.\n\n**[1:00]** ⚠ Not transcribed (1:00–10:00)`;
	for (const f of ["a.mov", "a.mkv", "a.m4v", "a.mp4"]) {
		it(`${f}`, () => expect(findGaps(section(f))[0]?.audio).toBe(f));
	}
});

describe("dates with a short year", () => {
	for (const dayFirst of [false, true]) {
		it(`the year is first, day first ${dayFirst}`, () => {
			expect(["25-09-15", "25.10.06", "26-10-05 Limits", "24-09-12", "Lecture 3 - 24-10-31"].map((s) => detectDate(s, NOW, dayFirst))).toEqual(["2025-09-15", "2025-10-06", "2026-10-05", "2024-09-12", "2024-10-31"]);
		});
		it(`the day stays the day, day first ${dayFirst}`, () => {
			expect(["19.10.26", "13.10.24", "31-10-25", "19.10.2026 Analysis", "25/11/2026", "24.09.2025"].map((s) => detectDate(s, NOW, dayFirst))).toEqual(["2026-10-19", "2024-10-13", "2025-10-31", "2026-10-19", "2026-11-25", "2025-09-24"]);
		});
	}
	it("both ends can be the year: the others in the folder say, then the language", () => {
		expect(dayComesFirst(["25-09-22", "25-09-15"], true, NOW)).toBe(false);
		expect(dayComesFirst(["22-09-25", "15-09-25"], false, NOW)).toBe(true);
		expect(detectDate("25-09-22", NOW, false)).toBe("2025-09-22");
		expect(detectDate("22-09-25", NOW, true)).toBe("2025-09-22");
	});
	it("the split", () => {
		const md = "## 25-09-15 Limits\na\n\n## 25-09-22 Derivatives\nb\n\n## 25-10-06 Integrals\nc";
		for (const e of splitEntries(md, NOW)) expect(e.date).toBe(`20${e.title.slice(0, 8)}`);
	});
});

const TRIP = "Field trip on Monday\n\nMeet at the station\t8:15\nTrain leaves\t8:32\nArrival in Bonn\t9:47\nMuseum, group A\t10:30\nMuseum, group B\t11:15\nLunch\t12:30\n\nBring your student card and 12 euro.";
const MINUTES = "Welcome  9:00\nAda opened the meeting.\nBudget  9:10\nThe budget was approved, 400 euro for posters.\nPosters  9:25\nBen prints them.\nTrip  9:40\nNo decision.\nAny other business  9:55\nNone.\nNext meeting on Friday.";
const CONFERENCE = "Keynote\t9:00\nAda Lovelace\nBreak\t10:00\nTalk 1\t10:30\nSam Roe\nLunch\t12:00\nTalk 2\t13:00\nBen Oz\nBreak\t14:00\nTalk 3\t14:30\nEve Li\nPanel\t15:30\nAll speakers\nDinner\t18:00";
const TEAMS = "Ada Lovelace   0:03\nGood morning.\n\nAda Lovelace   0:20\nToday cells.\n\nSam   0:40\nWhy?\n\nAda Lovelace   0:50\nBecause.\n\nSam   0:55\nI see.\n\nAda Lovelace   1:00\nBye.\n";
describe("pasted notes with times in them", () => {
	for (const [name, text] of Object.entries({ TRIP, MINUTES, CONFERENCE })) {
		it(`${name}`, () => expect(parseCaptions(text, true)).toBeNull());
	}
	it("a Teams transcript is still one", () => {
		expect(parseCaptions(TEAMS, true)?.segments).toHaveLength(6);
	});
	it("given as a transcript it is still read", () => expect(parseCaptions(MINUTES)?.segments).toHaveLength(5));
});

describe("the same recording again", () => {
	it("a picture does not end the recording, and stays", () => {
		const { rest } = withoutRecording("**[0:00]** other\n\n![[a.m4a]]\n\n**[0:00]** Old one.\n\n![[board.png]]\n\n**[0:20]** Old two.\n\n![[b.m4a]]\n\n**[0:00]** second", "a.m4a");
		expect(rest).toBe("**[0:00]** other\n\n![[board.png]]\n\n![[b.m4a]]\n\n**[0:00]** second");
	});
	it("what was written by hand stays", () => {
		const { rest, marks } = withoutRecording("![[a.m4a]]\n\n**[0:00]** Old one.\n\nmy own remark\n\n**[0:15]** ⭐ Important: comes in the exam\n\n**[0:20]** ⭐ Important\n\n**[0:22]** ✏ typed\n\n**[0:25]** ⚠ Not transcribed (0:25–0:40)\n\n### After the break\n\n- [ ] ask about this\n\n**[0:40]** **Q:** Old two?", "a.m4a");
		expect(rest).toBe("my own remark\n\n**[0:15]** ⭐ Important: comes in the exam\n\n### After the break\n\n- [ ] ask about this");
		expect(marks).toEqual([{ at: 20, kind: "important" }, { at: 22, kind: "note", text: "typed" }]);
	});
});

describe("a semester in one note", () => {
	const md = (heads: string[]): string => heads.map((h, i) => `## ${h}\nTopic ${i}`).join("\n\n");
	const heads = ["05.10.2026", "12.10.2026", "19.10.2026", "02.11.2026"];
	it("one clear header tells the order of the others", () => expect(splitEntries(md(heads), NOW).map((e) => e.date)).toEqual(["2026-10-05", "2026-10-12", "2026-10-19", "2026-11-02"]));
	it("month first", () => expect(splitEntries(md(["10/05/2026", "10/12/2026", "10/19/2026"]), NOW).map((e) => e.date)).toEqual(["2026-10-05", "2026-10-12", "2026-10-19"]));
});

describe("numbers that are no date", () => {
	it.each(["Theorem 13.2.10", "Lecture 20.1.10", "Section 15.3.12"])("%s", (s) => {
		expect(detectDate(s, NOW)).toBeNull();
		expect(detectDate(s, NOW, true)).toBeNull();
	});
});

describe("a phone recording named after its day", () => {
	it.each([
		["05.10.2026.m4a", "2026-10-05T11:30:00", "2026-10-05"],
		["05.10.2026.m4a", "2026-05-10T11:30:00", "2026-05-10"],
		["Aufnahme 12-10-2026.m4a", "2026-10-12T11:30:00", "2026-10-12"],
		["19.10.2026.m4a", "2026-10-20T11:30:00", "2026-10-19"],
	])("%s, written %s", (name, written, day) => {
		expect(toISODate(recordingTime(name, new Date(written).getTime(), NOW).at)).toBe(day);
	});
});
