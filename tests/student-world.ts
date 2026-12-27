// A student's weeks with the plugin, played at random from a seed: what is spoken has a number that
// can be heard again (its loudness), what is typed is a word found nowhere else, and `verdict` looks
// for both in the vault when everything had time to finish.
import { vi } from "vitest";
import { FakeBattery, MANIFEST, page, startPlugin, tick, AppUnderTest, type Panel } from "./plugin-app";
import { answer, FakeRecorder, haveModel, haveOllama, machine } from "./fake-machine";
import { haveCanvas } from "./fake-campus";
import { environment } from "./obsidian-mock";
import { cleanTranscript } from "../";
import { tooShortToSummarize } from "../src/core/summarize";
import { cleanTranscript } from "../src/session";
import { t } from "../src/i18n";

type Any = any;
const RATE = 16000;
const SENTENCE_SEC = 5.5;
const GAP_SEC = 1;

// ------------------------------------------------------------------ randomness
export function randomFrom(seed: number) {
	let a = seed >>> 0;
	const next = (): number => {
		a = (a + 0x6d2b79f5) | 0;
		let x = Math.imul(a ^ (a >>> 15), 1 | a);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T, chance: (p: number) => next() < p };
}
export type Random = ReturnType<typeof randomFrom>;

// ----------------------------------------------------------------- spoken words
const WORDS = "cells membranes proteins energy carbon transport gradient enzyme substrate binding pocket curve slope limit series matrix vector kernel image basis proof lemma theorem integral market demand supply price elastic surplus tariff court statute appeal ruling treaty province harvest empire river canal bridge girder stress strain torque moment inertia friction".split(" ");
/** Words to a sentence; every word has a number of its own. */
const WORDS_IN = 14;
const WORD = Math.round((SENTENCE_SEC / WORDS_IN) * RATE);
export const wordsText = (ids: number[]): string => ids.map((id) => `x${id}x`).join(" ");
export function sentenceText(id: number): string {
	const r = randomFrom(id * 7919);
	const words = Array.from({ length: 13 }, () => r.pick(WORDS));
	return `${words.slice(0, 3).join(" ")} x${id}x ${words.slice(3).join(" ")}.`.replace(/^./, (c) => c.toUpperCase());
}
interface Piece {
	id: number;
	samples: number;
}
function pcmOf(pieces: Piece[]): Float32Array {
	const out = new Float32Array(pieces.reduce((n, p) => n + p.samples, 0));
	let at = 0;
	for (const p of pieces) {
		if (p.id) for (let i = 0; i < p.samples; i++) out[at + i] = (i % 80 < 40 ? 1 : -1) * (0.2 + p.id * 1e-4);
		at += p.samples;
	}
	return out;
}
const record = (pieces: Piece[]): string => pieces.map((p) => `${p.id}:${p.samples};`).join("");
export const decodePieces = (data: ArrayBuffer | Uint8Array): Float32Array => pcmOf([...new TextDecoder("latin1").decode(data as Any).matchAll(/(\d+):(\d+);/g)].map((m) => ({ id: +(m[1] ?? 0), samples: +(m[2] ?? 0) })));

const BYTE = new Map(Array.from({ length: 256 }, (_, i) => [new TextDecoder("latin1").decode(new Uint8Array([i])), i] as const));
/** The sentences in a WAV that was sent, with their times. */
export function heardIn(body: string): { id: number; start: number; end: number }[] {
	const riff = body.indexOf("RIFF");
	const data = body.indexOf("data", riff);
	if (riff < 0 || data < 0) return [];
	const byte = (i: number): number => BYTE.get(body[i] ?? "") ?? 0;
	const size = byte(data + 4) | (byte(data + 5) << 8) | (byte(data + 6) << 16) | (byte(data + 7) << 24);
	const n = Math.min(size, body.length - data - 8) >> 1;
	const out: { id: number; start: number; end: number }[] = [];
	const step = 160;
	for (let i = 0; i < n; i += step) {
		const at = data + 8 + i * 2;
		let v = byte(at) | (byte(at + 1) << 8);
		if (v & 0x8000) v -= 0x10000;
		const loud = Math.abs(v) / 32768;
		const id = loud < 0.1 ? 0 : Math.round((loud - 0.2) / 1e-4);
		const last = out[out.length - 1];
		if (!id) continue;
		if (last && last.id === id && i / RATE - last.end <= 0.05) last.end = i / RATE;
		else out.push({ id, start: i / RATE, end: i / RATE });
	}
	// A bit shorter than 0.3 s of a sentence is nothing Whisper would hear a word in.
	return out.filter((s) => s.end - s.start > 0.15);
}

// ---------------------------------------------------------------------- world
export type WhisperState = "ok" | "dead" | "http500" | "hang" | "slow";
export type ChatState = "ok" | "down" | "hang" | "http500" | "slow" | "empty";

interface Recording {
	key: string;
	course: string;
	date: string;
	said: number[];
	marks: number;
	imported?: string;
	/** A chosen file: it is still on the phone, so an import that said that it failed, or was cut off, can be made again. */
	file?: boolean;
	refused?: boolean;
	noSummary?: boolean;
}
interface Token {
	word: string;
	where: string;
	path: string;
	/** Words that the documentation says are replaced. */
	soft: boolean;
	step: number;
}
export interface WorldOptions {
	settings?: Record<string, unknown>;
	courses?: string[];
	verbose?: boolean;
	battery?: boolean;
	only?: string[];
	/** Nothing happens that counts as a failure: everything has to be finished without a click. */
	strict?: boolean;
	slides?: boolean;
	disk?: boolean;
}

/** 1-14,17 */
const short = (ids: number[]): string => {
	const out: string[] = [];
	for (let i = 0; i < ids.length; ) {
		let j = i;
		while (ids[j + 1] === (ids[j] as number) + 1) j++;
		out.push(i === j ? `${ids[i]}` : `${ids[i]}-${ids[j]}`);
		i = j + 1;
	}
	return out.join(",");
};

export class World {
	app!: AppUnderTest;
	panel!: Panel;
	readonly r: Random;
	whisper: WhisperState = "ok";
	chat: ChatState = "ok";
	nextId = 1;
	nextToken = 1;
	recordings: Recording[] = [];
	tokens: Token[] = [];
	gone = new Set<string>();
	log: string[] = [];
	step = 0;
	current: Recording | null = null;
	settings: Record<string, unknown>;
	courses: string[];
	/** Every sentence the chat server was given, by the number of the answer. */
	summaries = 0;
	blocked = 0;
	soft: string[] = [];

