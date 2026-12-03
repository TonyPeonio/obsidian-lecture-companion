// The battery saver end to end, as far as that goes without Obsidian: a session that records on a
// low battery, and the runner that finishes waiting lectures. Everything around them is a fake: a
// battery whose level the test sets, a recorder that speaks on demand, a vault, a waiting-list
// store and a whisper-server in memory, a chat model that counts its calls. No real battery, no
// real MediaRecorder, no real Obsidian.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatteryReading, BatterySource } from "../src/core/battery";
import { batteryPolicy, isSummaryPlaceholder } from "../src/core/battery";
import { sectionBody, SECTION_SUMMARY, SECTION_TRANSCRIPT, upsertSection } from "../src/core/notes";
import { parseOpenRecording, recoverInterrupted, type AudioSink, type RecordingJournal } from "../src/core/recording";
import { looksLikeError } from "../src/core/report";
import { applyGapFills, fillGaps, type GapFillResult } from "../src/core/retranscribe";
import { gapLine, hasGaps } from "../src/core/transcript";
import { parseWaitingList, type WaitingEntry } from "../src/core/waiting";
import { RETRY_PAUSE_MS, WaitingRunner, type StepContext, type WaitingRunnerDeps } from "../src/core/waiting-runner";
import { transcribeWav } from "../src/core/whisper/client";
import type LectureCompanionPlugin from "../src/main";
import type { LectureRecorder, RecorderCallbacks, RecorderOptions } from "../src/recorder";
import { pluginLog } from "../src/report-modal";
import { LectureSession } from "../src/session";
import { DEFAULT_SETTINGS, type LectureCompanionSettings } from "../src/settings";

