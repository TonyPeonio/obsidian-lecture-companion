// 0.8.0: the waiting list's chat lane waits while Local Vault Agent's user is chatting, bounded,
// and exactly as in 0.6.0 when Local Vault Agent is absent or older.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_LOOK_MS, AGENT_WAIT_LIMIT_MS, AgentChatGate, agentChatBusy, type AgentGate } from "../src/core/agent-activity";
import { ChatOwner } from "../src/core/chat-owner";
import { batteryPolicy, type BatteryReading } from "../src/core/battery";
import type { Owed, WaitingEntry } from "../src/core/waiting";
import { WaitingRunner, type StepContext } from "../src/core/waiting-runner";
import { queueLine, type Translate } from "../src/core/waiting-view";
import { translate } from "../src/i18n";

const tr: Translate = (key, vars) => translate("en", key, vars);

/** Local Vault Agent's api as 0.13.0 has it: `activity()` and `onActivity()`. */
class FakeLva {
	chat = false;
	background = false;
	subscribers = new Set<() => void>();
	subscribeCalls = 0;
	unsubscribeCalls = 0;
	activity(): { chat: boolean; background: boolean } {
		return { chat: this.chat, background: this.background };
	}
	onActivity(cb: () => void): () => void {
		this.subscribeCalls++;
		this.subscribers.add(cb);
		return () => {
			this.unsubscribeCalls++;
			this.subscribers.delete(cb);
		};
	}
	set(chat: boolean): void {
		this.chat = chat;
		for (const cb of [...this.subscribers]) cb();
	}
}

/** Local Vault Agent that polls only: `activity()` without `onActivity()`. */
class PollOnlyLva {
	chat = false;
	activity(): { chat: boolean; background: boolean } {
		return { chat: this.chat, background: false };
	}
}

