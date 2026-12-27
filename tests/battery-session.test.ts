// The battery saver end to end, as far as that goes without Obsidian: a session that records on a
// low battery, and the runner that finishes waiting lectures. Everything around them is a fake: a
// battery whose level the test sets, a recorder that speaks on demand, a vault, a waiting-list
// store and a whisper-server in memory, a chat model that counts its calls. No real battery, no
// real MediaRecorder, no real Obsidian.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatteryReading, BatterySource } from "../src/core/battery";
import { batteryPolicy, isSummaryPlaceholder } from "../src/core/battery";
import { addDeadlines, lectureLinkTarget, type DeadlineSource } from "../src/core/deadlines";
import { sectionBody, SECTION_SUMMARY, SECTION_TRANSCRIPT, upsertSection } from "../src/core/notes";
import { parseOpenRecording, recoverInterrupted, type AudioSink, type RecordingJournal } from "../src/core/recording";
import { looksLikeError } from "../src/core/report";
import { applyGapFills, fillGaps, type GapFillResult } from "../src/core/retranscribe";
import { gapLine, hasGaps, typedNotesOf, withoutTypedNotes } from "../src/core/transcript";
import { abortError } from "../src/core/abort";
import { ChatOwner } from "../src/core/chat-owner";
import { parseWaitingList, type WaitingEntry } from "../src/core/waiting";
import { waitingGates } from "../src/core/waiting-gates";
import { LIVE_DECODE_MAX_BYTES, RETRY_PAUSE_MS, WaitingRunner, type StepContext, type WaitingRunnerDeps } from "../src/core/waiting-runner";
import { queueLine, queueLiveText, type Translate } from "../src/core/waiting-view";
import { serviceNotReady } from "../src/core/service-errors";
import { OllamaError } from "../src/core/ollama";
import { SpeechUnavailableError, transcribeWav } from "../src/core/whisper/client";
import { WhisperServerError } from "../src/core/whisper/server";
import { translate } from "../src/i18n";
import type LectureCompanionPlugin from "../src/main";
import type { LectureRecorder, RecorderCallbacks, RecorderOptions } from "../src/recorder";
import { pluginLog } from "../src/report-modal";
import { LectureSession } from "../src/session";
import { DEFAULT_SETTINGS, type LectureCompanionSettings } from "../src/settings";

const RATE = 16000;
const tr: Translate = (key, vars) => translate("en", key, vars);
const NOTE = "Courses/Bio/2026-11-18.md";
const SKELETON = "## Summary\n\n_No summary yet._\n\n## Transcript\n\n_No transcript yet._\n";
/** Long enough that twelve of them are a transcript worth summarizing. */
const WORDS = "and the lecturer goes on about cells and membranes for a while";

function tone(seconds: number): Float32Array {
	const out = new Float32Array(Math.round(seconds * RATE));
	for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 2000; i++) {
		if (done()) return;
		await new Promise((r) => setTimeout(r, 1));
	}
	throw new Error(`Timed out waiting for ${what}`);
}

/** A battery the test sets. `null` is a computer that reports none. */
class FakeBattery implements BatterySource {
	private now: BatteryReading | null = null;
	listeners = new Set<() => void>();

	set(percent: number | null, charging = false): void {
		this.now = percent === null ? null : { level: percent / 100, charging };
		for (const l of [...this.listeners]) l();
	}

	reading(): BatteryReading | null {
		return this.now;
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
}

class FakeRecorder implements LectureRecorder {
	active = false;
	keepAudio = false;
	canCopy = true;
	private cb?: RecorderCallbacks;

	audioFormat() {
		return this.canCopy ? { mime: "audio/webm;codecs=opus", extension: "webm" } : null;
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
		this.slice(99);
		this.active = false;
	}

	slice(...values: number[]): void {
		if (this.keepAudio) this.cb?.onAudio?.(new Blob([new Uint8Array(values)]));
	}

	speak(seconds: number): void {
		const pcm = tone(seconds);
		for (let i = 0; i < pcm.length; i += RATE / 10) this.cb?.onFrame(pcm.subarray(i, i + RATE / 10));
	}
}

/** The disk, the battery, Whisper and the chat model: they outlive a session and a runner, as the real ones do. */
class World {
	notes = new Map<string, string>();
	files = new Map<string, number[]>();
	journalStored: string | null = null;
	/** What the vault's local storage holds for the waiting list (JSON, as there). */
	waitingStored: string | null = null;
	battery = new FakeBattery();
	/** What recordings measured: seconds per request, by model. */
	speeds = new Map<string, number>();
	settings: LectureCompanionSettings = { ...DEFAULT_SETTINGS, batterySummaryAtLeast: 80, chunkSeconds: 5, summarizeOnStop: true, alignSlides: false, keepAudio: true, flashcards: false };
	httpCalls = 0;
	serverStarts = 0;
	serverFails = false;
	chats = 0;
	slideRuns = 0;
	notices: string[] = [];
	steps: string[] = [];
	clock = 1_000_000;
	/** As in main.ts: the notes "Transcribe the missing parts" runs on, for the runs the user started that have not ended. */
	manualFillPaths: string[] = [];
	/** As in main.ts: the one owner of the chat model, shared by the session and every runner of this world. */
	chatOwner = new ChatOwner();
	/** Requests that are with the chat model at this moment, and the most there ever were at once. */
	chatsInFlight = 0;
	maxChatsInFlight = 0;
	/** The chat model's answer to its n-th request. A test makes it slow. */
	chat: (n: number) => Promise<string> = async () => "### In one sentence\nA lecture about cells.";
	/** What each request to the chat model held (its messages, joined), in the order they were sent. */
	chatAsked: string[] = [];
	/** The course note's TODO list as main.ts's addLectureDeadlines leaves it (0.7.0), in memory. */
	courseNote = "## TODO\n";
	/** Called where the session writes the course note's link to the lecture: between a summary's write and its deadlines. */
	onCourseLink: () => void = () => undefined;
	/** Background chunks that were sent to Whisper while a chunk of the live recording was waiting or with it. */
	backgroundBesideLive = 0;
	/** Requests to Whisper made by the list's transcript fill (the live recording's are the rest of `httpCalls`). */
	backgroundCalls = 0;
	/** The note a session's recording goes into. */
	sessionNote = NOTE;
	/** A test holds this open: a session that starts waits here, before its note is known (as on a slow course list). */
	aliasGate: Promise<void> = Promise.resolve();
	/** Rejects: the lecture note cannot be made. */
	noteGate: Promise<void> = Promise.resolve();
	/** No chat model is installed, or its server is off. */
	chatMissing = false;
	/** Whisper answers the list's requests with an error: a failure of the lecture's own, which is counted. */
	whisperFails = false;
	/** The speech service cannot be reached. */
	offline = false;
	/** The chat model does not answer this many times. */
	chatFailures = 0;
	/** A write the test makes fail (a file that is locked, a disk that is full). */
	writeFails: (path: string, heading: string) => boolean = () => false;
	/** The decoded recording, for the gap fill. */
	recording: Float32Array = tone(60);
	/** Reading and decoding the recording (main.ts: readBinary, then decodeAudioFile). A test makes it slow, or fail. */
	decode: () => Promise<Float32Array> = async () => this.recording;
	/** The size of the recording's file, which main.ts tells the list before it reads it: a minute at 48 kbit/s. A test makes it a whole lecture. */
	recordingBytes = 360_000;
	/** How often the recording was read and decoded. */
	decodes = 0;
	whisper: (n: number) => Promise<{ status: number; text: string }> = async (n) => ({ status: 200, text: JSON.stringify({ text: ` Part ${n} ${WORDS}.`, segments: [{ start: 0, end: 2, text: ` Part ${n} ${WORDS}.` }] }) });
	session?: LectureSession;
	runner!: WaitingRunner;
	private pluginObject?: LectureCompanionPlugin;

	journal: RecordingJournal = {
		read: () => parseOpenRecording(this.journalStored === null ? null : (JSON.parse(this.journalStored) as unknown)),
		write: (entry) => {
			this.journalStored = entry === null ? null : JSON.stringify(entry);
		},
	};

	vault = {
		readSection: async (target: { path: string }, heading: string) => {
			const md = this.notes.get(target.path);
			return md === undefined ? null : sectionBody(md, heading);
		},
		// As the real one: a note that is missing is created. Nothing in the background may get here then.
		writeSection: async (target: { path: string }, heading: string, body: string, mode: "append" | "replace") => {
			if (this.writeFails(target.path, heading)) throw new Error("EBUSY: the note could not be written");
			this.notes.set(target.path, upsertSection(this.notes.get(target.path) ?? "", heading, body, mode));
		},
		// As the real one (VaultIO.rewriteSection, tested on its own in tests/vault.test.ts): one step, and never a new note.
		rewriteSection: async (target: { path: string }, heading: string, change: (section: (heading: string) => string | null) => string | null) => {
			const md = this.notes.get(target.path);
			if (md === undefined) return false;
			if (this.writeFails(target.path, heading)) throw new Error("EBUSY: the note could not be written");
			const body = change((h) => sectionBody(md, h));
			if (body !== null) this.notes.set(target.path, upsertSection(md, heading, body, "replace"));
			return true;
		},
		attachmentPath: async (name: string) => `Courses/Bio/attachments/${name}`,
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

	http = async () => {
		this.httpCalls++;
		const res = await this.whisper(this.httpCalls);
		return { status: res.status, headers: {}, text: res.text, arrayBuffer: new ArrayBuffer(0) };
	};

	/** As main.ts (clearSummaryPlaceholder): one step that never makes a note; a write that fails because the note went away is not an error. */
	async clearSummaryPlaceholder(path: string): Promise<void> {
		try {
			await this.vault.rewriteSection({ path }, SECTION_SUMMARY, (section) => (isSummaryPlaceholder(section(SECTION_SUMMARY) ?? "") ? "_No summary yet._" : null));
		} catch (err) {
			if (this.notes.has(path)) throw err;
		}
	}

	/** What main.ts gives the runner, with the fakes in place of Obsidian (the gap fill itself is the real one). */
	runnerDeps(): WaitingRunnerDeps {
		return {
			store: {
				read: () => parseWaitingList(this.waitingStored),
				write: (list) => {
					this.waitingStored = list.length > 0 ? JSON.stringify(list) : null;
				},
			},
			battery: () => this.battery.reading(),
			policy: () => batteryPolicy(this.settings),
			// As in main.ts: the four answers about the user's own work come from core/waiting-gates,
			// read from the real session; only the journal check and the list of gap fills are the fakes'.
			busy: () => this.gates.busy(),
			busyWith: (path) => this.gates.busyWith(path),
			targetPending: () => this.gates.targetPending(),
			live: () => this.gates.live(),
			chat: this.chatOwner,
			noteExists: (path) => this.notes.has(path),
			fillTranscript: (entry, ctx) => this.fillTranscript(entry, ctx),
			matchSlides: async () => {
				this.steps.push("slides");
				this.slideRuns++;
			},
			summarize: async (entry, ctx) => {
				this.steps.push("summary");
				if (!this.session) throw new Error("no session");
				return (await this.session.summarizeInBackground({ path: entry.path }, { course: entry.course, date: entry.date }, ctx)) === "written";
			},
			notReady: serviceNotReady,
			notify: (message) => this.notices.push(message),
			commands: { transcript: "Transcribe the missing parts", summary: "Summarize this lecture note" },
			now: () => this.clock,
			// A background chunk that waits for the live recording looks again after 2 ms here, not after
			// half a second. The clock stands still, so no wait runs out of patience in these tests.
			sleep: () => new Promise((resolve) => setTimeout(resolve, 2)),
		};
	}

	/**
	 * What main.ts builds: the answers about the user's own work. main.ts's journalTaken: a
	 * recording that is not this session's still has the journal's slot (a slot this session owns
	 * does not count: that is its own recording, or a Stop that failed).
	 */
	gates = waitingGates({
		session: () => this.session,
		journalTaken: () => this.journalStored !== null && this.session?.ownsJournal !== true,
		manualFillPaths: () => this.manualFillPaths,
		catchUpWhileRecording: () => this.settings.catchUpWhileRecording,
	});

	/** The chat server itself (main.ts's backgroundLlm): it counts what is with it, and a request that is cancelled ends as fetch ends it. */
	private chatServer = {
		baseUrl: "http://127.0.0.1:2",
		version: async () => "fake",
		listModels: async () => [],
		chat: async (req: { signal?: AbortSignal; messages?: { content: string }[]; onDelta?: (text: string) => void }): Promise<string> => {
			this.chats++;
			this.chatAsked.push((req.messages ?? []).map((m) => m.content).join("\n"));
			const n = this.chats;
			if (this.chatMissing) throw new OllamaError("Cannot reach Ollama at http://127.0.0.1:2.", undefined, true);
			if (this.chatFailures > 0) {
				this.chatFailures--;
				throw new Error("the chat model is not reachable");
			}
			this.chatsInFlight++;
			this.maxChatsInFlight = Math.max(this.maxChatsInFlight, this.chatsInFlight);
			// A request leaves the model once: when it is answered, or at the moment it is cancelled
			// (the connection is closed then; nothing of it is waited for).
			let counted = true;
			const left = (): void => {
				if (counted) this.chatsInFlight--;
				counted = false;
			};
			try {
				return await new Promise<string>((resolve, reject) => {
					const cancelled = (): void => {
						left();
						reject(abortError());
					};
					if (req.signal?.aborted) cancelled();
					req.signal?.addEventListener("abort", cancelled);
					this.chat(n).then((text) => {
						req.onDelta?.(text);
						resolve(text);
					}, reject);
				});
			} finally {
				left();
			}
		},
	};

	/** main.ts's retranscribeMissing, on the fakes. */
	private async fillTranscript(entry: WaitingEntry, ctx: StepContext): Promise<GapFillResult | null> {
		this.steps.push("transcript");
		const target = { path: entry.path };
		const section = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
		if (!hasGaps(section)) return null;
		// As in main.ts: the server first, before anything is read.
		if (this.serverFails) throw new WhisperServerError("whisper-server is not installed");
		let unwritten = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 5 },
			// As in main.ts: the decode, and only the decode, is what the runner counts while it lasts,
			// and the runner is told the file's size before anything is read.
			loadAudio: () => {
				const decode = (): Promise<Float32Array> => {
					this.decodes++;
					return this.decode();
				};
				return ctx.decoding ? ctx.decoding(decode, this.recordingBytes) : decode();
			},
			transcribe: async (wav) => {
				// As in main.ts: the live recording goes first.
				await ctx.turn?.();
				if (this.offline) throw new SpeechUnavailableError("Cannot reach api.test");
				if (this.whisperFails) throw new Error("whisper-server returned HTTP 500");
				const live = this.session?.isLive ? this.session.progress : undefined;
				if (live && (live.queued > 0 || live.busy)) this.backgroundBesideLive++;
				this.backgroundCalls++;
				// As in main.ts: the request itself is what the runner times.
				const send = (): ReturnType<typeof transcribeWav> => transcribeWav(this.http as never, "http://127.0.0.1:1", wav, {});
				return ctx.timed ? ctx.timed(send) : send();
			},
			onStretchProgress: (index, total, doneSec, lengthSec) => ctx.progress?.({ part: index + 1, parts: total, doneSec, totalSec: lengthSec }),
			signal: ctx.signal,
			notReady: (err) => serviceNotReady(err) !== null,
			onFill: async (fill) => {
				// As in main.ts: a session that is starting says first which note it goes into.
				await this.session?.targetSettled();
				if (!ctx.canWrite()) {
					unwritten++;
					return;
				}
				// As in main.ts: into the note as it is at the moment of writing, and only into one that is there.
				const written = await this.vault.rewriteSection(target, SECTION_TRANSCRIPT, (section) => {
					const now = section(SECTION_TRANSCRIPT);
					return now === null ? null : applyGapFills(now, [fill]);
				});
				if (!written) unwritten++;
			},
		});
		if (unwritten > 0) result.aborted = true;
		return result;
	}

	plugin(): LectureCompanionPlugin {
		if (this.pluginObject) return this.pluginObject;
		this.runner = new WaitingRunner(this.runnerDeps());
		// As in main.ts: the battery wakes the runner, and stops it.
		this.battery.subscribe(() => this.runner.onBatteryChange());
		// As in main.ts: when the user's request to the chat model has ended, the list has its turn again.
		this.chatOwner.onFree(() => this.runner.nudge());
		const fake = {
			offerFlashcards: () => undefined,
			settings: this.settings,
			vault: this.vault,
			battery: this.battery,
			waiting: this.runner,
			startServer: async () => {
				this.serverStarts++;
				if (this.serverFails) throw new WhisperServerError("whisper-server is not installed");
				return "http://127.0.0.1:1";
			},
			recordSpeed: (model: string, sec: number) => void this.speeds.set(model, sec),
			learnCourseAlias: async () => this.aliasGate,
			courseNamed: (name: string) => name.trim(),
			ensureLectureNote: async () => {
				await this.noteGate;
				if (!this.notes.has(this.sessionNote)) this.notes.set(this.sessionNote, SKELETON);
				return { path: this.sessionNote };
			},
			courseVocabulary: async () => [],
			server: { ensureRunning: async () => "http://127.0.0.1:1", touch: () => undefined },
			http: this.http,
			matchSlidesForSession: async () => {
				this.slideRuns++;
			},
			readOwnDecks: async () => [],
			alignSlidesInNote: async () => 0,
			// As the real one, which looks again later when the note cannot be written: it never fails.
			recoverInterruptedRecording: async (force = false) => {
				await recoverInterrupted(this.journal, { fileSize: this.vault.fileSize, readSection: this.vault.readSection, writeSection: (t, h, b) => this.vault.writeSection(t, h, b, "replace"), removeFile: this.vault.removeFile }, Date.now(), { force }).catch(() => undefined);
			},
			// As in main.ts: what the user starts takes the chat model, the list borrows it.
			chatOwner: this.chatOwner,
			llm: () => this.chatOwner.forUser(this.chatServer),
			backgroundLlm: () => this.chatServer,
			chatModel: () => "fake-model",
			noteKind: () => "lecture",
			seriesOfNote: async () => "Bio",
			ensureCourseLink: async () => this.onCourseLink(),
			addCourseTodos: async () => 0,
			// As in main.ts, on a course note in memory.
			addLectureDeadlines: async (_course: string, target: { path: string; parentHeading?: string }, src: Omit<DeadlineSource, "lecture">) => {
				const out = addDeadlines(this.courseNote, { ...src, lecture: lectureLinkTarget(target) });
				this.courseNote = out.markdown;
				return out.added;
			},
		};
		this.pluginObject = fake as unknown as LectureCompanionPlugin;
		return this.pluginObject;
	}

	start(recorder: FakeRecorder): LectureSession {
		this.session = new LectureSession(this.plugin(), recorder);
		return this.session;
	}

	transcript(path = NOTE): string {
		return sectionBody(this.notes.get(path) ?? "", SECTION_TRANSCRIPT) ?? "";
	}

	summary(path = NOTE): string {
		return sectionBody(this.notes.get(path) ?? "", SECTION_SUMMARY) ?? "";
	}

	waiting(): WaitingEntry[] {
		return parseWaitingList(this.waitingStored);
	}

	audio(): number[] {
		return [...this.files.values()][0] ?? [];
	}

	audioName(): string {
		return [...this.files.keys()][0]?.split("/").pop() ?? "";
	}

	/** A lecture recorded entirely on a low battery, as the session leaves it: on the list, one line in the note. */
	waitingLecture(owed: WaitingEntry["owed"] = { transcript: true, slides: true, summary: true }, path = NOTE): void {
		this.notes.set(path, `## Summary\n\n_The summary will be written after the transcript, when the battery is at 80% or more._\n\n## Transcript\n\n![[rec.webm]]\n\n${gapLine({ start: 0, end: 60 })}\n`);
		this.plugin();
		this.runner.add({ path, course: "Bio", date: "2026-11-18", owed });
	}
}

