// Finishes the lectures on the waiting list, by itself, when the battery allows it: the transcript
// from the saved recording first, then slides, then the summary. Pure: the note, Whisper, the chat
// model, the battery and the storage are injected, so all of this runs in the unit tests.
//
// Two lanes work side by side (0.6.0). The Whisper lane fills in one lecture's transcript and
// matches its slides; the chat lane writes one lecture's summary. They work on different lectures
// at the same moment, and never on the same note. There is one whisper-server and it runs one
// inference at a time, so there is one background transcription, not several: two would not be
// faster and would hold two decoded recordings in memory. There is one chat server, and the list
// sends it one request at a time (see `ChatOwner`).
//
// The rules that shape everything here. The user's own work goes first: a recording into another
// note shares Whisper with the Whisper lane, and the live chunks always go before a background one
// (`whisperTurn`); what the user asks of the chat model takes the model from the chat lane; a note
// the user records into, summarizes or fills by hand is left alone. Nothing here ever makes the
// session busy. It writes only into a note that still stands where the lecture was recorded, and
// never after the plugin was unloaded. And it is bounded: a lecture that does not get done in
// `MAX_ATTEMPTS` runs is taken off the list, and the user is told once. Reading and decoding the
// recording is the one step that can kill the window, so a run is counted in storage for exactly
// as long as that step takes (see `StepContext.decoding`): one that never comes back from it is
// bounded too, and Obsidian being closed during the long Whisper part that follows costs the
// lecture nothing. That step is also the one thing of the list that could end a recording in
// progress (a window that dies records nothing more), so beside a recording only a short recording
// is decoded, and never one whose earlier run is still counted (`LIVE_DECODE_MAX_BYTES`). Work that
// is cancelled (by the user's work, the battery, the wait for the live recording, an unload) is
// never counted as a failed run.

import { english, type Translate } from "../i18n-en";
import { abortError, isAbortError } from "./abort";
import { batteryRulesApply, describeWaitingFor, maySummarize, mayTranscribe, type BatteryPolicy, type BatteryReading } from "./battery";
import type { AgentGate } from "./agent-activity";
import { ChatOwner } from "./chat-owner";
import type { GapFillResult } from "./retranscribe";
import { addWaiting, laneOf, LANES, lectureLabel, MAX_ATTEMPTS, owesAnything, parseWaitingList, removeWaiting, renameWaitingPath, replaceWaiting, runnableIn, sameLecture, type Allowed, type Lane, type Owed, type WaitingEntry, type WaitingStore } from "./waiting";

/** How far the fill of one "not transcribed" stretch is. */
export interface FillProgress {
	/** The stretch being transcribed, counted from 1, and how many the note has. */
	part: number;
	parts: number;
	/** Seconds of this stretch that are done, and its length. */
	doneSec: number;
	totalSec: number;
}

/** What a step is given: the signal that cancels it, and the question to ask before every write. */
export interface StepContext {
	signal: AbortSignal;
	/**
	 * False when nothing may be written any more: the plugin was unloaded, the work was cancelled,
	 * the user's own work uses this note, or the note is no longer at the path the lecture was
	 * recorded into (a write would create it again there). A step that gets false writes nothing
	 * and ends.
	 */
	canWrite(): boolean;
	/**
	 * Given to the transcript fill only: the fill wraps the reading and decoding of the recording
	 * in it, and nothing else. That step holds the whole recording in memory and may kill the
	 * window, after which no code runs; so the run is counted in storage before `work` starts and
	 * taken off again when `work` comes back, whether it brought the samples or threw.
	 * `bytes`: the size of the recording's file, known before it is read. While the user records
	 * (or transcribes a file), `work` is not run at all unless the file is known to be small and
	 * no earlier run of this lecture is still counted: the fill is then cancelled (the signal first,
	 * then an AbortError) and the lecture waits for the recording to end. See `LIVE_DECODE_MAX_BYTES`.
	 */
	decoding?<T>(work: () => Promise<T>, bytes?: number): Promise<T>;
	/**
	 * Given to the transcript fill only, and awaited before every request to Whisper: resolves
	 * when the live recording leaves room for a background chunk, and rejects with an AbortError
	 * (after cancelling the signal) when this work has to stop instead. See `whisperTurn`.
	 */
	turn?(): Promise<void>;
	/**
	 * Given to the transcript fill only: wraps the one request to Whisper itself (not the wait for
	 * its turn, not the start of the server), so the list knows how long a live chunk can have to
	 * wait behind one of its own. See `LIVE_WAIT_LIMIT_MS`.
	 */
	timed?<T>(request: () => Promise<T>): Promise<T>;
	/** Given to the transcript fill only: how far the stretch in progress is, for the panel. */
	progress?(progress: FillProgress): void;
	/**
	 * Given to the summary step only, and called by it once the Summary section and what follows
	 * from it without another request to the model (the sentence in the course note, action items)
	 * are in the note. Work that is cancelled after this does not write the summary a second time:
	 * the next run is given `extrasOnly`.
	 */
	summaryWritten?(): void;
	/**
	 * Given to the summary step only: an earlier run wrote this lecture's summary and was cancelled
	 * before what comes after it (the flashcards) was done. Only that is done now, from the summary
	 * as it stands in the note; the summary itself is not asked for or written again.
	 */
	extrasOnly?: boolean;
}

export type WaitingStep = "transcript" | "slides" | "summary";

/** What the user's own work asks of Whisper at this moment. */
export interface WhisperUse {
	/**
	 * Background transcription must not run at all: "audio-only", the recording in progress is
	 * held to audio only (the battery saver, or Whisper that did not start), and what holds the
	 * live transcript holds the list's; "by-hand", the user runs "Transcribe the missing parts".
	 */
	exclusive: false | "audio-only" | "by-hand";
	/** Chunks of the live recording (or of a file being transcribed) that wait for Whisper or are with it. */
	pending: number;
	/** Seconds the live transcript is behind the recording. */
	lagSec: number;
	/**
	 * A file is being transcribed, not a recording: all of it is queued at once, so "behind" is the
	 * length of what is left of the file and says nothing about whether this computer keeps up.
	 * The list's transcripts wait for it all the same; its summaries do not.
	 */
	backlog?: boolean;
	/**
	 * A recording or a file transcription is starting: what it will ask of Whisper is not known
	 * yet, so no transcript of the list is begun (no recording read and decoded) until it is.
	 */
	starting?: boolean;
}

export interface WaitingRunnerDeps {
	store: WaitingStore;
	battery(): BatteryReading | null;
	policy(): BatteryPolicy;
	/**
	 * Nothing of the list may run at all: a recording that was cut off still has to be dealt with,
	 * or a session is live and "Catch up while recording" is off.
	 */
	busy(): boolean;
	/**
	 * Whether the user's own work may be using this note: they record into it, summarize it or
	 * fill its missing parts by hand, or a session is starting and its note is not known yet. A
	 * lecture in such a note is not begun, and nothing is written into it. Left out: `busy` is asked.
	 */
	busyWith?(path: string): boolean;
	/** What the user's own work asks of Whisper right now; null: nothing of the user's uses it. Left out: null. */
	live?(): WhisperUse | null;
	/**
	 * A session is starting and its note is not known yet: `busyWith` answers true for every note
	 * until it is, and `interrupt` cancels nothing for that reason alone. Left out: false.
	 */
	targetPending?(): boolean;
	/** The one owner of the chat model, shared with everything the user starts. Left out: a private one. */
	chat?: ChatOwner;
	/** Local Vault Agent's user goes first: no summary is begun while it holds (see core/agent-activity). Left out: nothing waits for it. */
	agent?: AgentGate;
	noteExists(path: string): boolean;
	/** Transcribes the "not transcribed" lines from the recording; null when the note has none (any more). */
	fillTranscript(entry: WaitingEntry, ctx: StepContext): Promise<GapFillResult | null>;
	/** Slide matching and linking, without ever asking the user anything. */
	matchSlides(entry: WaitingEntry, ctx: StepContext): Promise<void>;
	/**
	 * The summary and what follows it (course note, action items, flashcards). False: none was
	 * written and none is owed (the transcript is too short to summarize).
	 */
	summarize(entry: WaitingEntry, ctx: StepContext): Promise<boolean | void>;
	/**
	 * Which service a failed step found missing (not installed yet, no connection, a used-up quota),
	 * or null when the failure is about the lecture itself. Such a run is not counted: the lecture
	 * waits, for as long as it takes. Left out: every failure counts.
	 */
	notReady?(err: unknown): "speech" | "chat" | null;
	/** A lecture was taken off the list unfinished (its note is still there): tidy up what the note promises. */
	givenUp?(entry: WaitingEntry): void | Promise<void>;
	/** One notice to the user. */
	notify(message: string): void;
	/** A failure the user is not shown each time. */
	log?(message: string): void;
	/** The names of the commands to try by hand, for the notice when a lecture is given up. */
	commands: { transcript: string; summary: string };
	/** Looks up what `notify` says. Left out: English. */
	tr?: Translate;
	now?(): number;
	/** The pause between two looks at the live recording while a background chunk waits. Left out: the window's timer. */
	sleep?(ms: number): Promise<void>;
}

