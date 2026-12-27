// Captions and transcripts that already exist: the .vtt a Zoom, Teams or Panopto recording comes
// with, an .srt or .sbv file, and the text YouTube shows under "Show transcript". They become the
// same transcript a recording does, so a lecture can be summarized without Whisper. Pure.

import type { TranscriptSegment } from "./audio/pipeline";
import { parseTimestamp } from "./transcript";

export const CAPTION_EXTENSIONS = ["vtt", "srt", "sbv"] as const;

export function isCaptionFile(name: string): boolean {
	return new RegExp(`\\.(?:${CAPTION_EXTENSIONS.join("|")})$`, "i").test(name.trim());
}

interface Cue {
	start: number;
	end: number;
	text: string;
	speaker?: string;
}

/** `00:01:02.500`, `1:02,5`, `0:00:01.000`, `62.5` hours optional. Seconds, or null. */
function clock(text: string): number | null {
	const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(text.trim());
	if (!m) return null;
	return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(`0.${m[4]}`) : 0);
}

const ARROW = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)/;
const SBV = /^\s*(\d+:\d{2}:\d{2}\.\d{1,3}),(\d+:\d{2}:\d{2}\.\d{1,3})\s*$/;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "" };

/** Cue text without tags (`<c>`, `<i>`, karaoke times), styling braces and entities. */
function cleanCue(text: string): string {
	return text
		.replace(/<[^>]*>/g, "")
		.replace(/\{\\[^}]*\}/g, "")
		.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
			if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? whole;
			const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		})
		.replace(/\s+/g, " ")
		.trim();
}

/** Text that is only a sound ("[Music]", "(applause)"). */
const SOUND = /^(?:[[(][^\])]*[\])]|[♪♫\s]+)$/;

function cueBlocks(lines: string[], time: RegExp): Cue[] {
	const cues: Cue[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = time.exec(lines[i] ?? "");
		const start = m ? clock(m[1] ?? "") : null;
		const end = m ? clock(m[2] ?? "") : null;
		if (start === null || end === null) continue;
		const body: string[] = [];
		// A cue ends at an empty line. YouTube writes a line with one space inside a cue: not empty.
		while (i + 1 < lines.length && lines[i + 1] !== "" && !time.test(lines[i + 1] ?? "")) body.push(lines[++i] ?? "");
		// A cue directly followed by the next one's number, with no empty line between them.
		if (time.test(lines[i + 1] ?? "") && /^\d+$/.test((body[body.length - 1] ?? "").trim())) body.pop();
		const voice = /^\s*<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(body[0] ?? "")?.[1]?.trim();
		cues.push({ start, end: Math.max(start, end), text: body.map(cleanCue).filter(Boolean).join("\n"), ...(voice ? { speaker: voice } : {}) });
	}
	return cues;
}

/** "3 seconds", "1 minute, 5 seconds": what YouTube's panel copies beside each time for screen readers. */
const SPOKEN_TIME = /^(?:\d+\s*(?:hours?|minutes?|seconds?)[,\s]*)+$/i;

/**
 * The same in the language of the page ("1 Minute, 5 Sekunden", "1分钟5秒钟"): its numbers are the parts
 * of the time above it, with hardly a word between them.
 */
function isSpokenTime(line: string, at: number): boolean {
	const said = (line.match(/\d+/g) ?? []).map(Number).filter((n) => n > 0);
	const parts = [Math.floor(at / 3600), Math.floor(at / 60) % 60, at % 60].filter((n) => n > 0);
	return said.length > 0 && said.join() === parts.join() && line.replace(/\d+/g, " ").split(/\s+/).filter(Boolean).length < 2 * said.length;
}

/** The longest a line can take to say, in seconds: a very slow speaker, and a breath. */
const longestSaid = (text: string): number => 5 + text.split(/\s+/).filter(Boolean).length * 0.6;

