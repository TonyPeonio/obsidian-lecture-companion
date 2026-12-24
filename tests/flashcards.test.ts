import { describe, expect, it, vi } from "vitest";
import {
	buildFlashcardFollowUp,
	buildFlashcardMessages,
	buildNotesFlashcardMessages,
	cardText,
	extractReviewQuestions,
	flashcardNotes,
	generateFlashcards,
	summaryNotes,
	thinNotes,
	pairFlashcards,
	parseFlashcardAnswers,
	renderFlashcards,
	SECTION_FLASHCARDS,
} from "../src/core/flashcards";
import { sectionBody, upsertSection } from "../src/core/notes";
import type { ChatMessage, ChatRequest, OllamaClient } from "../src/core/ollama";

const summary = `### In one sentence
Merge sort and quick sort.
### Key points
- Merge sort splits the array [0:09]
### Questions to review
1. Why does the merge step make merge sort $n \\log n$? [0:21]
2.  When does **quick sort** take quadratic time? [1:02]
- Why can no comparison sort beat n log n? [2:20]`;

describe("review questions", () => {
	it("reads numbered and bulleted questions without timestamps or emphasis", () => {
		expect(extractReviewQuestions(summary)).toEqual([
			"Why does the merge step make merge sort $n \\log n$?",
			"When does quick sort take quadratic time?",
			"Why can no comparison sort beat n log n?",
		]);
		expect(extractReviewQuestions("### Key points\n- a")).toEqual([]);
		expect(extractReviewQuestions("### Questions to review\n_None._")).toEqual([]);
	});

	it("keeps card text on one line without the :: separator", () => {
		expect(cardText("  **Term**::  see [[Note|the note]]  [12:03] ")).toBe("Term: see the note");
		expect(cardText("a ::: b")).toBe("a : b");
	});
});

describe("model messages and reply parsing", () => {
	it("puts transcript, slides and numbered questions in the user message and the rules in the system prompt", () => {
		const msgs = buildFlashcardMessages({ course: "CS101", date: "2026-10-12", summary, transcript: "**[0:00]** t", slideText: "s" }, ["Q one?", "Q two?"], 8192);
		expect(msgs[0]?.role).toBe("system");
		expect(msgs[0]?.content).toContain("Not covered");
		expect(msgs[0]?.content).toContain("<number>. <answer>");
		expect(msgs[1]?.content).toBe("Course: CS101\nDate: 2026-10-12\n\n## Slide text\n\ns\n\n## Transcript\n\n**[0:00]** t\n\n## Questions\n\n1. Q one?\n2. Q two?");
	});

	it("parses the numbering styles small models produce, with continuation lines", () => {
		const reply = "<think>let me see</think>\n1. Because the merge step is linear, so T(n) = 2T(n/2) + n solves to n log n.\n**2.** When the pivot is always the smallest element,\n   so the partitions are maximally unbalanced.\nA3: Not covered.\n4) Extra answer";
		const answers = parseFlashcardAnswers(reply);
		expect(answers.get(1)).toBe("Because the merge step is linear, so T(n) = 2T(n/2) + n solves to n log n.");
		expect(answers.get(2)).toBe("When the pivot is always the smallest element, so the partitions are maximally unbalanced.");
		expect(answers.get(3)).toBe("Not covered.");
		expect(answers.get(4)).toBe("Extra answer");
		expect(parseFlashcardAnswers("Answer 1 - yes\nQuestion 2: no").get(2)).toBe("no");
		// No numbers at all: in order when there is one line for each question, else nobody knows which is whose.
		expect([...parseFlashcardAnswers("三種類があります。\n\n- 揺れの強さです。", 2)]).toEqual([[1, "三種類があります。"], [2, "揺れの強さです。"]]);
		expect(parseFlashcardAnswers("三種類があります。", 2).size).toBe(0);
	});

	it("drops questions the model could not answer and strips markdown from both sides", () => {
		const cards = pairFlashcards(["**Q1**?", "Q2?", "Q3?"], new Map([[1, "An answer [0:21]"], [2, "not covered by the lecture"], [3, ""]]));
		expect(cards).toEqual([{ question: "Q1?", answer: "An answer" }]);
	});
});

