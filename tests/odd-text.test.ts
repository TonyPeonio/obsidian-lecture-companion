// Notes, stored data and answers nobody thought of, from a generator with fixed seeds. Every test names its seed when it fails.
import { describe, expect, it } from "vitest";
import * as N from "../src/core/notes";
import * as T from "../src/core/transcript";
import { alignTranscriptToSlides } from "../src/core/align";
import { flashcardsOfNote } from "../src/core/anki";
import { parseCaptions } from "../src/core/captions";
import { citeFromTranscript } from "../src/core/cite";
import { addDeadlines, parseOffered } from "../src/core/deadlines";
import { extractReviewQuestions } from "../src/core/flashcards";
import { parseDeclined, parseInboxRun } from "../src/core/inbox";
import { OllamaClient } from "../src/core/ollama";
import { OpenAiClient } from "../src/core/openai";
import { parseOpenRecording } from "../src/core/recording";
import { applyGapFills } from "../src/core/retranscribe";
import { saidParagraphs, searchNotes } from "../src/core/said";
import { parseWeeklySchedule } from "../src/core/schedule";
import { splitTranscript } from "../src/core/sectioned";
import { isEntryHeader, splitEntries } from "../src/core/split";
import { parseWaitingList } from "../src/core/waiting";
import { parseRunningServer } from "../src/core/whisper/server";
import { parseSpeeds } from "../src/core/whisper/speed";
import { courseListsInSettings, DEFAULT_SETTINGS, meetingList, parseCourseNotes, parseKeyValueLines, renameCourseInSettings } from "../src/settings";

type R = () => number;
function rng(seed: number): R {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let x = Math.imul(a ^ (a >>> 15), 1 | a);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
}
const pick = <X>(r: R, xs: readonly X[]): X => xs[Math.floor(r() * xs.length)] as X;
const WORDS = ["the", "proof", "O(n log n)", "Größe", "e\u0301cole", "école", "细胞", "変数は", "세포", "خلية", "\u202Bשלום\u202C", "👩‍🔬", "**bold**", "_it_", "`code`", "$x^2$", "$5", "[[Lecture 5.pdf#page=2|slide 2]]", "[12:30]", "[[2026-03-02]]", "#tag", "^abc123", "::", "%%", "==mark==", "<b>x</b>", "\u00a0", "\u200b", "2**3", "__init__", "a|b", "2026-11-05", "11/5/26", "Nov 5", "5. Oktober 2026", "📅 2026-09-06", "- [ ]", "None", "\t", "\\", '"q"', "'s", "C#", "\uFEFF"];
const words = (r: R, n = 8): string => Array.from({ length: 1 + Math.floor(r() * n) }, () => pick(r, WORDS)).join(" ");
const HEADINGS = ["Topic", "TODO", "Key points", "2026-11-05", "Week 3", "Größe", "a [[link]]"];
const LINES: ((r: R) => string)[] = [
	(r) => words(r), (r) => words(r, 20), () => "", () => " ", (r) => `- ${words(r)}`, (r) => `  - ${words(r)}`, (r) => `1. ${words(r)}`, (r) => `- [ ] ${words(r)}`, (r) => `- [x] ${words(r)} ✅ 2026-09-04`,
	(r) => `${pick(r, ["###", "####"])} ${pick(r, HEADINGS)}`, (r) => `\`\`\`${pick(r, ["", "python"])}\n${words(r)}\n## Summary\n# comment\n\`\`\``, (r) => `> ${words(r)}`, () => "> [!note]- Slide text: Lecture 5", () => "> --- Page 3 ---", () => "%%", () => "<!-- x -->", () => "---",
	(r) => `| ${words(r, 3)} | ${words(r, 3)} |`, () => "![[Lecture 5.pdf]]", () => "![[rec 1.webm]]", (r) => `**[${Math.floor(r() * 90)}:${String(Math.floor(r() * 60)).padStart(2, "0")}]** ${words(r)}`, () => "**[12:30]** ⚠ Not transcribed (12:30–12:50)", () => "**[12:30]** ⭐ Important", () => "$$", () => "due:: 2026-10-10", () => "^block-id", () => "===",
];
const block = (r: R, n: number): string => Array.from({ length: Math.floor(r() * n) }, () => pick(r, LINES)(r)).join("\n");
const PROPERTIES = ["", '---\ntags:\n  - lecture\ndate: 2026-11-05\ncourse: "A \\"b\\""\n---\n\n', "---\naliases: [a, 'b: c']\n---\n"];
const lecture = (r: R): string => `${pick(r, PROPERTIES)}## Slides\n\n${block(r, 6)}\n\n## Summary\n\n${block(r, 10)}\n\n## Transcript\n\n${block(r, 10)}\n\n## My notes\n\nMine.\n${block(r, 14)}\n`;
/** Runs of empty lines are not compared. */
const lines = (s: string): string[] => s.split("\n").map((l) => l.trimEnd()).filter(Boolean);
const RUNS = 1200;

