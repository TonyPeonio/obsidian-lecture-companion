// Sets whisper.cpp up on a clean computer the way the plugin does, with the plugin's own code and
// real downloads, and measures whether the models it recommends keep up. Runs in CI only
// (.github/workflows/setup.yml): it installs programs. scripts/e2e.ts then transcribes with the result.
//
//   setup-check install             installs whisper.cpp as the setup does on this system, finds it, runs it
//   setup-check runtime             after Microsoft's runtime was taken away: the plugin must say so
//   setup-check model <id>          downloads a model
//   setup-check doubt <id> [...]    whether Whisper's doubt about faint sound is about that sound
//   setup-check no-chat             before Ollama is installed: the plugin must not find it
//   setup-check chat [minutes ...]  finds Ollama, downloads the chat model the setup suggests, and summarizes lectures (NUM_CTX: with another window)
//   setup-check speed <id> [...]    downloads each model and times the fixture with it
//
import { spawnSync } from "child_process";
import { appendFileSync, mkdirSync, readFileSync } from "fs";
import { request } from "http";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import type { TranscriptSegment } from "../src/core/audio/pipeline";
import { LECTURE_SCRIPTS, writtenForm } from "../src/core/bench/scripts";
import { checkSummary } from "../src/core/faithfulness";
import { hasOllama } from "../src/core/local-setup";
import { transcriptToMarkdown } from "../src/core/notes";
import { OllamaClient } from "../src/core/ollama";
import { judgeNotes } from "../src/core/sectioned";
import { summarizeLectureDetailed } from "../src/core/summarize";
import { DEFAULT_SETTINGS } from "../src/settings";
import { recommendModels } from "../src/core/hardware";
import { installerArgs, INSTALL_SCRIPT_WINDOWS } from "../src/core/whisper/installer";
import { installHint, locateWhisperServer } from "../src/core/whisper/locate";
import { downloadModel, findModel } from "../src/core/whisper/models";
import type { HttpRequest } from "../src/core/http";
import { encodeWav } from "../src/core/audio/wav";
import { transcribeWav } from "../src/core/whisper/client";
import { runProblem } from "../src/core/whisper/run-check";
import { keepsUp, testClip } from "../src/core/whisper/speed";
import { WhisperServerManager } from "../src/core/whisper/server";
import { cpuCount, defaultThreads, detectGpu, nodeDownloadDeps, nodeLocateDeps, nodeServerDeps, ramGb, runWindowsInstaller, tryRun } from "../src/node/deps";

// A path like a student's: with spaces and an apostrophe.
const PLUGIN_DIR = path.join(os.tmpdir(), "Jane's Obsidian Vault", ".obsidian", "plugins", "lecture-companion");
const MODELS = path.join(PLUGIN_DIR, "models");
const FIXTURE = path.join(__dirname, "..", "tests", "fixtures", "lecture.wav");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function fail(msg: string): never {
	console.error(`FAIL: ${msg}`);
	process.exit(1);
}

function setEnv(name: string, value: string): void {
	console.log(`${name}=${value}`);
	if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `${name}=${value}\n`);
}

