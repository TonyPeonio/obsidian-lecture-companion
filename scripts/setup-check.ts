// Sets whisper.cpp up on a clean computer the way the plugin does, with the plugin's own code and
// real downloads, and measures whether the models it recommends keep up. Runs in CI only
// (.github/workflows/setup.yml): it installs programs. scripts/e2e.ts then transcribes with the result.
//
//   setup-check install             installs whisper.cpp as the setup does on this system, finds it, runs it
//   setup-check runtime             after Microsoft's runtime was taken away: the plugin must say so
//   setup-check model <id>          downloads a model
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
	const rec = recommendModels({ platform: process.platform, arch: process.arch, cpuCores: defaultThreads(), ramGb: ramGb(), gpu });
	note(`- ${process.platform} ${process.arch}, ${cpuCount()} logical CPUs (${os.cpus()[0]?.model.trim() ?? "?"}), ${ramGb().toFixed(0)} GB, ${defaultThreads()} threads; recommended: ${rec.whisperModel}`);
	for (const id of ids) {
		const modelPath = await model(id);
		const server = new WhisperServerManager(
			{ ...nodeServerDeps(), timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) } },
			() => ({ binary, modelPath, threads: defaultThreads(), language: "en", idleUnloadMs: 0, startupTimeoutMs: 180_000 }),
		);
		const url = await server.ensureRunning();
		/** The seconds one request takes, sent as the plugin sends it. */
		const time = async (audio: BlobPart): Promise<number> => {
			const form = new FormData();
			form.append("temperature", "0");
			form.append("temperature_inc", "0.2");
			form.append("response_format", "verbose_json");
			form.append("language", "en");
			form.append("file", new Blob([audio], { type: "audio/wav" }), "audio.wav");
			const began = Date.now();
			const res = await fetch(`${url}/inference`, { method: "POST", body: form });
			if (!res.ok) fail(`${id}: HTTP ${String(res.status)}`);
			await res.text();
			return (Date.now() - began) / 1000;
		};
		// The setup's own test is a few seconds of noise; the lecture shows whether it tells the truth.
		const first = await time(testClip());
		const test = Math.min(first, await time(testClip()));
		const lecture = await time(wav);
		server.stop();
		note(`- ${id}: ${lecture.toFixed(1)} s for ${seconds.toFixed(0)} s of speech; the setup's test says ${test.toFixed(1)} s (${keepsUp(test) ? "keeps up" : "too slow for live"})`);
	}
}

async function main(): Promise<void> {
	const [what, ...rest] = process.argv.slice(2);
	if (what === "install") await install();
	else if (what === "model" && rest[0]) setEnv("WHISPER_MODEL", await model(rest[0]));
	else if (what === "runtime") await runtime();
	else if (what === "speed" && rest.length > 0) await speed(rest);
	else fail("say what to do: install, model <id> or speed <id> ...");
	process.exit(0);
}

main().catch((err: Error) => fail(err.stack ?? err.message));