/** After a run that ended in a failure, the same lecture is not tried again before this much time has passed. */
export const RETRY_PAUSE_MS = 10 * 60_000;

// The live recording goes first. None of the numbers below was measured on any computer; they are
// reasoned, and stated in the release notes as not measured.
//
// The hard rule needs no number: a background chunk is never begun while a live chunk is queued
// or with Whisper. What that rule leaves open: a live chunk that is cut while a background request
// is with Whisper waits until that request is back. A live chunk is cut at every pause of 0.7
// seconds once 4 seconds are collected (20 seconds at the latest), so in ordinary speech this
// happens in most cycles, not now and then. The wait is bounded by how long one background
// request takes, and that is the thing the list measures (`LIVE_WAIT_LIMIT_MS`).

/**
 * A background chunk is begun only while the live transcript is at most this far behind. With
 * nothing queued, "behind" is the audio collected for the live chunk in progress. This says
 * something only where the lecturer speaks without a pause, so that live chunks run to their full
 * 20 seconds: no background chunk is then begun in the second half of one. In ordinary speech a
 * chunk is cut long before 10 seconds are collected and this is always true there: it does not
 * keep a live chunk from waiting behind a background one, and nothing limits how many background
 * chunks go out between two live ones.
 */
export const LIVE_LAG_LIMIT_SEC = 10;
/**
 * The most a live chunk should have to wait behind one background request. The list times each of
 * its own requests to Whisper (`StepContext.timed`). When one took longer than this while a
 * recording ran (from before the request to after it), no further one is sent beside that
 * recording, by this fill or for another lecture: a fill that has more to send is put down as when
 * it gets no turn (what was transcribed is kept, nothing is counted), one whose last request it was
 * is written as usual, and no transcript is begun until the recording has ended. The bound is per
 * recording, not per fill. So the wait is over this once, for the request that showed it, and not
 * in every cycle. Half a default chunk: a computer that transcribes a full 20-second chunk at twice
 * real time stays within it.
 */
export const LIVE_WAIT_LIMIT_MS = 10_000;
/**
 * The largest recording that is read and decoded while the user records (or transcribes a file).
 * Decoding holds the whole recording in memory, at the file's own rate inside Chromium, and is
 * the one step of the list that may kill the window; beside a recording that would end the
 * recording in progress. 16 MiB is about three quarters of an hour of the plugin's own recordings
 * (WebM/Opus at 48 kbit/s), by arithmetic about 0.5 GB of samples per channel on the way, a
 * quarter of the three-hour case that 0.5.0 says may fail. A longer recording is begun when no
 * recording runs, and what was decoded then goes on being transcribed during the next one. A size
 * that is not known counts as too large.
 */
export const LIVE_DECODE_MAX_BYTES = 16 * 1024 * 1024;
/**
 * With the live transcript this far behind (where the panel's bar turns orange) no lecture is
 * begun, so no recording is decoded, and no summary is begun either. A file being transcribed is
 * this far "behind" from its start, because all of its chunks are queued at once: no transcript
 * of the list is begun beside it, but that says nothing about the computer, so summaries go on
 * (`WhisperUse.backlog`).
 */
export const LIVE_LAGGING_SEC = 60;
/**
 * A background chunk that has waited this long in a row for the live recording gives up: the fill
 * ends as interrupted (what was transcribed is kept, nothing is counted), and no transcript is
 * begun again until that recording has ended. Three default chunks; without it a decoded recording
 * would be held in memory for a whole lecture by a fill that never gets a turn.
 */
export const GATE_PATIENCE_MS = 60_000;
/** How often a waiting background chunk looks at the live recording again. */
export const GATE_POLL_MS = 500;

/**
 * Why a lane's work was cancelled. None of these counts as a failed run. "patience": the live
 * recording left a fill no turn, or a background request took too long beside it. "decode": the
 * lecture's recording is not decoded beside a recording. Both wait for the recording to end.
 */
type CancelCause = "user" | "battery" | "patience" | "decode" | "unload";

/** The causes that end with something the user does, and that `nudge` therefore releases. */
const USER_CAUSES: readonly CancelCause[] = ["user", "patience", "decode"];

interface LaneJob {
	lane: Lane;
	entry: WaitingEntry;
	step: WaitingStep;
	abort: AbortController;
	cause?: CancelCause;
	/** A write was refused although the note stands (the user's work uses it): the step is not done. */
	refused: boolean;
	/** The Whisper lane only: a chunk has been waiting for the live recording since (the clock). */
	gateSince?: number;
	progress?: FillProgress;
}

interface RunState {
	/** The lectures each lane has taken in this run: a lecture is taken once per run and lane. */
	tried: Record<Lane, Set<string>>;
	/** The lectures whose work was cancelled, and why: what held them may end during the run. */
	cancelled: Map<string, CancelCause>;
	/** What was done for each lecture in this run, for the one notice when it is finished. */
	did: Map<string, WaitingStep[]>;
	finished: number;
	anyCancelled: boolean;
	release(): void;
}

/** Why a lecture is not being worked on, or what is being done for it: for the panel's list. */
export type WaitingRowState =
	/**
	 * `waitingForLive`: the fill's next chunk waits for a chunk of the live recording at this
	 * moment. That comes and goes with every live chunk, so it is still "being transcribed": only
	 * the unfolded row says it, never the one line or the screen reader's text.
	 */
	| { kind: "transcribing"; progress?: FillProgress; waitingForLive?: true }
	| { kind: "slides" }
	| { kind: "summarizing" }
	/** A recording runs whose live transcript is too far behind for this lecture to be begun. */
	| { kind: "live-first" }
	/** The note is not where the lecture was recorded: the lecture leaves the list when its turn comes. */
	| { kind: "gone" }
	/** The battery: the level the step waits for (above it for the transcript, at it for the summary). */
	| { kind: "battery"; step: "transcript" | "summary"; percent: number }
	/** A run failed: not tried again before this much time has passed. */
	| { kind: "retry"; inMs: number }
	/** Speech-to-text or the chat model is not set up, or was not reached the last time it was asked. */
	| { kind: "service"; service: "speech" | "chat" }
	/** A recording (or file transcription) is running and this lecture waits for its end. */
	| { kind: "recording"; audioOnly: boolean }
	/** Something else the user started uses the note, Whisper or the chat model. */
	| { kind: "yours" }
	/** A chat the user started in Local Vault Agent is running: the summary waits for it (bounded). */
	| { kind: "agent" }
	| { kind: "next" };

export interface WaitingRow {
	path: string;
	parentHeading?: string;
	label: string;
	owed: Owed;
	state: WaitingRowState;
}

export interface WaitingSnapshot {
	/** One row per waiting lecture, the one that has waited longest first. */
	rows: WaitingRow[];
	/** The two battery levels, when a battery rule applies to the reading; null otherwise. */
	levels: { above: number; atLeast: number } | null;
}

export class WaitingRunner {
	/** The run that ended last had work cancelled (something the user started, the battery, an unload) instead of running out of work. */
	lastRunCancelled = false;

