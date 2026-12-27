// The computer a test runs on: which programs and models are there, what its services answer, what
// was started, copied and opened. Nothing real is touched: no process, no download, no network.
// `plugin-app.ts` puts these functions in the place of src/node/deps and src/node/convert, and of
// the microphone. node-contract.test.ts holds them against the real modules, so a function that is
// added there and forgotten here is found.

import type { GpuInfo } from "../src/node/deps";
import type { PptxConverter } from "../src/node/convert";
import type { AudioFormat, AudioInput, LectureRecorder, RecorderCallbacks, RecorderOptions } from "../src/recorder";
import type { RunResult } from "../src/core/whisper/run-check";
import type { ProcessHandle } from "../src/core/whisper/server";
import { VAD_MODEL, WHISPER_MODELS, type ModelEntry } from "../src/core/whisper/models";

export type System = "linux" | "win32" | "darwin";

export interface Answer {
	status?: number;
	text?: string;
	json?: unknown;
	bytes?: ArrayBuffer;
	headers?: Record<string, string>;
	/** Lines of a streamed answer (Ollama's chat and pull). */
	lines?: unknown[];
}
export interface Request {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
	signal?: AbortSignal | null;
}
type Handler = (request: Request) => Answer | Promise<Answer>;

function fresh() {
	return {
		platform: "linux" as System,
		arch: "x64" as string,
		home: "/home/user",
		env: {} as Record<string, string | undefined>,
		cpus: 8,
		ramGb: 16,
		gpu: { vendor: "none" } as GpuInfo,
		/** Files outside the vault, with their size: programs and models. */
		files: new Map<string, number>(),
		/** The plugin's own small text files (copies of notes that are being written, what it remembers), and why none can be written. */
		copies: new Map<string, string>(),
		copyError: "",
		/** Which computer it is (src/node/deps.ts, machineMark). */
		mark: "this-computer",
		/** Programs on the PATH. */
		path: new Map<string, string>(),
		/** What a program says when it is started with --help. */
		run: { code: 0, output: "usage: whisper-server [options]" } as RunResult,
		/** The programs that were started, and whether they still run. */
		started: [] as { command: string; args: string[]; running: boolean; exit(code: number | null): void; say(text: string): void }[],
		/** Processes that were running before the plugin started, and the addresses where a whisper-server of that time answers. */
		processes: new Set<number>(),
		whispers: new Set<string>(),
		/** Whether a started whisper-server answers. */
		serverAnswers: true,
		installers: [] as { dir: string; script: string; command: string; args: string[] }[],
		installerError: "",
		downloads: [] as string[],
		/** Set to hold a download back until it resolves, or to have it fail. */
		download: null as null | ((url: string, onProgress: (received: number, total: number) => void, signal?: AbortSignal) => Promise<void>),
		converter: null as PptxConverter | null,
		converted: [] as string[],
		convertError: "",
		/** What a request gets, the last handler added first. Nothing answers unless a test says so. */
		handlers: [] as { match: RegExp; handle: Handler }[],
		requests: [] as Request[],
		recorder: null as FakeRecorder | null,
		inputs: [{ id: "mic-1", label: "Built-in microphone" }] as AudioInput[],
		captureError: null as Error | null,
		/** The microphone leaves the question open until this is settled (the system asks the student, or a driver hangs). */
		microphoneAnswers: null as Promise<void> | null,
		/** What an audio file decodes to: seconds of speech, or an error. */
		audio: 10 as number | Error,
	};
}

export const machine = fresh();

export function resetMachine(): void {
	Object.assign(machine, fresh());
}

/** Speech as the plugin sees it: loud enough not to be taken for silence. */
export function speech(seconds: number): Float32Array {
	return Float32Array.from({ length: Math.round(seconds * 16000) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / 16000));
}
export function silence(seconds: number): Float32Array {
	return new Float32Array(Math.round(seconds * 16000));
}

// ---------------------------------------------------------------- services

export function answer(match: RegExp, handle: Handler): void {
	machine.handlers.unshift({ match, handle });
}

export async function ask(request: Request): Promise<Answer> {
	machine.requests.push(request);
	const found = machine.handlers.find((h) => h.match.test(request.url));
	if (!found) throw new TypeError(`Failed to fetch ${request.url}`);
	return found.handle(request);
}

/** Every request to an address, by a part of it. */
export function requestsTo(part: string): Request[] {
	return machine.requests.filter((r) => r.url.includes(part));
}

const enc = new TextEncoder();

