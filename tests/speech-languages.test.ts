import { describe, expect, it } from "vitest";
import { forEveryLanguage, interfaceCode, knowsLanguage, languageChoices, SPEECH_LANGUAGES, speechCode } from "../src/core/whisper/languages";
import { findModel, WHISPER_MODELS } from "../src/core/whisper/models";
import { fasterModel } from "../src/core/whisper/speed";

const codes = (setting: string, locale: string): string[] => languageChoices(setting, locale, "Several languages").map((c) => c.code);

describe("the language question in the setup", () => {
	it("offers English and several languages first, then the others by name", () => {
		const choices = languageChoices("en", "en", "Several languages");
		expect(choices.slice(0, 3)).toEqual([{ code: "en", name: "English" }, { code: "auto", name: "Several languages" }, { code: "af", name: "Afrikaans" }]);
		const rest = choices.slice(2).map((c) => c.name);
		expect(rest).toEqual([...rest].sort((a, b) => a.localeCompare(b, "en")));
		expect(new Set(choices.map((c) => c.code)).size).toBe(Object.keys(SPEECH_LANGUAGES).length + 1);
	});

	it("puts the language Obsidian is in before that", () => {
		expect(codes("en", "de").slice(0, 3)).toEqual(["de", "en", "auto"]);
		expect(codes("en", "pt-BR").slice(0, 2)).toEqual(["pt", "en"]);
		expect(codes("en", "zh-TW").slice(0, 2)).toEqual(["zh", "en"]);
		expect(interfaceCode("nb")).toBe("no");
		// Whisper has no code for it on the list: nothing is put first.
		expect(interfaceCode("eo")).toBe("");
		expect(codes("en", "eo").slice(0, 2)).toEqual(["en", "auto"]);
	});

	it("reads what was typed into the settings, and keeps what it does not know", () => {
		expect(speechCode("DE ")).toBe("de");
		expect(speechCode("German")).toBe("de");
		expect(speechCode("auto")).toBe("auto");
		expect(speechCode("")).toBe("en");
		expect(languageChoices("yue", "en", "Several languages")[0]).toEqual({ code: "yue", name: "yue" });
		expect(codes("German", "en").filter((c) => c === "de")).toHaveLength(1);
	});
});

describe("models that know English only", () => {
	it("are of no use for another language or for several", () => {
		expect(knowsLanguage("small.en", "en")).toBe(true);
		expect(knowsLanguage("small.en", "")).toBe(true);
		expect(knowsLanguage("small.en", "de")).toBe(false);
		expect(knowsLanguage("small.en", "auto")).toBe(false);
		expect(knowsLanguage("small-q8_0", "de")).toBe(true);
	});

	it("have one in their place that can be downloaded and knows all languages", () => {
		for (const { id } of WHISPER_MODELS) {
			const other = forEveryLanguage(id);
			expect(findModel(other)).toBeDefined();
			expect(knowsLanguage(other, "de")).toBe(true);
			// Going down to a quicker one stays with all languages.
			const faster = fasterModel(other);
			if (faster) expect(knowsLanguage(faster, "de")).toBe(true);
		}
		expect(forEveryLanguage("large-v3-turbo")).toBe("large-v3-turbo");
		expect(["medium.en", "small.en", "base.en", "tiny.en"].map(forEveryLanguage)).toEqual(["large-v3-turbo-q8_0", "small-q8_0", "base", "tiny"]);
	});
});