function gateFor(api: () => unknown): { gate: AgentChatGate; released: () => number } {
	let n = 0;
	const gate = new AgentChatGate({
		api,
		released: () => n++,
		now: () => Date.now(),
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	});
	return { gate, released: () => n };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("agentChatBusy: what Local Vault Agent's api says, read safely", () => {
	it("is true only for an activity() that says chat: true", () => {
		const lva = new FakeLva();
		expect(agentChatBusy(lva)).toBe(false);
		lva.chat = true;
		expect(agentChatBusy(lva)).toBe(true);
		expect(agentChatBusy(undefined)).toBe(false);
		expect(agentChatBusy(null)).toBe(false);
		expect(agentChatBusy("api")).toBe(false);
		expect(agentChatBusy({ version: 1, ollama: () => ({ url: "", model: "" }) })).toBe(false); // older: no activity()
		expect(agentChatBusy({ activity: true })).toBe(false); // not a function
		expect(agentChatBusy({ activity: () => null })).toBe(false);
		expect(agentChatBusy({ activity: () => ({ chat: "yes" }) })).toBe(false);
		expect(agentChatBusy({ activity: () => ({ background: true }) })).toBe(false); // its background work does not hold the list
	});

	it("calls activity() on the api object itself, and an activity() that throws counts as absent", () => {
		const lva = new FakeLva();
		lva.chat = true;
		expect(agentChatBusy({ activity: lva.activity.bind(lva) })).toBe(true);
		expect(agentChatBusy(lva)).toBe(true); // `this` is the api
		expect(
			agentChatBusy({
				activity: () => {
					throw new Error("LVA broke");
				},
			}),
		).toBe(false);
		const getterThrows = Object.defineProperty({}, "activity", {
			get: () => {
				throw new Error("gone");
			},
		});
		expect(agentChatBusy(getterThrows)).toBe(false);
	});
});

describe("AgentChatGate: the chat lane waits while Local Vault Agent's user chats", () => {
	it("Local Vault Agent absent: nothing waits, no timer and no subscription", () => {
		const { gate, released } = gateFor(() => undefined);
		expect(gate.holds()).toBe(false);
		expect(gate.holding()).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS * 2);
		expect(released()).toBe(0);
	});

	it("Local Vault Agent older (no activity()): nothing waits, and its onActivity is not subscribed to", () => {
		let subscribed = 0;
		const old = {
			version: 1,
			openChatAbout: () => undefined,
			onActivity: () => {
				subscribed++;
				return () => undefined;
			},
		};
		const { gate, released } = gateFor(() => old);
		expect(gate.holds()).toBe(false);
		expect(subscribed).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		expect(released()).toBe(0);
	});

	it("Local Vault Agent free: nothing waits", () => {
		const lva = new FakeLva();
		const { gate } = gateFor(() => lva);
		expect(gate.holds()).toBe(false);
		expect(lva.subscribeCalls).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("busy, then free: holds while busy, and is released once, soon after Local Vault Agent calls back", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		expect(gate.holding()).toBe(true);
		expect(lva.subscribers.size).toBe(1);
		vi.advanceTimersByTime(60_000);
		expect(gate.holds()).toBe(true); // the same wait goes on
		expect(lva.subscribeCalls).toBe(1); // not subscribed twice
		expect(released()).toBe(0);

		lva.set(false);
		// Not inside Local Vault Agent's own call: the look comes right after it.
		expect(released()).toBe(0);
		vi.advanceTimersByTime(0);
		expect(released()).toBe(1);
		expect(lva.subscribers.size).toBe(0); // the subscription ends with the wait
		expect(vi.getTimerCount()).toBe(0);
		expect(gate.holds()).toBe(false);
		expect(gate.holding()).toBe(false);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS);
		expect(released()).toBe(1);
	});

	it("a callback that changes nothing (its background work) does not end the wait", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		lva.background = true;
		lva.set(true);
		vi.advanceTimersByTime(0);
		expect(released()).toBe(0);
		expect(gate.holding()).toBe(true);
	});

	it("onActivity missing: a look every 5 s finds Local Vault Agent free", () => {
		const lva = new PollOnlyLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		vi.advanceTimersByTime(AGENT_LOOK_MS * 3);
		expect(released()).toBe(0);
		lva.chat = false;
		vi.advanceTimersByTime(AGENT_LOOK_MS - 1);
		expect(released()).toBe(0);
		vi.advanceTimersByTime(1);
		expect(released()).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("an onActivity that never calls back (Local Vault Agent turned off its side): the 5 s look still finds it free", () => {
		let chat = true;
		const silent = { activity: () => ({ chat, background: false }), onActivity: () => () => undefined };
		const { gate, released } = gateFor(() => silent);
		expect(gate.holds()).toBe(true);
		chat = false;
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(released()).toBe(1);
	});

	it("an onActivity that throws, or returns no function: the looks are enough, and nothing is thrown", () => {
		let chat = true;
		const throws = {
			activity: () => ({ chat, background: false }),
			onActivity: () => {
				throw new Error("cannot subscribe");
			},
		};
		const a = gateFor(() => throws);
		expect(() => a.gate.holds()).not.toThrow();
		expect(a.gate.holds()).toBe(true);
		chat = false;
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(a.released()).toBe(1);

		chat = true;
		const odd = { activity: () => ({ chat, background: false }), onActivity: () => "subscribed" };
		const b = gateFor(() => odd);
		expect(b.gate.holds()).toBe(true);
		chat = false;
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(b.released()).toBe(1);
	});

	it("an unsubscribe that throws is swallowed", () => {
		let chat = true;
		const lva = {
			activity: () => ({ chat, background: false }),
			onActivity: () => () => {
				throw new Error("already gone");
			},
		};
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		chat = false;
		expect(() => vi.advanceTimersByTime(AGENT_LOOK_MS)).not.toThrow();
		expect(released()).toBe(1);
	});

	it("busy for more than 10 minutes, counted from the start of the wait: the lane goes ahead, once released", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS / 2);
		// Asked again half-way (the clock's look, a nudge): still the same wait, still counted from its start.
		expect(gate.holds()).toBe(true);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS / 2 - 1);
		expect(gate.holds()).toBe(true);
		expect(released()).toBe(0);
		vi.advanceTimersByTime(1);
		expect(released()).toBe(1);
		expect(gate.holds()).toBe(false);
		expect(gate.holding()).toBe(false); // the panel does not say it waits
		// A flag that stays stuck does not hold the next summary for another 10 minutes.
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS * 3);
		expect(gate.holds()).toBe(false);
		expect(released()).toBe(1);
	});

	it("after the bound, Local Vault Agent reporting free once ends it: the next chat of its user holds the list again", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS);
		expect(released()).toBe(1);
		expect(gate.holds()).toBe(false);
		lva.set(false);
		vi.advanceTimersByTime(0);
		expect(released()).toBe(1); // nothing was held, so nothing is released
		expect(vi.getTimerCount()).toBe(0);
		lva.set(true);
		expect(gate.holds()).toBe(true); // a new wait, with its own 10 minutes
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS - 1);
		expect(gate.holds()).toBe(true);
	});

	it("the bound is reached by the clock's own looks, also without onActivity", () => {
		const lva = new PollOnlyLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS);
		expect(released()).toBe(1);
		expect(gate.holds()).toBe(false);
	});

	it("Local Vault Agent unloaded mid-wait (its api is gone): the wait ends at the next look, and its subscription is dropped", () => {
		const lva = new FakeLva();
		lva.chat = true;
		let current: unknown = lva;
		const { gate, released } = gateFor(() => current);
		expect(gate.holds()).toBe(true);
		current = undefined; // disabled: no callback comes
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(released()).toBe(1);
		expect(lva.unsubscribeCalls).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(gate.holds()).toBe(false);
	});

	it("Local Vault Agent reloaded mid-wait: the new api object is read; free ends the wait, busy moves the subscription to it", () => {
		const first = new FakeLva();
		first.chat = true;
		let current: FakeLva = first;
		const { gate, released } = gateFor(() => current);
		expect(gate.holds()).toBe(true);
		// Reloaded, and its user is chatting again: the stale object is not followed any more.
		const second = new FakeLva();
		second.chat = true;
		current = second;
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(released()).toBe(0);
		expect(first.unsubscribeCalls).toBe(1);
		expect(second.subscribers.size).toBe(1);
		first.set(false); // the old object says free: it is not what is asked any more
		vi.advanceTimersByTime(0);
		expect(released()).toBe(0);
		second.set(false);
		vi.advanceTimersByTime(0);
		expect(released()).toBe(1);

		// Reloaded and free: the next look ends the wait.
		const third = new FakeLva();
		third.chat = true;
		current = third;
		expect(gate.holds()).toBe(true);
		current = new FakeLva();
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(released()).toBe(2);
	});

	it("activity() that starts throwing mid-wait counts as absent: the lane goes ahead", () => {
		let broken = false;
		const lva = {
			activity: () => {
				if (broken) throw new Error("LVA broke");
				return { chat: true, background: false };
			},
		};
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		broken = true;
		vi.advanceTimersByTime(AGENT_LOOK_MS);
		expect(released()).toBe(1);
		expect(gate.holds()).toBe(false);
	});

	it("LC unloaded mid-wait: the wait ends without anything being released, timers and subscription gone", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const { gate, released } = gateFor(() => lva);
		expect(gate.holds()).toBe(true);
		gate.dispose();
		expect(vi.getTimerCount()).toBe(0);
		expect(lva.subscribers.size).toBe(0);
		lva.set(false);
		vi.advanceTimersByTime(AGENT_WAIT_LIMIT_MS * 2);
		expect(released()).toBe(0);
		lva.chat = true;
		expect(gate.holds()).toBe(false); // nothing waits after unload either
		expect(lva.subscribers.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("a released() that throws does not break the gate", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const gate = new AgentChatGate({
			api: () => lva,
			released: () => {
				throw new Error("nudge failed");
			},
			now: () => Date.now(),
			setTimer: (fn, ms) => setTimeout(fn, ms),
			clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
		});
		expect(gate.holds()).toBe(true);
		lva.set(false);
		expect(() => vi.advanceTimersByTime(0)).not.toThrow();
		expect(gate.holds()).toBe(false);
	});

	it("holding() only reads: it starts no wait", () => {
		const lva = new FakeLva();
		lva.chat = true;
		const { gate } = gateFor(() => lva);
		expect(gate.holding()).toBe(false);
		expect(lva.subscribeCalls).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});

// ------------------------------------------------------------------ with the waiting list

const DATE = "2026-12-01";
const S: Owed = { transcript: false, slides: false, summary: true };
const T: Owed = { transcript: true, slides: false, summary: false };

/** A gate the test sets by hand, counting how often the runner asks it. */
class HandGate implements AgentGate {
	busy = false;
	asked = 0;
	holds(): boolean {
		this.asked++;
		return this.busy;
	}
	holding(): boolean {
		return this.busy;
	}
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
}

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
	await vi.advanceTimersByTimeAsync(0);
}

