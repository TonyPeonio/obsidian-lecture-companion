// Long-lecture summary check against a real chat model. Builds a transcript of about two and a
// half hours from the transcription benchmark's own per-chunk transcripts (by default the first
// third is the cs lecture, the second bio, the last phys; each topic's recordings follow one
// another, again from the first when they run out, with the timestamps shifted so they keep
// rising), runs the plugin's sectioned summary with the plugin's own request code, and measures
// with the citation checker (src/core/faithfulness.ts) how many citations are supported, how
// many point into each third of the lecture and into the stretch the old single call never
// read, how many calls and how many seconds it took. Then runs that old single call, which cuts
// the transcript to the context budget, for comparison. Synthetic speech, repeated lectures:
// the numbers compare the two ways of summarizing, they are not real-lecture quality.
//
//   npm run bench:summary                      # qwen3.5:9b at 32768 tokens on http://localhost:11434
//   npm run bench:summary -- --layout=cs:2,bio:2,phys:1 --tag=lc-summary-tail   # phys only in the last fifth, after the old cut
//   npm run bench:summary -- --minutes=150 --model=qwen3.5:9b --ctx=32768 --no-baseline
//   npm run bench:summary -- --dry             # build the transcript and print the plan, no model
//   (uses the GPU: on the shared desktop run it through gpu-run.sh)
//
// Writes bench/<version>-<tag>.md and .json; the transcript, the notes on each part and both
// summaries go to .bench-cache/summary-long/<tag>/.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import * as path from "path";
import type { TranscriptSegment } from "../src/core/audio/pipeline";
import { checkSummary } from "../src/core/faithfulness";
import { formatTimestamp, transcriptToMarkdown } from "../src/core/notes";
import { OllamaClient, type ChatClient, type ChatRequest } from "../src/core/ollama";
import { hasCitation, termKey, timeRange } from "../src/core/sectioned";
import { buildSummaryMessages, fitToContext, planSummary, progressLabel, stripThinkTags, summarizeLectureDetailed, type SummaryInput } from "../src/core/summarize";

const args = new Map(process.argv.slice(2).map((a) => {
	const m = /^--([\w-]+)(?:=(.*))?$/.exec(a);
	return [m?.[1] ?? a, m?.[2] ?? "true"] as const;
}));
const minutes = Number(args.get("minutes") ?? 150);
const model = args.get("model") ?? "qwen3.5:9b";
const numCtx = Number(args.get("ctx") ?? 32768);
const url = args.get("url") ?? "http://localhost:11434";
const tag = args.get("tag") ?? "lc-summary-long";
const runs = args.get("runs") ?? ".bench-cache/runs/0.3.3-after-join/large-v3-turbo_gpu_4-20s_pause700_no-glossary";
/** Topics in lecture order with the share of the lecture each gets: `cs:1,bio:1,phys:1` is a third each. */
const layout = (args.get("layout") ?? "cs:1,bio:1,phys:1").split(",").map((s) => ({ topic: s.split(":")[0] ?? "", weight: Number(s.split(":")[1] ?? 1) }));

/** `[12.3-20.0 pause 0.28s] text` lines of one benchmark transcript. */
function chunksOf(file: string): TranscriptSegment[] {
	const out: TranscriptSegment[] = [];
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const m = /^\[(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?) [^\]]*\] (.+)$/.exec(line);
		if (m) out.push({ start: Number(m[1]), end: Number(m[2]), text: (m[3] ?? "").trim() });
	}
	return out;
}

/** Each topic's stretch is filled with that topic's recordings in name order, again from the first when they run out. */
function buildTranscript(): { markdown: string; seconds: number; recordings: number; spans: string[] } {
	const total = layout.reduce((n, l) => n + l.weight, 0);
	const segments: TranscriptSegment[] = [];
	const spans: string[] = [];
	let recordings = 0;
	let from = 0;
	for (const { topic, weight } of layout) {
		const to = from + (minutes * 60 * weight) / total;
		const files = readdirSync(runs).filter((f) => f.startsWith(`${topic}-`) && f.endsWith(".txt")).sort();
		if (files.length === 0) throw new Error(`no ${topic}-*.txt in ${runs}`);
		let offset = from;
		let empty = 0;
		for (let i = 0; offset < to - 30 && empty < files.length; i++) {
			const chunks = chunksOf(path.join(runs, files[i % files.length] ?? ""));
			let end = offset;
			for (const c of chunks) {
				if (offset + c.end > to) break;
				segments.push({ start: offset + c.start, end: offset + c.end, text: c.text });
				end = offset + c.end;
			}
			// A recording with no text (the one too quiet to transcribe) is skipped.
			empty = end === offset ? empty + 1 : 0;
			if (end === offset) continue;
			recordings++;
			offset = end + 3; // a pause between recordings, so the next one starts a new paragraph
		}
		spans.push(`${topic} ${formatTimestamp(from)} to ${formatTimestamp(to)}`);
		from = to;
	}
	return { markdown: transcriptToMarkdown(segments), seconds: segments[segments.length - 1]?.end ?? 0, recordings, spans };
}

