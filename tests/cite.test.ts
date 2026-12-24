import { describe, expect, it } from "vitest";
import { citeFromTranscript } from "../src/core/cite";
import { OllamaClient, type ChatRequest } from "../src/core/ollama";
import { summarizeLectureDetailed } from "../src/core/summarize";

const TRANSCRIPT = [
	"**[0:00]** Welcome back. Today we handle weighted graphs with Dijkstra's algorithm, which keeps a priority queue of vertices ordered by their distance estimate.",
	"**[0:52]** With a binary heap each extraction costs log V, so the running time is E log V. Fibonacci heaps are better on paper only.",
	"**[1:40]** What about negative edges? Then the greedy step is wrong, and you use Bellman-Ford, which relaxes every edge V minus one times.",
	"**[2:31]** Store the graph as an adjacency list, not a matrix. The midterm is on Thursday, October 22, and covers chapter 24.",
].join("\n\n");

describe("times for the points of a summary that has none", () => {
	const cite = (summary: string): string => citeFromTranscript(summary, TRANSCRIPT).text;

	it("takes the paragraph that holds a point's words", () => {
		const summary = ["### In one sentence", "Weighted graphs with Dijkstra's algorithm and a priority queue.", "", "### Key points", "*   **Dijkstra's algorithm** orders the vertices in a priority queue by distance estimate.", "- Negative edges break the greedy step; Bellman-Ford relaxes every edge instead.  ", "", "### Announcements and deadlines", "1. Midterm on Thursday, October 22, on chapter 24."].join("\n");
		expect(cite(summary).split("\n")).toEqual([
			"### In one sentence",
			"Weighted graphs with Dijkstra's algorithm and a priority queue.",
			"",
			"### Key points",
			"*   **Dijkstra's algorithm** orders the vertices in a priority queue by distance estimate. [0:00]",
			"- Negative edges break the greedy step; Bellman-Ford relaxes every edge instead. [1:40]",
			"",
			"### Announcements and deadlines",
			"1. Midterm on Thursday, October 22, on chapter 24. [2:31]",
		]);
	});

	it("finds a defined term that was said, however the model words the definition", () => {
		expect(cite("- **Adjacency list** — Each node keeps references to its direct neighbours, which saves memory where few pairs are connected.")).toMatch(/ \[2:31\]$/);
	});

	it("leaves a point alone that was not said, has a time, is a review question, or is in another language", () => {
		for (const text of [
			"- **Topological sort** — orders the vertices of an acyclic graph.",
			"- Bellman-Ford relaxes every edge. [1:45]",
			"- Bellman-Ford relaxes every edge. [2:10]",
			"- The professor recommends a book on cooking [0:52]",
			"- Bellman-Ford handles negative edges\n  - it relaxes every edge [1:40]",
			"### Questions to review\n1. How often does Bellman-Ford relax every edge?",
			"- Bei negativen Kanten versagt der gierige Schritt.",
		]) expect(citeFromTranscript(text, TRANSCRIPT)).toEqual({ text, added: 0, corrected: 0 });
	});

	it("corrects a time at which nothing of the point was said", () => {
		expect(citeFromTranscript("- Bellman-Ford relaxes every edge [0:00].\n- The midterm covers chapter 24\n  - on a Thursday [0:52]\n- Log V per extraction from the heap [0:52] and negative edges [0:00]", TRANSCRIPT)).toEqual({
			text: "- Bellman-Ford relaxes every edge [1:40].\n- The midterm covers chapter 24\n  - on a Thursday [2:31]\n- Log V per extraction from the heap [0:52] and negative edges [0:00]",
			added: 0,
			corrected: 2,
		});
	});

	it("reads the lines under a point with it, and does not look a person up as a term", () => {
		expect(cite("- **Q:** What about negative edges?\n    - **A:** Use Bellman-Ford.")).toBe("- **Q:** What about negative edges? [1:40]\n    - **A:** Use Bellman-Ford.");
		expect(cite("- [ ] **Thursday** — book a room for the study group and tell the matrix people")).not.toContain("[2:31]");
	});

	it("does nothing without times in the transcript", () => {
		expect(citeFromTranscript("- Bellman-Ford relaxes every edge.", "Bellman-Ford relaxes every edge.").added).toBe(0);
	});

	it("goes into a summary written in one call, also where the model wrote a time in another form", async () => {
		const answer = "```markdown\n### Key points\n- Bellman-Ford relaxes every edge V minus one times.\n- The midterm covers chapter 24 (2:31).\n```";
		const client = { baseUrl: "", version: () => Promise.resolve(""), listModels: () => Promise.resolve([]), chat: (_req: ChatRequest) => Promise.resolve(answer) };
		const input = { course: "Algorithms", date: "2026-10-12", transcript: TRANSCRIPT };
		const written = await summarizeLectureDetailed(client, { model: "small", numCtx: 32768, temperature: 0.2 }, input);
		expect(written.text).toBe("### Key points\n- Bellman-Ford relaxes every edge V minus one times. [1:40]\n- The midterm covers chapter 24 [2:31].");
		expect(written.calls).toBe(1);
		// A student's typed notes have no times to point at.
		expect((await summarizeLectureDetailed(client, { model: "small", numCtx: 32768, temperature: 0.2 }, { ...input, source: "notes" })).text).toContain("V minus one times.\n");
	});
});

describe("downloading a chat model", () => {
	it("passes on a new percent or status, not each of Ollama's thousands of reports", async () => {
		const reports = [{ status: "pulling manifest" }, ...Array.from({ length: 5001 }, (_, i) => ({ status: "pulling abc", total: 5000, completed: i })), { status: "verifying sha256 digest" }, { status: "success" }];
		const client = new OllamaClient(() => "http://localhost:11434", () => Promise.resolve(new Response(reports.map((r) => JSON.stringify(r)).join("\n"))));
		const said: string[] = [];
		await client.pull("small", (status, fraction) => said.push(`${status} ${fraction}`));
		expect(said).toHaveLength(104);
		expect(said.slice(0, 3)).toEqual(["pulling manifest -1", "pulling abc 0", "pulling abc 0.01"]);
		expect(said.slice(-3)).toEqual(["pulling abc 1", "verifying sha256 digest -1", "success -1"]);
	});
});