function note(line: string): void {
	console.log(line);
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

async function install(): Promise<void> {
	if ((await locateWhisperServer("", nodeLocateDeps())) !== null) fail("whisper.cpp is on this computer already: nothing would be tested");
	const began = Date.now();
	mkdirSync(PLUGIN_DIR, { recursive: true });
	if (process.platform === "win32") {
		await runWindowsInstaller(PLUGIN_DIR, INSTALL_SCRIPT_WINDOWS, (p) => installerArgs(p, "cpu"));
	} else {
		const command = installHint(process.platform, process.arch).command ?? fail("the setup has no command for this system");
		console.log(`$ ${command}`);
		const run = spawnSync("bash", ["-c", command], { stdio: "inherit" });
		if (run.status !== 0) fail(`the install command ended with ${String(run.status)}`);
	}
	// As LocalSetup looks: every few seconds, found twice in a row.
	let binary: string | null = null;
	for (let found = 0; found < 2; ) {
		if (Date.now() - began > 5 * 60_000) fail("whisper-server was not found within five minutes");
		await sleep(2000);
		binary = await locateWhisperServer("", nodeLocateDeps());
		found = binary ? found + 1 : 0;
	}
	note(`- Installed in ${((Date.now() - began) / 1000).toFixed(0)} s: \`${String(binary)}\``);
	const help = await tryRun(String(binary));
	console.log(`--help ended with ${String(help.code)}\n${help.output.slice(0, 600)}`);
	const problem = runProblem(process.platform, help);
	// No code and no error: it had started and was still busy when the plugin stopped waiting for it.
	if (problem || help.error || (help.code !== 0 && help.code !== null)) fail(`whisper-server does not run (${String(help.code)} ${help.error ?? ""}): ${problem?.text ?? "no known reason"}`);
	setEnv("WHISPER_SERVER", String(binary));
}

async function runtime(): Promise<void> {
	// Other programs on GitHub's machines bring the runtime along; a student's PATH does not lead to it.
	process.env.PATH = "C:\\Windows\\System32;C:\\Windows";
	const result = await tryRun(process.env.WHISPER_SERVER || fail("set WHISPER_SERVER"));
	const problem = runProblem(process.platform, result);
	note(`- Without Microsoft's runtime the program ends with ${String(result.code)}; the plugin says: ${problem?.text ?? "nothing"}`);
	if (!problem?.fix) fail("the plugin does not say what is missing");
}

async function model(id: string): Promise<string> {
	const entry = findModel(id) ?? fail(`no model "${id}"`);
	const began = Date.now();
	const file = await downloadModel(MODELS, entry, nodeDownloadDeps());
	console.log(`${id}: downloaded and verified in ${((Date.now() - began) / 1000).toFixed(0)} s`);
	return file;
}

async function speed(ids: string[]): Promise<void> {
	const binary = process.env.WHISPER_SERVER || fail("set WHISPER_SERVER");
	const wav = readFileSync(FIXTURE);
	const seconds = (wav.length - 44) / 32000;
	const gpu = await detectGpu();
	const rec = recommendModels({ platform: process.platform, arch: process.arch, cpuCores: defaultThreads(), logicalCpus: cpuCount(), ramGb: ramGb(), gpu });
	note(`- ${process.platform} ${process.arch}, ${cpuCount()} logical CPUs (${os.cpus()[0]?.model.trim() ?? "?"}), ${ramGb().toFixed(0)} GB, ${defaultThreads()} threads; recommended: ${rec.whisperModel}`);
	for (const id of ids) {
		const modelPath = await model(id);
		const server = new WhisperServerManager(
			{ ...nodeServerDeps(), timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) } },
			() => ({ binary, modelPath, threads: defaultThreads(), language: "en", idleUnloadMs: 0, startupTimeoutMs: 180_000 }),
		);
		const url = await server.ensureRunning();
		/** One request with the plugin's own code: its seconds and what came back. `old`: as sent up to 0.9.1. */
		const time = async (audio: ArrayBuffer, old = false): Promise<{ sec: number; said: string }> => {
			const began = Date.now();
			const result = await transcribeWav(sender(old), url, audio, { language: "en" });
			return { sec: (Date.now() - began) / 1000, said: JSON.stringify(result.segments.map((s) => [s.start, s.end, s.text])) };
		};
		// The setup's own test is a few seconds of noise; the lecture shows whether it tells the truth.
		const first = await time(testClip());
		const test = Math.min(first.sec, (await time(testClip())).sec);
		const audio = new Uint8Array(wav).buffer;
		const { sec: lecture, said } = await time(audio);
		const before = await time(audio, true);
		server.stop();
		note(`- ${id}: with the language list of 0.9.1 ${before.sec.toFixed(1)} s, without ${lecture.toFixed(1)} s; the same text and times: ${before.said === said ? "yes" : "NO"}`);
		if (before.said !== said) console.log(`${before.said}\n${said}`);
		note(`- ${id}: ${lecture.toFixed(1)} s for ${seconds.toFixed(0)} s of speech; the setup's test says ${test.toFixed(1)} s (${keepsUp(test) ? "keeps up" : "too slow for live"})`);
	}
}

/**
 * Whisper's own doubt whether somebody speaks (`noSpeech`), which decides about faint sound. The same
 * sound has to get the same number whatever was sent before it; as asked up to 0.9.1 it does not.
 */