describe("odd notes", () => {
	it("a section is written, read back, written again, and nothing else changes", () => {
		for (let seed = 1; seed <= RUNS; seed++) {
			const md = lecture(rng(seed));
			for (const heading of ["Slides", "Summary", "Transcript", "My notes"]) {
				const body = "### Key points\n- a [0:12]\n\n### Terms\n- **b** — c";
				const out = N.upsertSection(md, heading, body, "replace");
				expect(N.sectionBody(out, heading), `seed ${seed}, ${heading}`).toBe(body);
				expect(N.upsertSection(out, heading, body, "replace"), `seed ${seed}, twice`).toBe(out);
				for (const other of ["Slides", "Summary", "Transcript", "My notes"].filter((h) => h !== heading)) expect(lines(N.sectionBody(out, other) ?? ""), `seed ${seed}, ${other} after ${heading}`).toEqual(lines(N.sectionBody(md, other) ?? ""));
				expect(out.startsWith(PROPERTIES.filter((p) => md.startsWith(p)).at(-1)?.trimEnd() ?? ""), `seed ${seed}, properties`).toBe(true);
			}
			expect(lines(N.ownNotes(N.upsertSection(md, "My notes", "More.", "append")) ?? "").slice(0, 1), `seed ${seed}, append`).toEqual(["Mine."]);
		}
	});

	it("tasks, transcripts, splits and links lose no line", () => {
		for (let seed = 1; seed <= RUNS; seed++) {
			const r = rng(seed);
			const md = lecture(r);
			const { remaining, todos } = N.extractTodos(md);
			expect(lines(remaining).length + todos.length, `seed ${seed}, tasks`).toBe(lines(md).length);
			const tr = N.sectionBody(md, "Transcript") ?? "";
			const filled = applyGapFills(tr, [{ line: "**[12:30]** ⚠ Not transcribed (12:30–12:50)", text: "**[12:30]** filled" }]);
			expect(lines(filled).length, `seed ${seed}, gaps`).toBe(lines(tr).length);
			const joined = splitTranscript(tr, 300 + r() * 800).map((p) => p.text).join("");
			const letters = (s: string): string => s.replace(/\*\*\[[\d:]+\]\*\*/g, "").replace(/\s+/g, "");
			expect(letters(joined), `seed ${seed}, parts`).toBe(letters(tr));
			const linked = alignTranscriptToSlides(tr, "![[L.pdf]]\n[[L.pdf|L]]\n\n> [!note]- Slide text: L\n> --- Page 1 ---\n> proof bold Größe école\n> --- Page 2 ---\n> 细胞 mark code").text;
			expect(linked.split("\n").map((l) => l.replace(T.SLIDE_LINK_TAIL, "").trimEnd()), `seed ${seed}, slides`).toEqual(tr.split("\n").map((l) => l.replace(T.SLIDE_LINK_TAIL, "").trimEnd()));
			const entries = splitEntries(md).map((e) => `${e.title}\n${e.text}`).join("\n");
			for (const l of N.stripFrontmatter(md).split("\n").filter((x) => x.trim() && !isEntryHeader(x))) expect(entries.includes(l.trim()), `seed ${seed}, split: ${l}`).toBe(true);
			const summary = `### Announcements and deadlines\n${block(r, 6)}`;
			expect(citeFromTranscript(summary, tr).text.split("\n").length, `seed ${seed}, times`).toBe(summary.split("\n").length);
		}
	});

	it("a long semester in one note takes no time", () => {
		const r = rng(7);
		let md = "";
		while (md.length < 250_000) md += `**[${Math.floor(md.length / 900)}:00]** ${words(r, 90)}\n\n`;
		const note = `## Slides\n\n![[a.pdf]]\n\n## Summary\n\n${md.slice(0, 9000)}\n\n## Transcript\n\n${md}\n\n## My notes\n\n${md.slice(0, 60_000)}`;
		const all: Record<string, () => unknown> = {
			write: () => N.upsertSection(note, "Summary", "x"), own: () => N.ownNotes(note), tasks: () => N.extractTodos(note), close: () => N.closeFence(note), split: () => splitEntries(note), said: () => searchNotes([{ path: "a", course: "b", date: "c", paragraphs: saidParagraphs(md) }], "proof bold"),
			captions: () => parseCaptions(note), cards: () => flashcardsOfNote(note), questions: () => extractReviewQuestions(note), cite: () => citeFromTranscript(md.slice(0, 9000), md), parts: () => splitTranscript(md, 9000), rename: () => N.replaceAttachmentRefs(note, "a.pdf", "b.pdf"), gaps: () => T.findGaps(md), deadlines: () => addDeadlines(note, { summary: note, lecture: "a", label: "b" }),
			align: () => alignTranscriptToSlides(md, "![[L.pdf]]\n[[L.pdf|L]]\n\n> [!note]- Slide text: L\n> --- Page 1 ---\n> proof bold\n> --- Page 2 ---\n> 细胞 code"),
		};
		for (const [name, run] of Object.entries(all)) {
			const t0 = performance.now();
			run();
			expect(performance.now() - t0, name).toBeLessThan(3000);
		}
	});
});

