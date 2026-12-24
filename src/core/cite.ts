// The times of a summary whose model left them out. Small chat models, the ones that fit a laptop
// with 8 GB, write a usable summary and cite nothing (qwen3.5:2b on two benchmark lectures: 0 of 30
// and 0 of 46 points). The transcript says when everything was said, so the paragraph a point comes
// from is found by its words: no second request, and no time that is not in the transcript. A point
// no paragraph stands out for stays without one. The next larger models cite, and now and then the
// wrong paragraph (qwen3.5:4b: 23 of 316 times in six summaries); a time
// where nothing of the point was said is corrected the same way. Pure.

import { checkCitation, cleanSentence, contentWords, extractCitations, parseTranscriptLines, sharesContentWord, wordsMatch, type Citation } from "./faithfulness";
import { formatTimestamp } from "./notes";
import { indentOf } from "./sectioned";

/** At least this many words of the point must be in the paragraph … */
const MIN_WORDS = 2;
/** … and they must carry this share of the point's weight (a word counts for more the fewer paragraphs hold it). */
const MIN_SHARE = 0.35;

/** Sections that are about the whole lecture, or not about what was said: they cite nothing. */
const UNCITED_SECTION = /^\s*#{1,6}\s+(?:in one sentence|overview|questions to review|left out of this summary)\b/i;
const HEADING = /^\s*#{1,6}\s/;
const BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/;
/** The bold words a point starts with. Not those of a task: there it is the name of who does it. */
const TERM = /^\s*(?:[-*+]|\d+[.)])\s+\*\*(.+?)\*\*/;

export interface CitedSummary {
	text: string;
	/** How many points were given a time. */
	added: number;
	/** How many points had a time at which nothing of them was said, and got another. */
	corrected: number;
}

/** Gives every point without a time, or with a wrong one, the start of the transcript paragraph that holds its words. */
export function citeFromTranscript(summary: string, transcript: string): CitedSummary {
	const paragraphs = parseTranscriptLines(transcript);
	const lines = summary.split("\n");
	if (paragraphs.length === 0) return { text: summary, added: 0, corrected: 0 };
	/** The paragraphs each word of the transcript is in. */
	const holders = new Map<string, number[]>();
	paragraphs.forEach((p, i) => {
		for (const word of contentWords(p.text)) {
			const at = holders.get(word);
			if (at) at.push(i);
			else holders.set(word, [i]);
		}
	});
	const found = new Map<string, Set<number>>();
	const paragraphsWith = (word: string): Set<number> => {
		let at = found.get(word);
		if (!at) {
			at = new Set<number>();
			for (const [said, where] of holders) if (wordsMatch(word, said)) for (const i of where) at.add(i);
			found.set(word, at);
		}
		return at;
	};
	/** `term`: what the point defines or is headed with; a paragraph that holds all of it needs no more. */
	const timeOf = (point: string, term: string): number | null => {
		const named = [...contentWords(term)].map(paragraphsWith);
		const score = new Array<number>(paragraphs.length).fill(0);
		const words = new Array<number>(paragraphs.length).fill(0);
		let total = 0;
		for (const word of contentWords(point)) {
			const at = paragraphsWith(word);
			const weight = Math.log(1 + paragraphs.length / Math.max(1, at.size));
			total += weight;
			for (const i of at) {
				score[i] = (score[i] ?? 0) + weight;
				words[i] = (words[i] ?? 0) + 1;
			}
		}
		// The first of equals: where it was said first.
		const bestOf = (some: (i: number) => boolean): number => score.reduce((best, s, i) => (some(i) && s > (score[best] ?? 0) + 1e-9 ? i : best), -1);
		const best = bestOf(() => true);
		if (best >= 0 && (words[best] ?? 0) >= MIN_WORDS && (score[best] ?? 0) >= total * MIN_SHARE) return paragraphs[best]?.sec ?? null;
		const said = named.length > 0 ? bestOf((i) => named.every((at) => at.has(i))) : -1;
		return said >= 0 && (words[said] ?? 0) >= MIN_WORDS ? (paragraphs[said]?.sec ?? null) : null;
	};
	/** Nothing of the point is said around the time, nor in the paragraph the time falls into. */
	const isWrong = (c: Citation): boolean => {
		const during = paragraphs.reduce<string>((text, p) => (p.sec <= c.sec ? p.text : text), "");
		return !checkCitation(c, paragraphs).supported && !sharesContentWord(c.sentence, during);
	};
	let added = 0;
	let corrected = 0;
	let skip = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (HEADING.test(line)) skip = UNCITED_SECTION.test(line);
		if (skip || !BULLET.test(line)) continue;
		// The lines indented under a point belong to it.
		let end = i + 1;
		while (end < lines.length && (lines[end] ?? "").trim() && indentOf(lines[end] ?? "") > indentOf(line) && !HEADING.test(lines[end] ?? "")) end++;
		const point = lines.slice(i, end);
		const cited = extractCitations(point.join("\n"));
		const wrong = cited.length === 1 && cited[0] && isWrong(cited[0]) ? cited[0].raw : null;
		if (cited.length === 0 || wrong) {
			const sec = timeOf(point.map(cleanSentence).join(" "), TERM.exec(line)?.[1] ?? "");
			if (sec !== null && wrong) {
				for (let k = i; k < end; k++) lines[k] = (lines[k] ?? "").replace(wrong, `[${formatTimestamp(sec)}]`);
				corrected++;
			} else if (sec !== null) {
				lines[i] = `${line.trimEnd()} [${formatTimestamp(sec)}]`;
				added++;
			}
		}
		i = end - 1;
	}
	return { text: lines.join("\n"), added, corrected };
}
