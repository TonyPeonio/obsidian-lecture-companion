// Decks a student puts into the Slides section themself (dragged in from the computer, or from the
// vault): their text goes under them, folded up, exactly as under a deck from the course site. The
// summary, the slide links and the course vocabulary read that text and never the file, so without it
// a deck of one's own is only a picture in the note. Pure functions; the plugin reads the files.

import { deckOfLine } from "./align";
import { slideTextCallout } from "./notes";

/** Longer than any deck: a whole textbook would make the note too heavy to open. */
export const MAX_DECK_TEXT = 400_000;

const TEXT_LINE = /^\s*>.*(?:\[!note\][-+]? Slide text: |--- (?:Page|Slide) \d+ ---)/;

/** A deck by its file name: the embed may have the folder in it where the link below it does not. */
function key(deck: string): string {
	return (deck.split("/").pop() ?? deck).toLowerCase();
}

/** The decks (PDF or .pptx) of a Slides section that have no text under them, as their links name them. */
export function decksWithoutText(slides: string): string[] {
	const decks = new Map<string, { link: string; text: boolean }>();
	let here: { link: string; text: boolean } | undefined;
	for (const line of slides.split("\n")) {
		const link = deckOfLine(line);
		if (link) {
			here = decks.get(key(link)) ?? { link, text: false };
			decks.set(key(link), here);
		} else if (here && TEXT_LINE.test(line)) here.text = true;
	}
	return [...decks.values()].filter((d) => !d.text && /\.(?:pdf|pptx)$/i.test(d.link)).map((d) => d.link);
}

/** Whether what was read from a file can be used: a scan has pages but no words, and a book is not a deck. */
export function usableDeckText(text: string | null): text is string {
	return !!text && text.length <= MAX_DECK_TEXT && /[\p{L}\p{N}]/u.test(text.replace(/^--- (?:Page|Slide) \d+ ---$/gm, ""));
}

/** The Slides section with a deck's text under it; null when the deck is gone from it or has its text by now. */
export function addDeckText(slides: string, link: string, title: string, text: string): string | null {
	if (!decksWithoutText(slides).some((d) => key(d) === key(link))) return null;
	const lines = slides.split("\n");
	const isDeck = (line: string | undefined): boolean => {
		const deck = line === undefined ? null : deckOfLine(line);
		return deck !== null && key(deck) === key(link);
	};
	let at = lines.findIndex((line) => isDeck(line));
	while (isDeck(lines[at + 1])) at++;
	const rest = lines.slice(at + 1);
	return [...lines.slice(0, at + 1), "", ...slideTextCallout(title, text), ...(rest.length > 0 && rest[0]?.trim() ? [""] : []), ...rest].join("\n");
}
