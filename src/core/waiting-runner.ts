// Finishes the lectures on the waiting list, by itself, when the battery allows it: the transcript
// from the saved recording first, then slides, then the summary. One lecture at a time, the one
// that has waited longest first. Pure: the note, Whisper, the chat model, the battery and the
// storage are injected, so all of this runs in the unit tests.
//
// Three rules shape everything here. It gives way at once: a recording that starts, or anything
// else the user starts, cancels the work, and nothing here ever makes the session busy. It writes
// only into a note that still stands where the lecture was recorded, and never after the plugin
// was unloaded. And it is bounded: a lecture that does not get done in `MAX_ATTEMPTS` runs is
// taken off the list, and the user is told once. Reading and decoding the recording is the one
// step that can kill the window, so a run is counted in storage for exactly as long as that step
// takes (see `StepContext.decoding`): one that never comes back from it is bounded too, and
// Obsidian being closed during the long Whisper part that follows costs the lecture nothing.

import { isAbortError } from "./abort";
import { describeWaitingFor, maySummarize, mayTranscribe, type BatteryPolicy, type BatteryReading } from "./battery";
import type { GapFillResult } from "./retranscribe";
import { addWaiting, lectureLabel, MAX_ATTEMPTS, nextRunnable, parseWaitingList, removeWaiting, renameWaitingPath, replaceWaiting, sameLecture, type Allowed, type WaitingEntry, type WaitingStore } from "./waiting";

/** What a step is given: the signal that cancels it, and the question to ask before every write. */
export interface StepContext {
	signal: AbortSignal;
	/**
	 * False when nothing may be written any more: the plugin was unloaded, a session has started,
	 * or the note is no longer at the path the lecture was recorded into (a write would create it
	 * again there). A step that gets false writes nothing and ends.
	 */
	canWrite(): boolean;
	/**
	 * Given to the transcript fill only: the fill wraps the reading and decoding of the recording
	 * in it, and nothing else. That step holds the whole recording in memory and may kill the
	 * window, after which no code runs; so the run is counted in storage before `work` starts and
	 * taken off again when `work` comes back, whether it brought the samples or threw.
	 */
	decoding?<T>(work: () => Promise<T>): Promise<T>;
}

export type WaitingStep = "transcript" | "slides" | "summary";

export interface WaitingRunnerDeps {
	store: WaitingStore;
	battery(): BatteryReading | null;
	policy(): BatteryPolicy;
	/** A recording, a file transcription or a summary the user started is running. */
	busy(): boolean;
	/**
	 * Whether what the user started may be using this note: the same as `busy`, except while a
	 * recording goes into another note. Asked only before the one write of a stretch that was
	 * interrupted, so that Whisper's work on it is kept. Left out: `busy` is asked.
	 */
	busyWith?(path: string): boolean;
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
	/** A lecture was taken off the list unfinished (its note is still there): tidy up what the note promises. */
	givenUp?(entry: WaitingEntry): void | Promise<void>;
	/** One notice to the user. */
	notify(message: string): void;
	/** A failure the user is not shown each time. */
	log?(message: string): void;
	/** The names of the commands to try by hand, for the notice when a lecture is given up. */
	commands: { transcript: string; summary: string };
	now?(): number;
}

/** After a run that ended in a failure, the same lecture is not tried again before this much time has passed. */
export const RETRY_PAUSE_MS = 10 * 60_000;

export class WaitingRunner {
	/** The lecture being worked on, and which part of it. */
	current: { entry: WaitingEntry; step: WaitingStep } | null = null;

	/** The run that ended last was cancelled (something the user started, the battery, an unload) instead of running out of work. */
	lastRunCancelled = false;

	private running = false;
	/** The run in progress was asked for by the user: the battery does not stop it. */
	private forced = false;
	private disposed = false;
	private abort?: AbortController;
	private done?: Promise<void>;
	private listeners = new Set<() => void>();
	/** When each lecture that failed may be tried again (the clock). Not kept across restarts. */
	private notBefore = new Map<string, number>();
	/** The lectures that failed in the run in progress or, after it, in the run that ended last (and those it was told to pass over). */
	private failedInRun = new Set<string>();
	/**
	 * The lecture whose recording is being decoded right now, already counted in storage as a run
	 * that did not get done, and the count it had before: put back when the decode comes back.
	 */
	private counted: { entry: WaitingEntry; before: number } | null = null;

