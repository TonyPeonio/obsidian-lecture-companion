// Sets whisper.cpp up on a clean computer the way the plugin does, with the plugin's own code and
// real downloads, and measures whether the models it recommends keep up. Runs in CI only
// (.github/workflows/setup.yml): it installs programs. scripts/e2e.ts then transcribes with the result.
//
//   setup-check install             installs whisper.cpp as the setup does on this system, finds it, runs it
//   setup-check runtime             after Microsoft's runtime was taken away: the plugin must say so
//   setup-check model <id>          downloads a model
//   setup-check doubt <id> [...]    whether Whisper's doubt about faint sound is about that sound
//   setup-check speed <id> [...]    downloads each model and times the fixture with it
//
import { spawnSync } from "child_process";
import { appendFileSync, mkdirSync, readFileSync } from "fs";
import * as os from "os";
import * as path from "path";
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

async function main(): Promise<void> {
	const [what, ...rest] = process.argv.slice(2);
	if (what === "install") await install();
	else if (what === "model" && rest[0]) setEnv("WHISPER_MODEL", await model(rest[0]));
	else if (what === "runtime") await runtime();
	else if (what === "doubt" && rest.length > 0) await doubt(rest);
	else if (what === "speed" && rest.length > 0) await speed(rest);
	else fail("say what to do: install, model <id> or speed <id> ...");
	process.exit(0);
}

main().catch((err: Error) => fail(err.stack ?? err.message));
