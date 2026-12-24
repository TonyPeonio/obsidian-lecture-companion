// The waiting list's two lanes, on the runner alone: a Whisper lane and a chat lane that work on
// different lectures at the same moment, the live recording that goes first, and the chat model
// that the user's own requests take back. Everything around the runner is scripted here: the fill,
// the slides, the summary, the battery, what the user is doing, the clock and the gate's sleep.
// No Whisper, no chat model, no Obsidian.

import { describe, expect, it } from "vitest";
import { abortError, isAbortError } from "../src/core/abort";
import { batteryPolicy, type BatteryReading } from "../src/core/battery";
import { ChatOwner } from "../src/core/chat-owner";
import { looksLikeError } from "../src/core/report";
import type { GapFillResult } from "../src/core/retranscribe";
import { laneOf, runnableIn, type Owed, type WaitingEntry } from "../src/core/waiting";
import { GATE_PATIENCE_MS, GATE_POLL_MS, LIVE_DECODE_MAX_BYTES, LIVE_LAG_LIMIT_SEC, LIVE_LAGGING_SEC, LIVE_WAIT_LIMIT_MS, RETRY_PAUSE_MS, WaitingRunner, type StepContext, type WaitingRunnerDeps, type WhisperUse } from "../src/core/waiting-runner";
import { queueLine, queueLiveText, type Translate } from "../src/core/waiting-view";
import { translate } from "../src/i18n";

const DATE = "2026-12-01";
const T: Owed = { transcript: true, slides: false, summary: false };
const S: Owed = { transcript: false, slides: false, summary: true };
const TS: Owed = { transcript: true, slides: false, summary: true };
const ALL: Owed = { transcript: true, slides: true, summary: true };
const OPEN: WhisperUse = { exclusive: false, pending: 0, lagSec: 0 };
const tr: Translate = (key, vars) => translate("en", key, vars);
/** A recording of a few minutes, and one of a whole lecture, as files (48 kbit/s is 6 kB a second). */
const SMALL = 3 * 60 * 6_000;
const WHOLE_LECTURE = 90 * 60 * 6_000;

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Lets everything that can run without a timer run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const filled = (over: Partial<GapFillResult> = {}): GapFillResult => ({ found: 1, filled: 1, failedAgain: 0, noAudio: 0, shortAudio: 0, unsent: 0, aborted: false, fills: [], ...over });

/** A request that is cancelled through its signal ends as a real one does. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const cancelled = (): void => reject(abortError());
		if (signal.aborted) cancelled();
		signal.addEventListener("abort", cancelled);
		work.then(resolve, reject);
	});
}

class Rig {
	stored: WaitingEntry[] = [];
	notes = new Set<string>();
	clock = 10_000;
	reading: BatteryReading | null = null;
	policy = batteryPolicy({});
	/** Nothing of the list may run. */
	busy = false;
	/** The notes the user's own work uses. */
	inUse = new Set<string>();
	/** A session is starting and its note is not known yet. */
	pendingTarget = false;
	live: WhisperUse | null = null;
	chat = new ChatOwner();
	notices: string[] = [];
	logs: string[] = [];
	steps: string[] = [];
	/** What the fill wrote into a note. */
	written: string[] = [];
	whisperCalls = 0;
	fillCalls = 0;
	/** Work in each lane right now, the most there ever was at once, and the most on one note. */
	active = { whisper: 0, chat: 0 };
	max = { whisper: 0, chat: 0 };
	maxOnNote = 0;
	sideBySide = false;
	private onNote = new Map<string, number>();
	/** The gate's sleeps that have not been woken yet. */
	sleeps: (() => void)[] = [];
	emits = 0;
	runner: WaitingRunner;

	fill: (entry: WaitingEntry, ctx: StepContext) => Promise<GapFillResult | null> = async (entry) => {
		this.steps.push(`fill ${entry.course}`);
		return null;
	};
	slides: (entry: WaitingEntry, ctx: StepContext) => Promise<void> = async (entry) => {
		this.steps.push(`slides ${entry.course}`);
	};
	summarize: (entry: WaitingEntry, ctx: StepContext) => Promise<boolean | void> = async (entry) => {
		this.steps.push(`summary ${entry.course}`);
		return true;
	};
	/** One request to Whisper, for the chunked fill below. */
	whisper: (entry: WaitingEntry, chunk: number) => Promise<void> = async () => undefined;

	constructor(over: Partial<WaitingRunnerDeps> = {}) {
		this.runner = new WaitingRunner({ ...this.deps(), ...over });
		this.runner.subscribe(() => this.emits++);
		// As the plugin wires it: the user's request to the chat model has ended, the list has its turn again.
		this.chat.onFree(() => this.runner.nudge());
	}

	deps(): WaitingRunnerDeps {
		return {
			store: {
				read: () => this.stored,
				write: (list) => {
					this.stored = JSON.parse(JSON.stringify(list)) as WaitingEntry[];
				},
			},
			battery: () => this.reading,
			policy: () => this.policy,
			busy: () => this.busy,
			busyWith: (path) => this.busy || this.pendingTarget || this.inUse.has(path),
			targetPending: () => this.pendingTarget,
			live: () => this.live,
			chat: this.chat,
			noteExists: (path) => this.notes.has(path),
			fillTranscript: (entry, ctx) => this.track("whisper", entry.path, () => this.fill(entry, ctx)),
			matchSlides: (entry, ctx) => this.track("whisper", entry.path, () => this.slides(entry, ctx)),
			summarize: (entry, ctx) => this.track("chat", entry.path, () => this.summarize(entry, ctx)),
			notify: (message) => this.notices.push(message),
			log: (message) => this.logs.push(message),
			commands: { transcript: "Transcribe the missing parts", summary: "Summarize this lecture note" },
			now: () => this.clock,
			sleep: (ms) =>
				new Promise<void>((resolve) =>
					this.sleeps.push(() => {
						this.clock += ms;
						resolve();
					}),
				),
		};
	}

	private async track<R>(lane: "whisper" | "chat", path: string, work: () => Promise<R>): Promise<R> {
		this.active[lane]++;
		this.max[lane] = Math.max(this.max[lane], this.active[lane]);
		if (this.active.whisper > 0 && this.active.chat > 0) this.sideBySide = true;
		const n = (this.onNote.get(path) ?? 0) + 1;
		this.onNote.set(path, n);
		this.maxOnNote = Math.max(this.maxOnNote, n);
		try {
			return await work();
		} finally {
			this.active[lane]--;
			this.onNote.set(path, (this.onNote.get(path) ?? 1) - 1);
		}
	}

	/** A lecture named after its course, in a note of its own (or in `path`, under a heading). */
	lecture(course: string, owed: Owed, addedAt: number, path = `${course}.md`, parentHeading?: string): void {
		this.notes.add(path);
		const now = this.clock;
		this.clock = addedAt;
		this.runner.add({ path, ...(parentHeading ? { parentHeading } : {}), course, date: DATE, owed });
		this.clock = now;
	}

	entry(course: string): WaitingEntry | undefined {
		return this.stored.find((e) => e.course === course);
	}

	working(): string[] {
		return this.runner.working.map((w) => `${w.lane}:${w.entry.course}:${w.step}`);
	}

	state(course: string): unknown {
		return this.runner.snapshot().rows.find((r) => r.label.startsWith(`${course} `))?.state;
	}

	/** Wakes the gate's sleep `times` times: each is one look at the live recording, `GATE_POLL_MS` later on the clock. */
	async tick(times = 1): Promise<void> {
		for (let i = 0; i < times; i++) {
			await settle();
			const wake = this.sleeps.shift();
			if (!wake) throw new Error("nothing is waiting at the gate");
			wake();
		}
		await settle();
	}

	/**
	 * A fill as main.ts runs it, in small: before every request it asks for its turn; the request in
	 * flight ends on its own; stopped in the middle, what was transcribed is written if it may be.
	 */
	chunked(chunks: number): (entry: WaitingEntry, ctx: StepContext) => Promise<GapFillResult | null> {
		return async (entry, ctx) => {
			this.fillCalls++;
			this.steps.push(`fill ${entry.course}`);
			let done = 0;
			try {
				for (let i = 0; i < chunks; i++) {
					await ctx.turn?.();
					if (ctx.signal.aborted) break;
					this.whisperCalls++;
					// As main.ts: the request itself is what the runner times.
					await (ctx.timed ? ctx.timed(() => this.whisper(entry, i)) : this.whisper(entry, i));
					done++;
					ctx.progress?.({ part: 1, parts: 1, doneSec: done * 10, totalSec: chunks * 10 });
					if (ctx.signal.aborted) break;
				}
			} catch (err) {
				if (!isAbortError(err)) throw err;
			}
			if (done < chunks) {
				if (done > 0 && ctx.canWrite()) this.written.push(`${entry.course}: ${done} of ${chunks}`);
				return filled({ filled: 0, aborted: true });
			}
			if (!ctx.canWrite()) return filled({ filled: 0, aborted: true });
			this.written.push(`${entry.course}: all`);
			return filled();
		};
	}
}

describe("the waiting list's lanes: which lecture is in which", () => {
	it("a lecture is in the Whisper lane until its transcript and slides are done, then in the chat lane", () => {
		const entry = (owed: Owed): WaitingEntry => ({ path: "a.md", course: "A", date: DATE, owed, attempts: 0, addedAt: 0 });
		expect(laneOf(entry(ALL))).toBe("whisper");
		expect(laneOf(entry({ transcript: false, slides: true, summary: true }))).toBe("whisper");
		expect(laneOf(entry(S))).toBe("chat");
		const low = { transcribe: false, summarize: false };
		const mid = { transcribe: true, summarize: false };
		const high = { transcribe: true, summarize: true };
		expect(runnableIn("whisper", entry(ALL), low)).toBe(false);
		expect(runnableIn("whisper", entry(ALL), mid)).toBe(true);
		// Slides need no Whisper and no battery level of their own.
		expect(runnableIn("whisper", entry({ transcript: false, slides: true, summary: true }), low)).toBe(true);
		expect(runnableIn("whisper", entry(S), high)).toBe(false);
		// Never a summary while the transcript or the slides are still to come.
		expect(runnableIn("chat", entry(ALL), high)).toBe(false);
		expect(runnableIn("chat", entry({ transcript: false, slides: true, summary: true }), high)).toBe(false);
		expect(runnableIn("chat", entry(S), mid)).toBe(false);
		expect(runnableIn("chat", entry(S), high)).toBe(true);
	});
});