interface Count {
	citations: number;
	supported: number;
}

interface Measured extends Count {
	supportedPct: number | null;
	/** Citations (and supported ones) that point into the first, second and last third of the lecture. */
	thirds: Count[];
	/** Citations that point past the last paragraph the old single call reads. */
	afterCut: Count;
	lastCited: string;
	unsupported: string[];
}

const frac = (c: Count): string => `${c.supported}/${c.citations}`;

function measure(text: string, transcript: string, seconds: number, cutSec: number): Measured {
	const check = checkSummary(text, transcript);
	const count = (keep: (sec: number) => boolean): Count => {
		const some = check.results.filter((r) => keep(r.citation.sec));
		return { citations: some.length, supported: some.filter((r) => r.supported).length };
	};
	return {
		citations: check.citations,
		supported: check.supported,
		supportedPct: check.precision === null ? null : Math.round(check.precision * 1000) / 10,
		thirds: [0, 1, 2].map((k) => count((sec) => Math.min(2, Math.floor(sec / (seconds / 3))) === k)),
		afterCut: count((sec) => sec > cutSec),
		lastCited: formatTimestamp(Math.max(0, ...check.results.map((r) => r.citation.sec))),
		unsupported: check.results.filter((r) => !r.supported).map((r) => `${r.citation.raw} ${r.verdict}: ${r.citation.sentence.slice(0, 100)}`),
	};
}

interface Shape {
	/** Bullets of the summary outside the review questions and the "left out" note. */
	bullets: number;
	withTimestamp: number;
	withoutTimestamp: number;
	/** Different terms under "Terms and definitions" (case, emphasis and punctuation ignored), and how many of them have more than one bullet. */
	terms: number;
	termsTwice: number;
	/** The longest stretch of the lecture between two cited times that follow one another. */
	longestGap: string;
}

/** What the citation counts do not show: bullets that cite nothing, terms defined more than once, a stretch nobody cites. */
function shapeOf(text: string, transcript: string): Shape {
	let section = "";
	let bullets = 0;
	let cited = 0;
	const terms = new Map<string, number>();
	for (const line of text.split("\n")) {
		const heading = /^\s*#{1,6}\s+(.*?)\s*$/.exec(line);
		if (heading) {
			section = heading[1] ?? "";
			continue;
		}
		if (section === "Questions to review" || section === "Left out of this summary") continue;
		if (!/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) continue;
		bullets++;
		if (hasCitation(line)) cited++;
		const term = section === "Terms and definitions" ? termKey(line) : null;
		if (term) terms.set(term, (terms.get(term) ?? 0) + 1);
	}
	const times = [...new Set(checkSummary(text, transcript).results.map((r) => r.citation.sec))].sort((a, b) => a - b);
	let gap = { from: 0, to: 0 };
	for (let i = 1; i < times.length; i++) {
		const [a, b] = [times[i - 1] ?? 0, times[i] ?? 0];
		if (b - a > gap.to - gap.from) gap = { from: a, to: b };
	}
	return { bullets, withTimestamp: cited, withoutTimestamp: bullets - cited, terms: terms.size, termsTwice: [...terms.values()].filter((n) => n > 1).length, longestGap: `${formatTimestamp(gap.from)} to ${formatTimestamp(gap.to)}` };
}

const shapeLine = (s: Shape): string => `${s.bullets} bullets outside the review questions, ${s.withTimestamp} with a timestamp and ${s.withoutTimestamp} without; ${s.terms} terms, ${s.termsTwice} defined more than once; longest stretch between two cited times ${s.longestGap}`;

