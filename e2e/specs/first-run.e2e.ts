// What a new user meets first, in a real Obsidian: the setup dialog with its two ways, the panel's
// Import menu, a lecture note made from a pasted transcript, and the short settings list. It also
// saves pictures of them (e2e-screenshots/, an artifact of the workflow) for the README. No Whisper,
// no chat model and no service is asked for anything.

import { mkdirSync } from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import * as path from "path";
import { browser, expect } from "@wdio/globals";

const SHOTS = path.resolve("e2e-screenshots");
type Plugin = { settings: Record<string, unknown>; refreshViews(): void; openSetup(): void; createSample(): Promise<void> };
type WithPlugins = { plugins: { plugins: Record<string, Plugin> } };

async function shot(name: string, withNotices = false): Promise<void> {
	mkdirSync(SHOTS, { recursive: true });
	await browser.pause(400); // fonts and transitions
	// What Obsidian or the test vault's repairs announce is not part of the picture.
	if (!withNotices) {
		await browser.execute(() => {
			for (const notice of Array.from(document.querySelectorAll(".notice"))) notice.remove();
		});
	}
	// Only where they are kept (e2e.yml): the oldest Electron can wait for ever for a picture of a window behind another.
	if (process.env.E2E_PICTURES) await browser.saveScreenshot(path.join(SHOTS, `${name}.png`));
}

async function closeModals(): Promise<void> {
	// The close button is .modal-close-button before Obsidian 1.15 and .modal-header-button from then on.
	await browser.execute(() => {
		for (const button of Array.from(document.querySelectorAll<HTMLElement>(".modal-container .modal-close-button, .modal-container .modal-header-button"))) button.click();
	});
	await browser.waitUntil(() => browser.execute(() => document.querySelector(".modal-container") === null), { timeout: 10_000, timeoutMsg: "a modal stayed open" });
}

async function openPanel(): Promise<void> {
	await browser.executeObsidian(({ app }) => {
		const settings = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"].settings;
		settings.setupShown = true;
		settings.summarizeOnStop = false;
		// On macOS Obsidian shows the system's own menus, and the page has nothing of them to click.
		(app.vault as unknown as { setConfig(key: string, value: unknown): void }).setConfig("nativeMenus", false);
	});
	await browser.executeObsidianCommand("lecture-companion:open-panel");
	await browser.$(".lc-root .lc-course").waitForDisplayed({ timeout: 10_000 });
	await closeModals();
	await browser.execute(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));
}