describe("WaitingRunner: two lanes at the same time", () => {
	it("summarizes one lecture while another lecture's transcript is being filled", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", TS, 2);
		const fill = deferred<GapFillResult | null>();
		const summaryA = deferred<boolean>();
		rig.fill = async (e) => {
			rig.steps.push(`fill ${e.course}`);
			return fill.promise;
		};
		rig.summarize = async (e) => {
			rig.steps.push(`summary ${e.course}`);
			return e.course === "A" ? summaryA.promise : true;
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);
		expect(rig.runner.current).toMatchObject({ entry: { course: "B" }, step: "transcript" });
		expect(rig.active).toEqual({ whisper: 1, chat: 1 });

		summaryA.resolve(true);
		await settle();
		expect(rig.notices).toEqual([`A ${DATE} is finished: the summary was written.`]);
		expect(rig.working()).toEqual(["whisper:B:transcript"]); // the transcript goes on meanwhile
		fill.resolve(null);
		expect(await running).toBe(2);
		expect(rig.steps).toEqual(["fill B", "summary A", "summary B"]);
		expect(rig.notices[1]).toBe(`B ${DATE} is finished: the transcript was written from the recording and the summary was written.`);
		expect(rig.stored).toEqual([]);
		expect(rig.runner.lastRunCancelled).toBe(false);
	});

	it("never one lecture in both lanes, and never two lectures of one note at once", async () => {
		const rig = new Rig();
		// Two date sections of one course note, and a lecture in a note of its own.
		rig.lecture("X", TS, 1, "course.md", "2026-12-01");
		rig.lecture("Y", S, 2, "course.md", "2026-12-02");
		rig.lecture("Z", S, 3);
		const fill = deferred<GapFillResult | null>();
		rig.fill = async (e) => {
			rig.steps.push(`fill ${e.course}`);
			return fill.promise;
		};
		const running = rig.runner.run();
		await settle();
		// Y is older than Z, but it is in the note the Whisper lane is writing into.
		expect(rig.steps).toEqual(["fill X", "summary Z"]);
		expect(rig.working()).toEqual(["whisper:X:transcript"]);
		expect(rig.state("Y")).toEqual({ kind: "next" });
		fill.resolve(null);
		expect(await running).toBe(3);
		// X's own summary only after its transcript, and Y's only when X's note is free.
		expect(rig.steps).toEqual(["fill X", "summary Z", "summary X", "summary Y"]);
		expect(rig.maxOnNote).toBe(1);
	});

	it("at most one background transcription and one chat request at any moment", async () => {
		const rig = new Rig();
		for (const [i, course] of ["A", "B", "C"].entries()) rig.lecture(course, TS, i + 1);
		for (const [i, course] of ["D", "E", "F"].entries()) rig.lecture(course, S, i + 10);
		rig.fill = async () => {
			await settle();
			await settle();
			return null;
		};
		rig.summarize = async () => {
			await settle();
			return true;
		};
		expect(await rig.runner.run()).toBe(6);
		expect(rig.max).toEqual({ whisper: 1, chat: 1 });
		expect(rig.maxOnNote).toBe(1);
		expect(rig.sideBySide).toBe(true); // and they did run side by side
		expect(rig.stored).toEqual([]);
		expect(rig.notices).toHaveLength(6);
	});

	it("the lecture the Whisper lane has just finished is summarized in the same run, slides first, and one notice names both", async () => {
		const rig = new Rig();
		rig.lecture("A", ALL, 1);
		expect(await rig.runner.run()).toBe(1);
		expect(rig.steps).toEqual(["fill A", "slides A", "summary A"]);
		expect(rig.notices).toEqual([`A ${DATE} is finished: the transcript was written from the recording and the summary was written.`]);
		expect(looksLikeError(rig.notices[0] ?? "")).toBe(false);
	});

	it("takes the lecture that has waited longest first, in each lane", async () => {
		const rig = new Rig();
		rig.lecture("B", T, 500);
		rig.lecture("A", T, 100);
		rig.lecture("D", S, 400);
		rig.lecture("C", S, 200);
		expect(await rig.runner.run()).toBe(4);
		expect(rig.steps.filter((s) => s.startsWith("fill"))).toEqual(["fill A", "fill B"]);
		expect(rig.steps.filter((s) => s.startsWith("summary"))).toEqual(["summary C", "summary D"]);
	});

	it("a rising battery starts the summary lane during a run; a falling one stops only the lane it forbids, uncounted", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false };
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		const fill = deferred<GapFillResult | null>();
		rig.fill = async (e, ctx) => {
			rig.steps.push(`fill ${e.course}`);
			return untilAborted(fill.promise, ctx.signal).catch(() => filled({ filled: 0, aborted: true }));
		};
		let summary = deferred<boolean>();
		rig.summarize = async (e, ctx) => {
			rig.steps.push(`summary ${e.course}`);
			return untilAborted(summary.promise, ctx.signal);
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript"]); // 60%: the summary waits for 80%
		expect(rig.state("A")).toEqual({ kind: "battery", step: "summary", percent: 80 });

		rig.reading = { level: 0.85, charging: false };
		rig.runner.onBatteryChange();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);

		// Down to 70%: the summary is not allowed any more, the transcript still is.
		rig.reading = { level: 0.7, charging: false };
		rig.runner.onBatteryChange();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript"]);
		expect(rig.entry("A")).toMatchObject({ owed: S, attempts: 0 });

		// Up again in the same run: the summary that the battery stopped is begun once more.
		summary = deferred<boolean>();
		rig.reading = { level: 0.9, charging: false };
		rig.runner.onBatteryChange();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);
		summary.resolve(true);
		await settle();
		expect(rig.entry("A")).toBeUndefined();

		rig.reading = { level: 0.5, charging: false };
		rig.runner.onBatteryChange();
		expect(await running).toBe(1);
		expect(rig.entry("B")).toMatchObject({ owed: T, attempts: 0 }); // interrupted, not failed
		expect(rig.runner.lastRunCancelled).toBe(true);
		expect(rig.notices).toEqual([`A ${DATE} is finished: the summary was written.`]);
		expect(rig.steps).toEqual(["fill B", "summary A", "summary A"]);
		expect(rig.logs).toEqual([]);
	});
});

