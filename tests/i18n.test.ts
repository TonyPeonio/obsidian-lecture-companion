// The translations of the setup and the panel against the English texts they stand for. The type
// `Translation` has every key translated; what a translation says is checked here as far as a
// program can.

import { describe, expect, it, vi } from "vitest";
import { OllamaClient } from "../src/core/ollama";
import { looksLikeError } from "../src/core/report";
import { currentLocale, languageName, LOCALES, reasonOf, t, translate } from "../src/i18n";
import { EN, said, type MessageKey } from "../src/i18n-en";

const interfaceLanguage = vi.hoisted(() => ({ value: "en" }));
vi.mock("obsidian", async (original) => ({ ...(await original<typeof import("obsidian")>()), getLanguage: () => interfaceLanguage.value }));

const LANGUAGES = ["de", "es", "fr", "pt", "zh"] as const;
const KEYS = Object.keys(EN) as MessageKey[];

/** One line for each text of a translation that `wrong` has something to say about. */
function complaints(wrong: (text: string, english: string, key: MessageKey, language: string) => string | undefined): string[] {
	return LANGUAGES.flatMap((language) =>
		KEYS.flatMap((key) => {
			const what = wrong(LOCALES[language]?.[key] ?? "", EN[key], key, language);
			return what === undefined ? [] : [`${language} ${key}: ${what}`];
		}),
	);
}

const placeholders = (text: string) => [...new Set(text.match(/\{\w+\}/g) ?? [])].filter((name) => name !== "{s}").sort();

