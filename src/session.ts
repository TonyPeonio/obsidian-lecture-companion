// One lecture: microphone → chunker → whisper pipeline → note, then an optional summary.
// Owned by the plugin so the sidebar view can close and reopen without losing the session.

import { LcNotice as Notice, logError, noteWritten } from "./report-modal";
import { Chunker, inPlace } from "./core/audio/chunker";
import { TranscriptionPipeline, type PipelineProgress, type TranscriptSegment } from "./core/audio/pipeline";
import { flashcardsOfNote } from "./core/anki";
import { extractReviewQuestions, generateFlashcards, SECTION_FLASHCARDS, withOwnCards, type FlashcardInput } from "./core/flashcards";
import { extractTodos, headingsBelow, safeFileName, sectionBody, SECTION_SLIDES, SECTION_SUMMARY, SECTION_TRANSCRIPT, toISODate, transcriptToMarkdown } from "./core/notes";
import { buildCatchUpMessages } from "./core/catchup";
import { deadlineBullets, SECTION_DEADLINES } from "./core/deadlines";
import { AudioCopyWriter, endsMarked, untilLine, type OpenRecording } from "./core/recording";
import { abortError } from "./core/abort";
import { batteryPercent, batteryPolicy, batteryRulesApply, couldHoldTranscription, isSummaryPlaceholder, maySummarize, nextHold, summaryPlaceholder, type BatteryPolicy, type BatteryReading } from "./core/battery";
import { lectureLabel, owesAnything, type Owed, type WaitingEntry } from "./core/waiting";
import { waitingNotice } from "./core/waiting-runner";
import { cleanTypedNote, findGaps, gapOfLine, hasGaps, recentText, renderTranscript, SLIDE_LINK_TAIL, type MarkKind, type TranscriptGap, type TranscriptMark } from "./core/transcript";
import { requestPrompt } from "./core/vocab";
import { withoutRecording } from "./core/play-target";
import { applyGapFills, type GapFill } from "./core/retranscribe";
import { progressLabel, summarizeLectureDetailed, tidyAnswer, tooShortToSummarize } from "./core/summarize";
import { serviceNotReady } from "./core/service-errors";
import { chunkLengths, sendWav, speechUrl } from "./speech";
import { SPEECH_LANGUAGES, speechCode } from "./core/whisper/languages";
import { fasterModel, keepsUp, median } from "./core/whisper/speed";
import type { ChatClient } from "./core/ollama";
import { reasonOf, t } from "./i18n";
import type LectureCompanionPlugin from "./main";
import { explainCaptureError, parseAudioSource } from "./core/audio/sources";
import { desktopPlatform, MicRecorder, TARGET_RATE, type LectureRecorder } from "./recorder";
import type { NoteTarget } from "./vault";

export type SessionStatus = "idle" | "starting" | "recording" | "paused" | "transcribing" | "finishing" | "matching" | "summarizing" | "done" | "error";

/** This far behind, the panel says so and Stop asks for patience. */
export const LAGGING_SEC = 60;
/** How many requests of a lecture it takes to judge this computer's speed. */
const MIN_TIMED_REQUESTS = 5;

/** Below this there is not even the noise of an empty room: the microphone gives zeros, it is muted. */
const NO_SOUND = 0.00001;
/** So many seconds of nothing are said. */
const NO_SOUND_SEC = 20;
/** Record waits this long at most for the course site to say its courses. */
const ALIAS_WAIT_MS = 3000;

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
/** Every summary has one of the two (see `writeSummary`). */
const HEADING_OR_TIME = /^#{1,6} |\[\d{1,2}:\d{2}(?::\d{2})?\]/m;
/** A line of a summary, whether or not its action item is ticked and its list is counted anew by now. */
const asWritten = (line: string): string => line.trim().replace(/\[[xX]\]/, "[ ]").replace(/^\d+/, "1");
/** Which of the lines is `line` after the student put a word into it or corrected one: the one that begins and ends most like it. */
function correctedLine(lines: readonly string[], line: string): number {
	const kept = lines.map((l) => {
		const most = Math.min(l.length, line.length);
		let [begin, end] = [0, 0];
		while (begin < most && l[begin] === line[begin]) begin++;
		while (end < most - begin && l[l.length - 1 - end] === line[line.length - 1 - end]) end++;
		return begin + end;
	});
	const best = Math.max(0, ...kept);
	return best >= 0.7 * line.length ? kept.lastIndexOf(best) : -1;
}
const AUDIO_CLOSE_PAUSE_MS = 250;

/** A file the user picked. `again`: the note has this recording already, at `path`; its transcript is written anew. */
export interface PickedRecording {
	name: string;
	bytes: ArrayBuffer;
	again?: { link: string; path: string };
}

