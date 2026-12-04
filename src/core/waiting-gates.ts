// What the waiting list is told about the user's own work: whether anything of the list may run,
// which notes are in use, and what the live recording asks of Whisper. Pure, and the one place
// these four answers are worked out: the plugin gives it the real session, the journal and the
// settings, and the unit tests give it the same session with fakes around it.

import type { WhisperUse } from "./waiting-runner";

/** The part of the session these answers are read from. */
export interface GateSession {
	status: string;
	/** Recording, paused, starting, transcribing a file, finishing or matching slides. */
	isLive: boolean;
	/** The note of the recording or file transcription; not known yet while one is starting. */
	target?: { path: string };
	/** The note a summary the user started is being written into. */
	summaryTarget?: { path: string };
	/** Set while a recording keeps the audio and sends nothing to Whisper. */
	audioOnly: object | null;
	progress: { queued: number; busy: boolean };
	lagSec: number;
}

export interface GateEnv {
	session(): GateSession | undefined;
	/**
	 * The recording journal's slot holds a recording that is not this session's own: one that was
	 * cut off and has not been dealt with yet, or one an unload is still saving. It owns its note
	 * until then, and which note that is, is not looked at here: the whole list waits.
	 */
	journalTaken(): boolean;
	/** The notes "Transcribe the missing parts" is running on, started by the user and not ended yet. */
	manualFillPaths(): readonly string[];
	/** The setting "Catch up while recording". */
	catchUpWhileRecording(): boolean;
}

export interface WaitingGates {
	busy(): boolean;
	busyWith(path: string): boolean;
	targetPending(): boolean;
	live(): WhisperUse | null;
}

export function waitingGates(env: GateEnv): WaitingGates {
	const targetPending = (): boolean => {
		const s = env.session();
		return s !== undefined && s.status === "starting" && s.target === undefined;
	};
	return {
		// Nothing of the list runs: a cut-off recording has the journal, or a session is live and the
		// list was told to wait for recordings (the behaviour up to 0.5.1).
		busy: () => env.journalTaken() || (!env.catchUpWhileRecording() && env.session()?.isLive === true),
		// The user's own work may be using this note. Until a starting session's note is known, that
		// is every note. A summary the user started uses the note it is written into; a recording or
		// file transcription the note it goes into; a gap fill by hand its own note.
		busyWith: (path) => {
			if (env.journalTaken() || env.manualFillPaths().includes(path)) return true;
			if (targetPending()) return true;
			const s = env.session();
			if (!s || !(s.isLive || s.status === "summarizing")) return false;
			return (s.summaryTarget ?? s.target)?.path === path;
		},
		targetPending,
		live: () => {
			// A gap fill by hand has Whisper to itself: there is one, and it does one thing at a time.
			if (env.manualFillPaths().length > 0) return { exclusive: "by-hand", pending: 0, lagSec: 0 };
			const s = env.session();
			if (!s || !s.isLive) return null;
			// Nothing new is sent, and no transcript is begun, while a session starts: its note, whether
			// the battery holds its transcript, and whether it is a whole file are not known yet.
			if (s.status === "starting") return { exclusive: false, pending: 1, lagSec: 0, starting: true };
			// What holds the live transcript (the battery, also inside its two points of slack, or a
			// Whisper that did not start) holds the list's transcripts too.
			if ((s.status === "recording" || s.status === "paused") && s.audioOnly) return { exclusive: "audio-only", pending: 0, lagSec: 0 };
			const pending = s.progress.queued + (s.progress.busy ? 1 : 0);
			// Paused with nothing queued: no audio arrives, so what was collected for the chunk in
			// progress is not "behind". Paused with chunks still queued or with Whisper is another
			// matter: that backlog is real, and Whisper is working it off.
			// A file being transcribed is queued whole: "behind" is what is left of it.
			return { exclusive: false, pending, lagSec: s.status === "paused" && pending === 0 ? 0 : s.lagSec, ...(s.status === "transcribing" ? { backlog: true } : {}) };
		},
	};
}