	private running = false;
	/** The run in progress was asked for by the user: the battery does not stop it. */
	private forced = false;
	private disposed = false;
	/** The work in progress, at most one job per lane. */
	private jobs: Partial<Record<Lane, LaneJob>> = {};
	private state?: RunState;
	private done?: Promise<void>;
	private listeners = new Set<() => void>();
	private chat: ChatOwner;
	/** A fill gave up waiting for the live recording, or a request of the list took too long beside it: no transcript is begun, and no further chunk sent, until that recording has ended. */
	private gateGaveUp = false;
	/** The lectures whose recording was not decoded beside the recording in progress: not begun again until it has ended. */
	private heldForLive = new Set<string>();
	/**
	 * The user asked for everything now ("Catch up waiting lectures now") and some of it had to
	 * wait for their own work (a recording, a request to the chat model, a gap fill by hand): the
	 * next run is a forced one too, for the lectures in this set. Those are the ones that were on
	 * the list when the forced run ended and had not failed in it: a lecture recorded since was
	 * not asked for, and one that failed has its pause like any other. Null: nothing of the kind
	 * is owed. Not kept across restarts.
	 */
	private resume: Set<string> | null = null;
	/** The forced run in progress is one that was taken up again (`resume`): forced for these lectures only. Null: for every one. */
	private forcedOnly: Set<string> | null = null;
	/**
	 * The lectures whose summary the list wrote into the note in a run that was then cancelled
	 * before the flashcards were done: their next run does only what was cut (`extrasOnly`). Not
	 * kept across restarts; without it the summary is simply written once more.
	 */
	private summaryInNote = new Set<string>();
	/** When each lecture that failed may be tried again (the clock). Not kept across restarts. */
	private notBefore = new Map<string, number>();
	/** The lectures that wait for a service that was not there (see `notReady`), until `servicesChanged` or the next try. */
	private unserved = new Map<string, "speech" | "chat">();
	/** The lectures that failed in the run in progress or, after it, in the run that ended last (and those it was told to pass over). */
	private failedInRun = new Set<string>();
	/**
	 * The lecture whose recording is being decoded right now, already counted in storage as a run
	 * that did not get done, and the count it had before: put back when the decode comes back.
	 * One slot: only the Whisper lane decodes.
	 */
	private counted: { entry: WaitingEntry; before: number } | null = null;

