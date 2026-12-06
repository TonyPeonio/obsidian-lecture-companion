// What the panel says about the lectures that wait (core/waiting-view.ts), and what the list is
// told about the user's own work (core/waiting-gates.ts). Both pure: the words are checked against
// the English dictionary, the gates against a session that is only an object here.

import { describe, expect, it } from "vitest";
import { looksLikeError } from "../src/core/report";
import type { Owed } from "../src/core/waiting";
import { waitingGates, type GateSession } from "../src/core/waiting-gates";
import type { WaitingRow, WaitingRowState, WaitingSnapshot } from "../src/core/waiting-runner";
import { owedText, queueLine, queueLiveText, queueSignature, reconcileRows, rowKey, rowText, stateText, type RowHost, type Translate } from "../src/core/waiting-view";
import { EN } from "../src/i18n-en";
import { translate } from "../src/i18n";

const tr: Translate = (key, vars) => translate("en", key, vars);
const ALL: Owed = { transcript: true, slides: true, summary: true };
const SUMMARY: Owed = { transcript: false, slides: false, summary: true };
const LEVELS = { above: 50, atLeast: 80 };

const row = (course: string, state: WaitingRowState, owed: Owed = ALL, date = "2026-12-03"): WaitingRow => ({ path: `${course}.md`, label: `${course} ${date}`, owed, state });
const snap = (rows: WaitingRow[], levels: WaitingSnapshot["levels"] = LEVELS): WaitingSnapshot => ({ rows, levels });

const EVERY_STATE: WaitingRowState[] = [
	{ kind: "transcribing" },
	{ kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 735, totalSec: 2160 } },
	{ kind: "transcribing", progress: { part: 2, parts: 3, doneSec: 30, totalSec: 120 } },
	{ kind: "slides" },
	{ kind: "summarizing" },
	{ kind: "live-first" },
	{ kind: "battery", step: "transcript", percent: 50 },
	{ kind: "battery", step: "summary", percent: 80 },
	{ kind: "retry", inMs: 9 * 60_000 + 1 },
	{ kind: "recording", audioOnly: false },
	{ kind: "recording", audioOnly: true },
	{ kind: "yours" },
	{ kind: "next" },
	{ kind: "gone" },
	{ kind: "transcribing", waitingForLive: true },
];

