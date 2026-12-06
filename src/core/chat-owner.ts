// Who may ask the chat model right now. There is one chat server (one Ollama), and this plugin
// sends it one request at a time on behalf of the waiting list: the list borrows the model, and
// whatever the user starts (Summarize, Catch me up, flashcards, a translation, the summary after
// Stop) takes it back at once. Pure: no timers, no requests. One object instead of flags spread
// over the session and the list, so "who has the model" has one answer.
//
// What this does and does not promise. The list never starts a request while the user holds the
// model, and never has two of its own. It does not promise that the server has one request at a
// time: the user's requests are not queued behind each other, a request that was called back is
// a connection being closed (the server stops when it notices), and where the request cannot be
// cancelled at all (Obsidian's own request, used when fetch is blocked) the list's request goes
// on inside the server while the user's is sent. That overlap on a rare transport is accepted as
// it is (0.6.0, stated under Limits): the user's request does not wait for it. The public API hands out the server's URL and
// model only (`ollama()`), so what another plugin sends there is not seen here either.

import type { ChatClient } from "./ollama";

export class ChatOwner {
	private holds = 0;
	private lent = false;
	/** Calls back what was lent; cleared once it was used, so a loan is recalled once. */
	private recall: (() => void) | null = null;
	private freeListeners = new Set<() => void>();
	private changeListeners = new Set<() => void>();

	/**
	 * The user's own work takes the model, at once: it never waits and is never refused. What was
	 * lent to the waiting list is called back (synchronously, before this returns, so the user's
	 * request goes out after the background one was told to stop; whether the server has stopped
	 * working on it by then is not known here, and on a transport that cannot cancel it has not).
	 * Returns the function that gives
	 * the model up again; calling it twice counts once. Holds nest: an operation of several
	 * requests holds for its whole length, and each request inside holds again.
	 */
	hold(): () => void {
		this.holds++;
		const recall = this.recall;
		this.recall = null;
		if (recall) {
			try {
				recall();
			} catch {
				// A borrower that cannot be called back must not keep the user's request from going out.
			}
		}
		if (this.holds === 1) this.changed();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.holds--;
			if (this.holds !== 0) return;
			this.changed();
			for (const fn of [...this.freeListeners]) fn();
		};
	}

	/**
	 * The waiting list asks for the model. Null while the user holds it, or while it is lent
	 * already (one background request at a time). Otherwise the function that gives it back;
	 * `recall` is called if the user takes the model before that.
	 */
	lend(recall: () => void): (() => void) | null {
		if (this.holds > 0 || this.lent) return null;
		this.lent = true;
		this.recall = recall;
		this.changed();
		let returned = false;
		return () => {
			if (returned) return;
			returned = true;
			this.lent = false;
			this.recall = null;
			this.changed();
		};
	}

	get heldByUser(): boolean {
		return this.holds > 0;
	}

	get lentOut(): boolean {
		return this.lent;
	}

	/** Calls `fn` when the user's last hold is released (not between nested ones). Returns the function that stops it. */
	onFree(fn: () => void): () => void {
		this.freeListeners.add(fn);
		return () => this.freeListeners.delete(fn);
	}

	/**
	 * Calls `fn` whenever `heldByUser` or `lentOut` changes (for the public API's `onActivity`).
	 * Returns the function that stops it. A listener that throws keeps nothing from going on.
	 */
	onChange(fn: () => void): () => void {
		this.changeListeners.add(fn);
		return () => this.changeListeners.delete(fn);
	}

	private changed(): void {
		for (const fn of [...this.changeListeners]) {
			try {
				fn();
			} catch {
				// Whoever listens must not keep the user's request (or the list's) from going out.
			}
		}
	}

	/**
	 * The chat client for everything the user starts: every `chat` holds the model for exactly as
	 * long as it runs, also when it throws. The other calls ask nothing of the model and pass through.
	 */
	forUser(client: ChatClient): ChatClient {
		const hold = (): (() => void) => this.hold();
		return {
			get baseUrl(): string {
				return client.baseUrl;
			},
			version: () => client.version(),
			listModels: () => client.listModels(),
			chat: async (req) => {
				const release = hold();
				try {
					return await client.chat(req);
				} finally {
					release();
				}
			},
		};
	}
}
