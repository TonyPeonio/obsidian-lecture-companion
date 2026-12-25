// No English is left where the plugin is translated: the panel, the setup, the settings, and what
// they say about this computer. A sentence written into the code instead of into i18n-en.ts is
// found here. The messages of a few commands and the headings in a note are English on purpose.

import { describe, expect, it } from "vitest";
import { startPlugin, until, type AppUnderTest } from "./plugin-app";
import { haveModel, haveOllama, haveWhisper, machine } from "./fake-machine";
import { FakeElement, FakeText } from "./fake-dom";
import { environment } from "./obsidian-mock";
import { recommendModels, type HardwareInfo } from "../src/core/hardware";
import { LOCALES, t, translate } from "../src/i18n";
import { EN, type MessageKey } from "../src/i18n-en";
import type { LectureCompanionSettings } from "../src/settings";

const LANGUAGES = ["de", "es", "fr", "pt-BR", "zh"] as const;

/** Every text a person can read or have read to them below this element, one by one. */
function textsIn(el: FakeElement): string[] {
	const own = ["aria-label", "placeholder", "title"].map((name) => el.getAttribute(name) ?? "");
	const below = el.childNodes.flatMap((n) => (n instanceof FakeElement ? textsIn(n) : n instanceof FakeText ? [n.textContent] : []));
	return [...own, ...below].map((text) => text.trim()).filter(Boolean);
}

/** Those that are English: a text that has a translation, or one with a word only English has. */
function english(language: string, texts: string[]): string[] {
	const words = LOCALES[language === "pt-BR" ? "pt" : language] ?? {};
	const keys = Object.keys(EN) as MessageKey[];
	const translated = new Set(keys.filter((key) => words[key] !== EN[key]).map((key) => EN[key].trim()));
	const theirs = new Set(keys.map((key) => (words[key] ?? "").trim()));
	return [...new Set(texts)].filter((text) => !theirs.has(text) && (translated.has(text) || /\b(?:the|and|your|with|this|not|from|when|of|is)\b/i.test(text)));
}

const settled = (app: AppUnderTest) => until("the checks", () => app.modal.contentEl.querySelector(".lc-setup-checking") === null);

describe.each(LANGUAGES)("%s", (language) => {
	it.each<[string, Partial<LectureCompanionSettings>]>([
		["on this computer, with Canvas", { lms: "canvas" }],
		["with a service, and Moodle", { lms: "moodle", speechProvider: "api", llmProvider: "openai" }],
	])("the settings %s", async (_, settings) => {
		environment.language = language;
		const app = await startPlugin({ settings });
		const tab = app.settings();
		if (settings.lms === "canvas") await until("the recommendations", () => tab.el.textContent.split(t("set.recommended", { model: "§", why: "" }).split("§")[0] ?? "").length === 3);
		expect(english(language, textsIn(tab.el))).toEqual([]);
	});

	it("the panel and the setup, on an empty computer and on one that has everything", async () => {
		environment.language = language;
		const app = await startPlugin();
		const panel = await app.panel();
		expect(english(language, textsIn(panel.el))).toEqual([]);
		await app.command("setup-checklist");
		await settled(app);
		expect(english(language, textsIn(app.modal.contentEl))).toEqual([]);
		app.modal.close();
		haveWhisper();
		haveModel("small.en");
		haveOllama("x", [app.plugin.settings.ollamaModel]);
		await app.command("setup-checklist");
		await settled(app);
		expect(english(language, textsIn(app.modal.contentEl))).toEqual([]);
	});

	it("why these models are recommended, on every kind of computer", () => {
		const pc: HardwareInfo = { platform: "win32", arch: "x64", cpuCores: 8, logicalCpus: 16, ramGb: 16, gpu: { vendor: "none" } };
		const computers: HardwareInfo[] = [
			pc,
			{ ...pc, ramGb: 8 },
			{ ...pc, cpuCores: 6, logicalCpus: 12 },
			{ ...pc, cpuCores: 2, logicalCpus: 4 },
			{ ...pc, cpuCores: 2, logicalCpus: undefined },
			{ ...pc, gpu: { vendor: "nvidia", name: "RTX 4070", vramGb: 12 } },
			{ ...pc, gpu: { vendor: "nvidia", name: "GTX 1050", vramGb: 2 } },
			{ ...pc, platform: "darwin", arch: "arm64", gpu: { vendor: "apple" } },
			{ ...pc, platform: "darwin", arch: "arm64", ramGb: 32, gpu: { vendor: "apple" } },
			{ ...pc, platform: "darwin" },
		];
		const said = computers.flatMap((hw) => {
			const r = recommendModels(hw, (key, vars) => translate(language, key, vars));
			return [r.whisperWhy, r.chatWhy, r.build];
		});
		expect(english(language, said)).toEqual([]);
		// Each fact about the computer is in it, and no place is left unfilled.
		expect(said.join("\n")).not.toMatch(/\{\w+\}/);
		for (const fact of ["16 G", "8 G", "12 G", "RTX 4070", "qwen3.5:9b"]) expect(said.join("\n")).toContain(fact);
	});
});

it("the check itself sees English", () => {
	expect(english("de", ["Recording", "Für diesen Computer: a small model keeps up with the speech", "Aufnahme"])).toHaveLength(2);
	expect(machine.requests).toEqual([]);
});
