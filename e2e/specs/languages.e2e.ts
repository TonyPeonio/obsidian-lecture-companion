// The setup, the panel and the settings in the languages they are translated into, in a real Obsidian: that they
// follow the language chosen in Obsidian, that no English is left in them, and that the longer (or
// shorter) texts still fit. English goes through the same measurements first.

import { mkdirSync } from "fs";
import * as path from "path";
import { browser, expect } from "@wdio/globals";
import { DE } from "../../src/i18n-de";
import { EN, type Translation } from "../../src/i18n-en";
import { ES } from "../../src/i18n-es";
import { FR } from "../../src/i18n-fr";
import { PT_BR } from "../../src/i18n-pt-br";
import { ZH } from "../../src/i18n-zh";

const SHOTS = path.resolve("e2e-screenshots");
const LANGUAGES: [code: string, texts: Translation, german: string][] = [
	["en", EN, "German"],
	["de", DE, "Deutsch"],
	["es", ES, "Alemán"],
	["fr", FR, "Allemand"],
	["pt-BR", PT_BR, "Alemão"],
	["zh", ZH, "德语"],
];
type Plugin = { settings: Record<string, unknown>; refreshViews(): void; openSetup(): void };
type WithPlugins = { plugins: { plugins: Record<string, Plugin | undefined> }; commands: { commands: Record<string, { name: string } | undefined> } };

/** Obsidian takes up its language when the page is loaded. */
async function useLanguage(code: string): Promise<void> {
	await browser.execute((language) => {
		(window as unknown as { beforeReload?: boolean }).beforeReload = true;
		// Obsidian's own setting, the same for every vault: not something the plugin stores.
		if (language === "en") window.localStorage.removeItem("language");
		else window.localStorage.setItem("language", language);
		location.reload();
	}, code);
	await browser.waitUntil(
		() =>
			browser.execute(() => {
				const w = window as unknown as { beforeReload?: boolean; wdioObsidianService?: unknown; app?: WithPlugins & { workspace: { layoutReady: boolean } } };
				return !w.beforeReload && !!w.wdioObsidianService && !!w.app?.workspace?.layoutReady && !!w.app.plugins?.plugins?.["lecture-companion"];
			}),
		{ timeout: 45_000, timeoutMsg: `Obsidian did not come back in ${code}` },
	);
	await browser.executeObsidian(({ app }) => {
		const settings = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"]!.settings;
		settings.setupShown = true;
		settings.summarizeOnStop = false;
		// On macOS Obsidian shows the system's own menus, and the page has nothing of them to look at.
		(app.vault as unknown as { setConfig(key: string, value: unknown): void }).setConfig("nativeMenus", false);
	});
	await closeModals();
	// The welcome lies over the panel's buttons for half a minute.
	await browser.execute(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));
}

async function closeModals(): Promise<void> {
	await browser.waitUntil(
		() =>
			browser.execute(() => {
				for (const button of Array.from(document.querySelectorAll<HTMLElement>(".modal-container .modal-close-button, .modal-container .modal-header-button"))) button.click();
				return document.querySelector(".modal-container") === null;
			}),
		{ timeout: 10_000, timeoutMsg: "a modal stayed open" },
	);
}

/** What stands in the first element that matches `selector`, and what of it does not fit. */
async function look(selector: string): Promise<{ texts: string[]; cut: string[] }> {
	await browser.$(selector).waitForDisplayed({ timeout: 10_000 });
	await browser.pause(400);
	return browser.execute((sel) => {
		const root = document.querySelector<HTMLElement>(sel)!;
		const edge = root.getBoundingClientRect();
		const texts: string[] = [];
		const cut: string[] = [];
		for (const el of [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))]) {
			if (el.closest("svg, option, datalist")) continue;
			for (const name of ["aria-label", "placeholder", "title"]) texts.push(el.getAttribute(name) ?? "");
			if (el.offsetParent === null) continue;
			for (const node of Array.from(el.childNodes)) if (node.nodeType === Node.TEXT_NODE) texts.push(node.textContent ?? "");
			const box = el.getBoundingClientRect();
			if (box.width <= 1 || box.height <= 1) continue; // for screen readers only
			const outside = box.left < edge.left - 1 || box.right > edge.right + 1;
			const clipped = (el.tagName === "BUTTON" || el.tagName === "H4" || el.tagName === "H5") && el.scrollWidth > el.clientWidth + 1;
			if (outside || clipped) cut.push(`${el.tagName} ${el.className} ${outside ? "outside" : "clipped"}: ${(el.textContent ?? "").slice(0, 60)}`);
		}
		return { texts: texts.map((text) => text.trim()).filter(Boolean), cut };
	}, selector);
}

async function shot(name: string): Promise<void> {
	mkdirSync(SHOTS, { recursive: true });
	// Only where they are kept (e2e.yml): the oldest Electron can wait for ever for a picture of a window behind another.
	if (process.env.E2E_PICTURES) await browser.saveScreenshot(path.join(SHOTS, `${name}.png`));
}

