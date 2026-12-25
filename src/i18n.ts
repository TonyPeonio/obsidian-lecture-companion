// A small translation layer. `t("panel.record")` looks the key up in the dictionary for
// Obsidian's interface language and falls back to English; `{name}` placeholders are filled from
// `vars`. The setup, the panel, their dialogs and messages are translated; the settings are English,
// so a translation names a setting by its English name. To add a language, copy `EN` in i18n-en.ts
// (without the `h.` keys), translate the values, and register it in LOCALES (docs/development.md).

import { getLanguage } from "obsidian";
import { DE } from "./i18n-de";
import { EN, fill, type MessageKey, type Messages, type Said, type Vars } from "./i18n-en";
import { ES } from "./i18n-es";
import { FR } from "./i18n-fr";
import { PT_BR } from "./i18n-pt-br";
import { ZH } from "./i18n-zh";

export type { MessageKey } from "./i18n-en";

export const LOCALES: Readonly<Record<string, Partial<Messages>>> = {
	en: EN,
	de: DE,
	es: ES,
	fr: FR,
	pt: PT_BR,
	zh: ZH,
	// Written in simplified characters: not for those who chose the traditional ones.
	"zh-tw": EN,
};

/** Obsidian's interface language ("en" when it cannot be read). */
export function currentLocale(): string {
	try {
		return getLanguage().toLowerCase();
	} catch {
		return "en";
	}
}

function dictionary(locale: string): Partial<Messages> {
	return LOCALES[locale] ?? LOCALES[locale.split("-")[0] ?? ""] ?? EN;
}

export function translate(locale: string, key: MessageKey, vars?: Vars): string {
	return fill(dictionary(locale)[key] ?? EN[key] ?? key, vars);
}

export function t(key: MessageKey, vars?: Vars): string {
	return translate(currentLocale(), key, vars);
}

/** What went wrong, in the interface's language where the error has a text of the plugin's own (`said`). */
export function reasonOf(err: unknown): string {
	const said = (err as { said?: Said } | null)?.said;
	return said ? t(said.key, said.vars) : err instanceof Error ? err.message : String(err);
}

/** The locale for dates in a sentence of the interface; undefined where that sentence is English. */
export function dateLocale(): string | undefined {
	const locale = currentLocale();
	return dictionary(locale) === EN ? undefined : locale;
}

/** The name of a language in the interface's language, or `english` where the interface is English. */
export function languageName(code: string, english: string, locale = currentLocale()): string {
	if (dictionary(locale) === EN) return english;
	try {
		const name = new Intl.DisplayNames([locale], { type: "language", fallback: "none" }).of(code);
		return name ? name.charAt(0).toLocaleUpperCase(locale) + name.slice(1) : english;
	} catch {
		return english;
	}
}
