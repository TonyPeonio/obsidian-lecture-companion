// Review of the second request for a part's notes, of the joined terms and of the flashcards
// after a long lecture: answers a model can give that the first tests did not script. Every
// "model" here is a function; nothing in this file was seen from a real model.

import { describe, expect, it } from "vitest";
import { generateFlashcards, thinNotes } from "../src/core/flashcards";
import { formatTimestamp } from "../src/core/notes";
import type { ChatClient, ChatRequest } from "../src/core/ollama";
import { betterNotes, judgeNotes, mergePartNotes, normalizeCitations, notesLackCitations, termKey, trimNotesToBudget } from "../src/core/sectioned";
import { buildPartMessages, buildPartRetryMessages, planSummary, progressLabel, summarizeLectureDetailed, tooShortToSummarize, type SummaryInput, type SummaryProgress } from "../src/core/summarize";

/** A transcript with one paragraph every 20 seconds, about 290 characters each. */
function lecture(hours: number): string {
	const out: string[] = [];
	for (let t = 0; t < hours * 3600; t += 20) out.push(`**[${formatTimestamp(t)}]** Paragraph at second ${t}. ${"The lecturer explains the topic in some detail. ".repeat(5)}`.trim());
	return out.join("\n\n");
}

/** A client whose answer is `reply(req)`; a reply that throws is a request that fails. */
function fakeClient(reply: (req: ChatRequest, nth: number) => string): { client: ChatClient; requests: ChatRequest[] } {
	const requests: ChatRequest[] = [];
	const client: ChatClient = {
		baseUrl: "fake",
		version: () => Promise.resolve("0"),
		listModels: () => Promise.resolve([]),
		chat: async (req) => {
			requests.push(req);
			return reply(req, requests.length);
		},
	};
	return { client, requests };
}