describe("the panel's list of waiting lectures: the one line", () => {
	it("says nothing at all for an empty list", () => {
		expect(queueLine(snap([]), tr)).toBe("");
		expect(queueLine(snap([], null), tr)).toBe("");
		expect(queueLiveText(snap([]), tr)).toBe("");
		expect(queueSignature(snap([]))).toBe("");
	});

	it("with work in progress: how many wait, what is being transcribed and how far, what is being summarized", () => {
		const both = snap([
			row("Algorithms", { kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 735, totalSec: 2160 } }),
			row("Bioinformatics", { kind: "summarizing" }, SUMMARY, "2026-12-02"),
			row("Chemistry", { kind: "next" }),
		]);
		expect(queueLine(both, tr)).toBe("3 lectures waiting · transcribing Algorithms 2026-12-03 (34%) · summarizing Bioinformatics 2026-12-02");
		// Begun, nothing transcribed yet: no percent is made up.
		expect(queueLine(snap([row("Algorithms", { kind: "transcribing" })]), tr)).toBe("1 lecture waiting · transcribing Algorithms 2026-12-03");
		expect(queueLine(snap([row("Algorithms", { kind: "slides" })]), tr)).toBe("1 lecture waiting · matching slides for Algorithms 2026-12-03");
		// The percent is of the stretch that is being transcribed, and with several stretches the line
		// says which one: the percent starts again with each, and must not seem to run backwards.
		const part = (n: number, doneSec: number): WaitingSnapshot => snap([row("Algorithms", { kind: "transcribing", progress: { part: n, parts: 3, doneSec, totalSec: 120 } })]);
		expect(queueLine(part(2, 30), tr)).toBe("1 lecture waiting · transcribing Algorithms 2026-12-03 (part 2 of 3, 25%)");
		expect(queueLine(part(1, 118), tr)).toBe("1 lecture waiting · transcribing Algorithms 2026-12-03 (part 1 of 3, 98%)");
		expect(queueLine(part(2, 0), tr)).toBe("1 lecture waiting · transcribing Algorithms 2026-12-03 (part 2 of 3, 0%)");
		// The screen reader's text names neither the stretch nor the percent.
		expect(queueLiveText(part(1, 118), tr)).toBe(queueLiveText(part(2, 0), tr));
	});

	it("a chunk that waits a moment for the live recording changes neither the line nor what the screen reader is told", () => {
		const progress = { part: 1, parts: 1, doneSec: 735, totalSec: 2160 };
		const sending = snap([row("Bioinformatics", { kind: "transcribing", progress })]);
		const waiting = snap([row("Bioinformatics", { kind: "transcribing", progress, waitingForLive: true })]);
		expect(queueLine(waiting, tr)).toBe("1 lecture waiting · transcribing Bioinformatics 2026-12-03 (34%)");
		expect(queueLine(waiting, tr)).toBe(queueLine(sending, tr));
		expect(queueLiveText(waiting, tr)).toBe(queueLiveText(sending, tr));
		// Nor with an older lecture that waits for the battery beside it.
		const older = row("Algorithms", { kind: "battery", step: "summary", percent: 80 }, SUMMARY, "2026-12-01");
		expect(queueLine(snap([older, ...waiting.rows]), tr)).toBe(queueLine(snap([older, ...sending.rows]), tr));
		expect(queueLiveText(snap([older, ...waiting.rows]), tr)).toBe("2 lectures waiting · transcribing Bioinformatics 2026-12-03");
		// Before anything was transcribed, too.
		expect(queueLiveText(snap([row("Bioinformatics", { kind: "transcribing", waitingForLive: true })]), tr)).toBe(queueLiveText(sending, tr));
		// The unfolded row is where it is said.
		expect(stateText({ kind: "transcribing", progress, waitingForLive: true }, tr)).toBe("being transcribed, 12:15 of 36:00 (34%); the live recording goes first");
		expect(stateText({ kind: "transcribing", waitingForLive: true }, tr)).toBe("being transcribed; the live recording goes first");
		expect(stateText({ kind: "transcribing", progress, waitingForLive: true }, tr, true)).toBe("being transcribed");
	});

	it("with nothing in progress and lectures that wait for different things, the reason is given with the lecture it belongs to", () => {
		// The oldest is in its retry pause; the two behind it wait for the battery.
		const retry = snap([
			row("Algorithms", { kind: "retry", inMs: 9 * 60_000 + 1 }),
			row("Bioinformatics", { kind: "battery", step: "summary", percent: 80 }, SUMMARY),
			row("Chemistry", { kind: "battery", step: "summary", percent: 80 }, SUMMARY),
		]);
		expect(queueLine(retry, tr)).toBe("3 lectures waiting to be finished · Algorithms 2026-12-03: will be tried again in 10 min");
		expect(queueLiveText(retry, tr)).toBe("3 lectures waiting to be finished · Algorithms 2026-12-03: will be tried again later");
		// The oldest waits for the battery, the other for something else: not "2 lectures waiting for battery".
		const mixed = snap([row("Algorithms", { kind: "battery", step: "summary", percent: 80 }, SUMMARY), row("Bioinformatics", { kind: "yours" })]);
		expect(queueLine(mixed, tr)).toBe("2 lectures waiting to be finished · Algorithms 2026-12-03: waiting for the battery to be at 80% or more");
		// All for the same thing: said once, for all of them.
		const recording = snap([row("Algorithms", { kind: "recording", audioOnly: false }), row("Bioinformatics", { kind: "recording", audioOnly: false }, SUMMARY)]);
		expect(queueLine(recording, tr)).toBe("2 lectures waiting to be finished · waiting for your recording or transcription to end");
		const retries = snap([row("Algorithms", { kind: "retry", inMs: 9 * 60_000 }), row("Bioinformatics", { kind: "retry", inMs: 2 * 60_000 })]);
		// Each lecture has its own pause: what is said of all of them is when the next attempt is.
		expect(queueLine(retries, tr)).toBe("2 lectures waiting to be finished · will be tried again in 2 min");
		expect(queueLiveText(retries, tr)).toBe("2 lectures waiting to be finished · will be tried again later");
		const reversed = snap([row("Algorithms", { kind: "retry", inMs: 2 * 60_000 }), row("Bioinformatics", { kind: "retry", inMs: 9 * 60_000 })]);
		expect(queueLine(reversed, tr)).toBe("2 lectures waiting to be finished · will be tried again in 2 min");
		// The oldest simply has its turn next: nothing to name.
		expect(queueLine(snap([row("Algorithms", { kind: "next" }), row("Bioinformatics", { kind: "battery", step: "summary", percent: 80 }, SUMMARY)]), tr)).toBe("2 lectures waiting to be finished");
	});

	it("with nothing in progress it is the line the panel had before, where the battery is what the lectures wait for", () => {
		const waiting = snap([row("Algorithms", { kind: "battery", step: "transcript", percent: 50 }), row("Bioinformatics", { kind: "battery", step: "summary", percent: 80 }, SUMMARY)]);
		expect(queueLine(waiting, tr)).toBe("2 lectures waiting for battery (transcript above 50%, summary from 80%)");
		// Their turn has come, or no battery rule applies: the plain line.
		expect(queueLine(snap([row("Algorithms", { kind: "next" })], null), tr)).toBe("1 lecture waiting to be finished");
		// Anything else that holds the lecture that has waited longest is named.
		expect(queueLine(snap([row("Algorithms", { kind: "recording", audioOnly: false })]), tr)).toBe("1 lecture waiting to be finished · waiting for your recording or transcription to end");
		expect(queueLine(snap([row("Algorithms", { kind: "recording", audioOnly: true })]), tr)).toBe("1 lecture waiting to be finished · waiting while the recording is audio only");
		expect(queueLine(snap([row("Algorithms", { kind: "live-first" })]), tr)).toBe("1 lecture waiting to be finished · waiting for the live transcript to keep up");
		expect(queueLine(snap([row("Algorithms", { kind: "yours" })]), tr)).toBe("1 lecture waiting to be finished · waiting for what you started to finish");
		expect(queueLine(snap([row("Algorithms", { kind: "retry", inMs: 9 * 60_000 + 1 })]), tr)).toBe("1 lecture waiting to be finished · will be tried again in 10 min");
	});

	it("the text for the screen reader does not change while a percent or a number of minutes does", () => {
		const at = (doneSec: number): WaitingSnapshot => snap([row("Algorithms", { kind: "transcribing", progress: { part: 1, parts: 1, doneSec, totalSec: 2160 } }), row("Bioinformatics", { kind: "summarizing" }, SUMMARY)]);
		expect(queueLine(at(100), tr)).not.toBe(queueLine(at(900), tr));
		expect(queueLiveText(at(100), tr)).toBe(queueLiveText(at(900), tr));
		expect(queueLiveText(at(100), tr)).toBe("2 lectures waiting · transcribing Algorithms 2026-12-03 · summarizing Bioinformatics 2026-12-03");
		// From "nothing transcribed yet" to the first percent is no news either.
		expect(queueLiveText(snap([row("Algorithms", { kind: "transcribing" }), row("Bioinformatics", { kind: "summarizing" }, SUMMARY)]), tr)).toBe(queueLiveText(at(100), tr));
		const retry = (inMs: number): WaitingSnapshot => snap([row("Algorithms", { kind: "retry", inMs })]);
		expect(queueLine(retry(9 * 60_000), tr)).not.toBe(queueLine(retry(2 * 60_000), tr));
		expect(queueLiveText(retry(9 * 60_000), tr)).toBe(queueLiveText(retry(2 * 60_000), tr));
		expect(queueLiveText(retry(9 * 60_000), tr)).toBe("1 lecture waiting to be finished · will be tried again later");
		// What is news is said: another lecture is begun, or one is finished.
		expect(queueLiveText(snap([row("Bioinformatics", { kind: "summarizing" }, SUMMARY)]), tr)).not.toBe(queueLiveText(at(100), tr));
	});
});

