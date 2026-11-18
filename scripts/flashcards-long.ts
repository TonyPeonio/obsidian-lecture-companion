// Flashcards after a long lecture, against a real chat model: takes the transcript and the
// sectioned summary a long-summary run saved (.bench-cache/summary-long/<tag>/transcript.md and
// sectioned.md) and makes the cards twice with the plugin's own code: with the one request there
// was before 0.4.0 (the transcript cut to the context budget) and with `generateFlashcards` as
// it is now (the same request, then the questions it left open asked again from the notes of
// the summary). Each question is assigned to the stretch of the lecture whose transcript shares
// the most terms with it (TF-IDF), and the report says how many questions of each stretch got a
// card. It does not check that an answer is right: read the cards in the result file.
//
//   npm run bench:summary -- --tag=sum2-a --no-baseline     # first, to have a summary
//   npm run bench:flashcards -- --from=sum2-a                               # stretches: thirds of the lecture
//   npm run bench:flashcards -- --from=lc-summary-tail-joined --bounds=60,120   # stretches end at these minutes
//   (uses the GPU: on the shared desktop run it through gpu-run.sh)
//
// Writes bench/<version>-flashcards-<tag>.md and .json.
import { readFileSync, writeFileSync } from "fs";
import * as path from "path";
import { buildFlashcardMessages, cardText, extractReviewQuestions, flashcardNotes, generateFlashcards, pairFlashcards, parseFlashcardAnswers, type Flashcard, type FlashcardInput } from "../src/core/flashcards";
import { tfidfSimilarities } from "../src/core/match";
import { formatTimestamp } from "../src/core/notes";
import { OllamaClient, type ChatClient, type ChatRequest } from "../src/core/ollama";
import { timeRange } from "../src/core/sectioned";
import { fitToContext } from "../src/core/summarize";

const args = new Map(process.argv.slice(2).map((a) => {
	const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
	return [m?.[1] ?? a, m?.[2] ?? "true"] as const;
}));
const from = args.get("from") ?? "sum2-a";
const model = args.get("model") ?? "qwen3.5:9b";
const numCtx = Number(args.get("ctx") ?? 32768);
const url = args.get("url") ?? "http://localhost:11434";

interface Call {
	source: "transcript" | "notes";
	questions: number;
	promptChars: number;
	seconds: number;
}

interface Run {
	cards: Flashcard[];
	calls: Call[];
	seconds: number;
	byStretch: number[];
}

