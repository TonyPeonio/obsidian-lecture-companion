// The words of the panel's list of waiting lectures: one quiet line, and one row per lecture when
// it is unfolded. Pure: the snapshot comes from the runner, the translation function is injected
// (`t` in the panel, the English dictionary in the tests), and nothing here touches the page.

import type { Messages } from "../i18n-en";
import { formatTimestamp } from "./notes";
import { lectureCount, type Owed } from "./waiting";
import { percentOf, type WaitingRow, type WaitingRowState, type WaitingSnapshot } from "./waiting-runner";

export type Translate = (key: keyof Messages, vars?: Record<string, string | number>) => string;

/**
 * The one line. "" for an empty list (the panel then shows nothing at all). With work in
 * progress: "2 lectures waiting · transcribing Algorithms 2026-12-03 (34%) · summarizing
 * Bioinformatics 2026-12-02"; a transcript with several stretches to fill names the stretch
 * ("part 2 of 3, 25%"), because the percent is of that stretch and starts again with the next.
 * A chunk that waits for the live recording at this moment does not change the line: that comes
 * and goes with every live chunk. With nothing in progress: where the battery is what every
 * lecture waits for, the line the panel had before 0.6.0. Otherwise what the lecture that has
 * waited longest waits for, and that lecture is named unless all of them wait for the same thing,
 * so that one lecture's reason is not read as the reason of all. Where all of them are in their
 * retry pause, the minutes are those of the lecture that is tried soonest (each has its own pause).
 * `steady`: for the screen reader, without the figures that change by themselves (a percent, a
 * stretch, a number of minutes), so that it is not read out again each time they tick.
 */
export function queueLine(snapshot: WaitingSnapshot, tr: Translate, steady = false): string {
	const rows = snapshot.rows;
	if (rows.length === 0) return "";
	const lectures = lectureCount(rows.length);
	const working: string[] = [];
	for (const row of rows) {
		const state = row.state;
		if (state.kind === "transcribing") {
			const p = state.progress;
			if (!p || steady) working.push(tr("panel.queueTranscribing", { lecture: row.label }));
			else if (p.parts > 1) working.push(tr("panel.queueTranscribingPart", { lecture: row.label, part: p.part, parts: p.parts, percent: percentOf(p) }));
			else working.push(tr("panel.queueTranscribingPercent", { lecture: row.label, percent: percentOf(p) }));
		} else if (state.kind === "slides") working.push(tr("panel.queueSlides", { lecture: row.label }));
		else if (state.kind === "summarizing") working.push(tr("panel.queueSummarizing", { lecture: row.label }));
	}
	if (working.length > 0) return [tr("panel.queueCount", { lectures }), ...working].join(" · ");
	if (snapshot.levels && rows.every((row) => row.state.kind === "battery")) return tr("panel.waitingBattery", { lectures, above: snapshot.levels.above, atLeast: snapshot.levels.atLeast });
	const base = tr("panel.waiting", { lectures });
	const first = rows[0];
	if (!first || first.state.kind === "next") return base;
	const same = stateText(first.state, tr, true);
	const shared = rows.every((row) => stateText(row.state, tr, true) === same);
	// Every lecture in its retry pause: each has its own, so the figure said of all of them is the
	// soonest one (when the next attempt is), not the oldest lecture's.
	const soonest = shared && first.state.kind === "retry" ? Math.min(...rows.map((row) => (row.state.kind === "retry" ? row.state.inMs : Infinity))) : null;
	const reason = stateText(soonest === null ? first.state : { kind: "retry", inMs: soonest }, tr, steady);
	return `${base} · ${shared ? reason : tr("panel.queueReasonOf", { lecture: first.label, reason })}`;
}

/** The line as the screen reader is given it: the same sentence, without a percent or a number of minutes. */
export function queueLiveText(snapshot: WaitingSnapshot, tr: Translate): string {
	return queueLine(snapshot, tr, true);
}

/** "still to do: transcript, slides, summary". */
export function owedText(owed: Owed, tr: Translate): string {
	const steps = [owed.transcript ? tr("panel.stepTranscript") : "", owed.slides ? tr("panel.stepSlides") : "", owed.summary ? tr("panel.stepSummary") : ""].filter(Boolean);
	return tr("panel.queueOwed", { steps: steps.join(", ") });
}