let intervals: { fn: () => void; ms: number }[] = [];

beforeEach(() => {
	intervals = [];
	pluginLog.clear();
	vi.stubGlobal("window", {
		setInterval: (fn: () => void, ms: number) => intervals.push({ fn, ms }),
		clearInterval: () => undefined,
		setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const idle = (session: LectureSession): Promise<void> => until(() => !session.progress.busy && session.progress.queued === 0, "the pipeline to be idle");
const said = (): string[] => pluginLog.recent(50).map((e) => e.message);

// ------------------------------------------------------------- the session

describe("LectureSession: recording on a low battery", () => {
	it("at 40% Record records the audio (even with Keep the audio off), starts no Whisper, and the lecture waits", async () => {
		const world = new World();
		world.settings.keepAudio = false;
		world.battery.set(40);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");

		expect(session.status).toBe("recording");
		expect(world.serverStarts).toBe(0); // the model is never loaded
		expect(recorder.keepAudio).toBe(true);
		expect(world.audioName()).toMatch(/^Bio 2026-11-18 \d{4}\.webm$/);
		expect(session.audioOnly).toEqual({ reason: "battery", percent: 40, above: 50 });
		expect(session.error).toBeUndefined();
		expect(world.journal.read()).toMatchObject({ heldForLater: true });

		recorder.slice(1, 2, 3);
		recorder.speak(60);
		await idle(session);
		// Nothing is "behind": the panel has no lag to show, and the transcript keeps pace.
		expect(session.lagSec).toBeLessThan(5);
		expect(session.progress.transcribedSec).toBe(60);
		await session.stop();

		expect(world.httpCalls).toBe(0);
		expect(world.serverStarts).toBe(0);
		expect(world.chats).toBe(0);
		expect(world.slideRuns).toBe(0);
		expect(world.audio()).toEqual([1, 2, 3, 99]);
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n${gapLine({ start: 0, end: 60 })}`);
		expect(world.summary()).toBe("_The summary will be written after the transcript, when the battery is at 80% or more._");
		expect(world.waiting()).toMatchObject([{ path: NOTE, course: "Bio", date: "2026-11-18", owed: { transcript: true, slides: true, summary: true }, attempts: 0 }]);
		expect(session.status).toBe("done");
		expect(session.error).toBeUndefined();
		// One notice, and it does not read like a failure.
		const notices = said().filter((m) => m.includes("the recording is saved"));
		expect(notices).toEqual(["Bio 2026-11-18: the recording is saved. Lecture Companion will write the transcript when the battery is above 50%, the summary at 80% or more, by itself."]);
		expect(pluginLog.recent(50).filter((e) => e.level === "error")).toEqual([]);
		// The battery is no longer watched by the session (the runner's own listener stays).
		expect(world.battery.listeners.size).toBe(1);
	});

	it("with no battery known everything is as before: no audio with Keep the audio off, live transcript, summary at Stop", async () => {
		const world = new World();
		world.settings.keepAudio = false;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(world.serverStarts).toBe(1);
		expect(recorder.keepAudio).toBe(false);
		expect(world.files.size).toBe(0);
		expect(session.audioOnly).toBeNull();
		recorder.speak(60);
		await idle(session);
		await session.stop();
		expect(world.httpCalls).toBe(12);
		expect(world.chats).toBe(1);
		expect(world.waiting()).toEqual([]);
		expect(world.summary()).toContain("A lecture about cells.");
	});

	it("a desktop that reports 'charging, full' is not held back and keeps no audio it was not asked for", async () => {
		const world = new World();
		world.settings.keepAudio = false;
		world.battery.set(100, true);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(recorder.keepAudio).toBe(false);
		recorder.speak(60);
		await idle(session);
		await session.stop();
		expect(world.httpCalls).toBe(12);
		expect(world.chats).toBe(1);
		expect(world.waiting()).toEqual([]);
	});

	it("follows the battery during the recording in both directions, and does not flap at the threshold", async () => {
		const world = new World();
		world.battery.set(70);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(world.serverStarts).toBe(1);
		expect(session.audioOnly).toBeNull();
		recorder.speak(5);
		await idle(session);
		expect(world.httpCalls).toBe(1);

		world.battery.set(50); // at the threshold: the hold begins
		expect(session.audioOnly).toEqual({ reason: "battery", percent: 50, above: 50 });
		recorder.speak(5);
		await idle(session);
		world.battery.set(51); // one point up is not enough to let go
		expect(session.audioOnly).toMatchObject({ reason: "battery", percent: 51 });
		recorder.speak(5);
		await idle(session);
		expect(world.httpCalls).toBe(1);

		world.battery.set(52); // released, by itself
		expect(session.audioOnly).toBeNull();
		recorder.speak(5);
		await idle(session);
		expect(world.httpCalls).toBe(2);
		// The transcribe step itself starts the server (after a Start on a low battery it never ran).
		expect(world.serverStarts).toBe(3);

		world.battery.set(90);
		await session.stop();
		expect(world.transcript().split("\n\n")).toEqual([`![[${world.audioName()}]]`, `**[0:00]** Part 1 ${WORDS}.`, gapLine({ start: 5, end: 15 }), `**[0:15]** Part 2 ${WORDS}.`]);
		expect(session.error).toBeUndefined();
		// 90% at Stop, but the transcript has a stretch still to come: no summary of part of a lecture.
		expect(world.chats).toBe(0);
		expect(world.slideRuns).toBe(0);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, slides: true, summary: true } }]);
		await world.runner.idle();
	});

	it("Stop does not send a backlog that was waiting when the battery fell", async () => {
		const world = new World();
		world.battery.set(70);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 1 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		await session.start("Bio", "2026-11-18");
		recorder.speak(15); // one chunk with Whisper, two waiting
		await until(() => world.httpCalls === 1, "the first request");
		world.battery.set(45);
		const stopped = session.stop();
		answer(await ok(1));
		await stopped;
		expect(world.httpCalls).toBe(1);
		expect(world.transcript().split("\n\n")).toEqual([`![[${world.audioName()}]]`, `**[0:00]** Part 1 ${WORDS}.`, gapLine({ start: 5, end: 15 })]);
	});

	it("on a slow computer waiting audio goes out together, Stop says how far behind the text is, and the speed is kept", async () => {
		const world = new World();
		world.battery.set(90);
		world.settings.summarizeOnStop = false;
		let clock = 0;
		vi.spyOn(performance, "now").mockImplementation(() => clock);
		vi.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000 + clock);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		const quick = world.whisper;
		let hold: Promise<void> = Promise.resolve();
		world.whisper = async (n) => {
			await hold;
			clock += 25_000;
			return quick(n);
		};
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		// Two chunks of 5 s that show how slow it is, then 25 s at a time: 4 requests, not 12.
		expect(world.httpCalls).toBe(4);
		recorder.speak(60);
		await idle(session);
		let release!: () => void;
		hold = new Promise((resolve) => (release = resolve));
		recorder.speak(120);
		await until(() => session.lagSec > 100, "the backlog");
		const stopped = session.stop();
		await until(() => said().some((n) => n.includes("behind the lecture")), "the notice");
		release();
		await stopped;
		expect([...world.speeds]).toEqual([["large-v3-turbo", 25]]);
		const notice = said().find((n) => n.includes("behind the lecture"));
		expect(notice).toContain("2 min behind");
		expect(notice).toContain("large-v3-turbo is too slow for live text");
		expect(world.transcript()).not.toContain("Not transcribed");
	});

	it("at 60% the transcript is written live and the summary waits for 80%; then it is written by itself", async () => {
		const world = new World();
		world.battery.set(60);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		await session.stop();
		expect(world.httpCalls).toBe(12);
		expect(world.slideRuns).toBe(1); // slides are matched at Stop as always: the transcript is whole
		expect(world.chats).toBe(0);
		expect(world.summary()).toBe("_The summary will be written when the battery is at 80% or more._");
		expect(world.waiting()).toMatchObject([{ owed: { transcript: false, slides: false, summary: true } }]);
		expect(said()).toContain("Bio 2026-11-18: the recording is saved. Lecture Companion will write the summary at 80% or more, by itself.");

		world.battery.set(79);
		await world.runner.idle();
		expect(world.chats).toBe(0);
		world.battery.set(80);
		await world.runner.idle();
		expect(world.chats).toBe(1);
		expect(world.summary()).toContain("A lecture about cells.");
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toEqual(["Bio 2026-11-18 is finished: the summary was written."]);
		// The background summary never made the session busy or changed what the panel shows.
		expect(session.status).toBe("done");
		expect(session.summary).toBe("");
	});

	it("owes no summary when summaries after Stop are off, or the transcript is too short for one", async () => {
		const off = new World();
		off.settings.summarizeOnStop = false;
		off.battery.set(40);
		let recorder = new FakeRecorder();
		let session = off.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		await session.stop();
		expect(off.waiting()).toMatchObject([{ owed: { transcript: true, slides: true, summary: false } }]);
		expect(off.summary()).toBe("_No summary yet._");

		const short = new World();
		short.battery.set(60);
		recorder = new FakeRecorder();
		session = short.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10); // ten seconds: 0.4.0 refuses to summarize that, and so nothing waits for it
		await idle(session);
		await session.stop();
		expect(short.chats).toBe(0);
		expect(short.waiting()).toEqual([]);
		expect(short.summary()).toBe("_No summary yet._");
	});

	it("a Whisper that does not start no longer stops the recording: the audio is recorded and the lecture waits", async () => {
		const world = new World();
		world.settings.keepAudio = false;
		world.serverFails = true;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18"); // no battery known at all
		expect(session.status).toBe("recording");
		expect(session.audioOnly).toEqual({ reason: "whisper" });
		expect(recorder.keepAudio).toBe(true);
		recorder.slice(5);
		recorder.speak(10);
		await idle(session);
		expect(world.serverStarts).toBe(1); // not asked again for every chunk
		await session.stop();
		expect(world.audio()).toEqual([5, 99]);
		expect(world.transcript()).toBe(`![[${world.audioName()}]]\n\n${gapLine({ start: 0, end: 10 })}`);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, summary: true } }]);
		// No battery in this computer: the note does not send the reader looking for one.
		expect(world.summary()).toBe("_The summary will be written after the transcript._");
		expect(isSummaryPlaceholder(world.summary())).toBe(true);
		expect(said().some((m) => m.startsWith("Whisper did not start (whisper-server is not installed). The audio is being recorded"))).toBe(true);
		await world.runner.idle();
	});

	it("on a computer without a battery, a second recording into a note that still waits for Whisper names no battery at Stop", async () => {
		const world = new World();
		world.serverFails = true; // no battery known at all, and Whisper is missing
		let recorder = new FakeRecorder();
		let session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		await session.stop();
		await world.runner.idle(); // the list's own try gets nowhere either
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, summary: true } }]);

		// Whisper is installed, and the lecture goes on after the break, before the list had its next turn.
		world.serverFails = false;
		recorder = new FakeRecorder();
		session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(session.audioOnly).toBeNull();
		recorder.speak(60);
		await idle(session);
		await session.stop();
		expect(world.chats).toBe(0); // the first stretch is still to come: no summary of part of the lecture
		const notices = said().filter((m) => m.includes("the recording is saved"));
		expect(notices).toHaveLength(2);
		// The first recording's own notice names Whisper, as before.
		expect(notices[0]).toContain("once Whisper starts");
		expect(notices[1]).toBe("Bio 2026-11-18: the recording is saved. Lecture Companion will write the transcript and the summary by itself.");
		for (const notice of notices) expect(notice).not.toMatch(/battery|%/i);
		expect(looksLikeError(notices[1] ?? "")).toBe(false);
		expect(world.summary()).toBe("_The summary will be written after the transcript._");
		world.runner.dispose();
	});

	it("without any way to keep the audio, a low battery does not hold the transcript back (nothing could bring the words back)", async () => {
		const world = new World();
		world.battery.set(30);
		const recorder = new FakeRecorder();
		recorder.canCopy = false;
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(session.audioOnly).toBeNull();
		recorder.speak(10);
		await idle(session);
		expect(world.httpCalls).toBe(2);
		world.settings.summarizeOnStop = false;
		await session.stop();
		expect(world.waiting()).toEqual([]);
	});

	it("unloading while a held recording runs puts the lecture on the list and stops watching the battery", async () => {
		const world = new World();
		world.battery.set(40);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		const disposing = session.dispose();
		// On the list before the first await of the unload: Obsidian may not wait for the rest.
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true, slides: true, summary: true } }]);
		world.runner.dispose();
		await disposing;
		expect(world.battery.listeners.size).toBe(1);
		expect(world.chats).toBe(0);
		expect(world.transcript()).toContain(gapLine({ start: 0, end: 10 }));
	});

	it("unloading a held recording before its first chunk is complete still puts the lecture on the list", async () => {
		const world = new World();
		world.battery.set(40);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		// Three seconds of speech: less than one chunk, so nothing has been reported as held yet.
		recorder.speak(3);
		const disposing = session.dispose();
		world.runner.dispose();
		await disposing;
		expect(world.transcript()).toContain(gapLine({ start: 0, end: 3 }));
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true, slides: true, summary: true } }]);
		expect(world.httpCalls).toBe(0);
	});

	it("Stop removes the battery listener: a battery that rises afterwards changes nothing in the finished recording", async () => {
		const world = new World();
		world.settings.summarizeOnStop = false;
		world.battery.set(40);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(world.battery.listeners.size).toBe(2);
		recorder.speak(10);
		await idle(session);
		world.serverFails = true; // the background fill gets nowhere: only the session is looked at here
		await session.stop();
		expect(world.battery.listeners.size).toBe(1);
		world.battery.set(95);
		await world.runner.idle();
		expect(session.audioOnly).toEqual({ reason: "battery", percent: 40, above: 50 });
		expect(world.serverStarts).toBe(0);
		world.runner.dispose();
	});

	it("a start that fails removes the battery listener too, and a failed start on a low battery leaves no audio file", async () => {
		const world = new World();
		world.battery.set(40);
		const recorder = new FakeRecorder();
		recorder.start = async () => {
			throw new Error("NotAllowedError: microphone");
		};
		const session = world.start(recorder);
		await expect(session.start("Bio", "2026-11-18")).rejects.toThrow();
		expect(world.battery.listeners.size).toBe(1);
		expect(world.files.size).toBe(0);
		expect(world.waiting()).toEqual([]);
		session.reset();
		expect(session.audioOnly).toBeNull();
	});

	it("says that the model is reading until its first word", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.notes.set(NOTE, `## Summary\n\n_No summary yet._\n\n## Transcript\n\n${WHOLE}\n`);
		const said: string[] = [];
		world.chat = async () => {
			said.push(session.summaryProgress);
			return "### In one sentence\nA lecture about cells.";
		};
		session.onSummaryDelta(() => said.push(session.summaryProgress));
		await session.summarize({ path: NOTE }, { course: "Bio", date: "2026-11-18" });
		expect(said).toEqual([expect.stringContaining("is reading the lecture"), ""]);
	});

	it("what the user starts by hand is not held back: Summarize at 20% writes the summary", async () => {
		const world = new World();
		world.battery.set(20);
		const session = world.start(new FakeRecorder());
		world.notes.set(NOTE, `## Summary\n\n_No summary yet._\n\n## Transcript\n\n${Array.from({ length: 12 }, (_, i) => `**[${Math.floor((i * 5) / 60)}:${String((i * 5) % 60).padStart(2, "0")}]** Part ${i} ${WORDS}.`).join("\n\n")}\n`);
		// The lecture was waiting for nothing but this summary: written by hand, it is not written again later.
		world.plugin();
		world.runner.add({ path: NOTE, course: "Bio", date: "2026-11-18", owed: { transcript: false, slides: false, summary: true } });
		expect(await session.summarize({ path: NOTE }, { course: "Bio", date: "2026-11-18" })).toContain("A lecture about cells.");
		expect(world.chats).toBe(1);
		expect(world.waiting()).toEqual([]);
		world.battery.set(95);
		await world.runner.idle();
		expect(world.chats).toBe(1);
	});

	it("a second recording into a note that still waits for its transcript is not summarized without that part", async () => {
		const world = new World();
		world.battery.set(40);
		let recorder = new FakeRecorder();
		let session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		await session.stop();
		const firstAudio = world.audioName();

		// After the break the battery is at 60%: enough to transcribe live, and the first hour is still audio only.
		world.serverFails = true; // the background fill gets nowhere in this test
		world.battery.set(60);
		await world.runner.idle();
		world.serverFails = false;
		recorder = new FakeRecorder();
		session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		expect(world.httpCalls).toBe(12); // this recording is transcribed live
		world.battery.set(95); // high enough for a summary, were the transcript whole
		await session.stop();
		expect(world.transcript()).toContain(`![[${firstAudio}]]\n\n${gapLine({ start: 0, end: 60 })}`);
		expect(world.chats).toBe(0);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, slides: true, summary: true } }]);
		world.runner.dispose();
	});
});

