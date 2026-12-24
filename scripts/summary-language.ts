// Whether summaries are written in the language of the lecture. Runs in CI only
// (.github/workflows/language.yml): it downloads several GB of models. Each lecture of
// scripts/lectures.ts is summarized by one model, once for each way to ask, and every line of the
// answer is looked at: written in the lecture's language or not, and are the section headings, which
// the plugin finds the summary's parts by, still the ones asked for.
//
//   summary-language <model> <language code,...> <way,...> [most tokens to write]
//
import { appendFileSync } from "fs";
import { Readable } from "stream";
import { request } from "http";
import type { TranscriptSegment } from "../src/core/audio/pipeline";
import { transcriptToMarkdown } from "../src/core/notes";
import type { ChatMessage } from "../src/core/ollama";
import { OllamaClient } from "../src/core/ollama";
import { buildSummaryMessages } from "../src/core/summarize";
import { DEFAULT_SETTINGS } from "../src/settings";
import { type Lecture, LECTURES } from "./lectures";

const URL = "http://localhost:11434";

/** Node's fetch gives up on an answer that takes more than five minutes to begin. */
function post(path: string, body: unknown): Promise<Response> {
	return new Promise((resolve, reject) => {
		const req = request(`${URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" } }, (res) =>
			resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode })),
		);
		req.on("error", reject);
		req.end(JSON.stringify(body));
	});
}

function note(line: string): void {
	console.log(line);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

/** 150 words a minute; four characters a second where words are not set apart. */
function transcriptOf(lecture: Lecture): string {
	const segments: TranscriptSegment[] = [];
	let at = 0;
	for (const paragraph of lecture.paragraphs) {
		for (const text of paragraph) {
			const sec = Math.max(text.split(/\s+/).length / 2.5, /[\u3040-\u30ff\u4e00-\u9fff]/.test(text) ? text.length / 4 : 0);
			segments.push({ start: at, end: at + sec, text });
			at += sec;
		}
		at += 3;
	}
	return transcriptToMarkdown(segments);
}

const ENGLISH = /(?<!\p{L})(?:the|of|is|and|are|was|with|that|which|from|for|by|this|how|what|why|when|between|because)(?!\p{L})/giu;
const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length;

type Way = (input: Parameters<typeof buildSummaryMessages>[0], lecture: Lecture, numCtx: number) => ChatMessage[];
const last = (messages: ChatMessage[], line: string): ChatMessage[] => messages.map((m, i) => (i === messages.length - 1 ? { ...m, content: `${m.content}\n\n${line}` } : m));
const WAYS: Record<string, Way> = {
	/** What the plugin sends. */
	now: (input, _lecture, numCtx) => buildSummaryMessages(input, numCtx),
	/** The setting Summary language, filled in. */
	setting: (input, lecture, numCtx) => buildSummaryMessages({ ...input, language: lecture.language }, numCtx),
	/** Said once more after the transcript, without naming the language. */
	end: (input, _lecture, numCtx) => last(buildSummaryMessages(input, numCtx), "Now write the summary, in the language the transcript above is in. Keep the section headings exactly as given."),
	/** Said once more after the transcript, by name. */
	named: (input, lecture, numCtx) => last(buildSummaryMessages(input, numCtx), `Now write the summary in ${lecture.language}, the language of the transcript above. Keep the section headings exactly as given, in English.`),
};

async function main(): Promise<void> {
	const [model = "", languages = "de", ways = "now", most = ""] = process.argv.slice(2);
	const client = new OllamaClient(() => URL, fetch);
	await client.pull(model, () => undefined);
	const options = { num_ctx: DEFAULT_SETTINGS.numCtx, temperature: 0.2, ...(Number(most) ? { num_predict: Number(most) } : {}) };
	note(`${model}, Ollama ${await client.version()}${Number(most) ? `, the first ${most} tokens` : ""}\n`);
	note("| Language | Asked | Lines in it | in English | Headings as asked | others | Announced | Terms | s |");
	note("|---|---|---|---|---|---|---|---|---|");
	const texts: string[] = [];
	for (const code of languages.split(",")) {
		const lecture = (LECTURES as Record<string, Lecture>)[code];
		if (!lecture) throw new Error(`no lecture in ${code}`);
		const transcript = transcriptOf(lecture);
		for (const way of ways.split(",")) {
			const messages = WAYS[way]?.({ course: "BIO 101", date: "2026-12-24", transcript, kind: "lecture" }, lecture, options.num_ctx);
			if (!messages) throw new Error(`no way ${way}`);
			const start = Date.now();
			const response = await post("/api/chat", { model, messages, options, keep_alive: "10m", think: false, stream: false });
			const text = ((JSON.parse(await response.text()) as { message?: { content?: string } }).message?.content ?? "").trim();
			const lines = text.split("\n").filter((l) => l.trim());
			const headings = lines.filter((l) => /^\s*#{1,6}\s/.test(l)).map((l) => l.replace(/^[\s#]+|[\s:]+$/g, ""));
			const asked = [...(messages[0]?.content ?? "").matchAll(/^### (.+)$/gm)].map((m) => m[1] ?? "");
			const said = lines.filter((l) => !/^\s*#{1,6}\s/.test(l));
			const inIt = said.filter((l) => count(l, lecture.common) > count(l, ENGLISH));
			const english = said.filter((l) => count(l, ENGLISH) > count(l, lecture.common));
			const announcements = /### Announcements and deadlines([\s\S]*?)(?:\n###|$)/.exec(text)?.[1]?.replace(/\[[\d:]+\]/g, "") ?? "";
			const has = lecture.announced.filter((n) => new RegExp(`(?<!\\d)${n}(?!\\d)`).test(announcements)).length;
			const named = lecture.terms.filter((t) => text.toLowerCase().includes(t.toLowerCase())).length;
			note(`| ${code} | ${way} | **${inIt.length}/${said.length}** | ${english.length} | ${headings.filter((h) => asked.includes(h)).length} | ${headings.filter((h) => !asked.includes(h)).join("; ") || "none"} | ${has}/${lecture.announced.length} | ${named}/${lecture.terms.length} | ${((Date.now() - start) / 1000).toFixed(0)} |`);
			texts.push(`\n===== ${code}, ${way}\n${text}`);
		}
	}
	console.log(texts.join("\n"));
}

void main();
