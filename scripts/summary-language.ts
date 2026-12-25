// Whether summaries are written in the language of the lecture. Runs in CI only
// (.github/workflows/language.yml): it downloads several GB of models. The lectures of scripts/lectures.ts
// are summarized by one model with the plugin's own code, and every line is looked at: is it in the
// lecture's language, and are the section headings, which the plugin finds the summary's parts by, still
// the ones asked for.
//
//   summary-language <model> <language code,...> <case,...>
//
import { appendFileSync } from "fs";
import type { TranscriptSegment } from "../src/core/audio/pipeline";
import { deadlineBullets } from "../src/core/deadlines";
import { generateFlashcards } from "../src/core/flashcards";
import { transcriptToMarkdown } from "../src/core/notes";
import { type ChatMessage, OllamaClient } from "../src/core/ollama";
import { judgeNotes } from "../src/core/sectioned";
import { summarizeLectureDetailed, type SummaryInput } from "../src/core/summarize";
import { DEFAULT_SETTINGS } from "../src/settings";
import { SPEECH_LANGUAGES } from "../src/core/whisper/languages";
import { type Lecture, LECTURES } from "./lectures";
import { SHORT_LECTURES } from "./lectures-short";
import { patientFetch } from "./patient-fetch";

interface Case {
	/** How often the lecture is read, one after the other. */
	times?: number;
	/** Or until it is this long. */
	chars?: number;
	numCtx?: number;
	input?: Partial<SummaryInput>;
	/** Without the last paragraph, which has the announcements. */
	noEnd?: boolean;
	cards?: boolean;
	/** The request says nothing about the language but "in the language of the lecture", as before 0.11.2. */
	unnamed?: boolean;
	/** The plugin is not told which language was chosen in the setup, as before 0.11.4. */
	unanswered?: boolean;
	/** Print the last answer as the model wrote it. */
	raw?: boolean;
	english?: boolean;
}

const CASES: Record<string, Case> = {
	plain: { cards: true },
	before: { unnamed: true },
	unanswered: { unanswered: true },
	/** Fifty minutes: the instruction is far from the end of what the model reads. */
	long: { times: 17, cards: true },
	/** Too long for the window: read in parts. */
	parts: { chars: 26000, numCtx: 8192, cards: true, raw: true },
	quiet: { noEnd: true },
	meeting: { input: { kind: "meeting" } },
	english: { input: { extraInstructions: "Write the summary in English." }, english: true },
};

const URL = "http://localhost:11434";