describe("WaitingRunner: what happens to a lecture while a lane works on it", () => {
	it("a lane writes back only what it did: owed flags, course and path changed meanwhile are kept", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		const fill = deferred<GapFillResult | null>();
		rig.fill = () => fill.promise;
		const running = rig.runner.run();
		await settle();
		// While the transcript is being filled: the course is renamed, and the lecture comes to owe a summary too.
		rig.runner.renameCourse("A", "Algorithms");
		rig.runner.add({ path: "A.md", course: "Algorithms", date: DATE, owed: S });
		fill.resolve(null);
		expect(await running).toBe(1);
		// The summary that was added meanwhile was written (it would have been lost with the lane's own copy), under the new name.
		expect(rig.steps).toEqual(["summary Algorithms"]);
		expect(rig.notices).toEqual([`Algorithms ${DATE} is finished: the transcript was written from the recording and the summary was written.`]);

		// A note that is moved while its transcript is filled keeps everything it owes, at its new path.
		const moved = new Rig();
		moved.lecture("B", ALL, 1);
		const second = deferred<GapFillResult | null>();
		let calls = 0;
		moved.fill = () => (++calls === 1 ? second.promise : new Promise(() => undefined));
		void moved.runner.run();
		await settle();
		moved.notes.delete("B.md");
		moved.notes.add("Moved/B.md");
		moved.runner.rename("B.md", "Moved/B.md");
		second.resolve(null); // the fill that ran on the old path comes back
		await settle();
		expect(moved.stored).toMatchObject([{ path: "Moved/B.md", owed: ALL, attempts: 0 }]);
		expect(moved.notices).toEqual([]);
		expect(calls).toBe(2); // and it is begun again where the note is now
		moved.runner.dispose();
	});

	it("a lecture finished by hand while a lane works on it is not put back", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		const summary = deferred<boolean>();
		const fill = deferred<GapFillResult | null>();
		rig.summarize = () => summary.promise;
		rig.fill = () => fill.promise;
		const running = rig.runner.run();
		await settle();
		rig.runner.summaryWritten({ path: "A.md" }, true); // Summarize, by hand
		rig.runner.transcriptWritten({ path: "B.md" }); // Transcribe the missing parts, by hand
		expect(rig.stored).toEqual([]);
		summary.resolve(true);
		fill.resolve(null);
		expect(await running).toBe(0);
		expect(rig.stored).toEqual([]);
		expect(rig.notices).toEqual([]);
	});

	it("a summary whose transcript became owed again stays owed", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		const summary = deferred<boolean>();
		let summaries = 0;
		rig.summarize = async () => (++summaries === 1 ? summary.promise : true);
		const fill = deferred<GapFillResult | null>();
		rig.fill = () => fill.promise;
		const running = rig.runner.run();
		await settle();
		// A second recording into the note ended on a low battery while the summary was with the model.
		rig.runner.add({ path: "A.md", course: "A", date: DATE, owed: ALL });
		summary.resolve(true);
		await settle();
		expect(rig.entry("A")).toMatchObject({ owed: ALL });
		expect(rig.notices).toEqual([]);
		// The transcript comes first again, and the summary that follows it is the lecture's.
		expect(rig.working()).toEqual(["whisper:A:transcript"]);
		fill.resolve(null);
		expect(await running).toBe(0);
		expect(rig.entry("A")).toMatchObject({ owed: S }); // each lane takes a lecture once in a run
		expect(await rig.runner.run()).toBe(1);
		expect(summaries).toBe(2);
	});

	it("a note renamed while it is being summarized is finished at its new path without a notice; deleted, it leaves the list with one notice and is never created again", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		let summary = deferred<boolean>();
		const paths: string[] = [];
		const wrote: string[] = [];
		rig.summarize = async (e, ctx) => {
			paths.push(e.path);
			await summary.promise;
			if (!ctx.canWrite()) throw abortError(); // as the session's summary does before every write
			wrote.push(e.path);
			return true;
		};
		const running = rig.runner.run();
		await settle();
		rig.notes.delete("A.md");
		rig.notes.add("Renamed.md");
		rig.runner.rename("A.md", "Renamed.md");
		const first = summary;
		summary = deferred<boolean>();
		first.resolve(true);
		await settle();
		expect(rig.notices).toEqual([]);
		expect(paths).toEqual(["A.md", "Renamed.md"]);
		summary.resolve(true);
		expect(await running).toBe(1);
		expect(wrote).toEqual(["Renamed.md"]);
		expect(rig.notices).toEqual([`A ${DATE} is finished: the summary was written.`]);

		const gone = new Rig();
		gone.lecture("B", S, 1);
		const held = deferred<boolean>();
		const written: string[] = [];
		gone.summarize = async (e, ctx) => {
			await held.promise;
			if (!ctx.canWrite()) throw abortError();
			written.push(e.path);
			return true;
		};
		const run = gone.runner.run();
		await settle();
		gone.notes.delete("B.md"); // deleted by the user
		held.resolve(true);
		expect(await run).toBe(0);
		expect(written).toEqual([]);
		expect(gone.notes.has("B.md")).toBe(false);
		expect(gone.stored).toEqual([]);
		expect(gone.notices).toHaveLength(1);
		expect(gone.notices[0]).toContain("is no longer where the lecture was recorded");
		await gone.runner.run();
		expect(gone.notices).toHaveLength(1);
	});

	it("a failed summary counts once and pauses ten minutes while the Whisper lane goes on", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		const fill = deferred<GapFillResult | null>();
		rig.fill = () => fill.promise;
		let summaries = 0;
		rig.summarize = async () => {
			summaries++;
			throw new Error("the chat model is not reachable");
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.entry("A")).toMatchObject({ owed: S, attempts: 1 });
		expect(rig.working()).toEqual(["whisper:B:transcript"]); // the other lane is not touched by it
		expect(rig.state("A")).toEqual({ kind: "retry", inMs: RETRY_PAUSE_MS });
		// Nothing that wakes the list makes it try again at once.
		rig.runner.nudge();
		rig.runner.onBatteryChange();
		await settle();
		expect(summaries).toBe(1);
		fill.resolve(null);
		expect(await running).toBe(1);
		expect(rig.notices).toEqual([`B ${DATE} is finished: the transcript was written from the recording.`]);
		expect(await rig.runner.run()).toBe(0);
		expect(summaries).toBe(1);
		rig.clock += RETRY_PAUSE_MS + 1;
		rig.summarize = async () => {
			summaries++;
			return true;
		};
		expect(await rig.runner.run()).toBe(1);
		expect(summaries).toBe(2);
		expect(rig.logs).toHaveLength(1);
		expect(rig.logs[0]).toContain("run 1 of 3");
	});

	it("a lecture taken off the list by hand while it is worked on is cancelled, tidied up and not put back", async () => {
		const tidied: string[] = [];
		const rig = new Rig({ givenUp: (e) => void tidied.push(e.course) });
		rig.lecture("A", TS, 1);
		rig.lecture("B", S, 2);
		const gate = deferred<GapFillResult | null>();
		rig.fill = (_entry, ctx) => untilAborted(gate.promise, ctx.signal);
		const running = rig.runner.run();
		await settle();
		expect(rig.working()).toContain("whisper:A:transcript");
		rig.runner.remove({ path: "A.md" });
		await running;
		expect(rig.stored).toEqual([]); // B was finished, A is gone
		expect(tidied).toEqual(["A"]);
		expect(rig.notices).toEqual([`B ${DATE} is finished: the summary was written.`]);
		rig.runner.remove({ path: "A.md" }); // a second click does nothing
		expect(tidied).toEqual(["A"]);
	});

	it("a slides step during which a write was refused is not counted as done", async () => {
		const rig = new Rig();
		rig.lecture("A", { transcript: false, slides: true, summary: true }, 1);
		let matched = 0;
		rig.slides = async (e, ctx) => {
			matched++;
			// The user began to summarize this very note while the decks were being read.
			if (matched === 1) rig.inUse.add(e.path);
			if (!ctx.canWrite()) return; // as main.ts: nothing is attached, nothing is linked
			rig.written.push(`slides ${e.course}`);
		};
		expect(await rig.runner.run()).toBe(0);
		expect(rig.entry("A")).toMatchObject({ owed: { transcript: false, slides: true, summary: true }, attempts: 0 });
		expect(rig.steps).toEqual([]); // and no summary without the slides
		expect(rig.written).toEqual([]);
		// The user's work on the note has ended: the step is done again, and then it counts.
		rig.inUse.clear();
		rig.runner.nudge();
		await rig.runner.idle();
		expect(matched).toBe(2);
		expect(rig.written).toEqual(["slides A"]);
		expect(rig.steps).toEqual(["summary A"]);
		expect(rig.stored).toEqual([]);

		// Matching that ends as cancelled matched nothing either.
		const cancelled = new Rig();
		cancelled.lecture("B", { transcript: false, slides: true, summary: false }, 1);
		cancelled.slides = async () => {
			throw abortError();
		};
		expect(await cancelled.runner.run()).toBe(0);
		expect(cancelled.entry("B")).toMatchObject({ owed: { slides: true }, attempts: 0 });
		// While matching that simply does not work out is still "a convenience": the lecture is finished.
		const broken = new Rig();
		broken.lecture("C", { transcript: false, slides: true, summary: false }, 1);
		broken.slides = async () => {
			throw new Error("the course site did not answer");
		};
		expect(await broken.runner.run()).toBe(1);
		expect(broken.logs[0]).toContain("Slides for C");
	});

	it("unload during two lanes: no further request, nothing written, no notice, the list as it was", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", TS, 2);
		const chunk = deferred<void>();
		rig.whisper = () => chunk.promise;
		rig.fill = rig.chunked(3);
		const summary = deferred<boolean>();
		const wrote: string[] = [];
		rig.summarize = async (e, ctx) => {
			await summary.promise;
			if (!ctx.canWrite()) throw abortError();
			wrote.push(e.path);
			return true;
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);
		expect(rig.whisperCalls).toBe(1);
		const before = JSON.stringify(rig.stored);
		rig.runner.dispose();
		chunk.resolve();
		summary.resolve(true);
		expect(await running).toBe(0);
		expect(rig.whisperCalls).toBe(1); // the request in flight ended; chunks 2 and 3 were never sent
		expect(rig.written).toEqual([]);
		expect(wrote).toEqual([]);
		expect(rig.notices).toEqual([]);
		expect(JSON.stringify(rig.stored)).toBe(before);
		expect(rig.chat.lentOut).toBe(false); // the model was given back
		expect(await rig.runner.run(true)).toBe(0);
		rig.runner.nudge();
		rig.runner.onBatteryChange();
		rig.runner.interrupt();
		await settle();
		expect(rig.runner.isRunning).toBe(false);

		// Unloaded while a chunk waits for the live recording: the wait ends at once, without its timer.
		const gate = new Rig();
		gate.lecture("C", T, 1);
		gate.fill = gate.chunked(2);
		gate.live = { exclusive: false, pending: 1, lagSec: 0 };
		const waiting = gate.runner.run();
		await settle();
		expect(gate.state("C")).toEqual({ kind: "transcribing", waitingForLive: true });
		gate.runner.dispose();
		expect(await waiting).toBe(0);
		expect(gate.whisperCalls).toBe(0);
		expect(gate.stored).toMatchObject([{ course: "C", owed: T, attempts: 0 }]);
	});
});