// --------------------------------------------------------------- the runner

describe("WaitingRunner: lectures are finished when the battery allows it", () => {
	it("writes the transcript first, then slides, then the summary, and says so once", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(40);
		world.waitingLecture();
		expect(await world.runner.run()).toBe(0); // 40%: nothing happens, nothing is asked of Whisper
		expect(world.steps).toEqual([]);

		world.battery.set(90);
		await world.runner.idle();
		expect(world.steps).toEqual(["transcript", "slides", "summary"]);
		expect(world.httpCalls).toBe(12);
		expect(world.chats).toBe(1);
		expect(hasGaps(world.transcript())).toBe(false);
		expect(world.transcript()).toContain(`**[0:55]** Part 12 ${WORDS}.`);
		expect(world.summary()).toContain("A lecture about cells.");
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toEqual(["Bio 2026-11-18 is finished: the transcript was written from the recording and the summary was written."]);
		expect(looksLikeError(world.notices[0] ?? "")).toBe(false);
	});

	it("between 50% and 80% the transcript and the slides are done and only the summary stays owed", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(60);
		world.waitingLecture();
		expect(await world.runner.run()).toBe(0);
		expect(world.steps).toEqual(["transcript", "slides"]);
		expect(hasGaps(world.transcript())).toBe(false);
		expect(world.chats).toBe(0);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: false, slides: false, summary: true }, attempts: 0 }]);
		expect(world.notices).toEqual([]);
		// The level rule holds on the charger too (the default); only the level lifts it.
		world.battery.set(70, true);
		await world.runner.idle();
		expect(world.chats).toBe(0);
		world.battery.set(81, true);
		await world.runner.idle();
		expect(world.chats).toBe(1);
		expect(world.waiting()).toEqual([]);
	});

	it("takes the lecture that has waited longest first, one at a time", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		const order: string[] = [];
		const deps = world.runnerDeps();
		const runner = new WaitingRunner({ ...deps, fillTranscript: async (entry) => (order.push(entry.path), null), summarize: async () => undefined });
		world.clock = 500;
		runner.add({ path: "b.md", course: "B", date: "2026-11-02", owed: { transcript: true, slides: false, summary: false } });
		world.clock = 100;
		runner.add({ path: "a.md", course: "A", date: "2026-11-01", owed: { transcript: true, slides: false, summary: false } });
		world.notes.set("a.md", SKELETON).set("b.md", SKELETON);
		expect(await runner.run()).toBe(2);
		expect(order).toEqual(["a.md", "b.md"]);
	});

	it("gives way to a recording that starts: Record works at once, nothing more is asked of Whisper, and the stretch in flight is kept", async () => {
		const world = new World();
		world.settings.catchUpWhileRecording = false; // the list waits for recordings, as up to 0.5.1
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		const old = "Courses/Bio/2026-11-11.md";
		world.waitingLecture(undefined, old);
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		expect(world.runner.current).toMatchObject({ step: "transcript" });
		expect(session.isBusy).toBe(false); // background work never makes the session busy

		await session.start("Bio", "2026-11-18"); // does not throw, does not wait for Whisper
		expect(session.status).toBe("recording");
		answer(await ok(2));
		await running;
		// The recording goes into another note: what Whisper had done for this one is written as
		// far as it got, with a line from there on, so it is not done again after every lecture.
		expect(world.transcript(old).split("\n\n")).toEqual(["![[rec.webm]]", `**[0:00]** Part 1 ${WORDS}.`, `**[0:05]** Part 2 ${WORDS}.`, gapLine({ start: 10, end: 60 })]);
		expect(world.runner.lastRunCancelled).toBe(true);
		expect(world.httpCalls).toBe(2); // chunks 3 to 12 were never sent
		expect(world.waiting()).toMatchObject([{ path: old, owed: { transcript: true }, attempts: 0 }]);
		expect(world.notices).toEqual([]);

		// The recording runs normally, and when it ends the waiting lecture has its turn again.
		world.whisper = ok;
		recorder.speak(5);
		await idle(session);
		expect(world.httpCalls).toBe(3);
		world.settings.summarizeOnStop = false;
		await session.stop();
		await world.runner.idle();
		expect(hasGaps(world.transcript(old))).toBe(false);
		expect(world.runner.lastRunCancelled).toBe(false);
		expect(world.httpCalls).toBe(13); // the ten chunks from 0:10 on, and nothing a second time
	});

	it("a recording into the very note that is being filled gets nothing written under it", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture(); // the note the recording will go into
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		await session.start("Bio", "2026-11-18");
		answer(await ok(2));
		await running;
		expect(world.transcript()).toContain(gapLine({ start: 0, end: 60 }));
		expect(world.transcript()).not.toContain("Part 1");
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true }, attempts: 0 }]);
		world.runner.dispose();
		await session.dispose();
	});

	it("an answer that comes back before the new recording's note is known waits for it: kept for another note, not written into the same one", async () => {
		for (const same of [false, true]) {
			const world = new World();
			world.settings.catchUpWhileRecording = false; // the list waits for recordings, as up to 0.5.1
			const session = world.start(new FakeRecorder());
			world.battery.set(90);
			const filled = same ? NOTE : "Courses/Bio/2026-11-11.md";
			world.waitingLecture(undefined, filled);
			let answer!: (r: { status: number; text: string }) => void;
			const ok = world.whisper;
			world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
			const running = world.runner.run();
			await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");

			// Record is pressed, and the start is held up before its note is known (the course list is being fetched).
			let known!: () => void;
			world.aliasGate = new Promise((resolve) => (known = resolve));
			const starting = session.start("Bio", "2026-11-18");
			answer(await ok(2));
			await new Promise((r) => setTimeout(r, 5));
			expect(session.status, String(same)).toBe("starting");
			expect(session.target).toBeUndefined();
			expect(world.runner.isRunning).toBe(true); // the cancelled work has not decided yet
			expect(world.transcript(filled)).not.toContain("Part 1");

			known();
			await starting;
			expect(await running).toBe(0);
			expect(world.transcript(filled).includes(`**[0:05]** Part 2 ${WORDS}.`), String(same)).toBe(!same);
			expect(world.transcript(filled)).toContain(same ? gapLine({ start: 0, end: 60 }) : gapLine({ start: 10, end: 60 }));
			expect(world.httpCalls).toBe(2);
			expect(world.waiting()).toMatchObject([{ path: filled, owed: { transcript: true }, attempts: 0 }]);
			world.runner.dispose();
			await session.dispose();
		}
	});

	it("a start that fails before its note is known does not hold the answer back, or throw it away", async () => {
		const world = new World();
		world.settings.catchUpWhileRecording = false; // the list waits for recordings, as up to 0.5.1
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		let fail!: (err: Error) => void;
		world.noteGate = new Promise((_, reject) => (fail = reject));
		const starting = session.start("Bio", "2026-11-18");
		answer(await ok(2));
		fail(new Error("the folder is read-only"));
		await expect(starting).rejects.toThrow();
		expect(session.isBusy).toBe(false);
		expect(await running).toBe(0);
		// Nothing the user started is running any more, so the stretch is written as far as it got.
		expect(world.transcript()).toContain(`**[0:05]** Part 2 ${WORDS}.`);
		expect(world.transcript()).toContain(gapLine({ start: 10, end: 60 }));
		expect(world.waiting()).toMatchObject([{ attempts: 0 }]);
		world.runner.dispose();
	});

	it("the stretch in flight is written only when what the user started is known not to use the note", async () => {
		// The runner on its own, with the answers main.ts would give: a session whose note is not
		// known yet (or a summary, or a gap fill by hand) is busy with every note.
		for (const elsewhere of [false, true]) {
			const world = new World();
			world.start(new FakeRecorder());
			world.battery.set(90);
			world.waitingLecture();
			let busy = false;
			const runner = new WaitingRunner({ ...world.runnerDeps(), busy: () => busy, busyWith: () => busy && !elsewhere });
			let answer!: (r: { status: number; text: string }) => void;
			const ok = world.whisper;
			world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
			const running = runner.run();
			await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
			busy = true;
			runner.interrupt();
			answer(await ok(2));
			expect(await running).toBe(0);
			expect(world.transcript().includes("Part 1"), String(elsewhere)).toBe(elsewhere);
			expect(hasGaps(world.transcript())).toBe(true);
			expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 0 }]);
			// While the user's work runs nothing is started, by a battery event or a look.
			runner.onBatteryChange();
			expect(await runner.run()).toBe(0);
			expect(runner.isRunning).toBe(false);
			expect(world.httpCalls).toBe(2);
			runner.dispose();
			world.runner.dispose();
		}
	});

	// Twice: left to itself, and with "Catch up waiting lectures now" run while the gap fill is at
	// work. The command does not start anything beside it either; but what was asked for "now" is
	// owed when the fill has ended, so the summary is then written at 61% too.
	it.each([
		{ asked: false, name: "the summary waits for 80%" },
		{ asked: true, name: "asked for “now” meanwhile, the summary is written too" },
	])("stays away while a gap fill the user started runs, and has its turn when it has ended: $name", async ({ asked }) => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(60);
		world.waitingLecture();
		world.manualFillPaths = [NOTE]; // main.ts names the note of "Transcribe the missing parts" from before its interrupt to its end
		world.battery.set(61); // on the charger there is a battery event for every percent
		expect(world.runner.isRunning).toBe(false);
		expect(await world.runner.run()).toBe(0);
		if (asked) expect(await world.runner.run(true)).toBe(0);
		expect(world.steps).toEqual([]);
		world.manualFillPaths = [];
		await world.runner.run();
		if (asked) {
			expect(world.steps).toEqual(["transcript", "slides", "summary"]);
			expect(world.waiting()).toEqual([]);
		} else {
			expect(world.steps).toEqual(["transcript", "slides"]);
			expect(world.waiting()).toMatchObject([{ owed: { transcript: false, slides: false, summary: true } }]);
		}
	});

	it("stays away while a cut-off recording still has the journal's slot, and runs once it has been dealt with", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.plugin();
		// Obsidian was quit during a recording and started again at once: the unload's stamp is fresh,
		// so the look for the cut-off recording is put off, and the note is not the list's to write yet.
		world.journalStored = JSON.stringify({ audioPath: "Courses/Bio/attachments/rec.webm", notePath: NOTE, course: "Bio", date: "2026-11-18", startedAt: Date.now(), transcribedSec: 0, heldForLater: true, closingAt: Date.now() });
		expect(world.journal.read()).not.toBeNull();
		world.waitingLecture();
		expect(await world.runner.run()).toBe(0);
		world.battery.set(91);
		expect(world.runner.isRunning).toBe(false);
		expect(world.steps).toEqual([]);
		world.journal.write(null); // the recovery ran
		expect(await world.runner.run()).toBe(1);
		expect(world.waiting()).toEqual([]);
	});

	it("a Stop that failed leaves its journal entry, and the list does not stand still because of it", async () => {
		const world = new World();
		world.battery.set(90);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(5);
		await idle(session);
		const other = "Courses/Bio/2026-11-11.md";
		world.waitingLecture(undefined, other);
		world.writeFails = (path, heading) => path === NOTE && heading === SECTION_TRANSCRIPT;
		await expect(session.stop()).rejects.toThrow("EBUSY");
		expect(session.status).toBe("error");
		expect(session.isBusy).toBe(false);
		// The recording was never closed: its entry is still in the slot, for the looks that finish it as after a crash.
		expect(world.journal.read()).not.toBeNull();
		expect(session.ownsJournal).toBe(false);
		world.writeFails = () => false;
		await world.pluginObject.recoverInterruptedRecording();
		expect(world.journal.read()).toBeNull();
		expect(await world.runner.run()).toBe(1);
		expect(hasGaps(world.transcript(other))).toBe(false);
		expect(world.summary(other)).toContain("A lecture about cells.");
		expect(world.waiting()).toEqual([]);
	});

	it("a transcript filled by hand and a summary written by hand are not written a second time", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(45);
		world.waitingLecture(); // owes the transcript, slides and the summary
		const target = { path: NOTE };
		const filled = Array.from({ length: 12 }, (_, i) => `**[${Math.floor((i * 5) / 60)}:${String((i * 5) % 60).padStart(2, "0")}]** Part ${i} ${WORDS}.`).join("\n\n");
		// A summary by hand while a stretch is still missing covers part of the lecture: still owed.
		world.notes.set(NOTE, world.notes.get(NOTE)?.replace("![[rec.webm]]", `![[rec.webm]]\n\n${filled}`) ?? "");
		await session.summarize(target, { course: "Bio", date: "2026-11-18" });
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, slides: true, summary: true } }]);
		// "Transcribe the missing parts" by hand left no line: main.ts says so, and only the rest stays owed.
		world.notes.set(NOTE, world.notes.get(NOTE)?.replace(`\n\n${gapLine({ start: 0, end: 60 })}`, "") ?? "");
		expect(hasGaps(world.transcript())).toBe(false);
		world.runner.transcriptWritten(target);
		world.runner.transcriptWritten({ path: "Courses/Bio/not-on-the-list.md" });
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: false, slides: true, summary: true }, attempts: 0 }]);
		expect(world.waiting()).toHaveLength(1);
		// Summarize by hand, still at 45%, and the user's own edit of it.
		await session.summarize(target, { course: "Bio", date: "2026-11-18" });
		expect(world.chats).toBe(2);
		await world.runner.idle();
		world.notes.set(NOTE, upsertSection(world.notes.get(NOTE) ?? "", SECTION_SUMMARY, "My own words about cells.", "replace"));
		world.battery.set(95);
		await world.runner.idle();
		await world.runner.run();
		expect(world.steps).not.toContain("summary");
		expect(world.steps).not.toContain("transcript");
		expect(world.chats).toBe(2);
		expect(world.summary()).toBe("My own words about cells.");
		expect(world.waiting()).toEqual([]);
	});

	it("Summarize by hand on a note whose stretches were filled without the list knowing clears the transcript too", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(45);
		world.waitingLecture();
		const filled = Array.from({ length: 12 }, (_, i) => `**[${Math.floor((i * 5) / 60)}:${String((i * 5) % 60).padStart(2, "0")}]** Part ${i} ${WORDS}.`).join("\n\n");
		world.notes.set(NOTE, world.notes.get(NOTE)?.replace(gapLine({ start: 0, end: 60 }), filled) ?? "");
		await session.summarize({ path: NOTE }, { course: "Bio", date: "2026-11-18" });
		await world.runner.idle();
		const written = world.summary();
		expect(written).toContain("A lecture about cells.");
		world.battery.set(95);
		await world.runner.idle();
		await world.runner.run();
		// Judged by the note: no line was left, so neither the transcript nor the summary was owed.
		expect(world.steps).not.toContain("summary");
		expect(world.chats).toBe(1);
		expect(world.summary()).toBe(written);
		expect(world.waiting()).toEqual([]);
	});

	it("stops when the battery falls to the threshold, and keeps what it had transcribed", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		const ok = world.whisper;
		world.whisper = async (n) => {
			if (n === 3) world.battery.set(50); // while the third chunk is with Whisper
			return ok(n);
		};
		await world.runner.run();
		expect(world.httpCalls).toBe(3);
		expect(world.transcript().split("\n\n")).toEqual(["![[rec.webm]]", `**[0:00]** Part 1 ${WORDS}.`, `**[0:05]** Part 2 ${WORDS}.`, `**[0:10]** Part 3 ${WORDS}.`, gapLine({ start: 15, end: 60 })]);
		// Interrupted, not failed: the lecture waits on, and no run is counted against it.
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, slides: true, summary: true }, attempts: 0 }]);
		expect(world.chats).toBe(0);
		expect(world.notices).toEqual([]);
		// Above the threshold again, it goes on from 0:15.
		world.whisper = ok;
		world.battery.set(95);
		await world.runner.idle();
		expect(world.httpCalls).toBe(12);
		expect(world.waiting()).toEqual([]);
	});

	it("drops a lecture whose note is gone, says so once, and never creates the note again", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		world.notes.delete(NOTE); // moved, renamed or deleted by the user
		expect(await world.runner.run()).toBe(0);
		expect(world.notes.has(NOTE)).toBe(false);
		expect(world.steps).toEqual([]);
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toHaveLength(1);
		expect(world.notices[0]).toContain("Bio 2026-11-18 is no longer where the lecture was recorded");
		expect(looksLikeError(world.notices[0] ?? "")).toBe(false);
		await world.runner.run();
		expect(world.notices).toHaveLength(1);
	});

	it("does not recreate a note that is deleted while Whisper works on it", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		const ok = world.whisper;
		world.whisper = async (n) => {
			if (n === 12) world.notes.delete(NOTE);
			return ok(n);
		};
		await world.runner.run();
		expect(world.notes.has(NOTE)).toBe(false);
		expect(world.chats).toBe(0);
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toHaveLength(1);
	});

	it("follows a note that was renamed, and writes into it at its new path", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(40);
		world.waitingLecture();
		const moved = "Courses/Cell Biology/2026-11-18.md";
		world.notes.set(moved, world.notes.get(NOTE) ?? "");
		world.notes.delete(NOTE);
		world.runner.rename("Courses/Bio", "Courses/Cell Biology", "Cell Biology");
		expect(world.waiting()).toMatchObject([{ path: moved, course: "Cell Biology" }]);
		world.battery.set(90);
		await world.runner.idle();
		expect(world.notes.has(NOTE)).toBe(false);
		expect(hasGaps(world.transcript(moved))).toBe(false);
		expect(world.summary(moved)).toContain("A lecture about cells.");
	});

	it("a note renamed while Whisper works on it is not reported as gone: the lecture is finished at its new path", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		const moved = "Courses/Cell Biology/2026-11-18.md";
		const ok = world.whisper;
		world.whisper = async (n) => {
			if (n === 3) {
				// As Obsidian does it: the note is at its new path, then the rename event moves the entry.
				world.notes.set(moved, world.notes.get(NOTE) ?? "");
				world.notes.delete(NOTE);
				world.runner.rename(NOTE, moved);
			}
			return ok(n);
		};
		await world.runner.run();
		expect(world.notes.has(NOTE)).toBe(false);
		expect(world.notices.filter((m) => m.includes("no longer"))).toEqual([]);
		expect(hasGaps(world.transcript(moved))).toBe(false);
		expect(world.summary(moved)).toContain("A lecture about cells.");
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toHaveLength(1);
	});

	it("goes on by itself when a summary the user started has ended", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		const other = "Courses/Bio/2026-11-12.md";
		world.waitingLecture(undefined, other);
		world.notes.set(NOTE, `## Summary\n\n_No summary yet._\n\n## Transcript\n\n${Array.from({ length: 12 }, (_, i) => `**[${Math.floor((i * 5) / 60)}:${String((i * 5) % 60).padStart(2, "0")}]** Part ${i} ${WORDS}.`).join("\n\n")}\n`);
		await session.summarize({ path: NOTE }, { course: "Bio", date: "2026-11-18" });
		// No battery change and no timer here: the end of the session is what starts the work.
		await until(() => world.waiting().length === 0, "the waiting lecture to be finished");
		expect(hasGaps(world.transcript(other))).toBe(false);
		expect(world.summary(other)).toContain("A lecture about cells.");
	});

	it("gives up after three runs that fail, with one notice that names the note and the command", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		world.whisperFails = true;
		await world.runner.run();
		expect(world.waiting()).toMatchObject([{ attempts: 1 }]);
		// Not again at once: every change of the battery would otherwise use up a try.
		world.battery.set(91);
		await world.runner.idle();
		expect(world.steps).toEqual(["transcript"]);
		world.clock += RETRY_PAUSE_MS + 1;
		await world.runner.run();
		expect(world.waiting()).toMatchObject([{ attempts: 2 }]);
		expect(world.notices).toEqual([]);
		world.clock += RETRY_PAUSE_MS + 1;
		await world.runner.run();
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toEqual(["Bio 2026-11-18 was tried 3 times in the background and is still not finished, so it was taken off the waiting list. To try by hand, open 2026-11-18.md and run “Transcribe the missing parts” and then “Summarize this lecture note”."]);
		expect(looksLikeError(world.notices[0] ?? "")).toBe(false);
		// The line is still in the note for the command to work on, and nothing runs for it any more.
		expect(hasGaps(world.transcript())).toBe(true);
		world.clock += RETRY_PAUSE_MS + 1;
		await world.runner.run();
		expect(world.steps).toHaveLength(3);
	});

	it("a fill that never comes back from decoding (the window died while the recording was decoded) is counted, and after three the lecture leaves the list", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		let decodes = 0;
		// Each runner is a start of Obsidian over the same stored list. The decode never returns and
		// nothing is disposed: a window that is killed runs no code at all.
		const startObsidian = (): WaitingRunner =>
			new WaitingRunner({
				...world.runnerDeps(),
				fillTranscript: (_entry, ctx) => {
					if (!ctx.decoding) throw new Error("the transcript fill was given nothing to count its decode with");
					return ctx.decoding(() => {
						decodes++;
						return new Promise<GapFillResult | null>(() => undefined);
					});
				},
			});
		for (let start = 1; start <= 3; start++) {
			void startObsidian().run();
			expect(decodes).toBe(start);
			// Counted before the decode began, where a start after the kill finds it.
			expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: start }]);
			expect(world.notices).toEqual([]);
		}
		expect(await startObsidian().run()).toBe(0);
		expect(decodes).toBe(3); // not decoded a fourth time
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toEqual(["Bio 2026-11-18 was tried 3 times in the background and is still not finished, so it was taken off the waiting list. To try by hand, open 2026-11-18.md and run “Transcribe the missing parts” and then “Summarize this lecture note”."]);
		expect(hasGaps(world.transcript())).toBe(true);
		world.runner.dispose();
	});

	it("the run is counted only while the recording is decoded: Obsidian closed during the Whisper part, without an unload, costs the lecture nothing", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		const ok = world.whisper;
		for (let start = 1; start <= 4; start++) {
			// A start of Obsidian over the same stored list. Its fill is the real one, and it is left
			// with a chunk at Whisper and never disposed: closing the window runs no code here.
			let duringDecode = -1;
			world.decode = async () => {
				duringDecode = world.waiting()[0]?.attempts ?? -1;
				return world.recording;
			};
			const sent = world.httpCalls;
			world.whisper = () => new Promise(() => undefined);
			void new WaitingRunner(world.runnerDeps()).run();
			await until(() => world.httpCalls === sent + 1, "a chunk to be with Whisper");
			expect(duringDecode).toBe(1); // held while the recording was decoded
			expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 0 }]); // and taken off when it came back
		}
		// More than three such closes, and the lecture is still on the list and is finished by the next start.
		expect(world.notices).toEqual([]);
		world.whisper = ok;
		world.decode = async () => world.recording;
		expect(await new WaitingRunner(world.runnerDeps()).run()).toBe(1);
		expect(world.waiting()).toEqual([]);
		expect(hasGaps(world.transcript())).toBe(false);
		world.runner.dispose();
	});

	it("a decode that fails takes its count off and the run is counted once; an unload during a decode takes it off too", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		// Looked at here and asserted outside: the gap fill catches whatever the decode throws.
		let duringDecode = -1;
		world.decode = async () => {
			duringDecode = world.waiting()[0]?.attempts ?? -1;
			throw new Error("Unable to decode audio data");
		};
		await world.runner.run();
		expect(duringDecode).toBe(1);
		expect(world.httpCalls).toBe(0);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 1 }]); // the failed run, not that and the decode

		// The plugin is updated while the recording is being decoded: the window is alive, nothing is counted.
		world.clock += RETRY_PAUSE_MS + 1;
		let decoded!: (pcm: Float32Array) => void;
		let decoding = false;
		world.decode = () => {
			decoding = true;
			return new Promise((resolve) => (decoded = resolve));
		};
		const running = world.runner.run();
		await until(() => decoding, "the recording to be decoding");
		expect(world.waiting()).toMatchObject([{ attempts: 2 }]);
		world.runner.dispose();
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 1 }]);
		decoded(world.recording);
		expect(await running).toBe(0);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 1 }]);
		expect(world.httpCalls).toBe(0);
	});

	it("a note renamed away and back during a fill that then fails is counted once", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		const away = "Courses/Bio/elsewhere.md";
		// Looked at inside and asserted outside: the gap fill catches whatever the decode throws.
		let counted: WaitingEntry[] = [];
		let movedAway: WaitingEntry[] = [];
		world.decode = async () => {
			counted = world.waiting();
			// Both rename events arrive while the recording is decoded, the note ends where it was.
			world.runner.rename(NOTE, away);
			movedAway = world.waiting();
			world.runner.rename(away, NOTE);
			return world.recording;
		};
		world.whisperFails = true;
		await world.runner.run();
		expect(counted).toMatchObject([{ path: NOTE, attempts: 1 }]);
		expect(movedAway).toMatchObject([{ path: away, attempts: 0 }]); // the move takes the count off
		expect(world.steps).toEqual(["transcript"]);
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true }, attempts: 1 }]);
		expect(world.notices).toEqual([]);
	});

	it("a fill that is interrupted during the Whisper part is not counted, and one that fails is counted once", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		world.whisperFails = true;
		await world.runner.run();
		expect(world.waiting()).toMatchObject([{ attempts: 1 }]); // failed: one run, not two

		world.whisperFails = false;
		world.clock += RETRY_PAUSE_MS + 1;
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		expect(world.waiting()).toMatchObject([{ attempts: 1 }]); // the decode is back: nothing is counted while Whisper works
		world.battery.set(50); // the battery stops it
		answer(await ok(2));
		expect(await running).toBe(0);
		expect(world.transcript()).toContain(gapLine({ start: 10, end: 60 }));
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 1 }]); // as before the run, not 2 and not 0

		// Finished in the end, the count is gone with the entry.
		world.whisper = ok;
		world.battery.set(95);
		await world.runner.idle();
		expect(world.waiting()).toEqual([]);
	});

	it("counts a stretch the recording does not hold as a run that did not get done, not as an endless retry", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		world.recording = tone(20); // the file ends at 0:20, the line says 0:00–1:00
		await world.runner.run();
		expect(world.transcript()).toContain(gapLine({ start: 20, end: 60 }));
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 1 }]);
		expect(world.chats).toBe(0); // no summary of a transcript with a stretch missing
		for (let i = 0; i < 2; i++) {
			world.clock += RETRY_PAUSE_MS + 1;
			await world.runner.run();
		}
		expect(world.waiting()).toEqual([]);
		expect(world.httpCalls).toBe(4); // the 20 seconds were sent once; the rest was never there to send
		expect(world.notices).toHaveLength(1);
	});

	it("survives a restart: the list is read from storage and finished by a new runner", async () => {
		const first = new World();
		first.start(new FakeRecorder());
		first.battery.set(40);
		first.waitingLecture();
		const stored = first.waitingStored;
		expect(stored).not.toBeNull();
		first.runner.dispose();

		// Obsidian starts again (or the plugin was updated): only the disk is left.
		const second = new World();
		second.notes = first.notes;
		second.waitingStored = stored;
		second.start(new FakeRecorder());
		second.plugin();
		expect(second.runner.count).toBe(1);
		second.battery.set(90);
		await second.runner.idle();
		expect(second.waiting()).toEqual([]);
		expect(hasGaps(second.transcript())).toBe(false);
		expect(second.summary()).toContain("A lecture about cells.");
	});

	it("after an unload nothing more is asked of Whisper or the chat model, and nothing is written", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		// The list as it was before the run: the run counted itself only while the recording was
		// decoded, so with a chunk at Whisper the list is already as it was, and the unload leaves it so.
		const stored = world.waitingStored;
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		const before = world.notes.get(NOTE);
		expect(world.waiting()).toMatchObject([{ attempts: 0 }]);
		expect(world.waitingStored).toBe(stored);
		world.runner.dispose();
		answer(await ok(2));
		await running;
		expect(world.httpCalls).toBe(2);
		expect(world.chats).toBe(0);
		expect(world.notes.get(NOTE)).toBe(before);
		expect(world.waitingStored).toBe(stored); // the lecture is still on the list for the next start
		expect(world.notices).toEqual([]);
		expect(await world.runner.run(true)).toBe(0);
	});

	it("a transcript too short to summarize ends the wait without a summary, and the note stops promising one", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.plugin();
		world.notes.set(NOTE, "## Summary\n\n_The summary will be written when the battery is at 80% or more._\n\n## Transcript\n\n**[0:00]** Hello.\n");
		const deps = world.runnerDeps();
		const runner = new WaitingRunner({
			...deps,
			summarize: async (entry, ctx) => {
				const written = await deps.summarize(entry, ctx);
				// As main.ts does when nothing was written.
				if (written === false) await world.clearSummaryPlaceholder(entry.path);
				return written;
			},
		});
		runner.add({ path: NOTE, course: "Bio", date: "2026-11-18", owed: { transcript: false, slides: false, summary: true } });
		expect(await runner.run()).toBe(1);
		expect(world.chats).toBe(0);
		expect(world.summary()).toBe("_No summary yet._");
		expect(world.notices).toEqual(["Bio 2026-11-18 is finished."]);
	});

	it("putting “no summary yet” back never makes a note: one that was deleted meanwhile stays deleted, and a summary that is there is left alone", async () => {
		const world = new World();
		// The note is gone (deleted, or renamed away) by the time the placeholder would be cleared.
		world.notes.delete(NOTE);
		await world.clearSummaryPlaceholder(NOTE);
		expect(world.notes.has(NOTE)).toBe(false);
		// A note that promises a summary is put right; one with a summary of its own is not touched.
		world.notes.set(NOTE, "## Summary\n\n_The summary will be written when the battery is at 80% or more._\n\n## Transcript\n\n**[0:00]** Hello.\n");
		await world.clearSummaryPlaceholder(NOTE);
		expect(world.summary()).toBe("_No summary yet._");
		const own = "## Summary\n\nWritten by hand.\n\n## Transcript\n\n**[0:00]** Hello.\n";
		world.notes.set(NOTE, own);
		await world.clearSummaryPlaceholder(NOTE);
		expect(world.notes.get(NOTE)).toBe(own);
		// A write that fails while the note stands is an error; one that fails because the note went away is not.
		world.notes.set(NOTE, "## Summary\n\n_The summary will be written when the battery is at 80% or more._\n");
		world.writeFails = () => true;
		await expect(world.clearSummaryPlaceholder(NOTE)).rejects.toThrow("EBUSY");
		world.writeFails = (path) => {
			world.notes.delete(path);
			return true;
		};
		await expect(world.clearSummaryPlaceholder(NOTE)).resolves.toBeUndefined();
		expect(world.notes.has(NOTE)).toBe(false);
	});

	it("“Catch up waiting lectures now” runs whatever the battery says", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(15);
		world.waitingLecture();
		expect(await world.runner.run()).toBe(0);
		expect(world.steps).toEqual([]);
		expect(await world.runner.run(true)).toBe(1);
		expect(world.steps).toEqual(["transcript", "slides", "summary"]);
		expect(world.waiting()).toEqual([]);
	});

	it("asked for during a run, it ends when the work has ended, and the summary that had waited is written in that run, beside the transcript", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(60);
		const older = "Courses/Bio/2026-11-11.md";
		world.clock = 1000;
		world.waitingLecture(undefined, older);
		world.clock = 2000;
		world.waitingLecture();
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		// The older lecture is twelve chunks; the second chunk of the newer one is held up.
		const first = 14;
		world.whisper = (n) => (n === first ? new Promise((resolve) => (answer = resolve)) : ok(n));
		// At 60% the run writes the older lecture's transcript, passes over its summary, and goes on to the newer one.
		const running = world.runner.run();
		await until(() => world.httpCalls === first, "the newer lecture's second chunk to be with Whisper");
		expect(world.waiting()).toMatchObject([{ path: older, owed: { transcript: false, slides: false, summary: true } }, { path: NOTE }]);
		let ended = false;
		const forced = world.runner.run(true).then((n) => {
			ended = true;
			return n;
		});
		await new Promise((r) => setTimeout(r, 5));
		expect(ended).toBe(false); // not "nothing more could be done" while the work is running
		// 0.6.0: the run became a forced one, and its summary lane wrote the older lecture's summary
		// at once, while the newer lecture's chunk was still with Whisper. (Up to 0.5.1 that summary
		// had to wait for a second pass.)
		expect(world.summary(older)).toContain("A lecture about cells.");
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true } }]);
		answer(await ok(first));
		expect(await running).toBe(2); // it went on as a forced run: both lectures were finished in it, at 60%
		expect(await forced).toBe(0); // the pass that follows found nothing left to do
		expect(world.summary(older)).toContain("A lecture about cells.");
		expect(world.summary()).toContain("A lecture about cells.");
		expect(world.waiting()).toEqual([]);
		expect(world.runner.lastRunCancelled).toBe(false);
	});

	it("a lecture that fails in a run that was made a forced one is not tried a second time by the pass that follows", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(60);
		const older = "Courses/Bio/2026-11-11.md";
		world.clock = 1000;
		world.waitingLecture(undefined, older);
		world.clock = 2000;
		world.waitingLecture();
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		const first = 14;
		world.whisper = (n) => (n === first ? new Promise((resolve) => (answer = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === first, "the newer lecture's second chunk to be with Whisper");
		// 0.6.0: the chat model is away for the first summary that is asked for, and that is now the
		// older lecture's (the summary lane takes it the moment the run is made a forced one; up to
		// 0.5.1 the first summary was the newer lecture's, at the end of its own work).
		world.chatFailures = 1;
		const forced = world.runner.run(true);
		answer(await ok(first));
		expect(await running).toBe(1); // the newer lecture: its transcript, then its summary
		expect(await forced).toBe(0); // the pass that follows leaves the lecture that has just failed alone
		expect(world.summary()).toContain("A lecture about cells.");
		// One command, one run counted against the lecture that failed: the second pass left it alone.
		expect(world.waiting()).toMatchObject([{ path: older, owed: { transcript: false, summary: true }, attempts: 1 }]);
		expect(world.waiting()).toHaveLength(1);
		expect(world.steps.filter((s) => s === "summary")).toHaveLength(2);
		expect(world.chats).toBe(2);
		// Asked for again, it is tried again: that is a second command.
		expect(await world.runner.run(true)).toBe(1);
		expect(world.waiting()).toEqual([]);
	});

	it("run twice by hand: when the first call ends the pass that follows it is already at work, so nothing is said yet", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		// As main.ts: each call of the command looks at the runner when its own promise resolves.
		let atWorkWhenFirstEnded: boolean | undefined;
		const first = world.runner.run(true).then((finished) => {
			atWorkWhenFirstEnded = world.runner.isRunning;
			return finished;
		});
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		const second = world.runner.run(true);
		// Something of the user's that is over at once (a gap fill by hand on a note without gaps),
		// as main.ts does it: the note is named, the list is told, the note is taken off again.
		world.manualFillPaths.push("Courses/Bio/another-note.md");
		world.runner.interrupt();
		world.manualFillPaths.pop();
		answer(await ok(2));
		expect(await first).toBe(0);
		// "Still waiting: nothing more could be done" would be false here, and main.ts does not say it.
		expect(atWorkWhenFirstEnded).toBe(true);
		expect(await second).toBe(1);
		expect(world.runner.isRunning).toBe(false);
		expect(world.runner.lastRunCancelled).toBe(false);
		expect(world.waiting()).toEqual([]);
		expect(world.httpCalls).toBe(12); // the stretch in flight was kept, and nothing was sent twice
	});

	it("does nothing while a session is busy, and nothing at all with an empty list", async () => {
		const world = new World();
		world.settings.catchUpWhileRecording = false; // the list waits for recordings, as up to 0.5.1
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		world.plugin();
		expect(await world.runner.run(true)).toBe(0);
		expect(world.steps).toEqual([]);
		world.waitingLecture();
		await world.runner.idle();
		world.steps.length = 0;
		world.waitingLecture(undefined, "Courses/Bio/2026-11-12.md");
		await session.start("Bio", "2026-11-18");
		expect(await world.runner.run()).toBe(0);
		expect(await world.runner.run(true)).toBe(0);
		expect(world.steps).toEqual([]);
		world.settings.summarizeOnStop = false;
		await session.stop();
		await world.runner.idle();
	});
});