describe("odd files", () => {
	it("captions are the same with every line ending, and with a byte order mark", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const r = rng(seed);
			const at = (s: number): string => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
			const said = Array.from({ length: 2 + Math.floor(r() * 8) }, (_, i) => `line ${i} ${pick(r, ["细胞", "Größe", "שלום", "a & b", "👩‍🔬"])}`);
			const vtt = `WEBVTT\n\n${said.map((s, i) => `${at(i * 5)}.000 --> ${at(i * 5 + 4)}.000\n${s}\n`).join("\n")}`;
			const srt = said.map((s, i) => `${i + 1}\n${at(i * 5)},000 --> ${at(i * 5 + 4)},000\n${s}\n`).join("\n");
			for (const file of [vtt, srt]) for (const form of [file, file.replace(/\n/g, "\r\n"), `\uFEFF${file}`]) expect(parseCaptions(form)?.segments.map((s) => s.text), `seed ${seed}`).toEqual(said);
		}
	});
});

describe("odd stored data", () => {
	const KEYS = ["path", "notePath", "audioPath", "parentHeading", "course", "date", "typed", "at", "text", "lecture", "keys", "times", "pid", "url", "size", "note", "prior", "transcript", "summary", "slides", "attempts", "transcribedSec", "closingAt"];
	const value = (r: R, deep = 0): unknown => {
		const n = Math.floor(r() * (deep > 3 ? 8 : 11));
		if (n === 8) return Array.from({ length: Math.floor(r() * 4) }, () => value(r, deep + 1));
		if (n > 8) return Object.fromEntries(Array.from({ length: Math.floor(r() * 9) }, () => [pick(r, KEYS), value(r, deep + 1)]));
		return [null, true, 0, -1, 1e300, "", "Courses/Bio/2026-03-02.md", "2026-03-02"][n];
	};
	it("is read or left out, and stops nothing", () => {
		const read = { parseWaitingList, parseOpenRecording, parseOffered, parseDeclined, parseInboxRun, parseRunningServer, parseSpeeds };
		for (let seed = 1; seed <= 5000; seed++) {
			const raw = value(rng(seed));
			for (const [name, parse] of Object.entries(read)) {
				const once: unknown = parse(raw);
				expect(parse(JSON.parse(JSON.stringify(once ?? null))), `seed ${seed}, ${name} twice`).toEqual(once);
			}
		}
	});
	it("lists in the settings: any text can be typed", () => {
		for (let seed = 1; seed <= 1500; seed++) {
			const r = rng(seed);
			const text = Array.from({ length: Math.floor(r() * 6) }, () => pick(r, [words(r, 3), "=", "= a", "a =", "a = b = c", "# x = y", "Bio = Mon Wed 10:00-10:50", "Bio = Notes/Bio", "Bio", "\t", "4 = Bio\r"])).join("\n");
			const settings = { ...DEFAULT_SETTINGS, courseAliases: text, courseNotes: text, meetings: text, manualCourses: text, classSchedule: text, vocabularyExtra: text };
			parseCourseNotes(text);
			parseKeyValueLines(text);
			parseWeeklySchedule(text);
			meetingList(settings);
			renameCourseInSettings(settings, "Bio", "Biology");
			const lists = courseListsInSettings(settings);
			for (const names of Object.values(lists)) expect(names.map((n) => n.trim().toLowerCase()), `seed ${seed}`).not.toContain("bio");
		}
	});
});

describe("odd streams", () => {
	const ANSWER = "Größe 细胞 👩‍🔬 שלום\n- e\u0301cole \"q\" \\ $x$";
	const cut = (text: string, r: R): Response => {
		const bytes = new TextEncoder().encode(text);
		return new Response(new ReadableStream<Uint8Array>({
			start(c) {
				for (let i = 0; i < bytes.length; ) {
					const n = 1 + Math.floor(r() * 9);
					c.enqueue(bytes.slice(i, i + n));
					i += n;
				}
				c.close();
			},
		}), { status: 200 });
	};
	it("cut anywhere, also within a letter, give the same answer", async () => {
		for (let seed = 1; seed <= 150; seed++) {
			const r = rng(seed);
			const pieces = ANSWER.match(new RegExp(`[^]{1,${1 + Math.floor(r() * 5)}}`, "gu")) ?? [];
			const nl = pick(r, ["\n", "\r\n"]);
			const sse = `${pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}${nl}${nl}`).join("")}data: [DONE]${nl}${nl}`;
			const openai = new OpenAiClient(() => "http://x", () => "", (async () => cut(sse, r)) as unknown as typeof fetch);
			expect(await openai.chat({ model: "m", messages: [] }), `seed ${seed}`).toBe(ANSWER);
			const ndjson = `${pieces.map((p) => JSON.stringify({ message: { content: p } })).join("\n")}\n{"done":true}`;
			const ollama = new OllamaClient(() => "http://x", (async () => cut(ndjson, r)) as unknown as typeof fetch);
			expect(await ollama.chat({ model: "m", messages: [] }), `seed ${seed}`).toBe(ANSWER);
		}
	});
});