function rig(agent: AgentGate | undefined) {
	let stored: WaitingEntry[] = [];
	const notes = new Set<string>();
	const steps: string[] = [];
	const chat = new ChatOwner();
	let reading: BatteryReading | null = null;
	let summarize: (entry: WaitingEntry, ctx: StepContext) => Promise<boolean | void> = async (e) => {
		steps.push(`summary ${e.course}`);
		return true;
	};
	const runner = new WaitingRunner({
		store: {
			read: () => stored,
			write: (list) => {
				stored = JSON.parse(JSON.stringify(list)) as WaitingEntry[];
			},
		},
		battery: () => reading,
		policy: () => batteryPolicy({}),
		busy: () => false,
		chat,
		...(agent ? { agent } : {}),
		noteExists: (path) => notes.has(path),
		fillTranscript: async (e) => {
			steps.push(`fill ${e.course}`);
			return null;
		},
		matchSlides: async () => undefined,
		summarize: (e, ctx) => summarize(e, ctx),
		notify: () => undefined,
		commands: { transcript: "Transcribe the missing parts", summary: "Summarize this lecture note" },
		now: () => Date.now(),
	});
	return {
		runner,
		chat,
		steps,
		stored: () => stored,
		lecture(course: string, owed: Owed, addedAt: number): void {
			notes.add(`${course}.md`);
			vi.setSystemTime(addedAt);
			runner.add({ path: `${course}.md`, course, date: DATE, owed });
		},
		setSummarize(fn: typeof summarize): void {
			summarize = fn;
		},
		setReading(r: BatteryReading | null): void {
			reading = r;
		},
		row(course: string): unknown {
			return runner.snapshot().rows.find((r) => r.label.startsWith(`${course} `))?.state;
		},
	};
}