	constructor(private deps: WaitingRunnerDeps) {}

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

	/** Puts a lecture on the list (or adds to what it owes). Synchronous: it is called on unload too. */
	add(entry: Omit<WaitingEntry, "attempts" | "addedAt">): void {
		// Written even after unload: a recording that is saved while the plugin is being unloaded
		// puts itself on the list then. Read, merged and written in one go, so the plugin instance
		// loaded in this one's place loses nothing of its own.
		this.persist(addWaiting(this.list(), { ...entry, attempts: 0, addedAt: this.now() }));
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

	/** Whether this lecture is on the list with its transcript still to come. */
	owesTranscript(target: { path: string; parentHeading?: string }): boolean {
		return this.list().some((e) => sameLecture(e, target) && e.owed.transcript);
	}

	/** A course was renamed: its lectures on the list carry the new name. */
	renameCourse(from: string, to: string): void {
		const list = this.list();
		if (list.some((e) => e.course.toLowerCase() === from.toLowerCase())) this.save(list.map((e) => (e.course.toLowerCase() === from.toLowerCase() ? { ...e, course: to } : e)));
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
		if (renamed !== list && JSON.stringify(renamed) !== JSON.stringify(list)) this.save(renamed);
	}

	/** Whether the lecture being worked on right now lies at this path or inside this folder. */
	isWorkingUnder(path: string): boolean {
		const at = this.current?.entry.path;
		return at !== undefined && (at === path || at.startsWith(`${path}/`));
	}

	/**
	 * Gives way: the user started something. The work in progress is cancelled (the request in
	 * flight ends on its own, and what it brings back is written only when what the user started
	 * is a recording into another note, see `busyWith`); the lecture stays on the list. Does not
	 * wait: a recording must not start late because of background work.
	 */
	interrupt(): void {
		this.abort?.abort();
	}

	/** The plugin is unloaded: the work is cancelled, and nothing is written from here on. */
	dispose(): void {
		// Before anything else, while the list may still be written: a decode that the unload finds
		// in progress did not kill the window, and must not stay counted against the lecture at
		// every plugin update (nothing is saved once `disposed` is set).
		this.uncount();
		this.disposed = true;
		this.abort?.abort();
		this.listeners.clear();
	}

	/** The battery changed: work that is no longer allowed stops, and work that is now allowed starts. */
	onBatteryChange(): void {
		if (this.running) {
			if (this.forced || !this.current) return;
			const allowed = this.allowed(false);
			if ((this.current.step === "transcript" && !allowed.transcribe) || (this.current.step === "summary" && !allowed.summarize)) this.abort?.abort();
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
	 * Works through the list as far as it may. `force`: the user asked for it ("Catch up waiting
	 * lectures now"), so the battery is not looked at. Returns how many lectures were finished.
	 * Does nothing while a session is busy, after unload, or while a run is in progress. Asked for
	 * with `force` during a run, that run goes on as a forced one, and when it has ended a second
	 * forced pass follows (its count is what is returned): the promise resolves when the work has
	 * really ended. `skip`: lectures (by key) that this run passes over, which is how that second
	 * pass leaves alone what has just failed.
	 */
	async run(force = false, skip: ReadonlySet<string> = new Set()): Promise<number> {
		if (this.disposed) return 0;
		if (this.running) {
			if (!force) return 0;
			// The second pass takes the lectures the run had already passed over (a summary that
			// waited for the battery). After an unload or with a session busy it does nothing. Not
			// the ones that failed in the run just waited for: a forced pass does not look at the
			// retry pause, and one command would cost such a lecture two of its runs.
			this.forced = true;
			await this.done;
			return this.run(true, this.failedInRun);
		}
		if (this.deps.busy() || this.list().length === 0) return 0;
		this.running = true;
		this.forced = force;
		this.lastRunCancelled = false;
		// What this run was told to pass over stays passed over for a pass that follows it (the
		// command run twice during one run), so the set starts from it.
		this.failedInRun = new Set(skip);
		const abort = new AbortController();
		this.abort = abort;
		let release!: () => void;
		this.done = new Promise<void>((resolve) => (release = resolve));
		let finished = 0;
		try {
			const tried: WaitingEntry[] = [];
			for (;;) {
				if (abort.signal.aborted || this.disposed || this.deps.busy()) break;
				const now = this.now();
				const entry = nextRunnable(this.list(), this.allowed(this.forced), (e) => tried.some((t) => sameLecture(t, e)) || skip.has(keyOf(e)) || (!this.forced && (this.notBefore.get(keyOf(e)) ?? 0) > now));
				if (!entry) break;
				tried.push(entry);
				if (await this.work(entry, abort.signal)) finished++;
			}
		} finally {
			this.lastRunCancelled = abort.signal.aborted;
			this.running = false;
			this.forced = false;
			this.abort = undefined;
			this.current = null;
			release();
			this.emit();
		}
		return finished;
	}

	/** One lecture, as far as it may go now. True when it is finished and off the list. */
	private async work(entry: WaitingEntry, signal: AbortSignal): Promise<boolean> {
		const label = lectureLabel(entry);
		const ctx: StepContext = { signal, canWrite: () => !this.disposed && !signal.aborted && !this.deps.busy() && this.deps.noteExists(entry.path) };
		// A partial transcript of a stretch that was interrupted is still worth writing: for that one
		// write an aborted signal is not a reason. When the battery stopped the work, always; when
		// the user did, only if what they started is known not to use this note (a recording into
		// another one), or the same Whisper work would be done again after every lecture.
		const fillCtx: StepContext = {
			signal,
			canWrite: () => !this.disposed && !(this.deps.busyWith ? this.deps.busyWith(entry.path) : this.deps.busy()) && this.deps.noteExists(entry.path),
			decoding: (decode) => this.countedWhile(entry, decode),
		};
		let e = entry;
		const did: WaitingStep[] = [];
		const step = (name: WaitingStep): void => {
			this.current = { entry: e, step: name };
			this.emit();
		};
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
				step("transcript");
				const result = await this.deps.fillTranscript(e, fillCtx);
				if (this.disposed) return false;
				if (!this.deps.noteExists(e.path)) return this.gone(e);
				// Interrupted is not failed: the lecture waits on with the count it had.
				if (signal.aborted || result?.aborted) return false;
				const left = result ? result.failedAgain + result.noAudio + result.shortAudio + result.unsent : 0;
				if (left > 0) return this.failed(e, `${left} part${left === 1 ? "" : "s"} of the transcript could not be written from the recording`);
				e = this.update({ ...e, owed: { ...e.owed, transcript: false }, attempts: 0 });
				did.push("transcript");
			}
			if (e.owed.slides) {
				step("slides");
				// Slides are a convenience: when matching does not work out, the lecture is still finished.
				await this.deps.matchSlides(e, ctx).catch((err: unknown) => {
					if (!isAbortError(err)) this.deps.log?.(`Slides for ${label} were not matched in the background: ${messageOf(err)}`);
				});
				if (this.disposed || signal.aborted) return false;
				if (!this.deps.noteExists(e.path)) return this.gone(e);
				e = this.update({ ...e, owed: { ...e.owed, slides: false } });
			}
			if (e.owed.summary) {
				// The transcript is there; the summary waits for its own, higher level.
				if (!this.allowed(this.forced).summarize) return false;
				step("summary");
				const written = await this.deps.summarize(e, ctx);
				if (this.disposed || signal.aborted) return false;
				if (!this.deps.noteExists(e.path)) return this.gone(e);
				e = this.update({ ...e, owed: { ...e.owed, summary: false } });
				if (written !== false) did.push("summary");
			}
			this.save(removeWaiting(this.list(), e));
			this.notBefore.delete(keyOf(e));
			this.deps.notify(finishedNotice(label, did));
			return true;
		} catch (err) {
			if (this.disposed) return false;
			if (!this.deps.noteExists(e.path)) return this.gone(e);
			// Cancelled (a recording started, the battery fell): not a failure, the lecture simply waits on.
			if (signal.aborted || isAbortError(err)) return false;
			// Counted from what this run was given, and nothing is held in `counted` any more (the
			// decode took its own count off when it came back): one failed run is one count, also
			// when the note was renamed away and back meanwhile.
			return this.failed(e, messageOf(err));
		}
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

	/** The note is not where it was: the lecture leaves the list, the user is told once, nothing is written. */
	private gone(entry: WaitingEntry): boolean {
		const list = this.list();
		// Not on the list under this path any more: the note was renamed or moved inside Obsidian
		// while it was being worked on, and its entry went with it. Nothing is lost and nothing is
		// said: the lecture is finished at its new path on a later look.
		if (!list.some((e) => sameLecture(e, entry))) return false;
		this.save(removeWaiting(list, entry));
		this.notBefore.delete(keyOf(entry));
		this.deps.notify(`The note of ${lectureLabel(entry)} is no longer where the lecture was recorded (moved, renamed or deleted), so the lecture was taken off the list of lectures waiting to be finished. Nothing was written.`);
		return false;
	}

	/** A run ended in a failure: counted, and after `MAX_ATTEMPTS` the lecture is given up with one notice. */
	private failed(entry: WaitingEntry, why: string): boolean {
		const attempts = entry.attempts + 1;
		this.failedInRun.add(keyOf(entry));
		this.deps.log?.(`Finishing ${lectureLabel(entry)} in the background did not work (run ${attempts} of ${MAX_ATTEMPTS}): ${why}`);
		if (attempts >= MAX_ATTEMPTS) return this.giveUp(entry);
		this.update({ ...entry, attempts });
		this.notBefore.set(keyOf(entry), this.now() + RETRY_PAUSE_MS);
		return false;
	}

	/** The lecture leaves the list unfinished, with the one notice that names the note and what to run by hand. */
	private giveUp(entry: WaitingEntry): boolean {
		this.save(removeWaiting(this.list(), entry));
		this.notBefore.delete(keyOf(entry));
		this.deps.notify(givenUpNotice(entry, this.deps.commands));
		void Promise.resolve()
			.then(() => this.deps.givenUp?.(entry))
			.catch(() => undefined);
		return false;
	}

	private allowed(force: boolean): Allowed {
		if (force) return { transcribe: true, summarize: true };
		const policy = this.deps.policy();
		const reading = this.deps.battery();
		return { transcribe: mayTranscribe(policy, reading), summarize: maySummarize(policy, reading) };
	}

	private update(entry: WaitingEntry): WaitingEntry {
		this.save(replaceWaiting(this.list(), entry));
		return entry;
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
		for (const l of this.listeners) l();
	}
}

function keyOf(entry: WaitingEntry): string {
	return `${entry.path}\n${entry.parentHeading ?? ""}`;
}

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** The one notice when a lecture from the waiting list is finished. */
export function finishedNotice(label: string, did: WaitingStep[]): string {
	const parts = [did.includes("transcript") ? "the transcript was written from the recording" : "", did.includes("summary") ? "the summary was written" : ""].filter(Boolean);
	return `${label} is finished${parts.length > 0 ? `: ${parts.join(" and ")}` : ""}.`;
}

/** The one notice when a lecture is taken off the list unfinished. Names the note and what to run by hand. */
export function givenUpNotice(entry: WaitingEntry, commands: { transcript: string; summary: string }): string {
	const todo = entry.owed.transcript ? (entry.owed.summary ? `“${commands.transcript}” and then “${commands.summary}”` : `“${commands.transcript}”`) : `“${commands.summary}”`;
	return `${lectureLabel(entry)} was tried ${MAX_ATTEMPTS} times in the background and is still not finished, so it was taken off the waiting list. To try by hand, open ${entry.path.split("/").pop() ?? entry.path} and run ${todo}.`;
}

/** The one notice when a recording ends with work left for later. */
export function waitingNotice(label: string, owed: { transcript: boolean; summary: boolean }, policy: BatteryPolicy): string {
	const what = describeWaitingFor(owed, policy);
	return `${label}: the recording is saved.${what ? ` Lecture Companion will write ${what}, by itself.` : " The rest is done by itself when the battery allows it."}`;
}