	constructor(
		readonly seed: number,
		readonly options: WorldOptions = {},
	) {
		this.r = randomFrom(seed);
		this.settings = { deadlinesToTodo: true, slideMatching: "always", catchUpMinutes: 0, classReminders: false, ...options.settings };
		this.courses = options.courses ?? ["Bio", "Econ 101", "Math"];
	}
	/** What the notices said, also those of an Obsidian that is closed by now. */
	get said(): string[] {
		return environment.notices.map((n) => n.said.join(" -> "));
	}
	private noticesLogged = 0;
	say(text: string): void {
		for (; this.noticesLogged < environment.notices.length; this.noticesLogged++) this.log.push(`        notice: ${environment.notices[this.noticesLogged]?.said.join(" -> ")}`);
		const line = `[${this.step}] ${new Date().toTimeString().slice(0, 8)} ${text}`;
		this.log.push(line);
		if (this.options.verbose) console.log(line);
	}
	get session(): Any {
		return this.app.plugin.session;
	}

	async begin(): Promise<void> {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-03-02T08:50:00") });
		const recorder = await import("../src/recorder");
		vi.spyOn(recorder, "decodeAudioFile").mockImplementation(async (data: ArrayBuffer) => {
			const pcm = decodePieces(data);
			if (!pcm.length) throw new Error("Unable to decode audio data");
			return pcm;
		});
		machine.files.set("/usr/local/bin/whisper-server", 1000);
		haveModel("large-v3-turbo");
		answer(/\/inference$/, async (request) => {
			const port = Number(/:(\d+)\//.exec(request.url)?.[1] ?? 0);
			const server = machine.started[port - 50000];
			if (!server?.running) throw new TypeError("Failed to fetch");
			if (request.body.includes("detect_language")) return { json: { text: "", segments: [] } };
			await this.wait(this.whisper === "slow" ? 25 : 0.4 + this.r.next() * 2);
			if (this.whisper === "hang") await this.hung("whisper", server);
			if (!server.running) throw new TypeError("Failed to fetch");
			if (this.whisper === "http500") return { status: 500, text: "internal error" };
			const heard = heardIn(request.body);
			const segments: { start: number; end: number; text: string; no_speech_prob: number }[] = [];
			for (const h of heard) {
				const last = segments.at(-1);
				if (last && Math.floor((h.id - 1) / WORDS_IN) === Math.floor((Number(/x(\d+)x$/.exec(last.text)?.[1]) - 1) / WORDS_IN)) Object.assign(last, { end: h.end, text: `${last.text} x${h.id}x` });
				else segments.push({ start: h.start, end: h.end, text: ` x${h.id}x`, no_speech_prob: 0.01 });
			}
			for (const x of segments) x.text += ".";
			return { json: { text: segments.map((s) => s.text).join(""), segments } };
		});
		haveOllama(async (request) => {
			if (this.chat === "slow") await this.wait(240);
			else await this.wait(3 + this.r.next() * 20);
			if (this.chat === "hang") await this.hung("chat");
			if (this.chat === "empty") return "";
			const asked = request.messages.map((m) => m.content).join("\n");
			const last = request.messages.at(-1)?.content ?? "";
			if (/flashcard answers/.test(asked)) return [...last.matchAll(/^(\d+)\. /gm)].map((m) => `${m[1]}. The answer number ${m[1]}.`).join("\n");
			const ids = [...new Set([...asked.matchAll(/\bx(\d+)x\b/g)].map((m) => Number(m[1])))];
			this.summaries++;
			return `### In one sentence\nThe lecture.\n\n### Key points\n${ids.map((i) => `- Point c${i}c.`).join("\n")}${this.deadline(asked)}\n\n### Questions to review\n1. What is said first?\n2. What is said last?`;
		});
		const chat = machine.handlers.find((h) => h.match.test("http://localhost:11434/api/chat"));
		const real = chat?.handle;
		for (const h of machine.handlers) {
			if (!h.match.test("http://localhost:11434/api/chat") && !h.match.test("http://localhost:11434/api/tags") && !h.match.test("http://localhost:11434/api/version")) continue;
			const handle = h.handle;
			h.handle = async (request) => {
				if (this.chat === "down") throw new TypeError("Failed to fetch");
				if (this.chat === "http500" && h === chat) return { status: 500, json: { error: "model runner has unexpectedly stopped" } };
				return handle(request);
			};
		}
		void real;
		if (this.options.slides) {
			const pages = (n: number): string[] => [0, 1, 2].map((k) => Array.from({ length: 6 }, (_, j) => sentenceText(n * 3 + k * 7 + j).replace(/x\d+x /, "")).join("\n"));
			haveCanvas([
				{ id: 1, name: "Bio", decks: [{ id: 11, name: "Week 1 Cells.pdf", pages: pages(1), updated: "2026-03-02T08:00:00", module: "Week 1" }, { id: 12, name: "Week 2 Membranes.pdf", pages: pages(20), updated: "2026-03-03T07:00:00", module: "Week 2" }] },
				{ id: 2, name: "Econ 101", decks: [{ id: 21, name: "Markets.pdf", pages: pages(9), updated: "2026-03-02T08:00:00", module: "Week 1" }] },
			]);
		}
		if (this.options.battery) page.battery = new FakeBattery(0.9, false);
		this.app = await startPlugin({ files: {}, settings: this.settings as Any });
		await this.advance(20);
		this.panel = await this.app.panel();
	}
	/** One deadline of the lecture, in the same words in every summary of it. */
	private deadline(asked: string): string {
		const course = /^Course: (.*)$/m.exec(asked)?.[1] ?? "";
		const date = /^Date: (.*)$/m.exec(asked)?.[1] ?? "";
		return course && date ? `\n\n### Announcements and deadlines\n- Hand in sheet ${course.replace(/ v\d+$/, "").replace(/\W/g, "")}${date.replace(/-/g, "")}d on Friday` : "";
	}
	/** A request that hangs ends with an error when its server is started again. */
	private hung(what: "whisper" | "chat", server?: { running: boolean }): Promise<never> {
		return new Promise((_, reject) => {
			const id = setInterval(() => {
				if (this[what] === "hang" && server?.running !== false) return;
				clearInterval(id);
				reject(new TypeError("Failed to fetch"));
			}, 200);
		});
	}
	private wait(sec: number): Promise<void> {
		return new Promise((r) => setTimeout(r, sec * 1000));
	}
	async advance(sec: number): Promise<void> {
		await vi.advanceTimersByTimeAsync(sec * 1000);
		await tick(3);
		if (this.app) this.stored = [...this.stored.filter((s) => s.at > Date.now() - 60_000), { at: Date.now(), local: this.localStorage() }];
	}
	/** What local storage held in the last minute: one of these is on the disk when Obsidian is killed. */
	private stored: { at: number; local: Record<string, unknown> }[] = [];
	private localStorage(): Record<string, unknown> {
		return Object.fromEntries([...((this.app.app as Any).localStorage as Map<string, string>)].map(([k, v]) => [k, JSON.parse(v) as unknown]));
	}
	/** Time goes by in steps, and what was started goes on in between. */
	async pass(sec: number, step = 5): Promise<void> {
		for (let left = sec; left > 0; left -= step) await this.advance(Math.min(step, left));
	}

	private breathless = false;
	private nextWords(): number[] {
		return Array.from({ length: WORDS_IN }, () => this.nextId++);
	}
	// ------------------------------------------------------------- what is heard
	async speak(sentences: number, silent = false): Promise<void> {
		const recorder = machine.recorder as Any;
		for (let i = 0; i < sentences; i++) {
			if (!recorder?.active || recorder.paused || !this.current) return;
			const ids = silent ? [] : this.nextWords();
			const id = ids[0] ?? 0;
			// Lecturers who hardly pause, and those who do.
			const pause = this.r.pick(this.breathless ? [0.2, 0.3, 0.8] : [0.5, 1, 1, 2]);
			const pieces = [...(silent ? [{ id: 0, samples: SENTENCE_SEC * RATE }] : ids.map((w) => ({ id: w, samples: WORD }))), { id: 0, samples: Math.round(pause * RATE) }];
			const pcm = pcmOf(pieces);
			for (let at = 0; at < pcm.length; at += 1600) {
				recorder.cb.onLevel(id ? 0.3 : 0);
				recorder.cb.onFrame(pcm.slice(at, at + 1600));
			}
			recorder.cb.onAudio?.(new Blob([record(pieces)]));
			this.current.said.push(...ids);
			await this.advance(SENTENCE_SEC + pause);
		}
	}

	// ----------------------------------------------------------- student's doings
	today(): string {
		const d = new Date();
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	}
	async startRecording(course: string): Promise<boolean> {
		if ((this.panel.course as Any).disabled) {
			this.say(`the course cannot be typed now (session ${this.session.status})`);
			this.blocked++;
			return false;
		}
		await this.panel.type(course);
		const label = this.panel.buttons().find((b) => b === t("panel.record") || b === "Record next lecture" || /^Record/.test(b));
		if (!label) {
			this.say(`no Record button: ${this.panel.buttons().join(" | ")}`);
			return false;
		}
		await this.panel.press(label);
		for (let i = 0; i < 60 && !(this.session.status === "recording" && this.session.course === course && (machine.recorder as Any)?.active); i++) await this.advance(1);
		if (this.session.status !== "recording") {
			this.say(`recording ${course} did not start: ${this.session.status} ${JSON.stringify(environment.notices.slice(-2).map((n) => n.said))}`);
			return false;
		}
		this.current = { key: `r${this.recordings.length}`, course, date: this.today(), said: [], marks: 0 };
		this.recordings.push(this.current);
		this.breathless = this.r.chance(0.4);
		this.say(`record ${course} (${this.current.key})`);
		return true;
	}
	async stopRecording(): Promise<void> {
		if (!["recording", "paused"].includes(this.session.status)) return;
		this.say(`stop ${this.current?.key} [${short(this.current?.said ?? [])}]`);
		await this.app.command("stop-recording");
		this.current = null;
		await this.advance(1);
	}
	get capturing(): boolean {
		return ["recording", "paused"].includes(this.session.status);
	}
	/** The files of the vault that are notes. */
	notes(): string[] {
		return this.app.paths().filter((p) => p.endsWith(".md"));
	}
	lectureNotes(): string[] {
		return this.notes().filter((p) => /^#{2,3} Transcript$/m.test(this.app.read(p)));
	}

	/** Types a word into a section of a note, as in the editor. */
	async typeInto(path: string, heading: string, where: "start" | "end"): Promise<string | null> {
		const file = this.app.app.vault.getFileByPath(path);
		if (!file || this.locked) return null;
		const lines = this.app.read(path).split("\n");
		const heads = lines.map((l, i) => ({ l, i })).filter(({ l }) => new RegExp(`^#{2,3} ${heading}$`).test(l));
		if (!heads.length) return null;
		const head = this.r.pick(heads);
		const level = /^#+/.exec(head.l)?.[0].length ?? 2;
		let end = head.i + 1;
		while (end < lines.length && !(/^(#+) /.exec(lines[end] ?? "")?.[1]?.length && (/^(#+) /.exec(lines[end] ?? "")?.[1]?.length ?? 9) <= level)) end++;
		const body = lines.slice(head.i + 1, end).join("\n");
		const word = `tok${this.nextToken++}y`;
		const at = where === "start" ? head.i + 1 : end;
		lines.splice(at, 0, ...(where === "start" ? ["", `My own ${word} words.`] : [`My own ${word} words.`, ""]));
		await this.app.app.vault.modify(file, lines.join("\n"));
		const real = heading === "Summary" && /^#{3,6} |^- Point c/m.test(body);
		this.tokens.push({ word, where: heading, path, soft: real || heading === "Flashcards", step: this.step });
		this.say(`type ${word} at the ${where} of ${heading}${real ? " (written)" : ""} in ${path}`);
		return word;
	}

	private snapshot(): { files: Record<string, string | Uint8Array>; local: Record<string, unknown>; settings: Record<string, unknown> } {
		const app = this.app.app as Any;
		const files: Record<string, string | Uint8Array> = {};
		for (const [p, f] of app.vault.adapter.files as Map<string, { data: string | Uint8Array }>) files[p] = typeof f.data === "string" ? f.data : new Uint8Array(f.data);
		const own = `${MANIFEST.dir}/data.json`;
		const settings = JSON.parse((files[own] as string) ?? "{}") as Record<string, unknown>;
		delete files[own];
		return { files, local: this.localStorage(), settings };
	}
	cutWrites = true;
	private async cutWrite(app: Any): Promise<void> {
		const { vault } = app;
		const real = vault.process.bind(vault);
		let cut = "";
		vault.process = async (file: Any, change: (md: string) => string) => {
			if (cut) return new Promise(() => undefined);
			const before = await vault.adapter.read(file.path);
			const after = change(before);
			if (after === before) return real(file, () => after);
			cut = file.path;
			vault.adapter.put(file.path, after.slice(0, this.r.pick([0, 0, 40])));
			return new Promise(() => undefined);
		};
		// The minute's write; in any other state one that comes by itself.
		if (this.session.status === "recording" || this.session.status === "paused") void (this.session as Any).flushPartial();
		for (let i = 0; i < 20 && !cut; i++) await tick(2);
		this.say(cut ? `cut off while ${cut} was written` : "nothing was being written");
	}
	/** Obsidian ends (with or without its events) and is opened again after a while. */
	async restart(kind: "quit" | "crash", away: number): Promise<void> {
		// Not in the instant between two writes: that is a matter of a thousandth of a second.
		await tick(3);
		this.say(`${kind}, back after ${away} s (session ${this.session.status}, waiting ${JSON.stringify(this.waiting())})`);
		const old = this.app;
		for (const rec of this.recordings) if (rec.file && this.session.isBusy) rec.refused = true;
		// Every other crash comes while a note is written: Obsidian has emptied the file and not filled it yet.
		if (kind === "crash" && this.cutWrites && this.r.chance(0.5)) await this.cutWrite(old.app);
		if (kind === "quit") {
			const tasks: Promise<unknown>[] = [];
			(old.app.workspace as Any).trigger("quit", { addPromise: (p: Promise<unknown>) => tasks.push(p), add: (fn: () => Promise<unknown>) => tasks.push(fn()), isEmpty: () => tasks.length === 0 });
			// Obsidian says "Saving…" and waits.
			await Promise.all(tasks);
			for (const fn of [...(page.listeners.get("pagehide") ?? [])]) fn();
			await tick(this.r.int(4));
		}
		const kept = this.snapshot();
		const lag = kind === "crash" && this.cutWrites && this.stored.length > 0 && this.r.chance(0.5);
		if (lag) kept.local = this.r.pick(this.stored).local;
		if (lag) this.say("local storage is a while behind");
		const copies = new Map(machine.copies);
		this.stored = [];
		const times = new Map([...((old.app as Any).vault.adapter.files as Map<string, { ctime: number; mtime: number }>)].map(([p, f]) => [p, { ctime: f.ctime, mtime: f.mtime }]));
		old.unload();
		for (const s of machine.started) s.exit(null);
		environment.modals.length = 0;
		this.current = null;
		await this.advance(away);
		// A disk knows when a file was last written, also after a restart.
		const before = (app: Any): void => {
			for (const [p, time] of times) Object.assign(app.vault.adapter.files.get(p) ?? {}, time);
		};
		machine.copies = copies;
		this.app = await startPlugin({ lag, files: kept.files, local: kept.local, settings: kept.settings as Any, before });
		await tick(5);
		this.panel = await this.app.panel();
	}
	/** The plugin is switched off and on in Settings (or updated). */
	async offAndOn(away: number): Promise<void> {
		this.say(`plugin off and on after ${away} s (session ${this.session.status})`);
		const app = this.app.app;
		// "Disabling the plugin during a recording stops and saves it; after that nothing more is started, no summary either."
		if (this.capturing && this.current) for (const rec of this.recordings) if (rec.course === this.current.course && rec.date === this.current.date) rec.noSummary = true;
		for (const rec of this.recordings) if (rec.file && this.session.isBusy) rec.refused = true;
		this.app.unload();
		(app.commands as Any).commands = {};
		environment.modals.length = 0;
		this.current = null;
		await this.advance(away);
		const { default: Plugin } = await import("../src/main");
		const plugin = new (Plugin as Any)(app, MANIFEST);
		this.app = new AppUnderTest(app, plugin);
		await plugin.onload();
		await tick(5);
		this.panel = await this.app.panel();
	}
	waiting(): Any[] {
		return ((this.app.plugin as Any).waiting?.list() ?? []) as Any[];
	}
	async rename(from: string, to: string): Promise<boolean> {
		const app = this.app.app as Any;
		const file = app.vault.getAbstractFileByPath(from);
		if (!file || this.locked || app.vault.getAbstractFileByPath(to)) return false;
		const before = app.vault.config.alwaysUpdateLinks;
		app.vault.config.alwaysUpdateLinks = true;
		try {
			await app.fileManager.renameFile(file, to);
		} finally {
			app.vault.config.alwaysUpdateLinks = before;
		}
		for (const token of this.tokens) if (token.path === from) token.path = to;
		this.say(`rename ${from} to ${to}`);
		return true;
	}
	closeModals(): void {
		for (const m of [...environment.modals].reverse()) {
			this.say(`dialog closed: ${m.titleEl?.textContent ?? m.constructor.name}`);
			m.close();
		}
	}

	// -------------------------------------------------------------- random doings
	private done: Record<string, number> = {};
	async play(steps: number): Promise<void> {
		for (this.step = 1; this.step <= steps; this.step++) {
			const list = this.capturing ? this.inClass() : this.outOfClass();
			const allowed = list.filter(([name]) => !this.options.only || this.options.only.includes(name));
			let at = this.r.next() * allowed.reduce((n, a) => n + a[1], 0);
			const chosen = allowed.find((a) => (at -= a[1]) < 0) ?? allowed[0];
			if (!chosen) continue;
			this.done[chosen[0]] = (this.done[chosen[0]] ?? 0) + 1;
			await chosen[2]();
			this.watch(chosen[0]);
			if (environment.modals.length && this.r.chance(0.7)) await this.answerModal();
			if (this.capturing !== !!this.current && this.current && !this.session.isCapturing) {
				if (!this.capturing) {
					this.say(`the recording ended by itself (${this.session.status})`);
					this.current = null;
				}
			}
		}
	}
	private lost = new Set<string>();
	/** Says at which step a typed word went. */
	private watch(doing: string): void {
		const all = this.notes().map((p) => this.app.read(p)).join("\n");
		for (const token of this.tokens) {
			const n = all.split(token.word).length - 1;
			if (n === 1 || this.lost.has(token.word) || this.gone.has(token.word)) continue;
			if (token.where === "panel" && n === 0 && this.capturing) continue;
			this.lost.add(token.word);
			this.say(`!!! ${token.word} (${token.where}) is there ${n} times after "${doing}"`);
		}
	}
	private async answerModal(): Promise<void> {
		const m = environment.modals.at(-1);
		if (!m) return;
		this.say(`dialog closed: ${m.titleEl?.textContent}`);
		m.close();
		await this.advance(0.1);
	}
	private any(): [string, number, () => Promise<unknown>][] {
		const r = this.r;
		return [
			["type", 8, async () => {
				const notes = this.lectureNotes();
				if (!notes.length) return;
				const path = r.chance(0.6) ? (notes.at(-1) as string) : r.pick(notes);
				const heading = r.pick(["My notes", "My notes", "Summary", "Transcript", "Slides", "Flashcards"]);
				if (heading === "Transcript" && this.capturing && this.session.target?.path === path) return;
				if (heading === "Transcript" && ["transcribing", "finishing", "starting"].includes(this.session.status) && this.session.target?.path === path) return;
				await this.typeInto(path, heading, r.pick(["start", "end"]));
			}],
			["type in course note", 2, async () => {
				const notes = this.notes().filter((p) => !this.lectureNotes().includes(p));
				if (!notes.length || this.locked) return;
				const path = r.pick(notes);
				const file = this.app.app.vault.getFileByPath(path);
				const lines = this.app.read(path).split("\n");
				const word = `tok${this.nextToken++}y`;
				const front = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
				lines.splice(front + r.int(lines.length - front + 1), 0, r.pick([`My own ${word} words.`, `- [ ] do ${word}`, `## Own ${word}`]));
				await this.app.app.vault.modify(file as Any, lines.join("\n"));
				this.tokens.push({ word, where: "course note", path, soft: false, step: this.step });
				this.say(`type ${word} in ${path}`);
			}],
			["whisper", 3, async () => {
				this.whisper = this.whisper !== "ok" && r.chance(0.7) ? "ok" : r.pick(this.options.strict ? (["ok", "dead", "slow"] as const) : (["ok", "dead", "http500", "hang", "slow"] as const));
				machine.serverAnswers = this.whisper !== "dead";
				if (this.whisper === "dead") machine.started.at(-1)?.exit(1);
				this.say(`whisper: ${this.whisper}`);
			}],
			["whisper gone", 1, async () => {
				if (machine.files.has("/usr/local/bin/whisper-server")) machine.files.delete("/usr/local/bin/whisper-server");
				else machine.files.set("/usr/local/bin/whisper-server", 1000);
				if (r.chance(0.5)) machine.started.at(-1)?.exit(1);
				this.say(`whisper program ${machine.files.has("/usr/local/bin/whisper-server") ? "there" : "gone"}`);
			}],
			["whisper crashes", 1, async () => {
				if (this.options.strict) return;
				machine.started.at(-1)?.exit(139);
				this.say("whisper-server crashes");
			}],
			["chat", 3, async () => {
				this.chat = this.chat !== "ok" && r.chance(0.7) ? "ok" : r.pick(this.options.strict ? (["ok", "down", "slow"] as const) : (["ok", "down", "http500", "hang", "slow", "empty"] as const));
				this.say(`chat: ${this.chat}`);
			}],
			["battery", 2, async () => {
				if (!page.battery) return;
				(page.battery as FakeBattery).set(r.pick([0.1, 0.3, 0.45, 0.6, 0.95]), r.chance(0.3));
				this.say(`battery ${(page.battery as FakeBattery).level} ${(page.battery as FakeBattery).charging ? "charging" : ""}`);
			}],
			["quit", 1, () => this.restart("quit", r.pick([5, 40, 600, 7200]))],
			["crash", 1, () => this.restart("crash", r.pick([5, 40, 600, 7200]))],
			["off and on", 1, () => this.offAndOn(r.pick([0, 1, 10, 45]))],
			["disk", this.options.strict || !this.options.disk ? 0 : 3, async () => {
				const broken = (this.app.app.vault.adapter as Any).broken.write as Set<string>;
				const [what, sec] = [r.pick([".md", "attachments", "Courses"]), r.pick([0.5, 1.5])];
				broken.add(what);
				setTimeout(() => broken.delete(what), sec * 1000);
				this.say(`files that cannot be written for ${sec} s: ${what}`);
				if (r.chance(0.6) && this.capturing) await this.stopRecording();
				await this.pass(2, 0.5);
			}],
			["sleep", 1, async () => {
				vi.setSystemTime(Date.now() + 1000 * r.pick([40, 1200, 7200]));
				await this.advance(2);
				this.say("the laptop slept");
			}],
			["own heading", 2, async () => {
				const path = r.pick([...this.lectureNotes(), ""]);
				if (!path || this.locked) return;
				const lines = this.app.read(path).split("\n");
				const heads = lines.map((l, i) => (/^## /.test(l) ? i : -1)).filter((i) => i >= 0);
				const word = `tok${this.nextToken++}y`;
				const sectioned = this.settings.noteMode === "per-course-section";
				if (sectioned) return;
				const at = r.pick([...heads, lines.length]);
				lines.splice(at, 0, `## Own ${word}`, "", `Under ${word}.`.replace(word, "it"), "");
				await this.app.app.vault.modify(this.app.app.vault.getFileByPath(path) as Any, lines.join("\n"));
				this.tokens.push({ word, where: "own heading", path, soft: false, step: this.step });
				this.say(`own heading ${word} before ${lines[at + 4] ?? "the end"} in ${path}`);
			}],
			["rename a course", 1, () => this.renameCourse()],
			["rename a note", 1, () => this.renameNote()],
		];
	}
	private inClass(): [string, number, () => Promise<unknown>][] {
		const r = this.r;
		return [
			["speak", 22, () => this.speak(1 + r.int(8))],
			["silence", 1, () => this.speak(1 + r.int(3), true)],
			["pause", 3, async () => {
				await this.app.command("pause-resume-recording");
				this.say(`pause/resume: ${this.session.status}`);
				await this.pass(r.pick([1, 5, 60]));
			}],
			["mark", 3, async () => {
				if (this.session.status !== "recording") return;
				await this.app.command(r.pick(["mark-important", "mark-confusing"]));
				if (this.current) this.current.marks++;
			}],
			["type a note", 4, async () => {
				const word = `tok${this.nextToken++}y`;
				if (!this.app.plugin.typeNote(`Panel ${word} words`)) return;
				this.tokens.push({ word, where: "panel", path: this.session.target?.path ?? "", soft: false, step: this.step });
				this.say(`note in the panel ${word} (${this.current?.key})`);
			}],
			["stop", 6, () => this.stopRecording()],
			...this.any(),
		];
	}
	private outOfClass(): [string, number, () => Promise<unknown>][] {
		const r = this.r;
		return [
			["record", 16, async () => {
				if (await this.startRecording(r.pick(this.courses))) await this.speak(1 + r.int(9));
			}],
			["wait", 10, () => this.pass(r.pick([1, 3, 10, 30, 120, 600]))],
			["tomorrow", 2, async () => {
				await this.pass(3600 * r.pick([2, 20, 24]), 300);
				this.say(`it is ${this.today()}`);
			}],
			["import audio", 3, () => this.importAudio()],
			["import transcript", 2, () => this.importTranscript()],
			["paste notes", 2, async () => {
				void this.pasteNotes();
				await this.pass(r.pick([1, 30, 60]));
			}],
			["pull slides", this.options.slides ? 2 : 0, async () => {
				this.say("pull slides");
				await this.app.command("pull-canvas-slides");
				await this.pass(r.pick([1, 20]));
			}],
			["choose slides", this.options.slides ? 1 : 0, async () => {
				const notes = this.lectureNotes();
				if (!notes.length) return;
				this.app.open(r.pick(notes));
				if (!this.app.offers("align-slides")) return;
				this.say(`align slides in ${this.app.app.workspace.activeFile?.path}`);
				await this.app.command("align-slides");
				await this.pass(5);
			}],
			["summarize again", 2, () => this.inNote("summarize-lecture-note")],
			["flashcards", 2, () => this.inNote("make-flashcards")],
			["missing parts", 2, () => this.inNote("retranscribe-missing")],
			["catch up", 1, async () => {
				if (this.app.offers("catch-up-waiting")) await this.app.command("catch-up-waiting");
				this.say("catch up on the waiting list");
			}],
			["delete a note", 0.5, () => this.deleteNote()],
			...this.any(),
		];
	}
	async inNote(command: string): Promise<void> {
		const notes = this.lectureNotes();
		if (!notes.length) return;
		const path = this.r.pick(notes);
		this.app.open(path);
		if (!this.app.offers(command)) return;
		this.say(`${command} in ${path} (session ${this.session.status})`);
		await this.app.command(command);
		await this.pass(this.r.pick([1, 5, 30, 120]));
	}
	async importAudio(course = this.r.pick(this.courses)): Promise<void> {
		if (this.session.isBusy) return;
		const rec: Recording = { key: `r${this.recordings.length}`, course, date: this.today(), said: [], marks: 0, file: true };
		const pieces: Piece[] = [];
		for (let i = 3 + this.r.int(12); i > 0; i--) {
			const ids = this.nextWords();
			rec.said.push(...ids);
			pieces.push(...ids.map((w) => ({ id: w, samples: WORD })), { id: 0, samples: GAP_SEC * RATE });
		}
		this.recordings.push(rec);
		const name = this.r.pick([`phone ${rec.key}.m4a`, `phone ${rec.key}.m4a`, "Recording.m4a"]);
		this.say(`import ${name} for ${course} (${rec.key}) [${short(rec.said)}]`);
		const bytes = new TextEncoder().encode(record(pieces)).buffer as ArrayBuffer;
		let over = false;
		void this.session.transcribeAudio(course, rec.date, pcmOf(pieces), { name, bytes }).then(
			() => (over = true),
			(err: Error) => {
				over = true;
				this.say(`import of ${rec.key}: ${err.message}`);
				rec.refused = true;
			},
		);
		for (let i = 0; i < this.r.pick([1, 5, 30, 100]) && !over; i++) await this.advance(2);
	}
	async importTranscript(course = this.r.pick(this.courses)): Promise<void> {
		if (this.session.isBusy) return;
		const rec: Recording = { key: `r${this.recordings.length}`, course, date: this.today(), said: [], marks: 0, imported: "captions" };
		const segments = [];
		for (let i = 0, n = 3 + this.r.int(12); i < n; i++) {
			const ids = this.nextWords();
			rec.said.push(...ids);
			segments.push({ start: i * 6.5, end: i * 6.5 + 5.5, text: `${wordsText(ids)}.` });
		}
		this.recordings.push(rec);
		this.say(`import a transcript for ${course} (${rec.key}) [${short(rec.said)}]`);
		void this.app.plugin.importCaptions(course, rec.date, segments, "").catch((err: Error) => this.say(`transcript of ${rec.key}: ${err.message}`));
		await this.pass(this.r.pick([1, 10, 60]));
	}
	async renameCourse(): Promise<void> {
		const at = this.r.int(this.courses.length);
		const from = this.courses[at] as string;
		const to = `${from.replace(/ v\d+$/, "")} v${this.step}`;
		this.say(`rename the course ${from} to ${to} (session ${this.session.status})`);
		try {
			await this.app.plugin.renameCourse(from, to);
		} catch (err) {
			this.say(`rename: ${(err as Error).message}`);
			return;
		}
		this.courses[at] = to;
		for (const rec of this.recordings) if (rec.course === from || this.names.get(rec.course)?.has(from)) this.names.set(rec.course, (this.names.get(rec.course) ?? new Set()).add(to));
	}
	/** Files cannot be written now: the student cannot type either. */
	get locked(): boolean {
		return ((this.app.app.vault.adapter as Any).broken.write as Set<string>).size > 0;
	}
	async pasteNotes(): Promise<void> {
		const course = this.r.pick(this.courses);
		const { importNotesAsLecture } = await import("../src/import");
		const words = [`tok${this.nextToken++}y`, `tok${this.nextToken++}y`, `tok${this.nextToken++}y`];
		const text = `Pasted ${words[0]} notes\n\n- [ ] pasted ${words[1]} task\n\n## ${words[2]}\n\nmore`;
		this.say(`paste notes for ${course}: ${words.join(", ")}`);
		try {
			const out = await importNotesAsLecture(this.app.plugin, { course, date: this.today(), text, matchSlides: "off", summarize: this.r.chance(0.4) });
			for (const word of words) this.tokens.push({ word, where: "pasted notes", path: out.target.path, soft: false, step: this.step });
		} catch (err) {
			this.say(`pasting: ${(err as Error).message}`);
		}
	}
	async renameNote(): Promise<void> {
		const notes = this.lectureNotes();
		if (!notes.length) return;
		const path = this.r.pick(notes);
		const dir = path.slice(0, path.lastIndexOf("/"));
		if (this.settings.noteMode === "per-course-section") return;
		await this.rename(path, `${dir}/${path.slice(path.lastIndexOf("/") + 1, -3)} ${this.r.pick(["Sorting", "Intro", "Proofs"])} ${this.step}.md`);
	}
	async deleteNote(): Promise<void> {
		const notes = this.lectureNotes();
		if (!notes.length || this.locked || this.settings.noteMode === "per-course-section") return;
		const path = this.r.pick(notes);
		const text = this.app.read(path);
		if (this.session.isBusy && this.session.target?.path === path) return;
		if (this.waiting().some((e) => e.path === path)) return;
		await this.app.app.vault.delete(this.app.app.vault.getFileByPath(path) as Any);
		for (const token of this.tokens) if (text.includes(token.word)) this.gone.add(token.word);
		this.recordings = this.recordings.filter((rec) => !rec.said.some((id) => text.includes(`x${id}x`)));
		this.deleted.add(path);
		this.say(`delete ${path}`);
	}

	// -------------------------------------------------------------------- the end
	async finish(): Promise<void> {
		this.step = 9999;
		this.watch("play");
		this.say(`everything is back (whisper ${this.whisper}, chat ${this.chat}); session ${this.session.status}`);
		this.whisper = "ok";
		machine.serverAnswers = true;
		this.chat = "ok";
		(this.app.app.vault.adapter as Any).broken.write.clear();
		machine.files.set("/usr/local/bin/whisper-server", 1000);
		(page.battery as Any)?.set(1, true);
		if (this.capturing) await this.stopRecording();
		this.closeModals();
		for (let i = 0; i < 300; i++) {
			await this.pass(60, 10);
			this.closeModals();
			this.watch("waiting");
			if (!this.session.isBusy && !this.waiting().length && i > 3 && !(this.app.app as Any).localStorage.get("lecture-companion-open-recording")) break;
		}
	}
	/** What the notices tell the student to do for what was given up. */
	async byHand(): Promise<void> {
		for (const path of this.lectureNotes()) {
			if (!/Not transcribed \((?![\d:]+–end)/.test(this.app.read(path))) continue;
			this.soft.push(`by hand: missing parts of ${path}`);
			this.say(`by hand: retranscribe-missing in ${path}`);
			this.app.open(path);
			await this.app.command("retranscribe-missing");
			for (let i = 0; i < 60; i++) {
				await this.pass(30, 10);
				this.closeModals();
				if (!this.session.isBusy && !this.waiting().length && !this.app.stuckNotices().length) break;
			}
		}
	}

	/** Lectures that have no summary are summarized by hand, as their notices say. */
	async summarizeByHand(): Promise<void> {
		for (const path of this.lectureNotes()) {
			const text = this.app.read(path);
			if (/^### Transcript$/m.test(text)) continue;
			const ids = [...text.matchAll(/\bx(\d+)x\b/g)].map((m) => Number(m[1]));
			if (ids.length < 9 * WORDS_IN || ids.some((id) => text.includes(`c${id}c`))) continue;
			this.soft.push(`by hand: summary of ${path}`);
			this.say(`by hand: summary of ${path}`);
			this.app.open(path);
			await this.app.command("summarize-lecture-note");
			for (let i = 0; i < 30; i++) {
				await this.pass(20, 10);
				if (!this.session.isBusy) break;
			}
		}
	}

	verdict(): string[] {
		const wrong: string[] = [];
		const notes = this.notes().map((path) => ({ path, text: this.app.read(path) }));
		const all = notes.map((n) => n.text).join("\n");
		const count = (word: string, text = all): number => text.split(word).length - 1;
		if (this.session.isBusy) wrong.push(`the session is still ${this.session.status}`);
		if (this.waiting().length) wrong.push(`still waiting: ${JSON.stringify(this.waiting())}`);
		if ((this.app.app as Any).localStorage.get("lecture-companion-open-recording")) wrong.push(`the journal still has a recording: ${(this.app.app as Any).localStorage.get("lecture-companion-open-recording")}`);
		for (const token of this.tokens) {
			const n = count(token.word);
			if (n === 1 || this.gone.has(token.word)) continue;
			const line = `typed word ${token.word} (${token.where}, step ${token.step}) is there ${n} times`;
			(token.soft && n === 0 ? this.soft : wrong).push(line);
		}
		// Every recording by its first sentence: where it is, below which audio, whole and in order.
		const seen = new Map<number, number>();
		for (const m of all.matchAll(/\bx(\d+)x\b/g)) seen.set(Number(m[1]), (seen.get(Number(m[1])) ?? 0) + 1);
		const audio = this.app.paths().filter((p) => /\.(webm|m4a|mp3)$/.test(p));
		for (const rec of this.recordings) {
			if (!rec.said.length) continue;
			const missing = rec.said.filter((id) => !seen.get(id));
			if (rec.refused && missing.length === rec.said.length) continue;
			const twice = rec.said.filter((id) => (seen.get(id) ?? 0) > 1);
			if (missing.length) wrong.push(`${rec.key} (${rec.course} ${rec.date}): words ${short(missing)} of ${short(rec.said)} are in no note`);
			// "Up to a second of audio on either side is sent again and a word at an edge can appear twice."
			const runs: number[][] = [];
			for (const id of twice) (runs.at(-1)?.at(-1) === id - 1 ? (runs.at(-1) as number[]) : (runs.push([]), runs.at(-1) as number[])).push(id);
			for (const run of runs) (run.length > 4 ? wrong : this.soft).push(`${rec.key}: words ${run.join(",")} are there twice`);
			const home = notes.filter((n) => rec.said.some((id) => n.text.includes(`x${id}x`)));
			if (home.length > 1) wrong.push(`${rec.key} is in several notes: ${home.map((n) => n.path).join(", ")}`);
			const note = home[0];
			if (note) {
				const order = [...note.text.matchAll(/\bx(\d+)x\b/g)].map((m) => Number(m[1])).filter((id) => rec.said.includes(id));
				const back = order.findIndex((id, i) => i > 0 && id < (order[i - 1] as number) - 4);
				if (back > 0) wrong.push(`${rec.key}: out of order: ${order.slice(Math.max(0, back - 5), back + 5).join(",")}`);
				if (!this.rightPlace(rec, note.path, note.text)) wrong.push(`${rec.key} (${rec.course} ${rec.date}) is in ${note.path}`);
			}
			const own = audio.filter((p) => rec.said.some((id) => new TextDecoder("latin1").decode(this.app.app.vault.adapter.files.get(p)?.data as Any).includes(`${id}:`) && new RegExp(`(^|;)${id}:`).test(new TextDecoder("latin1").decode(this.app.app.vault.adapter.files.get(p)?.data as Any))));
			if (this.settings.keepAudio !== false && !rec.imported) {
				if (own.length !== 1) wrong.push(`${rec.key} has ${own.length} audio files: ${own.join(", ")}`);
				for (const p of own) {
					const name = p.split("/").pop() ?? p;
					// Two courses can each have a "Recording.m4a": the link in a course's note is to the course's own.
					const twins = audio.filter((a) => a.endsWith(`/${name}`)).length > 1;
					const holding = notes.filter((n) => (n.text.includes(`![[${name}`) && (!twins || n.path.startsWith(p.split("/").slice(0, 2).join("/") + "/"))) || n.text.includes(`![[${p}`));
					const embeds = holding.reduce((n, h) => n + count(`![[${name}`, h.text) + (name === p ? 0 : count(`![[${p}`, h.text)), 0);
					if (embeds !== 1) wrong.push(`${rec.key}: ${p} is embedded ${embeds} times (${holding.map((h) => h.path).join(", ")})`);
					else if (note && holding[0]?.path !== note.path) wrong.push(`${rec.key}: ${p} is embedded in ${holding[0]?.path}, its words are in ${note.path}`);
					else if (note) {
						// The words stand below their own recording.
						const before = note.text.slice(0, note.text.indexOf(`x${rec.said.find((id) => seen.get(id))}x`));
						const last = [...before.matchAll(/!\[\[([^\]|]+\.(?:webm|m4a|mp3))/g)].at(-1)?.[1];
						if (last && last.split("/").pop() !== name) wrong.push(`${rec.key}: its words stand below ${last}, not ${name}`);
					}
				}
			}
		}
		for (const { path, text } of notes) {
			// The line about the end of a recording that was cut off stays when nothing more is in it (docs/guide.md).
			if (/Not transcribed \((?![\d:]+–end)/.test(text) && !(this.options.strict && this.recordings.some((rec) => rec.noSummary && rec.said.some((id) => text.includes(`x${id}x`))))) wrong.push(`${path} still has a missing part`);
			const sectioned = /^### Transcript$/m.test(text);
			const parts = sectioned ? text.split(/^(?=## )/m) : [text];
			for (const part of parts) {
				if (!/^#{2,3} Transcript$/m.test(part)) continue;
				for (const h of ["Summary", "Transcript", "My notes"]) {
					const n = [...part.matchAll(new RegExp(`^#{2,3} ${h}$`, "gm"))].length;
					if (n > 1 || (n === 0 && !sectioned)) wrong.push(`${path}: ${n} sections ${h}`);
				}
				if (/will be written|_Summary pending|_No transcript/.test(part)) this.soft.push(`${path}: a placeholder is left: ${/.*(?:will be written|pending|No transcript).*/.exec(part)?.[0]}`);
				const ids = [...part.matchAll(/\bx(\d+)x\b/g)].map((m) => Number(m[1]));
				const uncovered = ids.filter((id) => !part.includes(`c${id}c`));
				// Without what the student has typed there since: at Stop the lecture was as long as what was said.
				const heard = cleanTranscript(part.split(/^#{2,3} Transcript$/m)[1]?.split(/^#{2,3} /m)[0] ?? "", false).replace(/\s*\btok\d+y\b/g, "");
				if (this.settings.summarizeOnStop !== false && ids.length >= 9 * WORDS_IN && !tooShortToSummarize(heard) && uncovered.length && !this.recordings.some((rec) => rec.noSummary && rec.said.some((id) => ids.includes(id)))) (uncovered.length === ids.length && (this.options.strict || !sectioned) ? wrong : this.soft).push(`${path}: the summary misses ${short(uncovered)} of ${short(ids)}`);
			}
		}
		for (const { path, text } of notes) {
			const lectures = /^### Transcript$/m.test(text) ? text.split(/^(?=## )/m) : [text];
			for (const part of lectures) {
				const decks = [...part.matchAll(/^!\[\[([^\]|]+\.pdf)\]\]/gm)].map((m) => m[1]);
				if (new Set(decks).size !== decks.length) wrong.push(`${path}: a deck is there twice: ${decks.join(", ")}`);
				if ([...part.matchAll(/^#{2,3} Flashcards$/gm)].length > 1) wrong.push(`${path}: two sections Flashcards`);
				if ([...part.matchAll(/^#{2,3} Slides$/gm)].length > 1) wrong.push(`${path}: two sections Slides`);
			}
			const todo = [...text.matchAll(/^- \[.\] .*?sheet (\w+d) on/gm)].map((m) => m[1]);
			if (new Set(todo).size !== todo.length) wrong.push(`${path}: a deadline is there twice: ${todo.join(", ")}`);
			const links = [...text.matchAll(/^- \[\[([^\]|]+)\|[\d-]+ (?:lecture|meeting)\]\]/gm)].map((m) => m[1]);
			if (new Set(links).size !== links.length) wrong.push(`${path}: a lecture is linked twice: ${links.join(", ")}`);
			if (this.settings.noteMode !== "per-course-section") for (const link of links) if (!this.app.has(`${link}.md`) && !this.deleted.has(`${link}.md`)) wrong.push(`${path}: the link ${link} leads nowhere`);
		}
		const files = this.app.paths().filter((p) => /\/attachments\//.test(p));
		for (const { path, text } of notes) for (const m of text.matchAll(/!\[\[([^\]|]+\.(?:webm|m4a|pdf))\]\]/g)) if (!files.some((f) => f.endsWith(`/${m[1]?.split("/").pop()}`))) wrong.push(`${path}: the embed ${m[1]} leads nowhere`);
		const stuck = this.app.stuckNotices();
		if (stuck.length) this.soft.push(`notices that stay: ${stuck.join(" / ")}`);
		return wrong;
	}
	/** Set by the actions that move or rename: the course names that belong to a recording. */
	names = new Map<string, Set<string>>();
	private deleted = new Set<string>();
	private rightPlace(rec: Recording, path: string, text: string): boolean {
		const names = [rec.course, ...(this.names.get(rec.course) ?? [])];
		if (this.settings.noteMode === "per-course-section") {
			const at = text.indexOf(`x${rec.said[0]}x`);
			const heading = [...text.slice(0, at < 0 ? 0 : at).matchAll(/^## (.*)$/gm)].at(-1)?.[1] ?? "";
			return heading.includes(rec.date) && names.some((n) => path.includes(n));
		}
		const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
		return fm.includes(`date: ${rec.date}`) && names.some((n) => fm.includes(`course: "${n}"`) || new RegExp(`^course: ${n}$`, "m").test(fm));
	}
}
void FakeRecorder;