describe("WaitingRunner: Local Vault Agent's user goes first", () => {
	it("no summary is begun while Local Vault Agent's chat runs; the Whisper lane is not held; the panel says why", async () => {
		const gate = new HandGate();
		gate.busy = true;
		const r = rig(gate);
		r.lecture("A", S, 1_000_001);
		r.lecture("B", T, 1_000_002);
		expect(await r.runner.run()).toBe(1);
		expect(r.steps).toEqual(["fill B"]); // the transcript does not use the chat model
		expect(r.stored().map((e) => e.course)).toEqual(["A"]);
		expect(r.row("A")).toEqual({ kind: "agent" });
		expect(queueLine(r.runner.snapshot(), tr)).toBe("1 lecture waiting to be finished · waiting for Local Vault Agent");

		// The gate is released: the plugin nudges the list, and the summary is written.
		gate.busy = false;
		r.runner.nudge();
		await settle();
		await r.runner.idle();
		expect(r.steps).toEqual(["fill B", "summary A"]);
		expect(r.stored()).toEqual([]);
	});

	it("the gate is asked only when there is a summary to begin", async () => {
		const gate = new HandGate();
		gate.busy = true;
		const r = rig(gate);
		r.lecture("B", T, 1_000_002);
		await r.runner.run();
		expect(gate.asked).toBe(0);
	});

	it("a summary already being written is not cancelled when Local Vault Agent's user starts a chat", async () => {
		const gate = new HandGate();
		const r = rig(gate);
		r.lecture("A", S, 1_000_001);
		const answer = deferred<boolean>();
		let signal: AbortSignal | undefined;
		r.setSummarize(async (e, ctx) => {
			r.steps.push(`summary ${e.course}`);
			signal = ctx.signal;
			return answer.promise;
		});
		const running = r.runner.run();
		await settle();
		expect(r.chat.lentOut).toBe(true);
		gate.busy = true;
		r.runner.interrupt();
		r.runner.nudge();
		r.runner.onBatteryChange();
		expect(signal?.aborted).toBe(false);
		answer.resolve(true);
		expect(await running).toBe(1);
		expect(r.stored()).toEqual([]);
	});

	it("without Local Vault Agent (no gate, or a gate over an absent api) the list runs as in 0.6.0", async () => {
		const plain = rig(undefined);
		plain.lecture("A", S, 1_000_001);
		expect(await plain.runner.run()).toBe(1);
		const absent = rig(new AgentChatGate({ api: () => undefined, released: () => undefined, now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }));
		absent.lecture("A", S, 1_000_001);
		expect(absent.row("A")).toEqual({ kind: "next" });
		expect(await absent.runner.run()).toBe(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("“Catch up now” that has to wait for Local Vault Agent stays “now”: the run after the release ignores the battery", async () => {
		const gate = new HandGate();
		gate.busy = true;
		const r = rig(gate);
		r.setReading({ level: 0.3, charging: false }); // too low for an ordinary summary
		r.lecture("A", S, 1_000_001);
		expect(await r.runner.run(true)).toBe(0);
		expect(r.steps).toEqual([]);
		expect(r.runner.owesNow).toBe(true);
		gate.busy = false;
		r.runner.nudge();
		await settle();
		await r.runner.idle();
		expect(r.steps).toEqual(["summary A"]);
	});

	it("with the real gate: a wait over a busy Local Vault Agent ends in a summary once its chat has ended", async () => {
		const lva = new FakeLva();
		lva.chat = true;
		let runner: WaitingRunner | undefined;
		const gate = new AgentChatGate({ api: () => lva, released: () => runner?.nudge(), now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
		const r = rig(gate);
		runner = r.runner;
		r.lecture("A", S, 1_000_001);
		expect(await r.runner.run()).toBe(0);
		expect(r.steps).toEqual([]);
		expect(r.row("A")).toEqual({ kind: "agent" });
		lva.set(false);
		await settle();
		await r.runner.idle();
		expect(r.steps).toEqual(["summary A"]);
		expect(r.stored()).toEqual([]);
		expect(lva.subscribers.size).toBe(0);
	});

	it("with the real gate: a stuck flag holds the summary for 10 minutes, no longer", async () => {
		const lva = new PollOnlyLva();
		lva.chat = true;
		let runner: WaitingRunner | undefined;
		const gate = new AgentChatGate({ api: () => lva, released: () => runner?.nudge(), now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });
		const r = rig(gate);
		runner = r.runner;
		r.lecture("A", S, 1_000_001);
		await r.runner.run();
		await vi.advanceTimersByTimeAsync(AGENT_WAIT_LIMIT_MS - AGENT_LOOK_MS);
		expect(r.steps).toEqual([]);
		await vi.advanceTimersByTimeAsync(AGENT_LOOK_MS);
		await settle();
		await r.runner.idle();
		expect(r.steps).toEqual(["summary A"]);
	});
});
