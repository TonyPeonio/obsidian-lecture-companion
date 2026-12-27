// The waiting list: lectures that were recorded while the battery was too low for their
// transcript or their summary, and that are finished later. Pure list logic; the list itself is
// kept in the vault's local storage by the plugin (device-local, like the recording journal).

import { english, type Translate } from "../i18n-en";

/** What a lecture still needs. */
export interface Owed {
	/** The transcript has "not transcribed" lines that were left for later on purpose. */
	transcript: boolean;
	/** Slide matching and linking were skipped, because there was no transcript to match against. */
	slides: boolean;
	/** The summary after Stop was not written. */
	summary: boolean;
}

export interface WaitingEntry {
	/** The note as it was when the lecture was recorded. Never worked out again from the course and date. */
	path: string;
	/** The date heading inside a per-course note; absent for a note per lecture. */
	parentHeading?: string;
	course: string;
	date: string;
	owed: Owed;
	/**
	 * Runs that ended in a failure (not ones that were interrupted). While a run reads and decodes
	 * the recording it is counted here too, and taken off again when the decode comes back, so one
	 * that never comes back from it (the window died) stays counted. Not during the transcription
	 * that follows: Obsidian being closed then is not a failure.
	 */
	attempts: number;
	/** When the lecture was put on the list (the clock); the oldest is done first. */
	addedAt: number;
	/**
	 * Its recording ended because Obsidian was closed or the plugin switched off, and the user was not
	 * told yet. "lost": no audio was kept, and the end was not transcribed yet.
	 */
	cutOff?: true | "lost";
}

/** Where the list is kept. */
export interface WaitingStore {
	read(): WaitingEntry[];
	write(list: WaitingEntry[]): void;
}

/** After this many runs that ended in a failure a lecture is taken off the list and the user is told. */
export const MAX_ATTEMPTS = 3;

export function owesAnything(owed: Owed): boolean {
	return owed.transcript || owed.slides || owed.summary;
}

/** Two entries are the same lecture when they name the same note and the same heading in it. */
export function sameLecture(a: { path: string; parentHeading?: string }, b: { path: string; parentHeading?: string }): boolean {
	return a.path === b.path && (a.parentHeading ?? "") === (b.parentHeading ?? "");
}

/** "Bio 2026-11-18", else the note's file name: how notices name a lecture (never its whole path). */
export function lectureLabel(entry: { path: string; course: string; date: string }): string {
	const named = [entry.course, entry.date].filter(Boolean).join(" ");
	return named || (entry.path.split("/").pop() ?? entry.path).replace(/\.md$/, "");
}

/** The list read back from storage. Anything that is not an entry is dropped; nothing here throws. */
export function parseWaitingList(raw: unknown): WaitingEntry[] {
	let value = raw;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value) as unknown;
		} catch {
			return [];
		}
	}
	if (!Array.isArray(value)) return [];
	const out: WaitingEntry[] = [];
	for (const item of value as unknown[]) {
		if (typeof item !== "object" || item === null) continue;
		const r = item as Record<string, unknown>;
		if (typeof r.path !== "string" || !r.path) continue;
		const o = (typeof r.owed === "object" && r.owed !== null ? r.owed : {}) as Record<string, unknown>;
		const owed: Owed = { transcript: o.transcript === true, slides: o.slides === true, summary: o.summary === true };
		if (!owesAnything(owed)) continue;
		const entry: WaitingEntry = {
			path: r.path,
			...(typeof r.parentHeading === "string" && r.parentHeading ? { parentHeading: r.parentHeading } : {}),
			course: typeof r.course === "string" ? r.course : "",
			date: typeof r.date === "string" ? r.date : "",
			owed,
			attempts: typeof r.attempts === "number" && Number.isFinite(r.attempts) && r.attempts > 0 ? Math.floor(r.attempts) : 0,
			addedAt: typeof r.addedAt === "number" && Number.isFinite(r.addedAt) ? r.addedAt : 0,
			...(r.cutOff === true || r.cutOff === "lost" ? { cutOff: r.cutOff } : {}),
		};
		// The same lecture twice (two writers, or a file edited by hand) is one lecture.
		const at = out.findIndex((e) => sameLecture(e, entry));
		if (at < 0) out.push(entry);
		else out[at] = mergeEntries(out[at], entry);
	}
	return out;
}

