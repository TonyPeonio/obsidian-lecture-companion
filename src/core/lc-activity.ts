// What this plugin is doing with the machine right now, for the public API's `activity()` and
// `onActivity()` (0.8.0): Local Vault Agent holds its own unattended model work back while the user
// records or has a request of theirs with the chat model here. Pure: the plugin gives it the
// session and the chat owner, and tells it when either has changed; nothing here polls.

import type { ChatOwner } from "./chat-owner";

export interface LcActivity {
	/** A live recording is running (also starting, paused, a file being transcribed or read for that, from the panel or the recording inbox, and finishing up after Stop). */
	recording: boolean;
	/** A chat-model request the user started in this plugin is running (summary, flashcards, review...). */
	summarizing: boolean;
	/** The waiting list (catch-up) has a chat-model request in flight. */
	background: boolean;
}

/** The part of the session `recording` is read from. */
export interface ActivitySession {
	isLive: boolean;
}

const IDLE: LcActivity = { recording: false, summarizing: false, background: false };

/**
 * What the plugin is doing, read from the live session and the chat owner as they stand now.
 * `readingFile`: a file is being downloaded, read or decoded to be transcribed (a link or an audio
 * file from the panel, a recording from the recording inbox), before the session transcribes it
 * (from then on the session is live): it counts as recording, so Local Vault Agent's jobs do not
 * start in the gap between the click and the transcription.
 */
export function readActivity(session: ActivitySession | undefined, chat: ChatOwner | undefined, readingFile = false): LcActivity {
	return {
		recording: session?.isLive === true || readingFile === true,
		summarizing: chat?.heldByUser === true,
		background: chat?.lentOut === true,
	};
}

/**
 * The panel's own files on their way to a transcription ("Transcribe a link": the download and the
 * decoding; the audio-file button: reading and decoding the file), from the click until the
 * session has transcribed them. While one is, `activity().recording` is true, as for a file from
 * the recording inbox. `onChange` is called when the first one begins and when the last one ends.
 */
export class FileReads {
	private count = 0;

	constructor(private onChange: () => void) {}

	get active(): boolean {
		return this.count > 0;
	}

	/** Runs `work` (the download, decoding and transcription of one file), counted as reading a file throughout, also when it fails. */
	async during<T>(work: () => Promise<T>): Promise<T> {
		this.count++;
		if (this.count === 1) this.notify();
		try {
			return await work();
		} finally {
			this.count--;
			if (this.count === 0) this.notify();
		}
	}

	private notify(): void {
		try {
			this.onChange();
		} catch {
			// Telling the API's subscribers must not break the transcription.
		}
	}
}

export function sameActivity(a: LcActivity, b: LcActivity): boolean {
	return a.recording === b.recording && a.summarizing === b.summarizing && a.background === b.background;
}

/**
 * Tells the subscribers when what `current()` returns has changed. `changed()` is called on every
 * state change of the session and the chat owner (many of which change nothing here: a progress
 * tick, a nested hold); subscribers are called only when one of the three values really changed.
 */
export class ActivityFeed {
	private last: LcActivity;
	private subscribers = new Set<() => void>();
	private disposed = false;

	constructor(private read: () => LcActivity) {
		this.last = this.safeRead();
	}

	/** A copy, so a caller cannot change what is compared next. After unload: idle, so a stale reference never reports work. */
	current(): LcActivity {
		if (this.disposed) return { ...IDLE };
		return { ...this.safeRead() };
	}

	/** Calls `cb` whenever `current()` would return something different. Returns the unsubscribe function (calling it twice is harmless). */
	subscribe(cb: () => void): () => void {
		if (this.disposed || typeof cb !== "function") return () => undefined;
		// Wrapped, so the same function subscribed twice is called twice and unsubscribed once each.
		const entry = (): void => cb();
		this.subscribers.add(entry);
		return () => {
			this.subscribers.delete(entry);
		};
	}

	/** Something may have changed: the subscribers are called when it did. A subscriber that throws keeps the others from nothing. */
	changed(): void {
		if (this.disposed) return;
		const now = this.safeRead();
		if (sameActivity(now, this.last)) return;
		this.last = now;
		for (const fn of [...this.subscribers]) {
			if (this.disposed) return;
			if (!this.subscribers.has(fn)) continue;
			try {
				fn();
			} catch {
				// Another plugin's callback must not break the recording, the summary or the other subscribers.
			}
		}
	}

	get size(): number {
		return this.subscribers.size;
	}

	/** The plugin is unloaded: every subscription is dropped, and nothing is called from here on. */
	dispose(): void {
		this.disposed = true;
		this.subscribers.clear();
	}

	private safeRead(): LcActivity {
		try {
			return this.read();
		} catch {
			return { ...IDLE };
		}
	}
}