export function toResponse(a: Answer, signal?: AbortSignal | null): Response {
	const status = a.status ?? 200;
	const body = a.lines
		? new ReadableStream<Uint8Array>({
				start(controller) {
					signal?.addEventListener("abort", () => {
						try {
							controller.error(new DOMException("Aborted", "AbortError"));
						} catch {
							// ended before
						}
					});
					for (const line of a.lines ?? []) controller.enqueue(enc.encode(`${JSON.stringify(line)}\n`));
					controller.close();
				},
			})
		: (a.bytes ?? a.text ?? (a.json === undefined ? "" : JSON.stringify(a.json)));
	return new Response(body as BodyInit, { status, headers: a.headers });
}

/** Whisper and its model are installed, and it answers with this text for every chunk of sound. */
export function haveWhisper(text: string | ((n: number) => string) = "Bubble sort compares neighbours.", modelId = "large-v3-turbo"): void {
	machine.files.set("/usr/local/bin/whisper-server", 1000);
	haveModel(modelId);
	answerSpeech(text);
}
export function haveModel(id: string): void {
	const entry = WHISPER_MODELS.find((m) => m.id === id);
	if (!entry) throw new Error(`there is no model ${id}`);
	machine.files.set(`/vault/.obsidian/plugins/lecture-companion/models/${entry.file}`, entry.bytes);
}
export function answerSpeech(text: string | ((n: number) => string)): void {
	let n = 0;
	answer(/\/inference$/, ({ body }) => {
		if (body.includes("detect_language")) return { json: { text: "", segments: [] } };
		const said = typeof text === "string" ? text : text(n++);
		return { json: { text: said, segments: said ? [{ start: 0, end: 5, text: said, no_speech_prob: 0.01 }] : [] } };
	});
}

/** Ollama runs, with these models; `reply` is what the chat model answers. */
export function haveOllama(reply: string | ((request: { model: string; messages: { role: string; content: string }[]; options?: Record<string, unknown> }) => string | Promise<string>) = "A summary.", models = ["qwen3.5:9b"]): void {
	answer(/:11434\/api\/version$/, () => ({ json: { version: "0.12.0" } }));
	answer(/:11434\/api\/tags$/, () => ({ json: { models: models.map((name) => ({ name, size: 5e9 })) } }));
	answer(/:11434\/api\/chat$/, async ({ body }) => {
		const text = typeof reply === "string" ? reply : await reply(JSON.parse(body) as never);
		// In two pieces, as a stream comes.
		return { lines: [{ message: { content: text.slice(0, 7) } }, { message: { content: text.slice(7) } }, { done: true }] };
	});
}

// --------------------------------------------- in the place of src/node/deps