async function main(): Promise<void> {
	const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
	const dir = path.join(".bench-cache", "summary-long", from);
	const transcript = readFileSync(path.join(dir, "transcript.md"), "utf8");
	const summary = readFileSync(path.join(dir, "sectioned.md"), "utf8");
	const input: FlashcardInput = { course: "Benchmark lecture", date: new Date().toISOString().slice(0, 10), summary, transcript };
	const questions = extractReviewQuestions(summary);
	if (questions.length === 0) throw new Error(`no review questions in ${dir}/sectioned.md`);
	const paragraphs = transcript.split(/\n\s*\n/).map((p) => ({ text: p, sec: timeRange(p).fromSec ?? 0 }));
	const duration = paragraphs[paragraphs.length - 1]?.sec ?? 0;
	// The stretches the questions are assigned to: thirds of the lecture, or the minutes given.
	const ends = args.has("bounds") ? [...(args.get("bounds") ?? "").split(",").map((m) => Number(m) * 60), Infinity] : [duration / 3, (2 * duration) / 3, Infinity];
	const stretches = ends.map((end, i) => paragraphs.filter((p) => p.sec < end && p.sec >= (ends[i - 1] ?? 0)).map((p) => p.text).join("\n\n"));
	const names = ends.map((end, i) => `${formatTimestamp(ends[i - 1] ?? 0)} to ${formatTimestamp(Math.min(end, duration))}`);
	const stretchOf = questions.map((q) => {
		const scores = tfidfSimilarities(q, stretches);
		return scores.indexOf(Math.max(...scores));
	});
	const perStretch = names.map((n, i) => `${n}: ${stretchOf.filter((s) => s === i).length}`).join("; ");
	const cut = fitToContext({ course: input.course, date: input.date, transcript }, numCtx);
	const readUntil = formatTimestamp(timeRange(cut.transcript).toSec ?? 0);
	const notes = flashcardNotes(input, numCtx) !== null;
	console.log(`${from}: ${questions.length} review questions, by stretch ${perStretch}; the cut transcript is read until ${readUntil} of ${formatTimestamp(duration)}; ${notes ? "the summary's notes cite later times, so open questions go to them" : "the summary cites nothing after the cut, so there is no second call"}`);

	const ollama = new OllamaClient(() => url, fetch);
	const calls: Call[] = [];
	const client: ChatClient = {
		baseUrl: ollama.baseUrl,
		version: () => ollama.version(),
		listModels: () => ollama.listModels(),
		chat: async (req: ChatRequest) => {
			const t0 = Date.now();
			const reply = await ollama.chat(req);
			const user = req.messages[1]?.content ?? "";
			// The questions are the numbered lines after the last "## Questions" heading (the notes have a "### Questions from class" of their own).
			const asked = user.slice(user.lastIndexOf("\n## Questions\n")).split("\n").filter((l) => /^\d+\. /.test(l)).length;
			calls.push({ source: user.includes("\n## Transcript\n") ? "transcript" : "notes", questions: asked, promptChars: req.messages.reduce((n, m) => n + m.content.length, 0), seconds: Math.round((Date.now() - t0) / 100) / 10 });
			return reply;
		},
	};
	const done = (cards: Flashcard[]): Run => {
		const answered = new Set(cards.map((c) => c.question));
		const made = calls.splice(0);
		return { cards, calls: made, seconds: Math.round(made.reduce((n, c) => n + c.seconds, 0) * 10) / 10, byStretch: ends.map((_, i) => questions.filter((q, k) => stretchOf[k] === i && answered.has(cardText(q))).length) };
	};
	const cfg = { model, numCtx, temperature: 0.2, think: false };
	// Before: the one request, as `generateFlashcards` made it until 0.4.0.
	const before = done(pairFlashcards(questions, parseFlashcardAnswers(await client.chat({ model, messages: buildFlashcardMessages(input, questions, numCtx), options: { num_ctx: numCtx, temperature: 0.2 }, keep_alive: "10m", think: false }))));
	const after = done(await generateFlashcards(client, cfg, input));
	const callsOf = (r: Run): string => r.calls.map((c) => `${c.source}, ${c.questions} questions, ${c.promptChars} characters in, ${c.seconds} s`).join("; ");
	const line = (name: string, r: Run): string => `| ${name} | ${r.cards.length} of ${questions.length} | ${r.byStretch.join(" | ")} | ${r.calls.length} | ${r.seconds} |`;
	const md = [
		`# Flashcards after a long lecture, ${version} (${from})`,
		"",
		`Transcript and sectioned summary of the long-summary run \`${from}\` (\`.bench-cache/summary-long/${from}\`): ${formatTimestamp(duration)}, ${transcript.length} characters, ${questions.length} review questions. Model ${model}, context ${numCtx} tokens. The cut transcript is read until ${readUntil}.`,
		"",
		`Questions by the stretch of the lecture whose transcript shares the most terms with them: ${perStretch}. A card is a question the model answered with something other than "Not covered"; whether the answer is right is not checked here. Before and after are two separate samples of the model, so the first call of "after" need not answer what "before" answered.`,
		"",
		`| | cards | ${names.join(" | ")} | calls | seconds |`,
		`|---|---|${names.map(() => "---|").join("")}---|---|`,
		line("one request, transcript cut to the budget (before)", before),
		line("generateFlashcards now (after)", after),
		"",
		`Calls before: ${callsOf(before)}.`,
		`Calls after: ${callsOf(after)}.`,
		"",
		"## Questions",
		"",
		...questions.map((q, i) => `${i + 1}. (${names[stretchOf[i] ?? 0] ?? ""}) ${q}`),
		"",
		"## Cards before",
		"",
		...before.cards.map((c) => `- ${c.question} :: ${c.answer}`),
		"",
		"## Cards after",
		"",
		...after.cards.map((c) => `- ${c.question} :: ${c.answer}`),
		"",
	].join("\n");
	writeFileSync(path.join("bench", `${version}-flashcards-${from}.md`), md);
	writeFileSync(path.join("bench", `${version}-flashcards-${from}.json`), `${JSON.stringify({ version, from, model, numCtx, duration: formatTimestamp(duration), readUntil, stretches: names, questions: questions.map((q, i) => ({ question: q, stretch: names[stretchOf[i] ?? 0] })), before, after }, null, "\t")}\n`);
	console.log(`before: ${before.cards.length} of ${questions.length} cards, by stretch ${before.byStretch.join(" ")}, ${callsOf(before)}`);
	console.log(`after: ${after.cards.length} of ${questions.length} cards, by stretch ${after.byStretch.join(" ")}, ${callsOf(after)}`);
	console.log(`wrote bench/${version}-flashcards-${from}.md and .json`);
}

main().catch((err: Error) => {
	console.error(err.message);
	process.exit(1);
});
