import { describe, expect, it } from "vitest";
import { checkSummary } from "../src/core/faithfulness";
import { formatTimestamp } from "../src/core/notes";
import type { ChatClient, ChatRequest } from "../src/core/ollama";
import { betterNotes, contextBudgetChars, judgeNotes, LEFT_OUT_HEADING, leftOutNote, mergePartNotes, normalizeCitations, notesLackCitations, PART_TARGET_CHARS, rangeLabel, splitLongParagraph, splitTranscript, stripOuterFence, termKey, trimNotesToBudget, withThousands, withListMarks } from "../src/core/sectioned";
import { deadlineBullets } from "../src/core/deadlines";
import { assembleSummary, buildMergeMessages, buildPartMessages, buildPartRetryMessages, buildSummaryMessages, partReminder, planSummary, progressLabel, summarizeLecture, summarizeLectureDetailed, type SummaryInput, type SummaryProgress } from "../src/core/summarize";

/** A transcript with one paragraph every `everySec` seconds, about 290 characters each (15 characters per second at 20 s). */
function lecture(hours: number, everySec = 20): string {
	const out: string[] = [];
	for (let t = 0; t < hours * 3600; t += everySec) out.push(`**[${formatTimestamp(t)}]** Paragraph at second ${t}. ${"The lecturer explains the topic in some detail. ".repeat(5)}`.trim());
	return out.join("\n\n");
}

function fakeClient(reply: (req: ChatRequest, nth: number) => string): { client: ChatClient; requests: ChatRequest[] } {
	const requests: ChatRequest[] = [];
	const client: ChatClient = {
		baseUrl: "fake",
		version: () => Promise.resolve("0"),
		listModels: () => Promise.resolve([]),
		chat: (req) => {
			requests.push(req);
			const text = reply(req, requests.length);
			req.onDelta?.(text);
			return Promise.resolve(text);
		},
	};
	return { client, requests };
}