describe("translations", () => {
	it("have every text, and no others", () => {
		for (const language of LANGUAGES) expect(Object.keys(LOCALES[language] ?? {}).sort(), language).toEqual([...KEYS].sort());
	});

	it("fill in the same placeholders", () => {
		expect(complaints((text, english) => (placeholders(text).join() === placeholders(english).join() ? undefined : placeholders(text).join()))).toEqual([]);
	});

	it("begin and end with the same spaces, and are not empty", () => {
		const ends = (text: string) => `${/^\s/.test(text)} ${/\s$/.test(text)}`;
		// Chinese puts a pair of wide brackets directly after the word before it.
		expect(complaints((text, english) => (text.trim() && (ends(text) === ends(english) || text.startsWith("（")) ? undefined : text))).toEqual([]);
	});

	it("leave commands, file names, addresses and marks as they are", () => {
		const verbatim = /`[^`]+`|%\w+%[\\\w.]*|brew install [\w-]+|ollama pull \{model\}|(?:https?:\/\/|[\w-]+\.(?:com|co)\b)[\w./-]*|[\w.{}-]+\.(?:zip|exe|json|md|vtt|srt|cpp)\b|whisper-server\b|\/v1\/[\w/]+|SHA-256|bNNNN|vX\.Y\.Z|HTTP|\d[\d:.]*\d|[⭐❓✏●⏸]/gu;
		const bare = (token: string) => token.replace(/[./]+$/, "");
		expect(
			complaints((text, english, key) => {
				if (key === "url.placeholder") return undefined;
				// A decimal comma, and "9 MB" that is "9 Mo" in French, are the same number.
				const plain = text.replace(/(\d),(\d)/g, "$1.$2");
				const missing = (english.match(verbatim) ?? []).map(bare).filter((token) => !plain.includes(token));
				return missing.length ? `lacks ${missing.join(", ")}` : undefined;
			}),
		).toEqual([]);
	});

	it("name the headings of a note and the installer's words in English, as they are on the screen", () => {
		const names = ["My notes", "“Transcript”", "“Slides”", "“Flashcards”", "“Not transcribed”", "Questions from class", "Announcements and deadlines", "Sample course", "“Installed”", "Settings → Limits", "Lecture Companion", "Local Vault Agent", "TODO"];
		expect(
			complaints((text, english) => {
				const missing = names.filter((name) => english.includes(name) && !text.includes(name.replace(/[“”]/g, "")));
				return missing.length ? `lacks ${missing.join(", ")}` : undefined;
			}),
		).toEqual([]);
	});

	it("name a button or a command by what it says in that language", () => {
		// In quotation marks there is a button, a command, a setting or a heading of the panel or the
		// settings; an English name of a folder or a heading in the note; or what Windows, Moodle,
		// YouTube or a date looks like.
		const english = ["My notes", "Transcript", "Slides", "Flashcards", "Not transcribed", "Questions from class", "Announcements and deadlines", "Sample course", "Installed", "Settings → Limits", "Moodle mobile web service", "TODO", "brew install whisper-cpp"];
		const elsewhere: Record<string, string[]> = {
			de: ["Transkript anzeigen", "Vorlesung 2 - 8.26.26 …"],
			es: ["Mostrar transcripción", "Clase 2 - 8.26.26 …", "Mezcla estéreo"],
			fr: ["Afficher la transcription", "Cours 2 - 8.26.26 …", "Mixage stéréo"],
			pt: ["Mostrar transcrição", "Aula 2 - 8.26.26 …", "Mixagem estéreo"],
			zh: ["显示转写文稿", "第 2 讲 - 8.26.26 …", "立体声混音", "终端"],
		};
		// What is quoted here is an example of a question or an instruction, no name.
		const examples: MessageKey[] = ["set.remindDesc", "set.agentDesc", "set.instructionsDesc"];
		let named = 0;
		const unknown = complaints((text, _english, key, language) => {
			if (examples.includes(key)) return undefined;
			// "What did I miss?" is the beginning of its command's name, and "This computer's sound" of the
			// option "This computer's sound (Zoom, …)".
			const labels = KEYS.map((key) => translate(language, key));
			const strange = [...text.matchAll(/[„“«]\s?([^„“”«»]+?)\s?[“”»]/g)].flatMap(([, name = ""]) => {
				if (name.includes("{")) return [];
				named++;
				return english.includes(name) || elsewhere[language]?.includes(name) || labels.some((label) => label.trim() === name || label.startsWith(`${name} (`) || label.startsWith(`${name}（`) || (/[?？]$/.test(name) && label.startsWith(name))) ? [] : [name];
			});
			return strange.length ? strange.join(", ") : undefined;
		});
		expect(unknown).toEqual([]);
		expect(named).toBeGreaterThan(200);
	});

	it("send the reader to the same button, command or setting as the English text does", () => {
		// Every name in quotation marks in an English text that is a label of the interface, and every
		// step of "Settings → Transcription → …": the translation has to name the same thing.
		const labels = new Map<string, MessageKey[]>();
		for (const key of KEYS) labels.set(EN[key].trim(), [...(labels.get(EN[key].trim()) ?? []), key]);
		let followed = 0;
		const lost = complaints((text, english, key, language) => {
			const named = [...english.matchAll(/“([^”]+)”|"([^"]+)"/g)].map(([, curly, straight]) => (curly ?? straight ?? "").replace(/[.,]$/, ""));
			const missing = named.filter((name) => {
				const keys = labels.get(name);
				if (!keys || keys.includes(key)) return false;
				followed++;
				return !keys.some((label) => text.includes(translate(language, label).trim()));
			});
			return missing.length ? `does not name “${missing.join("”, “")}”` : undefined;
		});
		expect(lost).toEqual([]);
		expect(followed).toBeGreaterThan(40);
	});

	it("send the reader to headings and rows of the settings that are there, under their translated names", () => {
		const short = (label: string) => label.replace(/\s?[(（].*$/u, "").trim();
		const rows = KEYS.filter((key) => /^(?:h|set)\./.test(key)).map((key) => ({ key, name: short(EN[key]) }));
		/** The settings of Windows, Canvas, Groq and Local Vault Agent, not of this plugin. */
		const notOurs = /Settings → (?:Privacy|Approved|Limits|Conventions)|Preferences →/;
		const problems: string[] = [];
		let followed = 0;
		for (const key of KEYS) {
			const steps = [...EN[key].matchAll(/Settings → ([^.;:)]+)/g)].flatMap(([path, rest = ""]) => (notOurs.test(path) ? [] : rest.split(" → ").map((name, i, all) => ({ name, last: i === all.length - 1 }))));
			steps.push(...[...EN[key].matchAll(/\bunder (Microphone|Recording|Transcription|Meetings|Slides)\b/g)].map(([, name = ""]) => ({ name, last: true })));
			for (const { name: step, last } of steps) {
				const there = rows.filter(({ name }) => step === name || step.startsWith(`${name} `));
				if (there.length === 0) problems.push(`en ${key}: there is no “${step}” in the settings`);
				else followed++;
				// A translation may name the row alone, without its heading.
				for (const language of LANGUAGES) {
					if (last && there.length > 0 && !there.some((row) => translate(language, key).includes(short(translate(language, row.key))))) problems.push(`${language} ${key}: does not name “${step}”`);
				}
			}
		}
		expect(problems).toEqual([]);
		expect(followed).toBeGreaterThan(15);
	});

	it("are translated", () => {
		const same = complaints((text, english) => (text === english && /[a-z]{3}/i.test(english.replace(/\{\w+\}|Lecture Companion|Whisper|\bmin\b/g, "")) ? text : undefined));
		// "Audio", "Pause", "error" and the like are the same word in more than one language; two words
		// in a row are not.
		expect(same.filter((line) => /\p{L}{2,} \p{L}{2,}/u.test(line.split(": ").slice(1).join(": ").replace(/\{\w+\}/g, "·")))).toEqual([]);
		expect(same.length).toBeLessThan(30);
	});

	it("have a no-break space where French has a space before a sign, so that no line begins with one", () => {
		expect(complaints((text, _english, _key, language) => (language === "fr" && / [:;?!%»]|« /.test(text) ? text : undefined))).toEqual([]);
	});

	it("give a failure its link to a report in every language", () => {
		// What is only shown in a list (a row of the panel, a line of the setup or of the settings) has no such link.
		const listed = /^(?:panel\.row|hosted\.|model\.|rec\.|set\.(?!lvaFailed)|setup\.(?!installFailed|downloadFailed))/;
		expect(complaints((text, english, key) => (listed.test(key) || looksLikeError(text) === looksLikeError(english) ? undefined : text))).toEqual([]);
		expect(looksLikeError(translate("de", "notice.summaryFailed", { reason: "x" }))).toBe(true);
	});
});

describe("the interface's language", () => {
	it("is found with and without its region; what is not translated is English", () => {
		expect(translate("de", "panel.stopShort")).toBe("Beenden");
		expect(translate("es", "panel.stopShort")).toBe("Detener");
		expect(translate("fr", "panel.stopShort")).toBe("Arrêter");
		expect(translate("pt-br", "panel.stopShort")).toBe("Parar");
		expect(translate("pt", "panel.stopShort")).toBe("Parar");
		expect(translate("zh", "panel.stopShort")).toBe("停止");
		expect(translate("zh-tw", "panel.stopShort")).toBe("Stop");
		expect(translate("ja", "panel.stopShort")).toBe("Stop");
		expect(translate("de", "h.slides")).toBe("Folien");
		expect(translate("ja", "h.slides")).toBe(EN["h.slides"]);
	});

	it("is Obsidian's", () => {
		interfaceLanguage.value = "pt-BR";
		expect(currentLocale()).toBe("pt-br");
		expect(t("panel.recordShort")).toBe("Gravar");
		interfaceLanguage.value = "en";
		expect(t("panel.recordShort")).toBe("Record");
	});

	it("names the languages of the lectures", () => {
		expect(languageName("de", "German", "de")).toBe("Deutsch");
		expect(languageName("ja", "Japanese", "es")).toBe("Japonés");
		expect(languageName("en", "English", "zh")).toBe("英语");
		expect(languageName("de", "German", "en")).toBe("German");
		expect(languageName("de", "German", "ja")).toBe("German");
	});

	it("says why something failed; the log keeps the English words", async () => {
		interfaceLanguage.value = "de";
		try {
			const error = said((message) => new Error(message), "err.chooseCourse");
			expect(error.message).toBe(EN["err.chooseCourse"]);
			expect(reasonOf(error)).toBe("Wähle zuerst einen Kurs");
			expect(reasonOf(new Error("ENOENT"))).toBe("ENOENT");
			expect(reasonOf("text")).toBe("text");
			const refused = await new OllamaClient(() => "http://127.0.0.1:9", () => Promise.reject(new TypeError("fetch failed"))).listModels().then(
				() => undefined,
				(err: unknown) => err,
			);
			expect((refused as Error).message).toContain("Cannot reach Ollama");
			expect(reasonOf(refused)).toContain("Ollama ist unter http://127.0.0.1:9 nicht erreichbar");
		} finally {
			interfaceLanguage.value = "en";
		}
	});
});