function note(line: string): void {
	console.log(line);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

/** 150 words a minute; four characters a second where words are not set apart. */
function transcriptOf(paragraphs: string[][], times: number): string {
	const segments: TranscriptSegment[] = [];
	let at = 0;
	for (const paragraph of Array.from({ length: times }, () => paragraphs).flat()) {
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
const isHeading = (line: string): boolean => /^\s*#{1,6}\s/.test(line);
const spokenIn = (lines: string[], own: RegExp, other: RegExp): number => lines.filter((l) => count(l, own) > count(l, other)).length;

/** A lecture of either file. What is looked for in the summary of a short one is the lecture's own words. */
function lectureIn(code: string): Lecture {
	const long = (LECTURES as Record<string, Lecture>)[code];
	if (long) return long;
	const paragraphs = SHORT_LECTURES[code];
	const language = SPEECH_LANGUAGES[code.split("-")[0] ?? ""];
	if (!paragraphs || !language) throw new Error(`no lecture in ${code}`);
	const own = new Set(paragraphs.flat().join(" ").toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []);
	return { language, terms: [], common: new RegExp(`(?<![\\p{L}\\p{M}])(?:${[...own].join("|")})(?![\\p{L}\\p{M}])`, "giu"), announced: ["4", "12"], paragraphs };
}

async function main(): Promise<void> {
	const [model = "", languages = "de", cases = "plain"] = process.argv.slice(2);
	let asked = "";
	let answer = "";
	let unnamed = "";
	const client = new OllamaClient(() => URL, patientFetch);
	const chat = client.chat.bind(client);
	client.chat = (request) => {
		const messages: ChatMessage[] = request.messages.map((m) => (unnamed && m.role === "system" ? { ...m, content: m.content.replace(/\nWrite your whole answer in .*$/m, "").replace(`in markdown, in ${unnamed},`, "in markdown, in the language of the lecture,") } : unnamed ? { ...m, content: m.content.replace(/\n\n## Language\n\n.*$/m, "") } : m));
		asked += `${messages[0]?.content ?? ""}\n`;
		return chat({ ...request, messages }).then((text) => (answer = text));
	};
	await client.pull(model, () => undefined);
	note(`${model}, Ollama ${await client.version()}\n`);
	note("| Language | Case | Lines in it | in English | Headings as asked | others | Points with a time | Deadlines found | Announced | Terms | Cards in it | Requests | s |");
	note("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	const texts: string[] = [];
	for (const code of languages.split(",")) {
		const lecture = lectureIn(code);
		for (const name of cases.split(",")) {
			const it = CASES[name];
			if (!it) throw new Error(`no case ${name}`);
			unnamed = it.unnamed ? lecture.language : "";
			asked = "";
			const transcript = transcriptOf(it.noEnd ? lecture.paragraphs.slice(0, -1) : lecture.paragraphs, it.times ?? Math.ceil((it.chars ?? 1) / lecture.paragraphs.flat().join(" ").length));
			const input: SummaryInput = { course: "BIO 101", date: "2026-12-24", transcript, kind: "lecture", spoken: it.unanswered ? undefined : lecture.language, ...it.input };
			const cfg = { model, numCtx: it.numCtx ?? DEFAULT_SETTINGS.numCtx, temperature: 0.2, think: false };
			const start = Date.now();
			try {
				const { text, calls, conversation } = await summarizeLectureDetailed(client, cfg, input);
				const sec = (Date.now() - start) / 1000;
				const headingsAsked = new Set([...asked.matchAll(/^### (.+)$/gm)].map((m) => m[1] ?? ""));
				const lines = text.split("\n").filter((l) => l.trim());
				const headings = lines.filter(isHeading).map((l) => l.replace(/^[\s#]+|[\s:]+$/g, ""));
				const said = lines.filter((l) => !isHeading(l));
				const [own, other] = it.english ? [ENGLISH, lecture.common] : [lecture.common, ENGLISH];
				const points = judgeNotes(text.split("### Questions to review")[0] ?? "");
				const deadlines = deadlineBullets(text);
				const found = lecture.announced.filter((n) => deadlines.some((d) => new RegExp(`(?<!\\d)${n}(?!\\d)`).test(d.replace(/\[[\d:]+\]/g, "")))).length;
				const terms = lecture.terms.filter((t) => text.toLowerCase().includes(t.toLowerCase())).length;
				const written = answer;
				const cards = it.cards ? await generateFlashcards(client, cfg, { course: input.course, date: input.date, summary: text, transcript, conversation }) : [];
				note(
					`| ${code} | ${name} | **${spokenIn(said, own, other)}/${said.length}** | ${it.english ? "–" : spokenIn(said, ENGLISH, lecture.common)} | ${headings.filter((h) => headingsAsked.has(h)).length} | ${headings.filter((h) => !headingsAsked.has(h)).join("; ") || "none"} | ${points.cited}/${points.items} | ${deadlines.length} | ${found}/${lecture.announced.length} | ${terms}/${lecture.terms.length} | ${it.cards ? `${spokenIn(cards.map((c) => c.answer), own, other)}/${cards.length}` : "–"} | ${calls} | ${sec.toFixed(0)} |`,
				);
				if (it.raw) texts.push(`\n--- the last answer of ${code}, ${name}\n${written}`);
				texts.push(`\n===== ${code}, ${name}\n${text}${cards.length ? `\n--- cards\n${cards.map((c) => `${c.question}::${c.answer}`).join("\n")}` : ""}${answer === written ? "" : `\n--- the answer they were read from\n${answer}`}`);
			} catch (err) {
				note(`| ${code} | ${name} | failed: ${(err as Error).message.replaceAll("|", "/").slice(0, 200)} |`);
			}
		}
	}
	console.log(texts.join("\n"));
}

void main();
