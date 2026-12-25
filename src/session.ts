// One lecture: microphone → chunker → whisper pipeline → note, then an optional summary.
// Owned by the plugin so the sidebar view can close and reopen without losing the session.

import { LcNotice as Notice, logError } from "./report-modal";
import { Chunker } from "./core/audio/chunker";
import { TranscriptionPipeline, type PipelineProgress, type TranscriptSegment } from "./core/audio/pipeline";
import { flashcardsOfNote } from "./core/anki";
import { generateFlashcards, renderFlashcards, SECTION_FLASHCARDS, type FlashcardInput } from "./core/flashcards";
import { extractTodos, safeFileName, sectionBody, SECTION_MY_NOTES, SECTION_SLIDES, SECTION_SUMMARY, SECTION_TRANSCRIPT, toISODate, transcriptToMarkdown } from "./core/notes";
import { buildCatchUpMessages } from "./core/catchup";
import { deadlineBullets, SECTION_DEADLINES } from "./core/deadlines";
import { AudioCopyWriter } from "./core/recording";
import { abortError } from "./core/abort";
import { batteryPercent, batteryPolicy, batteryRulesApply, couldHoldTranscription, isSummaryPlaceholder, maySummarize, nextHold, summaryPlaceholder, type BatteryPolicy, type BatteryReading } from "./core/battery";
import { lectureLabel, owesAnything, type Owed } from "./core/waiting";
import { waitingNotice } from "./core/waiting-runner";
import { cleanTypedNote, gapOfLine, hasGaps, recentText, renderTranscript, SLIDE_LINK_TAIL, type MarkKind, type TranscriptGap, type TranscriptMark } from "./core/transcript";
import { requestPrompt } from "./core/vocab";
import { progressLabel, summarizeLectureDetailed, tooShortToSummarize } from "./core/summarize";
import { serviceNotReady } from "./core/service-errors";
import { chunkLengths, sendWav, speechUrl } from "./speech";
import { SPEECH_LANGUAGES, speechCode } from "./core/whisper/languages";
import { fasterModel, keepsUp, median } from "./core/whisper/speed";
import type { ChatClient } from "./core/ollama";
import { t } from "./i18n";
import type LectureCompanionPlugin from "./main";
import { explainCaptureError, parseAudioSource } from "./core/audio/sources";
import { desktopPlatform, MicRecorder, TARGET_RATE, type LectureRecorder } from "./recorder";
import type { NoteTarget } from "./vault";

export type SessionStatus = "idle" | "starting" | "recording" | "paused" | "transcribing" | "finishing" | "matching" | "summarizing" | "done" | "error";

/** This far behind, the panel says so and Stop asks for patience. */
export const LAGGING_SEC = 60;
/** How many requests of a lecture it takes to judge this computer's speed. */
const MIN_TIMED_REQUESTS = 5;

const EMPTY_PROGRESS: PipelineProgress = { recordedSec: 0, transcribedSec: 0, queued: 0, busy: false };

/** Why a recording is audio only at the moment: the battery saver holds the transcript back, or Whisper did not start. */
export type AudioOnly = { reason: "battery"; percent: number; above: number } | { reason: "whisper" };

/** What the waiting list's summary step is given (see core/waiting-runner). */
export interface BackgroundWrite {
	signal: AbortSignal;
	/** Asked before every write: false once the plugin is unloaded, the user's own work uses this note, or the note is gone. */
	canWrite(): boolean;
	/** Told once the summary, the course note's sentence and the action items are in the note: only the flashcards are still to come. */
	summaryWritten?(): void;
	/** The summary is in the note from a run that was cancelled while the flashcards were made: only those are made now. */
	extrasOnly?: boolean;
}

/** A recording that is in the vault already (the recording inbox): moved next to the note, not copied. */
export interface MovedRecording {
	name: string;
	/** Moves the file to `path`; answers where the recording is now, or null when there is none to embed. */
	moveTo: (path: string) => Promise<string | null>;
	/**
	 * Told the note's transcript before this run (cleaned) once the note is known; answers the
	 * transcript to start from (see core/inbox `priorForRun`). Left out: the transcript as it is.
	 */
	prior?: (current: string, target: NoteTarget) => string;
}

/**
 * At Stop, a file that cannot be appended to is tried this often, this far apart (2.25 s in all):
 * long enough for a sync client or a virus scanner to let go of it, short enough not to be felt.
 */
const AUDIO_CLOSE_TRIES = 10;
const AUDIO_CLOSE_PAUSE_MS = 250;

export class LectureSession {
	status: SessionStatus = "idle";
	course = "";
	date = "";
	target?: NoteTarget;
	level = 0;
	error?: string;
	summary = "";
	/** While a long lecture is summarized in parts: "Reading part 2 of 3 (48:12 to 1:36:02)"; "" otherwise. */
	summaryProgress = "";
	audioPath?: string;
	readonly segments: TranscriptSegment[] = [];
	/** Seconds each request of this recording took, for judging whether the model keeps up here. */
	private requestSecs: number[] = [];
	/** ⭐/❓ marks set during this recording, and the notes typed during it (seconds on the recording timeline). */
	readonly marks: TranscriptMark[] = [];
	/** Stretches with speech that were not transcribed (a request failed, or the plugin was unloaded first). */
	readonly gaps: TranscriptGap[] = [];
	/** Course vocabulary put in front of every whisper prompt (see core/vocab). */
	vocab: string[] = [];

	/** Why the last recording stopped on its own, if it did. */
	autoStopReason?: string;
	/**
	 * Set while a recording keeps the audio but sends nothing to Whisper, for the panel to say so.
	 * Not an error, and not shown as one.
	 */
	audioOnly: AudioOnly | null = null;

	/** Appends the audio copy to its file while the recording runs. */
	private writer?: AudioCopyWriter;
	/** The journal's entry is this session's own: written at Start and not cleared yet. */
	private journalOpen = false;
	private chunker?: Chunker;
	private pipeline?: TranscriptionPipeline;
	private flushTimer?: number;
	private levelTimer?: number;
	private watchdogTimer?: number;
	private levelDirty = false;
	/** Transcript already in the note from an earlier recording of the same lecture. */
	private priorTranscript = "";
	private lastTick = 0;
	private lastSpeechAt = 0;
	private stopping = false;
	/** The plugin has been unloaded: what is running is brought to an end, and nothing new is started. */
	private disposed = false;
	private summaryAbort?: AbortController;
	/** The note a summary the user started (or the one after Stop) is being written into; see `summaryTarget`. */
	private summaryNote?: NoteTarget;
	/** A microphone recording (the battery saver applies), not a file the user asked to have transcribed. */
	private live = false;
	/** The battery saver holds live transcription back right now. */
	private batteryHold = false;
	/** Whisper could not be started at Start: this recording is audio only to its end. */
	private whisperDown = false;
	/** Some stretch with speech was left untranscribed on purpose: the lecture owes its transcript. */
	private heldAny = false;
	private unwatchBattery?: () => void;
	/**
	 * Lectures whose summary is in the note while its deadlines are not in the course TODO list
	 * yet, because the waiting list's work was stopped between the two writes. Key: the note (and
	 * date section); value: the summary that was there before, the last one whose deadlines were
	 * offered. Kept until Obsidian is closed, like what the list remembers of a cancelled summary,
	 * and follows a note that is renamed (`notesRenamed`).
	 */
	private deadlinesOwed = new Map<string, string>();
	/** The writes of the note that typed notes asked for, one after the other; never rejects. */
	private typedSaved: Promise<void> = Promise.resolve();
	/** Resolved unless a session is starting and its note is not known yet (see `targetSettled`). */
	private settled: Promise<void> = Promise.resolve();
	private settle: () => void = () => undefined;
	private listeners = new Set<() => void>();
	/** Called while a recording still runs, just before it is stopped by any way (see `onBeforeStop`). */
	private beforeStopListeners = new Set<() => void>();
	/** `finish` is summarizing its own recording or file (the only summary that may start while the session is live). */
	private summaryAfterStop = false;
	/**
	 * The transcript of this session is in its note, and only the summary after it failed or was
	 * cancelled (no chat model yet, most often). The error that ends `stop` is then not a lost lecture.
	 */
	onlySummaryMissing = false;
	private segmentListeners = new Set<(segments: TranscriptSegment[]) => void>();
	private summaryListeners = new Set<(delta: string) => void>();

