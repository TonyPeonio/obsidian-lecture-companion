import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { clampLimit, foldText, parseSaidQuery, saidParagraphs, scoreParagraph, searchNotes, tokenize, type SaidNote } from "../src/core/said";
import { TranscriptSearch } from "../src/said-index";
import type { LectureInfo } from "../src/api";

function note(path: string, date: string, paragraphs: [number, string][], course = "Bio"): SaidNote {
	return { path, course, date, paragraphs: paragraphs.map(([start, text]) => ({ start, text, folded: foldText(text) })) };
}

describe("words-only search: matching", () => {
	it("folds case and accents, and splits words at punctuation", () => {
		expect(foldText("Élan VITAL — café")).toBe("elan vital — cafe");
		expect(tokenize(foldText("Mitochondria, the cell's power-house (ATP)!"))).toEqual(["mitochondria", "the", "cell", "s", "power", "house", "atp"]);
	});

	it("matches whole words without case or accents", () => {
		const n = [note("Courses/Bio/2026-10-01.md", "2026-10-01", [[12, "The Café sells crème brûlée."], [40, "Cells divide."]])];
		expect(searchNotes(n, "cafe").map((h) => h.start)).toEqual([12]);
		expect(searchNotes(n, "CRÈME BRULEE").map((h) => h.start)).toEqual([12]);
		// Whole words: "cell" is not "cells", "caf" is not "café".
		expect(searchNotes(n, "cell")).toEqual([]);
		expect(searchNotes(n, "caf")).toEqual([]);
		expect(searchNotes(n, "cells").map((h) => h.text)).toEqual(["Cells divide."]);
	});

	it("ignores punctuation in the text and in the query", () => {
		const n = [note("a.md", "2026-10-01", [[5, "Gradient-descent, (step by step)."], [9, "We don't know."]])];
		expect(searchNotes(n, "gradient descent").map((h) => h.start)).toEqual([5]);
		expect(searchNotes(n, "step?").map((h) => h.start)).toEqual([5]);
		// A word that punctuation splits is read as its parts, next to each other.
		expect(searchNotes(n, "gradient-descent").map((h) => h.start)).toEqual([5]);
		expect(searchNotes(n, "don’t").map((h) => h.start)).toEqual([9]);
		expect(searchNotes(n, "descent-gradient")).toEqual([]);
	});

	it("needs every word in one paragraph", () => {
		const n = [note("a.md", "2026-10-01", [[0, "Mitosis is cell division."], [30, "Meiosis makes gametes."]])];
		expect(searchNotes(n, "mitosis meiosis")).toEqual([]);
		expect(searchNotes(n, "cell mitosis").map((h) => h.start)).toEqual([0]);
	});

	it("needs a quoted phrase as a phrase", () => {
		const n = [note("a.md", "2026-10-01", [[0, "The cell membrane is thin."], [20, "The membrane of the cell."]])];
		expect(searchNotes(n, '"cell membrane"').map((h) => h.start)).toEqual([0]);
		expect(searchNotes(n, "cell membrane").map((h) => h.start).sort((a, b) => a - b)).toEqual([0, 20]);
		expect(searchNotes(n, "“Cell Membrane” thin").map((h) => h.start)).toEqual([0]);
		// An open quote is ignored: its words count one by one.
		expect(searchNotes(n, '"membrane cell').length).toBe(2);
	});

	it("returns nothing for an empty query or one without words", () => {
		const n = [note("a.md", "2026-10-01", [[0, "Anything at all."]])];
		expect(parseSaidQuery("")).toBeNull();
		expect(parseSaidQuery("   ")).toBeNull();
		expect(parseSaidQuery('"" ?!')).toBeNull();
		expect(searchNotes(n, "")).toEqual([]);
		expect(searchNotes(n, " ... ")).toEqual([]);
	});

	it("scores by how often and how close", () => {
		expect(scoreParagraph(foldText("ATP, ATP and more ATP."), parseSaidQuery("atp")!)).toBe(3);
		// A word said over and over counts at most five times.
		expect(scoreParagraph(foldText("ATP ".repeat(9)), parseSaidQuery("atp")!)).toBe(5);
		// Two words next to each other: 1 + 1 + 2.
		expect(scoreParagraph(foldText("the krebs cycle"), parseSaidQuery("krebs cycle")!)).toBe(4);
		// Three words apart: 1 + 1 + 2 × 2/5.
		expect(scoreParagraph(foldText("krebs is a full cycle"), parseSaidQuery("krebs cycle")!)).toBe(2.8);
		expect(scoreParagraph(foldText("krebs only"), parseSaidQuery("krebs cycle")!)).toBeNull();
		const close = note("a.md", "2026-10-01", [[0, "Krebs, then much later in the hour, a cycle."], [60, "The Krebs cycle."]]);
		expect(searchNotes([close], "krebs cycle").map((h) => h.start)).toEqual([60, 0]);
	});

	it("puts the newest lecture first among equal scores, then by path and time", () => {
		const notes = [
			note("Courses/Bio/2026-09-01.md", "2026-09-01", [[0, "osmosis"]]),
			note("Courses/Chem/2026-10-02.md", "2026-10-02", [[50, "osmosis"], [10, "osmosis"]], "Chem"),
			note("Courses/Bio/2026-10-02.md", "2026-10-02", [[5, "osmosis"]]),
			note("Courses/Bio/2026-08-01.md", "2026-08-01", [[0, "osmosis osmosis"]]),
		];
		expect(searchNotes(notes, "osmosis").map((h) => `${h.path}@${h.start}`)).toEqual([
			"Courses/Bio/2026-08-01.md@0", // higher score wins over a newer date
			"Courses/Bio/2026-10-02.md@5",
			"Courses/Chem/2026-10-02.md@10",
			"Courses/Chem/2026-10-02.md@50",
			"Courses/Bio/2026-09-01.md@0",
		]);
		expect(searchNotes(notes, "osmosis")[0]).toEqual({ path: "Courses/Bio/2026-08-01.md", course: "Bio", date: "2026-08-01", start: 0, text: "osmosis osmosis", score: 2 });
	});

	it("keeps to the limit: 20 by default, at most 100", () => {
		const many = note("a.md", "2026-10-01", Array.from({ length: 150 }, (_, i): [number, string] => [i, "word"]));
		expect(searchNotes([many], "word")).toHaveLength(20);
		expect(searchNotes([many], "word", 5)).toHaveLength(5);
		expect(searchNotes([many], "word", 500)).toHaveLength(100);
		expect(clampLimit(undefined)).toBe(20);
		expect(clampLimit(Number.NaN)).toBe(20);
		expect(clampLimit("7")).toBe(20);
		expect(clampLimit(0)).toBe(1);
		expect(clampLimit(3.9)).toBe(3);
	});

	it("searches only paragraphs: no marks, no lines that were not transcribed, no embeds or placeholders", () => {
		const section = [
			"![[Bio 2026-10-01 1000.webm]]",
			"",
			"**[0:00]** Welcome to osmosis.",
			"",
			"**[0:30]** ⭐ Important",
			"",
			"**[1:00]** ⚠ Not transcribed (1:00–1:20)",
			"",
			"**[1:20]** **Q:** What is important here? · [[deck.pdf#page=2|slide 2]]",
			"",
			"_Recording…_",
		].join("\n");
		const paragraphs = saidParagraphs(section);
		expect(paragraphs.map((p) => [p.start, p.text])).toEqual([
			[0, "Welcome to osmosis."],
			[80, "What is important here?"],
		]);
		expect(searchNotes([{ path: "a.md", course: "Bio", date: "2026-10-01", paragraphs }], "transcribed")).toEqual([]);
		expect(searchNotes([{ path: "a.md", course: "Bio", date: "2026-10-01", paragraphs }], "important").map((h) => h.start)).toEqual([80]);
		expect(searchNotes([{ path: "a.md", course: "Bio", date: "2026-10-01", paragraphs }], "slide")).toEqual([]);
		expect(saidParagraphs("_No transcript yet._")).toEqual([]);
	});
});