// ------------------------------------------- two lanes beside the user's own work

/** Twelve transcribed parts: a whole transcript, long enough to summarize. */
const WHOLE = Array.from({ length: 12 }, (_, i) => `**[${Math.floor((i * 5) / 60)}:${String((i * 5) % 60).padStart(2, "0")}]** Part ${i} ${WORDS}.`).join("\n\n");
const OLD = "Courses/Bio/2026-11-11.md";
const SUMMARY_ONLY = { transcript: false, slides: false, summary: true };
type WhisperAnswer = { status: number; text: string };

/** A lecture whose transcript is whole and whose summary waits (recorded between 50% and 80%). */
function summaryWaits(world: World, path: string, date = "2026-11-11"): void {
	world.notes.set(path, `## Summary\n\n_The summary will be written when the battery is at 80% or more._\n\n## Transcript\n\n![[rec.webm]]\n\n${WHOLE}\n`);
	world.plugin();
	world.runner.add({ path, course: "Bio", date, owed: SUMMARY_ONLY });
}

describe("the list keeps moving while you record", () => {
	it("a recording into another note does not stop the list: the live chunk goes first, no background chunk is sent beside it, and the waiting lecture is finished meanwhile", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		world.waitingLecture(undefined, OLD);
		const ok = world.whisper;
		let answerBackground!: (r: WhisperAnswer) => void;
		let answerLive!: (r: WhisperAnswer) => void;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answerBackground = resolve)) : n === 3 ? new Promise((resolve) => (answerLive = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second background chunk to be with Whisper");

		await session.start("Bio", "2026-11-18"); // another note
		expect(session.status).toBe("recording");
		expect(world.runner.isRunning).toBe(true);
		expect(world.runner.current).toMatchObject({ step: "transcript" });
		expect(world.runner.lastRunCancelled).toBe(false);

		// A chunk of the live recording is with Whisper, and Whisper is slow with it.
		recorder.speak(5);
		await until(() => world.httpCalls === 3, "the live chunk to be with Whisper");
		answerBackground(await ok(2)); // the background request that was in flight ends on its own
		await new Promise((r) => setTimeout(r, 40));
		expect(world.backgroundCalls).toBe(2); // the third background chunk waits for the live one
		expect(world.httpCalls).toBe(3);
		// Still "being transcribed": the wait for one live chunk is said in the unfolded row only, and
		// the line and the screen reader's text are the ones of a lecture that is being transcribed.
		const waitingRow = world.runner.snapshot();
		expect(waitingRow.rows[0]?.state).toEqual({ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 60 }, waitingForLive: true });
		expect(queueLine(waitingRow, tr)).toBe("1 lecture waiting · transcribing Bio 2026-11-18 (16%)");
		expect(queueLiveText(waitingRow, tr)).toBe("1 lecture waiting · transcribing Bio 2026-11-18");

		answerLive(await ok(3));
		expect(await running).toBe(1);
		expect(world.backgroundBesideLive).toBe(0);
		expect(world.backgroundCalls).toBe(12); // every chunk once
		expect(world.httpCalls).toBe(13);
		expect(hasGaps(world.transcript(OLD))).toBe(false);
		expect(world.summary(OLD)).toContain("A lecture about cells."); // the summary too, during the recording
		expect(world.waiting()).toEqual([]);
		expect(world.notices).toEqual(["Bio 2026-11-18 is finished: the transcript was written from the recording and the summary was written."]);
		expect(world.runner.lastRunCancelled).toBe(false);
		// The recording never noticed.
		expect(session.status).toBe("recording");
		expect(session.error).toBeUndefined();
		recorder.speak(5);
		await idle(session);
		world.settings.summarizeOnStop = false;
		await session.stop();
		expect(world.transcript().split("\n\n").slice(1)).toEqual([`**[0:00]** Part 3 ${WORDS}.`, `**[0:05]** Part 14 ${WORDS}.`]);
		expect(world.transcript()).not.toContain("Part 2 ");
	});

	it("a waiting lecture is summarized while another lecture is recorded, and the panel's own summary stays as it is", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		await session.start("Bio", "2026-11-18");
		recorder.speak(5);
		await idle(session);
		summaryWaits(world, OLD);
		let answer!: (text: string) => void;
		world.chat = () => new Promise((resolve) => (answer = resolve));
		const running = world.runner.run();
		await until(() => world.chatsInFlight === 1, "the summary to be with the chat model");
		expect(world.runner.working.map((w) => `${w.lane}:${w.entry.path}`)).toEqual([`chat:${OLD}`]);
		expect(session.status).toBe("recording");
		// The recording goes on meanwhile, and its chunks are transcribed.
		recorder.speak(5);
		await idle(session);
		expect(world.httpCalls).toBe(2);
		answer("### In one sentence\nAn older lecture.");
		expect(await running).toBe(1);
		expect(world.summary(OLD)).toContain("An older lecture.");
		expect(world.summary()).toBe("_No summary yet._"); // nothing was written into the note being recorded
		expect(session.status).toBe("recording");
		expect(session.summary).toBe("");
		expect(world.maxChatsInFlight).toBe(1);
		world.settings.summarizeOnStop = false;
		await session.stop();
		expect(world.transcript()).toContain(`**[0:05]** Part 2 ${WORDS}.`);
	});

	it("a recording into the very note a lane works on stops that lane only", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		world.waitingLecture({ transcript: true, slides: false, summary: false }, OLD); // the Whisper lane's
		summaryWaits(world, NOTE, "2026-11-18"); // the chat lane's: the note the recording will go into
		const ok = world.whisper;
		let answerChunk!: (r: WhisperAnswer) => void;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answerChunk = resolve)) : ok(n));
		world.chat = () => new Promise(() => undefined); // the summary is with the model and stays there
		const running = world.runner.run();
		await until(() => world.httpCalls === 2 && world.chatsInFlight === 1, "both lanes to be at work");
		expect(world.runner.working.map((w) => w.lane)).toEqual(["whisper", "chat"]);

		await session.start("Bio", "2026-11-18");
		expect(world.chatsInFlight).toBe(0); // the summary of the recorded note was taken back
		expect(world.runner.working.map((w) => `${w.lane}:${w.entry.path}`)).toEqual([`whisper:${OLD}`]);
		answerChunk(await ok(2));
		expect(await running).toBe(1); // the other note's transcript, during the recording
		expect(hasGaps(world.transcript(OLD))).toBe(false);
		expect(world.backgroundCalls).toBe(12);
		// The recorded note's summary is still owed, and not as a failed run.
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: SUMMARY_ONLY, attempts: 0 }]);
		expect(world.summary()).toBe("_The summary will be written when the battery is at 80% or more._");
		expect(world.runner.snapshot().rows[0]?.state).toEqual({ kind: "recording", audioOnly: false });
		expect(world.chats).toBe(1);
		// Nothing starts it again while the recording runs.
		world.battery.set(91);
		expect(await world.runner.run()).toBe(0);
		expect(await world.runner.run(true)).toBe(0);
		expect(world.chats).toBe(1);
		world.runner.dispose();
		await session.dispose();
	});

	// Twice: with only the clock looking at the list, and with "Catch up waiting lectures now" run
	// while the recording is still held. The command does not lift the hold either; but what the
	// user asked for "now" is owed when the hold has come off, whatever the battery level.
	it.each([
		{ asked: false, name: "the summary waits for 80%" },
		{ asked: true, name: "asked for “now” during the hold, the summary is written too" },
	])("a recording on a low battery sends no background chunk, and the lane goes on when the recording is transcribed again at 52%: $name", async ({ asked }) => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(40);
		world.waitingLecture(undefined, OLD);
		await session.start("Bio", "2026-11-18");
		expect(session.audioOnly).toMatchObject({ reason: "battery" });
		recorder.speak(5);

		// 51%: the battery rule alone would let the list transcribe, but the recording is still held
		// (two points of slack), and one Whisper does not transcribe for the list what it does not for the lecture.
		world.battery.set(51);
		expect(session.audioOnly).toMatchObject({ reason: "battery", percent: 51 });
		expect(await world.runner.run()).toBe(0);
		if (asked) expect(await world.runner.run(true)).toBe(0); // "Catch up waiting lectures now" does not lift it either
		expect(world.httpCalls).toBe(0);
		expect(world.steps).toEqual([]); // the recording was not even read
		expect(world.runner.snapshot().rows[0]?.state).toEqual({ kind: "recording", audioOnly: true });
		expect(world.waiting()).toMatchObject([{ attempts: 0 }]);

		world.battery.set(52); // the hold comes off by itself, and the list hears of it from the session
		expect(session.audioOnly).toBeNull();
		await until(() => !hasGaps(world.transcript(OLD)), "the waiting lecture's transcript");
		await world.runner.idle();
		expect(world.backgroundCalls).toBe(12);
		expect(world.backgroundBesideLive).toBe(0);
		if (asked) {
			// It was asked for now, whatever the battery level, and could not be done because of the
			// recording: it is done when the recording lets it, at 52% as at any level.
			expect(world.waiting()).toEqual([]);
			expect(world.chats).toBe(1);
		} else {
			expect(world.waiting()).toMatchObject([{ path: OLD, owed: SUMMARY_ONLY, attempts: 0 }]); // 52%: the summary waits for 80%
			expect(world.chats).toBe(0);
		}
		expect(session.status).toBe("recording");
		world.runner.dispose();
		await session.dispose();
	});

	it("Summarize by hand while a background summary is with the model: never two requests, the user's is written, the other is tried again and not counted", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		summaryWaits(world, OLD);
		world.notes.set(NOTE, `## Summary\n\n_No summary yet._\n\n## Transcript\n\n${WHOLE}\n`);
		const texts = ["never answered", "### In one sentence\nThe one asked for by hand.", "### In one sentence\nThe one that waited."];
		let attemptsAtRetry: number | undefined;
		world.chat = (n) => {
			if (n === 1) return new Promise(() => undefined);
			if (n === 3) attemptsAtRetry = world.waiting()[0]?.attempts;
			return Promise.resolve(texts[n - 1] ?? "");
		};
		const running = world.runner.run();
		await until(() => world.chatsInFlight === 1, "the background summary to be with the chat model");

		expect(await session.summarize({ path: NOTE }, { course: "Bio", date: "2026-11-18" })).toContain("The one asked for by hand.");
		expect(world.maxChatsInFlight).toBe(1);
		expect(world.summary()).toContain("The one asked for by hand.");
		expect(await running).toBe(0); // the run in which the background summary was taken back
		await until(() => world.waiting().length === 0, "the summary that waited");
		expect(world.summary(OLD)).toContain("The one that waited.");
		expect(world.chats).toBe(3);
		expect(attemptsAtRetry).toBe(0);
		expect(world.maxChatsInFlight).toBe(1);
		expect(world.notices).toEqual(["Bio 2026-11-11 is finished: the summary was written."]);
		expect(said().filter(looksLikeError)).toEqual([]);
	});

	it("Catch me up during a recording takes the model from the background summary", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		summaryWaits(world, OLD);
		const texts = ["never answered", "The last minutes were about membranes.", "### In one sentence\nThe one that waited."];
		world.chat = (n) => (n === 1 ? new Promise(() => undefined) : Promise.resolve(texts[n - 1] ?? ""));
		void world.runner.run();
		await until(() => world.chatsInFlight === 1, "the background summary to be with the chat model");

		expect(await session.catchUp(5)).toBe("The last minutes were about membranes.");
		expect(world.maxChatsInFlight).toBe(1);
		await until(() => world.waiting().length === 0, "the summary that waited");
		expect(world.summary(OLD)).toContain("The one that waited.");
		expect(world.chats).toBe(3);
		expect(world.maxChatsInFlight).toBe(1);
		expect(session.status).toBe("recording");
		expect(said().filter(looksLikeError)).toEqual([]);
		world.settings.summarizeOnStop = false;
		await session.stop();
	});

	it("Catch me up while the list has the flashcards made: the summary that is in the note is not asked for again and not written over, only the flashcards are made", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.settings.flashcards = true;
		world.battery.set(90);
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		summaryWaits(world, OLD);
		// The chat model's requests: 1 the summary, 2 its flashcards (never answered), 3 Catch me up, 4 the flashcards again.
		const texts = ["### In one sentence\nThe one that waited.\n\n### Questions to review\n\n1. What surrounds the cell?", "", "The last minutes were about membranes.", "1. A membrane."];
		world.chat = (n) => (n === 2 ? new Promise(() => undefined) : Promise.resolve(texts[n - 1] ?? ""));
		void world.runner.run();
		await until(() => world.chats === 2 && world.chatsInFlight === 1, "the flashcards request to be with the chat model");
		expect(world.summary(OLD)).toContain("The one that waited.");
		// The user reads the summary and corrects it while the flashcards are being made.
		world.notes.set(OLD, (world.notes.get(OLD) ?? "").replace("The one that waited.", "The one that waited, corrected by hand."));

		expect(await session.catchUp(5)).toBe("The last minutes were about membranes.");
		await until(() => world.waiting().length === 0, "the flashcards");
		expect(world.chats).toBe(4); // not 5: the summary was not asked for a second time
		expect(world.maxChatsInFlight).toBe(1);
		expect(world.summary(OLD)).toContain("The one that waited, corrected by hand.");
		expect(sectionBody(world.notes.get(OLD) ?? "", "Flashcards")).toContain("What surrounds the cell?::A membrane.");
		expect(world.notices).toEqual(["Bio 2026-11-11 is finished: the summary was written."]);
		expect(said().filter(looksLikeError)).toEqual([]);
		world.settings.summarizeOnStop = false;
		await session.stop();
	});

	it("a whole lecture's recording is not read and decoded while another lecture is recorded, and is as soon as that recording has ended", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.settings.summarizeOnStop = false;
		world.battery.set(90);
		world.waitingLecture({ transcript: true, slides: false, summary: false }, OLD);
		world.recordingBytes = LIVE_DECODE_MAX_BYTES + 1; // three quarters of an hour of recording, and a little more
		await session.start("Bio", "2026-11-18");
		recorder.speak(10);
		await idle(session);
		await world.runner.run();
		await world.runner.idle();
		expect(world.steps).toEqual(["transcript"]); // begun once: the size of the file is known only then
		expect(world.decodes).toBe(0); // and the file was not read
		expect(world.backgroundCalls).toBe(0);
		expect(hasGaps(world.transcript(OLD))).toBe(true);
		expect(world.waiting()).toMatchObject([{ path: OLD, attempts: 0 }]); // put off, not failed
		expect(world.runner.snapshot().rows[0]?.state).toEqual({ kind: "recording", audioOnly: false });
		expect(world.notices).toEqual([]);
		expect(said().filter(looksLikeError)).toEqual([]);
		// Not begun again while that recording runs, whatever looks at the list.
		expect(await world.runner.run()).toBe(0);
		world.battery.set(91);
		await world.runner.idle();
		expect(world.steps).toEqual(["transcript"]);
		expect(session.status).toBe("recording");

		await session.stop();
		await until(() => world.waiting().length === 0, "the waiting lecture's transcript");
		expect(world.decodes).toBe(1);
		expect(hasGaps(world.transcript(OLD))).toBe(false);
		expect(world.notices).toEqual(["Bio 2026-11-18 is finished: the transcript was written from the recording."]);
	});

	it("the summary after Stop goes before the background one", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		summaryWaits(world, OLD);
		const texts = ["never answered", "### In one sentence\nThe lecture that was just recorded.", "### In one sentence\nThe one that waited."];
		world.chat = (n) => (n === 1 ? new Promise(() => undefined) : Promise.resolve(texts[n - 1] ?? ""));
		void world.runner.run();
		await until(() => world.chatsInFlight === 1, "the background summary to be with the chat model");

		await session.stop();
		// The second request to the model was the one for the lecture the user has just stopped.
		expect(world.summary()).toContain("The lecture that was just recorded.");
		await until(() => world.waiting().length === 0, "the summary that waited");
		expect(world.summary(OLD)).toContain("The one that waited.");
		expect(world.chats).toBe(3);
		expect(world.maxChatsInFlight).toBe(1);
		expect(session.error).toBeUndefined();
	});

	it("a summary that comes back while a recording is starting waits for its note: written into another note, not into the one being recorded", async () => {
		for (const same of [false, true]) {
			const world = new World();
			const session = world.start(new FakeRecorder());
			world.battery.set(90);
			const waited = same ? NOTE : OLD;
			summaryWaits(world, waited);
			let answer!: (text: string) => void;
			world.chat = () => new Promise((resolve) => (answer = resolve));
			const running = world.runner.run();
			await until(() => world.chatsInFlight === 1, "the summary to be with the chat model");

			// Record is pressed, and the start is held up before its note is known.
			let known!: () => void;
			world.aliasGate = new Promise((resolve) => (known = resolve));
			const starting = session.start("Bio", "2026-11-18");
			expect(world.chatsInFlight, String(same)).toBe(1); // not cancelled: it may be for another note
			answer("### In one sentence\nThe one that waited.");
			await new Promise((r) => setTimeout(r, 5));
			expect(session.status).toBe("starting");
			expect(world.runner.isRunning).toBe(true); // the answer is there; where it may go is not known yet
			expect(world.summary(waited)).not.toContain("The one that waited.");

			known();
			await starting;
			expect(await running, String(same)).toBe(same ? 0 : 1);
			expect(world.summary(waited).includes("The one that waited."), String(same)).toBe(!same);
			if (same) expect(world.waiting()).toMatchObject([{ path: NOTE, owed: SUMMARY_ONLY, attempts: 0 }]);
			else expect(world.waiting()).toEqual([]);
			expect(said().filter(looksLikeError)).toEqual([]);
			world.runner.dispose();
			await session.dispose();
		}
	});

	it("a file being transcribed: the list's transcripts wait for it, its summaries go on", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		const second = "Courses/Bio/2026-11-04.md";
		world.clock = 1_000;
		world.waitingLecture({ transcript: true, slides: false, summary: false }, OLD);
		world.clock = 2_000;
		summaryWaits(world, second, "2026-11-04");
		const ok = world.whisper;
		let answerFile!: (r: WhisperAnswer) => void;
		world.whisper = (n) => (n === 1 ? new Promise((resolve) => (answerFile = resolve)) : ok(n));
		const transcribing = session.transcribeAudio("Bio", "2026-11-18", tone(120));
		await until(() => world.httpCalls === 1, "the file's first chunk to be with Whisper");
		expect(session.status).toBe("transcribing");

		// Two minutes are queued at once: the summary is written beside them, the transcript is not begun.
		await until(() => world.waiting().length === 1, "the summary that waited");
		expect(world.summary(second)).toContain("A lecture about cells.");
		expect(world.steps).toEqual(["summary"]); // the waiting recording was not read
		expect(world.backgroundCalls).toBe(0);
		// It waits for the file to end; there is no live transcript that could "keep up".
		expect(world.runner.snapshot().rows[0]?.state).toEqual({ kind: "recording", audioOnly: false });
		expect(world.httpCalls).toBe(1);

		world.settings.summarizeOnStop = false;
		answerFile(await ok(1));
		await transcribing;
		await until(() => world.waiting().length === 0, "the waiting lecture's transcript");
		expect(world.backgroundBesideLive).toBe(0);
		expect(world.backgroundCalls).toBe(12);
		expect(hasGaps(world.transcript(OLD))).toBe(false);
		expect(hasGaps(world.transcript())).toBe(false);
	});

	it("with “Catch up while recording” off, Record stops both lanes, and they go on after Stop", async () => {
		const world = new World();
		world.settings.catchUpWhileRecording = false;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		const second = "Courses/Bio/2026-11-04.md";
		world.clock = 1_000;
		world.waitingLecture({ transcript: true, slides: false, summary: false }, OLD);
		world.clock = 2_000;
		summaryWaits(world, second, "2026-11-04");
		const ok = world.whisper;
		let answerChunk!: (r: WhisperAnswer) => void;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answerChunk = resolve)) : ok(n));
		world.chat = (n) => (n === 1 ? new Promise(() => undefined) : Promise.resolve("### In one sentence\nThe one that waited."));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2 && world.chatsInFlight === 1, "both lanes to be at work");

		await session.start("Bio", "2026-11-18"); // another note: with the setting off that makes no difference
		expect(world.chatsInFlight).toBe(0);
		answerChunk(await ok(2));
		expect(await running).toBe(0);
		expect(world.runner.isRunning).toBe(false);
		expect(world.runner.lastRunCancelled).toBe(true);
		expect(world.backgroundCalls).toBe(2);
		expect(world.waiting()).toMatchObject([{ path: OLD, owed: { transcript: true }, attempts: 0 }, { path: second, owed: SUMMARY_ONLY, attempts: 0 }]);
		expect(world.runner.snapshot().rows.map((r) => r.state)).toEqual([{ kind: "recording", audioOnly: false }, { kind: "recording", audioOnly: false }]);
		expect(await world.runner.run(true)).toBe(0);
		expect(world.chats).toBe(1);

		world.settings.summarizeOnStop = false;
		await session.stop();
		await until(() => world.waiting().length === 0, "both waiting lectures");
		expect(world.backgroundCalls).toBe(12); // the ten chunks that were left, none a second time
		expect(world.summary(second)).toContain("The one that waited.");
	});

	it("the setting is read each time: turned on during a recording, the list starts; turned off, it stops", async () => {
		const world = new World();
		world.settings.catchUpWhileRecording = false;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		await session.start("Bio", "2026-11-18");
		summaryWaits(world, OLD);
		world.chat = () => new Promise(() => undefined);
		expect(await world.runner.run()).toBe(0);
		expect(world.chats).toBe(0);
		// As the settings tab does it on a change.
		world.settings.catchUpWhileRecording = true;
		world.runner.interrupt();
		world.runner.nudge();
		await until(() => world.chatsInFlight === 1, "the summary to be with the chat model");
		world.settings.catchUpWhileRecording = false;
		world.runner.interrupt();
		world.runner.nudge();
		await world.runner.idle();
		expect(world.chatsInFlight).toBe(0);
		expect(world.waiting()).toMatchObject([{ path: OLD, owed: SUMMARY_ONLY, attempts: 0 }]);
		world.runner.dispose();
		await session.dispose();
	});
});

