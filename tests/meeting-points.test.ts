// Review of the merge of the cut between words, the loop guard, the summary in parts and the
// crash recovery: the places where they meet, driven through the session itself (tests/together
// drives the pipeline alone). A recorder, a vault, a journal and a whisper-server in memory, as in
// tests/crash.test.ts; the whisper-server here also says what each request carried.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Chunker, type AudioChunk } from "../src/core/audio/chunker";
import { sectionBody, SECTION_TRANSCRIPT, upsertSection } from "../src/core/notes";
import { parseOpenRecording, recoverInterrupted, type AudioSink, type RecordingJournal, type RecoveryIO } from "../src/core/recording";
import { applyGapFills, fillGaps } from "../src/core/retranscribe";
import { findGaps, gapLine, hasGaps } from "../src/core/transcript";
import type LectureCompanionPlugin from "../src/main";
import type { LectureRecorder, RecorderCallbacks, RecorderOptions } from "../src/recorder";
import { LectureSession } from "../src/session";
import { DEFAULT_SETTINGS } from "../src/settings";

const RATE = 16000;
const SENTENCE = "If light can behave like a particle, then a particle should behave like a wave.";
const LOOP = `${SENTENCE} ${SENTENCE} ${SENTENCE} ${SENTENCE}`;
const REAL = "Louis de Broglie turned the idea around.";

/**
 * A lecturer who never pauses: words of 0.4 s with 0.05 s between them, and a breath of 0.3 s
 * ending at each of `breaths` (seconds). No pause is long enough to end a chunk (0.7 s).
 */
function talk(seconds: number, breaths: number[]): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) {
		const t = i / RATE;
		if (breaths.some((b) => t >= b - 0.3 && t < b)) continue;
		if (t % 0.45 < 0.4) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
	}
	return out;
}

/** The chunks a recording of `pcm` is cut into with the default settings, the last one at Stop. */
function chunksOf(pcm: Float32Array): AudioChunk[] {
	const chunker = new Chunker({ sampleRate: RATE });
	const out: AudioChunk[] = [];
	for (let i = 0; i < pcm.length; i += RATE / 10) out.push(...chunker.push(pcm.subarray(i, Math.min(pcm.length, i + RATE / 10))));
	const last = chunker.flush();
	if (last) out.push(last);
	return out;
}