describe("the panel's list of waiting lectures: the rows", () => {
	it("say what is still to do and the state in plain words", () => {
		expect(owedText(ALL, tr)).toBe("still to do: transcript, slides, summary");
		expect(owedText({ transcript: true, slides: false, summary: true }, tr)).toBe("still to do: transcript, summary");
		expect(owedText(SUMMARY, tr)).toBe("still to do: summary");
		expect(EVERY_STATE.map((state) => stateText(state, tr))).toEqual([
			"being transcribed",
			"being transcribed, 12:15 of 36:00 (34%)",
			"being transcribed, part 2 of 3: 0:30 of 2:00 (25%)",
			"slides are being matched",
			"being summarized",
			"waiting for the live transcript to keep up",
			"waiting for the battery to be above 50%",
			"waiting for the battery to be at 80% or more",
			"will be tried again in 10 min",
			"waiting for your recording or transcription to end",
			"waiting while the recording is audio only",
			"waiting for what you started to finish",
			"waiting for its turn",
			"its note is no longer where the lecture was recorded",
			"being transcribed; the live recording goes first",
		]);
		expect(stateText({ kind: "retry", inMs: 1 }, tr)).toBe("will be tried again in 1 min");
		expect(stateText({ kind: "retry", inMs: 0 }, tr)).toBe("will be tried again in 1 min"); // never "in 0 min"
		expect(rowText(row("Bio", { kind: "battery", step: "transcript", percent: 50 }, { transcript: true, slides: false, summary: true }, "2026-11-18"), tr)).toBe(
			"Bio 2026-11-18: still to do: transcript, summary; waiting for the battery to be above 50%",
		);
	});

	it("are built again only when the lectures change, not when what they say does", () => {
		const a = row("Algorithms", { kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 10, totalSec: 100 } });
		const b = row("Bioinformatics", { kind: "next" }, SUMMARY);
		const before = queueSignature(snap([a, b]));
		// A percent, a state, and what is owed: the same rows.
		expect(queueSignature(snap([{ ...a, state: { kind: "slides" }, owed: { transcript: false, slides: true, summary: true } }, { ...b, state: { kind: "summarizing" } }]))).toBe(before);
		// Another order, a lecture less, a renamed course, a moved note: other rows.
		expect(queueSignature(snap([b, a]))).not.toBe(before);
		expect(queueSignature(snap([a]))).not.toBe(before);
		expect(queueSignature(snap([{ ...a, label: "Algorithms and data structures 2026-12-03" }, b]))).not.toBe(before);
		expect(queueSignature(snap([{ ...a, path: "Moved/Algorithms.md" }, b]))).not.toBe(before);
		// Two date sections of one course note are two rows.
		expect(rowKey({ path: "course.md", parentHeading: "2026-12-01" })).not.toBe(rowKey({ path: "course.md", parentHeading: "2026-12-02" }));
		expect(rowKey({ path: "course.md" })).toBe(rowKey({ path: "course.md", parentHeading: undefined }));
	});

	it("a row keeps its element for as long as its lecture is on the list, so a focused button keeps the focus when another lecture is finished or added", () => {
		interface El {
			key: string;
			id: number;
		}
		let made = 0;
		const calls: string[] = [];
		const dom: El[] = [];
		const host: RowHost<El> = {
			rows: () => [...dom],
			keyOf: (el) => el.key,
			create: (r) => ({ key: rowKey(r), id: ++made }),
			place: (el, before) => {
				calls.push(`place ${el.key.split(".")[0]}`);
				const from = dom.indexOf(el);
				if (from >= 0) dom.splice(from, 1);
				dom.splice(before ? dom.indexOf(before) : dom.length, 0, el);
			},
			remove: (el) => {
				calls.push(`remove ${el.key.split(".")[0]}`);
				dom.splice(dom.indexOf(el), 1);
			},
		};
		const a = row("Algorithms", { kind: "transcribing" });
		const b = row("Bioinformatics", { kind: "next" }, SUMMARY);
		const c = row("Chemistry", { kind: "next" });
		expect(reconcileRows(host, [a, b]).map((el) => el.id)).toEqual([1, 2]);
		const elementOfB = dom[1];
		calls.length = 0;

		// A is finished while the focus is on B's button: B's element is the same one, and it was not touched.
		expect(reconcileRows(host, [b])).toEqual([elementOfB]);
		expect(dom[0]).toBe(elementOfB);
		expect(calls).toEqual(["remove Algorithms"]);
		calls.length = 0;

		// A recording ends and adds a lecture; a course is renamed (the label is not part of the key): B stays as it is.
		expect(reconcileRows(host, [{ ...b, label: "Bio 2026-12-03", state: { kind: "summarizing" } }, c])[0]).toBe(elementOfB);
		expect(calls).toEqual(["place Chemistry"]);
		expect(dom.map((el) => el.id)).toEqual([2, 3]);
		calls.length = 0;

		// Nothing changed: nothing is touched.
		reconcileRows(host, [b, c]);
		expect(calls).toEqual([]);

		// Another order (it follows the snapshot), and a lecture put before the others.
		expect(reconcileRows(host, [a, c, b]).map((el) => el.key)).toEqual([rowKey(a), rowKey(c), rowKey(b)]);
		expect(dom.map((el) => el.key)).toEqual([rowKey(a), rowKey(c), rowKey(b)]);
		expect(dom.find((el) => el.key === rowKey(b))).toBe(elementOfB);
		// The whole list goes.
		expect(reconcileRows(host, [])).toEqual([]);
		expect(dom).toEqual([]);
		// Two elements for one lecture (it should not happen): one is kept.
		dom.push({ key: rowKey(a), id: 90 }, { key: rowKey(a), id: 91 });
		expect(reconcileRows(host, [a]).map((el) => el.id)).toEqual([90]);
	});

	it("none of the texts reads as a failure", () => {
		const said: string[] = [];
		for (const state of EVERY_STATE) {
			said.push(stateText(state, tr), stateText(state, tr, true), rowText(row("Bio", state), tr), queueLine(snap([row("Bio", state)]), tr), queueLiveText(snap([row("Bio", state)]), tr), queueLine(snap([row("Bio", state)], null), tr));
		}
		said.push(owedText(ALL, tr), EN["panel.queueLabel"], tr("panel.queueOpenNote", { lecture: "Bio 2026-11-18" }), EN["panel.rowRetryLater"], EN["cmd.showWaiting"], tr("notice.catchingUp", { lectures: "2 lectures" }));
		said.push(tr("notice.waitingNoteGone", { lecture: "Bio 2026-11-18" }), queueLine(snap([row("Bio", { kind: "gone" }), row("Chem", { kind: "next" })]), tr));
		for (const text of said) {
			expect(text).not.toBe("");
			expect(text, text).not.toMatch(/\{\w+\}/); // every placeholder was filled
			expect(looksLikeError(text), text).toBe(false);
		}
	});
});

