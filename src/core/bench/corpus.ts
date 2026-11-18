// The benchmark corpus: which recordings are built from the lecture scripts, and how. Each item
// is one or more scripts spoken by a synthetic voice at a speaking rate, joined with either
// natural pauses or almost none, then optionally degraded (room noise, low gain). The plan and
// the assembly are pure and deterministic; the synthesiser is passed in by the caller.

import { buildVocabulary } from "../vocab";
import { addNoise, applyGainDb, hashString, joinWithGaps, seededRandom, squeezePauses, trimSilence } from "./audio";
import { LECTURE_SCRIPTS, type ScriptId, spokenForm, writtenForm } from "./scripts";

export const SAMPLE_RATE = 16000;

export type Voice = "david" | "zira";

/** Voices that ship with Windows (en-US). */
export const VOICE_NAMES: Record<Voice, string> = {
	david: "Microsoft David Desktop",
	zira: "Microsoft Zira Desktop",
};

export type ItemCategory = "natural" | "rate" | "no-pause" | "noise-15dB" | "noise-5dB" | "quiet" | "long";

export interface ItemPart {
	script: ScriptId;
	/** Voice of the lecturer; the student's questions use the other voice. */
	lecturer: Voice;
	/** System.Speech rate, -10 to 10. 0 is the voice's normal pace; every step is roughly 10% faster or slower. */
	rate: number;
}

export interface CorpusItem {
	id: string;
	category: ItemCategory;
	parts: ItemPart[];
	/**
	 * natural: 0.35-1.25 s between sentences and 1-2.5 s between paragraphs, so some gaps are long
	 * enough for the chunker to cut at and some are not. none: 0.12-0.2 s everywhere and every
	 * pause inside a sentence squeezed to 0.3 s, so only the forced cut ever fires.
	 */
	pauses: "natural" | "none";
	/** Room noise this many decibels below the speech. */
	noiseSnrDb?: number;
	/** Overall gain in decibels (negative = quieter). */
	gainDb?: number;
}

const part = (script: ScriptId, lecturer: Voice, rate: number): ItemPart => ({ script, lecturer, rate });

/** Every recording of the corpus. Order is the order they are run in. */
export const CORPUS: CorpusItem[] = [
	// Normal pace, natural pauses, clean: the easy case.
	{ id: "cs-natural", category: "natural", parts: [part("cs", "david", 0)], pauses: "natural" },
	{ id: "bio-natural", category: "natural", parts: [part("bio", "zira", 0)], pauses: "natural" },
	{ id: "phys-natural", category: "natural", parts: [part("phys", "david", 0)], pauses: "natural" },
	// Other speaking rates (about 0.8x, 1.25x and 1.55x the normal pace).
	{ id: "cs-slow", category: "rate", parts: [part("cs", "zira", -2)], pauses: "natural" },
	{ id: "bio-fast", category: "rate", parts: [part("bio", "david", 2)], pauses: "natural" },
	{ id: "phys-very-fast", category: "rate", parts: [part("phys", "zira", 4)], pauses: "natural" },
	// No pause long enough to cut at: every boundary is a forced cut.
	{ id: "cs-no-pause", category: "no-pause", parts: [part("cs", "david", 0)], pauses: "none" },
	{ id: "bio-no-pause", category: "no-pause", parts: [part("bio", "zira", 0)], pauses: "none" },
	{ id: "phys-no-pause", category: "no-pause", parts: [part("phys", "david", 0)], pauses: "none" },
	{ id: "cs-no-pause-fast", category: "no-pause", parts: [part("cs", "zira", 2)], pauses: "none" },
	// Room noise 15 dB and 5 dB below the speech.
	{ id: "cs-noise-15dB", category: "noise-15dB", parts: [part("cs", "david", 0)], pauses: "natural", noiseSnrDb: 15 },
	{ id: "bio-noise-15dB", category: "noise-15dB", parts: [part("bio", "zira", 0)], pauses: "natural", noiseSnrDb: 15 },
	{ id: "phys-noise-15dB", category: "noise-15dB", parts: [part("phys", "david", 0)], pauses: "natural", noiseSnrDb: 15 },
	{ id: "cs-noise-5dB", category: "noise-5dB", parts: [part("cs", "david", 0)], pauses: "natural", noiseSnrDb: 5 },
	{ id: "bio-noise-5dB", category: "noise-5dB", parts: [part("bio", "zira", 0)], pauses: "natural", noiseSnrDb: 5 },
	{ id: "phys-noise-5dB", category: "noise-5dB", parts: [part("phys", "david", 0)], pauses: "natural", noiseSnrDb: 5 },
	// A quiet or distant speaker: the same recordings at a tenth and a thirtieth of the level.
	{ id: "phys-quiet-20dB", category: "quiet", parts: [part("phys", "david", 0)], pauses: "natural", gainDb: -20 },
	{ id: "phys-quiet-30dB", category: "quiet", parts: [part("phys", "david", 0)], pauses: "natural", gainDb: -30 },
	// More than half an hour in one piece, for lag and memory.
	{
		id: "long-lecture",
		category: "long",
		parts: [
			part("cs", "david", 0), part("bio", "zira", 0), part("phys", "david", 1),
			part("cs", "zira", -1), part("bio", "david", 1), part("phys", "zira", 0),
			part("cs", "david", 2), part("bio", "zira", -1), part("phys", "david", 0),
			part("cs", "zira", 1),
		],
		pauses: "natural",
	},
];

