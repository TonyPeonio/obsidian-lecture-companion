// Transcription benchmark. Drives the plugin's real transcription path under Node (the chunker,
// the pipeline, the glossary prompt, the whisper-server manager and client, exactly as
// src/session.ts wires them) over a synthetic lecture corpus, and reports word error rate,
// technical-term recall, speed, requests, dropped chunks and what happens at chunk boundaries.
// See bench/README.md.
//
//   npm run bench:transcribe -- --tag=baseline
//   npm run bench:transcribe -- --tag=try --device=gpu,cpu --glossary=on,off --max-chunk=20,30 --pause=700 --items=natural
//   npm run bench:transcribe -- --tag=baseline --repeat=3      (how much do identical runs differ?)
//   npm run bench:transcribe -- --print bench/0.3.3-baseline-gpu.json
//   npm run bench:transcribe -- --render bench/0.3.3-baseline-gpu.json   (rewrite the .md from the .json)
//   npm run bench:transcribe -- --list
//
// Anything that reaches whisper uses the GPU (or all CPU cores): run it when the machine is free.
import { execFile, spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { Chunker, DEFAULT_CHUNKER_OPTIONS, type AudioChunk } from "../src/core/audio/chunker";
import { TranscriptionPipeline, type TranscriptSegment } from "../src/core/audio/pipeline";
import { encodeWav } from "../src/core/audio/wav";
import { parseWav } from "../src/core/bench/audio";
import { analyzeBoundaries, cutKindOf, type CutKind, findBrokenWords, quantile, simulateLiveLag } from "../src/core/bench/boundaries";
import { buildItem, CORPUS, type CorpusItem, SAMPLE_RATE, type SynthJob, synthJobs, type Voice, VOICE_NAMES } from "../src/core/bench/corpus";
import { NORMALIZATION_VERSION, normalizeForWer } from "../src/core/bench/normalize";
import { BENCH_SCHEMA, type BenchConfig, type BenchFile, type ConfigResult, type CorpusEntry, type ItemResult, renderMarkdown, summarize } from "../src/core/bench/report";
import { CORPUS_VERSION } from "../src/core/bench/scripts";
import { alignWords, scoreAlignment, termRecall } from "../src/core/bench/wer";
import type { HttpRequest } from "../src/core/http";
import { transcriptToMarkdown } from "../src/core/notes";
import { requestPrompt } from "../src/core/vocab";
import { transcribeWav } from "../src/core/whisper/client";
import { locateWhisperServer } from "../src/core/whisper/locate";
import { parseExtraArgs, WhisperServerManager } from "../src/core/whisper/server";
import { defaultThreads, detectGpu, nodeLocateDeps, nodeServerDeps, ramGb } from "../src/node/deps";

const ROOT = path.join(__dirname, "..");
const DEFAULT_VAULT = "C:\\Users\\TonyPeonio\\ObsidianAgentTestVault";
const REQUEST_TIMEOUT_MS = 15 * 60_000;

function fail(msg: string): never {
	console.error(`FAIL: ${msg}`);
	process.exit(1);
}

// ---------------------------------------------------------------- arguments

interface Options {
	tag: string;
	devices: ("gpu" | "cpu")[];
	glossary: boolean[];
	vad: boolean[];
	maxChunk: number[];
	pause: number[];
	/** Empty: the chunker's own default, and nothing about it in the configuration's name. */
	seekBack: number[];
	/** Up to how many seconds waiting chunks go out as one request, as on a slow computer that is behind; 0 never. Empty: 0, and nothing about it in the name. */
	join: number[];
	minChunk: number;
	promptChars: number;
	/** Only the first terms of each glossary, up to this many words (0: the whole glossary). */
	glossaryWords: number;
	/** Run every configuration this many times, to see how much results vary between identical runs. */
	repeat: number;
	threads: number;
	extraArgs: string[];
	language: string;
	server: string;
	models: string[];
	modelsDirs: string[];
	/** Patterns matched against a recording's id and kind; a recording runs when any matches. */
	items: RegExp[];
	recordings: string;
	cache: string;
	out: string;
	overwrite: boolean;
	writeWavs: boolean;
	list: boolean;
	print: string[];
	/** With --render: write the tables to the .md next to each result file instead of printing them. */
	render: boolean;
}

function parseList<T>(value: string, map: (v: string) => T): T[] {
	return value.split(",").map((v) => v.trim()).filter(Boolean).map(map);
}

function onOff(v: string): boolean {
	if (v === "on" || v === "true" || v === "1") return true;
	if (v === "off" || v === "false" || v === "0") return false;
	fail(`expected on or off, got "${v}"`);
}

function parseArgs(argv: string[]): Options {
	const o: Options = {
		tag: "run", devices: ["gpu"], glossary: [true, false], vad: [false], maxChunk: [20], pause: [700], seekBack: [], join: [], minChunk: 4, promptChars: 200, glossaryWords: 0, repeat: 1,
		threads: defaultThreads(), extraArgs: [], language: "en", server: process.env.WHISPER_SERVER ?? "", models: process.env.WHISPER_MODEL ? [process.env.WHISPER_MODEL] : [],
		modelsDirs: [path.join(DEFAULT_VAULT, ".obsidian", "plugins", "lecture-companion", "models"), path.join(ROOT, "models")],
		items: [], recordings: DEFAULT_VAULT, cache: path.join(ROOT, ".bench-cache"), out: path.join(ROOT, "bench"), overwrite: false, writeWavs: false, list: false, print: [], render: false,
	};
	let printing = false;
	for (const arg of argv) {
		const m = /^--([\w-]+)(?:=(.*))?$/.exec(arg);
		if (!m) {
			if (printing) o.print.push(arg);
			else fail(`unexpected argument ${arg}`);
			continue;
		}
		const key = m[1] ?? "";
		const value = m[2] ?? "";
		const number = (): number => {
			const n = Number(value);
			if (!Number.isFinite(n)) fail(`--${key} needs a number`);
			return n;
		};
		if (key === "print" || key === "render") {
			printing = true;
			o.render = key === "render";
			if (value) o.print.push(value);
		} else if (key === "tag") o.tag = value.replace(/[^\w.-]+/g, "-");
		else if (key === "device") o.devices = parseList(value, (v) => (v === "cpu" ? "cpu" : v === "gpu" ? "gpu" : fail(`--device is gpu or cpu, got ${v}`)));
		else if (key === "glossary") o.glossary = parseList(value, onOff);
		else if (key === "vad") o.vad = parseList(value, onOff);
		else if (key === "max-chunk") o.maxChunk = parseList(value, Number);
		else if (key === "pause") o.pause = parseList(value, Number);
		else if (key === "seek-back") o.seekBack = parseList(value, Number);
		else if (key === "join") o.join = parseList(value, Number);
		else if (key === "min-chunk") o.minChunk = number();
		else if (key === "prompt-chars") o.promptChars = number();
		else if (key === "glossary-words") o.glossaryWords = Math.max(0, Math.floor(number()));
		else if (key === "repeat") o.repeat = Math.max(1, Math.floor(number()));
		else if (key === "threads") o.threads = number();
		else if (key === "extra-args") o.extraArgs = parseExtraArgs(value);
		else if (key === "language") o.language = value;
		else if (key === "server") o.server = value;
		else if (key === "models") o.models = parseList(value, (v) => v);
		else if (key === "models-dir") o.modelsDirs = parseList(value, (v) => v);
		else if (key === "items") o.items = parseList(value, (v) => new RegExp(v, "i"));
		else if (key === "recordings") o.recordings = value;
		else if (key === "no-recordings") o.recordings = "";
		else if (key === "cache") o.cache = path.resolve(value);
		else if (key === "out") o.out = path.resolve(value);
		else if (key === "overwrite") o.overwrite = true;
		else if (key === "write-wavs") o.writeWavs = true;
		else if (key === "list") o.list = true;
		else fail(`unknown option --${key}`);
	}
	if (o.maxChunk.some((n) => !Number.isFinite(n) || n <= 0) || o.pause.some((n) => !Number.isFinite(n) || n <= 0)) fail("--max-chunk and --pause need positive numbers");
	if (o.seekBack.some((n) => !Number.isFinite(n) || n < 0)) fail("--seek-back needs numbers of seconds, 0 or more");
	return o;
}

// ---------------------------------------------------------------- transport

const nodeHttp: HttpRequest = (opts) =>
	new Promise((resolve, reject) => {
		const req = http.request(opts.url, { method: opts.method ?? "GET", headers: { ...(opts.headers ?? {}), ...(opts.contentType ? { "Content-Type": opts.contentType } : {}) } }, (res) => {
			const parts: Buffer[] = [];
			res.on("data", (d: Buffer) => parts.push(d));
			res.on("error", reject);
			res.on("end", () => {
				const body = Buffer.concat(parts);
				const headers: Record<string, string> = {};
				for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") headers[k] = v;
				resolve({ status: res.statusCode ?? 0, headers, text: body.toString("utf8"), arrayBuffer: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer });
			});
		});
		req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`no answer after ${REQUEST_TIMEOUT_MS / 60_000} minutes`)));
		req.on("error", reject);
		if (opts.body !== undefined) req.write(typeof opts.body === "string" ? opts.body : Buffer.from(opts.body));
		req.end();
	});