describe("WaitingRunner: the live recording goes first", () => {
	it("nothing is sent to Whisper while a live chunk is queued or in flight", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.fill = rig.chunked(3);
		rig.live = { exclusive: false, pending: 1, lagSec: 0 };
		const running = rig.runner.run();
		await settle();
		expect(rig.fillCalls).toBe(1); // the lecture was begun (its recording read)
		expect(rig.whisperCalls).toBe(0);
		// It is being transcribed; that its chunk waits for a live one is a detail of the row.
		expect(rig.state("A")).toEqual({ kind: "transcribing", waitingForLive: true });
		await rig.tick(3);
		expect(rig.whisperCalls).toBe(0);

		// The live chunk is answered. The first background chunk goes, and while it is with Whisper two live chunks arrive.
		rig.live = { ...OPEN };
		rig.whisper = async (_e, i) => {
			if (i === 0) rig.live = { exclusive: false, pending: 2, lagSec: 3 };
		};
		await rig.tick();
		expect(rig.whisperCalls).toBe(1);
		expect(rig.state("A")).toEqual({ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 30 }, waitingForLive: true });
		await rig.tick(2);
		expect(rig.whisperCalls).toBe(1);
		rig.live = { ...OPEN };
		await rig.tick();
		expect(await running).toBe(1);
		expect(rig.whisperCalls).toBe(3);
		expect(rig.written).toEqual(["A: all"]);
	});

	it("nothing is sent while the live transcript is more than 10 s behind, and at 10 s it goes", async () => {
		expect(LIVE_LAG_LIMIT_SEC).toBe(10);
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.fill = rig.chunked(1);
		rig.live = { exclusive: false, pending: 0, lagSec: 10.5 };
		const running = rig.runner.run();
		await settle();
		await rig.tick(2);
		expect(rig.whisperCalls).toBe(0);
		rig.live = { exclusive: false, pending: 0, lagSec: 10 };
		await rig.tick();
		expect(await running).toBe(1);
		expect(rig.whisperCalls).toBe(1);
	});

	it("a gate closed for a minute ends the fill as interrupted, keeps what was transcribed, counts nothing, and the lecture is not begun again while that recording runs", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.fill = rig.chunked(3);
		rig.live = { ...OPEN };
		// After the first background chunk the live transcript does not catch up any more.
		rig.whisper = async () => {
			rig.live = { exclusive: false, pending: 1, lagSec: 30 };
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.whisperCalls).toBe(1);
		const polls = GATE_PATIENCE_MS / GATE_POLL_MS;
		await rig.tick(polls); // a full minute of looking
		expect(rig.runner.isRunning).toBe(true);
		expect(rig.state("A")).toEqual({ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 30 }, waitingForLive: true });
		await rig.tick(); // and one look more
		expect(await running).toBe(0);
		expect(rig.whisperCalls).toBe(1);
		expect(rig.written).toEqual(["A: 1 of 3"]); // the recording goes into another note: the stretch is kept as far as it got
		expect(rig.entry("A")).toMatchObject({ owed: T, attempts: 0 });
		expect(rig.notices).toEqual([]);
		expect(rig.logs).toEqual([]);
		expect(rig.runner.lastRunCancelled).toBe(true);

		// The recording goes on, and even catches up: the lecture is not read and decoded once more for it.
		rig.live = { ...OPEN };
		rig.runner.nudge();
		rig.runner.onBatteryChange();
		expect(await rig.runner.run()).toBe(0);
		expect(await rig.runner.run(true)).toBe(0);
		expect(rig.fillCalls).toBe(1);
		// What it waits for now is the end of the recording, and the row says that: the live
		// transcript has caught up, and "waiting for it to keep up" would name something that is
		// already so and will not let the lecture begin.
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		// It has ended: the transcript is begun again.
		rig.live = null;
		rig.whisper = async () => undefined;
		expect(await rig.runner.run()).toBe(1);
		expect(rig.fillCalls).toBe(2);
	});

	it("no lecture is begun while the live transcript is over a minute behind", async () => {
		expect(LIVE_LAGGING_SEC).toBe(60);
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.lecture("B", S, 2);
		rig.fill = rig.chunked(1);
		// A recording on a computer that does not keep up.
		rig.live = { exclusive: false, pending: 3, lagSec: 90 };
		expect(await rig.runner.run()).toBe(0);
		expect(rig.fillCalls).toBe(0); // no recording was read and decoded
		expect(rig.steps).toEqual([]); // and no summary begun beside a Whisper that cannot keep up
		expect(rig.state("A")).toEqual({ kind: "live-first" });
		expect(rig.state("B")).toEqual({ kind: "live-first" });
		// At a minute it is begun; its first chunk still waits for the live transcript.
		rig.live = { exclusive: false, pending: 0, lagSec: 60 };
		const running = rig.runner.run();
		await settle();
		expect(rig.fillCalls).toBe(1);
		expect(rig.whisperCalls).toBe(0);
		expect(rig.steps).toContain("summary B");
		rig.live = null;
		await rig.tick();
		expect(await running).toBe(2); // A's transcript and B's summary
		expect(rig.whisperCalls).toBe(1);
		expect(rig.stored).toEqual([]);
	});

	it("a file being transcribed: the list's transcripts wait for it, its summaries go on", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.lecture("B", S, 2);
		rig.fill = rig.chunked(1);
		// All of the file's chunks are queued at once: "behind" is the length of what is left of it.
		rig.live = { exclusive: false, pending: 40, lagSec: 800, backlog: true };
		// It waits for the file to end. There is no live transcript here that could "keep up".
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		expect(rig.state("B")).toEqual({ kind: "next" });
		expect(await rig.runner.run()).toBe(1);
		expect(rig.steps).toEqual(["summary B"]);
		expect(rig.fillCalls).toBe(0); // no recording was read and decoded beside the file
		expect(rig.entry("A")).toMatchObject({ owed: T, attempts: 0 });
		// The file is done: the transcript has its turn.
		rig.live = null;
		expect(await rig.runner.run()).toBe(1);
		expect(rig.whisperCalls).toBe(1);
	});

	it("an audio-only recording holds the Whisper lane, also in a forced run, and the summary lane goes on", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.51, charging: false }; // inside the two points of slack: the recording is still held
		rig.lecture("A", T, 1);
		rig.lecture("B", S, 2);
		rig.fill = rig.chunked(2);
		rig.live = { exclusive: "audio-only", pending: 0, lagSec: 0 };
		expect(await rig.runner.run()).toBe(0);
		expect(rig.fillCalls).toBe(0); // 51% would allow the transcript; the recording's hold does not
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: true });
		expect(await rig.runner.run(true)).toBe(1); // "Catch up waiting lectures now"
		expect(rig.fillCalls).toBe(0);
		expect(rig.steps).toEqual(["summary B"]);

		// The hold begins while a transcript is being filled: the session says so, and the fill stops.
		const during = new Rig();
		during.lecture("C", T, 1);
		const chunk = deferred<void>();
		during.whisper = () => chunk.promise;
		during.fill = during.chunked(3);
		during.live = { ...OPEN };
		const running = during.runner.run(true);
		await settle();
		expect(during.whisperCalls).toBe(1);
		during.live = { exclusive: "audio-only", pending: 0, lagSec: 0 };
		during.runner.interrupt();
		chunk.resolve();
		await settle();
		expect(during.whisperCalls).toBe(1);
		expect(during.written).toEqual(["C: 1 of 3"]);
		expect(during.entry("C")).toMatchObject({ owed: T, attempts: 0 });
		// The hold comes off: the session says so, and the fill goes on in the same run.
		during.whisper = async () => undefined;
		during.live = { ...OPEN };
		during.runner.nudge();
		await during.runner.idle();
		expect(during.fillCalls).toBe(2);
		expect(await running).toBe(0); // the run that was waited for is the one in which the fill was cut
		await during.runner.idle();
		expect(during.stored).toEqual([]);
	});

	it("a gap fill by hand takes Whisper: the stretch in flight is kept when the fill is on another note, summaries of other notes go on", async () => {
		for (const sameNote of [false, true]) {
			const rig = new Rig();
			rig.lecture("A", S, 1);
			rig.lecture("B", T, 2);
			const chunk = deferred<void>();
			rig.whisper = () => chunk.promise;
			rig.fill = rig.chunked(3);
			const summary = deferred<boolean>();
			rig.summarize = async (e, ctx) => {
				rig.steps.push(`summary ${e.course}`);
				return untilAborted(summary.promise, ctx.signal);
			};
			const running = rig.runner.run();
			await settle();
			expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);

			// "Transcribe the missing parts", by hand, as main.ts says it: the note first, then the list is told.
			rig.inUse.add(sameNote ? "B.md" : "Other.md");
			rig.live = { exclusive: "by-hand", pending: 0, lagSec: 0 };
			rig.runner.interrupt();
			expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]); // the summary is not what Whisper is needed for
			chunk.resolve();
			await settle();
			expect(rig.whisperCalls, String(sameNote)).toBe(1);
			expect(rig.written, String(sameNote)).toEqual(sameNote ? [] : ["B: 1 of 3"]);
			expect(rig.working()).toEqual(["chat:A:summary"]);
			expect(rig.state("B")).toEqual({ kind: "yours" });
			expect(rig.entry("B")).toMatchObject({ owed: T, attempts: 0 });
			summary.resolve(true);
			await settle();
			expect(rig.entry("A")).toBeUndefined();

			// The command has ended: the transcript has its turn again.
			rig.inUse.clear();
			rig.live = null;
			rig.whisper = async () => undefined;
			rig.runner.nudge();
			await rig.runner.idle();
			await running;
			expect(rig.stored).toEqual([]);
			expect(rig.fillCalls).toBe(2);
		}
	});

	it("interrupt while the starting recording's note is not known cancels nothing; once known, only work on that note stops", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		rig.lecture("C", S, 3);
		const chunk = deferred<void>();
		rig.whisper = () => chunk.promise;
		rig.fill = rig.chunked(2);
		const summary = deferred<boolean>();
		const signals: AbortSignal[] = [];
		rig.summarize = async (e, ctx) => {
			rig.steps.push(`summary ${e.course}`);
			signals.push(ctx.signal);
			if (e.course === "A") return untilAborted(summary.promise, ctx.signal);
			return true;
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);

		// Nothing the user does has changed: nothing is cancelled.
		rig.runner.interrupt();
		expect(signals[0]?.aborted).toBe(false);

		// Record is pressed; the note is not known yet.
		rig.pendingTarget = true;
		rig.live = { exclusive: false, pending: 1, lagSec: 0 };
		rig.runner.interrupt();
		expect(signals[0]?.aborted).toBe(false);
		expect(rig.working()).toEqual(["whisper:B:transcript", "chat:A:summary"]);
		expect(rig.state("C")).toEqual({ kind: "recording", audioOnly: false }); // and nothing new is begun meanwhile
		chunk.resolve();
		await settle();
		expect(rig.whisperCalls).toBe(1); // the next chunk waits

		// The note is known: it is A's. Only the summary of A stops.
		rig.pendingTarget = false;
		rig.inUse.add("A.md");
		rig.live = { ...OPEN };
		rig.runner.interrupt();
		expect(signals[0]?.aborted).toBe(true);
		await rig.tick();
		await settle();
		expect(rig.whisperCalls).toBe(2);
		expect(rig.written).toEqual(["B: all"]);
		expect(await running).toBe(2); // B, and C, whose summary was begun when the model was free
		expect(rig.entry("A")).toMatchObject({ owed: S, attempts: 0 });
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		expect(rig.steps).toEqual(["fill B", "summary A", "summary C"]);
		expect(rig.runner.lastRunCancelled).toBe(true);
	});

	it("with nothing of the list allowed to run, interrupt cancels both lanes, and no look starts them again", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		const chunk = deferred<void>();
		rig.whisper = () => chunk.promise;
		rig.fill = rig.chunked(2);
		rig.summarize = (_e, ctx) => untilAborted(new Promise<boolean>(() => undefined), ctx.signal);
		const running = rig.runner.run();
		await settle();
		rig.busy = true; // "Catch up while recording" is off, and Record was pressed
		rig.runner.interrupt();
		chunk.resolve();
		expect(await running).toBe(0);
		expect(rig.whisperCalls).toBe(1);
		expect(rig.stored).toMatchObject([{ course: "A", attempts: 0 }, { course: "B", attempts: 0 }]);
		rig.runner.nudge();
		rig.runner.onBatteryChange();
		expect(await rig.runner.run()).toBe(0);
		expect(await rig.runner.run(true)).toBe(0);
		expect(rig.runner.isRunning).toBe(false);
		expect(rig.whisperCalls).toBe(1);
	});
});

