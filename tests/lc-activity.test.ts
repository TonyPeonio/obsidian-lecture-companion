// 0.8.0: what Lecture Companion is doing with the machine, for Local Vault Agent:
// the API's activity() and onActivity(), fed by the session and the chat owner.

import { describe, expect, it } from "vitest";
import { createApi, type LectureIndex } from "../src/api";
import { ChatOwner } from "../src/core/chat-owner";
import { ActivityFeed, readActivity, type LcActivity } from "../src/core/lc-activity";
import { batteryPolicy } from "../src/core/battery";
import type { WaitingEntry } from "../src/core/waiting";
import { WaitingRunner } from "../src/core/waiting-runner";
import type LectureCompanionPlugin from "../src/main";

/** The session as far as activity goes: live or not, and its change events. */
class FakeSession {
	isLive = false;
	private listeners = new Set<() => void>();
	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}
	set(live: boolean): void {
		this.isLive = live;
		for (const fn of [...this.listeners]) fn();
	}
	/** A change event that changes nothing here (a progress tick). */
	tick(): void {
		for (const fn of [...this.listeners]) fn();
	}
}

/** Wired as main.ts wires it. */
function wired(): { session: FakeSession; chat: ChatOwner; feed: ActivityFeed } {
	const session = new FakeSession();
	const chat = new ChatOwner();
	const feed = new ActivityFeed(() => readActivity(session, chat));
	session.subscribe(() => feed.changed());
	chat.onChange(() => feed.changed());
	return { session, chat, feed };
}

const IDLE: LcActivity = { recording: false, summarizing: false, background: false };

describe("ChatOwner.onChange: told when the user takes the model or the list borrows it", () => {
	it("fires on each change of heldByUser or lentOut, not for nested holds", () => {
		const chat = new ChatOwner();
		const seen: string[] = [];
		chat.onChange(() => seen.push(`${chat.heldByUser ? "user" : "-"} ${chat.lentOut ? "lent" : "-"}`));
		const giveBack = chat.lend(() => undefined);
		giveBack?.();
		giveBack?.(); // twice counts once
		const outer = chat.hold();
		const inner = chat.hold();
		inner();
		outer();
		expect(seen).toEqual(["- lent", "- -", "user -", "- -"]);
	});

	it("a listener that throws does not keep the user's request from going out, nor the other listeners from being told", () => {
		const chat = new ChatOwner();
		let told = 0;
		chat.onChange(() => {
			throw new Error("listener broke");
		});
		chat.onChange(() => told++);
		let release: (() => void) | undefined;
		expect(() => (release = chat.hold())).not.toThrow();
		expect(chat.heldByUser).toBe(true);
		expect(() => release?.()).not.toThrow();
		expect(told).toBe(2);
	});

	it("unsubscribed listeners are not told", () => {
		const chat = new ChatOwner();
		let told = 0;
		const off = chat.onChange(() => told++);
		off();
		chat.hold()();
		expect(told).toBe(0);
	});
});

describe("activity(): recording, summarizing and background as the contract defines them", () => {
	it("reads the live session and the chat owner", () => {
		const { session, chat, feed } = wired();
		expect(feed.current()).toEqual(IDLE);
		session.set(true);
		expect(feed.current()).toEqual({ recording: true, summarizing: false, background: false });
		const release = chat.hold();
		expect(feed.current()).toEqual({ recording: true, summarizing: true, background: false });
		release();
		session.set(false);
		const giveBack = chat.lend(() => undefined);
		expect(feed.current()).toEqual({ recording: false, summarizing: false, background: true });
		giveBack?.();
		expect(feed.current()).toEqual(IDLE);
		expect(readActivity(undefined, undefined)).toEqual(IDLE);
	});

	it("returns a copy: changing it changes nothing", () => {
		const { session, feed } = wired();
		const a = feed.current();
		a.recording = true;
		expect(feed.current().recording).toBe(false);
		let told = 0;
		feed.subscribe(() => told++);
		session.tick();
		expect(told).toBe(0);
	});

	it("a reader that throws reports idle", () => {
		const feed = new ActivityFeed(() => {
			throw new Error("not loaded yet");
		});
		expect(feed.current()).toEqual(IDLE);
		expect(() => feed.changed()).not.toThrow();
	});
});