/** One call to the speech synthesiser. */
export interface SynthJob {
	voice: Voice;
	rate: number;
	/** Text given to the synthesiser. */
	text: string;
}

interface PlannedUtterance {
	job: SynthJob;
	written: string;
	/** Last sentence of its paragraph. */
	paragraphEnd: boolean;
}

function planItem(item: CorpusItem): PlannedUtterance[] {
	const out: PlannedUtterance[] = [];
	for (const p of item.parts) {
		const script = LECTURE_SCRIPTS[p.script];
		const student: Voice = p.lecturer === "david" ? "zira" : "david";
		for (const para of script.paragraphs) {
			para.say.forEach((sentence, i) => {
				out.push({
					job: { voice: para.who === "L" ? p.lecturer : student, rate: p.rate, text: spokenForm(sentence) },
					written: writtenForm(sentence),
					paragraphEnd: i === para.say.length - 1,
				});
			});
		}
	}
	return out;
}

/** The synthesiser calls an item needs, in order (duplicates included). */
export function synthJobs(item: CorpusItem): SynthJob[] {
	return planItem(item).map((u) => u.job);
}

export interface BuiltItem {
	item: CorpusItem;
	pcm: Float32Array;
	durationSec: number;
	/** The reference transcript. */
	reference: string;
	/** Technical terms scored for recall (all of the item's scripts). */
	terms: string[];
	/** The glossary the plugin would send to Whisper for this lecture: course name and code plus slide terms. */
	vocabulary: string[];
}

/**
 * Assembles an item from synthesised utterances. `audioFor` returns the synthesiser's output
 * for a job (16 kHz mono). The same item and the same utterance audio always give the same
 * samples: pause lengths and noise come from generators seeded with the item id.
 */
export function buildItem(item: CorpusItem, audioFor: (job: SynthJob) => Float32Array): BuiltItem {
	const plan = planItem(item);
	// Seeded by what is spoken and how, not by the item id: the noisy and the quiet version of a
	// recording have exactly the pauses of the clean one, so only the degradation differs.
	const rand = seededRandom(hashString(`pauses:${item.pauses}:${item.parts.map((p) => `${p.script}/${p.lecturer}/${p.rate}`).join(",")}`));
	const utterances: Float32Array[] = [];
	const gaps: number[] = [];
	// Half a second of room before the first word, as in a real recording.
	utterances.push(new Float32Array(0));
	gaps.push(0.5);
	for (const u of plan) {
		utterances.push(trimSilence(audioFor(u.job), SAMPLE_RATE));
		const r = rand();
		if (item.pauses === "none") gaps.push(0.12 + r * 0.08);
		else gaps.push(u.paragraphEnd ? 1.0 + r * 1.5 : 0.35 + r * 0.9);
	}
	let pcm = joinWithGaps(utterances, gaps, SAMPLE_RATE).pcm;
	if (item.pauses === "none") pcm = squeezePauses(pcm, SAMPLE_RATE, 0.3);
	if (item.noiseSnrDb !== undefined) pcm = addNoise(pcm, SAMPLE_RATE, item.noiseSnrDb, hashString(`noise:${item.id}`));
	if (item.gainDb !== undefined) pcm = applyGainDb(pcm, item.gainDb);

	const scripts = item.parts.map((p) => LECTURE_SCRIPTS[p.script]);
	const first = scripts[0];
	const terms = [...new Set(scripts.flatMap((s) => s.terms))];
	const names = first ? [first.course, first.courseCode] : [];
	const slideText = [...new Set(scripts.map((s) => s.slides))].join("\n");
	return {
		item,
		pcm,
		durationSec: pcm.length / SAMPLE_RATE,
		reference: plan.map((u) => u.written).join(" "),
		terms,
		vocabulary: buildVocabulary({ names, slideText }),
	};
}
