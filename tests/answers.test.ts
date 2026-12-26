// What a model sends back, and what the note, the cards and the TODO list make of it.
import { describe, expect, it } from "vitest";
import { toAnkiMath, toDollars } from "../src/core/maths";
import { stripThinkTags, summarizeLectureDetailed, tidyAnswer } from "../src/core/summarize";
import { charsPerToken, contextBudgetChars, partTargetChars, PART_TARGET_CHARS } from "../src/core/sectioned";
import { deadlineBullets } from "../src/core/deadlines";
import { ankiFile } from "../src/core/anki";
import { OllamaClient, type ChatClient, type ChatRequest } from "../src/core/ollama";
import { OpenAiClient } from "../src/core/openai";

describe("formulas in the note", () => {
	it.each([
		["The norm \\( \\|x\\| \\) is zero.", "The norm $\\|x\\|$ is zero."],
		["- Merge sort takes \\(O(n \\log n)\\) and \\(n\\) steps.", "- Merge sort takes $O(n \\log n)$ and $n$ steps."],
		["\\[ E = mc^2 \\]", "$$E = mc^2$$"],
		["So\n\\[\na = b \\\\[4pt]\nc = d\n\\]\nholds.", "So\n$$a = b \\\\[4pt]\nc = d$$\nholds."],
		["$x$ and $$y = 1$$ stay.", "$x$ and $$y = 1$$ stay."],
	])("%s", (written, shown) => {
		expect(toDollars(written)).toBe(shown);
	});
	it.each(["See \\[1\\] and \\[ \\] here.", "A remark \\(see the slides\\) stays.", "`\\(x\\)` in code", "```\n\\[ a = b \\]\n```", "\\[ a = b\n\n and far below \\]", "[12:03] no brackets at all"])("%s is left as it is", (text) => {
		expect(toDollars(text)).toBe(text);
	});
});

describe("formulas for Anki", () => {
	it.each([
		["What is $x^2$?", "What is \\(x^2\\)?"],
		["$a$, $b$ and $c$.", "\\(a\\), \\(b\\) and \\(c\\)."],
		["$$\\int_0^1 x\\,dx$$", "\\[\\int_0^1 x\\,dx\\]"],
	])("%s", (note, card) => {
		expect(toAnkiMath(note)).toBe(card);
	});
	it.each(["It costs $5 and $10.", "From $5 to $10", "A \\$ sign", "`$x$` in code"])("%s is left as it is", (text) => {
		expect(toAnkiMath(text)).toBe(text);
	});
	it("reach the file for Anki", () => {
		expect(ankiFile("Calculus", [{ question: "What is $f'(x)$?", answer: "The slope, $\\lim_{h\\to 0}$", date: "2026-03-02" }])).toContain("What is \\(f'(x)\\)?\tThe slope, \\(\\lim_{h\\to 0}\\)\t");
	});
});

describe("what is no part of the answer", () => {
	it("reasoning, with and without its opening tag", () => {
		expect(stripThinkTags("<think>Hm.</think>\n### In one sentence\nSorting.")).toBe("### In one sentence\nSorting.");
		expect(stripThinkTags("Okay, the user wants a summary.\n</think>\n\n### In one sentence\nSorting.")).toBe("### In one sentence\nSorting.");
		// Cut off while it was still thinking: there is no answer.
		expect(stripThinkTags("<think>The lecture begins with")).toBe("");
	});
	it("bold type in a heading", () => {
		expect(tidyAnswer("### **Key points**\n- **Heap** is a tree\n## **Terms:**\n**bold** line")).toBe("### Key points\n- **Heap** is a tree\n## Terms\n**bold** line");
	});
});

describe("a deadline that is none", () => {
	const of = (line: string) => deadlineBullets(`### Announcements and deadlines\n- ${line}\n`);
	it.each([
		"No upcoming deadlines were mentioned.",
		"There were no announcements.",
		"There were no announcements or deadlines in this lecture.",
		"No homework, exams, or readings were mentioned.",
		"No specific due dates were given in this lecture.",
	])("%s", (line) => {
		expect(of(line)).toEqual([]);
	});
	it.each(["No homework this week [12:00]", "No lecture on Friday [3:00]", "There is no quiz on Monday, it was moved [4:10]", "No late homework is accepted [5:00]", "The exam has no questions about proofs [6:00]"])("%s is one", (line) => {
		expect(of(line)).toHaveLength(1);
	});
});