const CFG = { model: "qwen3.5:9b", numCtx: 32768, temperature: 0.2, think: false };
const BASE: SummaryInput = { course: "CS101", date: "2026-11-18", transcript: "" };
const systemOf = (req: ChatRequest | undefined): string => req?.messages[0]?.content ?? "";
const userOf = (req: ChatRequest | undefined): string => req?.messages[1]?.content ?? "";
/** Which part a request asks notes for (from 1); 0 for the last call. */
const partNo = (req: ChatRequest | undefined): number => Number(/this is part (\d+) of/.exec(systemOf(req))?.[1] ?? 0);
const transcriptIn = (req: ChatRequest | undefined): string => userOf(req).split(/\n## Transcript, part [^\n]*\n\n/)[1] ?? "";
const firstMarker = (req: ChatRequest): string => /\*\*\[([\d:]+)\]\*\*/.exec(transcriptIn(req))?.[1] ?? "";
const cited = (req: ChatRequest): string => `### Key points\n- point of part ${partNo(req)} [${firstMarker(req)}]`;
const uncited = (req: ChatRequest): string => `### Key points\n- point of part ${partNo(req)} without a time\n- another of part ${partNo(req)}`;
const written = "### In one sentence\nA long lecture.\n### Questions to review\n1. What?";
/** Whether a request is the second one for its part. Seen from the outside: the same part was asked before. */
const secondFor = (requests: ChatRequest[], req: ChatRequest): boolean => requests.filter((r) => partNo(r) === partNo(req)).length > 1;

describe("what a second request can cost", () => {
	it("asks for a part at most twice: 2N + 1 calls when every part comes back without timestamps both times", async () => {
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : uncited(req)));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(requests.map(partNo)).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 0]);
		expect(result).toMatchObject({ calls: 9, parts: 4, askedAgain: [1, 2, 3, 4] });
		expect(result.omissions).toHaveLength(4);
		// Nothing is lost for it: the uncited bullets are in the summary, each part once.
		for (let n = 1; n <= 4; n++) expect(result.text.split(`- point of part ${n} without a time`)).toHaveLength(2);
	});

	it("asks again for a part that has nothing to cite (a break), keeps its one line and says so", async () => {
		const pause = "### Key points\n- Nothing was taught in this part: the class took a break.";
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 2 ? pause : cited(req)));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(requests.map(partNo)).toEqual([1, 2, 2, 3, 4, 0]);
		expect(result.partNotes[1]).toBe(pause);
		expect(result.omissions).toHaveLength(1);
		expect(result.omissions[0]).toMatch(/^Timestamps: 1 of the 1 line of notes on part 2 of 4 /);
		expect(result.text).toContain("- Nothing was taught in this part: the class took a break.");
	});

	it("keeps the first answer and finishes the summary when the second request fails", async () => {
		const { client, requests } = fakeClient((req) => {
			if (partNo(req) === 0) return written;
			if (partNo(req) !== 2) return cited(req);
			if (secondFor(requests, req)) throw new Error("Ollama returned 500");
			return uncited(req);
		});
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(requests.map(partNo)).toEqual([1, 2, 2, 3, 4, 0]);
		expect(result.partNotes[1]).toBe("### Key points\n- point of part 2 without a time\n- another of part 2");
		expect(result.text).toContain("- point of part 2 without a time");
		expect(result.text).toContain("- point of part 4 [");
		expect(result.omissions).toHaveLength(1);
		expect(result.omissions[0]).toMatch(/^Timestamps: 2 of the 2 lines of notes on part 2 of 4 \([\d: to]+\) cite no time, and the second request for this part failed \(Ollama returned 500\); they are in the summary as the model wrote them\.$/);
	});

	it("fails as before when there is no first answer to keep", async () => {
		const { client, requests } = fakeClient((req) => {
			if (partNo(req) === 2 && secondFor(requests, req)) throw new Error("Ollama returned 500");
			return partNo(req) === 2 ? "" : cited(req);
		});
		await expect(summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) })).rejects.toThrow("Ollama returned 500");
		expect(requests.map(partNo)).toEqual([1, 2, 2]);
	});

	it("honours Stop during the second request: the summary is cancelled, no further request is made", async () => {
		const controller = new AbortController();
		const { client, requests } = fakeClient((req) => {
			if (partNo(req) === 2 && secondFor(requests, req)) {
				controller.abort();
				throw new DOMException("Aborted", "AbortError");
			}
			return partNo(req) === 2 ? uncited(req) : cited(req);
		});
		const run = summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) }, undefined, controller.signal);
		await expect(run).rejects.toMatchObject({ name: "AbortError" });
		expect(requests.map(partNo)).toEqual([1, 2, 2]);
		expect(requests[2]?.signal).toBe(controller.signal);

		// A client that reports the cancel as an ordinary error is cancelled all the same.
		const other = new AbortController();
		const plain = fakeClient((req) => {
			if (partNo(req) === 2 && secondFor(plain.requests, req)) {
				other.abort();
				throw new Error("network error");
			}
			return partNo(req) === 2 ? uncited(req) : cited(req);
		});
		await expect(summarizeLectureDetailed(plain.client, CFG, { ...BASE, transcript: lecture(3) }, undefined, other.signal)).rejects.toThrow("network error");
		expect(plain.requests.map(partNo)).toEqual([1, 2, 2]);
	});

	it("takes a much shorter second answer when it cites more bullets: the choice does not look at how much the notes cover", () => {
		// A limit, written down in the release notes; nothing measured says how often a model does this.
		const first = `### Key points\n${Array.from({ length: 39 }, (_, i) => `- point ${i} of the part`).join("\n")}`;
		expect(betterNotes(first, "### Key points\n- The part is about heaps [37:47]")).toBe("### Key points\n- The part is about heaps [37:47]");
		expect(betterNotes(`${first}\n- one cited [37:47]`, "### Key points\n- The part is about heaps [37:47]")).toBe("### Key points\n- The part is about heaps [37:47]");
	});

	it("says in the progress line why a part is read again: no answer, or too few timestamps", async () => {
		const progress: SummaryProgress[] = [];
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 3 && !secondFor(requests, req) ? "" : partNo(req) === 2 && !secondFor(requests, req) ? uncited(req) : cited(req)));
		await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) }, undefined, undefined, (p) => progress.push(p));
		const again = progress.filter((p) => p.again).map((p) => progressLabel(p));
		expect(again).toHaveLength(2);
		expect(again[0]).toMatch(/^Reading part 2 of 4 again \(\d\d:\d\d to 1:\d\d:\d\d\): the first notes had too few timestamps$/);
		expect(again[1]).toMatch(/^Reading part 3 of 4 again \(1:\d\d:\d\d to 2:\d\d:\d\d\): the first answer was empty$/);

		// A transcript without markers has no timestamps to miss: only an empty answer is asked for again.
		const unmarked = lecture(3).replace(/\*\*\[[\d:]+\]\*\* /g, "");
		const plain: SummaryProgress[] = [];
		const none = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 1 && !secondFor(none.requests, req) ? "" : "### Key points\n- no time to cite"));
		await summarizeLectureDetailed(none.client, CFG, { ...BASE, transcript: unmarked }, undefined, undefined, (p) => plain.push(p));
		expect(plain.filter((p) => p.again).map((p) => progressLabel(p))).toEqual([`Reading part 1 of ${plain[0]?.parts ?? 0} again: the first answer was empty`]);
	});

	it("takes headings with nothing under them for an empty answer", async () => {
		const input = { ...BASE, transcript: lecture(3) };
		const bare = "### Key points\n\n### Terms and definitions";
		const part = planSummary(input, 32768).parts[1]!;
		// No "0 of their 0 bullets have no timestamp": the first request again, as for no answer.
		expect(buildPartRetryMessages(input, part, 1, 4, bare, 32768)).toEqual(buildPartMessages(input, part, 1, 4));
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : partNo(req) === 2 ? bare : cited(req)));
		const result = await summarizeLectureDetailed(client, CFG, input);
		expect(requests.map(partNo)).toEqual([1, 2, 2, 3, 4, 0]);
		expect(requests[2]?.messages).toEqual(requests[1]?.messages);
		expect(result.partNotes[1]).toBe("");
		expect(result.omissions).toHaveLength(1);
		expect(result.omissions[0]).toMatch(/^The model returned no notes for part 2 of 4 /);
		expect(userOf(requests[5])).toContain("(no notes for this part)");
	});
});