describe("WaitingRunner: the chat model is the user's first", () => {
	it("the user's own chat request cancels the background summary, uncounted, and it is retried when the model is free", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		const signals: AbortSignal[] = [];
		let answer = deferred<boolean>();
		rig.summarize = async (e, ctx) => {
			rig.steps.push(`summary ${e.course}`);
			signals.push(ctx.signal);
			return untilAborted(answer.promise, ctx.signal);
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.chat.lentOut).toBe(true);

		const release = rig.chat.hold(); // Summarize, Catch me up, a translation…
		expect(signals[0]?.aborted).toBe(true); // cancelled before hold() returned: the user's request goes out after it
		expect(await running).toBe(0);
		expect(rig.chat.lentOut).toBe(false);
		expect(rig.entry("A")).toMatchObject({ owed: S, attempts: 0 }); // not a failed run
		expect(rig.logs).toEqual([]);
		expect(rig.notices).toEqual([]);
		expect(rig.state("A")).toEqual({ kind: "yours" });
		expect(rig.runner.lastRunCancelled).toBe(true);

		answer = deferred<boolean>();
		release(); // the user's request has ended
		await settle();
		expect(rig.steps).toEqual(["summary A", "summary A"]);
		answer.resolve(true);
		await rig.runner.idle();
		expect(rig.stored).toEqual([]);
		expect(rig.notices).toEqual([`A ${DATE} is finished: the summary was written.`]);
	});

	it("no background summary starts while the user holds the model", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		const release = rig.chat.hold();
		expect(await rig.runner.run()).toBe(1); // the transcript of B is not what the model is needed for
		expect(rig.steps).toEqual(["fill B"]);
		expect(await rig.runner.run(true)).toBe(0);
		expect(rig.steps).toEqual(["fill B"]);
		release();
		await settle();
		await rig.runner.idle();
		expect(rig.steps).toEqual(["fill B", "summary A"]);
		expect(rig.stored).toEqual([]);
	});

	it("a user request that comes while the summary is begun in the same turn still finds the model lent to one borrower only", async () => {
		// Two runners over one chat model (two notes' worth of work, one Ollama): the second gets nothing while the first has it.
		const first = new Rig();
		first.lecture("A", S, 1);
		const held = deferred<boolean>();
		first.summarize = () => held.promise;
		void first.runner.run();
		await settle();
		const second = new Rig({ chat: first.chat });
		second.lecture("B", S, 1);
		expect(await second.runner.run()).toBe(0);
		expect(second.steps).toEqual([]);
		expect(second.entry("B")).toMatchObject({ attempts: 0 });
		held.resolve(true);
		await first.runner.idle();
		expect(await second.runner.run()).toBe(1);
	});
});

describe("WaitingRunner: what the panel is told", () => {
	it("snapshot says for each lecture what it owes and why it waits", async () => {
		// The battery: the level each step waits for is named.
		const low = new Rig();
		low.reading = { level: 0.4, charging: false };
		low.lecture("A", ALL, 1);
		low.lecture("B", S, 2);
		expect(low.runner.snapshot()).toEqual({
			rows: [
				{ path: "A.md", label: `A ${DATE}`, owed: ALL, state: { kind: "battery", step: "transcript", percent: 50 } },
				{ path: "B.md", label: `B ${DATE}`, owed: S, state: { kind: "battery", step: "summary", percent: 80 } },
			],
			levels: { above: 50, atLeast: 80 },
		});
		// No battery rule (a computer without one): no levels, and the lectures simply have their turn.
		const none = new Rig();
		none.lecture("B", S, 2);
		none.lecture("A", T, 1, "course.md", "2026-12-01");
		expect(none.runner.snapshot()).toEqual({
			rows: [
				{ path: "course.md", parentHeading: "2026-12-01", label: `A ${DATE}`, owed: T, state: { kind: "next" } },
				{ path: "B.md", label: `B ${DATE}`, owed: S, state: { kind: "next" } },
			],
			levels: null,
		});
		expect(new Rig().runner.snapshot()).toEqual({ rows: [], levels: null });

		// At work: transcribing with how far it is, slides, summarizing; the lecture behind them waits for its turn.
		const work = new Rig();
		work.lecture("A", { transcript: true, slides: true, summary: false }, 1);
		work.lecture("B", S, 2);
		work.lecture("C", T, 3);
		const chunk = deferred<void>();
		let calls = 0;
		work.whisper = async () => {
			if (++calls === 2) await chunk.promise;
		};
		work.fill = work.chunked(4);
		const slides = deferred<void>();
		work.slides = () => slides.promise;
		const summary = deferred<boolean>();
		work.summarize = () => summary.promise;
		void work.runner.run();
		await settle();
		expect(work.state("A")).toEqual({ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 40 } });
		expect(work.state("B")).toEqual({ kind: "summarizing" });
		expect(work.state("C")).toEqual({ kind: "next" });
		work.fill = () => new Promise(() => undefined); // C's, later
		chunk.resolve();
		await settle();
		expect(work.state("A")).toEqual({ kind: "slides" });
		expect(work.runner.snapshot().rows[0]?.owed).toEqual({ transcript: false, slides: true, summary: false });
		slides.resolve();
		await settle();
		expect(work.state("C")).toEqual({ kind: "transcribing" }); // begun, nothing transcribed yet
		work.runner.dispose();

		// A recording with the list told to wait for it; the user's own work; a failed run.
		const held = new Rig();
		held.lecture("A", T, 1);
		held.lecture("B", S, 2);
		held.busy = true;
		held.live = { ...OPEN };
		expect(held.state("A")).toEqual({ kind: "recording", audioOnly: false });
		expect(held.state("B")).toEqual({ kind: "recording", audioOnly: false });
		held.busy = false;
		held.live = { exclusive: "audio-only", pending: 0, lagSec: 0 };
		expect(held.state("A")).toEqual({ kind: "recording", audioOnly: true });
		expect(held.state("B")).toEqual({ kind: "next" });
		held.live = { exclusive: "by-hand", pending: 0, lagSec: 0 };
		expect(held.state("A")).toEqual({ kind: "yours" });
		held.live = null;
		held.inUse.add("B.md"); // Summarize by hand on that note
		expect(held.state("B")).toEqual({ kind: "yours" });
		held.inUse.clear();
		const release = held.chat.hold();
		expect(held.state("B")).toEqual({ kind: "yours" });
		expect(held.state("A")).toEqual({ kind: "next" });
		release();
		held.runner.dispose();
	});

	it("progress is passed on per whole percent", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		let report!: NonNullable<StepContext["progress"]>;
		const fill = deferred<GapFillResult | null>();
		rig.fill = async (_e, ctx) => {
			if (!ctx.progress) throw new Error("the fill was given nothing to report its progress with");
			report = ctx.progress;
			return fill.promise;
		};
		void rig.runner.run();
		await settle();
		const told = (): number => rig.emits;
		let before = told();
		report({ part: 1, parts: 2, doneSec: 0, totalSec: 600 });
		expect(told() - before).toBe(1); // the first word of it
		before = told();
		for (let sec = 1; sec <= 5; sec++) report({ part: 1, parts: 2, doneSec: sec, totalSec: 600 });
		expect(told() - before).toBe(0); // under one percent: nobody is told
		report({ part: 1, parts: 2, doneSec: 6, totalSec: 600 });
		expect(told() - before).toBe(1);
		expect(rig.state("A")).toEqual({ kind: "transcribing", progress: { part: 1, parts: 2, doneSec: 6, totalSec: 600 } });
		before = told();
		report({ part: 2, parts: 2, doneSec: 6, totalSec: 600 });
		expect(told() - before).toBe(1); // the next stretch
		// Never backwards within a stretch: one whose chunks were all judged silent is cut a second
		// time, and that pass counts from 0 again. The next stretch does start at 0.
		report({ part: 2, parts: 2, doneSec: 300, totalSec: 600 });
		before = told();
		report({ part: 2, parts: 2, doneSec: 20, totalSec: 600 });
		expect(told() - before).toBe(0);
		expect(rig.state("A")).toEqual({ kind: "transcribing", progress: { part: 2, parts: 2, doneSec: 300, totalSec: 600 } });
		rig.runner.dispose();
		fill.resolve(null);
	});

	it("the one line and the screen reader's text are the same before, during and after a chunk's wait for the live recording", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false };
		rig.lecture("Old", S, 1); // an older lecture that waits for 80%
		rig.lecture("B", T, 2);
		const chunks = [deferred<void>(), deferred<void>(), deferred<void>()];
		rig.whisper = (_e, i) => chunks[i]?.promise ?? Promise.resolve();
		rig.fill = rig.chunked(3);
		rig.live = { ...OPEN }; // another lecture is being recorded
		void rig.runner.run();
		await settle();
		const line = (): string => queueLine(rig.runner.snapshot(), tr);
		const spoken = (): string => queueLiveText(rig.runner.snapshot(), tr);
		const before = spoken();
		expect(before).toBe(`2 lectures waiting · transcribing B ${DATE}`);

		// A live chunk is cut while the background one is with Whisper: the next background chunk waits.
		rig.live = { exclusive: false, pending: 1, lagSec: 4 };
		chunks[0]?.resolve();
		await settle();
		expect(rig.whisperCalls).toBe(1);
		expect(rig.state("B")).toEqual({ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 30 }, waitingForLive: true });
		const during = line();
		expect(during).toBe(`2 lectures waiting · transcribing B ${DATE} (33%)`);
		expect(spoken()).toBe(before);

		// The live chunk is answered: the background chunk goes, and nothing on the line has changed.
		rig.live = { ...OPEN };
		await rig.tick();
		expect(rig.whisperCalls).toBe(2);
		expect(rig.state("B")).toEqual({ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 30 } });
		expect(line()).toBe(during);
		expect(spoken()).toBe(before);
		rig.runner.dispose();
	});

	it("a lecture that waits for a recording or a file to end says so; “the live transcript to keep up” is said only of a recording that is behind", () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.lecture("B", S, 2);
		// A recording is starting (its note is known, and is another one).
		rig.live = { exclusive: false, pending: 1, lagSec: 0, starting: true };
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		expect(rig.state("B")).toEqual({ kind: "next" });
		// A file is being transcribed.
		rig.live = { exclusive: false, pending: 40, lagSec: 800, backlog: true };
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		// A recording whose transcript is more than a minute behind: that is what the lectures wait for.
		rig.live = { exclusive: false, pending: 3, lagSec: 90 };
		expect(rig.state("A")).toEqual({ kind: "live-first" });
		expect(rig.state("B")).toEqual({ kind: "live-first" });
		rig.live = { ...OPEN };
		expect(rig.state("A")).toEqual({ kind: "next" });
		rig.runner.dispose();
	});

	it("a waiting lecture whose note is gone says so in its row while the battery keeps the list from taking it off", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.4, charging: false };
		rig.lecture("A", T, 1);
		rig.lecture("B", S, 2);
		rig.notes.delete("A.md"); // deleted by the user
		expect(await rig.runner.run()).toBe(0); // 40%: no lane takes it, so nothing takes it off the list
		expect(rig.state("A")).toEqual({ kind: "gone" });
		expect(rig.state("B")).toEqual({ kind: "battery", step: "summary", percent: 80 });
		expect(queueLine(rig.runner.snapshot(), tr)).toBe(`2 lectures waiting to be finished · A ${DATE}: its note is no longer where the lecture was recorded`);
		expect(rig.stored).toHaveLength(2);
		expect(rig.notices).toEqual([]);
		// Its turn comes: it leaves the list with the one notice, as before.
		rig.reading = { level: 0.6, charging: false };
		expect(await rig.runner.run()).toBe(0);
		expect(rig.stored).toMatchObject([{ course: "B" }]);
		expect(rig.notices).toHaveLength(1);
		expect(rig.notices[0]).toContain("is no longer where the lecture was recorded");
		expect(rig.notes.has("A.md")).toBe(false);
	});
});