describe("the context window in other scripts", () => {
	const zh = "今天我们来看带有负权边的图中的最短路径问题。".repeat(400);
	it("a token is fewer characters where a model knows fewer whole words", () => {
		expect(charsPerToken("")).toBe(3.2);
		expect(charsPerToken("The norm α of a vector is zero. ".repeat(50))).toBe(3.2);
		expect(charsPerToken("Die Größe des Baumes wächst. ".repeat(50))).toBe(3.2);
		expect(charsPerToken(zh)).toBeCloseTo(1.2, 1);
		expect(charsPerToken("Сегодня мы рассмотрим сортировку. ".repeat(50))).toBeLessThan(2.6);
		expect(charsPerToken("วันนี้เราจะมาดูโหนดถัดไป ".repeat(50))).toBeLessThan(1.8);
	});
	it("English keeps the budget it had", () => {
		expect(contextBudgetChars(32768, "The graph has nodes and edges. ".repeat(100))).toBe(contextBudgetChars(32768));
		expect(partTargetChars("The graph has nodes and edges. ".repeat(100))).toBe(PART_TARGET_CHARS);
	});
	it("a long lecture in Chinese is read in parts that fit", async () => {
		const transcript = Array.from({ length: 60 }, (_, i) => `**[${i}:00]** ${zh.slice(0, 700)}`).join("\n\n");
		const sent: number[] = [];
		const client = { chat: async (r: ChatRequest) => (sent.push(r.messages.reduce((n, m) => n + m.content.length, 0)), "### Key points\n- 最短路径 [0:00]") } as unknown as ChatClient;
		const result = await summarizeLectureDetailed(client, { model: "m", numCtx: 16384 } as never, { course: "算法", date: "2026-03-02", transcript, source: "transcript", kind: "lecture" });
		expect(result.parts).toBeGreaterThan(1);
		// The prompt around the transcript is in English: hardly a third of the window.
		for (const chars of sent) expect(chars / 1.2).toBeLessThan(16384 * 1.35);
	});
});

describe("an answer the server cut off", () => {
	const input = { course: "Bio", date: "2026-03-02", transcript: "**[0:00]** Cells have membranes.", source: "transcript" as const, kind: "lecture" as const };
	const stream = (lines: string[]) => new Response(new ReadableStream({ start: (c) => (lines.forEach((l) => c.enqueue(new TextEncoder().encode(l))), c.close()) }));
	it("says so under the summary: Ollama", async () => {
		const answers = (reason: string) => new OllamaClient(() => "http://x", (async () => stream([`${JSON.stringify({ message: { content: "### In one sentence\nCells" } })}\n`, `${JSON.stringify({ done: true, done_reason: reason })}\n`])) as unknown as typeof fetch);
		const cut = await summarizeLectureDetailed(answers("length"), { model: "m", numCtx: 4096 } as never, input);
		expect(cut.omissions.join()).toContain("cut off");
		expect(cut.text).toContain("its end is missing");
		expect((await summarizeLectureDetailed(answers("stop"), { model: "m", numCtx: 4096 } as never, input)).omissions).toEqual([]);
	});
	it("says so under the summary: a service", async () => {
		const answers = (reason: string) => new OpenAiClient(() => "http://x/v1", () => "", (async () => stream([`data: ${JSON.stringify({ choices: [{ delta: { content: "### In one sentence\nCells" }, finish_reason: null }] })}\n\n`, `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`, "data: [DONE]\n\n"])) as unknown as typeof fetch);
		expect((await summarizeLectureDetailed(answers("length"), { model: "m", numCtx: 4096 } as never, input)).text).toContain("its end is missing");
		expect((await summarizeLectureDetailed(answers("stop"), { model: "m", numCtx: 4096 } as never, input)).omissions).toEqual([]);
	});
});
