import { describe, expect, it } from "vitest";
import { isCaptionFile, parseCaptions } from "../src/core/captions";
import { videoAt, videoUrl } from "../src/core/video-link";

describe("captions", () => {
	it("knows a caption file by its name", () => {
		expect(["a.vtt", "Lecture 3.SRT", "x.sbv"].every(isCaptionFile)).toBe(true);
		expect(["a.mp3", "vtt", "a.vtt.txt"].some(isCaptionFile)).toBe(false);
	});

	it("reads WebVTT: identifiers, notes, settings, tags and entities are not text", () => {
		const vtt = "\uFEFFWEBVTT\r\nKind: captions\r\n\r\nNOTE made by hand\r\n\r\n1\r\n00:00:01.000 --> 00:00:04.500 align:start position:0%\r\nGood <c.yellow>morning</c> &amp; welcome\r\n\r\n01:02.250 --> 01:04.000\r\nto <i>the</i> lecture\r\n";
		expect(parseCaptions(vtt)?.segments).toEqual([
			{ start: 1, end: 4.5, text: "Good morning & welcome" },
			{ start: 62.25, end: 64, text: "to the lecture" },
		]);
	});

	it("reads SubRip, also with no empty line between the cues", () => {
		const srt = "1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:03,000 --> 00:00:04,000\nTwo\n";
		expect(parseCaptions(srt)?.segments.map((s) => [s.start, s.text])).toEqual([[1, "One"], [3, "Two"]]);
	});

	it("reads SBV", () => {
		expect(parseCaptions("0:00:01.000,0:00:02.500\nOne\n\n0:00:03.000,0:00:04.000\nTwo\n")?.segments).toEqual([
			{ start: 1, end: 2.5, text: "One" },
			{ start: 3, end: 4, text: "Two" },
		]);
	});

	it("writes a line that rolls through several cues once, and keeps a sentence that is said twice", () => {
		const rolling = "WEBVTT\n\n00:00.000 --> 00:02.000\nso today we look\n\n00:02.000 --> 00:04.000\nso today we look\nat eigenvalues\n\n00:04.000 --> 00:06.000\nat eigenvalues\nand why they matter\n";
		expect(parseCaptions(rolling)?.segments.map((s) => s.text)).toEqual(["so today we look", "at eigenvalues", "and why they matter"]);
		const twice = "WEBVTT\n\n00:00.000 --> 00:02.000\nIs that clear?\n\n00:30.000 --> 00:32.000\nIs that clear?\n";
		expect(parseCaptions(twice)?.segments).toHaveLength(2);
	});

	it("names a speaker where the speaker changes, and not when one person speaks throughout", () => {
		const cue = (i: number, text: string): string => `00:0${i}:00.000 --> 00:0${i}:05.000\n${text}\n\n`;
		const zoom = `WEBVTT\n\n${["Ada Lovelace: Hello.", "Ada Lovelace: Today: engines.", "Ada Lovelace: Questions?", "Sam Roe: Yes.", "Sam Roe: Why?", "Sam Roe: And how?"].map((t, i) => cue(i + 1, t)).join("")}`;
		const both = parseCaptions(zoom);
		expect(both?.speakers).toEqual(["Ada Lovelace", "Sam Roe"]);
		expect(both?.segments.map((s) => s.text)).toEqual(["Ada Lovelace: Hello.", "Today: engines.", "Questions?", "Sam Roe: Yes.", "Why?", "And how?"]);
		const one = parseCaptions("WEBVTT\n\n00:01.000 --> 00:02.000\n<v Ada Lovelace>Hello.</v>\n\n00:03.000 --> 00:04.000\n<v Ada Lovelace>Again.</v>\n");
		expect(one?.segments.map((s) => s.text)).toEqual(["Hello.", "Again."]);
	});

	it("reads what YouTube's transcript panel copies, times on their own lines or before the words", () => {
		const own = "0:00\nwelcome back\n0:04\n4 seconds\ntoday is about graphs\n1:02:03\nthat is all";
		expect(parseCaptions(own)?.segments).toEqual([
			{ start: 0, end: 4, text: "welcome back" },
			// Four words do not last an hour: the line ends, and what follows gets a time of its own.
			{ start: 4, end: 11.4, text: "today is about graphs" },
			{ start: 3723, end: 3728, text: "that is all" },
		]);
		expect(parseCaptions("0:00 welcome back\n0:04 [Music]\n0:09 graphs")?.segments.map((s) => s.text)).toEqual(["welcome back", "graphs"]);
	});

	it("pasted notes that mention a few times are not taken for a transcript", () => {
		const notes = "Office hours\n10:30 Monday\n14:00 Tuesday\nBring the worksheet.";
		expect(parseCaptions(notes, true)).toBeNull();
		const lines = Array.from({ length: 8 }, (_, i) => `0:${String(i * 7).padStart(2, "0")} words ${i}`);
		expect(parseCaptions(lines.join("\n"), true)?.segments).toHaveLength(8);
		expect(parseCaptions([...lines].reverse().join("\n"), true)).toBeNull(); // not in order
		expect(parseCaptions("just some prose")).toBeNull();
		expect(parseCaptions("")).toBeNull();
	});
});

describe("the video of a lecture", () => {
	it("takes web addresses only", () => {
		expect(videoUrl(" https://youtu.be/abc ")).toBe("https://youtu.be/abc");
		for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "obsidian://open", "lecture 3", "", 5, null, undefined]) expect(videoUrl(bad)).toBeNull();
	});

	it("opens at the time, in each site's way", () => {
		expect(videoAt("https://www.youtube.com/watch?v=abc&t=5s", 90.7)).toBe("https://www.youtube.com/watch?v=abc&t=90s");
		expect(videoAt("https://youtu.be/abc", 90)).toBe("https://youtu.be/abc?t=90s");
		expect(videoAt("https://uni.hosted.panopto.com/Panopto/Pages/Viewer.aspx?id=1", 90)).toBe("https://uni.hosted.panopto.com/Panopto/Pages/Viewer.aspx?id=1&start=90");
		expect(videoAt("https://vimeo.com/123", 90)).toBe("https://vimeo.com/123#t=90s");
	});
});
