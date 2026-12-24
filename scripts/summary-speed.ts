// Where the minutes of a summary go on a computer without a graphics card, and what makes it quicker.
// Runs in CI only (.github/workflows/speed.yml): it downloads several GB of models. Each choice gets the
// request the plugin sends, one after the other on the same machine, and Ollama's own timing of loading
// the model, reading the lecture and writing the summary. Next to it what the summary is worth: how many
// of the lecture's technical terms it names, and whether its times are supported by the transcript.
//
//   summary-speed <minutes, or cs, bio, phys, de for one lecture> <model[|option=value...][|flashcards]> [...]
//
import { appendFileSync } from "fs";
import * as os from "os";
import { Readable } from "stream";
import { request } from "http";
import type { TranscriptSegment } from "../src/core/audio/pipeline";
import { LECTURE_SCRIPTS, writtenForm } from "../src/core/bench/scripts";
import { checkSummary } from "../src/core/faithfulness";
import { transcriptToMarkdown } from "../src/core/notes";
import { buildFlashcardFollowUp, buildFlashcardMessages, extractReviewQuestions, pairFlashcards, parseFlashcardAnswers, type FlashcardInput } from "../src/core/flashcards";
import { type ChatMessage, ndjson, OllamaClient } from "../src/core/ollama";
import { judgeNotes } from "../src/core/sectioned";
import { buildSummaryMessages, withTimes } from "../src/core/summarize";
import { DEFAULT_SETTINGS } from "../src/settings";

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

/** A lecture that is not in English: the start of the one on biology, as a lecturer in Germany would give it. */
const GERMAN = {
	terms: ["Dogma", "Boten-RNA", "Transkription", "Translation", "Promotor", "Spleißosom", "Introns", "Exons", "Ribosom", "Codon", "Transfer-RNA", "Anticodon", "Methionin", "stille Mutation", "Missense-Mutation", "Nonsense-Mutation", "Sichelzellanämie", "Hämoglobin", "CRISPR", "Cas9", "PAM", "Off-Target", "Polymerase-Kettenreaktion", "Agarosegel"],
	paragraphs: [
		["Guten Morgen, schön, dass Sie da sind.", "Heute geht es darum, wie eine Zelle ihr Genom abliest, und danach darum, wie wir es verändern können.", "Erinnern Sie sich an das zentrale Dogma.", "DNA wird in Boten-RNA umgeschrieben, und die Boten-RNA wird in Protein übersetzt.", "Francis Crick hat das 1958 formuliert, und bis auf wenige Ausnahmen gilt es noch heute."],
		["Fangen wir mit der Transkription an.", "Die RNA-Polymerase bindet an einen Promotor vor dem Gen, öffnet die Doppelhelix und baut einen RNA-Strang auf, der zum Matrizenstrang komplementär ist.", "Bei Eukaryoten entsteht zuerst eine Vorstufe, die noch bearbeitet werden muss.", "Das Spleißosom entfernt die Introns und verbindet die Exons, an das eine Ende kommt eine Kappe und an das andere ein Poly-A-Schwanz.", "Das menschliche Genom hat ungefähr 3,2 Milliarden Basenpaare, aber nur etwa 1,5 Prozent davon codieren für Proteine, in rund 20.000 Genen."],
		["Die Translation findet am Ribosom statt.", "Das Ribosom liest die Boten-RNA in Dreierschritten.", "Jedes Triplett ist ein Codon, und es gibt 64 Codons für nur 20 Aminosäuren, der genetische Code ist also redundant.", "Transfer-RNA-Moleküle bringen die Aminosäuren, und jedes hat ein Anticodon, das zu seinem Codon passt.", "Die Translation beginnt am Startcodon, das für Methionin steht, und endet an einem von drei Stoppcodons."],
		["Wenn der Code redundant ist, spielt dann eine Mutation an der dritten Stelle eines Codons überhaupt eine Rolle?"],
		["Gute Frage, oft nicht.", "Das nennt man eine stille Mutation, weil die Aminosäure gleich bleibt.", "Eine Missense-Mutation tauscht eine Aminosäure aus, und eine Nonsense-Mutation erzeugt ein vorzeitiges Stoppcodon, was das Protein meistens zerstört.", "Das klassische Beispiel für eine Missense-Mutation ist die Sichelzellanämie.", "Eine einzige Änderung im Beta-Globin-Gen ersetzt Glutaminsäure durch Valin an Position 6, und das Hämoglobin verklumpt, wenn wenig Sauerstoff da ist."],
		["Jetzt zum Bearbeiten.", "CRISPR wurde zuerst als Immunsystem von Bakterien beschrieben.", "2012 haben Jennifer Doudna und Emmanuelle Charpentier gezeigt, dass man die Nuklease Cas9 mit einer Leit-RNA von etwa 20 Nukleotiden programmieren kann.", "Die Leit-RNA findet ihre passende Sequenz im Genom neben einem kurzen Motiv, dem PAM, und Cas9 schneidet beide Stränge.", "Danach repariert die Zelle den Bruch, entweder schnell und ungenau oder genau, dann aber nur mit einer Vorlage und viel seltener.", "Off-Target-Schnitte kommen vor, wenn sich eine andere Stelle nur in ein oder zwei Nukleotiden unterscheidet, deshalb prüfen wir das Ergebnis durch Sequenzieren."],
		["Noch zwei Dinge zum Schluss.", "Im Praktikum am Mittwoch machen Sie eine Polymerase-Kettenreaktion mit 30 Zyklen und einer Annealing-Temperatur von 58 Grad und prüfen das Produkt auf einem Agarosegel.", "Lesen Sie vorher Kapitel 17 und bringen Sie Ihr Laborbuch mit.", "Das Übungsblatt 5 geben Sie bitte bis Freitag um 12 Uhr ab."],
	],
};