const RATE = 16000;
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
	settings: LectureCompanionSettings = { ...DEFAULT_SETTINGS, chunkSeconds: 5, summarizeOnStop: true, alignSlides: false, keepAudio: true, flashcards: false };
	httpCalls = 0;
	serverStarts = 0;
	serverFails = false;
	chats = 0;
	slideRuns = 0;
	notices: string[] = [];
	steps: string[] = [];
	clock = 1_000_000;
	/** As in main.ts: "Transcribe the missing parts" runs the user started that have not ended. */
	manualFills = 0;
	/** A test holds this open: a session that starts waits here, before its note is known (as on a slow course list). */
	aliasGate: Promise<void> = Promise.resolve();
	/** The chat model does not answer this many times. */
	chatFailures = 0;
	/** A write the test makes fail (a file that is locked, a disk that is full). */
	writeFails: (path: string, heading: string) => boolean = () => false;
	/** The decoded recording, for the gap fill. */
	recording: Float32Array = tone(60);
	/** Reading and decoding the recording (main.ts: readBinary, then decodeAudioFile). A test makes it slow, or fail. */
	decode: () => Promise<Float32Array> = async () => this.recording;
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
			busy: () => this.mustWait(),
			// As in main.ts: only a recording (or file transcription) known to go into another note leaves this one free.
			busyWith: (path) => this.mustWait() && !(this.manualFills === 0 && this.session?.isLive === true && this.session.target !== undefined && this.session.target.path !== path),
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
			notify: (message) => this.notices.push(message),
			commands: { transcript: "Transcribe the missing parts", summary: "Summarize this lecture note" },
			now: () => this.clock,
		};
	}

	/**
	 * main.ts's waitingMustWait: the user's own work runs, or a recording still has the journal's
	 * slot. Not a slot this session still owns while it is not busy: that is a Stop that failed.
	 */
	mustWait(): boolean {
		return (this.session?.isBusy ?? false) || this.manualFills > 0 || (this.journalStored !== null && this.session?.ownsJournal !== true);
	}

	/** main.ts's retranscribeMissing, on the fakes. */
	private async fillTranscript(entry: WaitingEntry, ctx: StepContext): Promise<GapFillResult | null> {
		this.steps.push("transcript");
		const target = { path: entry.path };
		const section = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
		if (!hasGaps(section)) return null;
		let unwritten = 0;
		const result = await fillGaps(section, {
			sampleRate: RATE,
			chunker: { maxChunkSec: 5 },
			// As in main.ts: the decode, and only the decode, is what the runner counts while it lasts.
			loadAudio: () => (ctx.decoding ? ctx.decoding(() => this.decode()) : this.decode()),
			transcribe: async (wav) => {
				if (this.serverFails) throw new Error("whisper-server is not installed");
				return transcribeWav(this.http as never, "http://127.0.0.1:1", wav, {});
			},
			signal: ctx.signal,
			onFill: async (fill) => {
				// As in main.ts: a session that is starting says first which note it goes into.
				await this.session?.targetSettled();
				if (!ctx.canWrite()) {
					unwritten++;
					return;
				}
				const now = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
				await this.vault.writeSection(target, SECTION_TRANSCRIPT, applyGapFills(now, [fill]), "replace");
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
		const fake = {
			settings: this.settings,
			vault: this.vault,
			battery: this.battery,
			waiting: this.runner,
			startServer: async () => {
				this.serverStarts++;
				if (this.serverFails) throw new Error("whisper-server is not installed");
				return "http://127.0.0.1:1";
			},
			learnCourseAlias: async () => this.aliasGate,
			ensureLectureNote: async () => {
				if (!this.notes.has(NOTE)) this.notes.set(NOTE, SKELETON);
				return { path: NOTE };
			},
			courseVocabulary: async () => [],
			server: { ensureRunning: async () => "http://127.0.0.1:1", touch: () => undefined },
			http: this.http,
			matchSlidesForSession: async () => {
				this.slideRuns++;
			},
			alignSlidesInNote: async () => 0,
			recoverInterruptedRecording: async (force = false) => {
				await recoverInterrupted(this.journal, { fileSize: this.vault.fileSize, readSection: this.vault.readSection, writeSection: (t, h, b) => this.vault.writeSection(t, h, b, "replace"), removeFile: this.vault.removeFile }, Date.now(), { force });
			},
			llm: () => ({
				chat: async () => {
					this.chats++;
					if (this.chatFailures > 0) {
						this.chatFailures--;
						throw new Error("the chat model is not reachable");
					}
					return "### In one sentence\nA lecture about cells.";
				},
			}),
			chatModel: () => "fake-model",
			noteKind: () => "lecture",
			seriesOfNote: async () => "Bio",
			ensureCourseLink: async () => undefined,
			addCourseTodos: async () => 0,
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
afterEach(() => vi.unstubAllGlobals());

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
		const session = world.start(new FakeRecorder());
		world.battery.set(90);
		world.waitingLecture();
		let answer!: (r: { status: number; text: string }) => void;
		const ok = world.whisper;
		world.whisper = (n) => (n === 2 ? new Promise((resolve) => (answer = resolve)) : ok(n));
		const running = world.runner.run();
		await until(() => world.httpCalls === 2, "the second chunk to be with Whisper");
		let fail!: (err: Error) => void;
		world.aliasGate = new Promise((_, reject) => (fail = reject));
		const starting = session.start("Bio", "2026-11-18");
		answer(await ok(2));
		fail(new Error("the course list could not be read"));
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

	it("stays away while a gap fill the user started runs, and has its turn when it has ended", async () => {
		const world = new World();
		world.start(new FakeRecorder());
		world.battery.set(60);
		world.waitingLecture();
		world.manualFills = 1; // main.ts counts "Transcribe the missing parts" from before its interrupt to its end
		world.battery.set(61); // on the charger there is a battery event for every percent
		expect(world.runner.isRunning).toBe(false);
		expect(await world.runner.run()).toBe(0);
		expect(await world.runner.run(true)).toBe(0);
		expect(world.steps).toEqual([]);
		world.manualFills = 0;
		await world.runner.run();
		expect(world.steps).toEqual(["transcript", "slides"]);
		expect(world.waiting()).toMatchObject([{ owed: { transcript: false, slides: false, summary: true } }]);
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
		// The recording was never closed: its entry is still in the slot, and it is this session's own.
		expect(world.journal.read()).not.toBeNull();
		expect(session.ownsJournal).toBe(true);
		world.writeFails = () => false;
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
		world.serverFails = true;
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
		world.serverFails = true;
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
		world.serverFails = true;
		await world.runner.run();
		expect(world.waiting()).toMatchObject([{ attempts: 1 }]); // failed: one run, not two

		world.serverFails = false;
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
				if (written === false) await world.vault.writeSection({ path: entry.path }, SECTION_SUMMARY, "_No summary yet._", "replace");
				return written;
			},
		});
		runner.add({ path: NOTE, course: "Bio", date: "2026-11-18", owed: { transcript: false, slides: false, summary: true } });
		expect(await runner.run()).toBe(1);
		expect(world.chats).toBe(0);
		expect(world.summary()).toBe("_No summary yet._");
		expect(world.notices).toEqual(["Bio 2026-11-18 is finished."]);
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

	it("asked for during a run, it ends when the work has ended, and a second pass writes the summary that had waited", async () => {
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
		answer(await ok(first));
		expect(await running).toBe(1); // it went on as a forced run: the newer lecture got its summary at 60%
		expect(await forced).toBe(1); // the second pass: the older lecture's summary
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
		world.chatFailures = 1; // the chat model is away for the newer lecture's summary
		const forced = world.runner.run(true);
		answer(await ok(first));
		expect(await running).toBe(0);
		expect(await forced).toBe(1); // the second pass: the older lecture's summary, which had waited for 80%
		expect(world.summary(older)).toContain("A lecture about cells.");
		// One command, one run counted against the lecture that failed: the second pass left it alone.
		expect(world.waiting()).toMatchObject([{ path: NOTE, owed: { transcript: false, summary: true }, attempts: 1 }]);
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
		// Something of the user's that is over at once (a gap fill by hand on a note without gaps).
		world.runner.interrupt();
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