function run(command: string, args: string[], timeoutMs = 10_000): Promise<string> {
	return new Promise((resolve) => {
		execFile(command, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => resolve(err ? "" : String(stdout)));
	});
}

// ---------------------------------------------------------------- corpus

function sha(text: string | Buffer, algorithm = "sha1"): string {
	return createHash(algorithm).update(text).digest("hex");
}

function utterancePath(cache: string, voiceName: string, job: SynthJob): string {
	return path.join(cache, "tts", `${voiceName.replace(/\W+/g, "")}_r${job.rate}_${sha(job.text).slice(0, 20)}.wav`);
}

/** Maps the corpus voices onto installed ones. With a single installed voice both roles use it. */
function resolveVoices(installed: string[], notes: string[]): Record<Voice, string> {
	const out = { ...VOICE_NAMES };
	const voices = Object.keys(out) as Voice[];
	for (const v of voices) {
		if (installed.includes(out[v])) continue;
		const other = voices.map((k) => VOICE_NAMES[k]).find((n) => installed.includes(n)) ?? installed[0];
		if (!other) fail("No speech synthesis voice is installed (Settings > Time and language > Speech).");
		notes.push(`Voice "${out[v]}" is not installed; "${other}" was used instead, so this corpus differs from the standard one.`);
		out[v] = other;
	}
	return out;
}