/** Lecture scripts read one after the other at 150 words a minute (the benchmark's three, or one of them), and the terms said in them. */
function lecture(which: string): { transcript: string; terms: string[] } {
	const segments: TranscriptSegment[] = [];
	const all = Object.values(LECTURE_SCRIPTS);
	const one = all.find((s) => s.id === which);
	const german = { terms: GERMAN.terms, paragraphs: GERMAN.paragraphs.map((say) => ({ say })) };
	const scripts: { terms: string[]; paragraphs: { say: string[] }[] }[] = which === "de" ? [german] : one ? [one] : all;
	const minutes = which === "de" || one ? 0 : Number(which);
	let at = 0;
	for (let i = 0; i === 0 || at < minutes * 60; i++) {
		for (const paragraph of scripts[i % scripts.length]?.paragraphs ?? []) {
			for (const sentence of paragraph.say.map(writtenForm)) {
				const sec = sentence.split(/\s+/).length / 2.5;
				if (!minutes || at < minutes * 60) segments.push({ start: at, end: at + sec, text: sentence });
				at += sec;
			}
			at += 2;
		}
	}
	const transcript = transcriptToMarkdown(segments);
	const terms = [...new Set(scripts.flatMap((s) => s.terms))].filter((t) => names(transcript, t));
	return { transcript, terms };
}

const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");
const names = (text: string, term: string): boolean => plain(text).includes(plain(term).trim());

/** The two ways to ask for flashcards after a summary: what the server reads for each, and the cards. */
async function flashcards(model: string, options: Record<string, number>, input: FlashcardInput): Promise<string> {
	const questions = extractReviewQuestions(input.summary);
	const out: string[] = [];
	const ways = { "next turn": buildFlashcardFollowUp(input, questions, options.num_ctx ?? 0), "own request": buildFlashcardMessages(input, questions, options.num_ctx ?? 0) };
	for (const [way, messages] of Object.entries(ways)) {
		if (!messages) throw new Error(`no ${way}`);
		const start = Date.now();
		const response = await post("/api/chat", { model, messages, options, keep_alive: "10m", think: false, stream: false });
		const end = JSON.parse(await response.text()) as Record<string, unknown> & { message?: { content?: string } };
		const cards = pairFlashcards(questions, parseFlashcardAnswers(end.message?.content ?? ""));
		note(`| flashcards, ${way}: **${((Date.now() - start) / 1000).toFixed(0)} s**; reading ${(Number(end.prompt_eval_duration ?? 0) / 1e9).toFixed(1)} s for ${String(end.prompt_eval_count)} tokens, ${String(end.prompt_eval_cached_count ?? "?")} of them kept; ${cards.length} of ${questions.length} answered |`);
		out.push(`\n===== flashcards, ${way}\n${cards.map((c) => `${c.question}\n   ${c.answer}`).join("\n")}`);
	}
	return out.join("\n");
}