async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 2000; i++) {
		if (done()) return;
		await new Promise((r) => setTimeout(r, 1));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/** One request as the whisper-server saw it. */
interface Request {
	n: number;
	/** The `prompt` field; undefined when the request carried none. */
	prompt: string | undefined;
	/** Seconds of audio in the WAV. */
	seconds: number;
}

interface Reply {
	status: number;
	text: string;
}

const says = (text: string, seconds: number): Reply => ({ status: 200, text: JSON.stringify({ text: ` ${text}`, segments: [{ start: 0, end: seconds, text: ` ${text}` }] }) });
const down: Reply = { status: 500, text: "model crashed" };

/** Reads the prompt and the length of the audio out of a multipart request body. */
function readRequest(n: number, body: ArrayBuffer): Request {
	const bytes = new Uint8Array(body);
	let riff = -1;
	for (let i = 0; i + 3 < bytes.length; i++) {
		if (bytes[i] === 0x52 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0x46 && bytes[i + 3] === 0x46) {
			riff = i;
			break;
		}
	}
	if (riff < 0) throw new Error("no WAV in the request");
	const head = new TextDecoder().decode(bytes.subarray(0, riff));
	const prompt = /name="prompt"\r\n\r\n([\s\S]*?)\r\n--/.exec(head)?.[1];
	const dataBytes = new DataView(body, riff + 40, 4).getUint32(0, true);
	return { n, prompt, seconds: dataBytes / 2 / RATE };
}

class World {
	notes = new Map<string, string>();
	files = new Map<string, number[]>();
	stored: string | null = null;
	requests: Request[] = [];
	whisper: (request: Request) => Promise<Reply> = async (r) => says(`Part ${r.n}.`, r.seconds);
	notePath = "Courses/Phys/2026-11-18.md";

	journal: RecordingJournal = {
		read: () => parseOpenRecording(this.stored === null ? null : (JSON.parse(this.stored) as unknown)),
		write: (entry) => {
			this.stored = entry === null ? null : JSON.stringify(entry);
		},
	};

	vault = {
		readSection: async (target: { path: string }, heading: string) => {
			const md = this.notes.get(target.path);
			return md === undefined ? null : sectionBody(md, heading);
		},
		writeSection: async (target: { path: string }, heading: string, body: string, mode: "append" | "replace") => {
			this.notes.set(target.path, upsertSection(this.notes.get(target.path) ?? "", heading, body, mode));
		},
		// As the vault does: a name that is taken gets a number.
		attachmentPath: async (name: string) => {
			let path = `Courses/Phys/attachments/${name}`;
			for (let i = 1; this.files.has(path); i++) path = `Courses/Phys/attachments/${name.replace(/(\.[^.]+)$/, ` ${i}$1`)}`;
			return path;
		},
		createBinary: async (path: string, data: ArrayBuffer) => {
			this.files.set(path, [...new Uint8Array(data)]);
		},
		audioSink: (path: string): AudioSink => ({
			append: async (data) => {
				this.files.set(path, [...(this.files.get(path) ?? []), ...new Uint8Array(data)]);
			},
			size: async () => this.files.get(path)?.length ?? null,
		}),
		fileSize: async (path: string) => this.files.get(path)?.length ?? null,
		removeFile: async (path: string) => {
			this.files.delete(path);
		},
		journal: () => this.journal,
	};

	recoveryIO: RecoveryIO = {
		fileSize: (path) => this.vault.fileSize(path),
		readSection: (target, heading) => this.vault.readSection(target, heading),
		writeSection: (target, heading, body) => this.vault.writeSection(target, heading, body, "replace"),
		removeFile: (path) => this.vault.removeFile(path),
	};

	plugin(): LectureCompanionPlugin {
		const fake = {
			offerFlashcards: () => undefined,
			settings: { ...DEFAULT_SETTINGS, chunkSeconds: 20, silenceCutMs: 700, summarizeOnStop: false, alignSlides: false, keepAudio: true },
			vault: this.vault,
			startServer: async () => "http://127.0.0.1:1",
			learnCourseAlias: async () => undefined,
			courseNamed: (name: string) => name.trim(),
			ensureLectureNote: async () => {
				if (!this.notes.has(this.notePath)) this.notes.set(this.notePath, "## Summary\n\n_No summary yet._\n\n## Transcript\n\n_No transcript yet._\n");
				return { path: this.notePath };
			},
			courseVocabulary: async () => [],
			server: { ensureRunning: async () => "http://127.0.0.1:1", touch: () => undefined },
			http: async (opts: { url: string; body: ArrayBuffer }) => {
				const request = readRequest(this.requests.length + 1, opts.body);
				this.requests.push(request);
				const res = await this.whisper(request);
				return { status: res.status, headers: {}, text: res.text, arrayBuffer: new ArrayBuffer(0) };
			},
			matchSlidesForSession: async () => undefined,
			readOwnDecks: async () => [],
			alignSlidesInNote: async () => 0,
			recoverInterruptedRecording: async (force = false) => {
				await recoverInterrupted(this.journal, this.recoveryIO, Date.now(), { force });
			},
		};
		return fake as unknown as LectureCompanionPlugin;
	}

	transcript(): string {
		return sectionBody(this.notes.get(this.notePath) ?? "", SECTION_TRANSCRIPT) ?? "";
	}

	/** Names of the audio files, in the order the recordings were started. */
	audioNames(): string[] {
		return [...this.files.keys()].map((p) => p.split("/").pop() ?? "");
	}
}

class FakeRecorder implements LectureRecorder {
	active = false;
	private keepAudio = false;
	private cb?: RecorderCallbacks;

	audioFormat() {
		return { mime: "audio/webm;codecs=opus", extension: "webm" };
	}

	async start(options: RecorderOptions, cb: RecorderCallbacks): Promise<void> {
		this.active = true;
		this.keepAudio = options.keepAudio;
		this.cb = cb;
	}

	pause(): void {}
	resume(): void {}

	async stop(): Promise<void> {
		if (!this.active) return;
		if (this.keepAudio) this.cb?.onAudio?.(new Blob([new Uint8Array([99])]));
		this.active = false;
	}

	/** The microphone hears `pcm`, in the 100 ms frames the worklet delivers. */
	hear(pcm: Float32Array): void {
		for (let i = 0; i < pcm.length; i += RATE / 10) this.cb?.onFrame(pcm.subarray(i, Math.min(pcm.length, i + RATE / 10)));
	}
}

describe("the session, where the cut between words, the loop guard and the crash recovery meet", () => {
	beforeEach(() => {
		vi.stubGlobal("window", {
			setInterval: () => 0,
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const idle = (session: LectureSession): Promise<void> => until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");

	it("a looped answer whose second request fails, then a chunk that fails: one line, for that chunk only, and its audio is asked for again from the file", async () => {
		// Three cuts at a breath, none at 20 s: 0 to 17.375, to 35.375, to 52.85, and the rest at Stop.
		const pcm = talk(60, [17.5, 35.5, 53]);
		const chunks = chunksOf(pcm);
		expect(chunks.map((c) => c.cut)).toEqual(["limit", "limit", "limit", "end"]);
		const [c1, c2, c3] = chunks;
		if (!c1 || !c2 || !c3) throw new Error("the recording was not cut as expected");
		expect(Number.isInteger(c2.startSec) || Number.isInteger(c2.endSec)).toBe(false); // between words, not on a second

		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		world.whisper = async (r) => {
			if (r.n === 1) return says(`${REAL} ${LOOP}`, r.seconds); // the first chunk loops
			if (r.n === 2) return down; // its second request, without a prompt
			if (r.n === 3 || r.n === 4) return down; // the second chunk and its retry
			return says(r.n === 5 ? "Third part." : "The end.", r.seconds);
		};
		await session.start("Phys", "2026-11-18");
		recorder.hear(pcm);
		await idle(session);
		await session.stop();

		// Six requests: the first two chunks twice each, with exactly the same audio both times.
		const length = (i: number): number => (chunks[i]?.pcm.length ?? 0) / RATE;
		expect(world.requests.map((r) => r.seconds)).toEqual([length(0), length(0), length(1), length(1), length(2), length(3)]);
		expect(length(0) + length(1) + length(2) + length(3)).toBe(60);
		expect(world.requests[1]?.prompt).toBeUndefined(); // the request without a prompt
		expect(world.requests[2]?.prompt).toBeUndefined(); // after a loop the next chunk starts without the transcript
		// Only the chunk that was never answered is missing; the looped one has its first answer, once.
		expect(session.gaps).toEqual([{ start: c2.startSec, end: c2.endSec }]);
		const name = world.audioNames()[0] ?? "";
		expect(world.transcript().split("\n\n")).toEqual([
			`![[${name}]]`,
			`**[0:00]** ${REAL} ${SENTENCE}`,
			"**[0:17]** ⚠ Not transcribed (0:17–0:36)",
			"**[0:35]** Third part. The end.",
		]);
		expect(world.journal.read()).toBeNull();

		// "Transcribe the missing parts again": the line holds whole seconds, widened outwards, so the
		// request covers all of the chunk and at most a second of its neighbours on each side.
		const sent: number[] = [];
		const result = await fillGaps(world.transcript(), {
			sampleRate: RATE,
			loadAudio: async (link) => (link === name ? pcm : null),
			transcribe: async (wav) => {
				const seconds = (wav.byteLength - 44) / 2 / RATE;
				sent.push(seconds);
				return { text: "The missing part.", segments: [{ start: 0.4, end: seconds - 0.4, text: "The missing part." }] };
			},
		});
		expect(sent).toEqual([19]); // 0:17 to 0:36
		expect(sent[0]).toBeGreaterThanOrEqual(c2.endSec - c2.startSec);
		expect(Math.floor(c2.startSec)).toBe(17);
		expect(Math.ceil(c2.endSec)).toBe(36);
		expect(result).toMatchObject({ found: 1, filled: 1, failedAgain: 0, noAudio: 0 });
		expect(applyGapFills(world.transcript(), result.fills).split("\n\n")).toEqual([`![[${name}]]`, `**[0:00]** ${REAL} ${SENTENCE}`, "**[0:17]** The missing part.", "**[0:35]** Third part. The end."]);
	});

	it("unloading while the request without a prompt is in flight: the chunk is a line, and neither answer becomes text when the request ends", async () => {
		const pcm = talk(30, [17.5]);
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		let serverStopped: (error: Error) => void = () => undefined;
		world.whisper = (r) => (r.n === 1 ? Promise.resolve(says(LOOP, r.seconds)) : new Promise((_resolve, reject) => (serverStopped = reject)));
		await session.start("Phys", "2026-11-18");
		recorder.hear(pcm);
		await until(() => world.requests.length === 2, "the request without a prompt");
		expect(world.requests[1]?.prompt).toBeUndefined();

		await session.dispose();
		const name = world.audioNames()[0] ?? "";
		const saved = `![[${name}]]\n\n**[0:00]** ⚠ Not transcribed (0:00–0:30)`;
		expect(world.transcript()).toBe(saved);
		expect(session.status).toBe("done");
		expect(world.journal.read()).toBeNull();

		// The whisper-server is stopped with the plugin, and the request ends in an error.
		serverStopped(new Error("ECONNRESET"));
		await idle(session);
		expect(session.segments).toEqual([]);
		expect(world.requests).toHaveLength(2);
		expect(world.transcript()).toBe(saved);
		expect(findGaps(world.transcript())).toMatchObject([{ start: 0, end: 30, audio: name }]);
	});

	it("pressing Stop while the request without a prompt is in flight waits for it and writes its answer", async () => {
		const pcm = talk(30, [17.5]);
		const world = new World();
		const recorder = new FakeRecorder();
		const session = new LectureSession(world.plugin(), recorder);
		let answer: (reply: Reply) => void = () => undefined;
		world.whisper = (r) => {
			if (r.n === 1) return Promise.resolve(says(LOOP, r.seconds));
			if (r.n === 2) return new Promise((resolve) => (answer = resolve));
			return Promise.resolve(says("The end.", r.seconds));
		};
		await session.start("Phys", "2026-11-18");
		recorder.hear(pcm);
		await until(() => world.requests.length === 2, "the request without a prompt");

		const stopping = session.stop();
		await new Promise((r) => setTimeout(r, 5));
		expect(session.status).toBe("finishing");
		expect(world.requests).toHaveLength(2); // the rest of the recording waits its turn
		answer(says(REAL, world.requests[1]?.seconds ?? 0));
		await stopping;

		expect(world.requests.map((r) => r.prompt)).toEqual([undefined, undefined, REAL]);
		expect((world.requests[0]?.seconds ?? 0) + (world.requests[2]?.seconds ?? 0)).toBeCloseTo(30, 6);
		expect(world.transcript()).toBe(`![[${world.audioNames()[0] ?? ""}]]\n\n**[0:00]** ${REAL} The end.`);
		expect(hasGaps(world.transcript())).toBe(false);
		expect(session.status).toBe("done");
		expect(world.journal.read()).toBeNull();
	});

	it("a second recording into the same note starts without the first one's transcript, and each recording's missing part is filled from its own audio", async () => {
		const pcm = talk(30, [17.5]);
		const world = new World();
		const plugin = world.plugin();
		// In both recordings the first chunk is answered and the rest, sent at Stop, fails twice.
		world.whisper = async (r) => (r.n === 1 ? says("First recording.", r.seconds) : r.n === 4 ? says("Second recording.", r.seconds) : down);

		for (const _ of [1, 2]) {
			const recorder = new FakeRecorder();
			const session = new LectureSession(plugin, recorder);
			await session.start("Phys", "2026-11-18");
			recorder.hear(pcm);
			await idle(session);
			await session.stop();
			expect(session.status).toBe("done");
		}

		expect(world.requests).toHaveLength(6);
		// The loop guard and the transcript tail of the second recording know nothing of the first.
		expect(world.requests[3]?.prompt).toBeUndefined();
		const [first, second] = world.audioNames();
		expect(first).not.toBe(second);
		const line = gapLine({ start: 17, end: 30 });
		expect(world.transcript().split("\n\n")).toEqual([`![[${first}]]`, "**[0:00]** First recording.", line, `![[${second}]]`, "**[0:00]** Second recording.", line]);
		expect(findGaps(world.transcript()).map((g) => g.audio)).toEqual([first, second]);

		// The first recording's file cannot be read any more; the second one's can.
		const loads: string[] = [];
		const result = await fillGaps(world.transcript(), {
			sampleRate: RATE,
			loadAudio: async (link) => {
				loads.push(link);
				return link === second ? pcm : null;
			},
			transcribe: async (wav) => {
				const seconds = (wav.byteLength - 44) / 2 / RATE;
				return { text: "The rest of the second recording.", segments: [{ start: 0.4, end: seconds - 0.4, text: "The rest of the second recording." }] };
			},
		});
		expect(loads).toEqual([first, second]);
		expect(result).toMatchObject({ found: 2, filled: 1, failedAgain: 0, noAudio: 1 });
		// The text goes under the recording it was said in; the first recording's line stays as it is.
		expect(applyGapFills(world.transcript(), result.fills).split("\n\n")).toEqual([
			`![[${first}]]`,
			"**[0:00]** First recording.",
			line,
			`![[${second}]]`,
			"**[0:00]** Second recording.",
			"**[0:17]** The rest of the second recording.",
		]);
	});
});

describe("two recordings in one note, the second without a kept audio file", () => {
	beforeEach(() => {
		vi.stubGlobal("window", {
			setInterval: () => 0,
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("does not fill the second recording's missing part from the first recording's audio", async () => {
		const pcm = talk(30, [17.5]);
		const world = new World();
		const plugin = world.plugin();
		// In both recordings the first chunk is answered and the rest, sent at Stop, fails twice.
		world.whisper = async (r) => (r.n === 1 ? says("First recording.", r.seconds) : r.n === 4 ? says("Second recording.", r.seconds) : down);
		for (const keepAudio of [true, false]) {
			plugin.settings.keepAudio = keepAudio;
			const recorder = new FakeRecorder();
			const session = new LectureSession(plugin, recorder);
			await session.start("Phys", "2026-11-18");
			recorder.hear(pcm);
			await until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");
			await session.stop();
			expect(session.status).toBe("done");
		}
		const names = world.audioNames();
		expect(names).toHaveLength(1);
		const first = names[0] ?? "";
		const line = gapLine({ start: 17, end: 30 });
		// The second recording has no embed of its own: its lines follow the first one's.
		expect(world.transcript().split("\n\n")).toEqual([`![[${first}]]`, "**[0:00]** First recording.", line, "**[0:00]** Second recording.", line]);
		// Its times start again at 0:00, which is how it is told from the recording embedded above it.
		expect(findGaps(world.transcript()).map((g) => g.audio)).toEqual([first, null]);

		const result = await fillGaps(world.transcript(), {
			sampleRate: RATE,
			loadAudio: async () => pcm,
			transcribe: async (wav) => {
				const seconds = (wav.byteLength - 44) / 2 / RATE;
				return { text: "The rest of the first recording.", segments: [{ start: 0.4, end: seconds - 0.4, text: "The rest of the first recording." }] };
			},
		});
		expect(result).toMatchObject({ found: 2, filled: 1, failedAgain: 0, noAudio: 1 });
		// The first recording's words are written once, under the first recording; the other line stays.
		expect(applyGapFills(world.transcript(), result.fills).split("\n\n")).toEqual([`![[${first}]]`, "**[0:00]** First recording.", "**[0:17]** The rest of the first recording.", "**[0:00]** Second recording.", line]);
	});

	it("reads a mark set before the first words as part of the same recording", () => {
		// A mark set at 0:01, before the first paragraph, is written after it: its time is earlier, the recording is the same.
		const section = ["![[a.webm]]", "", "**[0:03]** First words.", "", "**[0:01]** ⭐ Important", "", gapLine({ start: 5, end: 9 }), "", "**[0:09]** More.", "", gapLine({ start: 9, end: 12 })].join("\n");
		expect(findGaps(section).map((g) => g.audio)).toEqual(["a.webm", "a.webm"]);
		// A second embed starts a new recording, whatever the times.
		expect(findGaps(`${section}\n\n![[b.webm]]\n\n${gapLine({ start: 0, end: 4 })}`).map((g) => g.audio)).toEqual(["a.webm", "a.webm", "b.webm"]);
	});

	it.todo("known gap: a second recording without audio whose first line is later than the last line of the first recording cannot be told from it (the note holds nothing that separates them)");
});

describe("unloading the plugin while a stopped recording is still being transcribed", () => {
	beforeEach(() => {
		vi.stubGlobal("window", {
			setInterval: () => 0,
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	// Long enough to be summarized: 300 different words in the first chunk.
	const LONG = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");

	/**
	 * A plugin that summarizes at Stop, with a chat model and a slide matcher that count what they
	 * are asked. The slide matcher answers when `slides.wait` does (at once, unless a test holds it).
	 */
	function summarizing(world: World): { plugin: LectureCompanionPlugin; chats: () => number; matches: () => number; aligns: () => number; slides: { wait: Promise<void> } } {
		let chats = 0;
		let matches = 0;
		let aligns = 0;
		const slides = { wait: Promise.resolve() };
		const plugin = world.plugin();
		plugin.settings.summarizeOnStop = true;
		plugin.settings.alignSlides = true;
		plugin.settings.flashcards = false;
		Object.assign(plugin, {
			matchSlidesForSession: async () => {
				matches++;
				await slides.wait;
			},
			readOwnDecks: async () => [],
			alignSlidesInNote: async () => {
				aligns++;
				return 0;
			},
			llm: () => ({
				chat: async () => {
					chats++;
					return "### In one sentence\nA lecture.";
				},
			}),
			chatModel: () => "fake-model",
			noteKind: () => "lecture",
			ensureCourseLink: async () => undefined,
		});
		return { plugin, chats: () => chats, matches: () => matches, aligns: () => aligns, slides };
	}

	it("without an unload, Stop ends in one summary request (the fakes do reach the chat model)", async () => {
		const world = new World();
		const { plugin, chats, matches, aligns } = summarizing(world);
		const recorder = new FakeRecorder();
		const session = new LectureSession(plugin, recorder);
		// The length of a transcript is counted from its last paragraph, so that one is long too.
		world.whisper = async (r) => says(r.n === 1 ? LONG : LONG.replace(/word/g, "more"), r.seconds);
		await session.start("Phys", "2026-11-18");
		recorder.hear(talk(30, [17.5]));
		await until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");
		await session.stop();
		expect(matches()).toBe(1);
		expect(aligns()).toBe(1);
		expect(chats()).toBe(1);
		expect(session.status).toBe("done");
	});

	it("unloaded while the slides are being matched, it starts no summary request and Stop still ends as done", async () => {
		const world = new World();
		const { plugin, chats, matches, aligns, slides } = summarizing(world);
		let matched: () => void = () => undefined;
		slides.wait = new Promise((resolve) => (matched = resolve));
		const recorder = new FakeRecorder();
		const session = new LectureSession(plugin, recorder);
		world.whisper = async (r) => says(r.n === 1 ? LONG : LONG.replace(/word/g, "more"), r.seconds);
		await session.start("Phys", "2026-11-18");
		recorder.hear(talk(30, [17.5]));
		await until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");

		const stopping = session.stop();
		await until(() => session.status === "matching", "the slide matching to start");
		expect(matches()).toBe(1);
		// The plugin is unloaded while the slide matcher is at work; the matcher then comes back.
		await session.dispose();
		matched();
		// Stop ends without an error (a summary refused after the unload would be one), and without a chat request.
		await stopping;
		expect(chats()).toBe(0);
		// Nor is the transcript linked to the slides: that would write into the note after the unload.
		expect(aligns()).toBe(0);
		expect(session.status).toBe("done");
		expect(session.error).toBeUndefined();
		expect(world.transcript()).toContain(LONG);
	});

	it("starts no summary request after the unload: the transcript is written with its missing part, and that is all", async () => {
		const world = new World();
		const { plugin, chats, matches, aligns } = summarizing(world);
		const recorder = new FakeRecorder();
		const session = new LectureSession(plugin, recorder);
		let serverStopped: (error: Error) => void = () => undefined;
		world.whisper = (r) => (r.n === 1 ? Promise.resolve(says(LONG, r.seconds)) : new Promise((_resolve, reject) => (serverStopped = reject)));
		await session.start("Phys", "2026-11-18");
		recorder.hear(talk(30, [17.5]));
		await until(() => !session.progress.busy && session.progress.queued === 0, "the first chunk to be transcribed");

		// Stop: the rest of the recording is sent, and the session waits for it in the state "finishing".
		const stopping = session.stop();
		await until(() => world.requests.length === 2, "the request for the rest of the recording");
		expect(session.status).toBe("finishing");

		// The plugin is unloaded now. The whisper-server is stopped with it, and the request ends in an error.
		await session.dispose();
		serverStopped(new Error("ECONNRESET"));
		await stopping;

		expect(chats()).toBe(0);
		// The slides are not matched either, nor linked: that too would be work started after the unload.
		expect(matches()).toBe(0);
		expect(aligns()).toBe(0);
		expect(session.status).toBe("done");
		const name = world.audioNames()[0] ?? "";
		expect(world.transcript().split("\n\n")).toEqual([`![[${name}]]`, `**[0:00]** ${LONG}`, "**[0:17]** ⚠ Not transcribed (0:17–0:30)"]);
		expect(world.journal.read()).toBeNull();
		// Nothing starts later either.
		await expect(session.summarize()).rejects.toThrow(/unloaded/);
		expect(chats()).toBe(0);
	});
});

describe("applyGapFills with two recordings whose lines read the same", () => {
	const line = gapLine({ start: 5, end: 9 });
	const section = ["![[a.webm]]", "", line, "", "![[b.webm]]", "", line].join("\n");

	it("fills the line under the recording the fill was made from", () => {
		expect(applyGapFills(section, [{ line, audio: "b.webm", text: "**[0:05]** From b." }]).split("\n\n")).toEqual(["![[a.webm]]", line, "![[b.webm]]", "**[0:05]** From b."]);
		expect(applyGapFills(section, [{ line, audio: "a.webm", text: "**[0:05]** From a." }, { line, audio: "b.webm", text: "" }]).split("\n\n")).toEqual(["![[a.webm]]", "**[0:05]** From a.", "![[b.webm]]"]);
	});

	it("does not fill another recording's line when its own was deleted while Whisper worked", () => {
		const edited = ["![[a.webm]]", "", "![[b.webm]]", "", line].join("\n");
		expect(applyGapFills(edited, [{ line, audio: "a.webm", text: "**[0:05]** From a." }])).toBe(edited);
	});
});
