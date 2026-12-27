// A chat server that the browser part of Obsidian may not ask (LM Studio as it is installed): its requests
// cannot be cancelled, and nothing may wait for them.
import { describe, expect, it } from "vitest";
import { startPlugin } from "./plugin-app";
import { answer, haveWhisper } from "./fake-machine";
import { advance, clock, hear, NOTE, record, sentence, slowOllama } from "./lecture-clock";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";

/** What a browser does when the server names no allowed origin: fetch fails, `requestUrl` gets through. */
function noCors(host: string): void {
	const real = window.fetch;
	(window as unknown as { fetch: unknown }).fetch = async (url: string, init?: RequestInit) => {
		if (String(url).includes(host)) throw new TypeError("Failed to fetch");
		return real(url, init);
	};
}
function lmStudio(): { asked: number } {
	noCors(":1234");
	const seen = { asked: 0 };
	answer(/:1234\/v1\/models/, () => ({ json: { data: [{ id: "local" }] } }));
	answer(/:1234\/v1\/chat/, async () => {
		const n = ++seen.asked;
		await new Promise((r) => setTimeout(r, 300_000));
		return { json: { choices: [{ message: { content: `## Overview\nSummary ${n}.` } }] } };
	});
	return seen;
}
const openai = { llmProvider: "openai" as const, openaiModel: "local" };

describe("a chat server that fetch may not ask", () => {
	it("Record during the summary after Stop records at once", async () => {
		clock();
		haveWhisper(sentence);
		const seen = lmStudio();
		const app = await startPlugin({ settings: openai });
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(20);
		expect(app.plugin.session.status).toBe("summarizing");
		expect(seen.asked).toBe(1);
		await record(app, panel, "Chem", 5);
		await hear(150);
		await panel.press(t("panel.stop"));
		for (let i = 0; i < 80; i++) await advance(30);
		expect(section(app.read(NOTE), "Summary")).toMatch(/Summary \d/);
		expect(section(app.read("Courses/Chem/2026-03-02.md"), "Summary")).toMatch(/Summary \d/);
		expect(app.plugin.waiting?.count).toBe(0);
	});
	it("Record during a summary asked for by hand", async () => {
		clock();
		haveWhisper(sentence);
		lmStudio();
		const app = await startPlugin({ settings: { ...openai, summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(20);
		await panel.press(t("panel.summarize"));
		await advance(5);
		expect(app.plugin.session.status).toBe("summarizing");
		await record(app, panel, "Chem", 5);
		for (let i = 0; i < 40; i++) await advance(30);
		expect(section(app.read(NOTE), "Summary")).toMatch(/Summary \d/);
	});
	it("Cancel ends the summary at once", async () => {
		clock();
		haveWhisper(sentence);
		lmStudio();
		const app = await startPlugin({ settings: openai });
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(20);
		expect(app.plugin.session.status).toBe("summarizing");
		app.plugin.session.cancelSummary();
		await advance(2);
		expect(app.plugin.session.isBusy).toBe(false);
	});
	it("the same with Ollama", async () => {
		clock();
		haveWhisper(sentence);
		slowOllama(1, 300);
		noCors(":11434");
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(20);
		expect(app.plugin.session.status).toBe("summarizing");
		await record(app, panel, "Chem", 5);
	});
});