export async function exists(path: string): Promise<boolean> {
	return machine.files.has(path);
}
export function machineMark(): string {
	return machine.mark;
}
export function nodeTextFiles() {
	const { copies } = machine;
	return {
		write: (path: string, text: string) => {
			if (machine.copyError) throw new Error(machine.copyError);
			copies.set(path, text);
		},
		replace: (path: string, text: string) => {
			if (machine.copyError) throw new Error(machine.copyError);
			copies.set(path, text);
		},
		read: (path: string) => copies.get(path) ?? null,
		rename: (from: string, to: string) => {
			const text = copies.get(from);
			if (text === undefined) throw Object.assign(new Error("ENOENT: no such file or directory, rename"), { code: "ENOENT" });
			copies.delete(from);
			copies.set(to, text);
		},
		writtenAt: () => null,
		remove: (path: string) => void copies.delete(path),
		list: (folder: string) => [...copies.keys()].filter((p) => p.startsWith(`${folder}/`)).map((p) => p.slice(folder.length + 1)),
	};
}
export function cpuCount(): number {
	return machine.cpus;
}
export function defaultThreads(): number {
	return Math.max(1, machine.cpus / 2);
}
export function ramGb(): number {
	return machine.ramGb;
}
export async function detectGpu(): Promise<GpuInfo> {
	return machine.gpu;
}
export async function which(name: string): Promise<string | null> {
	return machine.path.get(name) ?? null;
}
export async function tryRun(): Promise<RunResult> {
	return machine.run;
}
export async function runWindowsInstaller(dir: string, script: string, args: (scriptPath: string) => { command: string; args: string[] }): Promise<string> {
	if (machine.installerError) throw new Error(machine.installerError);
	const scriptPath = `${dir}\\install-whisper-windows.ps1`;
	machine.installers.push({ dir, script, ...args(scriptPath) });
	return scriptPath;
}
export function nodeLocateDeps() {
	return { platform: machine.platform, home: machine.home, env: machine.env, exists, which };
}
export function nodeServerDeps() {
	return {
		platform: machine.platform,
		spawn(command: string, args: string[]): ProcessHandle {
			const exits: ((code: number | null) => void)[] = [];
			const heard: ((text: string) => void)[] = [];
			const process = {
				command,
				args,
				running: true,
				exit(code: number | null) {
					if (!process.running) return;
					process.running = false;
					for (const cb of exits) cb(code);
				},
				say: (text: string) => heard.forEach((cb) => cb(text)),
			};
			machine.started.push(process);
			return { pid: 4000 + machine.started.length, kill: () => process.exit(null), onExit: (cb) => void exits.push(cb), onStderr: (cb) => void heard.push(cb) };
		},
		probe: async () => machine.serverAnswers,
		isWhisper: async (url: string) => machine.whispers.has(url),
		alive: (pid: number) => machine.processes.has(pid),
		kill: (pid: number) => void machine.processes.delete(pid),
		freePort: async () => 50000 + machine.started.length,
		exists,
	};
}
export async function download(url: string, dest: string, onProgress: (received: number, total: number) => void, signal?: AbortSignal): Promise<void> {
	machine.downloads.push(url);
	if (machine.download) await machine.download(url, onProgress, signal);
	const entry = [...WHISPER_MODELS, VAD_MODEL].find((m) => dest.includes(m.file));
	const size = entry?.bytes ?? 1000;
	onProgress(size / 2, size);
	onProgress(size, size);
	machine.files.set(dest, size);
}
export function nodeDownloadDeps() {
	return {
		exists,
		size: async (path: string) => machine.files.get(path) ?? 0,
		mkdir: async () => undefined,
		download,
		sha256: async (path: string) => [...WHISPER_MODELS, VAD_MODEL].find((m) => path.includes(m.file))?.sha256 ?? "unknown",
		rename: async (from: string, to: string) => {
			machine.files.set(to, machine.files.get(from) ?? 0);
			machine.files.delete(from);
		},
		unlink: async (path: string) => void machine.files.delete(path),
		wait: async () => undefined,
	};
}

// ------------------------------------------ in the place of src/node/convert

export async function findPptxConverter(): Promise<PptxConverter | null> {
	return machine.converter;
}
export async function convertPptxToPdf(_converter: PptxConverter, _pptx: ArrayBuffer, baseName: string): Promise<ArrayBuffer> {
	if (machine.convertError) throw new Error(machine.convertError);
	machine.converted.push(baseName);
	return enc.encode(`%PDF of ${baseName}`).buffer;
}

// -------------------------------------------- in the place of the microphone

export class FakeRecorder implements LectureRecorder {
	active = false;
	paused = false;
	format: AudioFormat | null = { mime: "audio/webm", extension: "webm" };
	options?: RecorderOptions;
	private cb?: RecorderCallbacks;

	constructor() {
		machine.recorder = this;
	}
	static async listInputs(): Promise<AudioInput[]> {
		return machine.inputs;
	}
	audioFormat(): AudioFormat | null {
		return this.format;
	}
	async start(options: RecorderOptions, cb: RecorderCallbacks): Promise<void> {
		if (machine.captureError) throw machine.captureError;
		if (machine.microphoneAnswers) {
			cb.onNoAnswer?.();
			await machine.microphoneAnswers;
		}
		this.options = options;
		this.cb = cb;
		this.active = true;
	}
	pause(): void {
		this.paused = true;
	}
	resume(): void {
		this.paused = false;
	}
	async stop(): Promise<void> {
		if (this.active) this.cb?.onAudio?.(new Blob(["last"]));
		this.active = false;
	}
	/** The microphone hears this: frames of a tenth of a second, and a slice of the copy. */
	hear(pcm: Float32Array): void {
		if (!this.active || this.paused) return;
		for (let at = 0; at < pcm.length; at += 1600) {
			const frame = pcm.slice(at, at + 1600);
			this.cb?.onLevel(frame.some((v) => v !== 0) ? 0.2 : 0);
			this.cb?.onFrame(frame);
		}
		this.cb?.onAudio?.(new Blob(["slice"]));
	}
	lose(source: "microphone" | "system"): void {
		this.cb?.onLost?.(source);
	}
}

export async function decodeAudioFile(): Promise<Float32Array> {
	if (machine.audio instanceof Error) throw machine.audio;
	return speech(machine.audio);
}