describe("WaitingRunner: a recording is not put at risk by the decode of a waiting lecture", () => {
	/**
	 * A fill as main.ts runs it, in small: the recording's size is told before it is read, then
	 * one chunk is transcribed. A recording that could not be loaded leaves its line in the note
	 * (`noAudio`, as fillGaps counts it), which is a failed run unless the work was cancelled.
	 */
	const decoding = (rig: Rig, sizes: Record<string, number | undefined>, decoded: string[]) => {
		return async (entry: WaitingEntry, ctx: StepContext): Promise<GapFillResult | null> => {
			rig.fillCalls++;
			rig.steps.push(`fill ${entry.course}`);
			if (!ctx.decoding) throw new Error("the transcript fill was given nothing to decode with");
			try {
				await ctx.decoding(async () => {
					decoded.push(entry.course);
				}, sizes[entry.course]);
			} catch {
				return filled({ filled: 0, noAudio: 1 });
			}
			await ctx.turn?.();
			rig.whisperCalls++;
			rig.written.push(`${entry.course}: all`);
			return filled();
		};
	};

	it("while the user records, a whole lecture's recording is not read and decoded; a short one is; the long one is begun when the recording has ended", async () => {
		expect(LIVE_DECODE_MAX_BYTES).toBe(16 * 1024 * 1024);
		expect(SMALL).toBeLessThan(LIVE_DECODE_MAX_BYTES);
		expect(WHOLE_LECTURE).toBeGreaterThan(LIVE_DECODE_MAX_BYTES);
		const rig = new Rig();
		rig.lecture("A", T, 1); // an hour and a half, recorded on a low battery yesterday
		rig.lecture("B", T, 2); // three minutes
		const decoded: string[] = [];
		rig.fill = decoding(rig, { A: WHOLE_LECTURE, B: SMALL }, decoded);
		rig.live = { ...OPEN }; // another lecture is being recorded, and keeps up
		expect(await rig.runner.run()).toBe(1);
		expect(rig.steps).toEqual(["fill A", "fill B"]);
		expect(decoded).toEqual(["B"]); // A's file was never read
		expect(rig.entry("A")).toMatchObject({ owed: T, attempts: 0 }); // put off, not failed, and never counted
		expect(rig.logs).toEqual([]);
		expect(rig.notices).toEqual([`B ${DATE} is finished: the transcript was written from the recording.`]);
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		expect(rig.runner.lastRunCancelled).toBe(true);

		// Nothing begins it again while that recording runs: not the end of something else the user
		// did, not the battery, not a look by the clock, not "Catch up waiting lectures now".
		rig.runner.nudge();
		await rig.runner.idle();
		rig.runner.onBatteryChange();
		await rig.runner.idle();
		expect(await rig.runner.run()).toBe(0);
		expect(await rig.runner.run(true)).toBe(0);
		expect(rig.fillCalls).toBe(2);
		expect(decoded).toEqual(["B"]);

		// The recording has ended (the session says so): now it is read and decoded.
		rig.live = null;
		rig.runner.nudge();
		await rig.runner.idle();
		expect(decoded).toEqual(["B", "A"]);
		expect(rig.stored).toEqual([]);
	});

	it("a size that is not known counts as too large; a fill that reaches its recording while a recording is starting does not read it either", async () => {
		const decoded: string[] = [];
		const unknown = new Rig();
		unknown.lecture("A", T, 1);
		unknown.fill = decoding(unknown, {}, decoded);
		unknown.live = { ...OPEN };
		expect(await unknown.runner.run()).toBe(0);
		expect(decoded).toEqual([]);
		expect(unknown.entry("A")).toMatchObject({ owed: T, attempts: 0 });

		// Begun with nothing going on; Record is pressed before the fill gets to the file.
		const late = new Rig();
		late.lecture("B", T, 1);
		const reached = deferred<void>();
		const fill = decoding(late, { B: WHOLE_LECTURE }, decoded);
		late.fill = async (entry, ctx) => {
			await reached.promise;
			return fill(entry, ctx);
		};
		const running = late.runner.run();
		await settle();
		late.live = { exclusive: false, pending: 1, lagSec: 0, starting: true };
		late.runner.interrupt();
		reached.resolve();
		expect(await running).toBe(0);
		expect(decoded).toEqual([]);
		expect(late.entry("B")).toMatchObject({ owed: T, attempts: 0 });
		expect(late.logs).toEqual([]);
		late.live = null;
		expect(await late.runner.run()).toBe(1);
		expect(decoded).toEqual(["B"]);
	});

	it("a lecture an earlier run is still counted for (its decode never came back) is not begun beside a recording at all, however small", async () => {
		const rig = new Rig();
		rig.lecture("C", T, 1);
		rig.stored = rig.stored.map((e) => ({ ...e, attempts: 1 })); // what a window that died in the decode leaves in storage
		const decoded: string[] = [];
		rig.fill = decoding(rig, { C: SMALL }, decoded);
		rig.live = { ...OPEN };
		expect(await rig.runner.run()).toBe(0);
		expect(rig.fillCalls).toBe(0);
		expect(rig.state("C")).toEqual({ kind: "recording", audioOnly: false });
		expect(rig.entry("C")).toMatchObject({ attempts: 1 });
		// With no recording running it has its turn, as before.
		rig.live = null;
		expect(await rig.runner.run()).toBe(1);
		expect(decoded).toEqual(["C"]);
	});
});