describe("Lecture Companion in Obsidian's language", function () {
	before(async function () {
		await browser.reloadObsidian({ vault: "./e2e/vault" });
	});

	after(async function () {
		await useLanguage("en");
	});

	for (const [code, words, german] of LANGUAGES) {
		it(`${code}: the setup, the panel and the settings`, async function () {
			await useLanguage(code);
			/** English that stayed: a text of the plugin that has a translation, or a sentence with English words. */
			const english = (texts: string[]): string[] => {
				if (words === EN) return [];
				const translated = new Set((Object.keys(words) as (keyof Translation)[]).filter((key) => words[key] !== EN[key]).map((key) => EN[key].trim()));
				const own = new Set<string>(Object.values(words).map((text) => text.trim()));
				return texts.filter((text) => !own.has(text) && (translated.has(text) || /\b(?:the|and|your|with|this|not|from|when)\b/i.test(text)));
			};
			const fits = async (selector: string, where: string): Promise<string[]> => {
				const { texts, cut } = await look(selector);
				await shot(`${where}-${code}`);
				expect({ where, code, english: english(texts), cut }).toEqual({ where, code, english: [], cut: [] });
				return texts;
			};

			const command = await browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).commands.commands["lecture-companion:open-panel"]?.name ?? "");
			expect(command).toContain(words["cmd.openPanel"]);

			// The setup, once every row has been looked at.
			await browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"]!.openSetup());
			const setup = ".lc-setup-modal .modal-content";
			await browser.waitUntil(async () => !(await look(setup)).texts.includes(words["setup.checking"]), { timeout: 30_000, timeoutMsg: "the setup went on checking" });
			const shown = await fits(setup, "setup");
			// Where the notes go stands behind it.
			expect(shown.filter((text) => text.startsWith(words["setup.intro"].trim()))).toHaveLength(1);
			for (const key of ["setup.language", "setup.localDesc", "setup.hostedDesc", "setup.hereStart", "setup.hostedButton"] as const) expect(shown).toContain(words[key].trim());
			// How to install it on this system stands after it.
			expect(shown.filter((text) => text.startsWith(words["setup.whisperMissing"]))).toHaveLength(1);
			expect(await browser.execute(() => document.querySelector("#lc-setup-language option[value='de']")?.textContent)).toBe(german);

			// The dialog for a key, opened from it.
			const press = (selector: string, label: string): Promise<boolean> =>
				browser.execute(
					(sel, text) => {
						const found = Array.from(document.querySelectorAll<HTMLElement>(sel)).find((el) => el.textContent?.trim() === text);
						found?.click();
						return !!found;
					},
					selector,
					label,
				);
			expect(await press(".lc-setup-modal button", words["setup.hostedButton"])).toBe(true);
			await fits(".lc-hosted-modal .modal-content", "key");
			await closeModals();

			// The panel: before anything is recorded, and as it looks during a lecture that is behind.
			await browser.executeObsidianCommand("lecture-companion:open-panel");
			const idle = await fits(".lc-root", "panel");
			expect(idle).toContain(words["panel.recordShort"]);
			expect(idle).toContain(words["panel.transcriptPlaceholder"]);
			// Without a course the menu's entries ask for one.
			await browser.$(".lc-root .lc-course").setValue("Algo");
			await browser.$(".lc-root button[aria-haspopup='menu']").click();
			await fits(".menu", "menu");
			// A menu wants the mouse, not a click made by a script.
			await browser.$(`//div[contains(@class, 'menu-item') and contains(., "${words["panel.captions"]}")]`).click();
			const captions = await fits(".modal", "captions");
			expect(captions).toContain(words["captions.go"]);
			await closeModals();

			await browser.executeObsidian(({ app }) => {
				type Live = Plugin & { session: { course: string; status: string; emit(): void } };
				const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Live;
				plugin.session.course = "Machine Learning";
				plugin.session.status = "recording";
				plugin.session.emit();
				plugin.refreshViews();
			});
			const live = await fits(".lc-root", "recording");
			expect(live).toContain(words["panel.stopShort"]);
			expect(live).toContain(words["panel.notePlaceholder"]);
			await browser.executeObsidian(({ app }) => {
				type Live = Plugin & { session: { status: string; emit(): void } };
				const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] as unknown as Live;
				plugin.session.status = "idle";
				plugin.session.emit();
			});

			// Every setting, with a course site chosen: its rows are hidden without one.
			type Settings = { setting: { open(): void; openTabById(id: string): void; close(): void } };
			await browser.executeObsidian(({ app }) => {
				(app.vault as unknown as { setConfig(key: string, value: unknown): void }).setConfig("settingsPopoutWindow", false);
				Object.assign((app as unknown as WithPlugins).plugins.plugins["lecture-companion"]!.settings, { showAdvanced: true, lms: "canvas" });
				const { setting } = app as unknown as Settings;
				setting.open();
				setting.openTabById("lecture-companion");
			});
			const settings = await fits(".vertical-tab-content", "settings");
			for (const key of ["set.where", "set.match", "set.own", "set.threads", "set.showAll"] as const) expect(settings).toContain(words[key].trim());
			await browser.executeObsidian(({ app }) => {
				(app as unknown as WithPlugins).plugins.plugins["lecture-companion"]!.settings.lms = "none";
				(app as unknown as Settings).setting.close();
			});
		});
	}
});
