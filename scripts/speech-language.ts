// What the language chosen in the setup does to a transcript, with real speech. Voices that come with
// macOS read the lectures of scripts/lectures.ts, and Whisper writes them down with the plugin's own code:
// told the right language, told English (the setting until someone changes it), and left to recognize
// the language. Runs in CI only (.github/workflows/speech-language.yml).
//
//   speech-language speak <folder>                           reads the lectures aloud, a file for each paragraph (macOS)
//   speech-language codes                                    whisper-server knows every language the setup offers
//   speech-language hear <folder> <models> <languages> <settings> <seconds>
//                                                            lists with commas; settings: own, en, auto
//
// WHISPER_SERVER: the program, as scripts/setup-check.ts installs it.
import { spawnSync } from "child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { request } from "http";
import * as os from "os";
import * as path from "path";
import { Chunker } from "../src/core/audio/chunker";
import { TranscriptionPipeline } from "../src/core/audio/pipeline";
import { werOfTokens } from "../src/core/bench/wer";
import type { HttpRequest } from "../src/core/http";
import { languageOf } from "../src/core/language";
import { requestPrompt } from "../src/core/vocab";
import { transcribeWav } from "../src/core/whisper/client";
import { SPEECH_LANGUAGES } from "../src/core/whisper/languages";
import { downloadModel, findModel } from "../src/core/whisper/models";
import { WhisperServerManager } from "../src/core/whisper/server";
import { defaultThreads, nodeDownloadDeps, nodeServerDeps } from "../src/node/deps";
import { DEFAULT_SETTINGS } from "../src/settings";
import { LECTURES } from "./lectures";

const RATE = 16000;
/** Voices of macOS, and the locale to look for when one of them is not there. */
const VOICES: Record<string, [string, string]> = {
	de: ["Anna", "de_DE"], es: ["Mónica", "es_ES"], fr: ["Thomas", "fr_FR"], pt: ["Luciana", "pt_BR"],
	it: ["Alice", "it_IT"], pl: ["Zosia", "pl_PL"], zh: ["Tingting", "zh_CN"], ja: ["Kyoko", "ja_JP"],
};

function fail(msg: string): never {
	console.error(`FAIL: ${msg}`);
	process.exit(1);
}