/** "Ada Lovelace   0:03", with the words below it: how Teams, Word and Otter write a transcript. */
const NAMED_TIME = /^(\p{L}[^\t]{0,60}?)(?:[ \u00a0]{2,}|\s*\t\s*)((?:\d{1,2}:)?\d{1,3}:\d{2})$/u;

/**
 * "Ada Lovelace", below it "0:03", below that the words: how the web pages of Teams and Zoom copy a transcript.
 * Gives the lines that are such names, by their place; empty when it is another kind. Every time then has a line
 * above it that is no sentence, there are words and the next name between two times, and names come again.
 */
function namesAbove(said: string[]): Set<number> {
	const times = said.flatMap((line, i) => (/^(?:\d{1,2}:)?\d{1,3}:\d{2}$/.test(line) ? [i] : []));
	const names = times.map((at) => said[at - 1] ?? "");
	const apart = times.every((at, i) => i === 0 || at - (times[i - 1] ?? 0) >= 3);
	if (times.length < 3 || !apart || !names.every((n) => /^\p{L}[^\t]{0,60}[^\s.!?,;:…]$/u.test(n)) || new Set(names).size * 2 > names.length) return new Set();
	return new Set(times.map((at) => at - 1));
}

/** Lines that begin with, or consist of, a time: `0:00` then the words, or `0:00 the words`. */
function pastedLines(lines: string[]): Cue[] {
	const cues: Cue[] = [];
	const TIMED = /^[[(]?((?:\d{1,2}:)?\d{1,3}:\d{2})[\])]?(?:\s*[-–—:]?\s+(.*))?$/;
	const said = lines.map((l) => l.trim()).filter((l) => l && !SPOKEN_TIME.test(l));
	const names = namesAbove(said);
	for (const [i, line] of said.entries()) {
		if (names.has(i)) continue;
		// Below the time, once more for screen readers: "Ada Lovelace 0 minutes 3 seconds".
		const name = names.has(i - 2) ? (said[i - 2] ?? "") : "";
		if (name && line.startsWith(name) && SPOKEN_TIME.test(line.slice(name.length).trim())) continue;
		const by = NAMED_TIME.exec(line);
		const since = by ? parseTimestamp(by[2] ?? "") : null;
		if (by && since !== null) {
			cues.push({ start: since, end: since, text: "", speaker: (by[1] ?? "").trim() });
			continue;
		}
		const m = TIMED.exec(line);
		const at = m ? parseTimestamp(m[1] ?? "") : null;
		if (m && at !== null) {
			const speaker = names.has(i - 1) ? said[i - 1] : undefined;
			cues.push({ start: at, end: at, text: cleanCue((m[2] ?? "").replace(/^(?:\d+\s*(?:hours?|minutes?|seconds?)[,\s]*)+/i, "")), ...(speaker ? { speaker } : {}) });
			continue;
		}
		const last = cues[cues.length - 1];
		// Only with words after it: "4 steps" at 0:04, alone, is what was said.
		const next = said[i + 1];
		if (last && !last.text && next !== undefined && !TIMED.test(next) && isSpokenTime(line, last.start)) continue;
		if (last) last.text = `${last.text} ${cleanCue(line)}`.trim();
	}
	// No end is given. The next line's time is one only when the words can fill the time until then:
	// after a pause they would otherwise run on into the next paragraph, which has a time of its own.
	cues.forEach((c, i) => (c.end = Math.max(c.start, Math.min(cues[i + 1]?.start ?? c.start + 5, c.start + longestSaid(c.text)))));
	return cues;
}

/**
 * Captions that roll (YouTube's automatic ones) repeat the line before in every cue. Only the
 * lines a cue adds are kept. Lines are compared, not words: a lecturer who says a sentence twice
 * says it in two cues with something of their own.
 */