describe("bullets nested under a bullet, and bullets wrapped onto a second line", () => {
	it("judges a bullet with the lines indented under it: nested bullets are not uncited bullets of their own", () => {
		// The bullet cites, its nested bullets say more about the same paragraph.
		expect(judgeNotes("### Key points\n- Dijkstra's algorithm [37:47]\n  - uses a priority queue\n  - needs non-negative weights\n- Heaps [38:27]\n  - binary")).toEqual({ items: 2, cited: 2 });
		// The nested bullets cite, the bullet over them is a label.
		expect(judgeNotes("- Dijkstra's algorithm\n  - uses a priority queue [37:47]\n  - needs non-negative weights [38:27]\n- Heaps\n  - binary")).toEqual({ items: 2, cited: 1 });
		// A bullet wrapped onto a second line with the timestamp at its end.
		expect(judgeNotes("- A long bullet that the model wrapped\n  onto a second line [0:20]\n- b")).toEqual({ items: 2, cited: 1 });
		// A list the model indented as a whole is a list of bullets, not one bullet.
		expect(judgeNotes("### Key points\n  - a [0:10]\n  - b\n  - c")).toEqual({ items: 3, cited: 1 });
		// A heading ends the bullet above it.
		expect(judgeNotes("- a [0:10]\n### Terms and definitions\n  - **b** — c")).toEqual({ items: 2, cited: 1 });
		expect(notesLackCitations(judgeNotes("- Dijkstra's algorithm [37:47]\n  - uses a priority queue\n  - needs non-negative weights"))).toBe(false);
	});

	it("does not ask again for notes whose bullets cite and whose nested bullets do not", async () => {
		const nested = (req: ChatRequest): string => `### Key points\n- point of part ${partNo(req)} [${firstMarker(req)}]\n  - a detail of it\n  - another detail\n  - a third`;
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? written : nested(req)));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, transcript: lecture(3) });
		expect(requests.map(partNo)).toEqual([1, 2, 3, 4, 0]);
		expect(result).toMatchObject({ calls: 5, askedAgain: [], omissions: [] });
		expect(result.text).toContain("- point of part 2 [");
	});

	it("keeps a nested bullet with its bullet in the summary: not a term of its own, not moved under another term", () => {
		const SECTIONS = ["Key points", "Terms and definitions"];
		const one = "### Terms and definitions\n- **Entropy** — a measure of uncertainty [3:10]\n  - Example: a fair coin has one bit\n- **Cross-entropy** — a loss between two distributions [5:00]\n  - Example: the loss of a classifier";
		const two = "### Terms and definitions\n- **Graph** — nodes and edges [49:00]\n- **entropy** — said again [50:00]\n  - rolled dice were the case here [50:20]\n- **Heap** — a tree with the smallest key on top [51:00]";
		expect(mergePartNotes([one, two], SECTIONS)).toBe(
			[
				"### Terms and definitions",
				"- **Entropy** — a measure of uncertainty [3:10]",
				"  - Example: a fair coin has one bit",
				"- **Cross-entropy** — a loss between two distributions [5:00]",
				// "Example" is not a term that two bullets define.
				"  - Example: the loss of a classifier",
				"- **Graph** — nodes and edges [49:00]",
				// The repeated term went, and its nested bullet with it instead of landing under "Graph".
				"- **Heap** — a tree with the smallest key on top [51:00]",
			].join("\n"),
		);
		// The same nested bullet under two different key points stays under both.
		const points = "### Key points\n- Dijkstra [0:20]\n  - see the textbook\n- Bellman-Ford [1:40]\n  - see the textbook";
		expect(mergePartNotes([points], SECTIONS)).toBe(points);
	});
});