describe("WaitingRunner: what the hard rule leaves open is bounded by what a background request takes", () => {
	it("a background request that took longer than 10 s is the last one sent beside a recording: the fill is put down, uncounted, until the recording has ended", async () => {
		expect(LIVE_WAIT_LIMIT_MS).toBe(10_000);
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.fill = rig.chunked(3);
		rig.live = { ...OPEN }; // nothing of the live recording is ever queued: the gate alone would let everything through
		// The first request takes exactly ten seconds, the second a little more.
		rig.whisper = async (_e, i) => {
			rig.clock += i === 0 ? LIVE_WAIT_LIMIT_MS : LIVE_WAIT_LIMIT_MS + 1;
		};
		expect(await rig.runner.run()).toBe(0);
		expect(rig.whisperCalls).toBe(2); // a live chunk waited more than ten seconds once, for the request that showed it
		expect(rig.written).toEqual(["A: 2 of 3"]);
		expect(rig.entry("A")).toMatchObject({ owed: T, attempts: 0 });
		expect(rig.logs).toEqual([]);
		expect(rig.notices).toEqual([]);
		expect(rig.runner.lastRunCancelled).toBe(true);
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.fillCalls).toBe(1);

		// With no recording running, how long a request takes delays nobody.
		rig.live = null;
		rig.whisper = async () => {
			rig.clock += 60_000;
		};
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.fillCalls).toBe(2);
		expect(rig.whisperCalls).toBe(5);
		expect(rig.stored).toEqual([]);
	});

	it("the bound is per recording, not per fill: when a lecture's only request was the slow one, that lecture is written and no other is begun beside the recording", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.lecture("B", T, 2);
		rig.fill = rig.chunked(1); // each lecture owes one chunk: there is no "next turn" of the same fill to judge it at
		rig.live = { ...OPEN };
		rig.whisper = async () => {
			rig.clock += LIVE_WAIT_LIMIT_MS + 1;
		};
		expect(await rig.runner.run()).toBe(1);
		expect(rig.whisperCalls).toBe(1); // a live chunk waited more than ten seconds once, not once per waiting lecture
		expect(rig.written).toEqual(["A: all"]);
		expect(rig.entry("A")).toBeUndefined();
		expect(rig.entry("B")).toMatchObject({ owed: T, attempts: 0 });
		expect(rig.state("B")).toEqual({ kind: "recording", audioOnly: false });
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.fillCalls).toBe(1);
		expect(rig.logs).toEqual([]);

		// The recording has ended: B is done, however slow.
		rig.live = null;
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.fillCalls).toBe(2);
		expect(rig.written).toEqual(["A: all", "B: all"]);
		expect(rig.stored).toEqual([]);
	});

	it("what was learned beside one recording does not hold the next: told that the recording ended while nothing may run, the list begins a transcript beside the following one", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.lecture("B", T, 2);
		rig.fill = rig.chunked(1);
		rig.live = { ...OPEN };
		rig.whisper = async () => {
			rig.clock += LIVE_WAIT_LIMIT_MS + 1;
		};
		expect(await rig.runner.run()).toBe(1);
		expect(rig.state("B")).toEqual({ kind: "recording", audioOnly: false });
		// The recording ends while nothing of the list may run (a cut-off recording has the journal):
		// the run that the nudge asks for does not get as far as picking a lecture.
		rig.live = null;
		rig.busy = true;
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.fillCalls).toBe(1);
		// The next recording, into another note, on a computer that now answers at once.
		rig.busy = false;
		rig.live = { ...OPEN };
		rig.whisper = async () => undefined;
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.written).toEqual(["A: all", "B: all"]);
	});

	it("a request that was long before the recording began puts nothing down: no live chunk waited behind it", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.fill = rig.chunked(2);
		// The first request takes a minute (a cold model, a suspended laptop), and Record is pressed while it is with Whisper.
		rig.whisper = async (_e, i) => {
			if (i !== 0) return;
			rig.clock += 60_000;
			rig.live = { ...OPEN };
		};
		expect(await rig.runner.run()).toBe(1);
		expect(rig.whisperCalls).toBe(2);
		expect(rig.written).toEqual(["A: all"]);
		expect(rig.runner.lastRunCancelled).toBe(false);
	});

	it("a start that takes longer than a minute does not use up the fill's patience", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		const chunk = deferred<void>();
		rig.whisper = (_e, i) => (i === 0 ? chunk.promise : Promise.resolve());
		rig.fill = rig.chunked(2);
		const running = rig.runner.run();
		await settle();
		// Record is pressed (into another note), and the start is slow: the model loads, a prompt stays open.
		rig.live = { exclusive: false, pending: 1, lagSec: 0, starting: true };
		rig.runner.interrupt();
		chunk.resolve();
		await settle();
		const minute = GATE_PATIENCE_MS / GATE_POLL_MS;
		await rig.tick(minute + 2); // longer than the patience
		expect(rig.working()).toEqual(["whisper:A:transcript"]);
		expect(rig.runner.lastRunCancelled).toBe(false);
		// The recording runs, and a live chunk is with Whisper for a little under a minute.
		rig.live = { exclusive: false, pending: 1, lagSec: 5 };
		await rig.tick(minute - 1);
		expect(rig.working()).toEqual(["whisper:A:transcript"]);
		rig.live = { ...OPEN };
		await rig.tick();
		expect(await running).toBe(1);
		expect(rig.whisperCalls).toBe(2);
		expect(rig.written).toEqual(["A: all"]);
	}, 20_000); // two minutes of looks, each a real turn of the event loop

	it("a fill put down for the live recording is taken again when the recording has ended, in the run that is still in progress", async () => {
		const rig = new Rig();
		rig.lecture("A", T, 1);
		rig.lecture("B", S, 2);
		rig.fill = rig.chunked(2);
		rig.live = { exclusive: false, pending: 1, lagSec: 0 }; // the live recording never leaves a turn
		const summary = deferred<boolean>();
		rig.summarize = async (e) => {
			rig.steps.push(`summary ${e.course}`);
			return summary.promise;
		};
		const running = rig.runner.run();
		await settle();
		expect(rig.working()).toEqual(["whisper:A:transcript", "chat:B:summary"]);
		await rig.tick(GATE_PATIENCE_MS / GATE_POLL_MS + 1);
		expect(rig.working()).toEqual(["chat:B:summary"]); // A was put down; B's long summary keeps the run going
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });

		// Stop: the session tells the list. The Whisper lane must not stand idle until that summary has ended.
		rig.live = null;
		rig.runner.nudge();
		await settle();
		expect(rig.fillCalls).toBe(2);
		expect(rig.written).toEqual(["A: all"]);
		expect(rig.entry("A")).toBeUndefined();
		expect(rig.working()).toEqual(["chat:B:summary"]);
		summary.resolve(true);
		expect(await running).toBe(2);
	});

	it("a step whose write was refused while a starting recording's note was not known is taken again once the note is known to be another one, also when the list was told before the step came back", async () => {
		const rig = new Rig();
		rig.lecture("A", { transcript: false, slides: true, summary: false }, 1);
		const ask = deferred<void>();
		const back = deferred<void>();
		let matched = 0;
		rig.slides = async (e, ctx) => {
			if (++matched === 1) {
				await ask.promise;
				const may = ctx.canWrite(); // asked while the note of the recording is not known: refused
				await back.promise; // and the step comes back only after the list was told that the recording runs
				if (!may) return;
			}
			if (!ctx.canWrite()) return;
			rig.written.push(`slides ${e.course}`);
		};
		const running = rig.runner.run();
		await settle();
		rig.pendingTarget = true;
		rig.live = { exclusive: false, pending: 1, lagSec: 0, starting: true };
		rig.runner.interrupt();
		ask.resolve();
		await settle();
		// The note is known, and it is another one; the recording runs. As session.start says it.
		rig.pendingTarget = false;
		rig.live = { ...OPEN };
		rig.runner.interrupt();
		rig.runner.nudge();
		back.resolve();
		expect(await running).toBe(1);
		expect(matched).toBe(2);
		expect(rig.written).toEqual(["slides A"]);
		expect(rig.stored).toEqual([]);
	});
});