/** `--remeasure=bench/a.json,bench/b.json`: the shape of summaries already saved, no model. */
function remeasure(files: string[]): void {
	for (const file of files) {
		const saved = JSON.parse(readFileSync(file, "utf8")) as { tag: string; summary: string };
		const transcript = readFileSync(path.join(".bench-cache", "summary-long", saved.tag, "transcript.md"), "utf8");
		console.log(`${file}: ${shapeLine(shapeOf(saved.summary, transcript))}`);
	}
}

async function main(): Promise<void> {
	if (args.has("remeasure")) {
		remeasure((args.get("remeasure") ?? "").split(","));
		return;
	}
	const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
	const built = buildTranscript();
	const transcript = built.markdown;
	const input: SummaryInput = { course: "Benchmark lecture", date: new Date().toISOString().slice(0, 10), transcript };
	const cfg = { model, numCtx, temperature: 0.2, think: false };
	const plan = planSummary(input, numCtx);
	// Where the old single call stops reading: the start of the last paragraph that fits its budget.
	const fitted = fitToContext(input, numCtx);
	const cutSec = fitted.truncated ? (timeRange(fitted.transcript).toSec ?? 0) : built.seconds;
	const cutChars = transcript.length - Math.min(transcript.length, plan.budgetChars);
	console.log(`transcript: ${formatTimestamp(built.seconds)}, ${transcript.length} characters, ${built.recordings} recordings (${built.spans.join("; ")}); budget ${plan.budgetChars} characters per call; ${plan.mode}, ${plan.parts.map((p) => `${formatTimestamp(p.fromSec ?? 0)} to ${formatTimestamp(p.toSec ?? 0)}`).join(" | ")}; a single call would stop at ${formatTimestamp(cutSec)}`);
	if (args.has("dry")) return; // the transcript and the plan only, no model
	const ollama = new OllamaClient(() => url, fetch);
	if (!(await ollama.listModels()).some((m) => m.name === model)) throw new Error(`model ${model} is not installed on ${url}`);
	const calls: { seconds: number; promptChars: number; replyChars: number }[] = [];
	const client: ChatClient = {
		baseUrl: ollama.baseUrl,
		version: () => ollama.version(),
		listModels: () => ollama.listModels(),
		chat: async (req: ChatRequest) => {
			const t0 = Date.now();
			const reply = await ollama.chat(req);
			calls.push({ seconds: Math.round((Date.now() - t0) / 100) / 10, promptChars: req.messages.reduce((n, m) => n + m.content.length, 0), replyChars: reply.length });
			return reply;
		},
	};
	const out = path.join(".bench-cache", "summary-long", tag);
	mkdirSync(out, { recursive: true });
	writeFileSync(path.join(out, "transcript.md"), transcript);

	const t0 = Date.now();
	const result = await summarizeLectureDetailed(client, cfg, input, undefined, undefined, (p) => console.log(progressLabel(p)));
	const sectionedSec = Math.round((Date.now() - t0) / 100) / 10;
	const sectionedCalls = calls.splice(0);
	writeFileSync(path.join(out, "sectioned.md"), result.text);
	result.partNotes.forEach((n, i) => writeFileSync(path.join(out, `part-${i + 1}.md`), n));
	const shape = shapeOf(result.text, transcript);
	const sectioned = { calls: result.calls, parts: result.parts, askedAgain: result.askedAgain, seconds: sectionedSec, perCall: sectionedCalls, omissions: result.omissions, shape, ...measure(result.text, transcript, built.seconds, cutSec) };
	// What the notes on the parts cite, before the merge: shows whether a loss comes from the parts or from the merge.
	const notes = measure(result.partNotes.join("\n"), transcript, built.seconds, cutSec);
	console.log(`sectioned: ${sectioned.calls} calls, ${sectioned.seconds} s, ${frac(sectioned)} citations supported, by third ${sectioned.thirds.map(frac).join(" ")}, after ${formatTimestamp(cutSec)} ${frac(sectioned.afterCut)}; ${shapeLine(shape)}; parts asked a second time: ${result.askedAgain.join(", ") || "none"}`);

	let single: (Measured & { calls: number; seconds: number; text: string }) | null = null;
	if (!args.has("no-baseline")) {
		const t1 = Date.now();
		const text = stripThinkTags(await client.chat({ model, messages: buildSummaryMessages(input, numCtx), options: { num_ctx: numCtx, temperature: 0.2 }, keep_alive: "10m", think: false })).trim();
		writeFileSync(path.join(out, "single-cut.md"), text);
		single = { calls: 1, seconds: Math.round((Date.now() - t1) / 100) / 10, text, ...measure(text, transcript, built.seconds, cutSec) };
		console.log(`single call, transcript cut at ${formatTimestamp(cutSec)}: ${single.seconds} s, ${frac(single)} citations supported, by third ${single.thirds.map(frac).join(" ")}, after the cut ${frac(single.afterCut)}`);
	}

	const report = {
		version, tag, model, numCtx, url, runs,
		transcript: { duration: formatTimestamp(built.seconds), seconds: Math.round(built.seconds), chars: transcript.length, recordings: built.recordings, layout: built.spans, budgetChars: plan.budgetChars, singleCallReadsUntil: formatTimestamp(cutSec), singleCallCutChars: cutChars },
		parts: plan.parts.map((p) => ({ from: formatTimestamp(p.fromSec ?? 0), to: formatTimestamp(p.toSec ?? 0), chars: p.text.length })),
		sectioned, partNotes: notes, single: single && { ...single, text: undefined }, summary: result.text, singleSummary: single?.text ?? null,
	};
	writeFileSync(path.join("bench", `${version}-${tag}.json`), `${JSON.stringify(report, null, "\t")}\n`);
	const row = (name: string, m: Measured & { calls: number; seconds: number }): string => `| ${name} | ${m.calls} | ${m.seconds} | ${frac(m)} (${m.supportedPct ?? "–"}%) | ${m.thirds.map(frac).join(" | ")} | ${frac(m.afterCut)} | ${m.lastCited} |`;
	const md = [
		`# Long-lecture summary, ${version} (${tag})`,
		"",
		`Transcript: ${report.transcript.duration} (${transcript.length} characters) built from ${built.recordings} benchmark recordings in \`${runs}\`: ${built.spans.join("; ")}. Model ${model}, context ${numCtx} tokens, budget ${plan.budgetChars} characters per call. Synthetic speech and repeated lectures: for comparing the two ways of summarizing, not real-lecture quality.`,
		"",
		`Parts: ${report.parts.map((p, i) => `${i + 1}: ${p.from} to ${p.to} (${p.chars} characters)`).join("; ")}. The old single call reads until ${formatTimestamp(cutSec)} and leaves ${cutChars} characters unread.`,
		"",
		`Each cell is supported/all citations (supported: a transcript paragraph within 20 s of the cited time shares a content word with the bullet).`,
		"",
		`| | calls | seconds | citations | first third | second third | last third | after ${formatTimestamp(cutSec)} | last time cited |`,
		"|---|---|---|---|---|---|---|---|---|",
		row("sectioned summary", sectioned),
		...(single ? [row("single call (old path)", single)] : []),
		"",
		`Seconds per call (sectioned): ${sectionedCalls.map((c) => `${c.seconds} s for ${c.promptChars} characters in, ${c.replyChars} out`).join("; ")}.`,
		`Notes on the parts before the merge: ${frac(notes)} citations supported; by third ${notes.thirds.map(frac).join(", ")}; after ${formatTimestamp(cutSec)} ${frac(notes.afterCut)}.`,
		`Sectioned summary: ${shapeLine(shape)}. Parts whose notes were asked for a second time (too few timestamps in the first answer): ${result.askedAgain.join(", ") || "none"}.`,
		`Left out, as written under the summary: ${result.omissions.length ? result.omissions.join(" ") : "nothing"}.`,
		...(sectioned.unsupported.length ? ["", "Unsupported citations (sectioned):", ...sectioned.unsupported.map((u) => `- ${u}`)] : []),
		...(single?.unsupported.length ? ["", "Unsupported citations (single call):", ...single.unsupported.map((u) => `- ${u}`)] : []),
		"",
		"## Sectioned summary",
		"",
		result.text,
		...(single ? ["", "## Single call (old path)", "", single.text] : []),
		"",
	].join("\n");
	writeFileSync(path.join("bench", `${version}-${tag}.md`), md);
	console.log(`wrote bench/${version}-${tag}.md and .json`);
}

main().catch((err: Error) => {
	console.error(err.message);
	process.exit(1);
});