describe("notes with nested bullets that do not fit: a bullet goes or stays with the lines indented under it", () => {
	/** `- parent NN [t]` with `children` bullets nested under each. */
	const nestedNotes = (parents: number, children: number): string =>
		["### Key points", ...Array.from({ length: parents }, (_, i) => [`- parent ${String(i).padStart(2, "0")} of the lecture [${formatTimestamp(i * 60)}]`, ...Array.from({ length: children }, (_, k) => `  - detail ${k} of parent ${String(i).padStart(2, "0")}`)]).flat(), "### Terms and definitions", "- **T** — d [0:10]"].join("\n");

	/** Every nested line of `text` stands under its own parent, and every parent has all of its nested lines. */
	function intact(text: string, children: number): void {
		const lines = text.split("\n");
		lines.forEach((line, at) => {
			const detail = /^ {2}- detail (\d) of parent (\d\d)$/.exec(line);
			if (detail) {
				// The lines above it, up to its parent, are the details before it.
				expect(lines[at - 1 - Number(detail[1])]).toMatch(new RegExp(`^- parent ${detail[2]} `));
				return;
			}
			const parent = /^- parent (\d\d) /.exec(line);
			if (parent) for (let k = 0; k < children; k++) expect(lines[at + 1 + k]).toBe(`  - detail ${k} of parent ${parent[1]}`);
		});
	}

	it("trimNotesToBudget drops a bullet with everything nested under it, not its last nested bullets alone", () => {
		const text = nestedNotes(4, 3);
		// Room for all but 30 characters: one nested bullet would do, and its parent would be left with two of three.
		const trimmed = trimNotesToBudget([text], text.length - 30);
		const kept = trimmed.notes[0] ?? "";
		expect(kept.length).toBeLessThanOrEqual(text.length - 30);
		intact(kept, 3);
		expect(kept).toContain("- parent 02 of the lecture [2:00]\n  - detail 0 of parent 02\n  - detail 1 of parent 02\n  - detail 2 of parent 02");
		expect(kept).not.toContain("parent 03");
		expect(kept).toContain("- **T** — d [0:10]");
		// Counted as list lines, as before: the bullet and its three.
		expect(trimmed).toMatchObject({ totalBullets: 17, droppedBullets: 4, droppedChars: 0 });
		// Without nested bullets nothing changes: a wrapped line goes with its bullet, the others stay.
		const flat = "### Key points\n- a [0:10]\n- b [0:20]\n  wrapped onto a second line\n### Terms and definitions\n- **T** — d [0:10]";
		expect(trimNotesToBudget([flat], flat.length - 10).notes[0]).toBe("### Key points\n- a [0:10]\n### Terms and definitions\n- **T** — d [0:10]");
	});

	it("thinNotes leaves out a bullet with everything nested under it: no nested line lands under another bullet", () => {
		const text = nestedNotes(40, 1);
		const thin = thinNotes(text, text.length / 2);
		expect(thin.length).toBeLessThanOrEqual(text.length / 2);
		intact(thin, 1);
		const kept = [...thin.matchAll(/^- parent (\d\d)/gm)].map((m) => Number(m[1]));
		// Still at even intervals over the whole lecture.
		expect(kept.length).toBeGreaterThan(12);
		expect(kept[0]).toBeLessThan(5);
		expect(kept[kept.length - 1]).toBeGreaterThan(35);
		expect(thin).toContain("### Terms and definitions");
		// A bullet that is kept keeps the line it was wrapped onto.
		const wrapped = `### Key points\n${Array.from({ length: 20 }, (_, i) => `- point ${String(i).padStart(2, "0")} of the lecture\n  wrapped line of ${String(i).padStart(2, "0")}`).join("\n")}`;
		const thinned = thinNotes(wrapped, wrapped.length / 2).split("\n");
		thinned.forEach((line, at) => {
			const point = /^- point (\d\d)/.exec(line);
			if (point) expect(thinned[at + 1]).toBe(`  wrapped line of ${point[1]}`);
		});
		expect(thinned.filter((l) => l.startsWith("  wrapped")).length).toBe(thinned.filter((l) => l.startsWith("- point")).length);
	});

	it("a long meeting: nested bullets stay under their bullet in every section, action items included", async () => {
		const notes = (req: ChatRequest): string =>
			`### Discussion\n- topic of part ${partNo(req)} [${firstMarker(req)}]\n  - a detail of it\n### Action items\n- [ ] **Ana** — send the minutes of part ${partNo(req)} [${firstMarker(req)}]\n  - by Friday`;
		const closing = "### In one sentence\nA long meeting.\n### Overview\nIt went on for three hours.";
		const { client, requests } = fakeClient((req) => (partNo(req) === 0 ? closing : notes(req)));
		const result = await summarizeLectureDetailed(client, CFG, { ...BASE, kind: "meeting", transcript: lecture(3) });
		expect(requests.map(partNo)).toEqual([1, 2, 3, 4, 0]);
		expect(result).toMatchObject({ calls: 5, parts: 4, askedAgain: [], omissions: [] });
		const sections = result.text.split("\n\n");
		expect(sections.slice(0, 2)).toEqual(["### In one sentence\nA long meeting.", "### Overview\nIt went on for three hours."]);
		expect(sections[2]?.split("\n").filter((l) => !l.startsWith("- topic"))).toEqual(["### Discussion", "  - a detail of it", "  - a detail of it", "  - a detail of it", "  - a detail of it"]);
		expect(sections[2]?.split("\n").filter((_, i) => i % 2 === 1).map((l) => l.slice(0, 19))).toEqual([1, 2, 3, 4].map((n) => `- topic of part ${n} [`));
		expect(sections[3]?.split("\n").map((l) => l.replace(/ \[[\d:]+\]$/, ""))).toEqual(["### Action items", ...[1, 2, 3, 4].flatMap((n) => [`- [ ] **Ana** — send the minutes of part ${n}`, "  - by Friday"])]);
		// The last call read the notes as they are: they fit.
		expect(userOf(requests[4])).toContain("- [ ] **Ana** — send the minutes of part 4 [");
	});

	it("a lecture shorter than one minute is read in one call, and its notes are neither trimmed nor thinned", async () => {
		const short = ["**[0:00]** ", "**[0:20]** ", "**[0:40]** "].map((m, i) => `${m}Paragraph ${i}. ${"The lecturer explains the topic in some detail. ".repeat(5)}`.trim()).join("\n\n");
		const answer = "### In one sentence\nA short lecture.\n\n### Key points\n- the topic [0:20]\n  - in some detail [0:40]";
		const { client, requests } = fakeClient(() => answer);
		expect(planSummary({ ...BASE, transcript: short }, 2048).mode).toBe("single");
		const result = await summarizeLectureDetailed(client, { ...CFG, numCtx: 2048 }, { ...BASE, transcript: short });
		expect(requests).toHaveLength(1);
		expect(result).toMatchObject({ text: answer, calls: 1, parts: 1, omissions: [], askedAgain: [] });
		expect(judgeNotes(answer.split("\n\n")[1] ?? "")).toEqual({ items: 1, cited: 1 });
		expect(trimNotesToBudget([answer], 4000).notes).toEqual([answer]);
		expect(thinNotes(answer, 4000)).toBe(answer);
		// Under 45 seconds it is not summarized at all, and the user is told why.
		expect(tooShortToSummarize(short)).toBeNull();
		expect(tooShortToSummarize(short.split("\n\n").slice(0, 2).join("\n\n"))).toMatch(/^Transcript too short to summarize/);
	});
});