	constructor(
		private plugin: LectureCompanionPlugin,
		private recorder: LectureRecorder = new MicRecorder(),
	) {}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/**
	 * `fn` runs while the recording is still running (recording or paused), right before it is
	 * stopped, whichever way that is: the panel's Stop, the Stop command or its hotkey, a stop on
	 * its own (silence, the maximum length, the computer's sleep, a lost microphone) and an unload.
	 * The panel puts a note that is typed and not yet entered into the transcript here: the words
	 * cannot be had back from the recording. Synchronous; an error in one is logged, never stops the stop.
	 */
	onBeforeStop(fn: () => void): () => void {
		this.beforeStopListeners.add(fn);
		return () => this.beforeStopListeners.delete(fn);
	}

	private beforeStop(): void {
		for (const fn of [...this.beforeStopListeners]) {
			try {
				fn();
			} catch (err) {
				logError(`Before the recording was stopped: ${(err as Error).message}`);
			}
		}
	}

	onSegments(fn: (segments: TranscriptSegment[]) => void): () => void {
		this.segmentListeners.add(fn);
		return () => this.segmentListeners.delete(fn);
	}

	onSummaryDelta(fn: (delta: string) => void): () => void {
		this.summaryListeners.add(fn);
		return () => this.summaryListeners.delete(fn);
	}

	get progress(): PipelineProgress {
		return this.pipeline?.progress ?? EMPTY_PROGRESS;
	}

	get lagSec(): number {
		return this.pipeline?.lagSec ?? 0;
	}

	get recordedSec(): number {
		return this.chunker?.recordedSec ?? 0;
	}

	get isLive(): boolean {
		return this.status === "recording" || this.status === "paused" || this.status === "starting" || this.status === "transcribing" || this.status === "finishing" || this.status === "matching";
	}

	get isBusy(): boolean {
		return this.isLive || this.status === "summarizing";
	}

	/**
	 * True from Start until this recording has been closed (audio closed, transcript written): the
	 * journal entry is then this recording's, which is open, and not that of one that was cut off.
	 */
	get ownsJournal(): boolean {
		return this.journalOpen;
	}

	/**
	 * The note that is being summarized by hand (or after Stop) right now, which need not be this
	 * session's own note: Summarize runs on any note. The waiting list leaves that note alone.
	 */
	get summaryTarget(): NoteTarget | undefined {
		return this.summaryNote;
	}

	/**
	 * Resolves once the note of a recording or file transcription that is starting is known, or
	 * its start has failed; at once when none is starting. Background work that was cancelled by
	 * that start waits for this before it decides whether its last answer may still be written:
	 * "not known yet" would otherwise count as "the same note", and the work would be thrown away.
	 * The start itself waits for nothing.
	 */
	targetSettled(): Promise<void> {
		return this.settled;
	}

	/**
	 * A note, or a folder of notes, was renamed or moved: what this session still owes the course
	 * TODO list for a lecture in it (`deadlinesOwed`) goes with it, as the waiting list's entries do.
	 */
	notesRenamed(oldPath: string, newPath: string): void {
		if (!oldPath || oldPath === newPath || this.deadlinesOwed.size === 0) return;
		const prefix = `${oldPath}/`;
		const moved = new Map<string, string>();
		for (const [key, before] of this.deadlinesOwed) {
			const cut = key.indexOf("\n");
			const path = key.slice(0, cut);
			const rest = key.slice(cut);
			const to = path === oldPath ? newPath : path.startsWith(prefix) ? `${newPath}/${path.slice(prefix.length)}` : path;
			moved.set(`${to}${rest}`, before);
		}
		this.deadlinesOwed = moved;
	}

	private awaitTarget(): void {
		this.settle();
		this.settled = new Promise<void>((resolve) => (this.settle = resolve));
	}

	/** Clears a finished or failed session so a new one can start. */
	reset(): void {
		if (this.isBusy) return;
		this.onlySummaryMissing = false;
		this.status = "idle";
		this.course = "";
		this.date = "";
		this.target = undefined;
		this.error = undefined;
		this.summary = "";
		this.audioPath = undefined;
		this.autoStopReason = undefined;
		this.stopWatchingBattery();
		this.audioOnly = null;
		this.live = false;
		this.batteryHold = false;
		this.whisperDown = false;
		this.heldAny = false;
		this.priorTranscript = "";
		this.segments.length = 0;
		this.marks.length = 0;
		this.gaps.length = 0;
		this.requestSecs = [];
		this.writer = undefined;
		this.vocab = [];
		this.chunker = undefined;
		this.pipeline = undefined;
		this.emit();
	}