// ---------------------------------------------------------------- the index over the vault

type Handler = (...args: unknown[]) => void;

function vaultOf(files: Record<string, { md: string; mtime: number }>) {
	const handlers: Record<string, Handler[]> = {};
	const reads: string[] = [];
	const file = (path: string): TFile | null => {
		const f = files[path];
		return f ? Object.assign(new TFile(), { path, name: path.split("/").pop(), extension: "md", stat: { mtime: f.mtime } }) : null;
	};
	const vault = {
		getAbstractFileByPath: (p: string) => file(p),
		cachedRead: async (f: TFile) => {
			reads.push(f.path);
			const got = files[f.path];
			if (!got) throw new Error("gone");
			return got.md;
		},
		on: (name: string, cb: Handler) => {
			(handlers[name] ??= []).push(cb);
			return { name };
		},
	};
	const plugin = { registerEvent: vi.fn() };
	const fire = (name: string, ...args: unknown[]) => handlers[name]?.forEach((h) => h(...args));
	return { app: { vault } as never, plugin: plugin as never, reads, fire, file };
}

function lecture(transcript: string | null): string {
	return `---\ncourse: Bio\n---\n\n## Summary\n\nosmosis in the summary\n\n${transcript === null ? "" : `## Transcript\n\n${transcript}\n\n`}## My notes\n\nosmosis in my notes\n`;
}

