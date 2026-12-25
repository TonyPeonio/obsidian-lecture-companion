// Which language a lecture was given in, from its transcript. The request for a summary is in English,
// and "in the language of the lecture" was not enough: qwen3.5 and gemma4 answered in English in every
// language that was tried. Told the language by name they write in it (docs/measured.md), so the name
// is needed. It is read from the words, not taken from the speech settings: those may say "auto", and
// a transcript can be imported or typed. Only for the languages that are not recognized by their words
// the speech settings are asked (`lectureLanguage`). Pure.

/**
 * Frequent short words of languages written with spaces. What related languages share is left out
 * where enough remains, and is in both lists where it is not (Danish and Norwegian, Czech and Slovak).
 */
const COMMON_WORDS: Record<string, string> = {
	English: "the of and is that this with are you it what we which have from they not can there but so if then your will",
	German: "und nicht ist das ein eine wir sich auch dass auf von für wird oder aber sie sind kann werden wenn dann den dem im zu",
	French: "est des une dans pour pas qui vous nous cette sont avec sur mais donc ce il le du et ça c'est l'on été être plus les la en que un de",
	Spanish: "los las el y es pero muy con más hay cuando entonces eso también del se por una lo sus esta como qué está que la",
	Portuguese: "não uma você então isso os mas também muito são ele aqui gente é um do da dos por como ao pra está mais que o a e",
	Italian: "il che è di non sono della questo anche più gli perché cosa quindi nel una si per come con allora un del ma la e",
	Catalan: "els les amb són això però una perquè també aquest aquesta què i el és del que per com molt hi ha dels la",
	Romanian: "și este nu care sunt pentru din mai această acest sau dacă când fi cu pe că ce în al ale să se poate",
	Dutch: "het een niet van dat ook zijn wordt maar voor deze wat naar dus hebben bij we aan op er dan wij kan je",
	Swedish: "och att är inte för jag också från när ett mycket här så som det vi den till av kan hur vad där eller",
	Danish: "og at er ikke af det som jeg også fra når et noget meget her så vi den til kan hvad efter nu bliver eller",
	Norwegian: "og at er ikke av det som jeg også fra når et noe mye her så vi den til kan hva etter nå blir eller",
	Finnish: "ja on ei se että niin tämä mutta kun ovat myös tai jos kuin sitten joka mitä voi olla nyt sen siitä meillä me",
	Polish: "jest się nie że jak dla który która przez są czy ale tylko oraz jeśli w z i do co tak ten można być więc od",
	Czech: "je se že jak pro který která jsou ale jen nebo když v z a do co tak ten můžeme být protože při není už jako",
	Slovak: "je sa že ako pre ktorý ktorá sú ale len alebo keď v z a do čo tak ten môžeme byť pretože pri nie už aj",
	Hungarian: "a az és hogy nem egy is ez van ha akkor de mert vagy csak már még ezt meg azt lehet itt amikor ami",
	Turkish: "ve bir bu için ile çok daha ama var olarak ne gibi olan değil sonra kadar şey mi da de o biz yani",
	Indonesian: "yang dan di ini itu untuk dengan tidak adalah dari pada kita akan ada bisa atau juga ke dalam karena kalau jadi",
	Vietnamese: "là và của các có không được một cho trong những này với để khi đó người thì chúng ta từ cũng như nếu",
	Russian: "и не что это на как мы или для если то они он она есть но так когда по из который которые быть уже",
	Ukrainian: "і не що це на як ми або для якщо то вони він вона є але так коли по з який які бути вже та",
	Bulgarian: "и не че това на как ние или за ако е да са но така когато по от който които се са си ще",
	Greek: "και το να είναι η ο της του για που με από δεν στο στην αυτό τα την των μια ένα θα οι αν",
	Hebrew: "של את זה לא על אנחנו הוא היא אם או גם כי מה יש אז אני עם כל אבל כמו הם יותר אבל אין",
	Arabic: "في من على إلى أن هذا هذه التي الذي عن مع هو هي لا ما كان إذا أو ثم بين كل قد لأن نحن",
	Persian: "در از به که این را با است آن برای یک می ها شود ما تا هم یا اگر بر نیست باشد کنیم هر",
	Urdu: "کے کی میں ہے اور سے کا کو اس یہ ہیں نہیں کہ پر ہم ایک جو بھی تو ہو کر یا اگر وہ",
	Hindi: "के की में है और से का को इस यह हैं नहीं कि पर हम एक जो भी तो हो कर या अगर वह",
};

const LISTS = Object.entries(COMMON_WORDS).map(([language, words]) => [language, new Set(words.split(" "))] as const);

/** At least this share of the words must be on a language's list. Running speech has 15% and more. */
const MIN_SHARE = 0.08;
/** And this many times as many as on the next language's list. */
const MIN_LEAD = 1.15;
/** Not one letter over and over, as in formulas. */
const MIN_DIFFERENT = 5;
/** Fewer say too little: the shortest transcript that is summarized has about fifty. */
const MIN_WORDS = 40;

const count = (text: string, letters: RegExp): number => text.match(letters)?.length ?? 0;