	async start(course: string, date = toISODate()): Promise<void> {
		if (this.isBusy) throw new Error("A session is already running");
		const name = course.trim();
		if (!name) throw new Error("Choose a course first");
		this.reset();
		this.course = name;
		this.date = date;
		this.status = "starting";
		this.error = undefined;
		this.emit();
		// Pressing Record always records. Lectures being finished in the background give way as far
		// as they must: all of them when the list was told to wait for recordings, otherwise (once
		// the note is known, below) only work on the note this recording goes into. Until then
		// nothing of theirs is written and nothing new is sent to Whisper.
		this.awaitTarget();
		this.plugin.waiting?.interrupt();
		try {
			const policy = batteryPolicy(this.plugin.settings);
			const reading = this.batteryReading();
			// Without an audio copy there is no way back to words that were not transcribed, so then
			// the recording is transcribed live whatever the battery says, and Whisper must start.
			const canCopy = this.recorder.audioFormat() !== null;
			// On a low battery Whisper is not started at all: loading the model is the expensive part.
			const holdFromStart = canCopy && nextHold(policy, reading, false);
			let whisperError: Error | undefined;
			if (!holdFromStart) {
				try {
					await this.plugin.startServer();
				} catch (err) {
					// Whisper is missing or did not start. That used to stop the recording; now the audio
					// is recorded all the same, and the transcript is written from it later.
					if (!canCopy) throw err;
					whisperError = err instanceof Error ? err : new Error(String(err));
				}
			}
			await this.plugin.learnCourseAlias(name);
			this.target = await this.plugin.ensureLectureNote(name, date);
			this.settle();
			// The journal has one slot. An entry that is still in it is a recording whose saving on
			// unload never finished (Obsidian was quit and started again within the grace period):
			// it is finished now, because this recording's entry is about to take its place. Before
			// the note is read: the cut-off recording is often in this very note.
			this.journalOpen = false;
			// The note is known: background work on this very note stops now (and all of it, if an
			// entry of another recording is still in the journal and is about to be dealt with).
			this.plugin.waiting?.interrupt();
			await this.plugin.recoverInterruptedRecording(true);
			// A second recording of the same lecture appends instead of wiping the first.
			this.priorTranscript = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_TRANSCRIPT)) ?? "", true);
			const settings = this.plugin.settings;
			this.vocab = await this.plugin.courseVocabulary(name, this.target).catch(() => []);
			this.pipeline = this.makePipeline();
			this.chunker = new Chunker({ sampleRate: TARGET_RATE, ...chunkLengths(settings) });
			// The audio copy goes to its file while the lecture runs, under its final name, and the
			// journal says a recording is open: a crash leaves the file and the note as they are.
			// Decided here, once: an audio file begun in the middle of a lecture would not line up with
			// the times in the transcript. So whenever transcription could be held back during this
			// recording (a battery is known), the audio is kept even with "Keep the audio" off.
			const format = settings.keepAudio || couldHoldTranscription(policy, reading) || whisperError ? this.recorder.audioFormat() : null;
			if (format) await this.openAudioCopy(format.extension);
			this.live = true;
			if (whisperError) {
				this.whisperDown = true;
				logError(`whisper-server did not start: ${whisperError.message}`);
				new Notice(`Whisper did not start (${whisperError.message}). The audio is being recorded. Once Whisper works (see the setup checklist), the transcript is written from the recording by itself.`, 12_000);
			}
			this.refreshHold();
			this.writeJournal();
			await this.recorder.start({ source: parseAudioSource(settings.audioSource), deviceId: settings.inputDeviceId, keepAudio: format !== null, platform: desktopPlatform() }, {
				onAudio: (slice) => this.writer?.push(slice.arrayBuffer()),
				onFrame: (pcm) => {
					const chunker = this.chunker;
					const pipeline = this.pipeline;
					if (!chunker || !pipeline) return;
					for (const chunk of chunker.push(pcm)) {
						// A quiet voice never reaches the level below, and the recording must not be stopped for silence over it.
						if (!chunk.silent && this.status === "recording") this.lastSpeechAt = Date.now();
						pipeline.enqueue(chunk);
					}
					pipeline.setRecorded(chunker.recordedSec);
				},
				onLevel: (level) => {
					this.level = level;
					this.levelDirty = true;
					if (level >= 0.01 && this.status === "recording") this.lastSpeechAt = Date.now();
				},
				onLost: (reason) => void this.autoStop(reason),
			});
			this.status = "recording";
			// The hold follows the battery for as long as the recording runs, in both directions.
			this.unwatchBattery = this.plugin.battery?.subscribe(() => this.refreshHold());
			this.emit();
			// The recording runs: what it asks of Whisper is known now (a recording held to audio only
			// holds the list's transcripts too), and the lectures that had to wait for this start may go on.
			this.plugin.waiting?.interrupt();
			this.plugin.waiting?.nudge();
			this.levelTimer = window.setInterval(() => {
				if (this.levelDirty) {
					this.levelDirty = false;
					this.emit();
				}
			}, 100);
			this.flushTimer = window.setInterval(() => void this.flushPartial(), 60_000);
			this.lastTick = Date.now();
			this.lastSpeechAt = Date.now();
			this.watchdogTimer = window.setInterval(() => this.watchdog(), 5_000);
			// The recording is embedded in the note from the first second, not from the first transcript.
			if (this.audioPath) await this.writeTranscript().catch(() => undefined);
		} catch (err) {
			await this.recorder.stop().catch(() => undefined);
			await this.discardAudioCopy();
			this.clearTimers();
			this.status = "error";
			// After the status: a start that failed is not busy with any note.
			this.settle();
			this.error = explainCaptureError(err, parseAudioSource(this.plugin.settings.audioSource), desktopPlatform());
			this.emit();
			throw new Error(this.error);
		}
	}

	pause(): void {
		if (this.status !== "recording") return;
		this.recorder.pause();
		this.status = "paused";
		this.emit();
	}

	resume(): void {
		if (this.status !== "paused") return;
		this.recorder.resume();
		this.status = "recording";
		this.emit();
	}

	/** Puts a ⭐ Important / ❓ Confusing mark in the transcript at the current recording time. */
	mark(kind: MarkKind): TranscriptMark | null {
		if (this.status !== "recording" && this.status !== "paused") return null;
		// A typed note has words: it comes in through `note`.
		if (kind === "note") return null;
		const mark: TranscriptMark = { at: this.recordedSec, kind };
		this.marks.push(mark);
		this.emit();
		return mark;
	}

	/**
	 * Puts a note the student typed into the transcript, as a line of its own like a ⭐/❓ mark
	 * (`**[23:10]** ✏ this proof is on the exam`). `at`: the recording time it belongs to (the panel
	 * gives the time typing began); left out, or later than the recording is long, it is now. Works
	 * while the recording is paused and while it is audio only: nothing here waits for Whisper.
	 * null when no recording runs or nothing is left of the text (see `cleanTypedNote`).
	 * The words cannot be had back from the recording, so they are not kept in memory until the
	 * next write of the transcript: they go into the journal at once (a crash puts them back into
	 * the note, see `recoverInterrupted`), and the note is written now.
	 */
	note(text: string, at?: number): TranscriptMark | null {
		if (this.status !== "recording" && this.status !== "paused") return null;
		const clean = cleanTypedNote(text);
		if (!clean) return null;
		const now = this.recordedSec;
		const mark: TranscriptMark = { at: at !== undefined && Number.isFinite(at) ? Math.min(now, Math.max(0, at)) : now, kind: "note", text: clean };
		this.marks.push(mark);
		if (this.journalOpen) {
			const entry = this.plugin.vault.journal().read();
			if (entry) this.plugin.vault.journal().write({ ...entry, typed: [...(entry.typed ?? []), { at: mark.at, text: clean }] });
		}
		this.emit();
		this.typedSaved = this.typedSaved.then(async () => {
			// Stopped in the meantime: Stop writes the transcript itself, with every note in it.
			if (this.status === "recording" || this.status === "paused") await this.writeTranscript().catch(() => undefined);
		});
		return mark;
	}

	/** "Catch me up": the last `minutes` of the live transcript, summarized by the model. Not written to the note. */
	async catchUp(minutes: number, onDelta?: (delta: string) => void, signal?: AbortSignal): Promise<string> {
		const text = recentText(this.segments, Math.max(this.recordedSec, this.progress.transcribedSec), minutes);
		if (text.length < 40) {
			if (this.audioOnly) throw new Error(`Nothing of the last ${minutes} min is transcribed yet: this recording is audio only for now, and its transcript is written later.`);
			throw new Error(`Not enough has been transcribed in the last ${minutes} min yet.`);
		}
		const settings = this.plugin.settings;
		const out = await this.plugin.llm().chat({
			model: this.plugin.chatModel(),
			messages: buildCatchUpMessages(this.course, minutes, text),
			options: { num_ctx: Math.min(settings.numCtx, 8192), temperature: 0.2 },
			keep_alive: "10m",
			think: false,
			signal,
			onDelta,
		});
		return out.replace(/<think>[\s\S]*?<\/think>\s*/g, "").trim();
	}

	/**
	 * Safety net for forgotten recordings: the laptop went to sleep (wall clock jumped), the
	 * recording hit the maximum length, or nobody has spoken for a long time.
	 */
	private watchdog(): void {
		const now = Date.now();
		const gap = now - this.lastTick;
		this.lastTick = now;
		if (this.status !== "recording" && this.status !== "paused") return;
		if (gap > 30_000) {
			void this.autoStop(`the computer was asleep for ${Math.round(gap / 60_000)} min`);
			return;
		}
		const s = this.plugin.settings;
		if (s.maxRecordingMinutes > 0 && this.recordedSec >= s.maxRecordingMinutes * 60) {
			void this.autoStop(`the ${s.maxRecordingMinutes}-minute maximum was reached`);
			return;
		}
		if (s.autoStopSilenceMinutes > 0 && this.status === "recording" && now - this.lastSpeechAt > s.autoStopSilenceMinutes * 60_000) {
			void this.autoStop(`no speech for ${s.autoStopSilenceMinutes} min`);
		}
	}

	private async autoStop(reason: string): Promise<void> {
		if (this.stopping || (this.status !== "recording" && this.status !== "paused")) return;
		this.autoStopReason = reason;
		new Notice(`Lecture Companion stopped recording: ${reason}. Writing the note…`, 10_000);
		try {
			const target = await this.stop();
			if (target) new Notice(`Lecture note written: ${target.path}`);
		} catch (err) {
			new Notice(`Auto-stop failed: ${(err as Error).message}`, 10_000);
		}
	}

	/** Stops recording, waits for the transcript to catch up, writes the note, optionally summarizes. */
	async stop(): Promise<NoteTarget | undefined> {
		if (this.status !== "recording" && this.status !== "paused") return this.target;
		// While a note can still be taken: a note in the panel's box that was not entered yet goes in now.
		this.beforeStop();
		this.stopping = true;
		this.status = "finishing";
		this.clearTimers();
		this.emit();
		try {
			await this.recorder.stop();
			// The audio first: it cannot be made again, the transcript can. There is time here to wait
			// for a file that is held for a moment (on unload there is not).
			await this.closeAudioCopy(true);
			const last = this.chunker?.flush();
			if (last && this.pipeline) this.pipeline.enqueue(last);
			this.sayWhenBehind();
			await this.pipeline?.drain();
			// A write of the note that a typed note began is let end first: it must not land after the last one.
			await this.typedSaved;
			await this.finish();
		} catch (err) {
			this.status = "error";
			this.error = (err as Error).message;
			this.emit();
			throw err;
		} finally {
			this.stopping = false;
		}
		return this.target;
	}

	/**
	 * The lecture is over and its transcript is minutes behind: said once, because the next thing a
	 * student does is close the laptop. What the lecture showed about this computer is kept for the
	 * setup checklist, which then offers a model that keeps up.
	 */
	private sayWhenBehind(): void {
		const behind = this.audioOnly ? 0 : (this.pipeline?.lagSec ?? 0);
		const model = this.plugin.settings.whisperModel;
		// A few requests say nothing: another program may have been busy.
		const sec = this.requestSecs.length >= MIN_TIMED_REQUESTS ? median(this.requestSecs) : null;
		if (sec !== null) this.plugin.recordSpeed(model, sec);
		if (behind <= LAGGING_SEC) return;
		const slow = sec !== null && !keepsUp(sec) && fasterModel(model) !== null;
		new Notice([t("notice.stoppedBehind", { minutes: String(Math.max(1, Math.round(behind / 60))) }), ...(slow ? [t("notice.fasterModel", { model })] : [])].join(" "), 20_000);
	}

	/** Transcription pipeline shared by live recording and file transcription. */
	private makePipeline(): TranscriptionPipeline {
	const settings = this.plugin.settings;
	/** Set by `onError` for the `onGap` that follows it: Whisper or the speech service is not available. */
	let unavailable = false;
	return new TranscriptionPipeline(
			async (wav, request) => {
				// `startServer`, not `server.ensureRunning`: after a Start on a low battery the server
				// has never been started, and only this looks for the program before it starts it.
				const baseUrl = await this.plugin.startServer();
				const began = performance.now();
				const result = await sendWav(this.plugin, baseUrl, wav, {
					// `plain`: the first answer looped or repeated the prompt, so this request carries none.
					prompt: requestPrompt(settings.whisperVocabulary ? this.vocab : [], request),
					language: settings.language === "auto" ? undefined : settings.language,
					quiet: request.quiet,
				});
				this.plugin.server.touch();
				if (this.live && !speechUrl(settings) && !this.plugin.whisperShared) this.requestSecs.push((performance.now() - began) / 1000);
				return result;
			},
			{
				onSegments: (segs) => {
					this.segments.push(...segs);
					for (const l of this.segmentListeners) l(segs);
				},
				onProgress: () => this.emit(),
				onError: (err) => {
					unavailable = serviceNotReady(err) === "speech";
					this.error = `A chunk could not be transcribed: ${err.message}`;
					logError(this.error);
					this.emit();
				},
				// The transcript says where text is missing; the saved audio can be transcribed again there.
				onGap: (gap, _chunk, held) => {
					this.gaps.push(gap);
					// A speech service that cannot be reached, or whose limit is used up, is not a fault of
					// the audio: with the recording kept, the lecture waits and is finished from it later.
					if (held || (unavailable && this.audioPath !== undefined)) this.heldAny = true;
					unavailable = false;
				},
			},
			{ sampleRate: TARGET_RATE },
		);
	}

	/** Writes the transcript, matches slides and (optionally) summarizes; ends in "done". */
	private async finish(): Promise<void> {
		await this.writeTranscript();
		// Audio closed, transcript written: the recording is no longer open.
		this.closeJournal();
		this.level = 0;
		// Unloaded while the last chunks were being transcribed: the note is saved, and that is the
		// end. Slide matching and the summary would be requests to a model made by a plugin that is
		// no longer there (and would write into the note after the user turned the plugin off).
		// Stretches left out on purpose (the battery saver, or Whisper that did not start): the
		// lecture owes its transcript, and everything that is made from the transcript with it.
		// The same when an earlier recording into this note still waits for its transcript: its
		// lines are in the section above, and a summary now would be made without that part.
		const owesTranscript = this.live && (this.heldAny || (this.target !== undefined && this.plugin.waiting?.owesTranscript(this.target) === true));
		const settings = this.plugin.settings;
		if (this.disposed) {
			if (owesTranscript) this.putOnWaitingList({ transcript: true, slides: true, summary: settings.summarizeOnStop }, false);
			this.status = "done";
			this.emit();
			return;
		}
		const owed: Owed = { transcript: owesTranscript, slides: false, summary: false };
		/** Why the summary waits, when it is the chat model that was not there. */
		let noChatModel: string | null = null;
		if (owesTranscript) {
			// Slides are matched against the transcript and linked into it: both wait for it.
			owed.slides = true;
		} else if (this.segments.length > 0 && this.target) {
			this.status = "matching";
			this.emit();
			try {
				await this.plugin.matchSlidesForSession(this.course, this.date, this.target, transcriptToMarkdown(this.segments));
			} catch (err) {
				new Notice(`Slide matching failed: ${(err as Error).message}`, 8000);
			}
			// Unloaded while the slides were being matched: the transcript is not linked to them either,
			// because that writes into the note again.
			if (this.plugin.settings.alignSlides && !this.disposed) {
				await this.plugin.alignSlidesInNote(this.target, false).catch((err: Error) => new Notice(`Linking transcript to slides failed: ${err.message}`, 8000));
			}
		}
		// Not when the plugin was unloaded while the slides were being matched.
		if (settings.summarizeOnStop && !this.disposed) {
			// Never a summary of a transcript with stretches still to come: it would cover part of the
			// lecture, and the course note, the action items and the flashcards would be made from it.
			if (owesTranscript) owed.summary = true;
			else if (this.segments.length > 0) {
				// The battery saver is for recordings; a file the user asked to have transcribed is summarized.
				if (!this.live || maySummarize(batteryPolicy(settings), this.batteryReading())) {
					this.summaryAfterStop = true;
					try {
						await this.summarize();
					} catch (err) {
						// No chat model yet, or its server is off: the lecture is as good as finished, and the
						// waiting list writes the summary as soon as there is one.
						if (this.plugin.waiting && !this.disposed && serviceNotReady(err) === "chat") {
							owed.summary = true;
							noChatModel = (err as Error).message;
							this.error = undefined;
						} else {
							this.onlySummaryMissing = true;
							throw err;
						}
					} finally {
						this.summaryAfterStop = false;
					}
				}
				else if (!(await this.tooShortForSummary())) owed.summary = true;
			}
		}
		if (owesAnything(owed)) {
			if (owed.summary && !this.disposed) await this.writeSummaryPlaceholder(owed.transcript, noChatModel !== null).catch(() => undefined);
			this.putOnWaitingList(owed, !this.disposed && noChatModel === null);
			if (noChatModel !== null && !this.disposed) new Notice(t("notice.summaryWaits", { reason: noChatModel }), 15_000);
		}
		this.status = "done";
		this.emit();
		// A session has ended: lectures that wait, and those that gave way to it, may have their turn
		// now (the battery is looked at there).
		if (!this.disposed) this.plugin.waiting?.nudge();
	}

	/** The battery as the plugin knows it; null (not known) when there is no monitor, as in 0.4.0. */
	private batteryReading(): BatteryReading | null {
		return this.plugin.battery?.reading() ?? null;
	}

	/**
	 * Puts the hold on or takes it off, from the battery as it is now. Only for a microphone
	 * recording, and only with an audio copy: what is held must be on the recording.
	 */
	private refreshHold(): void {
		const pipeline = this.pipeline;
		if (!pipeline || !this.live) return;
		const policy = batteryPolicy(this.plugin.settings);
		const reading = this.batteryReading();
		const canHold = this.audioPath !== undefined;
		const was = JSON.stringify(this.audioOnly);
		this.batteryHold = canHold && nextHold(policy, reading, this.batteryHold);
		const hold = this.batteryHold || (this.whisperDown && canHold);
		pipeline.setHold(hold);
		this.audioOnly = this.batteryHold && reading ? { reason: "battery", percent: batteryPercent(reading), above: policy.transcribeAbove } : hold ? { reason: "whisper" } : null;
		// Said in the journal as soon as the hold begins: after a crash the lecture is then finished by itself.
		if (hold && this.journalOpen) {
			const entry = this.plugin.vault.journal().read();
			if (entry && !entry.heldForLater) this.plugin.vault.journal().write({ ...entry, heldForLater: true });
		}
		if (was !== JSON.stringify(this.audioOnly)) {
			this.emit();
			// What holds this recording's transcript holds the transcripts of the waiting list too: a
			// fill in progress stops now. When the hold comes off they may go on. Said here because
			// this listener runs after the list's own, which still saw the recording held.
			this.plugin.waiting?.interrupt();
			if (!this.audioOnly) this.plugin.waiting?.nudge();
		}
	}

	private stopWatchingBattery(): void {
		this.unwatchBattery?.();
		this.unwatchBattery = undefined;
	}

	/** Whether the summary after Stop would have been refused as too short (then none is owed either); says so as `summarize` does. */
	private async tooShortForSummary(): Promise<boolean> {
		if (!this.target) return true;
		const fromNote = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_TRANSCRIPT).catch(() => null)) ?? "", false);
		const tooShort = tooShortToSummarize(fromNote || transcriptToMarkdown(this.segments));
		if (tooShort) new Notice(tooShort, 8000);
		return tooShort !== null;
	}

	/** Says in the note that the summary is coming, unless the section already holds a summary (of an earlier recording). */
	private async writeSummaryPlaceholder(afterTranscript: boolean, noChatModel = false): Promise<void> {
		if (!this.target) return;
		const now = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_SUMMARY)) ?? "", false);
		if (now) return;
		const policy = batteryPolicy(this.plugin.settings);
		// The battery is named only when it is what the lecture waits for: not on a computer without
		// one (or full on mains), and not when the transcript waits for a Whisper that did not start.
		const batteryWaits = !noChatModel && batteryRulesApply(policy, this.batteryReading()) && !(this.whisperDown && !this.batteryHold);
		await this.plugin.vault.writeSection(this.target, SECTION_SUMMARY, summaryPlaceholder(policy, afterTranscript, batteryWaits), "replace");
	}

	/** The lecture goes on the list of lectures that are finished later. Synchronous: also called on unload. */
	private putOnWaitingList(owed: Owed, announce: boolean): void {
		const waiting = this.plugin.waiting;
		if (!this.target || !waiting || !owesAnything(owed)) return;
		waiting.add({ path: this.target.path, ...(this.target.parentHeading ? { parentHeading: this.target.parentHeading } : {}), course: this.course, date: this.date, owed });
		if (announce) new Notice(this.waitingMessage(owed, batteryPolicy(this.plugin.settings)), 12_000);
	}

	private waitingMessage(owed: Owed, policy: BatteryPolicy): string {
		const label = lectureLabel({ path: this.target?.path ?? "", course: this.course, date: this.date });
		// Whisper did not start: the battery is not what the transcript waits for.
		if (this.whisperDown && !this.batteryHold) return `${label}: the recording is saved. Lecture Companion will write the transcript from it by itself, once Whisper starts.`;
		// No battery rule applies to this reading (a computer without a battery, or full on mains),
		// so none is named: the lecture waits for an earlier recording's transcript in the same note.
		if (!batteryRulesApply(policy, this.batteryReading())) return `${label}: the recording is saved. Lecture Companion will write ${owed.transcript ? (owed.summary ? "the transcript and the summary" : "the transcript") : owed.summary ? "the summary" : "the rest"} by itself.`;
		return waitingNotice(label, owed, policy);
	}

	/**
	 * Transcribes an existing recording (already decoded to 16 kHz mono PCM) through the same
	 * chunker and pipeline as the microphone, then finishes the note like a live session.
	 */
	async transcribeAudio(course: string, date: string, pcm: Float32Array, original?: { name: string; bytes: ArrayBuffer } | MovedRecording): Promise<NoteTarget | undefined> {
		if (this.isBusy) throw new Error("A session is already running");
		// Unloaded while the file was being decoded (a long phone recording from the inbox): nothing is
		// started, Whisper is not started again, and no note is written by a plugin that is gone.
		if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is transcribed.");
		const name = course.trim();
		if (!name) throw new Error("Choose a course first");
		this.reset();
		this.course = name;
		this.date = date;
		this.status = "starting";
		this.emit();
		// Something the user asked for: lectures being finished in the background give way as far as
		// they must (see `start`).
		this.awaitTarget();
		this.plugin.waiting?.interrupt();
		try {
			await this.plugin.startServer();
			// Unloaded while Whisper was started: no note is written by a plugin that is gone.
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is transcribed.");
			await this.plugin.learnCourseAlias(name);
			this.target = await this.plugin.ensureLectureNote(name, date);
			// Or while the note was made: nothing is written into it.
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is transcribed.");
			this.settle();
			// The note is known: background work on this very note stops now.
			this.plugin.waiting?.interrupt();
			this.priorTranscript = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_TRANSCRIPT)) ?? "", true);
			// The recording inbox: a run of this file that was cut off may have left part of its
			// transcript; it says what to start from, and keeps that until this run has ended well.
			if (original && "moveTo" in original && original.prior) this.priorTranscript = original.prior(this.priorTranscript, this.target);
			const settings = this.plugin.settings;
			this.vocab = await this.plugin.courseVocabulary(name, this.target).catch(() => []);
			this.pipeline = this.makePipeline();
			this.chunker = new Chunker({ sampleRate: TARGET_RATE, ...chunkLengths(settings) });
			this.status = "transcribing";
			this.emit();
			// Feed in 100 ms frames so chunk boundaries fall at pauses, exactly like the mic path.
			const frame = TARGET_RATE / 10;
			for (let i = 0; i < pcm.length; i += frame) {
				for (const chunk of this.chunker.push(pcm.subarray(i, Math.min(pcm.length, i + frame)))) this.pipeline.enqueue(chunk);
			}
			const last = this.chunker.flush();
			if (last) this.pipeline.enqueue(last);
			this.pipeline.setRecorded(this.chunker.recordedSec);
			// The file is queued: the list is told now, when it can see how much of Whisper this takes
			// (its summaries go on beside it; its transcripts wait, and no waiting recording is decoded).
			this.plugin.waiting?.interrupt();
			this.plugin.waiting?.nudge();
			this.flushTimer = window.setInterval(() => void this.flushPartial(), 60_000);
			await this.pipeline.drain();
			this.clearTimers();
			if (original && this.target) {
				const ext = original.name.split(".").pop()?.toLowerCase() || "audio";
				const stem = original.name.replace(/\.[^.]+$/, "");
				const path = await this.plugin.vault.attachmentPath(`${safeFileName(stem)}.${ext}`, this.target.path);
				if ("bytes" in original) {
					await this.plugin.vault.createBinary(path, original.bytes);
					this.audioPath = path;
				} else {
					// A file that is in the vault already (the recording inbox) is moved, not copied: `moveTo`
					// answers where the recording is now, or null when there is none to embed.
					this.audioPath = (await original.moveTo(path)) ?? undefined;
				}
			}
			await this.finish();
		} catch (err) {
			this.clearTimers();
			this.status = "error";
			this.settle();
			this.error = (err as Error).message;
			this.emit();
			throw err;
		}
		return this.target;
	}

	/**
	 * A transcript that exists already (captions from Zoom, Teams or YouTube): written into the lecture
	 * note like a recording's, then slides and summary follow. Whisper is not started. `onWritten` is
	 * told as soon as the transcript is in the note. A summary that fails (no chat model yet) is
	 * shown in the panel and does not make the import one that failed.
	 */
	async importTranscript(course: string, date: string, segments: TranscriptSegment[], onWritten?: (target: NoteTarget) => Promise<void>): Promise<NoteTarget | undefined> {
		if (this.isBusy) throw new Error("A session is already running");
		const name = course.trim();
		if (!name) throw new Error("Choose a course first");
		if (segments.length === 0) throw new Error("There is no text in these captions");
		this.reset();
		this.course = name;
		this.date = date;
		this.status = "starting";
		this.emit();
		this.awaitTarget();
		this.plugin.waiting?.interrupt();
		try {
			await this.plugin.learnCourseAlias(name);
			this.target = await this.plugin.ensureLectureNote(name, date);
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is imported.");
			this.settle();
			this.plugin.waiting?.interrupt();
			this.priorTranscript = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_TRANSCRIPT)) ?? "", true);
			this.status = "transcribing";
			this.segments.push(...segments);
			for (const l of this.segmentListeners) l(segments);
			this.emit();
			await this.writeTranscript();
			await onWritten?.(this.target);
		} catch (err) {
			this.status = "error";
			this.settle();
			this.error = (err as Error).message;
			this.emit();
			throw err;
		}
		// `summarize` has said what went wrong (the panel's error line, the log).
		await this.finish().catch(() => undefined);
		return this.target;
	}

	/**
	 * Flashcards for a lecture note on request, whatever the setting says. They answer the summary's
	 * review questions, so a note without a summary gets one first. Answers how many were written.
	 */
	async makeFlashcards(target: NoteTarget): Promise<number> {
		if (this.isBusy) throw new Error("Wait until the transcription or summary has finished");
		const section = async (heading: string): Promise<string> => cleanTranscript((await this.plugin.vault.readSection(target, heading)) ?? "", false).trim();
		let summary = await section(SECTION_SUMMARY);
		if (!summary) {
			summary = await this.summarize(target);
			if (!summary) return 0;
			// With the setting on, the summary has just made them.
			const made = flashcardsOfNote(`## ${SECTION_FLASHCARDS}\n${await section(SECTION_FLASHCARDS)}`).length;
			if (made > 0) return made;
		}
		const transcript = (await section(SECTION_TRANSCRIPT)) || (await section(SECTION_MY_NOTES));
		const slideText = await section(SECTION_SLIDES);
		const course = await this.plugin.seriesOfNote(target.path);
		const date = /(\d{4}-\d{2}-\d{2})/.exec(target.parentHeading ?? target.path)?.[1] ?? toISODate();
		// As in `summarize`: the note and the chat model are taken while this runs.
		this.summaryNote = target;
		this.status = "summarizing";
		this.error = undefined;
		const releaseModel = this.plugin.chatOwner?.hold();
		this.plugin.waiting?.interrupt();
		this.summaryProgress = "Making flashcards…";
		this.emit();
		this.summaryAbort = new AbortController();
		try {
			return await this.writeFlashcards(target, { course, date, summary, transcript, slideText: slideText || undefined }, this.plugin.chatModel(), this.plugin.settings.numCtx, this.summaryAbort.signal, this.plugin.llm(), () => Promise.resolve());
		} finally {
			this.status = "done";
			this.summaryAbort = undefined;
			this.summaryProgress = "";
			this.summaryNote = undefined;
			releaseModel?.();
			this.emit();
			if (!this.disposed) this.plugin.waiting?.nudge();
		}
	}

	/** Summarizes the current session's transcript (or the target note's sections) into the Summary section. */
	async summarize(target: NoteTarget | undefined = this.target, meta?: { course: string; date: string }): Promise<string> {
		if (!target) throw new Error("No lecture note to summarize");
		if (this.disposed) throw new Error("Lecture Companion was unloaded; no summary is started.");
		// `stop()` calls this while "finishing"; only an active capture must be stopped first.
		if (this.status === "recording" || this.status === "paused" || this.status === "starting") throw new Error("Stop the recording first");
		// A file being transcribed (or a recording being finished) is not taken over by another summary
		// (an import's, say): it would say "summarizing" and then "done" while the file still runs, and
		// the waiting list would take Whisper and the file's note for free. Only `finish` summarizes then,
		// once: its own summary is no exemption for another one that starts while it runs.
		const ownStopSummary = this.summaryAfterStop;
		this.summaryAfterStop = false;
		if (this.isBusy && !ownStopSummary) throw new Error("Wait until the transcription or summary has finished");
		// Something the user asked for (or the end of a recording). Said first, then acted on: the
		// waiting list only reads this state. The chat model is taken for the whole summary, with its
		// flashcards (a background summary that has it is cancelled before this one's first request
		// goes out), and background work on this very note stops.
		this.summaryNote = target;
		this.status = "summarizing";
		this.summary = "";
		this.error = undefined;
		const releaseModel = this.plugin.chatOwner?.hold();
		this.plugin.waiting?.interrupt();
		this.emit();
		this.summaryAbort = new AbortController();
		try {
			const out = await this.writeSummary(target, meta, this.summaryAbort.signal, null);
			if (out.tooShort) new Notice(out.tooShort, 8000);
			// Written by hand (or at Stop): a lecture that waited for nothing but its summary waits no more.
			// Judged by the note, not by the list: stretches the user filled by hand are not owed any
			// more, and the summary just written must not be written a second time over their edits.
			else this.plugin.waiting?.summaryWritten(target, !hasGaps((await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT).catch(() => null)) ?? ""));
			this.status = "done";
			this.emit();
			return out.text;
		} catch (err) {
			const aborted = err instanceof Error && err.name === "AbortError";
			this.status = aborted ? "done" : "error";
			if (!aborted) {
				this.error = `Summary failed: ${(err as Error).message}`;
				logError(this.error);
			}
			this.emit();
			throw err;
		} finally {
			this.summaryAbort = undefined;
			this.summaryProgress = "";
			this.summaryNote = undefined;
			releaseModel?.();
			// This summary made background work give way: with the model and the note free again, the
			// lectures that wait have their turn without waiting for the next slow look (the battery is
			// looked at there).
			if (!this.disposed) this.plugin.waiting?.nudge();
		}
	}

	/**
	 * The summary of a lecture from the waiting list, with everything a summary after Stop has (the
	 * sentence in the course note, a meeting's action items, flashcards). It does not touch the
	 * session's state: the panel stays as it is and Record stays available, and the caller cancels
	 * it through the signal the moment a session starts. "too-short": the transcript is too short to
	 * summarize, so no summary is owed.
	 */
	async summarizeInBackground(target: NoteTarget, meta: { course: string; date: string }, background: BackgroundWrite): Promise<"written" | "too-short"> {
		if (this.disposed) throw abortError();
		// An earlier run wrote the summary and was cancelled while the flashcards were being made
		// (the user asked the chat model for something). The summary is not asked for again and not
		// written over what is in the note now, which the user may have edited since.
		if (background.extrasOnly && (await this.flashcardsForWrittenSummary(target, meta, background))) return "written";
		const out = await this.writeSummary(target, meta, background.signal, background);
		return out.tooShort ? "too-short" : "written";
	}

	/**
	 * A write of the waiting list that is not allowed any more ends the work quietly, like a
	 * cancelled one. While a recording is starting and its note is not known yet, the answer waits
	 * until it is (as the transcript fill does): "not known yet" would otherwise count as "this
	 * note", and an answer that has just come back would be thrown away. Only background work waits.
	 */
	private async allowBackgroundWrite(background: BackgroundWrite | null): Promise<void> {
		if (!background) return;
		await this.settled;
		if (!background.canWrite()) throw abortError();
	}

	/**
	 * The flashcards for a summary that is already in the note, for the waiting list. False: the
	 * note holds no summary (any more), so there is nothing to make cards from and the whole
	 * summary step is done instead.
	 */
	private async flashcardsForWrittenSummary(target: NoteTarget, meta: { course: string; date: string }, background: BackgroundWrite): Promise<boolean> {
		const summary = ((await this.plugin.vault.readSection(target, SECTION_SUMMARY)) ?? "").trim();
		if (!summary || isSummaryPlaceholder(summary) || /^_[^_\n]*_$/.test(summary)) return false;
		const settings = this.plugin.settings;
		if (!settings.flashcards || this.plugin.noteKind(meta.course) !== "lecture") return true;
		const fromNote = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "", false);
		const transcript = fromNote.trim() ? fromNote : cleanTranscript((await this.plugin.vault.readSection(target, SECTION_MY_NOTES)) ?? "", false);
		const slideText = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		const allowWrite = (): Promise<void> => this.allowBackgroundWrite(background);
		await allowWrite();
		await this.writeFlashcards(target, { course: meta.course, date: meta.date, summary, transcript, slideText: slideText || undefined }, this.plugin.chatModel(), settings.numCtx, background.signal, this.plugin.backgroundLlm(), allowWrite);
		return true;
	}

	/**
	 * Reads the note, asks the model and writes the Summary section and what follows from it.
	 * `background`: not for the panel (nothing is streamed into it, the session's own lecture is not
	 * read), and every write is asked for first.
	 */
	private async writeSummary(target: NoteTarget, meta: { course: string; date: string } | undefined, signal: AbortSignal, background: BackgroundWrite | null): Promise<{ text: string; tooShort: string | null }> {
		// A write that is not allowed any more ends the work quietly, like a cancelled one (and waits
		// for a starting recording's note to be known first): see `allowBackgroundWrite`.
		const allowWrite = (): Promise<void> => this.allowBackgroundWrite(background);
		// The list's summary asks the chat model as a borrower (see core/chat-owner); the user's own
		// takes the model for itself with every request.
		const client: ChatClient = background ? this.plugin.backgroundLlm() : this.plugin.llm();
		// Prefer the note (it holds earlier recordings too); fall back to the live segments,
		// then to the student's own notes (imported lectures that were never recorded).
		const fromNote = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "", false);
		let transcript = fromNote || (!background && this.segments.length > 0 ? transcriptToMarkdown(this.segments) : "");
		let source: "transcript" | "notes" = "transcript";
		if (!transcript.trim()) {
			transcript = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_MY_NOTES)) ?? "", false);
			source = "notes";
		}
		const slideText = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		if (!transcript.trim()) {
			throw new Error("Nothing to summarize: the Transcript and My notes sections are empty. Record the lecture or paste your notes under My notes first.");
		}
		// A few seconds of speech next to pages of slide text would become a summary of the slides.
		const tooShort = source === "transcript" ? tooShortToSummarize(transcript) : null;
		if (tooShort) return { text: "", tooShort };
		const settings = this.plugin.settings;
		// The live session's course, else whatever the note itself says (the command runs on any open note).
		const series = meta?.course ?? (target === this.target && this.course ? this.course : await this.plugin.seriesOfNote(target.path));
		const kind = this.plugin.noteKind(series);
		const date = meta?.date ?? (target === this.target && this.date ? this.date : (/(\d{4}-\d{2}-\d{2})/.exec(target.parentHeading ?? target.path)?.[1] ?? toISODate()));
		// Until the first word a model on this computer says nothing, for minutes where there is no
		// graphics card (qwen3.5:4b on 4 threads: about a minute for each ten minutes of lecture).
		const reading = t(settings.llmProvider === "ollama" ? "panel.modelReadsHere" : "panel.modelReads");
		if (!background) {
			this.summaryProgress = reading;
			this.emit();
		}
		const result = await summarizeLectureDetailed(
			client,
			{
				model: this.plugin.chatModel(),
				numCtx: settings.numCtx,
				temperature: 0.2,
				think: settings.thinking === "auto" ? undefined : settings.thinking === "on",
			},
			{
				course: series,
				date,
				transcript,
				source,
				kind,
				slideText: slideText || undefined,
				extraInstructions: settings.summaryInstructions,
				language: settings.summaryLanguage,
				spoken: SPEECH_LANGUAGES[speechCode(settings.language)],
			},
			(delta) => {
				if (background) return;
				if (this.summaryProgress === reading) {
					this.summaryProgress = "";
					this.emit();
				}
				this.summary += delta;
				for (const l of this.summaryListeners) l(delta);
			},
			signal,
			// A lecture too long for one call is read in parts; the panel says which one.
			(progress) => {
				if (background) return;
				this.summaryProgress = progressLabel(progress);
				this.emit();
			},
		);
		const text = result.text;
		if (!background) {
			this.summaryProgress = "";
			this.summary = text;
		}
		if (text && result.omissions.length > 0) new Notice("Part of the material, or the timestamps of a stretch, are not in the summary; the end of the summary says what is missing and why.", 10000);
		// A lecture's deadlines go to the course TODO list (below). What the summary being replaced
		// already listed was offered then, so it is read before it is gone.
		const deadlines = kind === "lecture" && settings.deadlinesToTodo && deadlineBullets(text).length > 0;
		// In a date section of a course note the summary's own headings stand beside "Summary", not
		// under it, so there the list is read by its own heading.
		let summaryBefore = "";
		if (deadlines && target.parentHeading) summaryBefore = `### ${SECTION_DEADLINES}\n${(await this.plugin.vault.readSection(target, SECTION_DEADLINES)) ?? ""}`;
		else if (deadlines) summaryBefore = (await this.plugin.vault.readSection(target, SECTION_SUMMARY)) ?? "";
		// Unless the summary that is in the note was written by the waiting list and that work was
		// stopped before its deadlines were offered (below): then what counts as offered is the
		// summary from before it, and the note's own bullets are still to be added.
		const owedKey = `${target.path}\n${target.parentHeading ?? ""}`;
		const owedBefore = this.deadlinesOwed.get(owedKey);
		if (deadlines && owedBefore !== undefined) summaryBefore = owedBefore;
		await allowWrite();
		await this.plugin.vault.writeSection(target, SECTION_SUMMARY, text || "_The model returned an empty summary._", "replace");
		// From here until the deadlines are in the course note, this summary's bullets are owed: the
		// list's work can be stopped at each of the questions below (the user records into this note,
		// asks the chat model for something, the battery falls), and the summary written next would
		// otherwise find these bullets in the note and take them for offered. A summary without
		// bullets (or with the setting off) owes nothing, and settles what an earlier one owed.
		if (deadlines) this.deadlinesOwed.set(owedKey, summaryBefore);
		else this.deadlinesOwed.delete(owedKey);
		// The course note lists each day with a one-sentence summary next to its link.
		const noteDate = /(\d{4}-\d{2}-\d{2})\.md$/.exec(target.path)?.[1];
		if (text && !target.parentHeading && noteDate) {
			await allowWrite();
			await this.plugin.ensureCourseLink(series, noteDate, target.path, text).catch((err: Error) => new Notice(`Could not update the course note: ${err.message}`, 6000));
		}
		// A meeting's action items also go to the series note's TODO list (already-listed ones are skipped).
		if (kind === "meeting" && text) {
			await allowWrite();
			const items = extractTodos(sectionBody(text, "Action items") ?? "").todos;
			const added = await this.plugin.addCourseTodos(series, items);
			if (added > 0) new Notice(`${added} action item${added === 1 ? "" : "s"} added to the ${series} TODO list.`, 6000);
		}
		// A lecture's announcements and deadlines go to the course note's TODO list too, each with its
		// [mm:ss] and a link back. Not what is already there, nor what the student ticked or deleted
		// (core/deadlines). A failure here is reported and does not fail the summary.
		// For the waiting list this is a write like the others: asked for first, and never made for
		// work that was cancelled or whose note is gone (the course note is not written then, and
		// what this summary announced stays owed, see above). Before the list is told that the
		// summary is in the note: a run that is stopped here does the whole step again.
		if (deadlines) {
			await allowWrite();
			try {
				const added = await this.plugin.addLectureDeadlines(series, target, { summary: text, previous: summaryBefore, label: date });
				if (added > 0) new Notice(`${added} deadline${added === 1 ? "" : "s"} added to ${series} TODO`, 6000);
			} catch (err) {
				new Notice(`Could not add the deadlines to the ${series} TODO list: ${(err as Error).message}`, 8000);
			}
			// Offered (or reported as not written, as after a summary by hand): not owed any more.
			this.deadlinesOwed.delete(owedKey);
		}
		// The summary and what follows from it without the model is in the note. The waiting list is
		// told: cancelled from here on (during the flashcards request), it does not write this
		// summary a second time, it only has the flashcards made (`flashcardsForWrittenSummary`).
		if (text) background?.summaryWritten?.();
		// Opt-in: answer the review questions from the transcript and write them as Spaced Repetition cards.
		if (settings.flashcards && kind === "lecture" && text) {
			await allowWrite();
			await this.writeFlashcards(target, { course: series, date, summary: text, transcript, slideText: slideText || undefined, conversation: result.conversation }, this.plugin.chatModel(), settings.numCtx, signal, client, allowWrite);
		}
		return { text, tooShort: null };
	}

	cancelSummary(): void {
		this.summaryAbort?.abort();
	}

	/**
	 * Answers the summary's review questions from the transcript and replaces the `## Flashcards`
	 * section (never duplicated on a re-run). A failure here is reported but does not fail the summary.
	 */
	private async writeFlashcards(target: NoteTarget, input: FlashcardInput, model: string, numCtx: number, signal: AbortSignal, client: ChatClient, allowWrite: () => Promise<void>): Promise<number> {
		try {
			const cards = await generateFlashcards(client, { model, numCtx, temperature: 0.2, think: false }, input, signal);
			if (cards.length === 0) {
				new Notice("No flashcards: the model could not answer the review questions from the transcript.", 6000);
				return 0;
			}
			await allowWrite();
			await this.plugin.vault.writeSection(target, SECTION_FLASHCARDS, renderFlashcards(cards), "replace");
			new Notice(`${cards.length} flashcard${cards.length === 1 ? "" : "s"} written.`, 4000);
			return cards.length;
		} catch (err) {
			if (!(err instanceof Error && err.name === "AbortError")) new Notice(`Flashcards failed: ${(err as Error).message}`, 8000);
			return 0;
		}
	}

	/**
	 * Called by the plugin on unload. A recording that is running is stopped and saved, not thrown
	 * away: the last slice of audio goes to the file, and the transcript is written with a line for
	 * every chunk that was still waiting for Whisper (there is no time to wait for it; the server is
	 * being stopped too). Disabling the plugin lets all of this finish. When Obsidian itself quits
	 * it may not, and then the next start finds the journal entry and finishes the job.
	 */
	async dispose(): Promise<void> {
		this.disposed = true;
		// Nothing is written in the background after an unload: nobody is left waiting for a note.
		this.settle();
		this.clearTimers();
		this.cancelSummary();
		// Said before the first await: a plugin update loads the new version while this one still
		// saves. That holds for a recording that was stopped and is still being transcribed too.
		const open = this.journalOpen ? this.plugin.vault.journal().read() : null;
		if (open) this.plugin.vault.journal().write({ ...open, closingAt: Date.now() });
		// Also before the first await, for the same reason: a recording with stretches held back is
		// on the waiting list before anything else can go wrong (the list is written synchronously).
		const recording = this.status === "recording" || this.status === "paused";
		// `afterSaving`: the chunks that were cut off by the unload are in `gaps` by then. They were
		// reported by a pipeline that was abandoned, which does not say "held", so a recording that
		// was on hold from its first second and had not finished a chunk yet is known by the hold.
		const owedOnUnload = (afterSaving = false): void => {
			const held = this.heldAny || (afterSaving && this.pipeline?.held === true && this.gaps.length > 0);
			if (recording && this.live && held) this.putOnWaitingList({ transcript: true, slides: true, summary: this.plugin.settings.summarizeOnStop }, false);
		};
		owedOnUnload();
		if (this.status === "recording" || this.status === "paused") {
			// A note typed and not yet entered is saved with the recording (the panel may still be open).
			this.beforeStop();
			this.stopping = true;
			this.status = "finishing";
			try {
				await this.recorder.stop().catch(() => undefined);
				await this.closeAudioCopy().catch(() => undefined);
				this.pipeline?.abandon();
				const last = this.chunker?.flush();
				if (last) this.pipeline?.enqueue(last);
				// A write of the note that a typed note began a moment ago ends before this one begins.
				await this.typedSaved;
				await this.writeTranscript();
				this.closeJournal();
				// The last chunk may have been the first one that was held.
				owedOnUnload(true);
				this.status = "done";
			} catch (err) {
				this.status = "error";
				this.error = (err as Error).message;
				logError(`The recording could not be saved on unload: ${this.error}`);
			} finally {
				this.stopping = false;
			}
			return;
		}
		// Stopping already, or transcribing a file: what is still waiting is marked as missing, and
		// the run that is in progress writes the note.
		this.pipeline?.abandon();
		if (this.recorder.active) await this.recorder.stop().catch(() => undefined);
	}

	/** Creates the audio file under its final name and the writer that appends to it. */
	private async openAudioCopy(extension: string): Promise<void> {
		if (!this.target) return;
		const stamp = new Date().toTimeString().slice(0, 5).replace(":", "");
		const name = `${safeFileName(this.course)} ${this.date} ${stamp}.${extension}`;
		const path = await this.plugin.vault.attachmentPath(name, this.target.path);
		// Created through the vault, so the embed in the note resolves at once. If this fails, the
		// first append creates the file, and if that fails too the writer keeps the audio in memory.
		await this.plugin.vault.createBinary(path, new ArrayBuffer(0)).catch((err: Error) => logError(`The audio file could not be created: ${err.message}`));
		this.audioPath = path;
		this.writer = new AudioCopyWriter(this.plugin.vault.audioSink(path), (err) => {
			new Notice(`The audio copy could not be written to ${path}: ${err.message}. It is kept in memory and written as soon as the file can be reached again.`, 10_000);
		});
	}

	/** Writes what is still waiting to the audio file. Says so when some of it could not be written. */
	private async closeAudioCopy(patient = false): Promise<void> {
		const writer = this.writer;
		const path = this.audioPath;
		this.writer = undefined;
		if (!writer || !path) return;
		const result = patient
			? await writer.close(AUDIO_CLOSE_TRIES, () => new Promise((resolve) => window.setTimeout(resolve, AUDIO_CLOSE_PAUSE_MS)))
			: await writer.close();
		if (result.unwritten.length === 0) {
			if (result.written === 0) await this.dropEmptyAudio(path);
			return;
		}
		const missing = result.unwritten.reduce((n, b) => n + b.byteLength, 0);
		if (result.written === 0) {
			// Nothing reached the file, so the whole recording is still in memory: one write, as up to 0.3.3.
			const all = new Uint8Array(missing);
			let at = 0;
			for (const part of result.unwritten) {
				all.set(new Uint8Array(part), at);
				at += part.byteLength;
			}
			try {
				await this.plugin.vault.createBinary(path, all.buffer);
				return;
			} catch (err) {
				new Notice(`The audio copy could not be saved: ${(err as Error).message}`, 10_000);
				await this.dropEmptyAudio(path);
				return;
			}
		}
		new Notice(`The end of the audio copy could not be written (${Math.ceil(missing / 1024)} KB are missing): ${result.error?.message ?? "the file could not be reached"}. The file holds the recording up to there.`, 10_000);
	}

	/** A recording that never started leaves no file, no embed and no journal entry. */
	private async discardAudioCopy(): Promise<void> {
		const writer = this.writer;
		const path = this.audioPath;
		this.writer = undefined;
		const written = writer ? (await writer.close(1)).written : 0;
		if (path && written === 0) await this.dropEmptyAudio(path);
		this.closeJournal();
	}

	/** Clears the journal entry, if it is this session's: another recording's entry is not this one's to clear. */
	private closeJournal(): void {
		if (!this.journalOpen) return;
		this.journalOpen = false;
		this.plugin.vault.journal().write(null);
	}

	private async dropEmptyAudio(path: string): Promise<void> {
		await this.plugin.vault.removeFile(path).catch(() => undefined);
		if (this.audioPath === path) this.audioPath = undefined;
	}

	/** The journal entry of the recording that is running (see core/recording). */
	private writeJournal(): void {
		if (!this.target) return;
		this.plugin.vault.journal().write({
			audioPath: this.audioPath ?? "",
			notePath: this.target.path,
			...(this.target.parentHeading ? { parentHeading: this.target.parentHeading } : {}),
			course: this.course,
			date: this.date,
			transcribedSec: this.pipeline?.progress.transcribedSec ?? 0,
			...(this.pipeline?.held ? { heldForLater: true } : {}),
		});
		this.journalOpen = true;
	}

	private async flushPartial(): Promise<void> {
		if ((this.segments.length === 0 && this.gaps.length === 0) || !this.target) return;
		await this.writeTranscript().catch(() => undefined);
	}

	private async writeTranscript(): Promise<void> {
		if (!this.target) return;
		const live = this.status === "recording" || this.status === "paused";
		// What the note is about to hold: after a crash, everything from here on is "not transcribed".
		const transcribedSec = this.pipeline?.progress.transcribedSec ?? 0;
		const lines: string[] = [];
		if (this.priorTranscript) lines.push(this.priorTranscript, "");
		if (this.audioPath) lines.push(`![[${this.audioPath.split("/").pop() ?? this.audioPath}]]`, "");
		if (this.segments.length > 0 || this.marks.length > 0 || this.gaps.length > 0) {
			lines.push(renderTranscript(this.segments, { marks: this.marks, gaps: this.gaps, markQuestions: this.plugin.settings.detectQuestions }));
		} else if (live && this.audioPath) lines.push("_Recording…_");
		else if (!this.priorTranscript) lines.push("_Nothing was transcribed._");
		await this.plugin.vault.writeSection(this.target, SECTION_TRANSCRIPT, lines.join("\n"), "replace");
		if (live && this.journalOpen) {
			const entry = this.plugin.vault.journal().read();
			if (entry) this.plugin.vault.journal().write({ ...entry, transcribedSec });
		}
	}

	private clearTimers(): void {
		if (this.flushTimer !== undefined) window.clearInterval(this.flushTimer);
		if (this.levelTimer !== undefined) window.clearInterval(this.levelTimer);
		if (this.watchdogTimer !== undefined) window.clearInterval(this.watchdogTimer);
		this.flushTimer = undefined;
		this.levelTimer = undefined;
		this.watchdogTimer = undefined;
		// The recording is over (stopped, unloaded, or it never started): the battery is not watched any more.
		this.stopWatchingBattery();
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}
}

/**
 * Strips placeholders (`_No transcript yet._`) and, for model input, audio embeds, so an empty
 * section reads as empty and a summary never sees "![[recording.webm]]" as the lecture.
 */
export function cleanTranscript(section: string, keepEmbeds: boolean): string {
	return section
		.split("\n")
		.filter((line) => {
			const t = line.trim();
			if (/^_[^_]*_$/.test(t)) return false;
			if (!keepEmbeds && /^!\[\[[^\]]*\]\]$/.test(t)) return false;
			// "Not transcribed" lines are for the reader; a model would summarize them as lecture content.
			if (!keepEmbeds && gapOfLine(t)) return false;
			return true;
		})
		// Slide links added by alignment are navigation, not lecture content.
		.map((line) => (keepEmbeds ? line : line.replace(SLIDE_LINK_TAIL, "")))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