/** Resolves when `work` has ended or the signal is given, whichever comes first. */
function unlessAborted(work: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
	return Promise.race([work, new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })))]);
}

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
	/** The same in the student's language, for the panel: it stays there until the next recording. */
	autoStopNotice?: string;
	/**
	 * Set while a recording keeps the audio but sends nothing to Whisper, for the panel to say so.
	 * Not an error, and not shown as one.
	 */
	audioOnly: AudioOnly | null = null;

	/** Appends the audio copy to its file while the recording runs. */
	private writer?: AudioCopyWriter;
	/** The journal's entry is this session's own: written at Start and not cleared yet. */
	private journalOpen = false;
	/** The name of this recording in the journal. */
	private journalRun = "";
	private chunker?: Chunker;
	private pipeline?: TranscriptionPipeline;
	private flushTimer?: number;
	private levelTimer?: number;
	private watchdogTimer?: number;
	private levelDirty = false;
	/** Transcript already in the note from an earlier recording of the same lecture. */
	private priorTranscript = "";
	private lastTick = 0;
	/** How long the recording was at `lastTick`. */
	private lastRecorded = 0;
	private lastSpeechAt = 0;
	/** The recorder has delivered sound (a muted microphone gives zeros), and the notice that it has not. */
	private heard = false;
	private noSound?: Notice;
	/** Counts the recordings, so that something that began with one knows whether it still runs. */
	private run = 0;
	/** When the last stretch began to be transcribed (Stop, or a file), and from where. */
	private endingSince: { at: number; sec: number } | null = null;
	/** Ends the transcription of a file at once; set while one runs (see `stopFile`). */
	private endFile?: () => void;
	private stopping = false;
	/** Given when the next recording begins while this lecture is still being finished: the rest goes on the waiting list. */
	private leaving = new AbortController();
	/** Settles when what the session does has ended altogether (`finish` passes states that look like an end). */
	private work: Promise<void> = Promise.resolve();
	private working = false;
	/** The file being transcribed is moved to its lecture at the end (the recording inbox): it can be read again later. */
	private movable = false;
	/** The plugin has been unloaded: what is running is brought to an end, and nothing new is started. */
	private disposed = false;
	private summaryAbort?: AbortController;
	/** The note that `summary` is of: not always this session's own. */
	summarized?: NoteTarget;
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
	/**
	 * Lectures (keys as in `deadlinesOwed`) that had no summary when they were recorded: what stands under Summary before
	 * the first one is the student's own, whatever it looks like. Kept over a restart by main.ts.
	 */
	readonly noSummaryYet = new Set<string>();
	saveNoSummaryYet = (): void => undefined;
	/**
	 * The questions of the plugin's own cards (a key as in `deadlinesOwed`, a line end, the question): the next cards take
	 * their place, whatever the summary asks by then. Any other card is the student's. Kept over a restart by main.ts.
	 */
	readonly cardsMade = new Set<string>();
	saveCardsMade = (): void => undefined;
	/** The last line of each lecture's summary as the plugin wrote it (before it a key, and which of the lines that begin like it is meant): what stands below it is the student's. Kept over a restart by main.ts. */
	readonly summaryEnds = new Set<string>();
	saveSummaryEnds = (): void => undefined;
	/** The writes of the note that typed notes asked for, one after the other; never rejects. */
	private typedSaved: Promise<void> = Promise.resolve();
	/** Resolved unless a session is starting and its note is not known yet (see `targetSettled`). */
	private settled: Promise<void> = Promise.resolve();
	private settle: () => void = () => undefined;
	private listeners = new Set<() => void>();
	/** Called while a recording still runs, just before it is stopped by any way (see `onBeforeStop`). */
	private beforeStopListeners = new Set<() => void>();
	/**
	 * `finish` is summarizing its own recording or file (the only summary that may start while the
	 * session is live): what takes that summary off the waiting list when none is owed after all.
	 */
	private summaryAfterStop: (() => void) | null = null;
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

	/** Seconds until everything that was recorded is transcribed, by the pace since Stop (or since the file was begun); null while that says nothing yet. */
	get leftSec(): number | null {
		if (!this.endingSince || (this.status !== "finishing" && this.status !== "transcribing")) return null;
		const { recordedSec, transcribedSec } = this.progress;
		const done = transcribedSec - this.endingSince.sec;
		if (done < 60) return null;
		return (Math.max(0, recordedSec - transcribedSec) * (Date.now() - this.endingSince.at)) / 1000 / done;
	}

	get lagSec(): number {
		return this.pipeline?.lagSec ?? 0;
	}

	/** Far behind the lecture, and not because the model is still being loaded: Whisper has answered. */
	get tooSlow(): boolean {
		return this.lagSec > LAGGING_SEC && this.requestSecs.length > 0;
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
	 * Whether Record can be pressed: nothing runs, or only what the waiting list can finish later,
	 * beside the recording (a transcript whose audio is kept, the slides, a summary).
	 */
	get canRecord(): boolean {
		if (!this.isBusy) return true;
		if (!this.plugin.waiting || this.disposed) return false;
		if (this.status === "finishing" || this.status === "transcribing") return this.audioPath !== undefined || this.movable;
		return this.status === "matching" || this.status === "summarizing";
	}

	/**
	 * The next lecture begins: what is left of the last one (or of a file) goes on the waiting list.
	 * Nothing is waited for that takes long, not even the request that is with Whisper.
	 */
	private async giveWay(): Promise<void> {
		this.leaving.abort();
		if (this.status === "finishing" || this.status === "transcribing") {
			// The last piece may still be on its way from the microphone: held as well.
			this.pipeline?.setHold(true);
			this.pipeline?.leaveRest();
		} else this.cancelSummary();
		await this.work;
	}

	/** The rest of a lecture or a file that is being transcribed is left to the waiting list, and the panel is free. */
	async finishInBackground(): Promise<void> {
		if ((this.status === "finishing" || this.status === "transcribing") && this.canRecord) await this.giveWay();
	}

	/** Something that keeps the session busy begins; the function returned says that it has ended. */
	private begin(): () => void {
		if (this.leaving.signal.aborted) this.leaving = new AbortController();
		let ended!: () => void;
		this.working = true;
		this.work = new Promise((resolve) => {
			ended = () => {
				this.working = false;
				resolve();
			};
		});
		return ended;
	}

	/** Resolves when what the session was doing (a Stop, a file, a summary) has come to its end. */
	async ended(): Promise<void> {
		if (this.working) await this.work;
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
	 * A note, or a folder of notes, was renamed or moved: the recording and the summary go on in it,
	 * and what this session still owes the course TODO list for a lecture in it (`deadlinesOwed`)
	 * goes with it, as the waiting list's entries do.
	 */
	notesRenamed(oldPath: string, newPath: string): void {
		if (!oldPath || oldPath === newPath) return;
		const prefix = `${oldPath}/`;
		const movedTo = (path: string): string => (path === oldPath ? newPath : path.startsWith(prefix) ? `${newPath}/${path.slice(prefix.length)}` : path);
		// In place: the work that is going on holds the same object.
		for (const note of new Set([this.target, this.summaryNote, this.summarized])) if (note) note.path = movedTo(note.path);
		if (this.audioPath) this.audioPath = movedTo(this.audioPath);
		// Also that of a recording that was cut off and waits for its note (it is not this session's).
		const open = this.plugin.vault.journal().read();
		const there = open && { ...open, notePath: movedTo(open.notePath), audioPath: movedTo(open.audioPath) };
		if (there && (there.notePath !== open.notePath || there.audioPath !== open.audioPath)) this.plugin.vault.journal().write(there);
		const moved = new Map<string, string>();
		for (const [key, before] of this.deadlinesOwed) {
			const cut = key.indexOf("\n");
			const path = key.slice(0, cut);
			const rest = key.slice(cut);
			moved.set(`${movedTo(path)}${rest}`, before);
		}
		this.deadlinesOwed = moved;
		for (const [keys, save] of [[this.noSummaryYet, this.saveNoSummaryYet], [this.cardsMade, this.saveCardsMade], [this.summaryEnds, this.saveSummaryEnds]] as const) {
			const before = [...keys];
			// Said for every file in a folder that is renamed, and most are no lecture.
			if (!before.some((key) => key.startsWith(oldPath))) continue;
			keys.clear();
			for (const key of before) keys.add(key.replace(/^[^\n]*/, (path) => movedTo(path)));
			save();
		}
	}

	/**
	 * A missing part of an earlier recording was written into this note ("Transcribe the missing parts",
	 * begun before this recording): the copy of the earlier transcript, which every write of this
	 * recording puts back, gets it too.
	 */
	partFilled(target: NoteTarget, fill: GapFill): void {
		if (!this.isLive || this.target?.path !== target.path || this.target.parentHeading !== target.parentHeading) return;
		this.priorTranscript = applyGapFills(this.priorTranscript, [fill]);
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
		this.summarized = undefined;
		this.audioPath = undefined;
		this.movable = false;
		this.leaving = new AbortController();
		this.autoStopReason = undefined;
		this.autoStopNotice = undefined;
		this.stopWatchingBattery();
		this.audioOnly = null;
		this.live = false;
		this.batteryHold = false;
		this.whisperDown = false;
		this.heldAny = false;
		this.heard = false;
		this.endingSince = null;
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
		if (!this.canRecord) throw new Error(t("err.sessionRunning"));
		const name = this.plugin.courseNamed(course);
		if (!name) throw new Error(t("err.chooseCourse"));
		if (this.isBusy || this.working) {
			await this.giveWay();
			// Pressed twice: the first one has it.
			if (this.isBusy) throw new Error(t("err.sessionRunning"));
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is recorded.");
		}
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
		let noAnswer: Notice | undefined;
		/** A recording whose note could not be written until now: this one takes its place in the journal. */
		let waits: OpenRecording | null = null;
		try {
			const policy = batteryPolicy(this.plugin.settings);
			const reading = this.batteryReading();
			// Without an audio copy there is no way back to words that were not transcribed, so then
			// the recording is transcribed live whatever the battery says, and Whisper must start.
			const canCopy = this.recorder.audioFormat() !== null;
			// On a low battery Whisper is not started at all: loading the model is the expensive part.
			const holdFromStart = canCopy && nextHold(policy, reading, false);
			let whisperError: Error | undefined;
			// Where the audio is kept anyway, nothing waits for Whisper: the model loads for seconds, now and
			// then for minutes, while the lecturer speaks. The pieces wait for it (see `makePipeline`).
			const keeps = canCopy && (this.plugin.settings.keepAudio || couldHoldTranscription(policy, reading));
			const run = ++this.run;
			if (!holdFromStart && keeps) {
				this.plugin.startServer().catch((err: unknown) => {
					const runs = this.status === "starting" || this.status === "recording" || this.status === "paused";
					if (this.run === run && runs && !this.disposed) this.whisperFailed(err instanceof Error ? err : new Error(String(err)));
				});
			} else if (!holdFromStart) {
				try {
					await this.plugin.startServer();
				} catch (err) {
					// Whisper is missing or did not start. That used to stop the recording; now the audio
					// is recorded all the same, and the transcript is written from it later.
					if (!canCopy) throw err;
					whisperError = err instanceof Error ? err : new Error(String(err));
				}
			}
			// Asks the course site when its courses are not known yet. A slow site must not cost the first minutes.
			const alias = this.plugin.learnCourseAlias(name, date).catch((err: Error) => logError(`The course site's name for ${name} was not found: ${err.message}`));
			await Promise.race([alias, new Promise<void>((resolve) => window.setTimeout(resolve, ALIAS_WAIT_MS))]);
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
			if (!cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_SUMMARY)) ?? "", false)) this.setNoSummary(this.target, true);
			// A second recording of the same lecture appends instead of wiping the first.
			this.priorTranscript = await this.readPrior(this.target);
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
			if (whisperError) this.whisperFailed(whisperError);
			this.refreshHold();
			waits = this.plugin.vault.journal().read();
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
					if (level > NO_SOUND) {
						this.heard = true;
						this.noSound?.hide();
						this.noSound = undefined;
					}
					this.levelDirty = true;
					if (level >= 0.01 && this.status === "recording") this.lastSpeechAt = Date.now();
				},
				onNoAnswer: () => {
					if (!this.disposed) noAnswer = new Notice(t("notice.microphoneNoAnswer"), 0);
				},
				onOtherMicrophone: (name) => new Notice(t("notice.otherMicrophone", { name: name || t("set.systemDefault") }), 12_000),
				onLost: (source) =>
					void (source === "microphone"
						? this.autoStop("the microphone stopped (device removed or access revoked)", t("notice.autoStopMicrophone"))
						: this.autoStop("the computer's audio capture stopped (screen capture ended or access revoked)", t("notice.autoStopSystem"))),
			});
			noAnswer?.hide();
			// The microphone answered after the plugin was switched off: it is let go of again.
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is recorded.");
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
			this.lastRecorded = 0;
			this.lastSpeechAt = Date.now();
			this.watchdogTimer = window.setInterval(() => this.watchdog(), 5_000);
			// The recording is embedded in the note from the first second, not from the first transcript.
			if (this.audioPath) await this.writeTranscript().catch(() => undefined);
		} catch (err) {
			noAnswer?.hide();
			// Switched off meanwhile: the plugin may be on again and record under this very name. The next start clears up what is left.
			if (this.disposed) this.writer = undefined;
			await this.recorder.stop().catch(() => undefined);
			if (!this.disposed) await this.discardAudioCopy();
			this.clearTimers();
			this.status = "error";
			// After the status: a start that failed is not busy with any note.
			this.settle();
			this.error = explainCaptureError(err, parseAudioSource(this.plugin.settings.audioSource), desktopPlatform(), t);
			this.emit();
			// The recording whose place this one was to take is still to be finished.
			if (waits && !this.disposed) this.plugin.vault.journal().write(waits);
			this.leaveToRecovery();
			throw new Error(this.error);
		}
	}

	/** Whisper did not start: the recording is audio only to its end, and the transcript is written from it later. */
	private whisperFailed(err: Error): void {
		this.whisperDown = true;
		logError(`whisper-server did not start: ${err.message}`);
		new Notice(t("notice.whisperDidNotStart", { reason: reasonOf(err) }), 12_000);
		this.refreshHold();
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
		// The break was no silence.
		this.lastSpeechAt = Date.now();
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
		this.changeJournal((entry) => ({ ...entry, typed: [...(entry.typed ?? []), { at: mark.at, text: clean }] }));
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
			if (this.audioOnly) throw new Error(t("err.audioOnlyYet", { minutes }));
			throw new Error(t("err.tooLittleYet", { minutes }));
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
		return tidyAnswer(out).trim();
	}

	/**
	 * Safety net for forgotten recordings: the laptop went to sleep (wall clock jumped), the
	 * recording hit the maximum length, or nobody has spoken for a long time.
	 */
	private watchdog(): void {
		const now = Date.now();
		const gap = now - this.lastTick;
		this.lastTick = now;
		const heardSec = this.recordedSec - this.lastRecorded;
		this.lastRecorded = this.recordedSec;
		if (this.status !== "recording" && this.status !== "paused") return;
		// In a window that nobody sees, Chromium may run this once a minute: a recording that grew with
		// the clock was not asleep. (A pause has nothing to tell the two apart but the time.)
		if (this.status === "paused" ? gap > 90_000 : gap > 30_000 && heardSec * 1000 < gap / 2) {
			const minutes = Math.round(gap / 60_000);
			void this.autoStop(`the computer was asleep for ${minutes} min`, t("notice.autoStopSleep", { minutes }));
			return;
		}
		// The computer's own sound is silent until something plays; a microphone never is, unless it is muted.
		if (!this.heard && !this.noSound && this.recordedSec >= NO_SOUND_SEC && parseAudioSource(this.plugin.settings.audioSource) !== "system") this.noSound = new Notice(t("notice.noSound"), 0);
		const s = this.plugin.settings;
		if (s.maxRecordingMinutes > 0 && this.recordedSec >= s.maxRecordingMinutes * 60) {
			void this.autoStop(`the ${s.maxRecordingMinutes}-minute maximum was reached`, t("notice.autoStopMax", { minutes: s.maxRecordingMinutes }));
			return;
		}
		if (s.autoStopSilenceMinutes > 0 && this.status === "recording" && now - this.lastSpeechAt > s.autoStopSilenceMinutes * 60_000) {
			void this.autoStop(`no speech for ${s.autoStopSilenceMinutes} min`, t("notice.autoStopSilence", { minutes: s.autoStopSilenceMinutes }));
		}
	}

	private async autoStop(reason: string, notice: string): Promise<void> {
		if (this.stopping || (this.status !== "recording" && this.status !== "paused")) return;
		this.autoStopReason = reason;
		this.autoStopNotice = notice;
		// Stays until it is clicked: the student may have the slides in front, or be out of the room.
		new Notice(notice, 0);
		try {
			const target = await this.stop();
			if (target) noteWritten(this.plugin, t("notice.lectureWritten", { path: target.path }), target.path);
		} catch (err) {
			new Notice(t("notice.autoStopFailed", { reason: reasonOf(err) }), 10_000);
		}
	}

	/** Stops recording, waits for the transcript to catch up, writes the note, optionally summarizes. */
	async stop(): Promise<NoteTarget | undefined> {
		if (this.status !== "recording" && this.status !== "paused") return this.target;
		const ended = this.begin();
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
			this.endingSince = { at: Date.now(), sec: this.progress.transcribedSec };
			await this.pipeline?.drain();
			// A write of the note that a typed note began is let end first: it must not land after the last one.
			await this.typedSaved;
			await this.finish();
		} catch (err) {
			this.status = "error";
			this.error = reasonOf(err);
			this.emit();
			this.leaveToRecovery();
			throw err;
		} finally {
			this.stopping = false;
			ended();
		}
		return this.target;
	}

	/** The note could not be written: the recording is finished from its audio and the journal as soon as it can be, as after a crash. */
	private leaveToRecovery(): void {
		if (this.disposed) return;
		this.journalOpen = false;
		if (this.plugin.vault.journal().read()) void this.plugin.recoverInterruptedRecording();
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
		/** Pieces in a row that it was not available for. */
		let misses = 0;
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
					misses = 0;
					this.segments.push(...segs);
					for (const l of this.segmentListeners) l(segs);
				},
				onProgress: () => this.emit(),
				onError: (err) => {
					unavailable = serviceNotReady(err) === "speech";
					misses = unavailable ? misses + 1 : 0;
					// A file is queued whole: asked on, all that is left of it would be refused within a minute.
					if (!this.live && misses >= 2 && this.keepsAudio) this.pipeline?.setHold(true);
					this.error = t("panel.chunkFailed", { reason: reasonOf(err) });
					logError(`A chunk could not be transcribed: ${err.message}`);
					this.emit();
				},
				// The transcript says where text is missing; the saved audio can be transcribed again there.
				onGap: (gap, _chunk, held) => {
					this.gaps.push(gap);
					// A speech service that cannot be reached, or whose limit is used up, is not a fault of
					// the audio, and neither is Obsidian being closed: with the recording kept, the lecture
					// waits and is finished from it later.
					if (held || ((unavailable || this.disposed) && this.keepsAudio)) this.heldAny = true;
					unavailable = false;
				},
			},
			{ sampleRate: TARGET_RATE },
		);
	}

	/** The recording is in the vault, or will be: what is not transcribed now can be transcribed from it later. */
	private get keepsAudio(): boolean {
		return this.audioPath !== undefined || this.movable;
	}

	/** Writes the transcript, matches slides and (optionally) summarizes; ends in "done". */
	private async finish(): Promise<void> {
		const leaving = this.leaving.signal;
		// Another program may hold the note for a moment, as it may the audio (see AUDIO_CLOSE_TRIES).
		for (let tries = 1; ; tries++) {
			try {
				await this.writeTranscript(true);
				break;
			} catch (err) {
				if (tries >= AUDIO_CLOSE_TRIES) throw err;
				await new Promise((resolve) => window.setTimeout(resolve, AUDIO_CLOSE_PAUSE_MS));
			}
		}
		this.level = 0;
		// Unloaded while the last chunks were being transcribed: the note is saved, and that is the
		// end. Slide matching and the summary would be requests to a model made by a plugin that is
		// no longer there (and would write into the note after the user turned the plugin off).
		// Stretches left out on purpose (the battery saver, or Whisper that did not start): the
		// lecture owes its transcript, and everything that is made from the transcript with it.
		// The same when an earlier recording into this note still waits for its transcript: its
		// lines are in the section above, and a summary now would be made without that part.
		const owesTranscript = (this.heldAny && (this.live || this.audioPath !== undefined)) || (this.live && this.target !== undefined && this.plugin.waiting?.owesTranscript(this.target) === true);
		const settings = this.plugin.settings;
		// On the list before anything is begun that takes minutes: Obsidian may be closed, or the computer
		// shut down, and the summary is then written at the next start. Taken off again below.
		const notOwed = settings.summarizeOnStop && !owesTranscript && this.segments.length > 0 ? this.summaryOnList() : () => undefined;
		if (owesTranscript) this.putOnWaitingList({ transcript: true, slides: true, summary: settings.summarizeOnStop }, false);
		// The slides, too, until they are matched: many close the laptop right after Stop.
		else if (this.segments.length > 0) {
			// Closed while the end was still to be transcribed, and there is no audio to do it from: the next start says so.
			const lost = this.disposed && this.live && !this.keepsAudio && this.gaps.length > 0;
			this.putOnWaitingList({ transcript: false, slides: true, summary: false }, false, lost ? "lost" : undefined);
		}
		// Audio closed, transcript written: the recording is no longer open. Only now that the list knows of
		// the lecture: the window can end between the two, and then nothing would.
		this.closeJournal();
		if (this.disposed) {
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
			await unlessAborted(this.finishSlides(this.target, leaving), leaving);
			if (leaving.aborted) owed.slides = true;
			else if (!this.disposed) this.plugin.waiting?.slidesNotOwed(this.target);
		}
		// Not when the plugin was unloaded while the slides were being matched.
		if (settings.summarizeOnStop && !this.disposed) {
			// Never a summary of a transcript with stretches still to come: it would cover part of the
			// lecture, and the course note, the action items and the flashcards would be made from it.
			if (owesTranscript) owed.summary = true;
			else if (this.segments.length > 0) {
				// The battery saver is for recordings; a file the user asked to have transcribed is summarized.
				if (!leaving.aborted && (!this.live || maySummarize(batteryPolicy(settings), this.batteryReading()))) {
					this.summaryAfterStop = notOwed;
					try {
						await this.summarize();
					} catch (err) {
						// The next recording has begun: the waiting list writes the summary beside it.
						if (leaving.aborted) owed.summary = true;
						// No chat model yet, or its server is off: the lecture is as good as finished, and the
						// waiting list writes the summary as soon as there is one.
						else if (this.plugin.waiting && !this.disposed && serviceNotReady(err) === "chat") {
							owed.summary = true;
							noChatModel = reasonOf(err);
							this.error = undefined;
						} else {
							this.onlySummaryMissing = true;
							throw err;
						}
					} finally {
						this.summaryAfterStop = null;
					}
				} else if (!(await this.tooShortForSummary())) owed.summary = true;
				else notOwed();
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

	/** What comes between the transcript and the summary: a deck is matched, the student's own decks are read, the paragraphs linked. */
	private async finishSlides(target: NoteTarget, leaving: AbortSignal): Promise<void> {
		const canWrite = (): boolean => !this.disposed && !leaving.aborted;
		const { settings } = this.plugin;
		try {
			// The student is asked which deck it was: that answer counts also when the next recording has begun.
			// Otherwise the waiting list matches the slides then.
			const asked = settings.slideMatching === "ask";
			const { course, date } = this;
			await this.plugin.matchSlidesForSession(course, date, target, transcriptToMarkdown(this.segments), () => !this.disposed && (asked || !leaving.aborted));
			// Chosen beside the next recording: the list has written the summary without this deck, or is writing it.
			if (asked && leaving.aborted && !this.disposed && cleanTranscript((await this.plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false)) {
				this.plugin.waiting?.add({ path: target.path, ...(target.parentHeading ? { parentHeading: target.parentHeading } : {}), course, date, owed: { transcript: false, slides: true, summary: settings.summarizeOnStop } });
				this.plugin.waiting?.nudge();
			}
		} catch (err) {
			new Notice(t("notice.slidesFailed", { reason: reasonOf(err) }), 8000);
		}
		// A deck the student put into the note: the links and the summary need its text.
		if (canWrite()) await this.plugin.readOwnDecks(target, canWrite);
		// Unloaded while the slides were being matched: the transcript is not linked to them either,
		// because that writes into the note again.
		if (settings.alignSlides && canWrite()) {
			await this.plugin.alignSlidesInNote(target, false).catch((err: Error) => new Notice(t("notice.linkSlidesFailed", { reason: reasonOf(err) }), 8000));
		}
	}

	/** Puts the summary of this lecture on the waiting list, in case it is cut off; returns what takes it off again. */
	private summaryOnList(): () => void {
		const { waiting } = this.plugin;
		const target = this.target;
		// Owed since an earlier recording: that stays, whatever comes of this one.
		if (!waiting || !target || waiting.owesSummary(target)) return () => undefined;
		this.putOnWaitingList({ transcript: false, slides: false, summary: true }, false);
		return () => waiting.summaryNotOwed(target);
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
		if (hold) this.changeJournal((entry) => (entry.heldForLater ? entry : { ...entry, heldForLater: true }));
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
		const tooShort = tooShortToSummarize(fromNote || transcriptToMarkdown(this.segments), t);
		if (tooShort) new Notice(tooShort, 8000);
		return tooShort !== null;
	}

	/** Says in the note that the summary is coming, unless the section already holds a summary (of an earlier recording). */
	private async writeSummaryPlaceholder(afterTranscript: boolean, noChatModel = false): Promise<void> {
		if (!this.target) return;
		const now = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_SUMMARY)) ?? "", false);
		if (now) return;
		this.setNoSummary(this.target, true);
		const policy = batteryPolicy(this.plugin.settings);
		// The battery is named only when it is what the lecture waits for: not on a computer without
		// one (or full on mains), and not when the transcript waits for a Whisper that did not start.
		const batteryWaits = !noChatModel && batteryRulesApply(policy, this.batteryReading()) && !(this.whisperDown && !this.batteryHold);
		await this.plugin.vault.writeSection(this.target, SECTION_SUMMARY, summaryPlaceholder(policy, afterTranscript, batteryWaits), "replace");
	}

	/** The lecture goes on the list of lectures that are finished later. Synchronous: also called on unload (`cutOff`: the next start says so). */
	private putOnWaitingList(owed: Owed, announce: boolean, cutOff?: WaitingEntry["cutOff"]): void {
		const waiting = this.plugin.waiting;
		if (!this.target || !waiting || !owesAnything(owed)) return;
		waiting.add({ path: this.target.path, ...(this.target.parentHeading ? { parentHeading: this.target.parentHeading } : {}), course: this.course, date: this.date, owed, ...(cutOff ? { cutOff } : {}) });
		if (announce) new Notice(this.waitingMessage(owed, batteryPolicy(this.plugin.settings)), 12_000);
	}

	private waitingMessage(owed: Owed, policy: BatteryPolicy): string {
		const label = lectureLabel({ path: this.target?.path ?? "", course: this.course, date: this.date });
		// Whisper did not start: the battery is not what the transcript waits for.
		if (this.whisperDown && !this.batteryHold) return t("wait.whisper", { lecture: label });
		// No battery rule applies to this reading (a computer without a battery, or full on mains),
		// so none is named: the lecture waits for an earlier recording's transcript in the same note.
		if (!batteryRulesApply(policy, this.batteryReading())) return t(owed.transcript ? (owed.summary ? "wait.both" : "wait.transcript") : owed.summary ? "wait.summary" : "wait.rest", { lecture: label });
		return waitingNotice(label, owed, policy, t);
	}

	/**
	 * Transcribes an existing recording (already decoded to 16 kHz mono PCM) through the same
	 * chunker and pipeline as the microphone, then finishes the note like a live session.
	 */
	async transcribeAudio(course: string, date: string, pcm: Float32Array, original?: PickedRecording | MovedRecording): Promise<NoteTarget | undefined> {
		if (this.isBusy) throw new Error(t("err.sessionRunning"));
		// Unloaded while the file was being decoded (a long phone recording from the inbox): nothing is
		// started, Whisper is not started again, and no note is written by a plugin that is gone.
		if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is transcribed.");
		const name = this.plugin.courseNamed(course);
		if (!name) throw new Error(t("err.chooseCourse"));
		const picked = original && "bytes" in original ? original : undefined;
		const ended = this.begin();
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
			await this.plugin.learnCourseAlias(name, date);
			this.target = await this.plugin.ensureLectureNote(name, date);
			// Or while the note was made: nothing is written into it.
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is transcribed.");
			this.settle();
			// The journal has one slot (see `start`), and a picked file is about to take it.
			this.journalOpen = false;
			// The note is known: background work on this very note stops now.
			this.plugin.waiting?.interrupt();
			// (A file of the inbox does not take the slot.)
			await this.plugin.recoverInterruptedRecording(Boolean(picked));
			this.priorTranscript = await this.readPrior(this.target);
			// The recording inbox: a run of this file that was cut off may have left part of its
			// transcript; it says what to start from, and keeps that until this run has ended well.
			if (original && "moveTo" in original && original.prior) this.priorTranscript = original.prior(this.priorTranscript, this.target);
			const before = this.priorTranscript;
			// A recording that is in this note already: what was heard in it before makes way, what the student set and typed stays.
			if (picked?.again) {
				const { rest, marks } = withoutRecording(this.priorTranscript, picked.again.link);
				this.priorTranscript = rest;
				this.marks.push(...marks);
			}
			const settings = this.plugin.settings;
			this.vocab = await this.plugin.courseVocabulary(name, this.target).catch(() => []);
			this.pipeline = this.makePipeline();
			this.chunker = new Chunker({ sampleRate: TARGET_RATE, ...chunkLengths(settings) });
			// The file goes into the vault first, and the journal says that it is open: when Obsidian is
			// closed before the end, the lecture is finished from it, like a recording that was cut off.
			if (picked) {
				const path = picked.again?.path ?? (await this.attachmentFor(picked.name, this.target));
				if (!picked.again) await this.plugin.vault.createBinary(path, picked.bytes);
				this.audioPath = path;
				this.writeJournal();
			}
			this.movable = original !== undefined && !picked;
			this.status = "transcribing";
			this.endingSince = { at: Date.now(), sec: 0 };
			this.emit();
			if (picked) await this.writeTranscript();
			// Feed in 100 ms frames so chunk boundaries fall at pauses, exactly like the mic path.
			const frame = TARGET_RATE / 10;
			for (let i = 0; i < pcm.length; i += frame) {
				for (const chunk of this.chunker.push(pcm.subarray(i, Math.min(pcm.length, i + frame)))) this.pipeline.enqueue(inPlace(chunk, pcm, TARGET_RATE));
			}
			const last = this.chunker.flush();
			if (last) this.pipeline.enqueue(inPlace(last, pcm, TARGET_RATE));
			this.pipeline.setRecorded(this.chunker.recordedSec);
			// The file is queued: the list is told now, when it can see how much of Whisper this takes
			// (its summaries go on beside it; its transcripts wait, and no waiting recording is decoded).
			this.plugin.waiting?.interrupt();
			this.plugin.waiting?.nudge();
			this.flushTimer = window.setInterval(() => void this.flushPartial(), 60_000);
			const end = new Promise<boolean>((resolve) => (this.endFile = () => resolve(true)));
			this.emit();
			const stopped = await Promise.race([this.pipeline.drain().then(() => false), end]);
			this.endFile = undefined;
			this.clearTimers();
			if (stopped) {
				// The wrong file, course or day: the note gets back the transcript it had, and the file stays where it was.
				await this.plugin.vault.writeSection(this.target, SECTION_TRANSCRIPT, before || "_No transcript yet._", "replace");
				if (picked && !picked.again && this.audioPath) await this.plugin.vault.removeFile(this.audioPath).catch(() => undefined);
				this.closeJournal();
				this.status = "done";
				this.reset();
				this.plugin.waiting?.nudge();
				return undefined;
			}
			// A file that is in the vault already (the recording inbox) is moved, not copied: `moveTo`
			// answers where the recording is now, or null when there is none to embed.
			if (original && "moveTo" in original) this.audioPath = (await original.moveTo(await this.attachmentFor(original.name, this.target))) ?? undefined;
			await this.finish();
		} catch (err) {
			this.clearTimers();
			this.status = "error";
			this.settle();
			this.error = reasonOf(err);
			this.emit();
			throw err;
		} finally {
			ended();
		}
		return this.target;
	}

	private attachmentFor(name: string, target: NoteTarget): Promise<string> {
		const ext = name.split(".").pop()?.toLowerCase() || "audio";
		return this.plugin.vault.attachmentPath(`${safeFileName(name.replace(/\.[^.]+$/, ""))}.${ext}`, target.path);
	}

	/**
	 * A transcript that exists already (captions from Zoom, Teams or YouTube): written into the lecture
	 * note like a recording's, then slides and summary follow. Whisper is not started. `onWritten` is
	 * told as soon as the transcript is in the note. A summary that fails (no chat model yet) is
	 * shown in the panel and does not make the import one that failed.
	 */
	async importTranscript(course: string, date: string, segments: TranscriptSegment[], onWritten?: (target: NoteTarget) => Promise<void>): Promise<NoteTarget | undefined> {
		if (this.isBusy) throw new Error(t("err.sessionRunning"));
		const name = this.plugin.courseNamed(course);
		if (!name) throw new Error(t("err.chooseCourse"));
		if (segments.length === 0) throw new Error(t("err.captionsEmpty"));
		const ended = this.begin();
		this.reset();
		this.course = name;
		this.date = date;
		this.status = "starting";
		this.emit();
		this.awaitTarget();
		this.plugin.waiting?.interrupt();
		try {
			await this.plugin.learnCourseAlias(name, date);
			this.target = await this.plugin.ensureLectureNote(name, date);
			if (this.disposed) throw new Error("Lecture Companion was unloaded; nothing is imported.");
			this.settle();
			// A recording whose note could not be written at Stop is still in the journal (see `start`).
			this.journalOpen = false;
			this.plugin.waiting?.interrupt();
			await this.plugin.recoverInterruptedRecording(true);
			this.priorTranscript = await this.readPrior(this.target);
			this.status = "transcribing";
			this.segments.push(...segments);
			for (const l of this.segmentListeners) l(segments);
			this.emit();
			await this.writeTranscript();
			await onWritten?.(this.target);
			// `summarize` has said what went wrong (the panel's error line, the log).
			await this.finish().catch(() => undefined);
		} catch (err) {
			this.status = "error";
			this.settle();
			this.error = reasonOf(err);
			this.emit();
			throw err;
		} finally {
			ended();
		}
		return this.target;
	}

	/**
	 * Flashcards for a lecture note on request, whatever the setting says. They answer the summary's
	 * review questions, so a note without a summary gets one first. Answers how many were written.
	 */
	async makeFlashcards(target: NoteTarget): Promise<number> {
		if (this.isBusy) throw new Error(t("err.waitUntilDone"));
		const section = async (heading: string): Promise<string> => cleanTranscript((await this.plugin.vault.readSection(target, heading)) ?? "", false).trim();
		let summary = await section(SECTION_SUMMARY);
		if (!summary) {
			summary = await this.summarize(target, undefined, false);
			if (!summary) return 0;
			// With the setting on, the summary has just made them.
			const made = flashcardsOfNote(`## ${SECTION_FLASHCARDS}\n${await section(SECTION_FLASHCARDS)}`).length;
			if (this.plugin.settings.flashcards && made > 0) return made;
		}
		const transcript = (await section(SECTION_TRANSCRIPT)) || cleanTranscript((await this.plugin.vault.readOwnNotes(target)) ?? "", false).trim();
		const slideText = await section(SECTION_SLIDES);
		const { course, date } = await this.lectureOf(target);
		// A recording may have begun while the note was read.
		if (this.isBusy) throw new Error(t("err.waitUntilDone"));
		const ended = this.begin();
		// As in `summarize`: the note and the chat model are taken while this runs.
		this.summaryNote = target;
		this.status = "summarizing";
		this.error = undefined;
		const releaseModel = this.plugin.chatOwner?.hold();
		this.plugin.waiting?.interrupt();
		this.summaryProgress = t("panel.makingFlashcards");
		this.emit();
		this.summaryAbort = new AbortController();
		try {
			return await this.writeFlashcards(target, { course, date, summary, transcript, slideText: slideText || undefined }, this.plugin.chatModel(), this.plugin.settings.numCtx, this.summaryAbort.signal, this.plugin.llm(), () => Promise.resolve());
		} finally {
			// Asked for by hand, so the waiting list does not know of them: said, not silently dropped.
			if (this.leaving.signal.aborted) new Notice(t("notice.flashcardsStopped"), 10_000);
			this.status = "done";
			this.summaryAbort = undefined;
			this.summaryProgress = "";
			this.summaryNote = undefined;
			releaseModel?.();
			this.emit();
			ended();
			if (!this.disposed) this.plugin.waiting?.nudge();
		}
	}

	/** The course and the day of a lecture note: the session's own, else what the note itself says (Summarize runs on any open note). */
	private async lectureOf(target: NoteTarget, meta?: { course: string; date: string }): Promise<{ course: string; date: string }> {
		const own = target === this.target;
		const named = (): string | undefined => /(\d{4}-\d{2}-\d{2})/.exec(target.parentHeading ?? target.path)?.[1];
		// A note that was given another name still has its date in its properties.
		const inNote = async (): Promise<string | undefined> => /^---\r?\n[\s\S]*?^date:\s*(\d{4}-\d{2}-\d{2})/m.exec(await this.plugin.vault.read(target.path))?.[1];
		return {
			course: meta?.course ?? (own && this.course ? this.course : await this.plugin.seriesOfNote(target.path)),
			date: meta?.date ?? (own && this.date ? this.date : (named() ?? (await inNote()) ?? toISODate())),
		};
	}

	/** Summarizes the current session's transcript (or the target note's sections) into the Summary section. */
	// `offer` false: not where something else follows at once. The offer's button would be refused, and the offer comes only once.
	async summarize(target: NoteTarget | undefined = this.target, meta?: { course: string; date: string }, offer = true): Promise<string> {
		if (!target) throw new Error("No lecture note to summarize");
		if (this.disposed) throw new Error("Lecture Companion was unloaded; no summary is started.");
		// `stop()` calls this while "finishing"; only an active capture must be stopped first.
		if (this.status === "recording" || this.status === "paused" || this.status === "starting") throw new Error(t("err.stopFirst"));
		// A file being transcribed (or a recording being finished) is not taken over by another summary
		// (an import's, say): it would say "summarizing" and then "done" while the file still runs, and
		// the waiting list would take Whisper and the file's note for free. Only `finish` summarizes then,
		// once: its own summary is no exemption for another one that starts while it runs.
		const ownStopSummary = this.summaryAfterStop;
		this.summaryAfterStop = null;
		if (this.isBusy && !ownStopSummary) throw new Error(t("err.waitUntilDone"));
		const ended = ownStopSummary ? () => undefined : this.begin();
		const leaving = this.leaving.signal;
		// Something the user asked for (or the end of a recording). Said first, then acted on: the
		// waiting list only reads this state. The chat model is taken for the whole summary, with its
		// flashcards (a background summary that has it is cancelled before this one's first request
		// goes out), and background work on this very note stops.
		this.summaryNote = target;
		this.summarized = target;
		this.status = "summarizing";
		this.summary = "";
		this.error = undefined;
		const releaseModel = this.plugin.chatOwner?.hold();
		this.plugin.waiting?.interrupt();
		this.emit();
		this.summaryAbort = new AbortController();
		try {
			const out = await this.writeSummary(target, meta, this.summaryAbort.signal, null);
			if (out.tooShort) {
				new Notice(out.tooShort, 8000);
				ownStopSummary?.();
			}
			// Written by hand (or at Stop): a lecture that waited for nothing but its summary waits no more.
			// Judged by the note, not by the list: stretches the user filled by hand are not owed any
			// more, and the summary just written must not be written a second time over their edits.
			else this.plugin.waiting?.summaryWritten(target, !hasGaps((await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT).catch(() => null)) ?? ""));
			// The next recording began while the flashcards were made: only they are still to come.
			if (leaving.aborted && !out.tooShort && this.plugin.settings.flashcards) await this.leaveSummary(target, meta, true);
			this.status = "done";
			this.emit();
			if (offer && out.text && !leaving.aborted) this.plugin.offerFlashcards(target, out.text);
			return out.text;
		} catch (err) {
			const aborted = err instanceof Error && err.name === "AbortError";
			// Cancelled by the student, or failed: not tried again by itself. After an unload it is.
			if (!this.disposed && !leaving.aborted) ownStopSummary?.();
			// The next recording has begun: a summary asked for by hand is written beside it.
			if (leaving.aborted && !ownStopSummary) await this.leaveSummary(target, meta, false);
			this.status = aborted ? "done" : "error";
			if (!aborted) {
				this.error = t("notice.summaryFailed", { reason: reasonOf(err) });
				logError(`Summary failed: ${(err as Error).message}`);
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
			ended();
		}
	}

	/** A summary that gives way to a recording goes on the waiting list. `extrasOnly`: it is in the note, only its flashcards are missing. */
	private async leaveSummary(target: NoteTarget, meta: { course: string; date: string } | undefined, extrasOnly: boolean): Promise<void> {
		const lecture = await this.lectureOf(target, meta).catch(() => ({ course: "", date: "" }));
		this.plugin.waiting?.add({ path: target.path, ...(target.parentHeading ? { parentHeading: target.parentHeading } : {}), ...lecture, owed: { transcript: false, slides: false, summary: true } }, extrasOnly);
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
		const transcript = fromNote.trim() ? fromNote : cleanTranscript((await this.plugin.vault.readOwnNotes(target)) ?? "", false);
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
		const ownNote = target.path === this.target?.path && target.parentHeading === this.target.parentHeading;
		let transcript = fromNote || (!background && ownNote && this.segments.length > 0 ? transcriptToMarkdown(this.segments) : "");
		let source: "transcript" | "notes" = "transcript";
		if (!transcript.trim()) {
			transcript = cleanTranscript((await this.plugin.vault.readOwnNotes(target)) ?? "", false);
			source = "notes";
		}
		if (!transcript.trim()) {
			// Nothing was said in the recording: tried again, there would be nothing either.
			if (background) return { text: "", tooShort: t("err.nothingToSummarize") };
			throw new Error(t("err.nothingToSummarize"));
		}
		// A few seconds of speech next to pages of slide text would become a summary of the slides.
		const tooShort = source === "transcript" ? tooShortToSummarize(transcript, t) : null;
		if (tooShort) return { text: "", tooShort };
		// A deck the student added after the lecture has no text under it yet. (For a lecture of the
		// waiting list, its slides were the step before this one.)
		if (!background) await this.plugin.readOwnDecks(target);
		const slideText = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		const settings = this.plugin.settings;
		const { course: series, date } = await this.lectureOf(target, meta);
		const kind = this.plugin.noteKind(series);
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
				this.summaryProgress = progressLabel(progress, t);
				this.emit();
			},
		);
		// Under the Summary heading ("##" in a lecture note, one below the date's in a date section), or the next summary would not replace them.
		// With a heading in any case: by it (or a time) a summary is told from the student's own words (`keepWordsUnderPlaceholder`).
		const answer = !result.text || HEADING_OR_TIME.test(result.text) ? result.text : `### Overview\n${result.text}`;
		const text = headingsBelow(answer, target.parentHeading ? (/^#+/.exec(target.parentHeading)?.[0].length ?? 2) + 1 : 2);
		// An empty answer is no summary: what is in the note stays, and the waiting list tries again.
		if (!text) throw new Error(t("err.emptySummary"));
		if (!background) {
			this.summaryProgress = "";
			this.summary = text;
		}
		if (text && result.omissions.length > 0) new Notice(t("notice.leftOut"), 10000);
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
		const replaced = await this.keepWordsUnderPlaceholder(target);
		// The cards in the note answer the summary that goes now. (0.13.6 and earlier wrote its questions beside "Summary" in a date section.)
		const before = replaced || !target.parentHeading ? replaced : `### Questions to review\n${(await this.plugin.vault.readSection(target, "### Questions to review")) ?? ""}`;
		this.rememberCards(target, extractReviewQuestions(before));
		await this.plugin.vault.writeSection(target, SECTION_SUMMARY, text, "replace");
		this.setNoSummary(target, false);
		this.rememberEnd(target, text);
		// From here until the deadlines are in the course note, this summary's bullets are owed: the
		// list's work can be stopped at each of the questions below (the user records into this note,
		// asks the chat model for something, the battery falls), and the summary written next would
		// otherwise find these bullets in the note and take them for offered. A summary without
		// bullets (or with the setting off) owes nothing, and settles what an earlier one owed.
		if (deadlines) this.deadlinesOwed.set(owedKey, summaryBefore);
		else this.deadlinesOwed.delete(owedKey);
		// The course note lists each day with a one-sentence summary next to its link.
		const noteDate = target.parentHeading ? "" : (/(\d{4}-\d{2}-\d{2})[^/]*\.md$/.exec(target.path)?.[1] ?? this.plugin.dayOf(target.path));
		if (text && !target.parentHeading && noteDate) {
			await allowWrite();
			await this.plugin.ensureCourseLink(series, noteDate, target.path, text, replaced).catch((err: Error) => new Notice(t("notice.courseNoteFailed", { reason: reasonOf(err) }), 6000));
		}
		// A meeting's action items also go to the series note's TODO list (already-listed ones are skipped).
		if (kind === "meeting" && text) {
			await allowWrite();
			const items = extractTodos(sectionBody(text, "Action items") ?? "").todos;
			const added = await this.plugin.addCourseTodos(series, items);
			if (added > 0) new Notice(t(added === 1 ? "notice.actionItem" : "notice.actionItems", { count: added, course: series }), 6000);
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
				if (added > 0) new Notice(t(added === 1 ? "notice.deadline" : "notice.deadlines", { count: added, course: series }), 6000);
			} catch (err) {
				new Notice(t("notice.deadlinesFailed", { course: series, reason: reasonOf(err) }), 8000);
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

	/** Whether the lecture still has no summary (see `noSummaryYet`). */
	private setNoSummary(target: NoteTarget, none: boolean): void {
		const key = `${target.path}\n${target.parentHeading ?? ""}`;
		if (this.noSummaryYet.has(key) === none) return;
		if (none) this.noSummaryYet.add(key);
		else this.noSummaryYet.delete(key);
		this.saveNoSummaryYet();
	}

	/** The questions of cards the plugin made for a lecture, those of the last 300 lectures or so (see `cardsMade`). */
	private rememberCards(target: NoteTarget, questions: readonly string[]): void {
		if (questions.length === 0) return;
		for (const question of questions) this.cardsMade.add(`${target.path}\n${target.parentHeading ?? ""}\n${question}`);
		for (const oldest of [...this.cardsMade].slice(0, -2000)) this.cardsMade.delete(oldest);
		this.saveCardsMade();
	}

	/** Where a lecture's summary ends (see `summaryEnds`), for the last 400 lectures. */
	private rememberEnd(target: NoteTarget, summary: string): void {
		const key = `${target.path}\n${target.parentHeading ?? ""}\n`;
		for (const known of [...this.summaryEnds]) if (known.startsWith(key)) this.summaryEnds.delete(known);
		const lines = summary.trim().split("\n").map(asWritten);
		const last = lines[lines.length - 1] ?? "";
		// With the number of lines above it that begin alike ("```", "- None.").
		this.summaryEnds.add(`${key}${lines.filter((l) => l.startsWith(last)).length - 1}\n${last}`);
		for (const oldest of [...this.summaryEnds].slice(0, -400)) this.summaryEnds.delete(oldest);
		this.saveSummaryEnds();
	}

	/**
	 * What the student wrote beside "No summary yet" or "The summary will be written …", or in its place, goes to My
	 * notes before the first summary takes it, and so does what they wrote below a summary before the next one does.
	 * Answers the plugin's own summary, without the student's words.
	 */
	private async keepWordsUnderPlaceholder(target: NoteTarget): Promise<string> {
		const lines = ((await this.plugin.vault.readSection(target, SECTION_SUMMARY)) ?? "").split("\n");
		const key = `${target.path}\n${target.parentHeading ?? ""}\n`;
		const [above, last] = [...this.summaryEnds].find((known) => known.startsWith(key))?.slice(key.length).split("\n") ?? [];
		// The line can be longer by now (an answer behind the question, "✅ 2026-03-05"), and a copy of it can stand below.
		const alike = last ? lines.flatMap((l, i) => (asWritten(l).startsWith(last) ? [i] : [])) : [];
		const at = alike[Number(above)] ?? alike[alike.length - 1] ?? (last ? correctedLine(lines.map(asWritten), last) : -1);
		if (at >= 0) {
			const below = lines.slice(at + 1).join("\n").trim();
			// With its marks: words of the student's below the summary can have a heading "### My notes" of their own.
			if (below) await this.plugin.vault.writeSection(target, "## My notes", below, "append");
			return lines.slice(0, at + 1).join("\n");
		}
		const own = lines.filter((l) => !isSummaryPlaceholder(l) && !/^_(?:No summary yet|The model returned an empty summary)\._$/.test(l.trim()));
		const left = own.join("\n").trim();
		// A summary has headings or times; words with neither are not one.
		// With this heading it is the plugin's own, written on another computer and brought here by a sync.
		const none = this.noSummaryYet.has(`${target.path}\n${target.parentHeading ?? ""}`) && !/^#{3,6} In one sentence\s*$/im.test(left);
		const typed = own.length < lines.length || none || !HEADING_OR_TIME.test(left);
		if (typed && left) await this.plugin.vault.writeSection(target, "## My notes", left, "append");
		return typed ? "" : left;
	}

	/** Whether a file is being transcribed that can be stopped. */
	get canStopFile(): boolean {
		return this.status === "transcribing" && this.endFile !== undefined && !this.leaving.signal.aborted;
	}

	/** The student has chosen the wrong file, course or day: its transcription ends, and nothing of it stays in the note. */
	stopFile(): void {
		if (!this.canStopFile) return;
		this.endFile?.();
		// What is waiting is not sent, and the answer to the request in flight is not used.
		this.pipeline?.abandon();
		this.segments.length = 0;
	}

	cancelSummary(): void {
		this.summaryAbort?.abort();
	}

	/**
	 * Answers the summary's review questions from the transcript and replaces the cards of the `## Flashcards`
	 * section (never duplicated on a re-run; cards the student wrote there stay). A failure here is reported but does not fail the summary.
	 */
	private async writeFlashcards(target: NoteTarget, input: FlashcardInput, model: string, numCtx: number, signal: AbortSignal, client: ChatClient, allowWrite: () => Promise<void>): Promise<number> {
		try {
			const cards = await generateFlashcards(client, { model, numCtx, temperature: 0.2, think: false }, input, signal);
			if (cards.length === 0) {
				new Notice(t("notice.noCards"), 6000);
				return 0;
			}
			await allowWrite();
			const there = (await this.plugin.vault.readSection(target, SECTION_FLASHCARDS)) ?? "";
			const key = `${target.path}\n${target.parentHeading ?? ""}\n`;
			const made = [...this.cardsMade].filter((card) => card.startsWith(key)).map((card) => card.slice(key.length));
			await this.plugin.vault.writeSection(target, SECTION_FLASHCARDS, withOwnCards(cards, there, [input.summary], made), "replace");
			this.rememberCards(target, cards.map((card) => card.question));
			new Notice(t(cards.length === 1 ? "notice.card" : "notice.cards", { count: cards.length }), 4000);
			return cards.length;
		} catch (err) {
			if (!(err instanceof Error && err.name === "AbortError")) new Notice(t("notice.flashcardsFailed", { reason: reasonOf(err) }), 8000);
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
		this.changeJournal((open) => ({ ...open, closingAt: Date.now() }));
		// Also before the first await, for the same reason: a recording with stretches held back is
		// on the waiting list before anything else can go wrong (the list is written synchronously).
		const recording = this.status === "recording" || this.status === "paused";
		// `afterSaving`: the chunks that were cut off by the unload are in `gaps` by then. They were
		// reported by a pipeline that was abandoned, which does not say "held", so a recording that
		// was on hold from its first second and had not finished a chunk yet is known by the hold.
		const owedOnUnload = (afterSaving = false): void => {
			const held = this.heldAny || (afterSaving && this.pipeline?.held === true && this.gaps.length > 0);
			// Also with a complete transcript: the slides are not matched yet, and there is no summary.
			if (recording && this.live && (held || (afterSaving && this.segments.length > 0))) this.putOnWaitingList({ transcript: held, slides: true, summary: this.plugin.settings.summarizeOnStop }, false, !held && !this.keepsAudio && this.gaps.length > 0 ? "lost" : true);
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
				await this.writeTranscript(true);
				// The last chunk may have been the first one that was held. (The list first: see `finish`.)
				owedOnUnload(true);
				this.closeJournal();
				this.status = "done";
			} catch (err) {
				this.status = "error";
				this.error = reasonOf(err);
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
		// Asked for at each slice: the student may rename the file or its folder meanwhile.
		const sink = () => this.plugin.vault.audioSink(this.audioPath ?? path);
		this.writer = new AudioCopyWriter({ append: (bytes) => sink().append(bytes), size: () => sink().size() }, (err) => {
			new Notice(t("notice.audioHeld", { path, reason: reasonOf(err) }), 10_000);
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
				new Notice(t("notice.audioFailed", { reason: reasonOf(err) }), 10_000);
				await this.dropEmptyAudio(path);
				return;
			}
		}
		new Notice(t("notice.audioEndMissing", { size: Math.ceil(missing / 1024), reason: result.error?.message ?? t("notice.fileUnreachable") }), 10_000);
	}

	/**
	 * The transcript that is in the note already. The end of a recording in it whose note could not be
	 * written until now is marked as missing, and the waiting list writes it when its audio is here (on
	 * another computer it need not be, and this recording's summary must not wait for it).
	 */
	private async readPrior(target: NoteTarget): Promise<string> {
		const section = (await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
		const marked = endsMarked(section);
		const isHere = (audio: string | null): boolean => audio !== null && this.plugin.app.metadataCache.getFirstLinkpathDest(audio, target.path) !== null;
		if (marked !== section && findGaps(marked).some((gap) => gap.end === Infinity && !section.includes(gap.text) && isHere(gap.audio))) {
			const owed = { transcript: true, slides: true, summary: this.plugin.settings.summarizeOnStop };
			this.plugin.waiting?.add({ path: target.path, ...(target.parentHeading ? { parentHeading: target.parentHeading } : {}), course: this.course, date: this.date, owed });
		}
		return cleanTranscript(marked, true);
	}

	/** A recording that never started leaves no file, no embed and no journal entry. */
	private async discardAudioCopy(): Promise<void> {
		const writer = this.writer;
		const path = this.audioPath;
		this.writer = undefined;
		const written = writer ? (await writer.close(1)).written : 0;
		if (path && written === 0) await this.dropEmptyAudio(path);
		// Not begun yet: what is in the journal is the recording before, whose Stop could not write its note.
		if (this.live) this.closeJournal();
	}

	/** Clears the journal entry, if it is this session's: another recording's entry is not this one's to clear. */
	private closeJournal(): void {
		if (!this.journalOpen) return;
		this.changeJournal(() => null);
		this.journalOpen = false;
	}

	/**
	 * Changes the journal's entry of this recording. After an update of the plugin, its next version can
	 * already record when this one has just saved: the slot is the new recording's then, and stays so.
	 */
	private changeJournal(change: (entry: OpenRecording) => OpenRecording | null): void {
		if (!this.journalOpen) return;
		const journal = this.plugin.vault.journal();
		const entry = journal.read();
		if (!entry || entry.run !== this.journalRun) return;
		const next = change(entry);
		if (next !== entry) journal.write(next);
	}

	private async dropEmptyAudio(path: string): Promise<void> {
		await this.plugin.vault.removeFile(path).catch(() => undefined);
		if (this.audioPath === path) this.audioPath = undefined;
	}

	/** The journal entry of the recording that is running (see core/recording). */
	private writeJournal(): void {
		if (!this.target) return;
		this.journalRun = Math.random().toString(36).slice(2, 10);
		this.plugin.vault.journal().write({
			run: this.journalRun,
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

	/** `last`: nothing comes after this write (a file that was transcribed has the status "transcribing" until then). */
	private async writeTranscript(last = false): Promise<void> {
		if (!this.target) return;
		const live = !last && (this.status === "recording" || this.status === "paused");
		const transcribing = !last && this.status === "transcribing";
		// What the note is about to hold: after a crash, everything from here on is "not transcribed".
		const transcribedSec = this.pipeline?.progress.transcribedSec ?? 0;
		const lines: string[] = [];
		if (this.priorTranscript) lines.push(this.priorTranscript, "");
		if (this.audioPath) lines.push(`![[${this.audioPath.split("/").pop() ?? this.audioPath}]]`, "");
		if (this.segments.length > 0 || this.marks.length > 0 || this.gaps.length > 0) {
			lines.push(renderTranscript(this.segments, { marks: this.marks, gaps: this.gaps, markQuestions: this.plugin.settings.detectQuestions }));
			if ((live || transcribing) && this.journalOpen) lines.push("", untilLine(transcribedSec, live));
		} else if (live && this.audioPath) lines.push("_Recording…_");
		else if (transcribing) lines.push("_Transcribing…_");
		else if (!this.priorTranscript) lines.push("_Nothing was transcribed._");
		// Said before it is written: when the window ends in this write, the whole note comes back, and with it the end.
		if (last) this.changeJournal((entry) => ({ ...entry, lastWrite: true }));
		try {
			await this.plugin.vault.writeSection(this.target, SECTION_TRANSCRIPT, lines.join("\n"), "replace");
		} catch (err) {
			// The note holds what was written before, and the journal says again how far that goes.
			if (last) this.changeJournal((entry) => ({ ...entry, lastWrite: undefined }));
			throw err;
		}
		if (live || transcribing) this.changeJournal((entry) => ({ ...entry, transcribedSec }));
	}

	private clearTimers(): void {
		this.noSound?.hide();
		this.noSound = undefined;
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