/** What is being done for a lecture, or why it waits, in plain words. */
export function stateText(state: WaitingRowState, tr: Translate, steady = false): string {
	switch (state.kind) {
		case "transcribing": {
			const p = state.progress;
			if (steady) return tr("panel.rowTranscribing");
			const vars = p ? { part: p.part, parts: p.parts, done: formatTimestamp(p.doneSec), total: formatTimestamp(p.totalSec), percent: percentOf(p) } : null;
			const text = !vars ? tr("panel.rowTranscribing") : vars.parts > 1 ? tr("panel.rowTranscribingPart", vars) : tr("panel.rowTranscribingProgress", vars);
			// Said in the row only: its next chunk waits for a chunk of the live recording right now.
			return state.waitingForLive ? tr("panel.rowWaitingForLive", { state: text }) : text;
		}
		case "slides":
			return tr("panel.rowSlides");
		case "summarizing":
			return tr("panel.rowSummarizing");
		case "live-first":
			return tr("panel.rowLiveFirst");
		case "gone":
			return tr("panel.rowGone");
		case "battery":
			return state.step === "transcript" ? tr("panel.rowBatteryTranscript", { percent: state.percent }) : tr("panel.rowBatterySummary", { percent: state.percent });
		case "retry":
			return steady ? tr("panel.rowRetryLater") : tr("panel.rowRetry", { minutes: Math.max(1, Math.ceil(state.inMs / 60_000)) });
		case "service":
			return tr(state.service === "speech" ? "panel.rowNeedsSpeech" : "panel.rowNeedsChat");
		case "recording":
			return state.audioOnly ? tr("panel.rowRecordingAudioOnly") : tr("panel.rowRecording");
		case "yours":
			return tr("panel.rowYours");
		case "agent":
			return tr("panel.rowAgent");
		default:
			return tr("panel.rowNext");
	}
}

/** One row as one sentence: "Bio 2026-11-18: still to do: transcript, summary; waiting for the battery to be above 50%". */
export function rowText(row: WaitingRow, tr: Translate): string {
	return `${row.label}: ${owedText(row.owed, tr)}; ${stateText(row.state, tr)}`;
}

/** The key of a row: its note and the heading in it. */
export function rowKey(row: { path: string; parentHeading?: string }): string {
	return `${row.path}\n${row.parentHeading ?? ""}`;
}

/**
 * Which rows there are, in which order and under which names. The panel touches its row elements
 * only when this changes (`reconcileRows`); what a row says is updated in place, so the list stays
 * unfolded and the keyboard focus stays where it is while a percent ticks.
 */
export function queueSignature(snapshot: WaitingSnapshot): string {
	return snapshot.rows.map((row) => `${rowKey(row)}\n${row.label}`).join("\n\n");
}

/** The panel's list element, as far as `reconcileRows` needs it: the page in the panel, an array in the tests. */
export interface RowHost<E> {
	/** The row elements as they stand now, in order. */
	rows(): E[];
	/** The key (`rowKey`) of the lecture an element was made for. */
	keyOf(el: E): string;
	/** A new element for a lecture, not placed yet. */
	create(row: WaitingRow): E;
	/** Puts an element before another one (null: at the end). Also moves one that is already in the list. */
	place(el: E, before: E | null): void;
	remove(el: E): void;
}

/**
 * Brings the row elements in line with the lectures on the list without making again what is
 * already there. The element of a lecture that is still on the list is kept, and not moved while
 * the order of the lectures that stay is the same, so a button in it that has the keyboard focus
 * keeps it when another lecture is finished, added or renamed. Elements of lectures that have
 * left are removed. Returns the elements in the order of the rows.
 */
export function reconcileRows<E>(host: RowHost<E>, rows: readonly WaitingRow[]): E[] {
	const wanted = new Set(rows.map((row) => rowKey(row)));
	const kept = new Map<string, E>();
	for (const el of host.rows()) {
		const key = host.keyOf(el);
		if (!wanted.has(key) || kept.has(key)) host.remove(el);
		else kept.set(key, el);
	}
	const order = host.rows();
	rows.forEach((row, index) => {
		let el = kept.get(rowKey(row));
		if (el !== undefined && order[index] === el) return;
		if (el === undefined) el = host.create(row);
		else order.splice(order.indexOf(el), 1);
		host.place(el, order[index] ?? null);
		order.splice(index, 0, el);
	});
	return order;
}