function mergeEntries(old: WaitingEntry, added: WaitingEntry): WaitingEntry {
	return {
		...old,
		course: added.course || old.course,
		date: added.date || old.date,
		owed: { transcript: old.owed.transcript || added.owed.transcript, slides: old.owed.slides || added.owed.slides, summary: old.owed.summary || added.owed.summary },
		attempts: Math.min(old.attempts, added.attempts),
		addedAt: Math.min(old.addedAt, added.addedAt),
		...(old.cutOff || added.cutOff ? { cutOff: added.cutOff ?? old.cutOff } : {}),
	};
}

/**
 * Puts a lecture on the list. A lecture that is on it already (recorded a second time into the
 * same note) keeps its place and owes what either recording owes; its count of failed runs starts
 * again, because there is new work.
 */
export function addWaiting(list: WaitingEntry[], entry: WaitingEntry): WaitingEntry[] {
	if (!owesAnything(entry.owed)) return list;
	const at = list.findIndex((e) => sameLecture(e, entry));
	if (at < 0) return [...list, entry];
	return list.map((e, i) => (i === at ? mergeEntries(e, { ...entry, attempts: 0 }) : e));
}

export function removeWaiting(list: WaitingEntry[], target: { path: string; parentHeading?: string }): WaitingEntry[] {
	return list.filter((e) => !sameLecture(e, target));
}

/** Replaces the entry of the same lecture; one that owes nothing any more leaves the list. */
export function replaceWaiting(list: WaitingEntry[], entry: WaitingEntry): WaitingEntry[] {
	if (!owesAnything(entry.owed)) return removeWaiting(list, entry);
	return list.map((e) => (sameLecture(e, entry) ? entry : e));
}

/** What the battery (or the user, who asked for everything now) allows at this moment. */
export interface Allowed {
	transcribe: boolean;
	summarize: boolean;
}

/**
 * Whether something can be done for this lecture now. The transcript comes strictly first: while
 * it is owed and may not be written, nothing else of this lecture is done either (slides are
 * matched against the transcript, and a summary of half a lecture is not wanted).
 */
export function isRunnable(entry: WaitingEntry, allowed: Allowed): boolean {
	if (entry.owed.transcript) return allowed.transcribe;
	return entry.owed.slides || (entry.owed.summary && allowed.summarize);
}

/** The lecture to work on next: the one that has waited longest among those something can be done for. */
export function nextRunnable(list: WaitingEntry[], allowed: Allowed, skip: (entry: WaitingEntry) => boolean = () => false): WaitingEntry | null {
	let best: WaitingEntry | null = null;
	for (const entry of list) {
		if (skip(entry) || !isRunnable(entry, allowed)) continue;
		if (best === null || entry.addedAt < best.addedAt) best = entry;
	}
	return best;
}

/**
 * The two kinds of work, which run side by side (0.6.0). "whisper": the transcript is filled in
 * from the recording, then slides are matched and linked. "chat": the summary is written by the
 * chat model. Each lane works on one lecture at a time, and a lecture is in one lane at a time.
 */
export type Lane = "whisper" | "chat";

export const LANES: readonly Lane[] = ["whisper", "chat"];

/**
 * The lane a lecture is in now. Slides belong to the Whisper lane although they need no Whisper:
 * they are matched against the transcript and linked into it, and the summary reads the Slides
 * section, so the order transcript, slides, summary is kept for every lecture.
 */
export function laneOf(entry: WaitingEntry): Lane {
	return entry.owed.transcript || entry.owed.slides ? "whisper" : "chat";
}

/** Whether this lane can do something for the lecture now (the same rules as `isRunnable`, per lane). */
export function runnableIn(lane: Lane, entry: WaitingEntry, allowed: Allowed): boolean {
	if (lane === "whisper") return entry.owed.transcript ? allowed.transcribe : entry.owed.slides;
	return !entry.owed.transcript && !entry.owed.slides && entry.owed.summary && allowed.summarize;
}

/**
 * A note or a folder was renamed or moved: entries of that note, and of every note inside that
 * folder, follow it. `course` renames the course of the entries that moved (Rename a course).
 */
export function renameWaitingPath(list: WaitingEntry[], oldPath: string, newPath: string, course?: string): WaitingEntry[] {
	if (!oldPath || oldPath === newPath) return list;
	const prefix = `${oldPath}/`;
	return list.map((e) => {
		if (e.path === oldPath) return { ...e, path: newPath, ...(course ? { course } : {}) };
		if (e.path.startsWith(prefix)) return { ...e, path: `${newPath}/${e.path.slice(prefix.length)}`, ...(course ? { course } : {}) };
		return e;
	});
}

/** "2 lectures", "1 lecture". */
export function lectureCount(n: number, tr: Translate = english): string {
	return tr(n === 1 ? "count.lecture" : "count.lectures", { count: n });
}