describe("Lecture Companion for the first time", function () {
	beforeEach(async function () {
		await browser.reloadObsidian({ vault: "./e2e/vault" });
		await closeModals();
	});

	it("says that a setup is to be done, and opens the checklist from there", async function () {
		const welcome = browser.$(".notice .lc-inbox-buttons button");
		await welcome.waitForClickable({ timeout: 10_000, timeoutMsg: "no welcome after the first start" });
		await shot("welcome", true);
		await welcome.click();
		await browser.$(".lc-setup-modal").waitForDisplayed({ timeout: 10_000 });
		await closeModals();
	});

	it("offers the sample and two ways to set it up, and the key dialog switches nothing before the key is checked", async function () {
		await browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"].openSetup());
		const ways = browser.$(".lc-setup-modal .lc-setup-ways");
		await ways.waitForDisplayed({ timeout: 10_000 });
		expect(await browser.$$(".lc-setup-modal .lc-setup-way").length).toBe(2);
		// Nothing is installed on this machine: the one button that gets it all is offered (and not pressed).
		const here = ways.$("//button[contains(., 'Set it up for me')]");
		await here.waitForDisplayed({ timeout: 15_000 });
		await shot("setup");

		await ways.$("//button[contains(., 'Set up with a key')]").click();
		const hosted = browser.$(".lc-hosted-modal");
		await hosted.waitForDisplayed({ timeout: 10_000 });
		expect(await hosted.$(".modal-button-container .mod-cta").isEnabled()).toBe(false);
		expect(await hosted.$(".lc-hosted-privacy").getText()).toContain("api.groq.com");
		await shot("api-key");
		await closeModals();
		const provider = await browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"].settings.speechProvider);
		expect(provider).toBe("whisper");
	});

	it("asks for the language of the lectures first, tells Whisper, and does not leave it with a model for English", async function () {
		type Speech = Plugin & { modelsDir: string; serverConfigSync(): { language: string }; recordSpeed(model: string, sec: number): void; whisperSpeeds: Record<string, number> };
		await browser.executeObsidian(({ app }) => {
			const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Speech;
			plugin.settings.whisperModel = "small.en";
			// A file as large as the model, with nothing in it.
			const fs = (window as unknown as { require(id: string): typeof import("fs") }).require("fs");
			fs.mkdirSync(plugin.modelsDir, { recursive: true });
			const file = fs.openSync(`${plugin.modelsDir}/ggml-small.en.bin`, "w");
			fs.ftruncateSync(file, 487614201);
			fs.closeSync(file);
			plugin.openSetup();
		});
		const select = browser.$(".lc-setup-modal select#lc-setup-language");
		await select.waitForDisplayed({ timeout: 10_000 });
		expect(await select.getValue()).toBe("en");
		const now = (): Promise<{ set: unknown; told: string; model: unknown }> =>
			browser.executeObsidian(({ app }) => {
				const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Speech;
				return { set: plugin.settings.language, told: plugin.serverConfigSync().language, model: plugin.settings.whisperModel };
			});
		const dialog = (): Promise<string> => browser.execute(() => document.querySelector(".lc-setup-modal")?.textContent ?? "");
		await browser.waitUntil(async () => (await dialog()).includes("small.en is downloaded"), { timeout: 20_000, timeoutMsg: "the model for English is not there" });
		// The question comes before everything that can be pressed, and it fits into the dialog.
		const place = await browser.execute(() => {
			const at = (el: Element | null | undefined): DOMRect => el!.getBoundingClientRect();
			const modal = document.querySelector(".lc-setup-modal")!;
			const [question, content] = [at(modal.querySelector(".lc-setup-language")), at(modal.querySelector(".modal-content"))];
			const list = at(modal.querySelector("#lc-setup-language"));
			return { first: Math.min(...Array.from(modal.querySelectorAll<HTMLElement>(".modal-content button")).filter((b) => b.offsetParent).map((b) => at(b).top)) >= question.bottom, fits: list.left >= question.left && list.right <= question.right + 0.5 && question.right <= content.right + 0.5, focused: document.activeElement === modal.querySelector("#lc-setup-language") };
		});
		// Not focused either: a letter typed by accident would choose another language.
		expect(place).toEqual({ first: true, fits: true, focused: false });

		await browser.keys("ArrowDown");
		expect((await now()).set).toBe("en");
		await browser.keys("Tab");
		expect(await select.isFocused()).toBe(true);

		await select.selectByAttribute("value", "de");
		await browser.waitUntil(async () => (await dialog()).includes("small.en knows English only, and your lectures are in German."), { timeout: 10_000, timeoutMsg: "the setup does not say that the model is for English" });
		expect(await now()).toEqual({ set: "de", told: "de", model: "small.en" });
		await shot("setup-language");
		await browser.$("//div[contains(@class, 'lc-setup-modal')]//button[text()='Use small-q8_0']").click();
		await browser.waitUntil(async () => (await now()).model === "small-q8_0", { timeout: 10_000, timeoutMsg: "the model for all languages was not chosen" });
		await browser.waitUntil(async () => !(await dialog()).includes("knows English only"), { timeout: 10_000, timeoutMsg: "the note about the model for English stays" });

		// Recognizing the language takes longer: what was timed with one language does not count for several.
		const speeds = (): Promise<string[]> => browser.executeObsidian(({ app }) => Object.keys(((app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Speech).whisperSpeeds));
		await browser.executeObsidian(({ app }) => ((app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Speech).recordSpeed("small-q8_0", 5));
		await select.selectByAttribute("value", "fr");
		await browser.waitUntil(async () => (await now()).set === "fr", { timeout: 10_000, timeoutMsg: "French was not chosen" });
		expect(await speeds()).toEqual(["small-q8_0"]);
		await select.selectByAttribute("value", "auto");
		await browser.waitUntil(async () => (await now()).set === "auto", { timeout: 10_000, timeoutMsg: "several languages were not chosen" });
		expect(await speeds()).toEqual([]);
		await closeModals();
		// The answer is there when the dialog is opened again.
		await browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"].openSetup());
		await browser.$("#lc-setup-language").waitForDisplayed({ timeout: 10_000 });
		expect(await browser.$("#lc-setup-language").getValue()).toBe("auto");
		await closeModals();
	});

	it("tests the model from the checklist, and offers a smaller one when it is too slow here", async function () {
		// Stands in for whisper-server: the plugin's own request goes to it.
		let requests = 0;
		let withLanguage = 0;
		const whisper = createServer((req, res) => {
			const body: Buffer[] = [];
			req.on("data", (part: Buffer) => body.push(part)).on("end", () => {
				requests++;
				if (Buffer.concat(body).includes('name="language"')) withLanguage++;
				res.setHeader("Access-Control-Allow-Origin", "*");
				res.setHeader("Content-Type", "application/json");
				res.end(JSON.stringify({ text: "", segments: [] }));
			});
		});
		await new Promise<void>((resolve) => whisper.listen(0, "127.0.0.1", resolve));
		try {
			const url = `http://127.0.0.1:${(whisper.address() as AddressInfo).port}`;
			type Testable = Plugin & { modelsDir: string; startServer(): Promise<string>; recordSpeed(model: string, sec: number): void };
			await browser.executeObsidian(({ app }, address) => {
				const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Testable;
				plugin.settings.whisperModel = "large-v3-turbo";
				plugin.startServer = () => Promise.resolve(address);
				// A file as large as the model, with nothing in it: the disk does not store the zeros.
				const fs = (window as unknown as { require(id: string): typeof import("fs") }).require("fs");
				fs.mkdirSync(plugin.modelsDir, { recursive: true });
				const file = fs.openSync(`${plugin.modelsDir}/ggml-large-v3-turbo.bin`, "w");
				fs.ftruncateSync(file, 1624555275);
				fs.closeSync(file);
				plugin.openSetup();
			}, url);
			const row = (): Promise<string> => browser.execute(() => Array.from(document.querySelectorAll(".lc-setup-modal .lc-setup-row")).map((el) => el.textContent ?? "").find((text) => text.includes("large-v3-turbo is downloaded")) ?? "");
			await browser.waitUntil(async () => (await row()).includes("Test"), { timeout: 20_000, timeoutMsg: "the model's row has no Test button" });
			await browser.$("//div[contains(@class, 'lc-setup-modal')]//button[text()='Test']").click();
			await browser.waitUntil(async () => (await row()).includes("keeps up with speech on this computer"), { timeout: 20_000, timeoutMsg: "the test's result is not shown" });
			expect([requests, withLanguage]).toEqual([2, 2]);
			// For lectures in several languages it is timed as they are transcribed: Whisper finds the language.
			await browser.executeObsidian(({ app }) => void ((app as unknown as WithPlugins).plugins.plugins["lecture-companion"].settings.language = "auto"));
			await browser.$("//div[contains(@class, 'lc-setup-modal')]//button[text()='Test']").click();
			await browser.waitUntil(() => requests === 4, { timeout: 20_000, timeoutMsg: "the model is not tested again" });
			expect(withLanguage).toBe(2);
			await browser.waitUntil(async () => (await row()).includes("keeps up with speech on this computer"), { timeout: 20_000, timeoutMsg: "the second test's result is not shown" });
			await closeModals();

			await browser.executeObsidian(({ app }) => {
				const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Testable;
				plugin.recordSpeed("large-v3-turbo", 36.2);
				plugin.openSetup();
			});
			await browser.waitUntil(async () => (await row()).includes("too slow here"), { timeout: 20_000, timeoutMsg: "the row does not say that the model is too slow" });
			const smaller = browser.$("//div[contains(@class, 'lc-setup-modal')]//button[text()='Use small-q8_0']");
			expect(await smaller.getAttribute("class")).toContain("mod-cta");
			await shot("setup-slow");
			await smaller.click();
			await browser.waitUntil(() => browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"].settings.whisperModel === "small-q8_0"), { timeout: 10_000, timeoutMsg: "the smaller model was not chosen" });
			await closeModals();
		} finally {
			whisper.close();
		}
	});

	it("makes a lecture note from a transcript pasted through the Import menu, with the video's address", async function () {
		await openPanel();
		await browser.$(".lc-root .lc-course").setValue("Algo");
		await browser.$(".lc-root button[aria-haspopup='menu']").click();
		const item = browser.$("//div[contains(@class, 'menu-item') and contains(., 'Captions')]");
		await item.waitForDisplayed({ timeout: 10_000, timeoutMsg: "the Import menu has no entry for captions" });
		await shot("import-menu");
		await item.click();
		const area = browser.$("textarea.lc-paste-area");
		await area.waitForDisplayed({ timeout: 10_000 });
		await area.setValue("0:00\nToday is about graphs.\n0:07\nA graph has nodes and edges.\n1:05\nThat is all for today.");
		await browser.$(".modal .lc-url-input").setValue("https://www.youtube.com/watch?v=abc");
		await browser.$(".modal .modal-button-container .mod-cta").click();
		const note = async (): Promise<string> =>
			browser.executeObsidian(({ app }) =>
				Promise.all(
					app.vault
						.getMarkdownFiles()
						.filter((f) => f.path.startsWith("Courses/Algo/"))
						.map((f) => app.vault.read(f)),
				).then((all) => all.find((text) => text.includes("That is all for today.")) ?? ""),
			);
		// The first two lines follow each other; the third comes after a pause and has a time of its own.
		await browser.waitUntil(async () => (await note()).includes("**[0:00]** Today is about graphs. A graph has nodes and edges.\n\n**[1:05]** That is all for today."), { timeout: 20_000, timeoutMsg: "the transcript is not in the lecture note" });
		await browser.waitUntil(async () => (await note()).includes("youtube.com/watch?v=abc"), { timeout: 10_000, timeoutMsg: "the note does not have the video's address" });
	});

	it("shows the short settings list, and every setting with Show all settings on", async function () {
		type Settings = { setting: { open(): void; openTabById(id: string): void; close(): void } };
		await browser.executeObsidian(({ app }) => {
			// From 1.15 on the settings open in a window of their own, which this page does not see.
			(app.vault as unknown as { setConfig(key: string, value: unknown): void }).setConfig("settingsPopoutWindow", false);
			const { setting } = app as unknown as Settings;
			setting.open();
			setting.openTabById("lecture-companion");
		});
		const visible = (name: string): Promise<boolean> =>
			browser.execute((n) => Array.from(document.querySelectorAll<HTMLElement>(".setting-item-name")).some((el) => el.textContent === n && el.offsetParent !== null), name);
		await browser.waitUntil(() => visible("Where speech is transcribed"), { timeout: 10_000, timeoutMsg: "the settings are not shown" });
		expect(await visible("Threads")).toBe(false);
		expect(await visible("Speech service key")).toBe(false);
		await shot("settings");
		await browser.execute(() => {
			const row = Array.from(document.querySelectorAll<HTMLElement>(".setting-item")).find((el) => el.querySelector(".setting-item-name")?.textContent === "Show all settings");
			row?.querySelector<HTMLElement>(".checkbox-container")?.click();
		});
		await browser.waitUntil(() => visible("Threads"), { timeout: 10_000, timeoutMsg: "the other settings did not appear" });
		await browser.executeObsidian(({ app }) => (app as unknown as Settings).setting.close());
	});

	it("shows the panel beside the sample lecture (for the README's picture)", async function () {
		await browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"].createSample());
		await openPanel();
		await browser.executeObsidian(({ app }) => {
			type Segment = { start: number; end: number; text: string };
			type Live = Plugin & { server: { state: { status: string } }; session: { course: string; status: string; segments: Segment[]; segmentListeners: Set<(s: Segment[]) => void>; emit(): void } };
			const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Live;
			const said: Segment[] = [
				{ start: 0, end: 38, text: "Good morning everyone. Today is about binary search, which is how you find things fast in sorted data." },
				{ start: 41, end: 110, text: "Let's start with linear search. You check every element in turn until you find the target." },
				{ start: 118, end: 180, text: "Now the idea of binary search. You compare the target with the middle element." },
			];
			// The picture is of a computer that is set up; this one has no Whisper.
			plugin.server.state = { status: "ready" };
			document.querySelector(".lc-root .lc-setup-hint")?.classList.add("is-hidden");
			const course = document.querySelector<HTMLInputElement>(".lc-root .lc-course");
			if (course) course.value = "Sample course";
			plugin.session.course = "Sample course";
			plugin.session.status = "recording";
			plugin.session.segments.push(...said);
			for (const listener of plugin.session.segmentListeners) listener(said);
			plugin.session.emit();
			plugin.refreshViews();
			(app.workspace.leftSplit as unknown as { collapse(): void }).collapse();
			const note = app.vault.getMarkdownFiles().find((f) => f.path.startsWith("Courses/Sample course/") && /\d{4}-\d{2}-\d{2}/.test(f.name));
			const line = (note && app.metadataCache.getFileCache(note)?.headings?.find((h) => h.heading === "Summary")?.position.start.line) ?? 0;
			// Scrolled, not jumped to: Obsidian highlights what a link leads to.
			app.workspace.getMostRecentLeaf()?.view.setEphemeralState({ scroll: line });
		});
		await browser.pause(1000);
		await browser.$(".lc-root .lc-transcript").waitForDisplayed({ timeout: 10_000 });
		expect(await browser.$("//*[contains(@class, 'lc-btn-label') and contains(., 'Stop')]").isDisplayed()).toBe(true);
		await shot("panel");
	});
});