const CFG = { model: "qwen3.5:9b", numCtx: 32768, temperature: 0.2, think: false };
const BASE: SummaryInput = { course: "CS101", date: "2026-11-18", transcript: "" };
const userOf = (req: ChatRequest | undefined): string => req?.messages[1]?.content ?? "";
const systemOf = (req: ChatRequest | undefined): string => req?.messages[0]?.content ?? "";
/** Which part a request asks notes for (from 1); 0 for the last call, which reads the notes. */
const partNo = (req: ChatRequest | undefined): number => Number(/this is part (\d+) of/.exec(systemOf(req))?.[1] ?? 0);
/** The transcript a part call carried: everything after its "## Transcript, part …" heading. */
const transcriptIn = (req: ChatRequest | undefined): string => userOf(req).split(/\n## Transcript, part [^\n]*\n\n/)[1] ?? "";

describe("contextBudgetChars", () => {
	it("is 3.2 characters per token less 2500, and never under 4000", () => {
		expect(contextBudgetChars(32768)).toBe(102357);
		expect(contextBudgetChars(8192)).toBe(23714);
		expect(contextBudgetChars(1024)).toBe(4000);
	});
});

describe("splitTranscript", () => {
	it("splits a three-hour transcript into the fewest parts that fit, about equal, losing nothing", () => {
		const transcript = lecture(3);
		const budget = contextBudgetChars(32768);
		expect(transcript.length).toBeGreaterThan(budget);
		const parts = splitTranscript(transcript, budget);
		expect(parts.length).toBe(Math.ceil(transcript.length / budget));
		expect(parts.length).toBe(2);
		for (const p of parts) expect(p.text.length).toBeLessThanOrEqual(budget);
		expect(parts.map((p) => p.text).join("\n\n")).toBe(transcript);
		// Halves, not one full part and a scrap: the two differ by at most a paragraph or two.
		expect(Math.abs((parts[0]?.text.length ?? 0) - (parts[1]?.text.length ?? 0))).toBeLessThan(700);
		expect(parts[0]?.fromSec).toBe(0);
		expect(parts[1]?.toSec).toBe(3 * 3600 - 20);
		expect(parts[1]?.fromSec).toBeGreaterThan(parts[0]?.toSec ?? Infinity);
		expect(rangeLabel(parts[1] ?? { fromSec: null, toSec: null })).toMatch(/^1:\d\d:\d\d to 2:59:40$/);
	});

	it("gives more parts for a smaller context window, every one within the budget", () => {
		const transcript = lecture(3);
		const budget = contextBudgetChars(8192);
		const parts = splitTranscript(transcript, budget);
		expect(parts.length).toBe(Math.ceil(transcript.length / budget));
		for (const p of parts) expect(p.text.length).toBeLessThanOrEqual(budget);
		expect(parts.map((p) => p.text).join("\n\n")).toBe(transcript);
	});

	it("returns one part for a transcript that fits and none for an empty one", () => {
		const transcript = lecture(0.5);
		expect(splitTranscript(transcript, transcript.length).map((p) => p.text)).toEqual([transcript]);
		expect(splitTranscript("  \n\n ", 1000)).toEqual([]);
	});

	it("cuts one paragraph that alone exceeds the budget at sentence ends, keeps every word and repeats its marker", () => {
		const sentences = Array.from({ length: 3000 }, (_, i) => `Sentence number ${i} of a transcript that was pasted without any paragraph breaks.`);
		const paragraph = `**[1:02:03]** ${sentences.join(" ")}`;
		const budget = contextBudgetChars(8192);
		expect(paragraph.length).toBeGreaterThan(budget * 5);
		const parts = splitTranscript(paragraph, budget);
		expect(parts.length).toBeGreaterThan(5);
		for (const p of parts) {
			expect(p.text.length).toBeLessThanOrEqual(budget);
			expect(p.text.startsWith("**[1:02:03]** Sentence number ")).toBe(true);
			expect(p.text.endsWith("paragraph breaks.")).toBe(true);
			expect(p.fromSec).toBe(3723);
		}
		const body = parts.map((p) => p.text.replace("**[1:02:03]** ", "")).join(" ");
		expect(body).toBe(sentences.join(" "));
	});

	it("cuts text without sentence ends or spaces too, still losing nothing", () => {
		expect(splitLongParagraph("word ".repeat(100).trim(), 52).every((p) => p.length <= 52)).toBe(true);
		expect(splitLongParagraph("word ".repeat(100).trim(), 52).join(" ")).toBe("word ".repeat(100).trim());
		const solid = "x".repeat(250);
		const pieces = splitLongParagraph(solid, 100);
		expect(pieces.map((p) => p.length)).toEqual([100, 100, 50]);
		expect(pieces.join("")).toBe(solid);
		expect(splitLongParagraph("short", 100)).toEqual(["short"]);
	});

	it("keeps a mark line with the paragraph it follows", () => {
		const a = `**[0:00]** ${"a".repeat(480)}`;
		const mark = "**[0:31]** ⭐ Important";
		const b = `**[0:40]** ${"b".repeat(480)}`;
		const parts = splitTranscript([a, mark, b].join("\n\n"), 600);
		expect(parts.map((p) => p.text)).toEqual([`${a}\n\n${mark}`, b]);
	});
});

describe("trimNotesToBudget", () => {
	const notes = (n: number, tag: string): string => ["### Key points", ...Array.from({ length: n }, (_, i) => `- ${tag} point ${i} ${"x".repeat(60)} [${formatTimestamp(i * 60)}]`), "### Terms and definitions", `- **${tag}** — a term [0:10]`].join("\n");

	it("returns notes that fit unchanged", () => {
		const list = [notes(5, "a"), notes(5, "b")];
		expect(trimNotesToBudget(list, 100000)).toEqual({ notes: list, totalBullets: 12, droppedBullets: 0, droppedChars: 0 });
	});

	it("drops bullets from the end of the longest section of the long notes and counts them", () => {
		const list = [notes(40, "a"), notes(3, "b")];
		const trimmed = trimNotesToBudget(list, 2000);
		expect(trimmed.notes.reduce((n, t) => n + t.length, 0)).toBeLessThanOrEqual(2000);
		expect(trimmed.notes[1]).toBe(list[1]);
		expect(trimmed.totalBullets).toBe(45);
		expect(trimmed.droppedBullets).toBeGreaterThan(10);
		expect(trimmed.droppedChars).toBe(0);
		// The first key points and the short section survive; the last key points went.
		expect(trimmed.notes[0]).toContain("- a point 0 ");
		expect(trimmed.notes[0]).toContain("- **a** — a term [0:10]");
		expect(trimmed.notes[0]).not.toContain("- a point 39 ");
		const kept = trimmed.notes.join("\n").split("\n").filter((l) => l.startsWith("- ")).length;
		expect(kept).toBe(45 - trimmed.droppedBullets);
	});

	it("cuts prose that has no bullets to drop and says how many characters", () => {
		const trimmed = trimNotesToBudget(["p".repeat(3000)], 1000);
		expect(trimmed.notes[0]?.length).toBe(1000);
		expect(trimmed.droppedChars).toBe(2000);
	});
});

describe("mergePartNotes and assembleSummary", () => {
	const LECTURE = ["Key points", "Terms and definitions", "Worked examples and formulas", "Announcements and deadlines", "Questions from class"];

	it("joins the bullets of every part under the sections in order, timestamps untouched, repeated bullets and terms once", () => {
		const a = "Here are the notes.\n### Key points\n- first [0:10]\n  continued line\n- second [1:00]\n### Terms and definitions\n- **Heap** — a tree [0:20]\n### Something else\n- stray [2:00]\nclosing remark";
		const b = "**Key points**\n- third [50:00]\n- second [1:00]\n\n### Terms and definitions\n- **heap** — again [51:00]\n- **Codon** — three bases [52:00]\n### Announcements and deadlines\n- homework due Friday [59:00]";
		expect(mergePartNotes([a, "", b], LECTURE)).toBe(
			"### Key points\n- first [0:10]\n  continued line\n- second [1:00]\n- stray [2:00]\n- third [50:00]\n\n### Terms and definitions\n- **Heap** — a tree [0:20]\n- **Codon** — three bases [52:00]\n\n### Announcements and deadlines\n- homework due Friday [59:00]",
		);
		// Notes without a list line or a known heading are kept as they are (see "keeps the notes of a part the model wrote as prose").
		expect(mergePartNotes(["", "just prose"], LECTURE)).toBe("### Key points\njust prose");
		expect(mergePartNotes(["", "  \n"], LECTURE)).toBe("");
	});

	it("puts the sentence first and the review questions last around the body; a meeting gets its overview", () => {
		const body = "### Key points\n- a [0:00]";
		expect(assembleSummary("### In one sentence\nS.\n### Questions to review\n- Q?", body, "lecture")).toBe("### In one sentence\nS.\n\n### Key points\n- a [0:00]\n\n### Questions to review\n- Q?");
		expect(assembleSummary("Just a sentence.", body, "lecture")).toBe("### In one sentence\nJust a sentence.\n\n### Key points\n- a [0:00]");
		expect(assembleSummary("", body, "lecture")).toBe(body);
		// Written in German, the headings too: the two sections are taken in the order they were asked for.
		const german = "### In one sentence\nEin Satz.\n\n### Key points\n- a [0:00]\n\n### Questions to review\n- Was ist a?";
		expect(assembleSummary("### In einem Satz\nEin Satz.\n\n### Fragen zur Wiederholung\n- Was ist a?", body, "lecture")).toBe(german);
		expect(assembleSummary("### In one sentence\nEin Satz.\n\n### Fragen zur Wiederholung\n- Was ist a?", body, "lecture")).toBe(german);
		expect(assembleSummary("```markdown\n### In one sentence\nEin Satz.\n\n### Questions to review\n- Was ist a?\n```", body, "lecture")).toBe(german);
		// Questions without list marks: nothing reads them, flashcards neither.
		expect(assembleSummary("### In one sentence\nEin Satz.\n### Questions to review\nWas ist a?\nUnd b?", body, "lecture")).toMatch(/### Questions to review\n- Was ist a\?\n- Und b\?$/);
		// Another number of sections than two: nobody knows which is which.
		expect(assembleSummary("### Eins\nA.\n### Zwei\nB.\n### Drei\nC.", body, "lecture")).toBe(body);
		expect(assembleSummary("### In one sentence\nS.\n### Overview\nO.\n### Questions to review\n- Q?", "### Discussion\n- d [0:00]", "meeting")).toBe("### In one sentence\nS.\n\n### Overview\nO.\n\n### Discussion\n- d [0:00]");
	});
});

describe("leftOutNote", () => {
	it("is empty when nothing was left out, else one bullet per omission without anything that reads as a citation", () => {
		expect(leftOutNote([])).toBe("");
		const note = leftOutNote(["Slide text: 3 of 9 slides were not given to the model.", "Another."]);
		expect(note).toBe(`${LEFT_OUT_HEADING}\n- Slide text: 3 of 9 slides were not given to the model.\n- Another.`);
		expect(withThousands(1234567)).toBe("1,234,567");
		expect(withThousands(999)).toBe("999");
	});
});

describe("planSummary", () => {
	it("keeps one call, with the same messages as before, for a transcript that fits exactly", async () => {
		const budget = contextBudgetChars(CFG.numCtx);
		const marker = "**[0:00]** ";
		const transcript = marker + "a".repeat(budget - marker.length);
		expect(transcript.length).toBe(budget);
		const input = { ...BASE, transcript };
		expect(planSummary(input, CFG.numCtx)).toEqual({ mode: "single", budgetChars: budget, parts: [], omissions: [] });
		const { client, requests } = fakeClient(() => "### In one sentence\nA.\n### Key points\n- a [0:00]");
		const result = await summarizeLectureDetailed(client, CFG, input);
		expect(result).toMatchObject({ calls: 1, parts: 1, omissions: [], partNotes: [], text: "### In one sentence\nA.\n### Key points\n- a [0:00]" });
		expect(requests).toHaveLength(1);
		expect(requests[0]?.messages).toEqual(buildSummaryMessages(input, CFG.numCtx));
		expect(userOf(requests[0])).toContain(transcript);
		expect(userOf(requests[0])).not.toContain("truncated");
	});

	it("goes sectioned one character over the budget", () => {
		const budget = contextBudgetChars(CFG.numCtx);
		const marker = "**[0:00]** ";
		const plan = planSummary({ ...BASE, transcript: marker + "a".repeat(budget - marker.length + 1) }, CFG.numCtx);
		expect(plan.mode).toBe("sectioned");
		// Three parts, not two: a part is at most PART_TARGET_CHARS even when the window would take more.
		expect(plan.parts.length).toBe(3);
		for (const p of plan.parts) expect(p.text.length).toBeLessThanOrEqual(PART_TARGET_CHARS);
		expect(plan.omissions).toEqual([]);
	});

	it("plans a three-hour lecture in four parts of at most 45,000 characters with nothing left out, and more at a quarter of the context", () => {
		const transcript = lecture(3);
		const plan = planSummary({ ...BASE, transcript }, 32768);
		expect(plan.mode).toBe("sectioned");
		expect(PART_TARGET_CHARS).toBe(45000);
		expect(plan.parts.length).toBe(Math.ceil(transcript.length / PART_TARGET_CHARS));
		expect(plan.parts.length).toBe(4);
		for (const p of plan.parts) expect(p.text.length).toBeLessThanOrEqual(PART_TARGET_CHARS);
		expect(plan.omissions).toEqual([]);
		expect(plan.parts.map((p) => p.text).join("\n\n")).toBe(transcript);
		// A window far larger than the lecture changes nothing: the lecture fits one call.
		expect(planSummary({ ...BASE, transcript }, 131072).mode).toBe("single");
		const small = planSummary({ ...BASE, transcript }, 8192);
		expect(small.parts.length).toBe(Math.ceil(transcript.length / contextBudgetChars(8192)));
		for (const p of small.parts) expect(p.text.length).toBeLessThanOrEqual(contextBudgetChars(8192));
	});

	it("gives every part the slides that overlap it, within 30% of the budget, and reports the slides no part got", () => {
		const words = ["dijkstra", "ribosome", "photon", "eigenvalue", "codon", "heap"];
		const transcript = lecture(3).replace(/Paragraph at second (\d+)\./g, (_, s: string) => `We talk about ${words[Math.floor((Number(s) / (3 * 3600)) * words.length)] ?? "nothing"}.`);
		const slide = (n: number, word: string): string => `--- Page ${n} ---\n${word} ${"filler ".repeat(280)}`.trim();
		const deck = Array.from({ length: 60 }, (_, i) => slide(i + 1, i < words.length ? (words[i] ?? "") : `unrelated${i}`)).join("\n");
		const budget = contextBudgetChars(32768);
		const slideBudget = Math.floor(budget * 0.3);
		expect(deck.length).toBeGreaterThan(slideBudget * 2);
		const plan = planSummary({ ...BASE, transcript, slideText: deck }, 32768);
		expect(plan.mode).toBe("sectioned");
		expect(plan.parts.length).toBe(Math.ceil(transcript.length / Math.min(PART_TARGET_CHARS, budget - slideBudget)));
		for (const p of plan.parts) {
			expect(p.text.length + slideBudget).toBeLessThanOrEqual(budget);
			expect(p.slideText.length).toBeLessThanOrEqual(slideBudget + 100);
		}
		// The slide about the first topic goes with the first part, the one about the last topic with the last.
		expect(plan.parts[0]?.slideText).toContain("--- Page 1 ---");
		expect(plan.parts[plan.parts.length - 1]?.slideText).toContain("--- Page 6 ---");
		expect(plan.omissions).toHaveLength(1);
		expect(plan.omissions[0]).toMatch(/^Slide text: \d+ of 60 slides \([\d,]+ of [\d,]+ characters\) were not given to the model with any part of the transcript; slides may take 30% of the context window of 32768 tokens\.$/);
	});

	it("keeps the student's notes on one call and reports what the cut leaves out", async () => {
		const budget = contextBudgetChars(8192);
		const notes = `- ${"n".repeat(budget + 998)}`;
		const plan = planSummary({ ...BASE, transcript: notes, source: "notes" }, 8192);
		expect(plan.mode).toBe("single");
		expect(plan.omissions).toEqual([`Notes: the last 1,000 of ${withThousands(notes.length)} characters were not read; they did not fit the context window of 8192 tokens.`]);
		const { client } = fakeClient(() => "### Key points\n- n");
		const text = await summarizeLecture(client, { ...CFG, numCtx: 8192 }, { ...BASE, transcript: notes, source: "notes" });
		expect(text).toBe(`### Key points\n- n\n\n${LEFT_OUT_HEADING}\n- ${plan.omissions[0] ?? ""}`);
	});

	it("reports slide text cut on a single call", () => {
		const budget = contextBudgetChars(8192);
		const slideBudget = Math.floor(budget * 0.3);
		const plan = planSummary({ ...BASE, transcript: "- terse", slideText: "s".repeat(slideBudget + 500), source: "notes" }, 8192);
		expect(plan).toMatchObject({ mode: "single", omissions: [`Slide text: the last 500 of ${withThousands(slideBudget + 500)} characters were not given to the model; slides may take 30% of the context window of 8192 tokens.`] });
	});
});

describe("sectioned summary", () => {
	const partReply = (req: ChatRequest): string => {
		const first = /\*\*(\[[\d:]+\])\*\*/.exec(transcriptIn(req))?.[1] ?? "";
		const all = [...transcriptIn(req).matchAll(/\*\*(\[[\d:]+\])\*\*/g)];
		const last = all[all.length - 1]?.[1] ?? "";
		return `<think>plan</think>### Key points\n- starts here ${first}\n- ends here ${last}`;
	};
	/** What the last call writes: the sentence and the review questions, nothing with a timestamp. */
	const written = "### In one sentence\nA long lecture.\n### Questions to review\n1. What?";
	const none = { fromSec: null, toSec: null };

	it("reads a three-hour lecture in four parts: five calls, every paragraph read once, the notes become the body with their timestamps, progress per part", async () => {
		const transcript = lecture(3);
		const { client, requests } = fakeClient((req, nth) => (nth <= 4 ? partReply(req) : written));
		const progress: SummaryProgress[] = [];
		const deltas: string[] = [];
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript }, (d) => deltas.push(d), undefined, (p) => progress.push(p));
		expect(result.calls).toBe(5);
		expect(result.parts).toBe(4);
		expect(result.omissions).toEqual([]);
		expect(requests).toHaveLength(5);
		// Nothing is cut: the four part calls together carry the whole transcript, each within its limit.
		expect(requests.slice(0, 4).map((r) => transcriptIn(r)).join("\n\n")).toBe(transcript);
		for (const req of requests) {
			expect(userOf(req).length).toBeLessThanOrEqual(PART_TARGET_CHARS + 200);
			expect(req).toMatchObject({ model: "qwen3.5:9b", think: false, keep_alive: "10m", options: { num_ctx: 32768, temperature: 0.2 } });
			expect(userOf(req)).not.toContain("truncated");
		}
		expect(userOf(requests[0])).toMatch(/## Transcript, part 1 of 4 \(0:00 to \d\d:\d\d\)/);
		expect(userOf(requests[3])).toMatch(/## Transcript, part 4 of 4 \(2:\d\d:\d\d to 2:59:40\)/);
		expect(systemOf(requests[0])).toContain("this is part 1 of 4");
		expect(systemOf(requests[0])).toContain("in the form [mm:ss] or [h:mm:ss], copied exactly from that paragraph's marker");
		// The notes on the four parts (think tags stripped) are the body of the summary, bullet for bullet, in lecture order.
		const bullets = progress.slice(0, 4).map((p) => `- starts here [${formatTimestamp(p.fromSec ?? 0)}]\n- ends here [${formatTimestamp(p.toSec ?? 0)}]`);
		expect(result.partNotes).toEqual(bullets.map((b) => `### Key points\n${b}`));
		expect(bullets[0]).toContain("- starts here [0:00]");
		expect(bullets[3]).toContain("- ends here [2:59:40]");
		expect(result.text).toBe(`### In one sentence\nA long lecture.\n\n### Key points\n${bullets.join("\n")}\n\n### Questions to review\n1. What?`);
		// The last call reads the notes, not the transcript, and is asked for the sentence and the questions only.
		for (let i = 0; i < 4; i++) expect(userOf(requests[4])).toContain(`## Notes on part ${i + 1} of 4 (${rangeLabel(progress[i] ?? none)})\n\n${result.partNotes[i] ?? ""}`);
		expect(userOf(requests[4])).not.toContain("The lecturer explains");
		expect(systemOf(requests[4])).toContain("notes taken on its 4 consecutive parts");
		expect(systemOf(requests[4])).toContain("### In one sentence");
		expect(systemOf(requests[4])).toContain("### Questions to review");
		expect(systemOf(requests[4])).toContain("do not write timestamps");
		expect(systemOf(requests[4])).not.toContain("### Key points");
		// Progress names the part; only the last call is streamed to the panel.
		expect(progress.map((p) => `${p.step} ${p.part}/${p.parts}`)).toEqual(["part 1/4", "part 2/4", "part 3/4", "part 4/4", "merge 4/4"]);
		expect(progress.slice(0, 4).map((p) => progressLabel(p))).toEqual(progress.slice(0, 4).map((p, i) => `Reading part ${i + 1} of 4 (${rangeLabel(p)})`));
		expect(progressLabel(progress[1] ?? { step: "merge", part: 0, parts: 0, ...none })).toMatch(/^Reading part 2 of 4 \(\d\d:\d\d to 1:\d\d:\d\d\)$/);
		expect(progressLabel(progress[4] ?? { step: "part", part: 0, parts: 0, ...none })).toBe("Merging the notes on 4 parts into one summary");
		expect(deltas).toEqual([written]);
		// Every citation of the summary checks out against the full transcript, and the last third of the lecture is cited.
		const check = checkSummary(result.text.replaceAll("starts here", "paragraph").replaceAll("ends here", "paragraph"), transcript);
		expect(check).toMatchObject({ citations: 8, supported: 8 });
		expect(check.results.filter((r) => r.citation.sec >= 2 * 3600).length).toBe(3);
	});

	it("says so in the summary when a part came back empty; notes too long for the last call are trimmed for that call only", async () => {
		const transcript = lecture(3);
		// Part 2 comes back empty both times it is asked for (the second time since 0.4.0); the fake answers by part, not by call.
		const { client, requests } = fakeClient((req) => (partNo(req) === 2 ? "<think>nothing</think>" : partNo(req) ? `### Key points\n- point of call ${partNo(req)} [0:00]` : written));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript });
		expect(requests.map(partNo)).toEqual([1, 2, 2, 3, 4, 0]);
		expect(result.askedAgain).toEqual([2]);
		expect(result.omissions).toHaveLength(1);
		expect(result.omissions[0]).toMatch(/^The model returned no notes for part 2 of 4 \(\d\d:\d\d to 1:\d\d:\d\d\), so that stretch is missing from the summary\.$/);
		expect(result.text).toBe(`### In one sentence\nA long lecture.\n\n### Key points\n- point of call 1 [0:00]\n- point of call 3 [0:00]\n- point of call 4 [0:00]\n\n### Questions to review\n1. What?\n\n${LEFT_OUT_HEADING}\n- ${result.omissions[0] ?? ""}`);
		// The note adds no citations of its own.
		expect(checkSummary(result.text, transcript).citations).toBe(3);

		const n = Math.ceil(transcript.length / contextBudgetChars(8192));
		expect(n).toBe(7);
		const long = (nth: number): string => `### Key points\n${Array.from({ length: 400 }, (_, i) => `- point ${i} of call ${nth} ${"y".repeat(150)} [0:00]`).join("\n")}`;
		const small = fakeClient((_req, nth) => (nth <= n ? long(nth) : written));
		const all = await summarizeLectureDetailed(small.client, { ...CFG, numCtx: 8192 }, { ...BASE, transcript });
		expect(all.parts).toBe(7);
		expect(all.calls).toBe(8);
		// The last call stays within the budget (plus the seven headings), yet the summary keeps all 2800 bullets and reports nothing left out.
		expect(userOf(small.requests[7]).length).toBeLessThanOrEqual(contextBudgetChars(8192) + 600);
		expect(userOf(small.requests[7])).toContain("## Notes on part 7 of 7");
		expect(all.omissions).toEqual([]);
		expect(all.text.split("\n").filter((l) => l.startsWith("- point ")).length).toBe(2800);
		expect(all.text).toContain("- point 399 of call 7 ");
		expect(all.text).not.toContain(LEFT_OUT_HEADING);
	});

	it("returns nothing, without a last call, when every part came back empty", async () => {
		const { client, requests } = fakeClient(() => "");
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(result.text).toBe("");
		// Every part is asked for twice, then nothing is left to merge.
		expect(requests).toHaveLength(8);
		expect(result.askedAgain).toEqual([1, 2, 3, 4]);
		expect(result.omissions).toHaveLength(4);
	});

	it("keeps the notes as the summary when the last call returns nothing", async () => {
		const { client } = fakeClient((req, nth) => (nth <= 4 ? partReply(req) : ""));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(result.text.startsWith("### Key points\n- starts here [0:00]\n")).toBe(true);
		expect(result.text.endsWith("- ends here [2:59:40]")).toBe(true);
	});

	it("stops at the part that is aborted", async () => {
		const controller = new AbortController();
		const { client, requests } = fakeClient(() => {
			controller.abort();
			throw new DOMException("Aborted", "AbortError");
		});
		await expect(summarizeLecture(client, CFG, { ...BASE, transcript: lecture(3) }, undefined, controller.signal)).rejects.toThrow("Aborted");
		expect(requests).toHaveLength(1);
		expect(requests[0]?.signal).toBe(controller.signal);
	});

	it("keeps the meeting path: the parts are noted in the meeting sections, the last call writes the sentence and the overview, instructions and language reach every call", async () => {
		const input: SummaryInput = { ...BASE, course: "Robotics club", kind: "meeting", transcript: lecture(3), extraInstructions: "Keep it short.", language: "Deutsch" };
		const { client, requests } = fakeClient((req, nth) => (nth <= 4 ? `${partReply(req).replace("### Key points", "### Discussion")}\n### Action items\n- [ ] **Ana** — book the room [0:0${nth}]` : "### In one sentence\nA meeting.\n### Overview\nIt went well."));
		const result = await summarizeLectureDetailed(client, CFG, input);
		expect(result.calls).toBe(5);
		for (const req of requests) {
			expect(userOf(req)).toContain("Meeting: Robotics club");
			expect(userOf(req)).toContain("## Additional instructions\n\nKeep it short.");
			expect(systemOf(req)).toContain("Write your whole answer in Deutsch");
			expect(systemOf(req)).not.toContain("### Key points");
			expect(systemOf(req)).not.toContain("### Questions to review");
		}
		for (const req of requests.slice(0, 4)) {
			expect(systemOf(req)).toContain("one part of a long meeting");
			expect(systemOf(req)).toContain("### Action items");
			expect(systemOf(req)).toContain("### Open questions");
		}
		expect(systemOf(requests[4])).toContain("### Overview");
		expect(result.text.startsWith("### In one sentence\nA meeting.\n\n### Overview\nIt went well.\n\n### Discussion\n- starts here [0:00]\n")).toBe(true);
		// The action items of all four parts end up in one Action items section, where the plugin collects the to-dos.
		expect(result.text.endsWith("### Action items\n- [ ] **Ana** — book the room [0:01]\n- [ ] **Ana** — book the room [0:02]\n- [ ] **Ana** — book the room [0:03]\n- [ ] **Ana** — book the room [0:04]")).toBe(true);
	});

	it("carries the mark and question hints into the part that holds them", () => {
		const transcript = `${lecture(3)}\n\n**[2:59:50]** ⭐ Important`;
		const plan = planSummary({ ...BASE, transcript }, 32768);
		expect(plan.parts).toHaveLength(4);
		const first = buildPartMessages({ ...BASE, transcript }, plan.parts[0]!, 0, 4);
		const last = buildPartMessages({ ...BASE, transcript }, plan.parts[3]!, 3, 4);
		expect(first[0]?.content).not.toContain("marks the student set");
		expect(last[0]?.content).toContain("marks the student set");
		const merge = buildMergeMessages({ ...BASE, transcript }, plan.parts, ["a", "", "c", "d"]);
		expect(merge[1]?.content).toContain("## Notes on part 2 of 4");
		expect(merge[1]?.content).toContain("(no notes for this part)");
	});

	// Found in review: three ways something went missing, or over the budget, without a word.

	it("keeps the notes of a part the model wrote as prose, not as a list", async () => {
		const prose = "The lecturer derives the heap property and shows sift-down [1:02:20].\nHomework 3 is due on Friday [1:10:00].";
		const { client } = fakeClient((req, nth) => (nth === 2 ? prose : nth <= 4 ? partReply(req) : written));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(result.partNotes[1]).toBe(prose);
		// The stretch is in the summary, between the bullets of part 1 and those of part 3, with its timestamps.
		expect(result.text).toMatch(/- ends here \[\d\d:\d\d\]\nThe lecturer derives the heap property and shows sift-down \[1:02:20\]\.\nHomework 3 is due on Friday \[1:10:00\]\.\n- starts here \[1:/);
		expect(result.omissions).toEqual([]);
		// An introduction next to a list is still dropped, also when every bullet of the part repeats an earlier one.
		const LECTURE = ["Key points", "Terms and definitions"];
		expect(mergePartNotes(["### Key points\n- a [0:10]", "Here are the notes.\n### Key points\n- a [0:10]"], LECTURE)).toBe("### Key points\n- a [0:10]");
		expect(mergePartNotes(["### Key points\n- a [0:10]", "## Part two\nProse about heaps [50:00]."], LECTURE)).toBe("### Key points\n- a [0:10]\nProse about heaps [50:00].");
	});

	it("takes a part's notes out of the code fence a model wrapped them in, and leaves a code block inside the notes alone", async () => {
		const fenced = "```markdown\n### Key points\n- fenced point [50:00]\n```";
		const { client } = fakeClient((req, nth) => (nth === 2 ? fenced : nth <= 4 ? partReply(req) : written));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(result.partNotes[1]).toBe("### Key points\n- fenced point [50:00]");
		expect(result.text).toContain("\n- fenced point [50:00]\n");
		// No fence without its partner, which would turn the rest of the note into a code block.
		expect(result.text).not.toContain("```");
		const code = "### Worked examples and formulas\n- pushing onto a heap [0:10]\n```python\nheapq.heappush(h, x)\n```";
		expect(stripOuterFence(code)).toBe(code);
		expect(stripOuterFence("```\ncode one\n```\n### Key points\n- a [0:10]\n```\ncode two\n```")).toContain("code one\n```\n### Key points");
		expect(stripOuterFence("```md\n### Key points\n- a [0:10]\n```python\nx = 1\n```\n```")).toBe("### Key points\n- a [0:10]\n```python\nx = 1\n```");
		expect(mergePartNotes([code], ["Key points", "Worked examples and formulas"])).toBe(code);
	});

	it("keeps the last call within the budget when a small window makes dozens of parts", async () => {
		const transcript = lecture(3);
		const budget = contextBudgetChars(2048);
		expect(budget).toBe(4053);
		const { client, requests } = fakeClient((req) => (userOf(req).includes("## Notes on part 1 of ") ? written : partReply(req)));
		const result = await summarizeLectureDetailed(client, { ...CFG, numCtx: 2048 }, { ...BASE, transcript, extraInstructions: "Keep it short." });
		expect(result.parts).toBeGreaterThan(35);
		expect(requests).toHaveLength(result.parts + 1);
		// The headings of the parts ("## Notes on part 12 of 44 (…)") count too: the whole message fits, not the notes alone.
		const last = userOf(requests[requests.length - 1]);
		expect(last).toContain(`## Notes on part ${result.parts} of ${result.parts} (`);
		expect(last.length).toBeLessThanOrEqual(budget);
		// The summary itself still has both bullets of every part.
		expect(result.text.split("\n").filter((l) => l.startsWith("- ")).length).toBe(2 * result.parts);
	});
});

// What qwen3.5:9b did on the 2.5-hour benchmark transcript (bench/0.3.3-merged-summary.json): part 2
// came back with the right sections and 39 bullets, none with a timestamp in any form; part 1 left
// its 11 definitions uncited; part 3 wrote its definitions without bold, so they were not
// recognised as the terms part 2 had already defined.
describe("notes on a part that come back short of timestamps", () => {
	const written = "### In one sentence\nA long lecture.\n### Questions to review\n1. What?";
	/** The first paragraph marker of the part a request carries, without brackets: "45:20". */
	const firstMarker = (req: ChatRequest): string => /\*\*\[([\d:]+)\]\*\*/.exec(transcriptIn(req))?.[1] ?? "";
	const cited = (req: ChatRequest): string => `### Key points\n- point of part ${partNo(req)} [${firstMarker(req)}]`;
	const uncited = "### Key points\n- Dijkstra's algorithm finds shortest paths.\n- Relaxing an edge lowers an estimate.\n### Terms and definitions\n- **Relaxation** — lowering an estimate.";
	/** A second request for a part that answered something: the model's first answer and a correction follow the first request. */
	const againOf = (req: ChatRequest | undefined): boolean => (req?.messages.length ?? 0) > 2;

	it("counts the bullets that cite a time and asks again under three quarters", () => {
		// A timestamp on the indented second line of a bullet cites that bullet (tests/sectioned-review.test.ts).
		expect(judgeNotes("### Key points\n- a [0:10]\n- b\n  continued [0:20]\n1. c [1:02:03]\n\nclosing remark")).toEqual({ items: 3, cited: 3 });
		expect(judgeNotes("### Key points\n- a [0:10]\n- b\n  continued\n1. c [1:02:03]\n\nclosing remark [0:30]")).toEqual({ items: 3, cited: 2 });
		// Without a list the lines are counted, so prose with timestamps is not taken for uncited notes.
		expect(judgeNotes("### Key points\nHeaps were derived [1:02:20].\nHomework is due Friday.")).toEqual({ items: 2, cited: 1 });
		expect(judgeNotes("")).toEqual({ items: 0, cited: 0 });
		// The checkbox of an action item is not a timestamp.
		expect(judgeNotes("- [ ] **Ana** — book the room")).toEqual({ items: 1, cited: 0 });
		expect(notesLackCitations({ items: 0, cited: 0 })).toBe(true);
		expect(notesLackCitations({ items: 39, cited: 0 })).toBe(true);
		expect(notesLackCitations({ items: 31, cited: 20 })).toBe(true);
		expect(notesLackCitations({ items: 4, cited: 3 })).toBe(false);
		expect(notesLackCitations({ items: 43, cited: 43 })).toBe(false);
	});

	it("keeps the answer with more cited bullets, then the one with fewer uncited, then the first", () => {
		const a = "- a [0:10]\n- b";
		expect(betterNotes(a, "- a [0:10]\n- b [0:20]")).toBe("- a [0:10]\n- b [0:20]");
		expect(betterNotes(a, "- a\n- b\n- c")).toBe(a);
		expect(betterNotes(a, "- a [0:10]")).toBe("- a [0:10]");
		expect(betterNotes(a, "- x [0:10]\n- y")).toBe(a);
		expect(betterNotes("", "- a")).toBe("- a");
		expect(betterNotes(a, "")).toBe(a);
	});

	it("reads a timestamp written in another form instead of losing it", () => {
		const part = "**[12:40]** Heaps.\n\n**[13:05]** Sift-down.\n\n**[1:20:55]** Codons.";
		// Square brackets: whatever the time is.
		expect(normalizeCitations("- a [12:40, 13:05]\n- b [12:40-13:05]\n- c [12:40 – 13:05; 1:20:55]\n- d [at 12:40]\n- e [timestamp: 13:05]\n- f 【13:05】\n- g [100:05]\n- h [12:40 to 13:05]", part)).toBe(
			"- a [12:40] [13:05]\n- b [12:40]\n- c [12:40] [1:20:55]\n- d [12:40]\n- e [13:05]\n- f [13:05]\n- g [1:40:05]\n- h [12:40]",
		);
		// Round brackets and a bare time at the end of a bullet: only when it is a paragraph marker of the part.
		expect(normalizeCitations("- a (12:40)\n- b (at 13:05).\n- c — 1:20:55\n- d at 12:40.\n- e, 13:05\n- f 12:40", part)).toBe("- a [12:40]\n- b [13:05].\n- c [1:20:55]\n- d [12:40].\n- e [13:05]\n- f [12:40]");
		const clock = "- the lab starts at 14:30\n- a ratio of (3:10) in the mix\n- office hours (9:00-10:30)\nProse that ends in 12:40";
		expect(normalizeCitations(clock, part)).toBe(clock);
		// The expected form, checkboxes and links are left exactly as they are.
		const fine = "### Key points\n- a [12:40]\n- b [1:20:55].\n- [ ] **Ana** — book [0:05]\n- see [[Heaps|12:40]] and [notes](a.md)\n- c **[00:48]**";
		expect(normalizeCitations(fine, part)).toBe(fine);
		// Without the part's transcript only the bracketed forms are read.
		expect(normalizeCitations("- a (12:40)\n- b [12:40-13:05]")).toBe("- a (12:40)\n- b [12:40]");
		expect(judgeNotes(normalizeCitations("- a (12:40)\n- b — 13:05\n- c [at 1:20:55]", part))).toEqual({ items: 3, cited: 3 });
	});

	it("asks once more for a part whose bullets carry no timestamp and takes the second answer when it is cited", async () => {
		const progress: SummaryProgress[] = [];
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 2 && !againOf(req) ? uncited : cited(req)));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) }, undefined, undefined, (p) => progress.push(p));
		expect(requests.map(partNo)).toEqual([1, 2, 2, 3, 4, 0]);
		expect(requests.map(againOf)).toEqual([false, false, true, false, false, false]);
		expect(result).toMatchObject({ calls: 6, parts: 4, askedAgain: [2], omissions: [] });
		// The second request is the first one, then the model's own answer, then what is wrong with it and the rule with this part's first marker.
		const part = planSummary({ ...BASE, transcript: lecture(3) }, 32768).parts[1]!;
		expect(requests[1]?.messages).toEqual(buildPartMessages({ ...BASE, transcript: lecture(3) }, part, 1, 4));
		expect(requests[2]?.messages.slice(0, 2)).toEqual(requests[1]?.messages);
		expect(requests[2]?.messages.slice(2)).toEqual([
			{ role: "assistant", content: uncited },
			{
				role: "user",
				content: `These notes cannot be used: 3 of their 3 bullets have no timestamp. Write the notes on this part again, from the transcript above, with the same sections. Every bullet in every section, the definitions included, must end with the timestamp of the transcript paragraph it comes from, in square brackets, copied from that paragraph's marker: [mm:ss] or [h:mm:ss]. For example, a bullet taken from the first paragraph of this part ends with [${firstMarker(requests[1]!)}].`,
			},
		]);
		expect(requests[2]).toMatchObject({ model: "qwen3.5:9b", think: false, keep_alive: "10m", options: { num_ctx: 32768, temperature: 0.2 } });
		expect(result.partNotes[1]).toBe(`### Key points\n- point of part 2 [${firstMarker(requests[2]!)}]`);
		expect(result.text).not.toContain("Dijkstra");
		expect(result.text).not.toContain(LEFT_OUT_HEADING);
		expect(progress.map((p) => `${p.step} ${p.part}${p.again ? " again" : ""}`)).toEqual(["part 1", "part 2", "part 2 again", "part 3", "part 4", "merge 4"]);
		expect(progressLabel(progress[2]!)).toMatch(/^Reading part 2 of 4 again \(\d\d:\d\d to 1:\d\d:\d\d\): the first notes had too few timestamps$/);
	});

	it("builds the second request from what came back: nothing, a long answer, a part without markers, a small window", () => {
		const input = { ...BASE, transcript: lecture(3) };
		const part = planSummary(input, 32768).parts[1]!;
		const first = buildPartMessages(input, part, 1, 4);
		const rule = partReminder(part);
		expect(rule).toMatch(/ends with \[\d\d:\d\d\]\.$/);
		// Nothing came back: the first request as it was (the rule repeated after the transcript made the answers worse, bench/0.4.0-retry-probe.md).
		expect(buildPartRetryMessages(input, part, 1, 4, " \n", 32768)).toEqual(first);
		// A long answer is shown up to 1,500 characters, whole lines, and marked as cut; the count is of all of it.
		const long = `### Key points\n${Array.from({ length: 60 }, (_, i) => `- point ${i} ${"y".repeat(60)}`).join("\n")}\n- cited [45:00]`;
		const again = buildPartRetryMessages(input, part, 1, 4, long, 32768);
		expect(again).toHaveLength(4);
		expect(again[2]?.content.length).toBeLessThanOrEqual(1502);
		expect(again[2]?.content).toMatch(/^### Key points\n- point 0 y+\n[\s\S]*y\n…$/);
		expect(again[3]?.content).toContain("60 of their 61 bullets have no timestamp");
		// With a small window less of the answer is shown.
		expect(buildPartRetryMessages(input, part, 1, 4, long, 2048)[2]?.content.length).toBeLessThanOrEqual(204);
		// A part without markers has nothing to cite: the first request as it was.
		const unmarked = { ...BASE, transcript: lecture(3).replace(/\*\*\[[\d:]+\]\*\* /g, "") };
		const plain = planSummary(unmarked, 32768).parts[0]!;
		expect(buildPartRetryMessages(unmarked, plain, 0, 4, "", 32768)).toEqual(buildPartMessages(unmarked, plain, 0, 4));
		expect(partReminder(plain)).not.toContain("For example");
	});

	it("keeps the better of the two answers when the second is no better, and says so under the summary", async () => {
		const first = "### Key points\n- one cited [45:00]\n- two\n- three";
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 2 ? (againOf(req) ? uncited : first) : cited(req)));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(requests).toHaveLength(6);
		expect(result.partNotes[1]).toBe(first);
		expect(result.omissions).toHaveLength(1);
		expect(result.omissions[0]).toMatch(/^Timestamps: 2 of the 3 lines of notes on part 2 of 4 \(\d\d:\d\d to 1:\d\d:\d\d\) cite no time, also after asking the model a second time; they are in the summary as the model wrote them\.$/);
		expect(result.text).toContain("- one cited [45:00]\n- two\n- three\n");
		expect(result.text.endsWith(`${LEFT_OUT_HEADING}\n- ${result.omissions[0] ?? ""}`)).toBe(true);
		// The note adds no citation of its own: four parts, one cited bullet each.
		expect(checkSummary(result.text, lecture(3)).citations).toBe(4);

		// A second answer that cites more is taken also when it is still short of three quarters.
		const second = "### Key points\n- one [45:00]\n- two [45:20]\n- three\n- four";
		const other = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 2 ? (againOf(req) ? second : first) : cited(req)));
		const kept = await summarizeLectureDetailed(other.client, CFG, { ...BASE, transcript: lecture(3) });
		expect(kept.partNotes[1]).toBe(second);
		expect(kept.omissions[0]).toContain("Timestamps: 2 of the 4 lines of notes on part 2 of 4");
	});

	it("does not ask again when the timestamps are there in another form, or when the transcript has no markers to cite", async () => {
		const round = fakeClient((req) => (partNo(req) === 0 ? written : `### Key points\n- point of part ${partNo(req)} (${firstMarker(req)})\n- more — ${firstMarker(req)}`));
		const result = await summarizeLectureDetailed(round.client, CFG, { ...BASE, transcript: lecture(3) });
		expect(result).toMatchObject({ calls: 5, askedAgain: [], omissions: [] });
		expect(result.partNotes[0]).toBe("### Key points\n- point of part 1 [0:00]\n- more [0:00]");
		expect(checkSummary(result.text, lecture(3)).citations).toBe(8);

		const unmarked = lecture(3).replace(/\*\*\[[\d:]+\]\*\* /g, "");
		const plain = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 3 ? "" : "### Key points\n- no time to cite"));
		const none = await summarizeLectureDetailed(plain.client, CFG, { ...BASE, transcript: unmarked });
		// Only the empty answer of part 3 is asked for again.
		expect(none.askedAgain).toEqual([3]);
		expect(none.calls).toBe(none.parts + 2);
		expect(none.omissions).toHaveLength(1);
		expect(none.omissions[0]).toContain("The model returned no notes for part 3 of");
	});

	it("writes a term that several parts define once: the first definition, or the first with a timestamp when that one has none", () => {
		const LECTURE = ["Key points", "Terms and definitions"];
		expect(termKey("- **Non-homologous end-joining** — fast")).toBe("non homologous end joining");
		expect(termKey("- non-homologous end joining — fast but sloppy [1:26:21]")).toBe("non homologous end joining");
		expect(termKey("* Born rule: the squared magnitude [1:42:08]")).toBe("born rule");
		expect(termKey("- A sentence without a definition.")).toBeNull();
		expect(termKey("**Heap** — not a bullet")).toBeNull();
		const two = "### Terms and definitions\n- **Synonymous mutation** — does not change the amino acid.\n  It is also called silent.\n- **PAM motif** — a short sequence [1:10:00]\n- **Central dogma** — DNA to RNA to protein.";
		const three = "### Key points\n- Born rule — not a definition here [1:20:00]\n### Terms and definitions\n- synonymous mutation — a change in the third position [1:24:34]\n  because the code is redundant\n- PAM motif — next to the cut [1:25:57]\n- photon — a packet of energy [1:40:08]\n- Born rule: the squared magnitude [1:42:08]";
		const four = "### Terms and definitions\n- **photon** — a packet of light energy [1:58:30]\n- **Born rule** — probability density [1:59:23]\n- **central dogma** — said again, still without a time";
		expect(mergePartNotes([two, three, four], LECTURE)).toBe(
			[
				"### Key points",
				"- Born rule — not a definition here [1:20:00]",
				"",
				"### Terms and definitions",
				// Uncited in part 2, cited in part 3: the cited one, with its continuation line, where the first stood.
				"- synonymous mutation — a change in the third position [1:24:34]",
				"  because the code is redundant",
				// Cited in both: the first.
				"- **PAM motif** — a short sequence [1:10:00]",
				// Cited nowhere: the first.
				"- **Central dogma** — DNA to RNA to protein.",
				// Not bold in part 3, bold in part 4: the same term.
				"- photon — a packet of energy [1:40:08]",
				"- Born rule: the squared magnitude [1:42:08]",
			].join("\n"),
		);
	});
});