function note(line: string): void {
	console.log(line);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

const lecture = (code: string): { language: string; paragraphs: string[][] } => LECTURES[code as keyof typeof LECTURES] ?? fail(`no lecture in "${code}"`);
const file = (folder: string, code: string, i: number): string => path.join(folder, `${code}-${String(i).padStart(2, "0")}.wav`);

function speak(folder: string): void {
	mkdirSync(folder, { recursive: true });
	const installed = spawnSync("say", ["-v", "?"], { encoding: "utf8" }).stdout.split("\n");
	for (const [code, [name, locale]] of Object.entries(VOICES)) {
		const line = installed.find((l) => l.startsWith(`${name} `) && l.includes(locale)) ?? installed.find((l) => l.includes(locale)) ?? fail(`no voice for ${locale}`);
		const voice = line.slice(0, line.indexOf(locale)).trim();
		lecture(code).paragraphs.forEach((sentences, i) => {
			const text = sentences.join(code === "zh" || code === "ja" ? "" : " ");
			const run = spawnSync("say", ["-v", voice, "-o", file(folder, code, i), "--file-format=WAVE", `--data-format=LEI16@${RATE}`, text], { stdio: "inherit" });
			if (run.status !== 0) fail(`${voice} did not speak`);
		});
		console.log(`${code}: read by ${voice}`);
	}
}

function readWav(name: string): Float32Array {
	const buf = readFileSync(name);
	// `say` writes other chunks before the sound.
	for (let at = 12; at + 8 <= buf.length; at += 8 + buf.readUInt32LE(at + 4) + (buf.readUInt32LE(at + 4) % 2)) {
		if (buf.toString("ascii", at, at + 4) !== "data") continue;
		const samples = Math.floor(Math.min(buf.readUInt32LE(at + 4), buf.length - at - 8) / 2);
		return Float32Array.from({ length: samples }, (_, i) => buf.readInt16LE(at + 8 + i * 2) / 32768);
	}
	return fail(`${name} has no sound in it`);
}

/** The first paragraphs, up to that many seconds, with a pause after each; and what is said in them. */
function sound(folder: string, code: string, seconds: number): { pcm: Float32Array; said: string } {
	const parts: Float32Array[] = [];
	const said: string[] = [];
	let samples = 0;
	for (const [i, sentences] of lecture(code).paragraphs.entries()) {
		const pcm = readWav(file(folder, code, i));
		if (i > 0 && (samples + pcm.length) / RATE > seconds) break;
		parts.push(pcm, new Float32Array(RATE));
		said.push(...sentences);
		samples += pcm.length + RATE;
	}
	const pcm = new Float32Array(samples);
	let at = 0;
	for (const part of parts) {
		pcm.set(part, at);
		at += part.length;
	}
	return { pcm, said: said.join(" ") };
}

/** Words, or letters where a language is written without spaces. */
function tokens(text: string, code: string): string[] {
	const plain = text.normalize("NFKC").toLowerCase();
	return plain.match(code === "zh" || code === "ja" ? /[\p{L}\p{N}]/gu : /[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

const send: HttpRequest = (opts) =>
	new Promise((resolve, reject) => {
		const req = request(opts.url, { method: opts.method ?? "GET", headers: { ...(opts.headers ?? {}), ...(opts.contentType ? { "Content-Type": opts.contentType } : {}) } }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (c: Buffer) => parts.push(c));
			res.on("end", () => {
				const text = Buffer.concat(parts).toString("utf8");
				let json: unknown;
				try {
					json = JSON.parse(text);
				} catch {
					json = undefined;
				}
				resolve({ status: res.statusCode ?? 0, text, json, headers: {}, arrayBuffer: new ArrayBuffer(0) } as unknown as Awaited<ReturnType<HttpRequest>>);
			});
		});
		req.on("error", reject);
		if (opts.body !== undefined) req.write(typeof opts.body === "string" ? opts.body : Buffer.from(opts.body));
		req.end();
	});

async function hear(folder: string, models: string[], languages: string[], settings: string[], seconds: number): Promise<void> {
	const binary = process.env.WHISPER_SERVER || fail("set WHISPER_SERVER");
	note("| Spoken | Model | Setting | Written in | Words wrong | Seconds of sound | Requests | Took (s) |\n|---|---|---|---|---|---|---|---|");
	for (const id of models) {
		const modelPath = await downloadModel(path.join(os.tmpdir(), "models"), findModel(id) ?? fail(`no model "${id}"`), nodeDownloadDeps());
		for (const code of languages) {
			const { pcm, said } = sound(folder, code, seconds);
			for (const setting of settings) {
				const language = setting === "own" ? code : setting;
				const server = new WhisperServerManager(
					{ ...nodeServerDeps(), timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) } },
					() => ({ binary, modelPath, threads: defaultThreads(), language, idleUnloadMs: 0, startupTimeoutMs: 180_000 }),
				);
				const url = await server.ensureRunning();
				const began = Date.now();
				let requests = 0;
				const chunker = new Chunker({ sampleRate: RATE, maxChunkSec: DEFAULT_SETTINGS.chunkSeconds, silenceCutMs: DEFAULT_SETTINGS.silenceCutMs });
				// As in session.ts, on a computer that keeps up: nothing is joined.
				const pipeline = new TranscriptionPipeline(
					(wav, req) => {
						requests++;
						return transcribeWav(send, url, wav, { prompt: requestPrompt([], req), language: language === "auto" ? undefined : language, quiet: req.quiet });
					},
					{ onError: (err) => fail(err.message) },
					{ joinUpToSec: 0 },
				);
				for (let i = 0; i < pcm.length; i += 1600) for (const chunk of chunker.push(pcm.subarray(i, Math.min(pcm.length, i + 1600)))) pipeline.enqueue(chunk);
				const last = chunker.flush();
				if (last) pipeline.enqueue(last);
				await pipeline.drain();
				server.stop();
				const text = pipeline.text();
				const { wer } = werOfTokens(tokens(said, code), tokens(text, code));
				note(`| ${lecture(code).language} | ${id} | ${setting === "own" ? code : setting} | ${languageOf(text) || "unclear"} | ${Math.round(wer * 100)}% | ${Math.round(pcm.length / RATE)} | ${requests} | ${Math.round((Date.now() - began) / 1000)} |`);
				console.log(`===== ${code}, ${id}, ${setting}\n${text}\n`);
			}
		}
	}
}

/** The program looks at the language before it loads the model: with no model it says which of the two it minds. */
function codes(): void {
	const binary = process.env.WHISPER_SERVER || fail("set WHISPER_SERVER");
	const unknown = (code: string): boolean => {
		const run = spawnSync(binary, ["-l", code, "-m", "there-is-no-model.bin", "--port", "18999"], { encoding: "utf8", timeout: 20_000 });
		return /unknown language/i.test(`${run.stdout}${run.stderr}`);
	};
	if (!unknown("xx")) fail("the program does not mind a language that does not exist: nothing is tested");
	const bad = [...Object.keys(SPEECH_LANGUAGES), "auto"].filter(unknown);
	if (bad.length > 0) fail(`whisper-server does not know: ${bad.join(", ")}`);
	note(`- whisper-server knows all ${Object.keys(SPEECH_LANGUAGES).length} languages the setup offers`);
}

const [what, folder = "", models = "", languages = "", settings = "", seconds = "120"] = process.argv.slice(2);
if (what === "speak") speak(folder);
else if (what === "codes") codes();
else if (what === "hear") {
	if (!existsSync(folder)) fail(`no folder "${folder}"`);
	void hear(folder, models.split(","), languages.split(","), settings.split(","), Number(seconds)).then(() => process.exit(0), (err: Error) => fail(err.message));
} else fail("speak, codes or hear");