// ------------------------------------------------- 0.7.0 on top of the waiting list

/** A summary with two announcements, as the chat model writes it. */
const WITH_DEADLINES = "### In one sentence\nA lecture about cells.\n### Announcements and deadlines\n- Lab report 2 is due Monday [00:15]\n- The quiz is next Wednesday [00:40]";
/** The course note's TODO list as the session leaves it, for the lecture in `path`. */
const todoOf = (world: World): string => sectionBody(world.courseNote, "## TODO") ?? "";
const deadlineLines = (path: string, date: string): string => `- [ ] Lab report 2 is due Monday [00:15] ([[${path.replace(/\.md$/, "")}|${date}]])\n- [ ] The quiz is next Wednesday [00:40] ([[${path.replace(/\.md$/, "")}|${date}]])`;

describe("0.7.0: deadlines, typed notes and the inbox's file on top of the waiting list", () => {
	it("a summary the chat lane writes by itself adds the lecture's deadlines to the course TODO list, with the model borrowed as the list borrows it", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(90);
		summaryWaits(world, OLD);
		const owner: string[] = [];
		world.chat = async () => {
			owner.push(world.chatOwner.lentOut && !world.chatOwner.heldByUser ? "lent to the list" : "taken by the user");
			return WITH_DEADLINES;
		};
		expect(await world.runner.run()).toBe(1);
		expect(owner).toEqual(["lent to the list"]);
		expect(world.summary(OLD)).toContain("Lab report 2 is due Monday [00:15]");
		expect(todoOf(world)).toBe(deadlineLines(OLD, "2026-11-11"));
		expect(said()).toContain("2 deadlines added to Bio TODO");
		expect(world.waiting()).toEqual([]);
		// Summarized again by hand: nothing is added twice.
		const after = world.courseNote;
		await world.session?.summarize({ path: OLD }, { course: "Bio", date: "2026-11-11" });
		expect(owner).toEqual(["lent to the list", "taken by the user"]);
		expect(world.courseNote).toBe(after);
	});

	it("a recording into the note between its summary and its deadlines: the cancelled job writes no course note, and the summary at Stop adds them once", async () => {
		const world = new World();
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		world.battery.set(90);
		summaryWaits(world, NOTE, "2026-11-18");
		world.chat = async () => WITH_DEADLINES;
		// The user presses Record on this very lecture the moment the list's summary is in the note.
		let recording: Promise<void> | undefined;
		world.onCourseLink = () => {
			recording ??= session.start("Bio", "2026-11-18");
		};
		await world.runner.run();
		await recording;
		expect(session.status).toBe("recording");
		expect(world.summary()).toContain("Lab report 2 is due Monday [00:15]"); // the summary was written before the recording began
		expect(world.courseNote).toBe("## TODO\n"); // the course note was not written for the job that was cancelled
		expect(said().filter((m) => m.includes("deadline"))).toEqual([]);
		// Not a failed run: the lecture still owes its summary.
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: SUMMARY_ONLY, attempts: 0 }]);
		recorder.speak(60);
		await idle(session);
		// The summary after Stop finds the bullets of the stopped run in the note, and knows they were never offered.
		await session.stop();
		expect(world.chats).toBe(2);
		expect(todoOf(world)).toBe(deadlineLines(NOTE, "2026-11-18"));
		expect(said()).toContain("2 deadlines added to Bio TODO");
		expect(world.waiting()).toEqual([]);
		expect(world.maxChatsInFlight).toBe(1);
	});

	it("notes typed during an audio-only recording stay where they are when the Whisper lane writes the transcript, and the chat lane's summary is told they are the student's", async () => {
		const world = new World();
		world.battery.set(40);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(session.audioOnly).toMatchObject({ reason: "battery" });
		recorder.speak(12);
		await idle(session);
		expect(session.note("this proof is on the exam")).toMatchObject({ at: 12, kind: "note" });
		recorder.speak(48);
		await idle(session);
		expect(session.note("ask about the membrane potential", 27)?.at).toBe(27);
		await session.stop();
		expect(world.httpCalls).toBe(0);
		const before = world.transcript();
		const typed = [
			{ at: 12, text: "this proof is on the exam" },
			{ at: 27, text: "ask about the membrane potential" },
		];
		expect(typedNotesOf(before)).toEqual(typed);
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true, slides: true, summary: true } }]);

		// The battery is back: the Whisper lane writes the transcript from the recording, then the chat lane summarizes.
		world.chat = async () => "### In one sentence\nA lecture about cells.";
		world.battery.set(90);
		await until(() => world.waiting().length === 0, "the lecture to be finished");
		await world.runner.idle();
		const after = world.transcript();
		expect(hasGaps(after)).toBe(false);
		// Only the recording was sent to Whisper (60 s in 5-s chunks), and no typed line was written over or dropped.
		expect(world.backgroundCalls).toBe(12);
		expect(typedNotesOf(after)).toEqual(typed);
		const lines = after.split("\n\n");
		expect(lines[0]).toBe(`![[${world.audioName()}]]`);
		// Each typed line stands after the last paragraph that began before it, and the spoken lines are in their order.
		const spoken = withoutTypedNotes(after).split("\n\n").slice(1);
		expect(spoken).toEqual(Array.from({ length: 12 }, (_, i) => `**[${Math.floor((i * 5) / 60)}:${String((i * 5) % 60).padStart(2, "0")}]** Part ${i + 1} ${WORDS}.`));
		expect(lines.indexOf("**[0:12]** ✏ this proof is on the exam")).toBe(lines.indexOf(`**[0:10]** Part 3 ${WORDS}.`) + 1);
		expect(lines.indexOf("**[0:27]** ✏ ask about the membrane potential")).toBe(lines.indexOf(`**[0:25]** Part 6 ${WORDS}.`) + 1);
		// The chat lane's one request has the notes, and the instruction that they are the student's own words.
		expect(world.chatAsked).toHaveLength(1);
		expect(world.chatAsked[0]).toContain("**[0:12]** ✏ this proof is on the exam");
		expect(world.chatAsked[0]).toContain("everything after the ✏ is the student's own words");
		expect(world.summary()).toContain("A lecture about cells.");
	});

	it("a file from the recording inbox (moved, not copied) holds the lanes as the panel's file button does: the list's transcripts wait, its summaries go on", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		const second = "Courses/Bio/2026-11-04.md";
		world.clock = 1_000;
		world.waitingLecture({ transcript: true, slides: false, summary: false }, OLD);
		world.clock = 2_000;
		summaryWaits(world, second, "2026-11-04");
		const ok = world.whisper;
		let answerFile!: (r: WhisperAnswer) => void;
		world.whisper = (n) => (n === 1 ? new Promise((resolve) => (answerFile = resolve)) : ok(n));
		const moved: string[] = [];
		const transcribing = session.transcribeAudio("Bio", "2026-11-18", tone(120), {
			name: "Bio 2026-11-18 1002.m4a",
			moveTo: async (path) => {
				moved.push(path);
				return path;
			},
		});
		await until(() => world.httpCalls === 1, "the file's first chunk to be with Whisper");
		expect(session.status).toBe("transcribing");
		await until(() => world.waiting().length === 1, "the summary that waited");
		expect(world.summary(second)).toContain("A lecture about cells.");
		expect(world.steps).toEqual(["summary"]); // the waiting recording was not read
		expect(world.backgroundCalls).toBe(0);
		expect(world.runner.snapshot().rows[0]?.state).toEqual({ kind: "recording", audioOnly: false });

		world.settings.summarizeOnStop = false;
		answerFile(await ok(1));
		await transcribing;
		expect(moved).toEqual(["Courses/Bio/attachments/Bio 2026-11-18 1002.m4a"]);
		expect(world.transcript()).toContain("![[Bio 2026-11-18 1002.m4a]]");
		await until(() => world.waiting().length === 0, "the waiting lecture's transcript");
		expect(world.backgroundBesideLive).toBe(0);
		expect(world.backgroundCalls).toBe(12);
		expect(hasGaps(world.transcript(OLD))).toBe(false);
	});
});