describe("words-only search over the vault (TranscriptSearch)", () => {
	let files: Record<string, { md: string; mtime: number }>;
	let infos: LectureInfo[];
	const list = (course?: string): LectureInfo[] => infos.filter((i) => !course || i.course.toLowerCase() === course.toLowerCase());

	beforeEach(() => {
		vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms) });
		files = {
			"Courses/Bio/2026-10-01.md": { md: lecture("**[0:05]** Osmosis moves water."), mtime: 1 },
			"Courses/Bio/2026-10-08.md": { md: lecture("**[1:00]** More osmosis today."), mtime: 1 },
			"Courses/Chem/2026-10-09.md": { md: lecture("**[0:10]** Osmosis in chemistry."), mtime: 1 },
			"Courses/Bio/2026-10-15.md": { md: lecture(null), mtime: 1 },
		};
		infos = [
			{ path: "Courses/Bio/2026-10-01.md", course: "Bio", date: "2026-10-01", kind: "lecture", sentence: null },
			{ path: "Courses/Bio/2026-10-08.md", course: "Bio", date: "2026-10-08", kind: "lecture", sentence: null },
			{ path: "Courses/Chem/2026-10-09.md", course: "Chem", date: "2026-10-09", kind: "lecture", sentence: null },
			{ path: "Courses/Bio/2026-10-15.md", course: "Bio", date: "2026-10-15", kind: "lecture", sentence: null },
		];
	});
	afterEach(() => vi.unstubAllGlobals());

	it("finds the words in the transcripts only, newest lecture first, with course and date", async () => {
		const v = vaultOf(files);
		const search = new TranscriptSearch(v.app, list);
		const hits = await search.search("osmosis");
		expect(hits.map((h) => [h.path, h.course, h.date, h.start])).toEqual([
			["Courses/Chem/2026-10-09.md", "Chem", "2026-10-09", 10],
			["Courses/Bio/2026-10-08.md", "Bio", "2026-10-08", 60],
			["Courses/Bio/2026-10-01.md", "Bio", "2026-10-01", 5],
		]);
		// A note without a transcript is read but gives nothing (its summary and notes are not searched).
		expect(v.reads).toContain("Courses/Bio/2026-10-15.md");
	});

	it("keeps to one course like lectures(course), and to the limit", async () => {
		const v = vaultOf(files);
		const search = new TranscriptSearch(v.app, list);
		expect((await search.search("osmosis", { course: "chem" })).map((h) => h.path)).toEqual(["Courses/Chem/2026-10-09.md"]);
		expect((await search.search("osmosis", { course: "Bio", limit: 1 })).map((h) => h.path)).toEqual(["Courses/Bio/2026-10-08.md"]);
		expect(await search.search("")).toEqual([]);
	});

	it("does not read a note again while its modification time is the same", async () => {
		const v = vaultOf(files);
		const search = new TranscriptSearch(v.app, list);
		await search.search("osmosis");
		expect(v.reads).toHaveLength(4);
		await search.search("water");
		expect(v.reads).toHaveLength(4);
		// The note changed on disk: a new mtime is read again, the others are not.
		files["Courses/Bio/2026-10-01.md"] = { md: lecture("**[0:05]** Diffusion moves water."), mtime: 2 };
		expect((await search.search("diffusion")).map((h) => h.path)).toEqual(["Courses/Bio/2026-10-01.md"]);
		expect(v.reads).toHaveLength(5);
	});

	it("forgets a note when it is modified, deleted or renamed", async () => {
		const v = vaultOf(files);
		const search = new TranscriptSearch(v.app, list);
		search.register(v.plugin);
		await search.search("osmosis");
		expect(search.size).toBe(4);
		v.fire("modify", v.file("Courses/Bio/2026-10-01.md"));
		v.fire("delete", { path: "Courses/Bio/2026-10-08.md" });
		v.fire("rename", { path: "Courses/Chem/2026-10-10.md" }, "Courses/Chem/2026-10-09.md");
		expect(search.size).toBe(1);
		await search.search("osmosis");
		expect(v.reads.slice(4).sort()).toEqual(["Courses/Bio/2026-10-01.md", "Courses/Bio/2026-10-08.md", "Courses/Chem/2026-10-09.md"]);
	});

	it("reads in batches, letting Obsidian run in between, and only when something was read", async () => {
		const timeouts = vi.fn((cb: () => void) => setTimeout(cb, 0));
		vi.stubGlobal("window", { setTimeout: timeouts });
		const v = vaultOf(files);
		const search = new TranscriptSearch(v.app, list, 2);
		await search.search("osmosis");
		expect(timeouts).toHaveBeenCalledTimes(1); // 4 notes, 2 at a time: one pause between the batches
		await search.search("osmosis");
		expect(timeouts).toHaveBeenCalledTimes(1); // nothing read: no pause
	});

	it("skips a note that cannot be read and never rejects", async () => {
		const v = vaultOf(files);
		infos.push({ path: "Courses/Bio/gone.md", course: "Bio", date: "2026-11-01", kind: "lecture", sentence: null });
		const search = new TranscriptSearch(v.app, list);
		expect((await search.search("osmosis")).length).toBe(3);
		const broken = new TranscriptSearch(v.app, () => {
			throw new Error("index broken");
		});
		await expect(broken.search("osmosis")).resolves.toEqual([]);
	});
});