describe("onActivity(): called back on a real change only", () => {
	it("fires on each transition, not on events that change nothing", () => {
		const { session, chat, feed } = wired();
		const seen: LcActivity[] = [];
		feed.subscribe(() => seen.push(feed.current()));
		session.tick(); // a progress tick
		session.set(true); // Record
		session.tick();
		session.set(true);
		const outer = chat.hold(); // Summarize
		const inner = chat.hold(); // a request inside it
		inner();
		outer();
		session.set(false); // Stop, written
		expect(seen).toEqual([
			{ recording: true, summarizing: false, background: false },
			{ recording: true, summarizing: true, background: false },
			{ recording: true, summarizing: false, background: false },
			IDLE,
		]);
	});

	it("background: while the waiting list writes a summary, and not after", async () => {
		const { chat, feed } = wired();
		const seen: boolean[] = [];
		feed.subscribe(() => seen.push(feed.current().background));
		let stored: WaitingEntry[] = [{ path: "A.md", course: "A", date: "2026-12-01", owed: { transcript: false, slides: false, summary: true }, attempts: 0, addedAt: 1 }];
		let during: LcActivity | undefined;
		const runner = new WaitingRunner({
			store: { read: () => stored, write: (list) => (stored = list) },
			battery: () => null,
			policy: () => batteryPolicy({}),
			busy: () => false,
			chat,
			noteExists: () => true,
			fillTranscript: async () => null,
			matchSlides: async () => undefined,
			summarize: async () => {
				during = feed.current();
				return true;
			},
			notify: () => undefined,
			commands: { transcript: "t", summary: "s" },
		});
		expect(await runner.run()).toBe(1);
		expect(during).toEqual({ recording: false, summarizing: false, background: true });
		expect(seen).toEqual([true, false]);
		expect(feed.current()).toEqual(IDLE);
	});

	it("the user's request recalls the list's: summarizing on, then background off, each told", () => {
		const { chat, feed } = wired();
		const seen: LcActivity[] = [];
		const giveBack = chat.lend(() => undefined);
		feed.subscribe(() => seen.push(feed.current()));
		const release = chat.hold();
		giveBack?.(); // the cancelled background request comes back
		release();
		expect(seen).toEqual([
			{ recording: false, summarizing: true, background: true },
			{ recording: false, summarizing: true, background: false },
			IDLE,
		]);
	});

	it("unsubscribe stops it (twice is harmless); the same function subscribed twice is two subscriptions", () => {
		const { session, feed } = wired();
		let told = 0;
		const cb = (): void => {
			told++;
		};
		const off1 = feed.subscribe(cb);
		const off2 = feed.subscribe(cb);
		session.set(true);
		expect(told).toBe(2);
		off1();
		off1();
		session.set(false);
		expect(told).toBe(3);
		off2();
		session.set(true);
		expect(told).toBe(3);
		expect(feed.size).toBe(0);
	});

	it("a subscriber that throws breaks neither the plugin nor the others", () => {
		const { session, chat, feed } = wired();
		let told = 0;
		feed.subscribe(() => {
			throw new Error("LVA broke");
		});
		feed.subscribe(() => told++);
		expect(() => session.set(true)).not.toThrow();
		expect(() => chat.hold()()).not.toThrow();
		expect(told).toBe(3);
	});

	it("a subscriber that unsubscribes another during the call: that one is not called", () => {
		const { session, feed } = wired();
		const calls: string[] = [];
		let offB: () => void = () => undefined;
		feed.subscribe(() => {
			calls.push("a");
			offB();
		});
		offB = feed.subscribe(() => calls.push("b"));
		session.set(true);
		expect(calls).toEqual(["a"]);
	});

	it("a callback that is not a function is not kept", () => {
		const { session, feed } = wired();
		const off = feed.subscribe("not a function" as unknown as () => void);
		expect(feed.size).toBe(0);
		expect(() => off()).not.toThrow();
		expect(() => session.set(true)).not.toThrow();
	});

	it("on unload every subscription is dropped, none is taken, and activity() reports idle", () => {
		const { session, chat, feed } = wired();
		let told = 0;
		feed.subscribe(() => told++);
		session.set(true);
		chat.hold();
		feed.dispose();
		expect(feed.size).toBe(0);
		session.set(false);
		expect(told).toBe(2);
		feed.subscribe(() => told++);
		expect(feed.size).toBe(0);
		session.set(true);
		expect(told).toBe(2);
		expect(feed.current()).toEqual(IDLE);
	});
});

describe("the public API: activity() and onActivity()", () => {
	// `app.vault.on` and `registerEvent`: the API's search() (also 0.8.0) keeps its cache by the vault's events.
	const plugin = { settings: { ollamaUrl: "http://localhost:11434", ollamaModel: "m" }, registerEvent: () => undefined, app: { vault: { on: () => ({}) } } } as unknown as LectureCompanionPlugin;
	const index = {} as LectureIndex;

	it("are there, and read the feed", () => {
		const { session, feed } = wired();
		const api = createApi(plugin, index, { activity: feed });
		expect(typeof api.activity).toBe("function");
		expect(typeof api.onActivity).toBe("function");
		let told = 0;
		const off = api.onActivity?.(() => told++);
		session.set(true);
		expect(api.activity?.()).toEqual({ recording: true, summarizing: false, background: false });
		expect(told).toBe(1);
		off?.();
		session.set(false);
		expect(told).toBe(1);
		expect(api.ollama()).toEqual({ url: "http://localhost:11434", model: "m" });
	});

	it("without a feed: idle, and a subscription that does nothing", () => {
		const api = createApi(plugin, index);
		expect(api.activity?.()).toEqual(IDLE);
		const off = api.onActivity?.(() => undefined);
		expect(typeof off).toBe("function");
		expect(() => off?.()).not.toThrow();
	});
});
