// The one owner of the chat model: what the user starts takes it, the waiting list borrows it.

import { describe, expect, it } from "vitest";
import { ChatOwner } from "../src/core/chat-owner";
import type { ChatClient, ChatRequest } from "../src/core/ollama";

describe("ChatOwner: one request to the chat model on the list's account, and the user's own goes first", () => {
	it("lends the model to the list only while the user does not hold it, and to one borrower at a time", () => {
		const owner = new ChatOwner();
		expect(owner.heldByUser).toBe(false);
		expect(owner.lentOut).toBe(false);
		const giveBack = owner.lend(() => undefined);
		expect(giveBack).not.toBeNull();
		expect(owner.lentOut).toBe(true);
		expect(owner.lend(() => undefined)).toBeNull(); // lent already: a second background request gets nothing
		giveBack?.();
		giveBack?.(); // given back twice counts once
		expect(owner.lentOut).toBe(false);
		const again = owner.lend(() => undefined);
		expect(again).not.toBeNull();
		again?.();

		const release = owner.hold();
		expect(owner.heldByUser).toBe(true);
		expect(owner.lend(() => undefined)).toBeNull(); // the user has it
		release();
		expect(owner.lend(() => undefined)).not.toBeNull();
	});

	it("the user's request never waits: taking the model recalls what was lent, once", () => {
		const owner = new ChatOwner();
		let recalled = 0;
		const giveBack = owner.lend(() => recalled++);
		const first = owner.hold(); // returns at once, also while the model is lent
		expect(recalled).toBe(1); // called back before hold() returned
		expect(owner.heldByUser).toBe(true);
		const second = owner.hold();
		expect(recalled).toBe(1); // not a second time
		// The borrower has not come back yet: nothing new is lent meanwhile, and nothing after it is back while the user holds.
		expect(owner.lend(() => undefined)).toBeNull();
		giveBack?.();
		expect(owner.lend(() => undefined)).toBeNull();
		first();
		second();
		expect(owner.lend(() => undefined)).not.toBeNull();
	});

	it("a borrower that throws when it is called back does not keep the user's request from going out", () => {
		const owner = new ChatOwner();
		owner.lend(() => {
			throw new Error("the borrower is gone");
		});
		expect(() => owner.hold()).not.toThrow();
		expect(owner.heldByUser).toBe(true);
	});

	it("holds nest: free when the last is released, and releasing twice counts once", () => {
		const owner = new ChatOwner();
		const outer = owner.hold();
		const inner = owner.hold();
		inner();
		inner(); // twice: still one
		expect(owner.heldByUser).toBe(true);
		outer();
		expect(owner.heldByUser).toBe(false);
		outer();
		expect(owner.heldByUser).toBe(false);
		// A release that came twice did not take a later hold away.
		const later = owner.hold();
		inner();
		outer();
		expect(owner.heldByUser).toBe(true);
		later();
		expect(owner.heldByUser).toBe(false);
	});

	it("forUser holds the model exactly as long as a chat call runs, also when it throws", async () => {
		const owner = new ChatOwner();
		let answer!: (text: string) => void;
		let fail!: (err: Error) => void;
		const seen: boolean[] = [];
		const raw: ChatClient = {
			baseUrl: "http://127.0.0.1:11434",
			version: async () => {
				seen.push(owner.heldByUser);
				return "0.1";
			},
			listModels: async () => {
				seen.push(owner.heldByUser);
				return [];
			},
			chat: (_req: ChatRequest) =>
				new Promise<string>((resolve, reject) => {
					answer = resolve;
					fail = reject;
				}),
		};
		const client = owner.forUser(raw);
		expect(client.baseUrl).toBe("http://127.0.0.1:11434");
		// Asking for the version or the models asks nothing of the model: it is not taken for that.
		expect(await client.version()).toBe("0.1");
		expect(await client.listModels()).toEqual([]);
		expect(seen).toEqual([false, false]);

		let recalled = 0;
		owner.lend(() => recalled++);
		const request = { model: "m", messages: [] } as unknown as ChatRequest;
		const first = client.chat(request);
		expect(owner.heldByUser).toBe(true);
		expect(recalled).toBe(1); // the background request was called back before the user's went out
		answer("done");
		expect(await first).toBe("done");
		expect(owner.heldByUser).toBe(false);

		const second = client.chat(request);
		expect(owner.heldByUser).toBe(true);
		fail(new Error("the chat model is not reachable"));
		await expect(second).rejects.toThrow("not reachable");
		expect(owner.heldByUser).toBe(false);
	});

	it("onFree is told when the last hold is released, not between nested ones", () => {
		const owner = new ChatOwner();
		let free = 0;
		const stop = owner.onFree(() => free++);
		const outer = owner.hold();
		const inner = owner.hold();
		inner();
		expect(free).toBe(0);
		outer();
		expect(free).toBe(1);
		// Giving back what was lent is not the user letting go.
		owner.lend(() => undefined)?.();
		expect(free).toBe(1);
		stop();
		owner.hold()();
		expect(free).toBe(1);
	});
});
