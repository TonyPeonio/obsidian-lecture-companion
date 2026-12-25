// The languages a lecture can be in, for the question in the setup, and whether a Whisper model knows
// the one that was chosen: the `.en` models know English only and write everything else down as if it
// were English. Pure.

/** Whisper recognizes the language itself, for each request anew. */
export const SEVERAL_LANGUAGES = "auto";

/**
 * Whisper's codes and their English names: the languages OpenAI lists as supported, which is where the
 * full model gets more than half of the words right. It knows about forty more, which can still be
 * typed into the settings.
 */
export const SPEECH_LANGUAGES: Readonly<Record<string, string>> = {
	af: "Afrikaans", ar: "Arabic", hy: "Armenian", az: "Azerbaijani", be: "Belarusian", bs: "Bosnian", bg: "Bulgarian", ca: "Catalan",
	zh: "Chinese", hr: "Croatian", cs: "Czech", da: "Danish", nl: "Dutch", en: "English", et: "Estonian", fi: "Finnish", fr: "French",
	gl: "Galician", de: "German", el: "Greek", he: "Hebrew", hi: "Hindi", hu: "Hungarian", is: "Icelandic", id: "Indonesian",
	it: "Italian", ja: "Japanese", kn: "Kannada", kk: "Kazakh", ko: "Korean", lv: "Latvian", lt: "Lithuanian", mk: "Macedonian",
	ms: "Malay", mi: "Maori", mr: "Marathi", ne: "Nepali", no: "Norwegian", fa: "Persian", pl: "Polish", pt: "Portuguese",
	ro: "Romanian", ru: "Russian", sr: "Serbian", sk: "Slovak", sl: "Slovenian", es: "Spanish", sw: "Swahili", sv: "Swedish",
	tl: "Tagalog", ta: "Tamil", th: "Thai", tr: "Turkish", uk: "Ukrainian", ur: "Urdu", vi: "Vietnamese", cy: "Welsh",
};

/** The setting as one of the codes: it can be typed, so also "DE" and "German". What is not known stays as it is. */
export function speechCode(setting: string): string {
	const typed = setting.trim().toLowerCase();
	if (!typed) return "en";
	return Object.keys(SPEECH_LANGUAGES).find((code) => code === typed || SPEECH_LANGUAGES[code]?.toLowerCase() === typed) ?? typed;
}

/** The language Obsidian is shown in, as one of the codes; "" when Whisper has none for it. */
export function interfaceCode(locale: string): string {
	const code = locale.toLowerCase().split(/[-_]/)[0] ?? "";
	const known = code === "nb" || code === "nn" ? "no" : code;
	return known in SPEECH_LANGUAGES ? known : "";
}

/**
 * What the setup offers, most likely first: the language Obsidian is in, English, several languages,
 * then the others by name. A code that was typed into the settings and is not on the list is kept.
 */
export function languageChoices(setting: string, locale: string, several: string, nameOf = (_code: string, english: string): string => english): { code: string; name: string }[] {
	const first = [...new Set([interfaceCode(locale), "en"])].filter((code) => code !== "");
	const named = (code: string): { code: string; name: string } => ({ code, name: nameOf(code, SPEECH_LANGUAGES[code] ?? code) });
	const rest = Object.keys(SPEECH_LANGUAGES).filter((code) => !first.includes(code)).map(named).sort((a, b) => a.name.localeCompare(b.name, locale || "en"));
	const choices = [...first.map(named), { code: SEVERAL_LANGUAGES, name: several }, ...rest];
	const now = speechCode(setting);
	return choices.some((c) => c.code === now) ? choices : [named(now), ...choices];
}

/** Whether the model can write down lectures in this language. */
export function knowsLanguage(model: string, setting: string): boolean {
	return !model.includes(".en") || speechCode(setting) === "en";
}

/** In place of a model that knows English only: one that takes no longer and knows all languages. */
export function forEveryLanguage(model: string): string {
	if (!model.includes(".en")) return model;
	// The large turbo model reads speech quicker than the medium one, and better.
	return model.startsWith("medium") ? "large-v3-turbo-q8_0" : model.startsWith("small") ? "small-q8_0" : model.replace(".en", "");
}