describe("what the waiting list is told about the user's own work", () => {
	const session = (over: Partial<GateSession>): GateSession => ({ status: "idle", isLive: false, audioOnly: null, progress: { queued: 0, busy: false }, lagSec: 0, ...over });
	const world = (over: { session?: GateSession; journalTaken?: boolean; fills?: string[]; catchUp?: boolean; chatHeld?: boolean } = {}) =>
		waitingGates({
			session: () => over.session,
			journalTaken: () => over.journalTaken ?? false,
			manualFillPaths: () => over.fills ?? [],
			catchUpWhileRecording: () => over.catchUp ?? true,
			...(over.chatHeld === undefined ? {} : { chatHeldByUser: () => over.chatHeld === true }),
		});
	const recording = session({ status: "recording", isLive: true, target: { path: "today.md" }, progress: { queued: 1, busy: true }, lagSec: 12 });

	it("with nothing going on, everything may run", () => {
		for (const gates of [world(), world({ session: session({}) }), world({ session: session({ status: "done", target: { path: "today.md" } }) })]) {
			expect(gates.busy()).toBe(false);
			expect(gates.busyWith("today.md")).toBe(false);
			expect(gates.targetPending()).toBe(false);
			expect(gates.live()).toBeNull();
		}
	});

	it("a recording uses its own note and says what it asks of Whisper; the list as a whole waits only with the setting off", () => {
		const on = world({ session: recording });
		expect(on.busy()).toBe(false);
		expect(on.busyWith("today.md")).toBe(true);
		expect(on.busyWith("old.md")).toBe(false);
		expect(on.live()).toEqual({ exclusive: false, pending: 2, lagSec: 12 }); // one queued, one with Whisper
		const off = world({ session: recording, catchUp: false });
		expect(off.busy()).toBe(true);
		expect(off.busyWith("old.md")).toBe(false); // which note is in use does not depend on the setting
		// The setting holds the list for a recording, not for a summary the user started.
		expect(world({ session: session({ status: "summarizing", summaryTarget: { path: "today.md" } }), catchUp: false }).busy()).toBe(false);
	});

	it("while a session starts and its note is not known, every note is in use, nothing new is sent and no transcript is begun", () => {
		const pending = world({ session: session({ status: "starting", isLive: true }) });
		expect(pending.targetPending()).toBe(true);
		expect(pending.busyWith("anything.md")).toBe(true);
		expect(pending.live()).toEqual({ exclusive: false, pending: 1, lagSec: 0, starting: true });
		const known = world({ session: session({ status: "starting", isLive: true, target: { path: "today.md" } }) });
		expect(known.targetPending()).toBe(false);
		expect(known.busyWith("old.md")).toBe(false);
		expect(known.busyWith("today.md")).toBe(true);
		expect(known.live()).toEqual({ exclusive: false, pending: 1, lagSec: 0, starting: true });
	});

	it("an audio-only recording holds Whisper; a paused one is not behind; a file is a backlog", () => {
		expect(world({ session: { ...recording, audioOnly: { reason: "battery" } } }).live()).toEqual({ exclusive: "audio-only", pending: 0, lagSec: 0 });
		expect(world({ session: { ...recording, status: "paused", audioOnly: { reason: "whisper" } } }).live()).toEqual({ exclusive: "audio-only", pending: 0, lagSec: 0 });
		expect(world({ session: { ...recording, status: "paused", progress: { queued: 0, busy: false }, lagSec: 17 } }).live()).toEqual({ exclusive: false, pending: 0, lagSec: 0 });
		// Paused with a backlog (the break after a slow stretch): that is behind, and Whisper is working it off.
		expect(world({ session: { ...recording, status: "paused", progress: { queued: 4, busy: true }, lagSec: 90 } }).live()).toEqual({ exclusive: false, pending: 5, lagSec: 90 });
		expect(world({ session: { ...recording, status: "paused", progress: { queued: 0, busy: true }, lagSec: 25 } }).live()).toEqual({ exclusive: false, pending: 1, lagSec: 25 });
		expect(world({ session: session({ status: "transcribing", isLive: true, target: { path: "file.md" }, progress: { queued: 40, busy: true }, lagSec: 800 }) }).live()).toEqual({ exclusive: false, pending: 41, lagSec: 800, backlog: true });
		// Stop: the last chunks are still being transcribed.
		expect(world({ session: { ...recording, status: "finishing", progress: { queued: 0, busy: true }, lagSec: 4 } }).live()).toEqual({ exclusive: false, pending: 1, lagSec: 4 });
	});

	it("a summary the user started uses the note it is written into, which need not be the session's", () => {
		const gates = world({ session: session({ status: "summarizing", target: { path: "today.md" }, summaryTarget: { path: "other.md" } }) });
		expect(gates.busyWith("other.md")).toBe(true);
		expect(gates.busyWith("today.md")).toBe(false);
		expect(gates.live()).toBeNull(); // a summary asks nothing of Whisper
		expect(gates.busy()).toBe(false);
	});

	it("a gap fill by hand has Whisper to itself and its own note; a cut-off recording that still has the journal holds everything", () => {
		const fill = world({ fills: ["filled.md"] });
		expect(fill.live()).toEqual({ exclusive: "by-hand", pending: 0, lagSec: 0 });
		expect(fill.busyWith("filled.md")).toBe(true);
		expect(fill.busyWith("old.md")).toBe(false);
		expect(fill.busy()).toBe(false);
		// Also beside a recording: the fill's claim on Whisper is the stronger one.
		expect(world({ session: recording, fills: ["filled.md"] }).live()).toEqual({ exclusive: "by-hand", pending: 0, lagSec: 0 });
		const journal = world({ journalTaken: true });
		expect(journal.busy()).toBe(true);
		expect(journal.busyWith("any.md")).toBe(true);
	});

	// 0.7.0: the recording inbox asks this before it offers a recording and before it starts one.
	it("says whether any work of the user's own runs: everything the list gives way to, and nothing of the list's", () => {
		for (const gates of [world(), world({ session: session({}) }), world({ session: session({ status: "done", target: { path: "today.md" } }) }), world({ session: session({ status: "error" }) }), world({ chatHeld: false })]) {
			expect(gates.userWork()).toBe(false);
		}
		// A recording, also while it starts, is paused, is audio only or is finishing, and a file being transcribed.
		for (const status of ["starting", "recording", "paused", "transcribing", "finishing", "matching"]) {
			expect(world({ session: session({ status, isLive: true }) }).userWork(), status).toBe(true);
		}
		expect(world({ session: { ...recording, audioOnly: { reason: "battery" } } }).userWork()).toBe(true);
		// Whatever "Catch up while recording" says: the setting is about the list, not about the user's work.
		expect(world({ session: recording, catchUp: false }).userWork()).toBe(true);
		// A summary of the user's (also of another note), a gap fill by hand, a request of theirs to the chat model.
		expect(world({ session: session({ status: "summarizing", summaryTarget: { path: "other.md" } }) }).userWork()).toBe(true);
		expect(world({ fills: ["filled.md"] }).userWork()).toBe(true);
		expect(world({ chatHeld: true }).userWork()).toBe(true);
		// A cut-off recording that still has the journal's slot.
		expect(world({ journalTaken: true }).userWork()).toBe(true);
	});

	it("counts an import of notes that is running as the user's work (it may end in a summary)", () => {
		const gates = (importRunning: boolean) =>
			waitingGates({ session: () => session({}), journalTaken: () => false, manualFillPaths: () => [], catchUpWhileRecording: () => true, importRunning: () => importRunning });
		expect(gates(false).userWork()).toBe(false);
		expect(gates(true).userWork()).toBe(true);
		// The list itself is not held back by it: the import's summary takes the chat model when it starts.
		expect(gates(true).busy()).toBe(false);
	});
});