async function doubt(ids: string[]): Promise<void> {
	const binary = process.env.WHISPER_SERVER || fail("set WHISPER_SERVER");
	const wav = readFileSync(FIXTURE);
	const rate = 16000;
	const voice = new Float32Array(6 * rate).map((_, i) => (wav.readInt16LE(44 + i * 2) / 32768) * 0.03);
	let seed = 7;
	let low = 0;
	const fan = new Float32Array(6 * rate).map(() => {
		seed = (seed * 16807) % 2147483647;
		low = low * 0.95 + (seed / 2147483647 - 0.5) * 0.002;
		return low;
	});
	const sounds = { voice: encodeWav(voice, rate), fan: encodeWav(fan, rate) };
	const order = ["voice", "fan", "voice", "fan", "fan", "voice"] as const;
	for (const id of ids) {
		const modelPath = await model(id);
		const server = new WhisperServerManager(
			{ ...nodeServerDeps(), timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) } },
			() => ({ binary, modelPath, threads: defaultThreads(), language: "en", idleUnloadMs: 0, startupTimeoutMs: 180_000 }),
		);
		const url = await server.ensureRunning();
		for (const how of ["as in 0.9.1", "without the language list", "as the plugin asks now"] as const) {
			const seen: Record<string, number[]> = { voice: [], fan: [] };
			const said: string[] = [];
			for (const name of order) {
				const result = await transcribeWav(sender(how === "as in 0.9.1"), url, sounds[name], { language: "en", quiet: how === "as the plugin asks now" });
				const no = Math.max(0, ...result.segments.map((s) => s.noSpeech ?? 0));
				if (result.segments.length > 0) seen[name]?.push(no);
				said.push(`${name} ${result.segments.length > 0 ? no.toFixed(3) : "-"} "${result.text.trim().slice(0, 40)}"`);
			}
			note(`- ${id}, ${how}: ${said.join(" | ")}`);
			if (how !== "as the plugin asks now") continue;
			for (const [name, numbers] of Object.entries(seen)) if (numbers.length > 1 && Math.max(...numbers) - Math.min(...numbers) > 0.02) fail(`${id}: the same ${name} gets different numbers: ${numbers.join(", ")}`);
			if ((seen.voice ?? []).some((n) => n > 0.6)) fail(`${id}: a quiet voice is taken for silence`);
		}
		server.stop();
	}
}

/** Sends as the plugin does; `old`: as up to 0.9.1, when the server also listed the languages' probabilities. */
function sender(old: boolean): HttpRequest {
	return async (req) => {
		let body = req.body as ArrayBuffer;
		if (old) {
			const text = Buffer.from(body).toString("latin1");
			const without = text.replace("no_language_probabilities", "unknown_field_of_0_9_1___");
			if (without === text) fail("the plugin no longer sends the field that is compared here");
			body = new Uint8Array(Buffer.from(without, "latin1")).buffer;
		}
		const res = await fetch(req.url, { method: req.method, body, headers: { "Content-Type": req.contentType ?? "" } });
		return { status: res.status, headers: {}, text: await res.text(), arrayBuffer: new ArrayBuffer(0) };
	};
}

const OLLAMA_URL = "http://localhost:11434";

/** fetch as a browser has it: Node's own gives up on an answer that takes more than five minutes to begin. */
const patientFetch = ((input: string, init: RequestInit = {}) =>
	new Promise<Response>((resolve, reject) => {
		const req = request(input, { method: init.method ?? "GET", headers: init.headers as Record<string, string> }, (res) => {
			resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode }));
		});
		req.on("error", reject);
		if (init.body) req.write(init.body);
		req.end();
	})) as unknown as typeof fetch;

/** The benchmark's lecture scripts read one after the other at 150 words a minute, as the plugin writes a transcript. */
function lecture(minutes: number): string {
	const segments: TranscriptSegment[] = [];
	const scripts = Object.values(LECTURE_SCRIPTS);
	let at = 0;
	for (let i = 0; at < minutes * 60; i++) {
		for (const paragraph of scripts[i % scripts.length]?.paragraphs ?? []) {
			for (const sentence of paragraph.say.map(writtenForm)) {
				const sec = sentence.split(/\s+/).length / 2.5;
				if (at < minutes * 60) segments.push({ start: at, end: at + sec, text: sentence });
				at += sec;
			}
			at += 2;
		}
	}
	return transcriptToMarkdown(segments);
}

