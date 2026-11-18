import { describe, expect, it } from "vitest";
import { checkSummary } from "../src/core/faithfulness";
import { formatTimestamp } from "../src/core/notes";
import type { ChatClient, ChatRequest } from "../src/core/ollama";
import { contextBudgetChars, LEFT_OUT_HEADING, leftOutNote, rangeLabel, splitLongParagraph, splitTranscript, trimNotesToBudget, withThousands } from "../src/core/sectioned";
import { buildMergeMessages, buildPartMessages, buildSummaryMessages, planSummary, progressLabel, summarizeLecture, summarizeLectureDetailed, type SummaryInput, type SummaryProgress } from "../src/core/summarize";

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
		expect(plan.parts.length).toBe(2);
		expect(plan.omissions).toEqual([]);
	});

	it("plans a three-hour lecture in two parts with nothing left out, and four at a quarter of the context", () => {
		const transcript = lecture(3);
		const plan = planSummary({ ...BASE, transcript }, 32768);
		expect(plan.mode).toBe("sectioned");
		expect(plan.parts.length).toBe(2);
		expect(plan.omissions).toEqual([]);
		expect(plan.parts.map((p) => p.text).join("\n\n")).toBe(transcript);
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
		expect(plan.parts.length).toBe(Math.ceil(transcript.length / (budget - slideBudget)));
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
	const merged = "### In one sentence\nA long lecture.\n### Key points\n- starts here [0:00]\n- ends here [2:59:40]\n### Questions to review\n1. What?";

	it("reads a three-hour lecture in two parts and merges them: three calls, every paragraph read once, progress per part", async () => {
		const transcript = lecture(3);
		const { client, requests } = fakeClient((req, nth) => (nth <= 2 ? partReply(req) : merged));
		const progress: SummaryProgress[] = [];
		const deltas: string[] = [];
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript }, (d) => deltas.push(d), undefined, (p) => progress.push(p));
		expect(result.calls).toBe(3);
		expect(result.parts).toBe(2);
		expect(result.omissions).toEqual([]);
		expect(result.text).toBe(merged);
		expect(requests).toHaveLength(3);
		// Nothing is cut: the two part calls together carry the whole transcript, each within the budget.
		expect([transcriptIn(requests[0]), transcriptIn(requests[1])].join("\n\n")).toBe(transcript);
		for (const req of requests) {
			expect(userOf(req).length).toBeLessThanOrEqual(contextBudgetChars(CFG.numCtx) + 200);
			expect(req).toMatchObject({ model: "qwen3.5:9b", think: false, keep_alive: "10m", options: { num_ctx: 32768, temperature: 0.2 } });
			expect(userOf(req)).not.toContain("truncated");
		}
		expect(userOf(requests[0])).toMatch(/## Transcript, part 1 of 2 \(0:00 to 1:\d\d:\d\d\)/);
		expect(userOf(requests[1])).toMatch(/## Transcript, part 2 of 2 \(1:\d\d:\d\d to 2:59:40\)/);
		expect(systemOf(requests[0])).toContain("this is part 1 of 2");
		expect(systemOf(requests[0])).toContain("in the form [mm:ss] or [h:mm:ss], copied exactly from that paragraph's marker");
		// The merge sees the notes on both parts (think tags stripped), not the transcript.
		expect(result.partNotes).toEqual(["### Key points\n- starts here [0:00]\n- ends here " + `[${formatTimestamp(progress[0]?.toSec ?? 0)}]`, `### Key points\n- starts here [${formatTimestamp(progress[1]?.fromSec ?? 0)}]\n- ends here [2:59:40]`]);
		expect(userOf(requests[2])).toContain(`## Notes on part 1 of 2 (${rangeLabel(progress[0] ?? { fromSec: null, toSec: null })})\n\n${result.partNotes[0] ?? ""}`);
		expect(userOf(requests[2])).toContain(`## Notes on part 2 of 2 (${rangeLabel(progress[1] ?? { fromSec: null, toSec: null })})\n\n${result.partNotes[1] ?? ""}`);
		expect(userOf(requests[2])).not.toContain("The lecturer explains");
		expect(systemOf(requests[2])).toContain("### In one sentence");
		expect(systemOf(requests[2])).toContain("### Questions to review");
		expect(systemOf(requests[2])).toContain("copied exactly as it is written in the notes");
		// Progress names the part; only the merged summary is streamed to the panel.
		expect(progress.map((p) => `${p.step} ${p.part}/${p.parts}`)).toEqual(["part 1/2", "part 2/2", "merge 2/2"]);
		expect(progressLabel(progress[1] ?? progress[0]!)).toMatch(/^Reading part 2 of 2 \(1:\d\d:\d\d to 2:59:40\)$/);
		expect(progressLabel(progress[2] ?? progress[0]!)).toBe("Merging the notes on 2 parts into one summary");
		expect(deltas).toEqual([merged]);
		// The citations of the merged summary check out against the full transcript, the last third included.
		const check = checkSummary(result.text.replace("starts here", "paragraph second").replace("ends here", "paragraph second"), transcript);
		expect(check).toMatchObject({ citations: 2, supported: 2 });
	});

	it("says so in the summary when a part came back empty or the notes did not fit the merge", async () => {
		const transcript = lecture(3);
		const { client } = fakeClient((_req, nth) => (nth === 2 ? "<think>nothing</think>" : nth === 1 ? "### Key points\n- a [0:00]" : merged));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript });
		expect(result.omissions).toHaveLength(1);
		expect(result.omissions[0]).toMatch(/^The model returned no notes for part 2 of 2 \(1:\d\d:\d\d to 2:59:40\), so that stretch is missing from the summary\.$/);
		expect(result.text).toBe(`${merged}\n\n${LEFT_OUT_HEADING}\n- ${result.omissions[0] ?? ""}`);
		// The note adds no citations of its own.
		expect(checkSummary(result.text, transcript).citations).toBe(2);

		const long = `### Key points\n${Array.from({ length: 400 }, (_, i) => `- point ${i} ${"y".repeat(150)} [0:00]`).join("\n")}`;
		const n = Math.ceil(transcript.length / contextBudgetChars(8192));
		expect(n).toBe(7);
		const small = fakeClient((_req, nth) => (nth <= n ? long : merged));
		const cut = await summarizeLectureDetailed(small.client, { ...CFG, numCtx: 8192 }, { ...BASE, transcript });
		expect(cut.parts).toBe(7);
		expect(cut.calls).toBe(8);
		// The merge call stays within the budget: the notes are trimmed to it, and the headings of the seven parts come on top.
		expect(userOf(small.requests[7]).length).toBeLessThanOrEqual(contextBudgetChars(8192) + 600);
		expect(userOf(small.requests[7])).toContain("## Notes on part 7 of 7");
		expect(cut.omissions).toHaveLength(1);
		expect(cut.omissions[0]).toMatch(/^Notes on the parts: \d+ of 2800 bullets were left out of the merge; the notes on all 7 parts did not fit the context window of 8192 tokens\.$/);
		expect(cut.text.endsWith(`${LEFT_OUT_HEADING}\n- ${cut.omissions[0] ?? ""}`)).toBe(true);
	});

	it("returns nothing, without a merge call, when every part came back empty", async () => {
		const { client, requests } = fakeClient(() => "");
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(result.text).toBe("");
		expect(requests).toHaveLength(2);
		expect(result.omissions).toHaveLength(2);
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

	it("keeps the meeting path: part notes and merge use the meeting sections, instructions and language reach every call", async () => {
		const input: SummaryInput = { ...BASE, course: "Robotics club", kind: "meeting", transcript: lecture(3), extraInstructions: "Keep it short.", language: "Deutsch" };
		const { client, requests } = fakeClient((req, nth) => (nth <= 2 ? partReply(req).replace("### Key points", "### Discussion") : "### In one sentence\nA meeting.\n### Discussion\n- x [0:00]"));
		const result = await summarizeLectureDetailed(client, CFG, input);
		expect(result.calls).toBe(3);
		for (const req of requests) {
			expect(userOf(req)).toContain("Meeting: Robotics club");
			expect(userOf(req)).toContain("## Additional instructions\n\nKeep it short.");
			expect(systemOf(req)).toContain("Write your whole answer in Deutsch");
			expect(systemOf(req)).toContain("### Action items");
			expect(systemOf(req)).not.toContain("### Key points");
		}
		expect(systemOf(requests[0])).toContain("one part of a long meeting");
		expect(systemOf(requests[2])).toContain("### Overview");
		expect(systemOf(requests[2])).toContain("### Open questions");
	});

	it("carries the mark and question hints into the part that holds them", () => {
		const transcript = `${lecture(3)}\n\n**[2:59:50]** ⭐ Important`;
		const plan = planSummary({ ...BASE, transcript }, 32768);
		const first = buildPartMessages({ ...BASE, transcript }, plan.parts[0]!, 0, 2);
		const second = buildPartMessages({ ...BASE, transcript }, plan.parts[1]!, 1, 2);
		expect(first[0]?.content).not.toContain("marks the student set");
		expect(second[0]?.content).toContain("marks the student set");
		const merge = buildMergeMessages({ ...BASE, transcript }, plan.parts, ["a", ""]);
		expect(merge[1]?.content).toContain("## Notes on part 2 of 2");
		expect(merge[1]?.content).toContain("(no notes for this part)");
	});
});
