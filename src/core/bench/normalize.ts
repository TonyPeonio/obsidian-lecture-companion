// Text normalisation for the transcription benchmark (`npm run bench:transcribe`). A word error
// rate is only meaningful when the reference and the transcript are brought to the same written
// form first: Whisper writes "3.2 billion", "1959" and "Dijkstra's" where a script may say
// "three point two billion", "nineteen fifty-nine" and "Dijkstra's". The rules are listed in
// bench/README.md; change NORMALIZATION_VERSION when they change, because results made with
// different rules cannot be compared. Pure string functions.

/** Bumped whenever a rule below changes. Stored in every result file. */
export const NORMALIZATION_VERSION = 1;

const UNITS: Record<string, number> = {
	zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
	eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALES: Record<string, number> = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const ORDINAL_UNITS: Record<string, number> = {
	first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
	eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19,
};
const ORDINAL_TENS: Record<string, number> = {
	twentieth: 20, thirtieth: 30, fortieth: 40, fiftieth: 50, sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90,
};
const ORDINAL_SCALES: Record<string, number> = { hundredth: 100, thousandth: 1e3, millionth: 1e6, billionth: 1e9 };

/** Hesitation sounds a transcriber may or may not write down; never counted. */
const FILLERS = new Set(["um", "umm", "uh", "uhh", "uhm", "erm", "hmm", "mhm"]);

/** Spellings that mean the same word. Kept deliberately short. */
const EQUIVALENT: Record<string, string[]> = {
	ok: ["okay"],
	alright: ["all", "right"],
	vs: ["versus"],
	dr: ["doctor"],
	mr: ["mister"],
	etc: ["et", "cetera"],
};

interface RawToken {
	text: string;
	/** Punctuation (comma, full stop, …) stood between this token and the next: a number phrase may not continue across it. */
	breakAfter: boolean;
}

/**
 * Lower-cases, strips punctuation and splits into word tokens, remembering where punctuation
 * stood so "twenty, thirty" is not later read as the year 2030.
 */
function rawTokens(text: string): RawToken[] {
	// Compatibility forms unified and accents dropped: "Schrödinger" and "Schrodinger" are the same word.
	let s = text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
	s = s.replace(/[‘’ʼ`]/g, "'");
	// Non-speech annotations: [BLANK_AUDIO], [laughter].
	s = s.replace(/\[[^\]]*\]/g, " ");
	// 1,000 -> 1000 and 10:30 -> 1030 (spoken "ten thirty"), before commas and colons become breaks.
	s = s.replace(/(\d),(?=\d{3}(?!\d))/g, "$1");
	s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, "$1$2");
	s = s.replace(/&/g, " and ").replace(/%/g, " percent ").replace(/\+/g, " plus ").replace(/=/g, " equals ").replace(/°/g, " degrees ");
	// Possessives and contractions keep their letters: "dijkstra's" -> "dijkstras", "it's" -> "its".
	s = s.replace(/(\p{L})'(?=\p{L})/gu, "$1");
	const out: RawToken[] = [];
	const re = /\d+(?:\.\d+)+|[\p{L}\p{N}]+/gu;
	let m: RegExpExecArray | null;
	let lastEnd = 0;
	while ((m = re.exec(s)) !== null) {
		const prev = out[out.length - 1];
		if (prev) prev.breakAfter = /[,.;:!?()"]/.test(s.slice(lastEnd, m.index));
		out.push({ text: m[0], breakAfter: false });
		lastEnd = m.index + m[0].length;
	}
	return out;
}

function isDigits(t: string): boolean {
	return /^\d+$/.test(t);
}

function isDecimal(t: string): boolean {
	return /^\d+\.\d+$/.test(t);
}

/** Formats a non-negative value: integers in full, everything else as JavaScript prints it. */
function formatNumber(n: number): string {
	return Number.isInteger(n) ? n.toFixed(0) : String(n);
}

interface ParsedNumber {
	/** Tokens to emit in place of the phrase. */
	out: string[];
	/** How many input tokens the phrase used. */
	used: number;
}

/**
 * Reads one number phrase starting at `i`: "three", "twenty-one", "one hundred and five",
 * "nineteen fifty nine" (a year), "three point one four", "2 million", "twenty first".
 * Returns null when `tokens[i]` does not start a number.
 */
function parseNumberAt(tokens: RawToken[], i: number): ParsedNumber | null {
	let pos = i;
	let total = 0; // completed scale groups (… thousand, … million)
	let current = 0; // the group being read (0-999)
	let seen = false;
	let decimalBase: string | null = null; // a digit token with a fraction that started the phrase ("3.2 billion")
	type Kind = "none" | "unit" | "teen" | "tens" | "tensunit" | "hundred" | "scale" | "digits";
	let last: Kind = "none";
	let pair = false; // a year-style pair ("nineteen | fifty nine") has been opened
	let ordinal = false;

	const peek = (k: number): RawToken | undefined => tokens[pos + k];
	const canContinue = (): boolean => pos === i || !(tokens[pos - 1]?.breakAfter ?? true);

	while (pos < tokens.length && canContinue()) {
		const tok = tokens[pos];
		if (!tok) break;
		const w = tok.text;
		if (pos === i && (isDigits(w) || isDecimal(w))) {
			// Digits only matter here when a scale word follows: "3 billion", "3.2 million", "5 hundred".
			const next = peek(1);
			const hundredNext = next?.text === "hundred" && isDigits(w) && Number(w) > 0 && Number(w) < 100;
			if (tok.breakAfter || !next || (SCALES[next.text] === undefined && !hundredNext)) return null;
			if (isDecimal(w)) decimalBase = w;
			else current = Number(w);
			seen = true;
			last = "digits";
			pos++;
			continue;
		}
		if (w === "a" && pos === i) {
			// "a hundred", "a thousand", "a million" are 100, 1000, 1000000.
			const next = peek(1);
			if (tok.breakAfter || !next || (next.text !== "hundred" && SCALES[next.text] === undefined)) return null;
			current = 1;
			seen = true;
			last = "unit";
			pos++;
			continue;
		}
		const unit = UNITS[w];
		const tens = TENS[w];
		const scale = SCALES[w];
		const ordUnit = ORDINAL_UNITS[w];
		const ordTens = ORDINAL_TENS[w];
		const ordScale = ORDINAL_SCALES[w];
		if (unit !== undefined && unit < 10) {
			if (last === "none" || last === "tens" || last === "hundred" || last === "scale") {
				current += unit;
				last = last === "tens" ? "tensunit" : "unit";
			} else break;
		} else if (unit !== undefined) {
			// ten … nineteen
			if (last === "none" || last === "hundred" || last === "scale") {
				current += unit;
				last = "teen";
			} else if (!pair && total === 0 && current >= 10 && current <= 99 && (last === "teen" || last === "tens" || last === "tensunit")) {
				current = current * 100 + unit;
				pair = true;
				last = "teen";
			} else break;
		} else if (tens !== undefined) {
			if (last === "none" || last === "hundred" || last === "scale") {
				current += tens;
				last = "tens";
			} else if (!pair && total === 0 && current >= 10 && current <= 99 && (last === "teen" || last === "tens" || last === "tensunit")) {
				current = current * 100 + tens;
				pair = true;
				last = "tens";
			} else break;
		} else if (w === "hundred") {
			if (last === "none") {
				current = 100;
			} else if ((last === "unit" || last === "teen" || last === "tens" || last === "tensunit" || last === "digits") && current > 0 && current < 100 && !pair) {
				current *= 100;
			} else break;
			last = "hundred";
		} else if (scale !== undefined) {
			if (last === "scale") break;
			if (decimalBase !== null) {
				const product = Number(decimalBase) * scale;
				if (Math.abs(product - Math.round(product)) > 1e-6) break;
				total += Math.round(product);
				decimalBase = null;
			} else {
				total += (last === "none" ? 1 : current) * scale;
			}
			current = 0;
			last = "scale";
		} else if (w === "and") {
			// "one hundred and five", "two thousand and six": only between a scale and more number words.
			const next = peek(1);
			if ((last !== "hundred" && last !== "scale") || tok.breakAfter || !next) break;
			if (UNITS[next.text] === undefined && TENS[next.text] === undefined && ORDINAL_UNITS[next.text] === undefined && ORDINAL_TENS[next.text] === undefined) break;
			pos++;
			continue;
		} else if (ordUnit !== undefined) {
			const fits = ordUnit < 10 ? last === "none" || last === "tens" || last === "hundred" || last === "scale" : last === "none" || last === "hundred" || last === "scale";
			if (!fits) break;
			current += ordUnit;
			ordinal = true;
			seen = true;
			pos++;
			break;
		} else if (ordTens !== undefined) {
			if (!(last === "none" || last === "hundred" || last === "scale")) break;
			current += ordTens;
			ordinal = true;
			seen = true;
			pos++;
			break;
		} else if (ordScale !== undefined) {
			if (last === "none") current = ordScale;
			else if (last === "unit" || last === "teen" || last === "tens" || last === "tensunit") current *= ordScale;
			else break;
			ordinal = true;
			seen = true;
			pos++;
			break;
		} else break;
		seen = true;
		pos++;
	}
	if (!seen || decimalBase !== null) return null;
	const value = total + current;
	if (ordinal) return { out: [formatNumber(value) + ordinalSuffix(value)], used: pos - i };

	// "three point one four" -> 3.14 (each digit spoken on its own).
	if (pos < tokens.length && tokens[pos]?.text === "point" && !(tokens[pos - 1]?.breakAfter ?? true) && !(tokens[pos]?.breakAfter ?? true)) {
		let digits = "";
		let p = pos + 1;
		for (;;) {
			const d = tokens[p];
			const v = d ? UNITS[d.text] : undefined;
			if (!d || v === undefined || v > 9) break;
			digits += String(v);
			p++;
			if (d.breakAfter) break;
		}
		if (digits) {
			const decimal = `${formatNumber(value)}.${digits}`;
			const scaleTok = tokens[p];
			const sc = scaleTok && !(tokens[p - 1]?.breakAfter ?? true) ? SCALES[scaleTok.text] : undefined;
			if (sc !== undefined) {
				const product = Number(decimal) * sc;
				if (Math.abs(product - Math.round(product)) <= 1e-6) return { out: [formatNumber(Math.round(product))], used: p + 1 - i };
			}
			return { out: [decimal], used: p - i };
		}
	}
	return { out: [formatNumber(value)], used: pos - i };
}

function ordinalSuffix(n: number): string {
	const two = n % 100;
	if (two >= 11 && two <= 13) return "th";
	switch (n % 10) {
		case 1: return "st";
		case 2: return "nd";
		case 3: return "rd";
		default: return "th";
	}
}

/**
 * The word tokens a word error rate is computed over. See bench/README.md for the rules:
 * case and punctuation are dropped, hyphenated words are split, apostrophes are removed
 * ("it's" becomes "its"), fillers are dropped, numbers spoken as words become digits, and a
 * few equivalent spellings ("ok", "okay") are unified.
 */
export function normalizeForWer(text: string): string[] {
	const raw = rawTokens(text).filter((t, idx, all) => {
		if (!FILLERS.has(t.text)) return true;
		// A dropped filler passes its punctuation break on to the word before it.
		const prev = all[idx - 1];
		if (prev && t.breakAfter) prev.breakAfter = true;
		return false;
	});
	const out: string[] = [];
	let i = 0;
	while (i < raw.length) {
		const tok = raw[i];
		if (!tok) break;
		const num = parseNumberAt(raw, i);
		if (num) {
			out.push(...num.out);
			i += num.used;
			continue;
		}
		const eq = EQUIVALENT[tok.text];
		if (eq) out.push(...eq);
		else out.push(tok.text);
		i++;
	}
	return out;
}