describe("timestamps and terms as a model may write them", () => {
	const part = "**[3:10]** Proof.\n\n**[12:30]** Heaps.\n\n**[13:05]** Sift-down.\n\n**[1:19:57]** The lab.";

	it("reads times under and over an hour, a range, and a time in the middle of a bullet", () => {
		const fine = "- under an hour [3:10]\n- over an hour [1:19:57]\n- At [12:30] the lecturer builds a heap, and sifts down later.";
		expect(normalizeCitations(fine, part)).toBe(fine);
		expect(judgeNotes(fine)).toEqual({ items: 3, cited: 3 });
		expect(normalizeCitations("- a [12:30-13:05]\n- b (12:30–13:05)\n- c (1:19:57)\n- d [1:19:57 - 1:21:00]", part)).toBe("- a [12:30]\n- b [12:30]\n- c [1:19:57]\n- d [1:19:57]");
		// A bare range at the end of a bullet: its start, as for a range in brackets.
		expect(normalizeCitations("- heaps 12:30-13:05\n- more, 12:30 to 13:05.", part)).toBe("- heaps [12:30]\n- more [12:30].");
		// A bare time in the middle of a bullet is not rewritten (it may be anything), so the bullet counts as uncited.
		expect(judgeNotes(normalizeCitations("- At 12:30 the lecturer builds a heap.", part))).toEqual({ items: 1, cited: 0 });
	});

	it("takes two spellings of a term for one and a longer term for another", () => {
		expect(termKey("- **Entropy** — a measure")).toBe(termKey("- entropy: said again"));
		expect(termKey("- ENTROPY — shouted")).toBe("entropy");
		expect(termKey("- **Cross-entropy** — a loss")).toBe("cross entropy");
		const notes = ["### Terms and definitions\n- **Entropy** — a measure of uncertainty [3:10]\n- **Cross-entropy** — a loss [5:00]", "### Terms and definitions\n- entropy — said again [50:00]\n- Cross-Entropy: said again [51:00]\n- **Relative entropy** — the KL divergence [52:00]"];
		expect(mergePartNotes(notes, ["Key points", "Terms and definitions"])).toBe("### Terms and definitions\n- **Entropy** — a measure of uncertainty [3:10]\n- **Cross-entropy** — a loss [5:00]\n- **Relative entropy** — the KL divergence [52:00]");
	});
});