describe("WaitingRunner: “now” stays “now” when the work has to wait for the user", () => {
	it("a forced run whose summary gives way to the user's chat request is taken up again as a forced run, and goes on to the next lecture", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false }; // by itself the list writes no summary under 80%
		rig.lecture("A", S, 1);
		rig.lecture("B", S, 2);
		let answer = deferred<boolean>();
		rig.summarize = async (e, ctx) => {
			rig.steps.push(`summary ${e.course}`);
			return untilAborted(answer.promise, ctx.signal);
		};
		const forced = rig.runner.run(true); // "Catch up waiting lectures now"
		await settle();
		expect(rig.working()).toEqual(["chat:A:summary"]);

		const release = rig.chat.hold(); // Catch me up, a translation, Summarize…
		expect(await forced).toBe(0);
		expect(rig.runner.isRunning).toBe(false);
		expect(rig.runner.lastRunCancelled).toBe(true);
		// While the user's request runs, nothing uses up what is owed: not a look by the clock, not
		// the battery, not the end of something else the user did.
		expect(await rig.runner.run()).toBe(0);
		rig.runner.onBatteryChange();
		await rig.runner.idle();
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.steps).toEqual(["summary A"]);
		expect(rig.runner.owesNow).toBe(true); // main.ts does not say "nothing more could be done" then
		// The rows say what will happen: these two wait for the user's request, not for the battery.
		expect(rig.state("A")).toEqual({ kind: "yours" });
		expect(rig.state("B")).toEqual({ kind: "yours" });
		// A lecture that comes onto the list meanwhile was not asked for: it keeps to the battery.
		rig.lecture("C", S, 3);
		expect(rig.state("C")).toEqual({ kind: "battery", step: "summary", percent: 80 });

		answer = deferred<boolean>();
		answer.resolve(true);
		release(); // the user's request has ended
		await settle();
		await rig.runner.idle();
		expect(rig.steps).toEqual(["summary A", "summary A", "summary B"]); // at 60%, because they were asked for now
		expect(rig.stored).toMatchObject([{ course: "C", owed: S, attempts: 0 }]);
		expect(rig.runner.owesNow).toBe(false);

		// What was asked for is done: the next look is an ordinary one again.
		rig.runner.nudge();
		await rig.runner.idle();
		expect(await rig.runner.run()).toBe(0);
		expect(rig.steps).not.toContain("summary C");
		expect(rig.state("C")).toEqual({ kind: "battery", step: "summary", percent: 80 });
	});

	it("a look by the clock that finds the user's work ended takes it up as well, without the list being told", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false };
		rig.lecture("A", S, 1);
		let answer = deferred<boolean>();
		rig.summarize = async (e, ctx) => {
			rig.steps.push(`summary ${e.course}`);
			return untilAborted(answer.promise, ctx.signal);
		};
		const forced = rig.runner.run(true);
		await settle();
		// Another lecture is recorded into the very note: the summary gives way, and the note is in use.
		rig.inUse.add("A.md");
		rig.live = { ...OPEN };
		rig.runner.interrupt();
		expect(await forced).toBe(0);
		expect(rig.state("A")).toEqual({ kind: "recording", audioOnly: false });
		answer = deferred<boolean>();
		answer.resolve(true);
		rig.inUse.clear();
		rig.live = null;
		expect(await rig.runner.run()).toBe(1); // the five-minute look, at 60%
		expect(rig.steps).toEqual(["summary A", "summary A"]);
		expect(rig.stored).toEqual([]);
	});

	it("also on the Whisper lane, and a lecture that failed in the forced run is not tried a second time by the run that takes it up", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.4, charging: false }; // by itself the list does nothing at 40%
		rig.lecture("A", S, 1);
		rig.lecture("B", T, 2);
		let summaries = 0;
		rig.summarize = async () => {
			summaries++;
			throw new Error("the chat model is not reachable");
		};
		const chunk = deferred<void>();
		rig.whisper = () => chunk.promise;
		rig.fill = rig.chunked(2);
		const forced = rig.runner.run(true);
		await settle();
		expect(summaries).toBe(1);
		expect(rig.entry("A")).toMatchObject({ attempts: 1 });
		expect(rig.working()).toEqual(["whisper:B:transcript"]);

		// "Transcribe the missing parts" by hand, on another note: it takes Whisper.
		rig.inUse.add("Other.md");
		rig.live = { exclusive: "by-hand", pending: 0, lagSec: 0 };
		rig.runner.interrupt();
		chunk.resolve();
		expect(await forced).toBe(0);
		expect(rig.written).toEqual(["B: 1 of 2"]);

		rig.inUse.clear();
		rig.live = null;
		rig.whisper = async () => undefined;
		rig.runner.nudge(); // the command has ended
		await rig.runner.idle();
		expect(rig.fillCalls).toBe(2); // at 40%: it is still the run the user asked for
		expect(rig.entry("B")).toBeUndefined();
		expect(summaries).toBe(1); // one command does not cost the failed lecture two of its three runs
		expect(rig.entry("A")).toMatchObject({ attempts: 1 });
	});

	it("an unload ends it: nothing is owed afterwards", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false };
		rig.lecture("A", S, 1);
		rig.summarize = (_e, ctx) => untilAborted(new Promise<boolean>(() => undefined), ctx.signal);
		const forced = rig.runner.run(true);
		await settle();
		const release = rig.chat.hold();
		expect(await forced).toBe(0);
		rig.runner.dispose();
		release();
		await settle();
		expect(rig.runner.isRunning).toBe(false);
		expect(rig.stored).toMatchObject([{ course: "A", owed: S, attempts: 0 }]);
	});

	it("asked for while nothing of the list may run (a recording, with “Catch up while recording” off): owed all the same, and done at 60% when the recording has ended", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false }; // by itself the list writes no summary under 80%
		rig.lecture("A", S, 1);
		rig.lecture("B", S, 2);
		rig.busy = true; // the user records, and the list waits for recordings
		expect(await rig.runner.run(true)).toBe(0); // "Catch up waiting lectures now"
		expect(rig.steps).toEqual([]);
		expect(rig.runner.owesNow).toBe(true); // main.ts does not say "nothing more could be done" then
		expect(rig.state("A")).toEqual({ kind: "yours" }); // not "waiting for the battery"
		expect(rig.state("B")).toEqual({ kind: "yours" });
		// A look by the clock and the battery during the recording use nothing up.
		expect(await rig.runner.run()).toBe(0);
		rig.runner.onBatteryChange();
		await rig.runner.idle();
		expect(rig.steps).toEqual([]);
		expect(rig.runner.owesNow).toBe(true);
		// A lecture that comes onto the list meanwhile was not asked for: it keeps to the battery.
		rig.lecture("C", S, 3);
		expect(rig.state("C")).toEqual({ kind: "battery", step: "summary", percent: 80 });

		rig.busy = false; // Stop
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.steps).toEqual(["summary A", "summary B"]); // at 60%, because they were asked for now
		expect(rig.runner.owesNow).toBe(false);
		expect(rig.stored).toMatchObject([{ course: "C", owed: S, attempts: 0 }]);
		expect(rig.state("C")).toEqual({ kind: "battery", step: "summary", percent: 80 });
	});

	it("an ordinary look while nothing may run owes nothing", async () => {
		const rig = new Rig();
		rig.reading = { level: 0.6, charging: false };
		rig.lecture("A", S, 1);
		rig.busy = true;
		expect(await rig.runner.run()).toBe(0);
		expect(rig.runner.owesNow).toBe(false);
		rig.busy = false;
		rig.runner.nudge();
		await rig.runner.idle();
		expect(rig.steps).toEqual([]);
		expect(rig.state("A")).toEqual({ kind: "battery", step: "summary", percent: 80 });
	});
});

describe("WaitingRunner: a summary that is in the note is not written a second time", () => {
	/** The summary step as the session runs it, in small: the summary is written, the list is told, then the flashcards are asked for. */
	const withFlashcards = (rig: Rig, calls: boolean[], flashcards: () => Promise<void>) => {
		return async (entry: WaitingEntry, ctx: StepContext): Promise<boolean> => {
			calls.push(ctx.extrasOnly === true);
			if (!ctx.extrasOnly) {
				rig.written.push(`summary ${entry.course}`);
				ctx.summaryWritten?.();
			}
			// As session.writeFlashcards: a flashcards request that is cancelled ends quietly.
			const cancelled = await untilAborted(flashcards(), ctx.signal).then(
				() => false,
				(err: unknown) => {
					if (!isAbortError(err)) throw err;
					return true;
				},
			);
			if (!cancelled && ctx.canWrite()) rig.written.push(`flashcards ${entry.course}`);
			return true;
		};
	};

	it("the user's chat request during the flashcards: the next run makes the flashcards only, however often that happens", async () => {
		const rig = new Rig();
		rig.lecture("A", S, 1);
		const calls: boolean[] = [];
		let cards = deferred<void>();
		rig.summarize = withFlashcards(rig, calls, () => cards.promise);
		const running = rig.runner.run();
		await settle();
		expect(rig.written).toEqual(["summary A"]);

		let release = rig.chat.hold(); // Catch me up, in the lecture being recorded
		expect(await running).toBe(0);
		expect(rig.entry("A")).toMatchObject({ owed: S, attempts: 0 });
		cards = deferred<void>();
		release();
		await settle();
		expect(calls).toEqual([false, true]); // taken again, and told that the summary is in the note

		release = rig.chat.hold(); // and once more, a few minutes later
		await rig.runner.idle();
		cards = deferred<void>();
		cards.resolve();
		release();
		await settle();
		await rig.runner.idle();
		expect(calls).toEqual([false, true, true]);
		expect(rig.written).toEqual(["summary A", "flashcards A"]); // the summary was written once
		expect(rig.stored).toEqual([]);
		expect(rig.notices).toEqual([`A ${DATE} is finished: the summary was written.`]);
		expect(rig.logs).toEqual([]);
	});

	it("cancelled before the summary was in the note, or with new work for the lecture since, the whole step is done again", async () => {
		// Cancelled while the summary itself was being written.
		const early = new Rig();
		early.lecture("A", S, 1);
		const seen: boolean[] = [];
		let answer = deferred<boolean>();
		early.summarize = async (_e, ctx) => {
			seen.push(ctx.extrasOnly === true);
			return untilAborted(answer.promise, ctx.signal);
		};
		void early.runner.run();
		await settle();
		const release = early.chat.hold();
		await early.runner.idle();
		answer = deferred<boolean>();
		answer.resolve(true);
		release();
		await settle();
		await early.runner.idle();
		expect(seen).toEqual([false, false]);
		expect(early.stored).toEqual([]);

		// A second recording into the note ended while the list waited to make the flashcards.
		const again = new Rig();
		again.lecture("B", S, 1);
		const calls: boolean[] = [];
		let cards = deferred<void>();
		again.summarize = withFlashcards(again, calls, () => cards.promise);
		void again.runner.run();
		await settle();
		const hold = again.chat.hold();
		await again.runner.idle();
		again.runner.add({ path: "B.md", course: "B", date: DATE, owed: S });
		cards = deferred<void>();
		cards.resolve();
		hold();
		await settle();
		await again.runner.idle();
		expect(calls).toEqual([false, false]);
		expect(again.written).toEqual(["summary B", "summary B", "flashcards B"]);

		// A note renamed in between keeps what is known about it.
		const moved = new Rig();
		moved.lecture("C", S, 1);
		const third: boolean[] = [];
		let more = deferred<void>();
		moved.summarize = withFlashcards(moved, third, () => more.promise);
		void moved.runner.run();
		await settle();
		const held = moved.chat.hold();
		await moved.runner.idle();
		moved.notes.delete("C.md");
		moved.notes.add("Renamed.md");
		moved.runner.rename("C.md", "Renamed.md");
		more = deferred<void>();
		more.resolve();
		held();
		await settle();
		await moved.runner.idle();
		expect(third).toEqual([false, true]);
		expect(moved.stored).toEqual([]);
	});
});