async function main(): Promise<void> {
	const [minutes = "10", ...choices] = process.argv.slice(2);
	const { transcript, terms } = lecture(minutes);
	const client = new OllamaClient(() => URL, fetch);
	note(`${os.cpus()[0]?.model.trim()}, ${os.cpus().length} logical CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GB, Ollama ${await client.version()}; ${minutes}${Number(minutes) ? " minutes" : ""}, ${transcript.length} characters\n`);
	note("| Model | Load s | Read s | Tokens/s | Write s | Tokens/s | **Whole s** | GB | Characters | Points | Own times | Times | Supported | Terms |");
	note("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
	const texts: string[] = [];
	for (const choice of choices) {
		const [model = "", ...set] = choice.split("|");
		const cards = set.includes("flashcards");
		const options: Record<string, number> = { num_ctx: DEFAULT_SETTINGS.numCtx, temperature: 0.2 };
		for (const s of set.filter((x) => x !== "flashcards")) options[s.split("=")[0] ?? ""] = Number(s.split("=")[1]);
		try {
			await client.pull(model, () => undefined);
			const start = Date.now();
			const body: Record<string, unknown> = { model, messages: buildSummaryMessages({ course: "Algorithms", date: "2026-12-24", transcript, kind: "lecture" }, options.num_ctx ?? 0), options, keep_alive: "10m", think: false, stream: true };
			let response = await post("/api/chat", body);
			if (response.status === 400) {
				delete body.think;
				response = await post("/api/chat", body);
			}
			if (!response.ok || !response.body) throw new Error(`${response.status} ${(await response.text()).slice(0, 300)}`);
			let text = "";
			let end: Record<string, unknown> = {};
			for await (const chunk of ndjson(response.body)) {
				if (chunk.error) throw new Error(JSON.stringify(chunk.error));
				text += ((chunk.message ?? {}) as { content?: string }).content ?? "";
				if (chunk.done) end = chunk;
			}
			const whole = (Date.now() - start) / 1000;
			const sec = (key: string): number => Number(end[key] ?? 0) / 1e9;
			const rate = (count: string, time: string): string => (Number(end[count] ?? 0) / sec(time)).toFixed(1);
			const running = (await (await fetch(`${URL}/api/ps`)).json()) as { models?: { size?: number }[] };
			const body0 = (t: string): string => t.split("### Questions to review")[0] ?? "";
			const own = judgeNotes(body0(text));
			const timed = withTimes(text, transcript);
			const judged = judgeNotes(body0(timed));
			const check = checkSummary(timed, transcript);
			const named = terms.filter((t) => names(text, t)).length;
			note(
				`| \`${choice.replaceAll("|", " ")}\` | ${sec("load_duration").toFixed(0)} | ${sec("prompt_eval_duration").toFixed(0)} | ${rate("prompt_eval_count", "prompt_eval_duration")} | ${sec("eval_duration").toFixed(0)} | ${rate("eval_count", "eval_duration")} | **${whole.toFixed(0)}** | ${((running.models?.[0]?.size ?? 0) / 1e9).toFixed(1)} | ${text.length} | ${judged.items} | ${own.cited} | ${judged.cited} | ${check.supported}/${check.citations} | ${named}/${terms.length} |`,
			);
			texts.push(`\n===== ${choice}\n${timed}`);
			if (cards) texts.push(await flashcards(model, options, { course: "Algorithms", date: "2026-12-24", summary: timed, transcript, conversation: [...(body.messages as ChatMessage[]), { role: "assistant", content: text.trim() }] }));
			// Out of memory, or the next request would find the lecture read already.
			await (await post("/api/generate", { model, keep_alive: 0 })).text();
			await new Promise((r) => setTimeout(r, 3000));
		} catch (err) {
			note(`| \`${choice.replaceAll("|", " ")}\` | failed: ${(err as Error).message.replaceAll("|", "/")} |`);
		}
	}
	console.log(texts.join("\n"));
}

void main();