// 0.8.0 (round 3) on 0.7.0's panel: the row of a summary that waits for Local Vault Agent's chat,
// in the same line and rows as everything else (the typed-note box is not part of the list).
describe("the panel's list of waiting lectures: a summary that waits for Local Vault Agent", () => {
	it("says so in its row, and in the one line when nothing else is in progress", () => {
		const agent: WaitingRowState = { kind: "agent" };
		expect(stateText(agent, tr)).toBe("waiting for Local Vault Agent");
		expect(stateText(agent, tr, true)).toBe("waiting for Local Vault Agent");
		expect(rowText(row("Bio", agent, SUMMARY), tr)).toBe("Bio 2026-12-03: still to do: summary; waiting for Local Vault Agent");
		expect(queueLine(snap([row("Bio", agent, SUMMARY)]), tr)).toBe("1 lecture waiting to be finished · waiting for Local Vault Agent");
	});

	it("beside a transcript of the list in progress: the line names the work, the row still says why the summary waits", () => {
		const rows = [row("Algo", { kind: "transcribing", progress: { part: 1, parts: 1, doneSec: 60, totalSec: 120 } }), row("Bio", { kind: "agent" }, SUMMARY, "2026-12-02")];
		expect(queueLine(snap(rows), tr)).toBe("2 lectures waiting · transcribing Algo 2026-12-03 (50%)");
		expect(rowText(rows[1] as WaitingRow, tr)).toBe("Bio 2026-12-02: still to do: summary; waiting for Local Vault Agent");
	});

	it("beside lectures that wait for something else, the reason is given with its lecture, and none reads as a failure", () => {
		const rows = [row("Bio", { kind: "agent" }, SUMMARY, "2026-12-01"), row("Chem", { kind: "battery", step: "summary", percent: 80 }, SUMMARY)];
		const line = queueLine(snap(rows), tr);
		expect(line).toContain("Bio 2026-12-01");
		expect(line).toContain("waiting for Local Vault Agent");
		for (const text of [line, queueLiveText(snap(rows), tr), ...rows.map((r) => rowText(r, tr))]) expect(looksLikeError(text), text).toBe(false);
	});
});