async function noChat(): Promise<void> {
	if (await hasOllama(nodeLocateDeps())) fail("Ollama is on this computer already: nothing would be tested");
	const said = await new OllamaClient(() => OLLAMA_URL, patientFetch).version().then(() => fail("something answers at Ollama's address"), (err: Error) => err.message);
	note(`- Without Ollama the plugin says: ${said}`);
}

async function chat(lengths: number[]): Promise<void> {
	const client = new OllamaClient(() => OLLAMA_URL, patientFetch);
	const began = Date.now();
	const there = await hasOllama(nodeLocateDeps());
	let version = "";
	while (!version) {
		version = await client.version().catch(() => "");
		if (!version && Date.now() - began > 90_000) fail(`Ollama does not answer 90 s after its installation (found on this computer: ${there ? "yes" : "no"})`);
		if (!version) await sleep(2000);
	}
	note(`- Ollama ${version}: found on this computer: ${there ? "yes" : "NO"}; it answers after ${((Date.now() - began) / 1000).toFixed(0)} s`);
	// The page inside Obsidian asks from this origin; without the header in the answer it may not read it.
	const preflight = await fetch(`${OLLAMA_URL}/api/chat`, { method: "OPTIONS", headers: { Origin: "app://obsidian.md", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
	note(`- Obsidian may ask it directly: ${preflight.headers.get("access-control-allow-origin") ?? "NO"}`);
	const gpu = await detectGpu();
	const rec = recommendModels({ platform: process.platform, arch: process.arch, cpuCores: defaultThreads(), logicalCpus: cpuCount(), ramGb: ramGb(), gpu });
	note(`- ${process.platform} ${process.arch}, ${cpuCount()} logical CPUs, ${ramGb().toFixed(0)} GB; suggested: ${rec.chatModel} (${rec.chatWhy})`);
	const pull = Date.now();
	let steps = 0;
	await client.pull(rec.chatModel, () => steps++);
	const listed = (await client.listModels()).find((m) => m.name === rec.chatModel);
	if (!listed) fail(`${rec.chatModel} was downloaded and is not in the list: ${(await client.listModels()).map((m) => m.name).join(", ")}`);
	note(`- ${rec.chatModel}: ${(listed.size / 1e9).toFixed(1)} GB in ${((Date.now() - pull) / 1000).toFixed(0)} s, ${steps} progress reports`);
	for (const minutes of lengths) {
		const transcript = lecture(minutes);
		const start = Date.now();
		let first = 0;
		const result = await summarizeLectureDetailed(client, { model: rec.chatModel, numCtx: Number(process.env.NUM_CTX) || DEFAULT_SETTINGS.numCtx, temperature: 0.2, think: false }, { course: "Algorithms", date: "2026-12-24", transcript, kind: "lecture" }, () => (first ||= Date.now()));
		const check = checkSummary(result.text, transcript);
		// The review questions have none.
		const judged = judgeNotes(result.text.split("### Questions to review")[0] ?? "");
		const sec = (ms: number): string => (ms / 1000).toFixed(0);
		note(`- A lecture of ${minutes} min (${transcript.length} characters): the first word after ${first ? sec(first - start) : "-"} s, the summary after ${sec(Date.now() - start)} s, ${result.calls} call(s), ${result.text.length} characters, ${judged.cited} of ${judged.items} points have a time, ${check.supported} of ${check.citations} times supported by the transcript`);
		console.log(result.text);
		if (!result.text.trim()) fail("the summary is empty");
		if (judged.cited < judged.items / 2) fail("most points of the summary have no time to click");
	}
}

async function main(): Promise<void> {
	const [what, ...rest] = process.argv.slice(2);
	if (what === "install") await install();
	else if (what === "model" && rest[0]) setEnv("WHISPER_MODEL", await model(rest[0]));
	else if (what === "runtime") await runtime();
	else if (what === "no-chat") await noChat();
	else if (what === "chat") await chat(rest.length > 0 ? rest.map(Number) : [10]);
	else if (what === "doubt" && rest.length > 0) await doubt(rest);
	else if (what === "speed" && rest.length > 0) await speed(rest);
	else fail("say what to do: install, model <id> or speed <id> ...");
	process.exit(0);
}

main().catch((err: Error) => fail(err.stack ?? err.message));