	constructor(private deps: WaitingRunnerDeps) {
		this.chat = deps.chat ?? new ChatOwner();
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** The list as storage holds it now (another window of the same vault may have changed it). */
	list(): WaitingEntry[] {
		try {
			return parseWaitingList(this.deps.store.read());
		} catch {
			return [];
		}
	}

	get count(): number {
		return this.list().length;
	}

	get isRunning(): boolean {
		return this.running;
	}

	/**
	 * Whether part of what the user asked for "now" still waits for their own work, and will be
	 * taken up, whatever the battery level, when that has ended.
	 */
	get owesNow(): boolean {
		return this.resume !== null;
	}

	/** The lectures being worked on right now (at most one per lane), and which part of each. */
	get working(): { lane: Lane; entry: WaitingEntry; step: WaitingStep }[] {
		const out: { lane: Lane; entry: WaitingEntry; step: WaitingStep }[] = [];
		for (const lane of LANES) {
			const job = this.jobs[lane];
			if (job) out.push({ lane, entry: job.entry, step: job.step });
		}
		return out;
	}

	/** One lecture being worked on (the Whisper lane's, else the chat lane's), and which part of it. */
	get current(): { entry: WaitingEntry; step: WaitingStep } | null {
		const job = this.jobs.whisper ?? this.jobs.chat;
		return job ? { entry: job.entry, step: job.step } : null;
	}

	/**
	 * Puts a lecture on the list (or adds to what it owes). Synchronous: it is called on unload too.
	 * `summaryInNote`: its summary is written, and only what comes after it (the flashcards) is owed.
	 */
	add(entry: Omit<WaitingEntry, "attempts" | "addedAt">, summaryInNote = false): void {
		// Written even after unload: a recording that is saved while the plugin is being unloaded
		// puts itself on the list then. Read, merged and written in one go, so the plugin instance
		// loaded in this one's place loses nothing of its own.
		this.persist(addWaiting(this.list(), { ...entry, attempts: 0, addedAt: this.now() }));
		// New work for this lecture: a summary the list wrote earlier is not the lecture's any more.
		if (summaryInNote) this.summaryInNote.add(keyOf(entry));
		else this.summaryInNote.delete(keyOf(entry));
	}

	/** The lectures whose recording ended with an unload. Once: the next start tells the user. */
	takeCutOff(): WaitingEntry[] {
		const list = this.list();
		const cut = list.filter((e) => e.cutOff);
		if (cut.length > 0) this.save(list.map((e) => (e.cutOff ? { ...e, cutOff: undefined } : e)));
		return cut;
	}

	/**
	 * No summary of this lecture is to be written by the list (it was on it only in case the session's
	 * own was cut off). What else the lecture owes stays.
	 */
	summaryNotOwed(target: { path: string; parentHeading?: string }): void {
		const list = this.list();
		const entry = list.find((e) => sameLecture(e, target));
		if (entry?.owed.summary) this.save(replaceWaiting(list, { ...entry, owed: { ...entry.owed, summary: false } }));
	}

	/** The session has matched this lecture's slides itself (it was on the list only in case that was cut off). */
	slidesNotOwed(target: { path: string; parentHeading?: string }): void {
		const list = this.list();
		const entry = list.find((e) => sameLecture(e, target));
		if (entry?.owed.slides) this.save(replaceWaiting(list, { ...entry, owed: { ...entry.owed, slides: false } }));
	}

	/**
	 * The user wrote the summary by hand ("Summarize"): it is not written a second time later.
	 * Not while stretches of the transcript are still to come: that summary was made from part of
	 * the lecture, and the one that follows the transcript replaces it. `transcriptComplete`: the
	 * note has no "not transcribed" line any more (the user filled them by hand), whatever the list
	 * says, so the transcript is not owed either and this summary is the lecture's.
	 */
	summaryWritten(target: { path: string; parentHeading?: string }, transcriptComplete = false): void {
		const list = this.list();
		const entry = list.find((e) => sameLecture(e, target));
		if (!entry || !entry.owed.summary) return;
		if (entry.owed.transcript && !transcriptComplete) return;
		this.summaryInNote.delete(keyOf(entry));
		this.save(replaceWaiting(list, { ...entry, owed: { ...entry.owed, transcript: false, summary: false }, attempts: entry.owed.transcript ? 0 : entry.attempts }));
	}

	/**
	 * The user filled the missing parts by hand and none is left in the note: the transcript is not
	 * owed any more. What else the lecture owes (slides, the summary) stays.
	 */
	transcriptWritten(target: { path: string; parentHeading?: string }): void {
		const list = this.list();
		const entry = list.find((e) => sameLecture(e, target));
		if (entry && entry.owed.transcript) this.save(replaceWaiting(list, { ...entry, owed: { ...entry.owed, transcript: false }, attempts: 0 }));
	}

	/** The user takes a lecture off the list: it is not finished in the background any more. */
	remove(target: { path: string; parentHeading?: string }): void {
		if (this.disposed) return;
		const entry = this.list().find((e) => sameLecture(e, target));
		if (!entry) return;
		// Off the list first: the work that is cancelled then finds nothing to put back.
		this.save(removeWaiting(this.list(), entry));
		this.forget(entry);
		for (const lane of LANES) {
			const job = this.jobs[lane];
			if (job && sameLecture(job.entry, entry)) this.cancel(job, "user");
		}
		this.tidy(entry);
	}

	/**
	 * Something was installed, downloaded, switched or connected: the lectures that waited for a
	 * service are tried again now, not after their pause.
	 */
	servicesChanged(): void {
		if (this.disposed || this.unserved.size === 0) return;
		for (const key of this.unserved.keys()) {
			this.notBefore.delete(key);
			this.failedInRun.delete(key);
			const state = this.state;
			if (state) for (const lane of LANES) state.tried[lane].delete(key);
		}
		this.unserved.clear();
		this.emit();
		this.nudge();
	}

	/** The service that lectures on the list were last found to wait for, or null. */
	get missingService(): "speech" | "chat" | null {
		const waiting = new Set(this.list().map(keyOf));
		for (const [key, service] of this.unserved) if (waiting.has(key)) return service;
		return null;
	}

	/** Whether this lecture is on the list with its summary still to come. */
	owesSummary(target: { path: string; parentHeading?: string }): boolean {
		return this.list().some((e) => sameLecture(e, target) && e.owed.summary);
	}

	/** Whether this lecture is on the list with its slides still to be matched. */
	owesSlides(target: { path: string; parentHeading?: string }): boolean {
		return this.list().some((e) => e.owed.slides && sameLecture(e, target));
	}

	/** Whether this lecture is on the list with its transcript still to come. */
	owesTranscript(target: { path: string; parentHeading?: string }): boolean {
		return this.list().some((e) => sameLecture(e, target) && e.owed.transcript);
	}

	/** A course was renamed: its lectures on the list carry the new name. With `isIn`, just those in the notes it picks. */
	renameCourse(from: string, to: string, isIn: (path: string) => boolean = () => true): void {
		const list = this.list();
		const isIts = (e: WaitingEntry) => e.course.toLowerCase() === from.toLowerCase() && isIn(e.path);
		if (list.some(isIts)) this.save(list.map((e) => (isIts(e) ? { ...e, course: to } : e)));
	}

	/** A note or folder was renamed or moved: the entries follow. */
	rename(oldPath: string, newPath: string, course?: string): void {
		const list = this.list();
		let renamed = renameWaitingPath(list, oldPath, newPath, course);
		// The decode in progress no longer finds its entry under the old path when it comes back:
		// the run that was counted for it is taken off here, with the move.
		const counted = this.counted;
		const at = counted ? list.findIndex((e) => sameLecture(e, counted.entry)) : -1;
		const moved = renamed[at];
		if (counted && moved && !sameLecture(moved, counted.entry)) {
			renamed = renamed.map((e, i) => (i === at ? { ...e, attempts: Math.min(e.attempts, counted.before) } : e));
			this.counted = null;
		}
		// What is remembered per lecture (by its note's path) follows the note.
		const prefix = `${oldPath}/`;
		const follow = (key: string): string => {
			const at = key.indexOf("\n");
			const path = key.slice(0, at);
			if (path === oldPath) return `${newPath}${key.slice(at)}`;
			return path.startsWith(prefix) ? `${newPath}/${path.slice(prefix.length)}${key.slice(at)}` : key;
		};
		if (oldPath && oldPath !== newPath) {
			this.summaryInNote = new Set([...this.summaryInNote].map(follow));
			this.heldForLive = new Set([...this.heldForLive].map(follow));
			if (this.resume) this.resume = new Set([...this.resume].map(follow));
			if (this.forcedOnly) this.forcedOnly = new Set([...this.forcedOnly].map(follow));
		}
		if (renamed !== list && JSON.stringify(renamed) !== JSON.stringify(list)) this.save(renamed);
	}

	/** Whether a lecture being worked on right now (in either lane) lies at this path or inside this folder. */
	isWorkingUnder(path: string): boolean {
		return this.working.some(({ entry }) => entry.path === path || entry.path.startsWith(`${path}/`));
	}

	/**
	 * What the user is doing has changed: the deps are asked again, and the work that must give way
	 * is cancelled (the request in flight ends on its own; a stretch of transcript that was in
	 * flight is still written when the user's work does not use that note). A lane gives way when
	 * nothing of the list may run (`busy`), when the user's work uses the note it works on
	 * (`busyWith`, once a starting session's note is known), and, for a transcript being filled,
	 * when Whisper is not to be shared (`live().exclusive`). Everything else goes on. Callers
	 * change their own state first: this only reads it. Does not wait: a recording must not start
	 * late because of background work.
	 */
	interrupt(): void {
		if (this.disposed) return;
		for (const lane of LANES) {
			const job = this.jobs[lane];
			if (job && this.mustGiveWay(job)) this.cancel(job, "user");
		}
		this.pump();
	}

	/**
	 * Something that held the list has ended (a recording, a summary or gap fill by hand, the
	 * user's request to the chat model): the lectures that were cancelled for it may be taken
	 * again, in the run in progress or in a new one. That holds for the ones put down for the live
	 * recording too (no turn for a minute, a recording too large to decode beside it): whether that
	 * recording has ended is looked at when a lecture is picked. And when the user had asked for
	 * everything now and part of it had to wait for their own work, that is owed still: the run
	 * that takes it up is a forced one.
	 */
	nudge(): void {
		if (this.disposed) return;
		this.liveNow();
		this.untry(...USER_CAUSES);
		if (!this.running) {
			// A run that finds something owed "now" takes it up as that (`run`).
			void this.run();
			return;
		}
		this.pump();
	}

	/** Whether the run in progress does this lecture whatever the battery level and its retry pause. */
	private forcedFor(entry: WaitingEntry): boolean {
		return this.forced && (this.forcedOnly === null || this.forcedOnly.has(keyOf(entry)));
	}

	/** The plugin is unloaded: the work is cancelled, and nothing is written from here on. */
	dispose(): void {
		// Before anything else, while the list may still be written: a decode that the unload finds
		// in progress did not kill the window, and must not stay counted against the lecture at
		// every plugin update (nothing is saved once `disposed` is set).
		this.uncount();
		this.disposed = true;
		this.resume = null;
		for (const lane of LANES) {
			const job = this.jobs[lane];
			if (job) this.cancel(job, "unload");
		}
		this.listeners.clear();
	}

	/** The battery changed: work that is no longer allowed stops, and work that is now allowed starts. */
	onBatteryChange(): void {
		if (this.disposed) return;
		if (this.running) {
			const allowed = this.allowed(false);
			const whisper = this.jobs.whisper;
			if (whisper && !this.forcedFor(whisper.entry) && whisper.step === "transcript" && !allowed.transcribe) this.cancel(whisper, "battery");
			const chat = this.jobs.chat;
			if (chat && !this.forcedFor(chat.entry) && !allowed.summarize) this.cancel(chat, "battery");
			// A level that rose lets the lane that stood idle begin during the run, and what the
			// battery stopped earlier in this run may be taken again.
			this.untry("battery");
			this.pump();
			return;
		}
		void this.run();
		this.emit();
	}

	/** Resolves when the run in progress (if any) has ended. */
	async idle(): Promise<void> {
		await this.done;
	}

	/**
	 * Works through the list as far as it may, both lanes at once. `force`: the user asked for it
	 * ("Catch up waiting lectures now"), so the battery is not looked at. Returns how many lectures
	 * were finished. Does nothing while nothing may run (`busy`), after unload, or while a run is in
	 * progress; asked for with `force` while nothing may run, the lectures on the list are remembered
	 * as owed "now" and taken up, forced, by the run that follows. Asked for with `force` during a run, that run goes on as a forced one (a summary
	 * that waited for the battery is begun at once), and when it has ended a second forced pass
	 * follows (its count is what is returned): the promise resolves when the work has really ended.
	 * `skip`: lectures (by key) that this run passes over, which is how that second pass leaves
	 * alone what has just failed. A forced run does not stop being one when its work gives way to
	 * something the user does: what it could not do for that reason is taken up again, forced,
	 * by the next run (the one `nudge` starts when that has ended, or a look by the clock or the
	 * battery), whose count is not returned here. That run is forced for the lectures that were
	 * asked for only; any other is done as in an ordinary run.
	 */
	async run(force = false, skip: ReadonlySet<string> = new Set()): Promise<number> {
		if (this.disposed) return 0;
		this.liveNow();
		if (this.running) {
			if (!force) return 0;
			// The second pass takes what the run could not (a lecture whose work was cancelled and
			// is free again). After an unload or with nothing allowed to run it does nothing. Not the
			// lectures that failed in the run just waited for: a forced pass does not look at the
			// retry pause, and one command would cost such a lecture two of its runs.
			this.forced = true;
			this.forcedOnly = null;
			this.pump();
			await this.done;
			return this.run(true, this.failedInRun);
		}
		if (this.list().length === 0) {
			this.resume = null;
			return 0;
		}
		if (this.deps.busy()) {
			// Asked for "now" while nothing of the list may run (a recording with "Catch up while
			// recording" off, a cut-off recording that has the journal): owed like work that gave way.
			if (force) this.resume = new Set(this.list().filter((e) => !skip.has(keyOf(e))).map(keyOf));
			return 0;
		}
		// Whatever starts the run that finds the user's work ended (the clock, the battery, a
		// `nudge`): what was asked for "now" is taken up as that, not as an ordinary look.
		let only: Set<string> | null = null;
		if (!force && this.resume !== null) {
			force = true;
			only = this.resume;
		}
		this.running = true;
		this.forced = force;
		this.forcedOnly = only;
		// A forced run takes over what an earlier one still owed; whether anything is owed after
		// this one is worked out when it ends.
		if (force) this.resume = null;
		this.lastRunCancelled = false;
		// What this run was told to pass over stays passed over for a pass that follows it (the
		// command run twice during one run), so the set starts from it.
		this.failedInRun = new Set(skip);
		let release!: () => void;
		this.done = new Promise<void>((resolve) => (release = resolve));
		const state: RunState = { tried: { whisper: new Set(), chat: new Set() }, cancelled: new Map(), did: new Map(), finished: 0, anyCancelled: false, release };
		this.state = state;
		this.pump();
		await this.done;
		return state.finished;
	}

	/** What the panel shows: for each waiting lecture what it owes, and what is being done for it or why it waits. */
	snapshot(): WaitingSnapshot {
		const policy = this.deps.policy();
		const levels = batteryRulesApply(policy, this.deps.battery()) ? { above: policy.transcribeAbove, atLeast: policy.summaryAtLeast } : null;
		const list = this.list().sort((a, b) => a.addedAt - b.addedAt);
		if (list.length === 0) return { rows: [], levels };
		// As the run that will do the lecture sees it: one that is owed "now" does not wait for the battery.
		const forced = (entry: WaitingEntry): boolean => (this.running ? this.forcedFor(entry) : this.resume?.has(keyOf(entry)) === true);
		return {
			rows: list.map((entry) => ({ path: entry.path, ...(entry.parentHeading ? { parentHeading: entry.parentHeading } : {}), label: lectureLabel(entry), owed: { ...entry.owed }, state: this.rowState(entry, forced(entry)) })),
			levels,
		};
	}

	/**
	 * What is being done for a lecture, or the first thing it waits for. `forced`: as a run the
	 * user asked for sees it (no battery, no retry pause).
	 */
	private rowState(entry: WaitingEntry, forced: boolean): WaitingRowState {
		const job = LANES.map((lane) => this.jobs[lane]).find((j) => j !== undefined && sameLecture(j.entry, entry));
		if (job) {
			if (job.lane === "chat") return { kind: "summarizing" };
			if (job.step === "slides") return { kind: "slides" };
			// A chunk that waits for a live one is still this lecture being transcribed: the wait
			// comes and goes with every live chunk, and the one line must not change with it.
			return { kind: "transcribing", ...(job.progress ? { progress: job.progress } : {}), ...(job.gateSince !== undefined ? { waitingForLive: true as const } : {}) };
		}
		if (!this.deps.noteExists(entry.path)) return { kind: "gone" };
		const policy = this.deps.policy();
		const allowed = this.allowed(forced);
		const live = this.deps.live?.() ?? null;
		const next: WaitingStep = entry.owed.transcript ? "transcript" : entry.owed.slides ? "slides" : "summary";
		if (next === "transcript" && !allowed.transcribe) return { kind: "battery", step: "transcript", percent: policy.transcribeAbove };
		if (next === "summary" && !allowed.summarize) return { kind: "battery", step: "summary", percent: policy.summaryAtLeast };
		const wait = (this.notBefore.get(keyOf(entry)) ?? 0) - this.now();
		const service = this.unserved.get(keyOf(entry));
		if (wait > 0 && !forced) return service ? { kind: "service", service } : { kind: "retry", inMs: wait };
		if (next === "summary" && this.chat.heldByUser) return { kind: "yours" };
		if (next === "transcript" && live?.exclusive === "by-hand") return { kind: "yours" };
		if (next === "transcript" && live?.exclusive === "audio-only") return { kind: "recording", audioOnly: true };
		if (this.deps.busy() || this.busyWith(entry.path)) return live && live.exclusive !== "by-hand" ? { kind: "recording", audioOnly: false } : { kind: "yours" };
		if (next === "transcript" && live !== null && !this.canBegin(live, entry)) {
			// "Waiting for the live transcript to keep up" is said only where that is what would let
			// the lecture begin: a recording that is too far behind right now. A file being
			// transcribed, a session that is starting, a fill that was put down for this recording and
			// a recording that is not decoded beside it all wait for the recording (or file) to end.
			const behind = !live.backlog && !live.starting && !this.gateGaveUp && this.mayDecodeBeside(entry) && live.lagSec > LIVE_LAGGING_SEC;
			return behind ? { kind: "live-first" } : { kind: "recording", audioOnly: false };
		}
		if (next === "summary" && live !== null && !live.backlog && live.lagSec > LIVE_LAGGING_SEC) return { kind: "live-first" };
		if (next === "summary" && this.deps.agent?.holding() === true) return { kind: "agent" };
		return { kind: "next" };
	}

	/** The lectures the forced run in progress was asked to do and did not: still on the list, and not failed in it. */
	private stillAsked(): WaitingEntry[] {
		return this.list().filter((entry) => this.forcedFor(entry) && !this.failedInRun.has(keyOf(entry)));
	}

	/**
	 * Whether one of those lectures waits for something the user is doing (and not for the
	 * battery, a retry pause or its turn), as a forced run sees it.
	 */
	private heldByUsersWork(asked: WaitingEntry[]): boolean {
		return asked.some((entry) => {
			const kind = this.rowState(entry, true).kind;
			return kind === "yours" || kind === "recording" || kind === "live-first" || kind === "agent";
		});
	}

	// ------------------------------------------------------------ the scheduler

	/**
	 * Keeps both lanes at work: a lane without a job takes the lecture that has waited longest
	 * among those it can do something for now. Called when a run starts, when a job ends, and when
	 * something that held work back has changed. The run ends when both lanes are empty and neither
	 * finds anything to take.
	 */
	private pump(): void {
		const state = this.state;
		if (!this.running || !state) return;
		if (!this.disposed && !this.deps.busy()) {
			for (const lane of LANES) {
				if (this.jobs[lane]) continue;
				const entry = this.pick(lane, state);
				if (entry) this.begin(lane, entry, state);
			}
		}
		if (!this.jobs.whisper && !this.jobs.chat) this.endRun(state);
	}

	private endRun(state: RunState): void {
		this.lastRunCancelled = state.anyCancelled;
		// Asked for by the user ("now"), and something of it still waits for their own work: owed
		// until a run finds nothing waiting for that any more. Looked at while this run still counts
		// as forced. The lectures that failed in it are not owed: they have their pause.
		const asked = this.forced && !this.disposed ? this.stillAsked() : [];
		this.resume = this.heldByUsersWork(asked) ? new Set(asked.map(keyOf)) : null;
		this.running = false;
		this.forced = false;
		this.forcedOnly = null;
		this.state = undefined;
		state.release();
		this.emit();
	}

	/** The lecture this lane takes next, or null. */
	private pick(lane: Lane, state: RunState): WaitingEntry | null {
		const live = this.liveNow();
		if (lane === "chat") {
			// One request to the chat model at a time, and never beside the user's own. And no summary
			// is begun while the live transcript is far behind: the chat model and Whisper share the
			// computer's cores (one that is already being written is not cancelled for it). A file
			// being transcribed is not "behind" in that sense: summaries go on beside it.
			if (this.chat.heldByUser || this.chat.lentOut) return null;
			if (live !== null && !live.backlog && live.lagSec > LIVE_LAGGING_SEC) return null;
		}
		const ordinary = this.allowed(false);
		const asked = this.forced ? this.allowed(true) : ordinary;
		const now = this.now();
		const other = this.jobs[lane === "whisper" ? "chat" : "whisper"];
		let best: WaitingEntry | null = null;
		for (const entry of this.list()) {
			const forced = this.forcedFor(entry);
			if (laneOf(entry) !== lane || !runnableIn(lane, entry, forced ? asked : ordinary)) continue;
			const key = keyOf(entry);
			if (state.tried[lane].has(key) || this.failedInRun.has(key)) continue;
			if (!forced && (this.notBefore.get(key) ?? 0) > now) continue;
			// Never two writers on one note: not the other lane's lecture, and not another lecture in
			// the same note (two date sections of one course note). This holds while the other lane's
			// job was cancelled and has not come back yet, too.
			if (other && other.entry.path === entry.path) continue;
			if (this.busyWith(entry.path)) continue;
			if (lane === "whisper" && entry.owed.transcript && !this.canBegin(live, entry)) continue;
			if (best === null || entry.addedAt < best.addedAt) best = entry;
		}
		// Asked only when there is a summary to begin: a wait for Local Vault Agent starts with one.
		if (lane === "chat" && best !== null && this.deps.agent?.holds() === true) return null;
		return best;
	}

	/**
	 * What the user's own work asks of Whisper right now. Asked where the list looks for work (a
	 * lecture is picked, a run is asked for, the list is told that something has ended): when no
	 * recording runs, the one a fill gave up on, or was not decoded beside, has ended, and
	 * transcripts may be begun again. What was learned beside one recording never holds the next.
	 */
	private liveNow(): WhisperUse | null {
		const live = this.deps.live?.() ?? null;
		if (live === null) {
			this.gateGaveUp = false;
			this.heldForLive.clear();
		}
		return live;
	}

	/** Whether this lecture's transcript may be begun (its recording read and decoded) beside what the user does with Whisper. */
	private canBegin(live: WhisperUse | null, entry: WaitingEntry): boolean {
		if (live === null) return true;
		if (live.exclusive || live.starting || this.gateGaveUp || live.lagSec > LIVE_LAGGING_SEC) return false;
		return this.mayDecodeBeside(entry);
	}

	/**
	 * Whether this lecture's recording may be read and decoded while the user records, as far as
	 * is known before its file is looked at. Not one that an earlier run is still counted for: a
	 * decode that never came back (the window died in it) must not be tried again where it would
	 * take a recording in progress with it. And not one that was found too large for this
	 * recording already (`decodeBeside`).
	 */
	private mayDecodeBeside(entry: WaitingEntry): boolean {
		return entry.attempts === 0 && !this.heldForLive.has(keyOf(entry));
	}

	private begin(lane: Lane, entry: WaitingEntry, state: RunState): void {
		const job: LaneJob = { lane, entry, step: lane === "chat" ? "summary" : entry.owed.transcript ? "transcript" : "slides", abort: new AbortController(), refused: false };
		state.tried[lane].add(keyOf(entry));
		// Registered before the work starts: the other lane must see it at once.
		this.jobs[lane] = job;
		const work = lane === "whisper" ? this.workWhisper(job, state) : this.workChat(job, state);
		void work
			.catch((err: unknown) => this.deps.log?.(`Finishing ${lectureLabel(entry)} in the background ended unexpectedly: ${messageOf(err)}`))
			.finally(() => {
				if (this.jobs[lane] === job) this.jobs[lane] = undefined;
				// A write was refused and nothing cancelled the work: the user's work used the note (or
				// a session was starting and its note was not known). The step is not done, and the
				// lecture is not "taken" in this run: it is picked again as soon as its note is free,
				// which may be right now, and not while it is in use (`pick` looks at that), so the
				// nudge that says "free again" need not come after this moment to have an effect.
				if (job.refused && job.cause === undefined && !this.disposed) {
					state.tried[lane].delete(keyOf(job.entry));
					state.anyCancelled = true;
				}
				this.pump();
			});
	}

	private cancel(job: LaneJob, cause: CancelCause): void {
		if (job.cause === undefined) {
			job.cause = cause;
			const state = this.state;
			if (state) {
				state.cancelled.set(keyOf(job.entry), cause);
				state.anyCancelled = true;
			}
		}
		job.abort.abort();
	}

	/** What cancelled these lectures has changed: each lane may take them once more in this run. */
	private untry(...causes: CancelCause[]): void {
		const state = this.state;
		if (!state) return;
		for (const [key, why] of [...state.cancelled]) {
			if (!causes.includes(why)) continue;
			state.cancelled.delete(key);
			for (const lane of LANES) state.tried[lane].delete(key);
		}
	}

	/** Whether the user's own work, as the deps describe it now, leaves no room for this job. */
	private mustGiveWay(job: LaneJob): boolean {
		if (this.deps.busy()) return true;
		// While a starting session's note is not known every note counts as in use, and nothing is
		// cancelled for that alone: the work waits (it writes nothing until the note is known).
		if (!(this.deps.targetPending?.() ?? false) && this.busyWith(job.entry.path)) return true;
		return job.lane === "whisper" && job.step === "transcript" && Boolean(this.deps.live?.()?.exclusive);
	}

	private busyWith(path: string): boolean {
		return this.deps.busyWith ? this.deps.busyWith(path) : this.deps.busy();
	}

	// ----------------------------------------------------------------- the lanes

	/** The Whisper lane: one lecture's transcript, then its slides. A lecture that then owes nothing more is finished here. */
	private async workWhisper(job: LaneJob, state: RunState): Promise<void> {
		let e = job.entry;
		const label = lectureLabel(e);
		const signal = job.abort.signal;
		try {
			if (!this.deps.noteExists(e.path)) return this.gone(e);
			if (e.owed.transcript) {
				// A failed run that reaches this count is given up at once (`failed`), so a count found
				// here was left by decodes that never came back (`countedWhile`): the window died in
				// each of them. The recording is not decoded once more.
				if (e.attempts >= MAX_ATTEMPTS) {
					this.deps.log?.(`Finishing ${label} in the background was started ${e.attempts} times and the recording never came back from being decoded`);
					return this.giveUp(e);
				}
				this.step(job, "transcript");
				const result = await this.deps.fillTranscript(e, this.fillContext(job));
				if (this.disposed) return;
				if (!this.deps.noteExists(e.path)) return this.gone(e);
				// Interrupted is not failed: the lecture waits on with the count it had.
				if (signal.aborted || result?.aborted) return;
				const left = result ? result.failedAgain + result.noAudio + result.shortAudio + result.unsent - (result.nothingMore ?? 0) : 0;
				if (left > 0) return this.failed(e, `${left} part${left === 1 ? "" : "s"} of the transcript could not be written from the recording`);
				const stored = this.patch(e, (s) => ({ ...s, owed: { ...s.owed, transcript: false }, attempts: 0 }));
				if (!stored) return;
				e = stored;
				job.entry = e;
				this.did(state, e, "transcript");
			}
			if (e.owed.slides) {
				this.step(job, "slides");
				let interrupted = false;
				// Slides are a convenience: when matching does not work out, the lecture is still
				// finished. Matching that was cancelled is another matter: nothing was matched.
				await this.deps.matchSlides(e, this.context(job)).catch((err: unknown) => {
					if (isAbortError(err)) interrupted = true;
					else this.deps.log?.(`Slides for ${label} were not matched in the background: ${messageOf(err)}`);
				});
				if (this.disposed || signal.aborted) return;
				if (!this.deps.noteExists(e.path)) return this.gone(e);
				// A write that was refused while the note stands (the user's work uses it, or a session
				// is starting): the step is not done, and is done again later.
				if (interrupted || job.refused) return;
				const stored = this.patch(e, (s) => ({ ...s, owed: { ...s.owed, slides: false } }));
				if (!stored) return;
				e = stored;
				job.entry = e;
			}
			// What is left is the summary, which is the chat lane's: the lecture stays on the list and
			// that lane takes it when this job has ended, in the same run.
			if (!owesAnything(e.owed)) this.finished(e, state);
		} catch (err) {
			if (this.disposed) return;
			if (!this.deps.noteExists(e.path)) return this.gone(e);
			// Cancelled (the user's work, the battery, the wait for the live recording): not a failure, the lecture simply waits on.
			if (signal.aborted || isAbortError(err)) return;
			if (this.unavailable(e, err)) return;
			// Counted from what this run was given, and nothing is held in `counted` any more (the
			// decode took its own count off when it came back): one failed run is one count, also
			// when the note was renamed away and back meanwhile.
			this.failed(e, messageOf(err));
		}
	}

	/** The chat lane: one lecture's summary, with the chat model borrowed for as long as it takes. */
	private async workChat(job: LaneJob, state: RunState): Promise<void> {
		const e = job.entry;
		const signal = job.abort.signal;
		try {
			if (!this.deps.noteExists(e.path)) return this.gone(e);
			// The user's own request takes the model back at any moment, and this work is cancelled then.
			const giveBack = this.chat.lend(() => this.cancel(job, "user"));
			if (!giveBack) {
				this.cancel(job, "user");
				return;
			}
			this.step(job, "summary");
			const key = keyOf(e);
			// The summary step says when the summary is in the note. Cancelled after that (the user
			// asked the chat model for something while the flashcards were being made), the summary
			// is not asked for and written over a second time: the next run does only what was cut.
			let inNote = false;
			const remember = (): void => {
				if (inNote && !this.disposed) this.summaryInNote.add(key);
			};
			const ctx: StepContext = { ...this.context(job), summaryWritten: () => (inNote = true), ...(this.summaryInNote.has(key) ? { extrasOnly: true } : {}) };
			let written: boolean | void;
			try {
				written = await this.deps.summarize(e, ctx);
			} catch (err) {
				if (signal.aborted || isAbortError(err)) remember();
				throw err;
			} finally {
				giveBack();
			}
			if (this.disposed) return;
			if (signal.aborted || job.refused) return remember();
			this.summaryInNote.delete(key);
			if (!this.deps.noteExists(e.path)) return this.gone(e);
			// Only the summary is taken off, and not when the transcript (or slides) became owed again
			// meanwhile: the summary that follows them replaces this one.
			const stored = this.patch(e, (s) => (s.owed.transcript || s.owed.slides ? s : { ...s, owed: { ...s.owed, summary: false } }));
			if (!stored || stored.owed.summary) return;
			if (written !== false) this.did(state, stored, "summary");
			if (!owesAnything(stored.owed)) this.finished(stored, state);
		} catch (err) {
			if (this.disposed) return;
			if (!this.deps.noteExists(e.path)) return this.gone(e);
			// Cancelled (the user asked the chat model for something, the battery fell): not a failure.
			if (signal.aborted || isAbortError(err)) return;
			if (this.unavailable(e, err)) return;
			this.failed(e, messageOf(err));
		}
	}

	private step(job: LaneJob, name: WaitingStep): void {
		job.step = name;
		job.refused = false;
		job.progress = undefined;
		job.gateSince = undefined;
		this.emit();
	}

	private did(state: RunState, entry: WaitingEntry, step: WaitingStep): void {
		const key = keyOf(entry);
		state.did.set(key, [...(state.did.get(key) ?? []), step]);
	}

	/** What the slides and summary steps are given. */
	private context(job: LaneJob): StepContext {
		const path = job.entry.path;
		return {
			signal: job.abort.signal,
			canWrite: () => {
				if (this.disposed || job.abort.signal.aborted || !this.deps.noteExists(path)) return false;
				if (this.deps.busy() || this.busyWith(path)) {
					job.refused = true;
					return false;
				}
				return true;
			},
		};
	}

	/**
	 * What the transcript fill is given. A partial transcript of a stretch that was interrupted is
	 * still worth writing: for that one write a cancelled signal is not a reason, and neither is a
	 * session that uses another note. Only the user's work on this very note is (`busyWith`), or
	 * the same Whisper work would be done again after every lecture.
	 */
	private fillContext(job: LaneJob): StepContext {
		const entry = job.entry;
		return {
			signal: job.abort.signal,
			canWrite: () => {
				if (this.disposed || !this.deps.noteExists(entry.path)) return false;
				if (this.busyWith(entry.path)) {
					job.refused = true;
					return false;
				}
				return true;
			},
			decoding: (decode, bytes) => this.decodeBeside(job, decode, bytes),
			turn: () => this.whisperTurn(job),
			timed: async (request) => {
				// Judged where it is measured, and only when a recording ran from before the request to
				// after it: a request that was long before Record was pressed made no live chunk wait.
				const liveBefore = (this.deps.live?.() ?? null) !== null;
				const began = this.now();
				try {
					return await request();
				} finally {
					const ms = this.now() - began;
					if (!this.disposed && liveBefore && (this.deps.live?.() ?? null) !== null && ms > LIVE_WAIT_LIMIT_MS) this.gateGaveUp = true;
				}
			},
			progress: (progress) => {
				const before = job.progress;
				// Never backwards within one stretch: a stretch whose chunks were all judged silent is
				// cut a second time with the audio before it, and that pass counts from 0 again.
				if (before && before.part === progress.part && before.parts === progress.parts && progress.doneSec < before.doneSec) return;
				job.progress = progress;
				// Told on only when the whole percent (or the part) changes: Whisper reports every chunk.
				if (!before || before.part !== progress.part || before.parts !== progress.parts || percentOf(before) !== percentOf(progress)) this.emit();
			},
		};
	}

	/**
	 * The live recording goes first. Awaited by the fill before every request to Whisper: it
	 * resolves when no live chunk is queued or with Whisper and the live transcript is at most
	 * `LIVE_LAG_LIMIT_SEC` behind. Until then it looks again every `GATE_POLL_MS`. It ends the fill
	 * (the job's signal is cancelled before it throws, so the pipeline has stopped and does not ask
	 * a second time) when the user's work leaves no room for it, when it has waited
	 * `GATE_PATIENCE_MS` in a row, and when a request of the list took longer than
	 * `LIVE_WAIT_LIMIT_MS` beside the recording in progress (`timed` saw it, for this fill or for a
	 * lecture before it): a live chunk would wait that long behind the next.
	 */
	private async whisperTurn(job: LaneJob): Promise<void> {
		const signal = job.abort.signal;
		for (;;) {
			if (signal.aborted || this.disposed) throw abortError();
			if (this.mustGiveWay(job)) {
				this.cancel(job, "user");
				throw abortError();
			}
			const live = this.deps.live?.() ?? null;
			if (live !== null && this.gateGaveUp) {
				this.cancel(job, "patience");
				throw abortError();
			}
			if (live === null || (live.pending === 0 && live.lagSec <= LIVE_LAG_LIMIT_SEC)) {
				if (job.gateSince !== undefined) {
					job.gateSince = undefined;
					this.emit();
				}
				return;
			}
			const now = this.now();
			if (job.gateSince === undefined) {
				job.gateSince = now;
				this.emit();
			} else if (live.starting) {
				// A start that takes long (the model loads, a permission prompt stays open) is not a
				// computer that cannot keep up: the minute counts from when the recording runs.
				job.gateSince = now;
			} else if (now - job.gateSince > GATE_PATIENCE_MS) {
				this.gateGaveUp = true;
				this.cancel(job, "patience");
				throw abortError();
			}
			await this.pause(GATE_POLL_MS, signal);
		}
	}

	/** Waits `ms`, or until the signal is cancelled, whichever comes first. */
	private pause(ms: number, signal: AbortSignal): Promise<void> {
		const sleep = (wait: number): Promise<void> => (this.deps.sleep ? this.deps.sleep(wait) : new Promise<void>((resolve) => window.setTimeout(resolve, wait)));
		return new Promise<void>((resolve) => {
			const done = (): void => {
				signal.removeEventListener("abort", done);
				resolve();
			};
			signal.addEventListener("abort", done);
			void sleep(ms).then(done, done);
		});
	}

	// ------------------------------------------------------------------ the list

	/**
	 * The reading and decoding of a lecture's recording, as the fill asks for it. While the user
	 * records (or transcribes a file, or a session is starting) it is run only for a file that is
	 * known to be small and a lecture no earlier run is still counted for: if this step kills the
	 * window, the recording in progress ends with it. Otherwise nothing is read: the fill is
	 * cancelled (uncounted, like every cancelled work), and the lecture is not begun again until
	 * that recording has ended. A fill that had its recording decoded before the recording began
	 * goes on; this is about the step, not about the samples it leaves in memory.
	 */
	private decodeBeside<T>(job: LaneJob, decode: () => Promise<T>, bytes: number | undefined): Promise<T> {
		const live = this.deps.live?.() ?? null;
		if (live !== null && !this.disposed) {
			const stored = this.list().find((e) => sameLecture(e, job.entry));
			const small = bytes !== undefined && bytes <= LIVE_DECODE_MAX_BYTES;
			if (!small || (stored?.attempts ?? 0) > 0) {
				this.heldForLive.add(keyOf(job.entry));
				this.cancel(job, "decode");
				return Promise.reject(abortError());
			}
		}
		return this.countedWhile(job.entry, decode);
	}

	/**
	 * Runs the reading and decoding of a lecture's recording with the run counted in storage for
	 * as long as it takes. Counted before, not after: if the decode kills the window nothing after
	 * it runs, and without the count the same recording would be decoded after every start,
	 * without end. Taken off as soon as the decode is back, so that the many minutes of Whisper
	 * that follow are not counted: Obsidian is closed during those all the time, without an unload.
	 */
	private async countedWhile<T>(entry: WaitingEntry, decode: () => Promise<T>): Promise<T> {
		const list = this.list();
		const stored = list.find((e) => sameLecture(e, entry));
		// After an unload nothing is saved, and a count that is already held (two recordings of one
		// fill are never decoded at once, but nothing here depends on that) is not taken twice.
		if (this.disposed || this.counted || !stored) return decode();
		this.save(replaceWaiting(list, { ...stored, attempts: stored.attempts + 1 }));
		this.counted = { entry: stored, before: stored.attempts };
		try {
			return await decode();
		} finally {
			this.uncount();
		}
	}

	/** The decode came back, or will not be waited for (unload): the run that was counted for it is taken off again. */
	private uncount(): void {
		const counted = this.counted;
		if (!counted) return;
		this.counted = null;
		const list = this.list();
		const now = list.find((e) => sameLecture(e, counted.entry));
		// Never raised: a second recording into the same note may have set the count to 0 meanwhile.
		if (now && now.attempts > counted.before) this.save(replaceWaiting(list, { ...now, attempts: counted.before }));
	}

	/**
	 * Reads the lecture's entry as storage has it now, changes it and writes it back in one go
	 * (nothing is awaited in between). A lane holds its own copy of the entry across many awaits,
	 * and writing that copy back would undo what happened to the lecture meanwhile: a second
	 * recording that added to what it owes, a rename, a course renamed, a part finished by hand.
	 * So a lane changes only the one thing it did. Null: the lecture is not on the list under this
	 * path any more (finished by hand, renamed, removed), and the lane stops quietly.
	 */
	private patch(target: { path: string; parentHeading?: string }, change: (stored: WaitingEntry) => WaitingEntry): WaitingEntry | null {
		if (this.disposed) return null;
		const list = this.list();
		const stored = list.find((e) => sameLecture(e, target));
		if (!stored) return null;
		const next = change(stored);
		if (next !== stored) this.save(replaceWaiting(list, next));
		return next;
	}

	/** Everything the lecture owed is done: it leaves the list, and one notice says what was written in this run. */
	private finished(entry: WaitingEntry, state: RunState): void {
		if (this.disposed) return;
		const key = keyOf(entry);
		this.save(removeWaiting(this.list(), entry));
		this.forget(entry);
		state.finished++;
		this.deps.notify(finishedNotice(lectureLabel(entry), state.did.get(key) ?? [], this.deps.tr));
	}

	/** The note is not where it was: the lecture leaves the list, the user is told once, nothing is written. */
	private gone(entry: WaitingEntry): void {
		if (this.disposed) return;
		const list = this.list();
		// Not on the list under this path any more: the note was renamed or moved inside Obsidian
		// while it was being worked on, and its entry went with it. Nothing is lost and nothing is
		// said: the lecture is finished at its new path on a later look.
		if (!list.some((e) => sameLecture(e, entry))) return;
		this.save(removeWaiting(list, entry));
		this.forget(entry);
		this.deps.notify((this.deps.tr ?? english)("wait.noteGone", { lecture: lectureLabel(entry) }));
	}

	/** A run ended in a failure: counted, and after `MAX_ATTEMPTS` the lecture is given up with one notice. */
	private failed(entry: WaitingEntry, why: string): void {
		if (this.disposed) return;
		const attempts = entry.attempts + 1;
		this.failedInRun.add(keyOf(entry));
		this.deps.log?.(`Finishing ${lectureLabel(entry)} in the background did not work (run ${attempts} of ${MAX_ATTEMPTS}): ${why}`);
		if (attempts >= MAX_ATTEMPTS) return this.giveUp(entry);
		this.patch(entry, (s) => ({ ...s, attempts }));
		this.unserved.delete(keyOf(entry));
		this.notBefore.set(keyOf(entry), this.now() + RETRY_PAUSE_MS);
	}

	/**
	 * Whether a step ended because its service was not there. The lecture is then tried again after
	 * the usual pause, without a count and without an end: nothing is wrong with it, and a student
	 * who records first and installs Whisper that evening must find it on the list.
	 */
	private unavailable(entry: WaitingEntry, err: unknown): boolean {
		const service = this.deps.notReady?.(err) ?? null;
		if (!service) return false;
		const key = keyOf(entry);
		if (this.unserved.get(key) !== service) this.deps.log?.(`${lectureLabel(entry)} waits: ${messageOf(err)}`);
		this.unserved.set(key, service);
		this.failedInRun.add(key);
		this.notBefore.set(key, this.now() + RETRY_PAUSE_MS);
		return true;
	}

	/** The lecture leaves the list unfinished, with the one notice that names the note and what to run by hand. */
	private giveUp(entry: WaitingEntry): void {
		if (this.disposed) return;
		this.save(removeWaiting(this.list(), entry));
		this.forget(entry);
		this.deps.notify(givenUpNotice(entry, this.deps.commands, this.deps.tr));
		this.tidy(entry);
	}

	private tidy(entry: WaitingEntry): void {
		void Promise.resolve()
			.then(() => this.deps.givenUp?.(entry))
			.catch(() => undefined);
	}

	/** The lecture has left the list: what was remembered about it in memory goes too. */
	private forget(entry: { path: string; parentHeading?: string }): void {
		const key = keyOf(entry);
		this.notBefore.delete(key);
		this.unserved.delete(key);
		this.summaryInNote.delete(key);
		this.heldForLive.delete(key);
	}

	private allowed(force: boolean): Allowed {
		if (force) return { transcribe: true, summarize: true };
		const policy = this.deps.policy();
		const reading = this.deps.battery();
		return { transcribe: mayTranscribe(policy, reading), summarize: maySummarize(policy, reading) };
	}

	private save(list: WaitingEntry[]): void {
		// After unload the list belongs to the plugin instance that was loaded in its place.
		if (this.disposed) return;
		this.persist(list);
	}

	private persist(list: WaitingEntry[]): void {
		try {
			this.deps.store.write(list);
		} catch (err) {
			this.deps.log?.(`The list of waiting lectures was not saved: ${messageOf(err)}`);
		}
		this.emit();
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private emit(): void {
		for (const l of [...this.listeners]) l();
	}
}

function keyOf(entry: { path: string; parentHeading?: string }): string {
	return `${entry.path}\n${entry.parentHeading ?? ""}`;
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** How far a stretch is, in whole percent (0 to 100). */
export function percentOf(progress: FillProgress): number {
	if (!(progress.totalSec > 0)) return 0;
	return Math.max(0, Math.min(100, Math.floor((progress.doneSec / progress.totalSec) * 100)));
}

/** The one notice when a lecture from the waiting list is finished. */
export function finishedNotice(label: string, did: WaitingStep[], tr: Translate = english): string {
	const [transcript, summary] = [did.includes("transcript"), did.includes("summary")];
	return tr(transcript ? (summary ? "wait.finishedBoth" : "wait.finishedTranscript") : summary ? "wait.finishedSummary" : "wait.finished", { lecture: label });
}

/** The one notice when a lecture is taken off the list unfinished. Names the note and what to run by hand. */
export function givenUpNotice(entry: WaitingEntry, commands: { transcript: string; summary: string }, tr: Translate = english): string {
	const vars = { lecture: lectureLabel(entry), times: MAX_ATTEMPTS, note: entry.path.split("/").pop() ?? entry.path };
	if (entry.owed.transcript && entry.owed.summary) return tr("wait.givenUpBoth", { ...vars, first: commands.transcript, second: commands.summary });
	return tr("wait.givenUp", { ...vars, command: entry.owed.transcript ? commands.transcript : commands.summary });
}

/** The one notice when a recording ends with work left for later. */
export function waitingNotice(label: string, owed: { transcript: boolean; summary: boolean }, policy: BatteryPolicy, tr: Translate = english): string {
	const what = describeWaitingFor(owed, policy, tr);
	return tr(what ? "wait.battery" : "wait.batteryRest", { lecture: label, what });
}