// ------------------------------------------------------------- 0.9.0

describe("a transcript that exists already", () => {
	const SEGMENTS = Array.from({ length: 12 }, (_, i) => ({ start: i * 5, end: i * 5 + 5, text: `Line ${i + 1} ${WORDS}.` }));

	it("becomes the lecture's transcript without Whisper, then slides and the summary follow", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		const target = await session.importTranscript("Bio", "2026-11-18", SEGMENTS);
		expect(target).toEqual({ path: NOTE });
		expect(world.serverStarts).toBe(0);
		expect(world.httpCalls).toBe(0);
		expect(world.transcript()).toContain(`**[0:00]** Line 1 ${WORDS}.`);
		expect(world.transcript()).toContain(`Line 12 ${WORDS}.`);
		expect(world.slideRuns).toBe(1);
		expect(world.summary()).toContain("A lecture about cells.");
		expect(session.status).toBe("done");
	});

	it("runs to the end on a low battery, like a file the user chose to transcribe", async () => {
		const world = new World();
		world.battery.set(30);
		const session = world.start(new FakeRecorder());
		await session.importTranscript("Bio", "2026-11-18", SEGMENTS);
		expect(world.transcript()).toContain("Line 12");
		expect(world.chats).toBe(1);
		expect(world.waiting()).toEqual([]);
	});

	it("without a chat model the transcript is written all the same, and the panel says that the summary failed", async () => {
		const world = new World();
		world.chatFailures = 9;
		const session = world.start(new FakeRecorder());
		let atHook = "";
		const target = await session.importTranscript("Bio", "2026-11-18", SEGMENTS, async (t) => void (atHook = world.transcript(t.path)));
		expect(target).toEqual({ path: NOTE });
		// Told once the transcript is there, before the summary is asked for.
		expect(atHook).toContain("Line 12");
		expect(world.transcript()).toBe(atHook); // and written once, not twice
		expect(session.error).toContain("the chat model is not reachable");
		expect(session.onlySummaryMissing).toBe(true);
		expect(session.isBusy).toBe(false);
	});

	it("a recording that ends without a chat model says that only its summary is missing; one whose note cannot be written does not", async () => {
		const world = new World();
		world.chatFailures = 9;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		await expect(session.stop()).rejects.toThrow("the chat model is not reachable");
		expect(session.onlySummaryMissing).toBe(true);
		expect(world.transcript()).toContain("Part 12");

		const locked = new World();
		const other = new FakeRecorder();
		const second = locked.start(other);
		await second.start("Bio", "2026-11-18");
		other.speak(60);
		await idle(second);
		locked.writeFails = () => true;
		await expect(second.stop()).rejects.toThrow("EBUSY");
		expect(second.onlySummaryMissing).toBe(false);
	});

	it("a lecture recorded before anything is installed waits as long as it takes, and is finished once Whisper and the chat model are there", async () => {
		const world = new World();
		world.serverFails = true;
		world.chatMissing = true;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.slice(5);
		recorder.speak(60);
		await idle(session);
		await session.stop();
		await world.runner.idle();
		// A day of tries, where three used to be the end of it.
		for (let i = 0; i < 20; i++) {
			world.clock += RETRY_PAUSE_MS + 1;
			await world.runner.run();
		}
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true, summary: true }, attempts: 0 }]);
		expect(world.notices).toEqual([]);
		expect(world.runner.missingService).toBe("speech");
		expect(queueLine(world.runner.snapshot(), tr)).toContain("waiting for speech-to-text, which is not set up");

		// Whisper is installed: tried at once, not after the pause. The summary then waits for its model.
		world.serverFails = false;
		world.runner.servicesChanged();
		await world.runner.idle();
		expect(world.transcript()).toContain("Part 1 ");
		expect(hasGaps(world.transcript())).toBe(false);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: false, summary: true }, attempts: 0 }]);
		expect(queueLine(world.runner.snapshot(), tr)).toContain("waiting for the chat model, which is not set up");

		world.chatMissing = false;
		world.runner.servicesChanged();
		await world.runner.idle();
		expect(world.summary()).toContain("A lecture about cells.");
		expect(world.waiting()).toEqual([]);
		expect(world.runner.missingService).toBeNull();
	});

	it("Stop without a chat model writes the lecture and leaves only the summary to the list; it does not say that Stop failed", async () => {
		const world = new World();
		world.chatMissing = true;
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(60);
		await idle(session);
		expect(await session.stop()).toEqual({ path: NOTE });
		expect(session.status).toBe("done");
		expect(session.error).toBeUndefined();
		expect(world.waiting()).toMatchObject([{ owed: { transcript: false, slides: false, summary: true } }]);
		// The battery is not what it waits for.
		expect(world.summary()).toBe("_The summary will be written later._");
		expect(said().some((m) => m.startsWith("The lecture note is written. Its summary waits for a chat model: Cannot reach Ollama"))).toBe(true);
		await world.runner.idle();
		// Taken off by hand: nothing is owed any more, and the note stops promising a summary.
		world.runner.remove({ path: NOTE });
		expect(world.waiting()).toEqual([]);
	});

	it("a speech service that goes away in the middle of a fill leaves one line for the rest, and the lecture waits", async () => {
		const world = new World();
		world.start(new FakeRecorder()); // the summary is the session's
		world.waitingLecture();
		const answer = world.whisper;
		world.whisper = async (n) => {
			if (n === 4) world.offline = true;
			return answer(n);
		};
		await world.runner.run();
		expect(world.backgroundCalls).toBe(4);
		expect(world.transcript()).toContain("Part 4 ");
		expect(world.transcript().match(/not transcribed/gi)).toHaveLength(1);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: true }, attempts: 0 }]);
		const before = world.transcript();
		world.clock += RETRY_PAUSE_MS + 1;
		await world.runner.run(); // still offline: the note is not touched
		expect(world.transcript()).toBe(before);
		world.offline = false;
		world.runner.servicesChanged();
		await world.runner.idle();
		expect(hasGaps(world.transcript())).toBe(false);
		expect(world.waiting()).toEqual([]);
	});

	it("refuses captions without text and a missing course, and leaves the note alone", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		await expect(session.importTranscript("Bio", "2026-11-18", [])).rejects.toThrow("no text");
		await expect(session.importTranscript(" ", "2026-11-18", SEGMENTS)).rejects.toThrow("Choose a course");
		expect(world.notes.size).toBe(0);
	});
});