describe("rendering", () => {
	it("writes the tag line and one Question::Answer per line", () => {
		const body = renderFlashcards([
			{ question: "Why is RMSD insufficient?", answer: "Matching only two atoms gives a tiny RMSD, so the alignment length matters too." },
			{ question: "What does DALI compare?", answer: "Distance matrices of alpha-carbon distances." },
		]);
		expect(body).toBe("#flashcards\n\nWhy is RMSD insufficient?::Matching only two atoms gives a tiny RMSD, so the alignment length matters too.\nWhat does DALI compare?::Distance matrices of alpha-carbon distances.");
		expect(renderFlashcards([])).toBe("");
	});

	it("is idempotent in the note: a re-run replaces the section instead of duplicating cards", () => {
		const note = "---\ntags:\n  - lecture\n---\n\n## Summary\n\ns\n\n## Transcript\n\nt\n\n## My notes\n\nmine\n";
		const first = upsertSection(note, SECTION_FLASHCARDS, renderFlashcards([{ question: "Q?", answer: "A." }]), "replace");
		expect(first).toContain("## Flashcards\n\n#flashcards\n\nQ?::A.\n");
		const second = upsertSection(first, SECTION_FLASHCARDS, renderFlashcards([{ question: "Q?", answer: "A." }, { question: "R?", answer: "B." }]), "replace");
		expect(second.match(/## Flashcards/g)?.length).toBe(1);
		expect(second.match(/Q\?::A\./g)?.length).toBe(1);
		expect(sectionBody(second, SECTION_FLASHCARDS)).toBe("#flashcards\n\nQ?::A.\nR?::B.");
		expect(sectionBody(second, "My notes")).toBe("mine");
	});
});

describe("flashcards after a lecture too long for one call", () => {
	/** Three hours, a paragraph every 20 s: about 146,000 characters, over the budget of one call at 32768 tokens (102,357). */
	const long = Array.from({ length: 540 }, (_, i) => `**[${Math.floor(i / 180) ? `${Math.floor(i / 180)}:${String(Math.floor((i % 180) / 3)).padStart(2, "0")}` : `${Math.floor(i / 3)}`}:${String((i % 3) * 20).padStart(2, "0")}]** Paragraph ${i}. ${"The lecturer explains the topic in some detail. ".repeat(5)}`.trim()).join("\n\n");
	/** A summary made in parts: its notes cite the whole lecture. */
	const sectioned = "### In one sentence\nHeaps, codons and photons.\n\n### Key points\n- Heaps keep the smallest key on top [0:20]\n- A codon is three bases [1:10:00]\n- A photon carries energy h times f [2:40:00]\n\n### Terms and definitions\n- **Photon** — a packet of light energy [2:40:20]\n\n### Questions to review\n1. What does a heap keep on top?\n2. What energy does a photon carry?\n\n### Left out of this summary\n- Slide text: 3 of 9 slides were not given to the model.";
	const notes = "### Key points\n- Heaps keep the smallest key on top [0:20]\n- A codon is three bases [1:10:00]\n- A photon carries energy h times f [2:40:00]\n\n### Terms and definitions\n- **Photon** — a packet of light energy [2:40:20]";
	const input = { course: "CS101", date: "2026-11-18", summary: sectioned, transcript: long };

	it("takes the body of the summary as the notes and thins notes that do not fit at even intervals", () => {
		expect(long.length).toBeGreaterThan(102357);
		expect(long).toContain("**[59:40]** Paragraph 179.");
		expect(long).toContain("**[2:59:40]** Paragraph 539.");
		expect(summaryNotes(sectioned)).toBe(notes);
		expect(summaryNotes("- a bullet before any heading\n## Flashcards\n#flashcards")).toBe("- a bullet before any heading");
		expect(thinNotes(notes, 10000)).toBe(notes);
		const many = `### Key points\n${Array.from({ length: 100 }, (_, i) => `- point ${String(i).padStart(2, "0")} of the lecture`).join("\n")}\n  a continuation line\n### Terms and definitions\n- **T** — d`;
		const thin = thinNotes(many, many.length / 2);
		expect(thin.length).toBeLessThanOrEqual(many.length / 2);
		const kept = [...thin.matchAll(/- point (\d\d)/g)].map((m) => Number(m[1]));
		// About half of the bullets, from the first tenth to the last, never two gaps of more than three in a row.
		expect(kept.length).toBeGreaterThan(35);
		expect(kept[0]).toBeLessThan(10);
		expect(kept[kept.length - 1]).toBeGreaterThan(90);
		expect(Math.max(...kept.slice(1).map((k, i) => k - (kept[i] ?? 0)))).toBeLessThanOrEqual(4);
		expect(thin).toContain("### Key points\n");
		expect(thin).toContain("### Terms and definitions");
		expect(thin).not.toContain("a continuation line");
	});

	it("asks the notes of the summary, in a second call, only the questions the cut transcript left open", async () => {
		expect(flashcardNotes(input, 32768)).toBe(notes);
		const three = { ...input, summary: sectioned.replace("2. What energy does a photon carry?", "2. What energy does a photon carry?\n3. What is a codon?\n4. What is a quark?") };
		// The transcript in the first request ends before the last hour: the photon is "Not covered" there, the codon gets no line at all.
		const chat = vi.fn(async (req: ChatRequest) => ((req.messages[1]?.content ?? "").includes("## Transcript") ? "1. The smallest key.\n2. Not covered\n4. Not covered" : "1. The Planck constant times the frequency.\n2. Three bases.\n3. Not covered"));
		const cards = await generateFlashcards({ chat } as unknown as OllamaClient, { model: "qwen3.5:9b", numCtx: 32768, temperature: 0.2 }, three);
		expect(chat).toHaveBeenCalledTimes(2);
		// The first request is the one a lecture has always got: the transcript, cut where the budget ends.
		const first = chat.mock.calls[0]?.[0];
		expect(first?.messages).toEqual(buildFlashcardMessages(three, ["What does a heap keep on top?", "What energy does a photon carry?", "What is a codon?", "What is a quark?"], 32768));
		expect(first?.messages[1]?.content).toContain("(… transcript truncated here)");
		expect(first?.messages[1]?.content).not.toContain("**[2:40:00]**");
		// The second reads the notes, which cover the whole lecture, and carries the three open questions, numbered from 1.
		const second = chat.mock.calls[1]?.[0];
		expect(second).toMatchObject({ model: "qwen3.5:9b", think: false, keep_alive: "10m", options: { temperature: 0.2, num_ctx: 32768 } });
		expect(second?.messages[1]?.content).toBe(`Course: CS101\nDate: 2026-11-18\n\n## Notes on the whole lecture\n\n${notes}\n\n## Questions\n\n1. What energy does a photon carry?\n2. What is a codon?\n3. What is a quark?`);
		expect(second?.messages[0]?.content).toContain("using only what the notes say");
		expect(second?.messages[0]?.content).toContain("If the notes do not answer a question, answer exactly: Not covered");
		expect(second?.messages[0]?.content).toContain('"<number>. <answer>"');
		expect(second?.messages[0]?.content).not.toContain("transcript");
		// The cards are in the order of the questions, whichever call answered; a question neither answers gets none.
		expect(cards).toEqual([
			{ question: "What does a heap keep on top?", answer: "The smallest key." },
			{ question: "What energy does a photon carry?", answer: "The Planck constant times the frequency." },
			{ question: "What is a codon?", answer: "Three bases." },
		]);
		// When the cut transcript answers every question there is no second call.
		const all = vi.fn(async (_req: ChatRequest) => "1. The smallest key.\n2. h times f.");
		expect(await generateFlashcards({ chat: all } as unknown as OllamaClient, { model: "m", numCtx: 32768, temperature: 0.2 }, input)).toHaveLength(2);
		expect(all).toHaveBeenCalledTimes(1);
		// With a small window the notes are thinned to the budget, not cut at the end.
		const small = buildNotesFlashcardMessages(input, `### Key points\n${Array.from({ length: 300 }, (_, i) => `- point ${i} ${"y".repeat(100)} [0:20]`).join("\n")}`, ["q"], 2048);
		expect(small[1]?.content.length).toBeLessThanOrEqual(4053);
		const points = [...(small[1]?.content ?? "").matchAll(/- point (\d+) /g)].map((m) => Number(m[1]));
		expect(points.length).toBeGreaterThan(20);
		expect(points[points.length - 1]).toBeGreaterThan(280);
	});

	it("makes the one call as before when the summary holds no more than the cut transcript: made by one cut call, or without timestamps", async () => {
		// The single call at 32768 tokens reads this transcript until about 2:06; a summary that cites nothing later was made from that stretch.
		const single = sectioned.replace("[2:40:00]", "[1:40:00]").replace("[2:40:20]", "[1:40:20]");
		expect(flashcardNotes({ ...input, summary: single }, 32768)).toBeNull();
		expect(flashcardNotes({ ...input, summary: sectioned.replace(/ \[[\d:]+\]/g, "") }, 32768)).toBeNull();
		// A transcript without paragraph markers gives nothing to compare the citations with.
		expect(flashcardNotes({ ...input, transcript: long.replace(/\*\*\[[\d:]+\]\*\* /g, "") }, 32768)).toBeNull();
		// A transcript that fits has no cut to look past.
		expect(flashcardNotes({ ...input, transcript: "**[0:00]** short" }, 32768)).toBeNull();
		const chat = vi.fn(async (_req: ChatRequest) => "1. The smallest key.\n2. Not covered");
		const cards = await generateFlashcards({ chat } as unknown as OllamaClient, { model: "m", numCtx: 32768, temperature: 0.2 }, { ...input, summary: single });
		expect(chat).toHaveBeenCalledTimes(1);
		expect(chat.mock.calls[0]?.[0].messages[1]?.content).toContain("## Transcript\n\n**[0:00]** Paragraph 0.");
		expect(chat.mock.calls[0]?.[0].messages[1]?.content).toContain("(… transcript truncated here)\n\n## Questions\n\n1. What does a heap keep on top?\n2. What energy does a photon carry?");
		expect(cards).toEqual([{ question: "What does a heap keep on top?", answer: "The smallest key." }]);
	});
});

describe("generateFlashcards", () => {
	it("makes one call with temperature 0.2 and thinking off, and pairs the reply with the questions", async () => {
		const chat = vi.fn(async (req: ChatRequest) => {
			expect(req.messages[1]?.content).toContain("1. Why does the merge step make merge sort $n \\log n$?");
			return "1. The merge step is linear, so the recurrence solves to n log n.\n2. When the pivot is always the smallest element.\n3. Not covered";
		});
		const client = { chat } as unknown as OllamaClient;
		const cards = await generateFlashcards(client, { model: "qwen3.5:9b", numCtx: 32768, temperature: 0.2 }, { course: "c", date: "d", summary, transcript: "**[0:00]** t" });
		expect(chat).toHaveBeenCalledTimes(1);
		expect(chat.mock.calls[0]?.[0]).toMatchObject({ model: "qwen3.5:9b", think: false, options: { temperature: 0.2, num_ctx: 32768 } });
		expect(cards).toEqual([
			{ question: "Why does the merge step make merge sort $n \\log n$?", answer: "The merge step is linear, so the recurrence solves to n log n." },
			{ question: "When does quick sort take quadratic time?", answer: "When the pivot is always the smallest element." },
		]);
	});

	it("sends, for a lecture that fits one call, byte for byte the request it sent before 0.4.0", async () => {
		const chat = vi.fn(async (_req: ChatRequest) => "1. x");
		const client = { chat } as unknown as OllamaClient;
		// The summary cites a late time; it makes no difference while the transcript fits.
		const late = `${summary}\n### Terms and definitions\n- **Heap** — a tree [2:40:00]`;
		await generateFlashcards(client, { model: "qwen3.5:9b", numCtx: 8192, temperature: 0.7 }, { course: "CS101", date: "2026-10-12", summary: late, transcript: " **[0:00]** t\n\n**[0:20]** u ", slideText: "s" });
		const system =
			"You write flashcard answers for a student's own review.\n" +
			"You are given the transcript of a lecture (speech recognition output, so names and terms may be misspelled; use the slide text to correct them), the slide text when available, and numbered review questions.\n" +
			"Answer each question in one or two plain sentences (at most 40 words) using only what the transcript or slides say. Do not add anything that is not in them. Write in sentence case, in the language of the lecture, without markdown, bullets, quotes or timestamps.\n" +
			"If the transcript and slides do not answer a question, answer exactly: Not covered\n" +
			'Output exactly one line per question, in the form "<number>. <answer>", in the same order, and nothing else.';
		const user = "Course: CS101\nDate: 2026-10-12\n\n## Slide text\n\ns\n\n## Transcript\n\n**[0:00]** t\n\n**[0:20]** u\n\n## Questions\n\n1. Why does the merge step make merge sort $n \\log n$?\n2. When does quick sort take quadratic time?\n3. Why can no comparison sort beat n log n?";
		expect(JSON.stringify(chat.mock.calls[0]?.[0])).toBe(
			JSON.stringify({ model: "qwen3.5:9b", messages: [{ role: "system", content: system }, { role: "user", content: user }], options: { num_ctx: 8192, temperature: 0.2 }, keep_alive: "10m", think: false }),
		);
	});

	it("goes on with the conversation the summary was made in, so that the lecture is not read again", async () => {
		const chat = vi.fn(async (_req: ChatRequest) => "1. It is linear.\n2. Not covered\n3. Not covered");
		const client = { chat } as unknown as OllamaClient;
		const conversation: ChatMessage[] = [{ role: "system", content: "You summarize" }, { role: "user", content: "the lecture" }, { role: "assistant", content: summary }];
		const input = { course: "c", date: "d", summary, transcript: `**[0:00]** ${"t".repeat(4 * summary.length)}`, conversation };
		const cards = await generateFlashcards(client, { model: "m", numCtx: 32768, temperature: 0.2 }, input);
		expect(cards).toEqual([{ question: "Why does the merge step make merge sort $n \\log n$?", answer: "It is linear." }]);
		const sent = chat.mock.calls[0]?.[0];
		// Nothing before the new turn may differ, or the server starts from the beginning.
		expect(sent?.messages.slice(0, 3)).toEqual(conversation);
		expect(sent?.messages).toHaveLength(4);
		expect(sent?.messages[3]?.content).toContain("2. When does quick sort take quadratic time?");
		expect(sent).toMatchObject({ think: false, options: { num_ctx: 32768 } });
	});

	it("asks on its own when the student typed notes into the transcript, the window is full or the lecture is short", () => {
		const conversation: ChatMessage[] = [{ role: "user", content: "x".repeat(20000) }, { role: "assistant", content: "y".repeat(1000) }];
		const input = { course: "c", date: "d", summary, transcript: `**[0:00]** ${"t".repeat(5000)}`, conversation };
		expect(buildFlashcardFollowUp(input, ["Q?"], 32768)).not.toBeNull();
		expect(buildFlashcardFollowUp(input, ["Q?"], 6144)).toBeNull();
		expect(buildFlashcardFollowUp({ ...input, transcript: `${input.transcript}\n\n**[0:05]** ✏ on the exam` }, ["Q?"], 32768)).toBeNull();
		expect(buildFlashcardFollowUp({ ...input, conversation: undefined }, ["Q?"], 32768)).toBeNull();
		// A lecture hardly longer than its summary: reading the summary takes as long as reading the lecture.
		expect(buildFlashcardFollowUp({ ...input, transcript: `**[0:00]** ${"t".repeat(2000)}` }, ["Q?"], 32768)).toBeNull();
	});

	it("skips the model when there are no questions or no transcript", async () => {
		const chat = vi.fn(async () => "1. x");
		const client = { chat } as unknown as OllamaClient;
		expect(await generateFlashcards(client, { model: "m", numCtx: 8192, temperature: 0.2 }, { course: "c", date: "d", summary: "### Key points\n- a", transcript: "t" })).toEqual([]);
		expect(await generateFlashcards(client, { model: "m", numCtx: 8192, temperature: 0.2 }, { course: "c", date: "d", summary, transcript: "  " })).toEqual([]);
		expect(chat).not.toHaveBeenCalled();
	});
});