/** Synthesises every utterance the items need that is not in the cache yet. Returns the voice mapping used. */
function ensureUtterances(items: CorpusItem[], cache: string, notes: string[]): Record<Voice, string> {
	mkdirSync(path.join(cache, "tts"), { recursive: true });
	const script = path.join(ROOT, "scripts", "bench-synth.ps1");
	const ps = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script];
	const mapFile = path.join(cache, "tts", "voices.json");
	let voices: Record<Voice, string> | undefined;
	if (existsSync(mapFile)) voices = JSON.parse(readFileSync(mapFile, "utf8")) as Record<Voice, string>;
	const missing = (v: Record<Voice, string>): { voice: string; rate: number; text: string; out: string }[] => {
		const jobs = new Map<string, { voice: string; rate: number; text: string; out: string }>();
		for (const item of items) {
			for (const job of synthJobs(item)) {
				const out = utterancePath(cache, v[job.voice], job);
				if (!existsSync(out)) jobs.set(out, { voice: v[job.voice], rate: job.rate, text: job.text, out });
			}
		}
		return [...jobs.values()];
	};
	if (voices && missing(voices).length === 0) return voices;
	if (process.platform !== "win32") fail("The corpus is spoken by Windows' built-in speech synthesiser. Generate it on Windows, then copy the .bench-cache folder here.");
	const listed = spawnSync("powershell.exe", [...ps, "-ListVoices"], { encoding: "utf8", windowsHide: true });
	if (listed.status !== 0) fail(`Could not list speech voices: ${listed.stderr || listed.stdout}`);
	voices = resolveVoices(listed.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), notes);
	const jobs = missing(voices);
	if (jobs.length > 0) {
		console.log(`synthesising ${jobs.length} utterances with Windows speech synthesis…`);
		const jobFile = path.join(cache, "tts", "jobs.json");
		writeFileSync(jobFile, JSON.stringify(jobs), "utf8");
		const r = spawnSync("powershell.exe", [...ps, "-JobFile", jobFile], { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
		if (r.status !== 0) fail(`Speech synthesis failed: ${r.stderr || r.stdout}`);
	}
	writeFileSync(mapFile, JSON.stringify(voices, null, "\t"), "utf8");
	return voices;
}

interface Recording {
	id: string;
	category: string;
	pcm: Float32Array;
	durationSec: number;
	reference?: string;
	terms: string[];
	vocabulary: string[];
}

function loadItem(item: CorpusItem, cache: string, voices: Record<Voice, string>): Recording {
	const built = buildItem(item, (job) => {
		const wav = parseWav(new Uint8Array(readFileSync(utterancePath(cache, voices[job.voice], job))));
		if (wav.sampleRate !== SAMPLE_RATE) fail(`synthesised audio is ${wav.sampleRate} Hz, expected ${SAMPLE_RATE}`);
		return wav.pcm;
	});
	return { id: item.id, category: item.category, pcm: built.pcm, durationSec: built.durationSec, reference: built.reference, terms: built.terms, vocabulary: built.vocabulary };
}

function pcm16(pcm: Float32Array): Buffer {
	return Buffer.from(encodeWav(pcm, SAMPLE_RATE)).subarray(44);
}

/** The user's own recordings (read-only), decoded with ffmpeg when it is on PATH. No reference: timing only. */
async function loadOwnRecordings(dir: string, notes: string[]): Promise<Recording[]> {
	if (!dir || !existsSync(dir)) return [];
	const files: string[] = [];
	const walk = (d: string): void => {
		for (const name of readdirSync(d)) {
			if (name.startsWith(".") || name === "node_modules") continue;
			const full = path.join(d, name);
			const st = statSync(full);
			if (st.isDirectory()) walk(full);
			else if (/\.(webm|wav|m4a|mp3|ogg|opus)$/i.test(name)) files.push(full);
		}
	};
	walk(dir);
	files.sort();
	if (files.length === 0) return [];
	const out: Recording[] = [];
	for (const file of files) {
		const raw = await new Promise<Buffer | null>((resolve) => {
			execFile("ffmpeg", ["-v", "error", "-i", file, "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "-"], { encoding: "buffer", windowsHide: true, maxBuffer: 1024 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : stdout));
		});
		if (!raw) continue;
		const samples = Math.floor(raw.length / 2);
		if (samples < SAMPLE_RATE * 2) continue;
		const pcm = new Float32Array(samples);
		for (let i = 0; i < samples; i++) pcm[i] = raw.readInt16LE(i * 2) / 0x8000;
		out.push({ id: `own-recording-${String(out.length + 1).padStart(2, "0")}`, category: "own recordings", pcm, durationSec: samples / SAMPLE_RATE, terms: [], vocabulary: [] });
	}
	if (out.length === 0) notes.push(`${files.length} recordings were found but none could be decoded (ffmpeg not on PATH?), so they were left out.`);
	else notes.push(`${out.length} of the user's own recordings (${(out.reduce((n, r) => n + r.durationSec, 0) / 60).toFixed(1)} minutes) were run without a reference transcript: timing only.`);
	return out;
}

// ---------------------------------------------------------------- memory

class MemorySampler {
	nodeRssPeakMb = 0;
	serverRssPeakMb: number | null = null;
	gpuUsedPeakMb: number | null = null;
	private timer?: NodeJS.Timeout;
	private busy = false;

	constructor(private getPid: () => number | undefined) {}

	start(): void {
		this.timer = setInterval(() => void this.sample(), 5000);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
	}

	reset(): void {
		this.nodeRssPeakMb = 0;
		this.serverRssPeakMb = null;
		this.gpuUsedPeakMb = null;
	}

	async sample(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			this.nodeRssPeakMb = Math.max(this.nodeRssPeakMb, process.memoryUsage().rss / 1024 / 1024);
			const pid = this.getPid();
			if (pid !== undefined) {
				let mb: number | null = null;
				if (process.platform === "win32") {
					const text = await run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
					const m = /"([\d.,\s]+) K"\s*$/m.exec(text.trim());
					if (m?.[1]) mb = Number(m[1].replace(/\D/g, "")) / 1024;
				} else {
					const text = await run("ps", ["-o", "rss=", "-p", String(pid)]);
					if (text.trim()) mb = Number(text.trim()) / 1024;
				}
				if (mb !== null && Number.isFinite(mb)) this.serverRssPeakMb = Math.max(this.serverRssPeakMb ?? 0, mb);
			}
			const gpu = (await run("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"])).split(/\r?\n/)[0]?.trim();
			if (gpu && Number.isFinite(Number(gpu))) this.gpuUsedPeakMb = Math.max(this.gpuUsedPeakMb ?? 0, Number(gpu));
		} finally {
			this.busy = false;
		}
	}
}

/** CPU utilisation in percent, all cores together, over `ms` milliseconds. */
async function cpuUtilisation(ms = 2000): Promise<number> {
	const snapshot = (): { idle: number; total: number } =>
		os.cpus().reduce((sum, cpu) => ({ idle: sum.idle + cpu.times.idle, total: sum.total + cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle }), { idle: 0, total: 0 });
	const before = snapshot();
	await new Promise((r) => setTimeout(r, ms));
	const after = snapshot();
	const total = after.total - before.total;
	return total > 0 ? 100 * (1 - (after.idle - before.idle) / total) : 0;
}

/** Mean GPU utilisation in percent over about two seconds (NVIDIA only; null when nvidia-smi is missing). */
async function gpuUtilisation(): Promise<number | null> {
	const samples: number[] = [];
	for (let i = 0; i < 3; i++) {
		const text = (await run("nvidia-smi", ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"])).split(/\r?\n/)[0]?.trim();
		if (!text || !Number.isFinite(Number(text))) return null;
		samples.push(Number(text));
		await new Promise((r) => setTimeout(r, 1000));
	}
	return samples.reduce((a, b) => a + b, 0) / samples.length;
}

// ---------------------------------------------------------------- one recording through the real path

/** A chunk's segments as one paragraph of note text, joined exactly as the transcript in the note is. */
function noteText(segs: TranscriptSegment[]): string {
	return transcriptToMarkdown(segs, Infinity, Infinity).replace(/^\*\*\[[^\]]*\]\*\* /, "");
}

/** The first terms of a glossary that together have at most `maxWords` words; all of it without a limit. */
function firstWords(terms: string[], maxWords: number | undefined): string[] {
	if (!maxWords) return terms;
	const out: string[] = [];
	let words = 0;
	for (const term of terms) {
		words += term.split(" ").length;
		if (words > maxWords) break;
		out.push(term);
	}
	return out;
}

interface ItemRun {
	result: ItemResult;
	/** The transcript chunk by chunk, for the diagnostics folder. */
	log: string;
}

async function runItem(rec: Recording, cfg: BenchConfig, server: WhisperServerManager, sampler: MemorySampler): Promise<ItemRun> {
	// Same construction as src/session.ts (start and transcribeFile).
	const chunker = new Chunker({
		sampleRate: SAMPLE_RATE, minChunkSec: cfg.minChunkSec, maxChunkSec: Math.max(5, cfg.maxChunkSec), silenceCutMs: Math.max(200, cfg.silenceCutMs),
		...(cfg.seekBackSec !== undefined ? { seekBackSec: cfg.seekBackSec } : {}),
	});
	const chunks: AudioChunk[] = [];
	const frame = SAMPLE_RATE / 10;
	// When each chunk was handed out: later than its end when a forced cut was moved back to a gap.
	const cutSec: number[] = [];
	for (let i = 0; i < rec.pcm.length; i += frame) {
		for (const c of chunker.push(rec.pcm.subarray(i, Math.min(rec.pcm.length, i + frame)))) {
			chunks.push(c);
			cutSec.push(chunker.recordedSec);
		}
	}
	const last = chunker.flush();
	if (last) {
		chunks.push(last);
		cutSec.push(chunker.recordedSec);
	}

	const sent = chunks.map((c, index) => ({ c, index })).filter((x) => !x.c.silent);
	const serviceSec = new Array<number>(chunks.length).fill(0);
	// Per chunk: the segments the pipeline accepted, and the segment texts exactly as whisper-server sent them.
	const accepted: TranscriptSegment[][] = chunks.map(() => []);
	const raw: string[][] = chunks.map(() => []);
	// Answers that were not used because the chunk was asked for again.
	const earlier: (string[][] | undefined)[] = chunks.map(() => undefined);
	const failedChunks = new Set<AudioChunk>();
	const requestMs: number[] = [];
	let current = -1;
	/** The first chunk that no request has held yet: a joined request holds several. */
	let next = 0;
	/** The pipeline joins only where requests are slow; here the setting decides, whatever the machine. */
	let slowClock = 0;
	let lastWav: ArrayBuffer | undefined;
	let requests = 0;
	let retries = 0;

	const pipeline = new TranscriptionPipeline(
		async (wav, { prompt, plain, quiet }) => {
			if (wav !== lastWav) {
				current = next;
				for (let samples = (wav.byteLength - 44) / 2; samples > 0 && next < sent.length; next++) samples -= sent[next]?.c.pcm.length ?? 0;
				lastWav = wav;
			} else {
				retries++;
				// Asked again (the first answer looped or repeated the prompt): the first answer is kept for the log.
				const at = sent[current]?.index ?? 0;
				(earlier[at] ??= []).push(raw[at] ?? []);
			}
			requests++;
			const index = sent[current]?.index ?? 0;
			const t = performance.now();
			try {
				// As in src/session.ts: the manager hands out the server, starting it again if it has exited.
				const baseUrl = await server.ensureRunning();
				const answer = await transcribeWav(nodeHttp, baseUrl, wav, {
					prompt: requestPrompt(cfg.glossary ? firstWords(rec.vocabulary, cfg.glossaryWords) : [], { prompt, plain }),
					language: cfg.language === "auto" ? undefined : cfg.language,
					quiet,
				});
				raw[index] = answer.segments.map((seg) => seg.text);
				return answer;
			} finally {
				const ms = performance.now() - t;
				requestMs.push(ms);
				serviceSec[index] = (serviceSec[index] ?? 0) + ms / 1000;
			}
		},
		{
			onSegments: (segs) => {
				accepted[sent[current]?.index ?? 0] = segs;
			},
			// A joined chunk is not one of the list: the ones it was made of are.
			onError: (_err, chunk) => sent.filter(({ c }) => c.startSec >= chunk.startSec - 0.01 && c.endSec <= chunk.endSec + 0.01).forEach(({ c }) => failedChunks.add(c)),
		},
		{ sampleRate: SAMPLE_RATE, promptChars: cfg.promptChars, joinUpToSec: cfg.joinUpToSec ?? 0, now: () => (slowClock += 10_000) },
	);

	sampler.reset();
	const t0 = performance.now();
	for (const c of chunks) pipeline.enqueue(c);
	await pipeline.drain();
	const wallSec = (performance.now() - t0) / 1000;
	await sampler.sample();

	const cuts: CutKind[] = chunks.map((c, i) => cutKindOf(c, Math.max(5, cfg.maxChunkSec), i === chunks.length - 1));
	const durations = chunks.map((c) => c.endSec - c.startSec);
	const sumSec = (list: AudioChunk[]): number => list.reduce((n, c) => n + (c.endSec - c.startSec), 0);
	const silent = chunks.filter((c) => c.silent);
	// The text of each chunk as the note would show it (segments joined by the plugin's own rule).
	const pieces = accepted.map((segs) => noteText(segs));
	const empty = chunks.filter((c, i) => !c.silent && !failedChunks.has(c) && !(pieces[i] ?? "").trim());
	const result: ItemResult = {
		id: rec.id,
		category: rec.category,
		audioSec: rec.durationSec,
		wallSec,
		// Nothing sent (every chunk skipped as silent) is not a speed.
		rtf: requests > 0 && wallSec > 0 ? rec.durationSec / wallSec : 0,
		requests,
		retries,
		chunks: {
			total: chunks.length,
			pauseCuts: cuts.filter((k) => k === "pause").length,
			forcedCuts: cuts.filter((k) => k === "forced").length,
			silentSkipped: silent.length,
			silentSkippedSec: sumSec(silent),
			empty: empty.length,
			emptySec: sumSec(empty),
			failed: failedChunks.size,
			failedSec: sumSec([...failedChunks]),
			meanSec: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0,
			maxSec: durations.reduce((a, b) => Math.max(a, b), 0),
		},
		requestMs: { p50: quantile(requestMs, 0.5), p95: quantile(requestMs, 0.95), max: quantile(requestMs, 1) },
		lag: simulateLiveLag(chunks.map((c, i) => ({ endSec: c.endSec, cutSec: cutSec[i] ?? c.endSec, serviceSec: serviceSec[i] ?? 0 }))),
		memory: { nodeRssPeakMb: sampler.nodeRssPeakMb, serverRssPeakMb: sampler.serverRssPeakMb, gpuUsedPeakMb: sampler.gpuUsedPeakMb },
	};

	// Tokens are made segment by segment, so every token knows its chunk and whether it starts a segment.
	const hyp: string[] = [];
	const hypChunk: number[] = [];
	const pieceStart: boolean[] = [];
	accepted.forEach((segs, i) => {
		for (const seg of segs) {
			normalizeForWer(seg.text).forEach((tok, k) => {
				hyp.push(tok);
				hypChunk.push(i);
				pieceStart.push(k === 0);
			});
		}
	});
	if (rec.reference !== undefined) {
		const ref = normalizeForWer(rec.reference);
		const steps = alignWords(ref, hyp, pieceStart);
		const score = scoreAlignment(steps, ref.length, hyp.length);
		result.wer = { refWords: score.refWords, hypWords: score.hypWords, substitutions: score.substitutions, deletions: score.deletions, insertions: score.insertions, wer: score.wer };
		const recall = termRecall(ref, hyp, steps, rec.terms);
		result.terms = { total: recall.total, hit: recall.hit, recall: recall.recall, missed: recall.terms.filter((t) => t.hit < t.total) };
		result.boundaries = analyzeBoundaries(ref, hyp, steps, hypChunk, cuts);
		result.brokenWords = findBrokenWords(ref, hyp, steps, pieceStart, hypChunk);
	}
	const log = chunks
		.map((c, i) => `[${c.startSec.toFixed(1)}-${c.endSec.toFixed(1)} ${cuts[i] ?? ""}${c.silent ? " silent" : ""}${failedChunks.has(c) ? " FAILED" : ""} ${(serviceSec[i] ?? 0).toFixed(2)}s] ${pieces[i] ?? ""}\n    segments: ${JSON.stringify(raw[i] ?? [])}${(earlier[i] ?? []).map((e) => `\n    asked again after: ${JSON.stringify(e)}`).join("")}`)
		.join("\n");
	return { result, log };
}

// ---------------------------------------------------------------- configurations

function findModels(o: Options): string[] {
	// --models takes model files and folders; without it, every model in the known folders is run.
	const out: string[] = [];
	const dirs: string[] = o.models.length ? [] : o.modelsDirs;
	for (const m of o.models) {
		if (!existsSync(m)) fail(`model not found: ${m}`);
		if (statSync(m).isDirectory()) dirs.push(m);
		else out.push(path.resolve(m));
	}
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const name of readdirSync(dir).sort()) {
			if (!/^ggml-.*\.bin$/i.test(name) || /silero|vad/i.test(name)) continue;
			const full = path.join(dir, name);
			if (!out.includes(full)) out.push(full);
		}
	}
	return out;
}

