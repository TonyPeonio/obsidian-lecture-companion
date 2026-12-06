// Local Vault Agent's user goes first (0.8.0). While a chat turn the user started in Local Vault
// Agent is running (its `api.activity().chat`), the waiting list's chat lane begins no new summary:
// both would ask the same Ollama, and the user is the one waiting for an answer there. Status only,
// no lock: a summary already being written goes on, the Whisper lane is not held, and nothing the
// user starts in this plugin waits for Local Vault Agent.
//
// The wait is bounded and cannot outlive what it waits for. Local Vault Agent's api object is read
// again at every look (a plugin that is disabled or reloaded meanwhile has no or another object, and
// either ends the wait). Its `onActivity` is used when it has one, with a look every
// `AGENT_LOOK_MS` beside it: a plugin that is turned off never calls back. After `AGENT_WAIT_LIMIT_MS`
// of it reporting busy, counted from the start of the wait, the lane goes ahead (a flag stuck in the
// other plugin must not hold the list forever), and keeps going ahead until it reports free once.
// Without Local Vault Agent, or with one that has no `activity` (older than 0.13.0), or one whose
// `activity` throws, nothing waits: as in 0.6.0. Pure: the clock and the timers are injected.

export const AGENT_WAIT_LIMIT_MS = 10 * 60_000;
export const AGENT_LOOK_MS = 5_000;

export interface AgentGateDeps {
	/** Local Vault Agent's api object as it stands now, or undefined. Asked at every look. */
	api(): unknown;
	/** A wait has ended (Local Vault Agent is free, gone, or the bound was reached): the lane may begin. */
	released(): void;
	now(): number;
	setTimer(fn: () => void, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

/** What the waiting list asks of the gate. */
export interface AgentGate {
	/** Whether the chat lane must not begin a request now. Starts (or goes on with) a wait. */
	holds(): boolean;
	/** Whether a wait is going on and Local Vault Agent still reports busy: for the panel. Changes nothing. */
	holding(): boolean;
}

type Method = (...args: unknown[]) => unknown;

function method(api: unknown, name: string): Method | null {
	if (!api || (typeof api !== "object" && typeof api !== "function")) return null;
	let fn: unknown;
	try {
		fn = (api as Record<string, unknown>)[name];
	} catch {
		return null;
	}
	return typeof fn === "function" ? (fn as Method) : null;
}

/** Whether this api object says a chat turn of the user's is running. Absent, old or throwing: false. */
export function agentChatBusy(api: unknown): boolean {
	const activity = method(api, "activity");
	if (!activity) return false;
	try {
		const now = activity.call(api) as { chat?: unknown } | null | undefined;
		return now?.chat === true;
	} catch {
		return false;
	}
}

export class AgentChatGate implements AgentGate {
	/** When the wait began (the clock); null: no wait. */
	private since: number | null = null;
	/** The bound was reached in this wait: the lane goes ahead until Local Vault Agent reports free. */
	private overdue = false;
	private timer: unknown = null;
	/** The api object subscribed to, and how to stop that. */
	private watched: unknown = null;
	private unsubscribe: (() => void) | null = null;
	private disposed = false;

	constructor(private deps: AgentGateDeps) {}

	holds(): boolean {
		if (this.disposed) return false;
		const api = this.deps.api();
		if (!agentChatBusy(api)) {
			// Free (or gone): the caller is picking work right now, so nothing needs releasing.
			this.end();
			return false;
		}
		const now = this.deps.now();
		if (this.since === null) this.since = now;
		if (now - this.since >= AGENT_WAIT_LIMIT_MS) this.overdue = true;
		this.follow(api);
		return !this.overdue;
	}

	holding(): boolean {
		return !this.disposed && this.since !== null && !this.overdue && agentChatBusy(this.deps.api());
	}

	/** The plugin is unloaded: the wait ends without anything being started, and the subscription is dropped. */
	dispose(): void {
		this.disposed = true;
		this.end();
	}

	/** One look: free or gone ends the wait, the bound lets the lane go ahead, otherwise the next look is planned. */
	private look(): void {
		this.timer = null;
		if (this.disposed || this.since === null) return;
		const api = this.deps.api();
		if (!agentChatBusy(api)) {
			const held = !this.overdue;
			this.end();
			if (held) this.release();
			return;
		}
		const reached = !this.overdue && this.deps.now() - this.since >= AGENT_WAIT_LIMIT_MS;
		if (reached) this.overdue = true;
		this.follow(api);
		if (reached) this.release();
	}

	/** Subscribes to this api object (dropping one that was replaced) and makes sure a look is planned. */
	private follow(api: unknown): void {
		if (this.watched !== api) {
			this.drop();
			this.watched = api;
			const onActivity = method(api, "onActivity");
			if (onActivity) {
				try {
					const off = onActivity.call(api, () => this.soon());
					if (typeof off === "function") this.unsubscribe = () => void (off as Method)();
				} catch {
					// No callbacks, then: the looks below are enough.
				}
			}
		}
		if (this.timer === null && !this.disposed && this.since !== null) {
			const left = this.overdue ? AGENT_LOOK_MS : Math.max(0, Math.min(AGENT_LOOK_MS, this.since + AGENT_WAIT_LIMIT_MS - this.deps.now()));
			this.timer = this.deps.setTimer(() => this.look(), left);
		}
	}

	/** Local Vault Agent called back: a look right after, outside its call (its code is not run inside ours, nor ours inside its). */
	private soon(): void {
		if (this.disposed || this.since === null) return;
		if (this.timer !== null) this.deps.clearTimer(this.timer);
		this.timer = this.deps.setTimer(() => this.look(), 0);
	}

	private release(): void {
		if (this.disposed) return;
		try {
			this.deps.released();
		} catch {
			// The list looks again by itself (every few minutes); a failed nudge is not worth more.
		}
	}

	private end(): void {
		this.since = null;
		this.overdue = false;
		if (this.timer !== null) this.deps.clearTimer(this.timer);
		this.timer = null;
		this.drop();
	}

	private drop(): void {
		const off = this.unsubscribe;
		this.unsubscribe = null;
		this.watched = null;
		if (!off) return;
		try {
			off();
		} catch {
			// A plugin that is gone may not know the subscription any more.
		}
	}
}