describe("flashcards after a long lecture when the second call fails", () => {
	const long = lecture(3);
	const summary = "### In one sentence\nHeaps and photons.\n\n### Key points\n- Heaps keep the smallest key on top [0:20]\n- A photon carries energy h times f [2:40:00]\n\n### Questions to review\n1. What does a heap keep on top?\n2. What energy does a photon carry?";
	const input = { course: "CS101", date: "2026-11-18", summary, transcript: long };
	const fromTranscript = (req: ChatRequest): boolean => userOf(req).includes("## Transcript");

	it("keeps the cards the first call made; Stop is still a cancel, and no cards at all is still a failure", async () => {
		const failing = fakeClient((req) => {
			if (!fromTranscript(req)) throw new Error("Ollama returned 500");
			return "1. The smallest key.\n2. Not covered";
		});
		expect(await generateFlashcards(failing.client, CFG, input)).toEqual([{ question: "What does a heap keep on top?", answer: "The smallest key." }]);
		expect(failing.requests).toHaveLength(2);

		const controller = new AbortController();
		const stopped = fakeClient((req) => {
			if (!fromTranscript(req)) {
				controller.abort();
				throw new DOMException("Aborted", "AbortError");
			}
			return "1. The smallest key.\n2. Not covered";
		});
		await expect(generateFlashcards(stopped.client, CFG, input, controller.signal)).rejects.toMatchObject({ name: "AbortError" });

		const nothing = fakeClient((req) => {
			if (!fromTranscript(req)) throw new Error("Ollama returned 500");
			return "1. Not covered\n2. Not covered";
		});
		await expect(generateFlashcards(nothing.client, CFG, input)).rejects.toThrow("Ollama returned 500");
	});

	it("gives two cards for two questions about one term, whichever call answers them", async () => {
		const two = { ...input, summary: summary.replace("2. What energy does a photon carry?", "2. What energy does a photon carry?\n3. Who proposed the photon?") };
		const { client, requests } = fakeClient((req) => (fromTranscript(req) ? "1. The smallest key.\n2. Not covered\n3. Not covered" : "1. The Planck constant times the frequency.\n2. Einstein."));
		expect(await generateFlashcards(client, CFG, two)).toEqual([
			{ question: "What does a heap keep on top?", answer: "The smallest key." },
			{ question: "What energy does a photon carry?", answer: "The Planck constant times the frequency." },
			{ question: "Who proposed the photon?", answer: "Einstein." },
		]);
		expect(requests).toHaveLength(2);
	});
});