describe("planSummary, slides left out for a short transcript", () => {
	it("says so when slides are left out because the deck is far longer than the transcript", async () => {
		// Five minutes of speech about heaps next to a 40-page deck: the slides may be 3 times as long as the transcript.
		const transcript = lecture(5 / 60).replaceAll("the topic", "the heap");
		const slide = (n: number): string => `--- Page ${n} ---\n${n === 1 ? "heap " : ""}${`unrelated${n} filler `.repeat(100)}`.trim();
		const deck = Array.from({ length: 40 }, (_, i) => slide(i + 1)).join("\n");
		const cap = 3 * transcript.length;
		expect(deck.length).toBeGreaterThan(cap * 3);
		expect(cap).toBeLessThan(Math.floor(contextBudgetChars(CFG.numCtx) * 0.3));
		const input = { ...BASE, transcript, slideText: deck };
		const plan = planSummary(input, CFG.numCtx);
		expect(plan.mode).toBe("single");
		// What the call carries is what it carried before …
		const user = buildSummaryMessages(input, CFG.numCtx)[1]?.content ?? "";
		const given = [...user.matchAll(/--- Page \d+ ---/g)].length;
		expect(given).toBeGreaterThan(0);
		expect(given).toBeLessThan(40);
		expect(user).toContain("--- Page 1 ---");
		// … and the summary now says how many slides it did not.
		expect(plan.omissions).toHaveLength(1);
		expect(plan.omissions[0]).toMatch(new RegExp(`^Slide text: ${40 - given} of 40 slides \\([\\d,]+ of ${withThousands(deck.length)} characters\\) were not given to the model: `));
		const { client, requests } = fakeClient(() => "### In one sentence\nHeaps.");
		const result = await summarizeLectureDetailed(client, CFG, input);
		expect(requests[0]?.messages).toEqual(buildSummaryMessages(input, CFG.numCtx));
		expect(result.text).toBe(`### In one sentence\nHeaps.\n\n${LEFT_OUT_HEADING}\n- ${plan.omissions[0] ?? ""}`);
		// A deck within the limit is given whole and nothing is noted.
		expect(planSummary({ ...BASE, transcript, slideText: deck.slice(0, cap - 10) }, CFG.numCtx).omissions).toEqual([]);
	});
});

describe("withListMarks", () => {
	it("makes a list of points that were written as plain lines, so that deadlines are found", () => {
		const text = "### In one sentence\nEin Satz.\n\n### Announcements and deadlines\nLesen Sie Kapitel 17 [2:50].\nDas Übungsblatt 5 ist bis Freitag abzugeben [1:02:50]";
		expect(withListMarks(text)).toBe("### In one sentence\nEin Satz.\n\n### Announcements and deadlines\n- Lesen Sie Kapitel 17 [2:50].\n- Das Übungsblatt 5 ist bis Freitag abzugeben [1:02:50]");
		expect(deadlineBullets(withListMarks(text))).toHaveLength(2);
	});

	it("leaves alone what is a list already, no point, or no section", () => {
		for (const text of [
			"### Key points\n- a [0:00]\nwrapped onto the next line [0:10]",
			"### Key points\n1. a [0:00]",
			"### Announcements and deadlines\nKeine Informationen zu Hausaufgaben oder Prüfungen.",
			"### In one sentence\nWhat is a cell? [0:00]",
			"What is a cell?",
			"### Key points\n> quoted [0:00]\n| a | b? |",
			"",
		]) expect(withListMarks(text)).toBe(text);
	});
});