function withoutRollingLines(cues: Cue[]): Cue[] {
	const out: Cue[] = [];
	let before: string[] = [];
	for (const cue of cues) {
		const lines = cue.text.split("\n").filter(Boolean);
		const touching = out.length > 0 && cue.start - (out[out.length - 1]?.end ?? 0) < 0.5;
		let overlap = 0;
		if (touching) {
			for (let n = Math.min(before.length, lines.length); n > 0; n--) {
				if (before.slice(-n).join("\n") === lines.slice(0, n).join("\n")) {
					overlap = n;
					break;
				}
			}
		}
		const added = lines.slice(overlap);
		if (lines.length > 0) before = lines;
		if (added.length > 0) out.push({ ...cue, text: added.join(" ") });
		else if (touching && lines.length > 0) (out[out.length - 1]).end = cue.end;
	}
	return out;
}

/** Zoom writes the speaker into the text ("Ada Lovelace: Good morning"). Taken for a name only when it opens several cues. */
function namedSpeakers(cues: Cue[]): Cue[] {
	const name = /^(\p{Lu}[\p{L}.'’-]*(?: [\p{L}\d.'’()-]+){0,4}): (?=\S)/u;
	const counts = new Map<string, number>();
	for (const c of cues) {
		const who = name.exec(c.text)?.[1];
		if (who) counts.set(who, (counts.get(who) ?? 0) + 1);
	}
	// One name, and most lines without any: it tells that person from the one who has none, and stays in
	// the text. Zoom names every line: there the few without a name are one the pattern does not know.
	const named = [...counts.values()].filter((n) => n >= 3);
	const said = cues.filter((c) => c.text && !SOUND.test(c.text));
	if (named.length === 1 && (named[0] ?? 0) * 2 <= said.length && said.some((c) => !c.speaker && !name.test(c.text))) return cues;
	return cues.map((c) => {
		const who = c.speaker ? undefined : name.exec(c.text)?.[1];
		return who && (counts.get(who) ?? 0) >= 3 ? { ...c, speaker: who, text: c.text.slice(who.length + 2) } : c;
	});
}

export interface ParsedCaptions {
	segments: TranscriptSegment[];
	/** The names of the people who speak, in the order they first do; empty when the file does not say. */
	speakers: string[];
}

/**
 * Captions as transcript segments, or null when the text is not captions. `strict`: the text was
 * pasted and could be anything, so a list of times counts only when it looks like a transcript
 * (at least five of them, in order, and nothing much before the first).
 */
export function parseCaptions(text: string, strict = false): ParsedCaptions | null {
	const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
	let cues = cueBlocks(lines, ARROW);
	if (cues.length === 0) cues = cueBlocks(lines, SBV);
	if (cues.length === 0) {
		cues = pastedLines(lines);
		const first = lines.findIndex((l) => /^\s*[[(]?(?:\d{1,2}:)?\d{1,3}:\d{2}[\])]?(?:\s|$)/.test(l) || NAMED_TIME.test(l.trim()));
		const ordered = cues.every((c, i) => i === 0 || c.start >= (cues[i - 1]?.start ?? 0));
		// "Lunch   12:30" is a line of a timetable: only a time with words counts, and a name only when it speaks twice.
		const names = cues.map((c) => c.speaker);
		const spoken = cues.filter((c) => c.text && (!c.speaker || names.indexOf(c.speaker) !== names.lastIndexOf(c.speaker)));
		if (strict && (spoken.length < 5 || !ordered || first > 5)) return null;
	}
	cues = namedSpeakers(withoutRollingLines(cues)).filter((c) => c.text && !SOUND.test(c.text));
	if (cues.length === 0) return null;
	const speakers = [...new Set(cues.map((c) => c.speaker).filter((s): s is string => !!s))];
	let last: string | undefined;
	const segments = cues.map((c): TranscriptSegment => {
		// The name only where the speaker changes, and not at all when one person speaks throughout.
		const say = speakers.length > 1 && c.speaker !== undefined && c.speaker !== last;
		if (c.speaker !== undefined) last = c.speaker;
		return { start: c.start, end: c.end, text: say ? `${c.speaker}: ${c.text}` : c.text };
	});
	return { segments, speakers };
}
