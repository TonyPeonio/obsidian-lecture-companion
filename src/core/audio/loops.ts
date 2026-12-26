import type { TranscriptSegment } from "./pipeline";

// Whisper is given the end of the transcript so far (and the course glossary) as its prompt, and
// now and then it answers with the prompt instead of the audio: the last sentence it was shown,
// often many times over ("Professor, what happens if some of the edges are negative?" six times
// for a five-second chunk that said "Good question. Dijkstra's algorithm is greedy."). Fed back as
// the next prompt, such an answer makes the next chunk do the same. It also loops on a phrase of the
// chunk itself. whisper.cpp's own check for repetition lets these through: most looped answers in
// the benchmark came back in the time of a single decoding pass. The functions here recognise
// both, on words, so the pipeline can ask again without a prompt and cut what still repeats.

/** Words that repeat the ones before them, in a row, before it counts as a loop. */
export const LOOP_MIN_WORDS = 8;
/** Words at the start of an answer that are also in the prompt, in the same order, before it counts as an echo. */
export const ECHO_MIN_WORDS = 5;
/**
 * More words per second than this were not spoken. The fastest chunk of four seconds or more in the
 * benchmark (the lecture at 1.55 times the normal pace) has 5.0; the looped answers there had 5.0
 * to 13.3, so this alone does not tell a loop from speech, it only rules out the impossible.
 */
export const MAX_SPOKEN_WORDS_PER_SEC = 6;

/** The scripts written without spaces between the words. */
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
const wordsOf = new Intl.Segmenter(undefined, { granularity: "word" });

/** Words as written (with their punctuation). In scripts written without spaces, the words of Chromium's dictionary. */
export function splitWords(text: string): string[] {
	return text.split(/\s+/).filter(Boolean).flatMap((run) => {
		if (!UNSPACED.test(run)) return [run];
		const words: string[] = [];
		for (const { segment, isWordLike } of wordsOf.segment(run)) {
			if (isWordLike || words.length === 0) words.push(segment);
			else words[words.length - 1] += segment;
		}
		return words;
	});
}

/** The words as one text again: a space between two only where both are of a script that has them. */
function joinWords(words: string[]): string {
	return words.reduce((text, word, i) => text + (i === 0 || UNSPACED.test(words[i - 1] ?? "") || UNSPACED.test(word) ? "" : " ") + word, "");
}

/** A word as compared: lower case, letters and digits only. */
export function wordKey(word: string): string {
	return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function keysOf(text: string): string[] {
	return splitWords(text).map(wordKey).filter(Boolean);
}

export interface Loop {
	/** Index of the first word of the phrase that repeats. */
	start: number;
	/** Words in the phrase. */
	period: number;
	/** Index after the last repeated word; the last copy may be cut short. */
	end: number;
}

/**
 * The longest stretch in which the same phrase follows itself: at least two copies in a row and at
 * least `minRepeated` words that repeat the ones before them. Null when there is none.
 */
export function findLoop(keys: string[], minRepeated = LOOP_MIN_WORDS): Loop | null {
	let best: Loop | null = null;
	let bestRepeated = 0;
	const n = keys.length;
	for (let period = 1; period * 2 <= n; period++) {
		let run = 0;
		for (let i = 0; i + period < n; i++) {
			if (keys[i] !== keys[i + period]) {
				run = 0;
				continue;
			}
			run++;
			const runEnds = i + period + 1 >= n || keys[i + 1] !== keys[i + 1 + period];
			if (!runEnds) continue;
			if (run >= period && run >= minRepeated && run > bestRepeated) {
				best = { start: i - run + 1, period, end: i + period + 1 };
				bestRepeated = run;
			}
			run = 0;
		}
	}
	return best;
}

/**
 * Whether two answers hold the same repetition: a phrase of as many words, as many times. Asked
 * twice for the same audio, once with nothing in front of it, Whisper giving the same repetition
 * both times is what a lecturer who said the sentence twice looks like. The words themselves are
 * not compared: the answer made with the glossary may spell a term differently.
 */
export function sameLoop(a: string, b: string): boolean {
	const la = findLoop(keysOf(a));
	const lb = findLoop(keysOf(b));
	return la !== null && lb !== null && la.period === lb.period && la.end - la.start === lb.end - lb.start;
}

/**
 * Keeps the first copy of every looped phrase and removes the others. A last copy that was cut
 * short goes too when the text ends in it; when other words follow it, it is the start of the next
 * sentence ("X. X. The cell is…" after "The cell is the unit of life." twice) and stays. Segments
 * keep their times; one left without words is dropped. `removed` is the number of words taken out
 * (0: nothing looped, and the segments are returned as they came).
 */
export function collapseLoops(segments: TranscriptSegment[], minRepeated = LOOP_MIN_WORDS): { segments: TranscriptSegment[]; removed: number } {
	const words: { seg: number; text: string }[] = [];
	segments.forEach((s, seg) => {
		for (const text of splitWords(s.text)) words.push({ seg, text });
	});
	let removed = 0;
	// One pass per loop; a chunk holds at most a few hundred words, so this ends quickly.
	for (let pass = 0; pass < 50; pass++) {
		const loop = findLoop(words.map((w) => wordKey(w.text)), minRepeated);
		if (!loop) break;
		const repeated = loop.end - loop.start - loop.period;
		const extra = loop.end === words.length ? repeated : repeated - (repeated % loop.period);
		words.splice(loop.start + loop.period, extra);
		removed += extra;
	}
	if (removed === 0) return { segments, removed };
	const out: TranscriptSegment[] = [];
	segments.forEach((s, seg) => {
		const text = joinWords(words.filter((w) => w.seg === seg).map((w) => w.text));
		if (text) out.push({ ...s, text });
	});
	return { segments: out, removed };
}

/** How many words loop in these segments (what `collapseLoops` would remove). */
export function loopedWords(segments: TranscriptSegment[]): number {
	return collapseLoops(segments).removed;
}

/**
 * How many words at the start of `text` repeat a run of words of `prompt`, in order: 7 for
 * "Professor, what happens if some of the edges…" after a prompt ending in "Professor, what happens
 * if some of the edge weights are negative?".
 */
export function echoedWords(text: string, prompt: string): number {
	const t = keysOf(text);
	const p = keysOf(prompt);
	let best = 0;
	for (let i = 0; i < p.length && best < t.length; i++) {
		let k = 0;
		while (k < t.length && i + k < p.length && t[k] === p[i + k]) k++;
		if (k > best) best = k;
	}
	return best;
}

/** Whether two texts begin with the same `count` words. */
export function sameStart(a: string, b: string, count: number): boolean {
	const ka = keysOf(a);
	const kb = keysOf(b);
	if (ka.length < count || kb.length < count) return false;
	for (let i = 0; i < count; i++) if (ka[i] !== kb[i]) return false;
	return true;
}

/**
 * The end of the transcript for Whisper's prompt: the last `chars` characters, starting at a word.
 * A prompt that begins inside a word ("sts still disagree about it") is not text Whisper was
 * trained to continue, and it has been seen to come back as the start of the answer.
 */
export function promptTail(text: string, chars: number): string {
	if (chars <= 0) return "";
	if (text.length <= chars) return text.trim();
	const cut = text.slice(-chars);
	const insideWord = /\S/.test(text.charAt(text.length - chars - 1)) && /^\S/.test(cut);
	if (!insideWord) return cut.trim();
	const space = cut.search(/\s/);
	// No space at all: a script written without them, or one very long word. Kept as it is.
	return (space < 0 ? cut : cut.slice(space + 1)).trim();
}