function findVadModel(o: Options, models: string[]): string | undefined {
	for (const dir of [...models.map((m) => path.dirname(m)), ...o.modelsDirs]) {
		if (!existsSync(dir)) continue;
		const name = readdirSync(dir).sort().find((n) => /^ggml-silero.*\.bin$/i.test(n));
		if (name) return path.join(dir, name);
	}
	return undefined;
}

function buildConfigs(o: Options, models: string[]): { config: BenchConfig; modelPath: string }[] {
	const once: { config: BenchConfig; modelPath: string }[] = [];
	for (const modelPath of models) {
		const model = path.basename(modelPath);
		const short = model.replace(/^ggml-/i, "").replace(/\.bin$/i, "");
		for (const device of o.devices) {
			for (const vad of o.vad) {
				for (const maxChunkSec of o.maxChunk) {
					for (const silenceCutMs of o.pause) {
						for (const seekBackSec of o.seekBack.length ? o.seekBack : [undefined]) {
							for (const [glossary, joinUpToSec] of o.glossary.flatMap((g) => (o.join.length ? o.join : [0]).map((j) => [g, j] as const))) {
								const extraArgs = [...o.extraArgs, ...(device === "cpu" ? ["-ng"] : [])];
								const id = [short, device, `${o.minChunk}-${maxChunkSec}s`, `pause${silenceCutMs}`, ...(seekBackSec !== undefined ? [`seek${seekBackSec}`] : []), glossary ? `glossary${o.glossaryWords || ""}` : "no-glossary", ...(o.join.length ? [`join${joinUpToSec}`] : []), ...(vad ? ["vad"] : []), ...o.extraArgs].join(" ");
								once.push({ modelPath, config: { id, model, device, threads: o.threads, language: o.language, minChunkSec: o.minChunk, maxChunkSec, silenceCutMs, seekBackSec: seekBackSec ?? DEFAULT_CHUNKER_OPTIONS.seekBackSec, glossary, ...(glossary && o.glossaryWords ? { glossaryWords: o.glossaryWords } : {}), promptChars: o.promptChars, ...(o.join.length ? { joinUpToSec } : {}), vad, extraArgs } });
							}
						}
					}
				}
			}
		}
	}
	if (o.repeat <= 1) return once;
	// Repeats are interleaved (all settings once, then all again) so slow drift does not favour one of them.
	const out: { config: BenchConfig; modelPath: string }[] = [];
	for (let run = 1; run <= o.repeat; run++) {
		for (const e of once) out.push({ modelPath: e.modelPath, config: { ...e.config, id: `${e.config.id} #${run}`, run } });
	}
	return out;
}

