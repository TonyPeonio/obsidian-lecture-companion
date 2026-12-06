// Notes typed while a recording runs: which recording time a note gets, and the text of
// "Insert the current recording time". The line itself (`**[23:10]** ✏ …`) is in transcript.ts.
// Pure: the panel and the command give the recording time.

import { timeMarker } from "./transcript";

/**
 * After this many seconds of the recording without a keystroke, a draft that is typed on again
 * counts from there: a few words left in the box for ten minutes do not put the note ten minutes
 * back.
 */
export const DRAFT_IDLE_SEC = 60;

/**
 * The recording time a typed note is given: when the student began to type it, not when they
 * pressed Enter. The lecturer says something, the student starts typing, and Enter comes ten or
 * twenty seconds later; the time of the first keystroke is the one that plays the recording from
 * what the note is about. The clock starts with the first character typed into an empty box,
 * starts again when the box is emptied, and starts again when typing goes on after
 * `DRAFT_IDLE_SEC` without a keystroke.
 */
export class NoteDraft {
	private startedAt: number | null = null;
	private lastInputAt = 0;

	/** Every change of the box: what it holds now, and the recording time in seconds. */
	input(value: string, nowSec: number): void {
		if (!value.trim()) this.startedAt = null;
		else if (this.startedAt === null || nowSec - this.lastInputAt > DRAFT_IDLE_SEC || nowSec < this.startedAt) this.startedAt = nowSec;
		this.lastInputAt = nowSec;
	}

	/** Enter: the time for the note that is in the box, and the draft is over. */
	take(nowSec: number): number {
		const at = this.startedAt === null ? nowSec : Math.min(this.startedAt, nowSec);
		this.reset();
		return Math.max(0, at);
	}

	reset(): void {
		this.startedAt = null;
		this.lastInputAt = 0;
	}
}

/**
 * What "Insert the current recording time" writes at the cursor: `**[23:10]** `, the marker a
 * transcript paragraph starts with, so it is clickable like one and plays the recording from
 * there. null when no recording runs (recording or paused).
 */
export function recordingTimeInsert(status: string, recordedSec: number): string | null {
	if (status !== "recording" && status !== "paused") return null;
	return `${timeMarker(recordedSec)} `;
}
