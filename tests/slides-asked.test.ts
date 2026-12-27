// Obsidian closed while the slide list is open after a lecture.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, requestsTo, speech } from "./fake-machine";
import { CANVAS, haveCanvas, SORTING } from "./fake-campus";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const SAID = "Bubble sort compares neighbours and swaps them when they are out of order; merge sort splits the list in halves and merges the sorted pieces.";
const stop = async (app: AppUnderTest) => {
	haveWhisper(SAID);
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(90));
	await panel.press(t("panel.stop"));
};
/** The same vault and the same computer, opened again. `kill`: Obsidian went away without telling the plugin. */
const again = async (app: AppUnderTest, settings: object, kill = false): Promise<AppUnderTest> => {
	const files = Object.fromEntries(app.paths().filter((p) => p.endsWith(".md")).map((p) => [p, app.read(p)]));
	const atThatMoment = [...app.app.localStorage];
	app.unload();
	await tick(300);
	const store = kill ? atThatMoment : [...app.app.localStorage];
	machine.requests.length = 0;
	return startPlugin({ files, settings, before: (next) => store.forEach(([k, v]) => next.localStorage.set(k, v)) });
};

describe("the slide list is open when Obsidian is closed", () => {
	for (const kill of [false, true]) {
		it(`the summary is written after the next start (${kill ? "the program ended at once" : "the plugin was unloaded"})`, async () => {
			haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
			haveOllama("Sorted.");
			const settings = { ...CANVAS, slideMatching: "ask" as const };
			const app = await startPlugin({ settings });
			await stop(app);
			await until("the picker", () => app.modals.length === 1);
			expect(requestsTo("/api/chat")).toEqual([]);
			expect(section(app.read(NOTE), "Transcript")).toContain("Bubble sort");
			const next = await again(app, settings, kill);
			// What the plugin does by itself 15 seconds after the start.
			await next.plugin.waiting?.run();
			expect(section(next.read(NOTE), "Summary")).toContain("Sorted.");
			expect(requestsTo("/api/chat").length).toBeGreaterThan(0);
			expect(next.plugin.waiting?.count).toBe(0);
		});
	}

	it("the same while the summary itself is being written", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
		let slow = true;
		haveOllama(() => (slow ? new Promise<string>(() => undefined) : "Sorted."));
		const settings = { ...CANVAS, slideMatching: "always" as const };
		const app = await startPlugin({ settings });
		await stop(app);
		await until("the request", () => requestsTo("/api/chat").length === 1);
		slow = false;
		const next = await again(app, settings);
		await next.plugin.waiting?.run();
		expect(section(next.read(NOTE), "Summary")).toContain("Sorted.");
	});

	// Guards for the fix: true today, and must stay true.
	it("the panel does not call the lecture that has just ended a waiting one", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
		haveOllama("Sorted.");
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "ask" } });
		const panel = await app.panel();
		await stop(app);
		await until("the picker", () => app.modals.length === 1);
		app.plugin.refreshViews();
		await tick(20);
		expect(panel.el.querySelector(".lc-queue")?.hasClass("is-hidden") ?? true).toBe(true);
		await app.press(t("pick.skip"));
		await until("the end", () => app.plugin.session.status === "done");
	});

	it("answered, the summary is written once and nothing waits", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
		let asked = 0;
		haveOllama(() => (asked++, "Sorted."));
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "ask" } });
		await stop(app);
		await until("the picker", () => app.modals.length === 1);
		// The list looks for work meanwhile (every five minutes): this lecture is not its to do.
		await app.plugin.waiting?.run();
		expect(asked).toBe(0);
		await app.press(t("pick.attach"));
		await until("the end", () => app.plugin.session.status === "done");
		await tick(100);
		expect(section(app.read(NOTE), "Summary")).toContain("Sorted.");
		expect(app.plugin.waiting?.count).toBe(0);
		await app.plugin.waiting?.run();
		expect(asked).toBe(1);
	});

	it("a summary that fails for another reason than a missing chat model does not start to wait", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
		haveOllama("Sorted.");
		answer(/:11434\/api\/chat$/, () => ({ status: 400, json: { error: "the request is too large" } }));
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "ask" } });
		await stop(app);
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.skip"));
		await until("the end", () => app.plugin.session.status === "error");
		await tick(100);
		expect(app.plugin.waiting?.count).toBe(0);
	});

	it("with no chat model yet, the lecture waits once, as today", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "ask" } });
		await stop(app);
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.skip"));
		await until("the end", () => app.plugin.session.status === "done");
		expect(app.plugin.waiting?.list().map((e) => e.owed)).toEqual([{ transcript: false, slides: false, summary: true }]);
	});

	it("with the summary after Stop switched off, none is written later", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING] }]);
		haveOllama("Sorted.");
		const settings = { ...CANVAS, slideMatching: "ask" as const, summarizeOnStop: false };
		const app = await startPlugin({ settings });
		await stop(app);
		await until("the picker", () => app.modals.length === 1);
		const next = await again(app, settings);
		await next.plugin.waiting?.run();
		expect(section(next.read(NOTE), "Summary")).toBe("_No summary yet._");
	});
});