/** The languages written without spaces, and Korean, whose short words are joined to the long ones: told by their letters. */
function fromLetters(text: string): string {
	const [kana, han, hangul, thai] = [/[\u3040-\u30ff]/g, /[\u3400-\u9fff]/g, /[\uac00-\ud7af]/g, /[\u0e00-\u0e7f]/g].map((re) => count(text, re)) as [number, number, number, number];
	const all = kana + han + hangul + thai;
	// Technical terms in Latin letters take several for each of these.
	if (all < MIN_WORDS || all * 4 < count(text, /\p{L}/gu)) return "";
	if (hangul * 2 > all) return "Korean";
	if (thai * 2 > all) return "Thai";
	if (kana * 10 > all) return "Japanese";
	const traditional = count(text, /[這們說為會來時對學問題實現個樣點]/g);
	const simplified = count(text, /[这们说为会来时对学问题实现个样点]/g);
	return `${traditional > simplified ? "Traditional" : "Simplified"} Chinese`;
}

/** The language `text` is in, by its English name; "" when that is not clear. */
export function languageOf(text: string): string {
	const byLetters = fromLetters(text);
	if (byLetters) return byLetters;
	const words = text.toLowerCase().replaceAll("’", "'").match(/[\p{L}\p{M}]+(?:'[\p{L}\p{M}]+)*/gu) ?? [];
	if (words.length < MIN_WORDS) return "";
	const found = LISTS.map(([language, list]) => ({ language, hits: words.filter((w) => list.has(w)).length })).sort((a, b) => b.hits - a.hits);
	const [best, next] = found;
	if (!best || best.hits < words.length * MIN_SHARE || best.hits < (next?.hits ?? 0) * MIN_LEAD) return "";
	return LISTS.some(([language, list]) => language === best.language && new Set(words.filter((w) => list.has(w))).size >= MIN_DIFFERENT) ? best.language : "";
}

/**
 * The languages that Whisper writes and that have no list above: what they call themselves, and the ones
 * each can be taken for. Short lectures in Macedonian and in Serbian were read as Bulgarian, in Malay as
 * Indonesian, in Galician as Portuguese, stretches of one in Afrikaans as Dutch; the others are close
 * relatives of theirs.
 */
export const NOT_RECOGNIZED: Readonly<Record<string, { own: string; takenFor: readonly string[] }>> = {
	Afrikaans: { own: "die Afrikaanse taal", takenFor: ["Dutch"] },
	Armenian: { own: "հայերեն", takenFor: [] },
	Azerbaijani: { own: "azərbaycanca", takenFor: ["Turkish"] },
	Belarusian: { own: "беларуская", takenFor: ["Russian", "Ukrainian", "Bulgarian"] },
	Bosnian: { own: "bosanski", takenFor: ["Czech", "Slovak", "Bulgarian"] },
	Croatian: { own: "hrvatski", takenFor: ["Czech", "Slovak"] },
	Estonian: { own: "eesti keel", takenFor: ["Finnish"] },
	Galician: { own: "galego", takenFor: ["Portuguese", "Spanish", "Catalan"] },
	Icelandic: { own: "íslenska", takenFor: ["Danish", "Norwegian", "Swedish"] },
	Kannada: { own: "ಕನ್ನಡ", takenFor: [] },
	Kazakh: { own: "қазақ тілі", takenFor: [] },
	Latvian: { own: "latviešu valoda", takenFor: [] },
	Lithuanian: { own: "lietuvių kalba", takenFor: [] },
	Macedonian: { own: "македонски", takenFor: ["Bulgarian", "Russian", "Ukrainian"] },
	Malay: { own: "Bahasa Melayu", takenFor: ["Indonesian"] },
	Maori: { own: "te reo Māori", takenFor: [] },
	Marathi: { own: "मराठी", takenFor: ["Hindi"] },
	Nepali: { own: "नेपाली", takenFor: ["Hindi"] },
	Serbian: { own: "srpski, latinica", takenFor: ["Bulgarian", "Russian", "Ukrainian", "Czech", "Slovak"] },
	Slovenian: { own: "slovenščina", takenFor: ["Czech", "Slovak"] },
	Swahili: { own: "Kiswahili", takenFor: [] },
	Tagalog: { own: "Filipino", takenFor: [] },
	Tamil: { own: "தமிழ்", takenFor: [] },
	Welsh: { own: "Cymraeg", takenFor: [] },
};

/**
 * The language a lecture was given in, as a chat model is told it: by its words, or `chosen`, the English
 * name of the language that speech recognition is set to, where the words cannot tell. A transcript that
 * is clearly in another language (captions that were imported, notes typed in English) keeps its own.
 */
export function lectureLanguage(text: string, chosen = ""): string {
	const found = languageOf(text);
	const language = NOT_RECOGNIZED[chosen];
	if (!language || (found !== "" && !language.takenFor.includes(found))) return found;
	// With its own name: told only the English one, qwen3.5:4b wrote half of its summaries in Icelandic in
	// English, and gemma4:e4b a Cyrillic transcript's in Latin letters (docs/measured.md).
	const cyrillic = chosen === "Serbian" && count(text, /\p{Script=Cyrillic}/gu) > count(text, /\p{Script=Latin}/gu);
	return cyrillic ? "Serbian in Cyrillic script (српски, ћирилица)" : `${chosen} (${language.own})`;
}