describe("Make flashcards from this lecture note", () => {
	const NOTE_WITH = (summary: string): string => `## Summary\n\n${summary}\n\n## Transcript\n\n**[0:00]** Cells have membranes. ${WORDS}.\n\n${[30, 45, 59].map((s) => `**[0:${s}]** ${WORDS} ${WORDS} ${WORDS}.`).join("\n\n")}\n`;
	const QUESTIONS = "### In one sentence\nCells.\n\n### Questions to review\n1. What do cells have?";

	it("answers the summary's questions, also with the setting off", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.notes.set(NOTE, NOTE_WITH(QUESTIONS));
		world.chat = async () => "1. Cells have membranes.";
		expect(await session.makeFlashcards({ path: NOTE })).toBe(1);
		expect(sectionBody(world.notes.get(NOTE) ?? "", "Flashcards")).toContain("What do cells have?::Cells have membranes.");
		expect(world.chats).toBe(1);
		expect(session.status).toBe("done");
	});

	it("writes the summary first when there is none", async () => {
		const world = new World();
		const session = world.start(new FakeRecorder());
		world.notes.set(NOTE, NOTE_WITH("_No summary yet._"));
		world.chat = async (n) => (n === 1 ? QUESTIONS : "1. Cells have membranes.");
		expect(await session.makeFlashcards({ path: NOTE })).toBe(1);
		expect(world.summary()).toContain("Questions to review");
		expect(world.chats).toBe(2);
	});
});

describe("a speech service", () => {
	const service = (world: World): void => {
		world.settings.speechProvider = "api";
		world.settings.speechApiKey = "gsk_test";
	};

	it("transcribes live on a low battery: nothing of it runs here", async () => {
		const world = new World();
		service(world);
		world.battery.set(20);
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		expect(session.audioOnly).toBeNull();
		recorder.speak(60);
		await idle(session);
		await session.stop();
		expect(world.httpCalls).toBeGreaterThan(0);
		expect(hasGaps(world.transcript())).toBe(false);
	});

	it("that is not reachable leaves the lecture on the waiting list, with its recording", async () => {
		const world = new World();
		service(world);
		world.battery.set(90);
		world.whisper = async () => ({ status: 503, text: "overloaded" });
		const recorder = new FakeRecorder();
		const session = world.start(recorder);
		await session.start("Bio", "2026-11-18");
		recorder.speak(20);
		await idle(session);
		await session.stop();
		expect(hasGaps(world.transcript())).toBe(true);
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: true, summary: true } }]);
		expect(world.audio().length).toBeGreaterThan(0);
	});
});