const home = os.homedir();
const tidyPath = (text: string): string => text.split(home).join("~").split(home.replace(/\\/g, "/")).join("~");

async function runConfig(
	entry: { config: BenchConfig; modelPath: string },
	binary: string,
	vadModel: string | undefined,
	recordings: () => Generator<Recording>,
	runDir: string,
): Promise<ConfigResult> {
	const cfg = entry.config;
	console.log(`\n=== ${cfg.id} ===`);
	const deps = nodeServerDeps();
	const serverOut: string[] = [];
	let starts = 0;
	const manager = new WhisperServerManager(
		{
			...deps,
			spawn: (command, args) => {
				const handle = deps.spawn(command, args);
				handle.onStderr((text) => serverOut.push(text));
				return handle;
			},
			timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) },
		},
		() => ({ binary, modelPath: entry.modelPath, threads: cfg.threads, language: cfg.language, vadModelPath: cfg.vad ? vadModel : undefined, extraArgs: cfg.extraArgs, idleUnloadMs: 0, startupTimeoutMs: 300_000 }),
		(state) => {
			if (state.status === "starting") starts++;
		},
	);
	const stop = (): void => manager.stop();
	process.once("exit", stop);
	const dir = path.join(runDir, cfg.id.replace(/[^\w.-]+/g, "_"));
	mkdirSync(dir, { recursive: true });
	try {
		const cpuBusyBeforePct = await cpuUtilisation();
		const gpuBusyBeforePct = await gpuUtilisation();
		if (cfg.device === "cpu" && cpuBusyBeforePct >= 25) console.log(`WARNING: the CPU is already ${cpuBusyBeforePct.toFixed(0)}% busy with other programs; speed numbers of this configuration will be too low`);
		if (cfg.device === "gpu" && (gpuBusyBeforePct ?? 0) >= 20) console.log(`WARNING: the GPU is already ${gpuBusyBeforePct?.toFixed(0)}% busy with another program; speed numbers of this configuration will be too low`);
		const t0 = performance.now();
		const baseUrl = await manager.ensureRunning();
		const serverStartSec = (performance.now() - t0) / 1000;
		// One uncounted request, so the first recording does not pay for start-up work.
		const warm = new Float32Array(SAMPLE_RATE * 2);
		for (let i = 0; i < warm.length; i++) warm[i] = 0.05 * Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE);
		const t1 = performance.now();
		let warmupError: string | undefined;
		try {
			await transcribeWav(nodeHttp, baseUrl, encodeWav(warm, SAMPLE_RATE), { language: cfg.language === "auto" ? undefined : cfg.language });
		} catch (err) {
			// Not fatal: the next request starts the server again, as it would in the plugin.
			warmupError = tidyPath((err as Error).message);
			console.log(`warm-up request (2 s of a tone, no speech) failed: ${warmupError}`);
			await new Promise((r) => setTimeout(r, 1000));
		}
		const warmupSec = (performance.now() - t1) / 1000;
		console.log(`server ready in ${serverStartSec.toFixed(1)} s, first request ${warmupSec.toFixed(1)} s`);

		const sampler = new MemorySampler(() => manager.state.pid);
		sampler.start();
		const items: ItemResult[] = [];
		for (const rec of recordings()) {
			const { result, log } = await runItem(rec, cfg, manager, sampler);
			items.push(result);
			writeFileSync(path.join(dir, `${rec.id}.txt`), log + "\n", "utf8");
			const wer = result.wer ? `WER ${(result.wer.wer * 100).toFixed(2)}%` : "no reference";
			console.log(`  ${rec.id.padEnd(20)} ${result.audioSec.toFixed(0).padStart(5)} s  ${wer.padEnd(12)} ${(result.requests > 0 ? `${result.rtf.toFixed(1)}x` : "-").padStart(7)}  ${result.requests} requests, ${result.chunks.forcedCuts} forced cuts, ${result.chunks.silentSkipped} skipped, ${result.chunks.empty} empty, ${result.chunks.failed} failed`);
		}
		sampler.stop();
		const serverLog = serverOut
			.join("")
			.split(/\r?\n/)
			.filter((l) => /use gpu|flash attn|loaded \w+ backend|total size|no GPU found/i.test(l))
			.map((l) => tidyPath(l.trim()).replace(/\s+/g, " ").slice(0, 200))
			.filter((l, i, all) => all.indexOf(l) === i)
			.slice(0, 8);
		if (starts > 1) console.log(`whisper-server exited and was started again ${starts - 1} times`);
		return { config: cfg, serverStartSec, warmupSec, warmupError, serverRestarts: starts - 1, serverLog, gpuBusyBeforePct, cpuBusyBeforePct, items, ...summarize(items) };
	} catch (err) {
		const lines = serverOut.join("").split(/\r?\n/).filter((l) => l.trim()).slice(-12).map((l) => `    ${tidyPath(l)}`);
		throw new Error(`${(err as Error).message}\n  whisper-server's last lines:\n${lines.join("\n")}`);
	} finally {
		manager.stop();
		process.removeListener("exit", stop);
		// Everything whisper-server printed, next to the transcripts, for looking into crashes.
		writeFileSync(path.join(dir, "whisper-server.log"), tidyPath(serverOut.join("")), "utf8");
		// Give the process a moment to release its memory before the next configuration starts.
		await new Promise((r) => setTimeout(r, 1500));
	}
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
	const o = parseArgs(process.argv.slice(2));
	if (o.print.length) {
		for (const file of o.print) {
			const markdown = renderMarkdown(JSON.parse(readFileSync(file, "utf8")) as BenchFile);
			if (o.render) writeFileSync(file.replace(/\.json$/, ".md"), markdown, "utf8");
			else console.log(markdown);
		}
		return;
	}
	const manifest = JSON.parse(readFileSync(path.join(ROOT, "manifest.json"), "utf8")) as { id: string; version: string };
	const notes: string[] = [];
	const selected = CORPUS.filter((item) => o.items.length === 0 || o.items.some((re) => re.test(item.id) || re.test(item.category)));
	if (selected.length === 0) fail("--items matches nothing; see --list");
	if (selected.length < CORPUS.length) notes.push(`Only part of the corpus was run (--items=${o.items.map((re) => re.source).join(",")}): ${selected.length} of ${CORPUS.length} recordings. Totals are not comparable with a full run.`);

	const jsonPath = path.join(o.out, `${manifest.version}-${o.tag}.json`);
	if (!o.list && existsSync(jsonPath) && !o.overwrite) fail(`${jsonPath} exists. Pick another --tag or pass --overwrite.`);

	const voices = ensureUtterances(selected, o.cache, notes);
	const corpus: CorpusEntry[] = [];
	for (const item of selected) {
		const rec = loadItem(item, o.cache, voices);
		const bytes = pcm16(rec.pcm);
		corpus.push({ id: rec.id, category: rec.category, audioSec: rec.durationSec, refWords: normalizeForWer(rec.reference ?? "").length, audioSha256: sha(bytes, "sha256") });
		if (o.writeWavs) {
			mkdirSync(path.join(o.cache, "items"), { recursive: true });
			writeFileSync(path.join(o.cache, "items", `${rec.id}.wav`), Buffer.from(encodeWav(rec.pcm, SAMPLE_RATE)));
		}
		if (o.list) console.log(`${rec.id.padEnd(20)} ${rec.category.padEnd(12)} ${rec.durationSec.toFixed(1).padStart(7)} s  ${String(corpus[corpus.length - 1]?.refWords ?? 0).padStart(5)} words  glossary: ${rec.vocabulary.join(", ")}`);
	}
	if (o.list) {
		console.log(`total: ${(corpus.reduce((n, c) => n + c.audioSec, 0) / 60).toFixed(1)} minutes, ${corpus.reduce((n, c) => n + c.refWords, 0)} words`);
		return;
	}

	const own = await loadOwnRecordings(o.recordings, notes);
	for (const r of own) corpus.push({ id: r.id, category: r.category, audioSec: r.durationSec, refWords: 0, audioSha256: sha(pcm16(r.pcm), "sha256") });

	const binary = await locateWhisperServer(o.server, nodeLocateDeps());
	if (!binary) fail("whisper-server was not found. Pass --server=<path> or set WHISPER_SERVER.");
	const models = findModels(o);
	if (models.length === 0) fail(`no ggml-*.bin model found in ${o.modelsDirs.join(", ")}. Pass --models=<path>.`);
	const vadModel = findVadModel(o, models);
	if (o.vad.includes(true) && !vadModel) fail("--vad=on needs a ggml-silero-*.bin model next to the whisper model");
	const configs = buildConfigs(o, models);
	console.log(`whisper-server: ${binary}\nmodels: ${models.map((m) => path.basename(m)).join(", ")}\n${configs.length} configurations x ${corpus.length} recordings (${(corpus.reduce((n, c) => n + c.audioSec, 0) / 60).toFixed(1)} minutes each)`);

	// Recordings are rebuilt for every configuration instead of all being held in memory.
	const recordings = function* (): Generator<Recording> {
		for (const item of selected) yield loadItem(item, o.cache, voices);
		yield* own;
	};
	const startedAt = new Date().toISOString();
	const gpu = await detectGpu();
	const runDir = path.join(o.cache, "runs", `${manifest.version}-${o.tag}`);
	const file: BenchFile = {
		schema: BENCH_SCHEMA,
		plugin: { id: manifest.id, version: manifest.version },
		tag: o.tag,
		startedAt,
		finishedAt: startedAt,
		machine: {
			os: `${os.type()} ${os.release()} ${os.arch()}`,
			cpu: os.cpus()[0]?.model.trim() ?? "unknown",
			logicalCpus: os.cpus().length,
			ramGb: Math.round(ramGb()),
			gpu: gpu.vendor === "none" ? "none detected" : `${gpu.name ?? gpu.vendor}${gpu.vramGb ? ` (${gpu.vramGb.toFixed(0)} GB)` : ""}`,
			node: process.version,
		},
		whisper: {
			server: tidyPath(binary),
			serverSha256: sha(readFileSync(binary), "sha256"),
			models: models.map((m) => ({ file: path.basename(m), bytes: statSync(m).size })),
		},
		corpus: { version: CORPUS_VERSION, normalization: NORMALIZATION_VERSION, voices: [...new Set(Object.values(voices))], items: corpus },
		configs: [],
		notes,
	};
	mkdirSync(o.out, { recursive: true });
	// Written after every configuration, so a run that is interrupted keeps what it has measured.
	// Whole-or-nothing: write next to the target, then rename over it.
	const save = (): string => {
		file.finishedAt = new Date().toISOString();
		const markdown = renderMarkdown(file);
		for (const [target, text] of [[jsonPath, JSON.stringify(file, null, "\t") + "\n"], [jsonPath.replace(/\.json$/, ".md"), markdown]] as const) {
			writeFileSync(`${target}.part`, text, "utf8");
			renameSync(`${target}.part`, target);
		}
		return markdown;
	};
	let failures = 0;
	for (const entry of configs) {
		try {
			file.configs.push(await runConfig(entry, binary, vadModel, recordings, runDir));
		} catch (err) {
			failures++;
			const message = (err as Error).message;
			console.error(`FAILED: ${entry.config.id}: ${message}`);
			notes.push(`Configuration "${entry.config.id}" could not be run: ${tidyPath(message.split("\n")[0] ?? message)}`);
		}
		save();
	}
	const markdown = save();
	console.log(`\n${markdown}\nwrote ${jsonPath}\ntranscripts: ${runDir}`);
	if (failures > 0) fail(`${failures} of ${configs.length} configurations could not be run`);
}

main().then(
	() => process.exit(0),
	(err: Error) => fail(err.stack ?? err.message),
);
