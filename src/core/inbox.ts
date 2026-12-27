// The recording inbox: a vault folder where recordings made on a phone arrive (dropped in, or
// through a sync tool). Everything that can be decided without Obsidian is here: which files
// count, when the recording was made (from the names phones give, else the file's modified time),
// which course the weekly schedule has at that time, when a file that is still being copied has
// stopped growing, and which files the user has said "Not now" to. The plugin only offers: nothing
// here, and nothing in the wiring, transcribes a file by itself.

import { detectDate, MONTH_WORD, safeFileName, SECTION_TRANSCRIPT, toISODate } from "./notes";
import { occurrencesOn, type ClassOccurrence, type WeeklyClass } from "./schedule";
import { english, type Translate } from "../i18n-en";

/** The extensions the panel's "Transcribe an audio file" picker lists (see view.ts). */
export const INBOX_AUDIO_EXTENSIONS = ["webm", "m4a", "mp3", "wav", "ogg", "opus", "flac", "aac", "mp4"] as const;

/** A file is taken as complete once its size has not changed for this long. */
export const STABLE_MS = 6_000;
/** How often the files that are still arriving are looked at. */
export const POLL_MS = 2_000;
/** An empty file that stays empty this long is left alone (the command still lists it). */
export const EMPTY_GIVE_UP_MS = 10 * 60_000;
/** At most this many "Not now" answers are remembered; the oldest go first. */
export const MAX_DECLINED = 500;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export interface InboxFile {
	path: string;
	/** Bytes. */
	size: number;
	/** Modified time, ms since the epoch. */
	mtime: number;
}

// ------------------------------------------------------------------ which files

/** The folder setting as a vault path: no slashes at the ends, forward slashes inside. "" = off. */
export function inboxFolder(setting: string): string {
	return setting
		.trim()
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^\/+|\/+$/g, "");
}

/**
 * Names that sync tools and browsers give a file while it is still being written: a leading `~`
 * or `.`, or an ending such as `.tmp`, `.partial`, `.part`, `.crdownload`, `.download`.
 */
export function isTempName(name: string): boolean {
	return /^[~.]/.test(name) || /\.(?:tmp|temp|partial|part|crdownload|download|!sync|filepart)$/i.test(name) || /~$/.test(name);
}

/**
 * True for an audio file inside the inbox folder (sub-folders count) that does not have a
 * temporary name. Folder names are compared without regard to case.
 */
export function isInboxAudio(path: string, folderSetting: string): boolean {
	const folder = inboxFolder(folderSetting);
	if (!folder) return false;
	const p = path.replace(/\\/g, "/");
	if (p.length <= folder.length + 1 || p.slice(0, folder.length + 1).toLowerCase() !== `${folder.toLowerCase()}/`) return false;
	const parts = p.slice(folder.length + 1).split("/");
	const name = parts[parts.length - 1] ?? "";
	// A hidden sub-folder is a sync tool's own (old versions, staging).
	if (parts.slice(0, -1).some((part) => part.startsWith("."))) return false;
	if (!name || isTempName(name)) return false;
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return false;
	return (INBOX_AUDIO_EXTENSIONS as readonly string[]).includes(name.slice(dot + 1).toLowerCase());
}

// ------------------------------------------------------- when was it recorded

export interface RecordingTime {
	at: Date;
	/**
	 * What `at` is. "start": read from the file name (a recorder names the file when it starts).
	 * "end": the file's modified time (a recorder writes last when it stops). "day": the name gives
	 * a date and no time, and the modified time is of another day; `at` is that day at 00:00.
	 */
	kind: "start" | "end" | "day";
}

function localDate(y: number, month: number, d: number, h = 0, min = 0, s = 0): Date | null {
	if (h > 23 || min > 59 || s > 59) return null;
	const date = new Date(y, month - 1, d, h, min, s);
	return date.getFullYear() === y && date.getMonth() === month - 1 && date.getDate() === d ? date : null;
}

// 2026-11-02 10.02.12, 20261102_100212, 20261102 100212-AB12, 2026-11-02T10-02, PXL_20261102_100212345
const FULL_STAMP = /(?<!\d)(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[ _T-]{0,3}(\d{2})[-_.:h]?(\d{2})(?:[-_.:m]?(\d{2}))?/;
// Voice 261102_100212 (two-digit year first)
const SHORT_STAMP = /(?<!\d)(\d{2})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})?(?!\d)/;
const NUMERIC_DATE = /(?<!\d)\d{4}[-_.]?\d{2}[-_.]?\d{2}(?!\d)|(?<!\d)\d{1,2}[-.]\d{1,2}[-.]\d{4}(?!\d)/;
// 10-02-12 may be a date with a two-digit year or a time of day: not trusted as a date.
const SHORT_YEAR_DATE = /(?<!\d)\d{1,2}[-.]\d{1,2}[-.]\d{2}(?!\d)/;
// "10-02 AM", "9.30pm"; or, without am/pm, only after "at": "at 10-02"
const CLOCK_AMPM = /(?<!\d)(\d{1,2})[-.:h](\d{2})(?:[-.:]\d{2})?\s*([ap])\.?m(?![a-z])/i;
const CLOCK_AT = /(?<![a-z])at\s+(\d{1,2})[-.:h](\d{2})(?!\d)/i;

function clockIn(name: string): { h: number; min: number } | null {
	const ampm = CLOCK_AMPM.exec(name);
	if (ampm) {
		let h = Number(ampm[1]);
		const min = Number(ampm[2]);
		if (h < 1 || h > 12 || min > 59) return null;
		const pm = (ampm[3] ?? "").toLowerCase() === "p";
		if (pm && h !== 12) h += 12;
		if (!pm && h === 12) h = 0;
		return { h, min };
	}
	const at = CLOCK_AT.exec(name);
	if (at) {
		const h = Number(at[1]);
		const min = Number(at[2]);
		return h < 24 && min < 60 ? { h, min } : null;
	}
	return null;
}

/**
 * When a recording was made, from its file name where the name says (the patterns phone
 * recorders use), else from the file's modified time. A time in the name that lies more than a
 * day after `now` is not believed.
 */
export function recordingTime(fileName: string, mtime: number, now: Date = new Date(), dayFirst = false): RecordingTime {
	const name = fileName.replace(/\.[^.]+$/, "");
	const modified = Number.isFinite(mtime) && mtime > 0 ? new Date(mtime) : now;
	const believable = (d: Date | null): d is Date => d !== null && d.getTime() <= now.getTime() + DAY;

	// The short form first: it is six digits exactly, which the long form would read as a year and a month.
	const short = SHORT_STAMP.exec(name);
	if (short) {
		const at = localDate(2000 + Number(short[1]), Number(short[2]), Number(short[3]), Number(short[4]), Number(short[5]), short[6] ? Number(short[6]) : 0);
		if (believable(at)) return { at, kind: "start" };
	}
	const full = FULL_STAMP.exec(name);
	if (full) {
		const [y, mo, d, h, min, s] = full.slice(1).map((n) => Number(n ?? 0)) as [number, number, number, number, number, number];
		// Zoom ("GMT20261103-000512_Recording.mp4"): an evening class in America is not the next day's.
		const at = /GMT[-_ ]?$/i.test(name.slice(0, full.index)) ? new Date(Date.UTC(y, mo - 1, d, h, min, s)) : localDate(y, mo, d, h, min, s);
		if (believable(at)) return { at, kind: "start" };
	}
	// A date without a time: with the name of a month, or in digits with a four-digit year.
	const trusted = NUMERIC_DATE.test(name) || (!SHORT_YEAR_DATE.test(name) && MONTH_WORD.test(name.normalize("NFC")));
	// "05.10.2026" may be either day: the one on which the file was written, if it is one of the two.
	// "Midterm review Nov 20", made in October, is not of last November.
	const dayIn = (first: boolean): string | null => {
		const day = detectDate(name, now, first, toISODate(modified));
		// And "Mar 5", downloaded in December, is of last March: nothing was recorded next year.
		return Number(day?.slice(0, 4)) > now.getFullYear() ? detectDate(name, now, first) : day;
	};
	const read = trusted ? [dayIn(dayFirst), dayIn(!dayFirst)] : [];
	const iso = read.find((day) => day === toISODate(modified)) ?? read[0] ?? null;
	if (iso) {
		const [y, m, d] = iso.split("-").map(Number);
		const day = localDate(y ?? 0, m ?? 0, d ?? 0);
		if (believable(day)) {
			const clock = clockIn(name);
			const at = clock ? localDate(y ?? 0, m ?? 0, d ?? 0, clock.h, clock.min) : null;
			if (at) return { at, kind: "start" };
			if (toISODate(modified) === iso) return { at: modified, kind: "end" };
			return { at: day, kind: "day" };
		}
	}
	return { at: modified, kind: "end" };
}

/**
 * The start and end of the recording as far as they are known: one of them comes from the name
 * or the file, the other from the length when that could be read.
 */
export function recordingSpan(time: RecordingTime, durationSec?: number): { start: Date | null; end: Date | null } {
	const length = durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0 ? durationSec * 1000 : null;
	if (time.kind === "day") return { start: null, end: null };
	if (time.kind === "start") return { start: time.at, end: length === null ? null : new Date(time.at.getTime() + length) };
	return { start: length === null ? null : new Date(time.at.getTime() - length), end: time.at };
}

// ------------------------------------------------------------ which course

/** A recording may start this long before the class, or end this long after it. */
const SLACK_MIN = 20;
/** A recording that starts in the last minutes of a class, or ends in its first minutes, is not of that class. */
const EDGE_MIN = 5;

function sameCourse(a: string, b: string): boolean {
	return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * The course the weekly schedule has at the time of the recording, or null when none fits or two
 * fit about equally (then the notice asks). With start and end known, the class the recording
 * overlaps most (at least ten minutes, or half of a shorter recording). With only a start (from
 * the name): the class that begins nearest, when the recording starts within it (not in its last
 * five minutes) or up to twenty minutes before. With only an end (the modified time): the class
 * that ends nearest, when the recording ends within it (not in its first five minutes) or up to
 * twenty minutes after.
 */
export function guessCourse(classes: WeeklyClass[], time: RecordingTime, durationSec?: number): string | null {
	if (time.kind === "day" || classes.length === 0) return null;
	const { start, end } = recordingSpan(time, durationSec);
	const days = new Map<string, Date>();
	for (const d of [start, end]) if (d) days.set(toISODate(d), d);
	const occurrences: ClassOccurrence[] = [];
	for (const d of days.values()) occurrences.push(...occurrencesOn(classes, d));

	// Smaller is better.
	const scored: { course: string; score: number }[] = [];
	for (const o of occurrences) {
		const cs = o.start.getTime();
		const ce = (o.end ?? new Date(cs + 50 * MINUTE)).getTime();
		if (start && end) {
			const overlap = Math.min(end.getTime(), ce) - Math.max(start.getTime(), cs);
			const needed = Math.min(10 * MINUTE, (end.getTime() - start.getTime()) / 2);
			if (overlap > 0 && overlap >= needed) scored.push({ course: o.course, score: -overlap });
		} else if (start) {
			const t = start.getTime();
			if (t >= cs - SLACK_MIN * MINUTE && t <= ce - EDGE_MIN * MINUTE) scored.push({ course: o.course, score: Math.abs(t - cs) });
		} else if (end) {
			const t = end.getTime();
			if (t >= cs + EDGE_MIN * MINUTE && t <= ce + SLACK_MIN * MINUTE) scored.push({ course: o.course, score: Math.abs(t - ce) });
		}
	}
	scored.sort((a, b) => a.score - b.score);
	const best = scored[0];
	if (!best) return null;
	// Another course within five minutes of the best one: not clear enough to name either.
	const rival = scored.find((s) => !sameCourse(s.course, best.course));
	if (rival && rival.score - best.score < 5 * MINUTE) return null;
	return best.course;
}

// --------------------------------------------------------------- the offer

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad(n: number): string {
	return String(n).padStart(2, "0");
}

/** "Mon 10:02" within the last week, "Mon 2 Nov 10:02" before that (with the year when it is another one); without a time, the day alone. With a `locale`, its own names: "Montag 10:02". */
export function describeWhen(at: Date, withClock: boolean, now: Date, locale?: string): string {
	const midnight = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const daysAgo = Math.round((midnight(now) - midnight(at)) / DAY);
	let day = DAY_NAMES[at.getDay()] ?? "";
	const lately = daysAgo >= 0 && daysAgo <= 6;
	const thisYear = at.getFullYear() === now.getFullYear();
	if (locale) day = new Intl.DateTimeFormat(locale, { weekday: "long", ...(lately ? {} : { day: "numeric", month: "long", ...(thisYear ? {} : { year: "numeric" }) }) }).format(at);
	else if (!lately) day += ` ${at.getDate()} ${MONTH_NAMES[at.getMonth()] ?? ""}${thisYear ? "" : ` ${at.getFullYear()}`}`;
	return withClock ? `${day} ${pad(at.getHours())}:${pad(at.getMinutes())}` : day;
}

/** "51 min", "1 h 25 min", "under 1 min"; "" when the length is not known. */
export function describeLength(durationSec?: number, tr: Translate = english): string {
	if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) return "";
	if (durationSec < 60) return tr("length.underMinute");
	const minutes = Math.round(durationSec / 60);
	if (minutes < 60) return tr("length.minutes", { minutes });
	const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
	return rest ? tr("length.hoursMinutes", { hours, minutes: rest }) : tr("length.hours", { hours });
}

export interface InboxOffer {
	file: InboxFile;
	/** "Mon 10:02, 51 min": when it was recorded and how long it is, as far as known. */
	when: string;
	/** The lecture date the note is filed under (the day the recording started). */
	date: string;
	/** "1002" for the recording's file name; "" when no time of day is known. */
	stamp: string;
	/** The course from the weekly schedule, or null: ask. */
	course: string | null;
}

/** Everything the notice says about one file. `durationSec` is left out when it could not be read; `tr` and `locale` are those of an interface that is not English. */
export function describeOffer(file: InboxFile, classes: WeeklyClass[], durationSec: number | undefined, now: Date = new Date(), tr: Translate = english, locale?: string): InboxOffer {
	const name = file.path.split("/").pop() ?? file.path;
	const time = recordingTime(name, file.mtime, now);
	const { start, end } = recordingSpan(time, durationSec);
	const shown = start ?? end ?? time.at;
	const length = describeLength(durationSec, tr);
	const when = describeWhen(shown, time.kind !== "day", now, locale);
	return {
		file,
		when: length ? `${when}, ${length}` : when,
		date: toISODate(shown),
		stamp: time.kind === "day" ? "" : `${pad(shown.getHours())}${pad(shown.getMinutes())}`,
		course: guessCourse(classes, time, durationSec),
	};
}

/** The name the recording gets in the course's attachment folder: `<course> <date> <time>.<ext>`, like the plugin's own recordings. */
export function inboxRecordingName(course: string, date: string, stamp: string, originalName: string): string {
	const dot = originalName.lastIndexOf(".");
	const ext = dot > 0 ? originalName.slice(dot + 1).toLowerCase() : "audio";
	return `${safeFileName(course)} ${date}${stamp ? ` ${stamp}` : ""}.${ext}`;
}

// ------------------------------------------------------------ "Not now"

/** A file the user said "Not now" to. A file of the same path and another size is a new file. */
export interface DeclinedFile {
	path: string;
	size: number;
}

/** The remembered list as it was stored; anything that is not such a list is an empty one. */
export function parseDeclined(raw: unknown): DeclinedFile[] {
	if (!Array.isArray(raw)) return [];
	const out: DeclinedFile[] = [];
	for (const item of raw as unknown[]) {
		if (typeof item !== "object" || item === null) continue;
		const { path, size } = item as { path?: unknown; size?: unknown };
		if (typeof path === "string" && path && typeof size === "number" && Number.isFinite(size)) out.push({ path, size });
	}
	return out;
}

export function isDeclined(list: DeclinedFile[], file: { path: string; size: number }): boolean {
	return list.some((d) => d.path === file.path && d.size === file.size);
}

/** The list with these files added (one entry per path, the newest last, at most MAX_DECLINED). */
export function addDeclined(list: DeclinedFile[], files: { path: string; size: number }[]): DeclinedFile[] {
	const paths = new Set(files.map((f) => f.path));
	const out = list.filter((d) => !paths.has(d.path));
	for (const f of files) out.push({ path: f.path, size: f.size });
	return out.slice(-MAX_DECLINED);
}

/** The list without files that are gone from the inbox or have another size now. */
export function pruneDeclined(list: DeclinedFile[], present: { path: string; size: number }[]): DeclinedFile[] {
	return list.filter((d) => present.some((f) => f.path === d.path && f.size === d.size));
}

function sameList(a: DeclinedFile[], b: DeclinedFile[]): boolean {
	return a.length === b.length && a.every((d, i) => d.path === b[i]?.path && d.size === b[i]?.size);
}

// ------------------------------------------------- arriving, waiting, offered

export interface InboxTrackerDeps {
	/** The clock, ms. */
	now(): number;
	/** The "Recording inbox folder" setting, as typed. */
	folder(): string;
	/** The files of the vault (or of the inbox folder; others are ignored). */
	files(): InboxFile[];
	/** The size on disk right now and when the file was last written (ms); null when the file is not there. */
	stat(path: string): Promise<{ size: number; mtime: number } | null>;
	/** Something is running (a recording, a transcription, a summary): nothing is offered meanwhile. */
	busy(): boolean;
	/** Where the "Not now" answers are kept. */
	declined: { read(): DeclinedFile[]; write(list: DeclinedFile[]): void };
	/**
	 * Files that are complete and may be offered now. `startup`: they were all in the inbox when
	 * the plugin started. The caller shows one notice whatever the number.
	 */
	offer(files: InboxFile[], startup: boolean): void;
	/**
	 * The file is a lecture's recording already: the plugin's own (a live recording's audio, a copy
	 * the panel's file button made, the file a transcription runs on) or one a lecture note embeds
	 * in its transcript. Such a file is never offered, and the list leaves it out. Left out: none is.
	 */
	inUse?(path: string): boolean;
	stableMs?: number;
}

/** Why a file that was offered is not read now (see `InboxTracker.changedSince`). */
export type InboxChange = "arriving" | "gone";

interface Arriving {
	size: number;
	/** When this size was first seen. */
	since: number;
	startup: boolean;
}

/**
 * Which inbox files are still arriving, which are complete and wait to be offered, and which
 * were offered already. Driven from outside: `saw`, `renamed` and `gone` on the vault's events,
 * `scan` once after start-up, `tick` on a timer. It never transcribes and keeps no queue of
 * work: a file is offered once (again only when the user asked while something was running).
 */
export class InboxTracker {
	private arriving = new Map<string, Arriving>();
	/** Complete, to be offered as soon as nothing is running. Value: found at start-up. */
	private held = new Map<string, boolean>();
	/** Offered in this run of the plugin, with the size they had: not offered again unless they change. */
	private offered = new Map<string, number>();
	/** The size on disk each file had when it was found complete. */
	private complete = new Map<string, number>();
	private ticking = false;

	constructor(private deps: InboxTrackerDeps) {}

	/** True while `tick` has something to do. */
	get active(): boolean {
		return this.arriving.size > 0 || this.held.size > 0;
	}

	/** True while the file's size is still being watched (it may still be copied). */
	isArriving(path: string): boolean {
		return this.arriving.has(path);
	}

	/** A file was created or changed. */
	saw(path: string, size: number): void {
		this.watch(path, size, false);
	}

	private inUse(path: string): boolean {
		return this.deps.inUse?.(path) === true;
	}

	private watch(path: string, size: number, startup: boolean): void {
		if (!isInboxAudio(path, this.deps.folder()) || this.inUse(path)) return;
		if (isDeclined(this.deps.declined.read(), { path, size })) return;
		if (this.offered.get(path) === size || this.held.has(path)) return;
		const known = this.arriving.get(path);
		if (known && known.size === size) return;
		this.arriving.set(path, { size, since: this.deps.now(), startup: known ? known.startup : startup });
	}

	/** A file was deleted, or moved out of the inbox. */
	gone(path: string): void {
		this.arriving.delete(path);
		this.held.delete(path);
		this.offered.delete(path);
		this.complete.delete(path);
		// Every deletion in the vault comes through here: the stored list is read only for the inbox's own files.
		if (!isInboxAudio(path, this.deps.folder())) return;
		const list = this.deps.declined.read();
		const kept = list.filter((d) => d.path !== path);
		if (kept.length !== list.length) this.deps.declined.write(kept);
	}

	/**
	 * A file was renamed or moved. What is known about it goes with it (a "Not now" stays one);
	 * a file that gets its real name only now (a sync tool's temporary file) counts as new.
	 */
	renamed(oldPath: string, newPath: string, size: number): void {
		const folder = this.deps.folder();
		const toInbox = isInboxAudio(newPath, folder);
		if (!toInbox && !isInboxAudio(oldPath, folder)) return;
		const arriving = this.arriving.get(oldPath);
		const held = this.held.get(oldPath);
		const offered = this.offered.get(oldPath);
		const complete = this.complete.get(oldPath);
		const declined = this.deps.declined.read().find((d) => d.path === oldPath);
		this.gone(oldPath);
		if (!toInbox) return;
		if (declined) this.deps.declined.write(addDeclined(this.deps.declined.read(), [{ path: newPath, size: declined.size }]));
		if (offered !== undefined) this.offered.set(newPath, offered);
		if (complete !== undefined) this.complete.set(newPath, complete);
		if (held !== undefined) this.held.set(newPath, held);
		else if (arriving) this.arriving.set(newPath, arriving);
		else this.saw(newPath, size);
	}

	/**
	 * Start-up: every recording in the inbox that was not answered with "Not now" is watched like
	 * a new one and then offered, all in one notice. Answers about files that are gone are dropped.
	 */
	scan(): void {
		const present = this.waiting();
		const list = this.deps.declined.read();
		const kept = pruneDeclined(list, present);
		if (!sameList(kept, list)) this.deps.declined.write(kept);
		for (const f of present) this.watch(f.path, f.size, true);
	}

	/** Every recording in the inbox now, the oldest first; those answered with "Not now" too. A lecture's recording (`inUse`) is not one. */
	waiting(): InboxFile[] {
		const folder = this.deps.folder();
		return this.deps
			.files()
			.filter((f) => isInboxAudio(f.path, folder) && !this.inUse(f.path))
			.sort((a, b) => a.mtime - b.mtime || a.path.localeCompare(b.path));
	}

	/** The recordings that were offered and are still there, without an answer. */
	unanswered(): InboxFile[] {
		const declined = this.deps.declined.read();
		return this.waiting().filter((f) => !this.arriving.has(f.path) && !this.held.has(f.path) && !isDeclined(declined, f));
	}

	/**
	 * Looks at the files that are arriving: one whose size has not changed for `stableMs` is
	 * complete. Complete files are offered together, unless something is running; then they wait
	 * for a later tick.
	 */
	async tick(): Promise<void> {
		if (this.ticking || !this.active) return;
		this.ticking = true;
		try {
			const stableMs = this.deps.stableMs ?? STABLE_MS;
			for (const [path, entry] of [...this.arriving]) {
				const size = await this.deps.stat(path).then(
					(stat) => stat?.size ?? null,
					() => entry.size,
				);
				// Forgotten, renamed or changed by an event while the size was being read.
				if (this.arriving.get(path) !== entry) continue;
				const now = this.deps.now();
				if (size === null) {
					this.arriving.delete(path);
				} else if (size !== entry.size) {
					entry.size = size;
					entry.since = now;
				} else if (size > 0 && now - entry.since >= stableMs) {
					this.arriving.delete(path);
					this.held.set(path, entry.startup);
					this.complete.set(path, size);
				} else if (size === 0 && now - entry.since >= EMPTY_GIVE_UP_MS) {
					this.arriving.delete(path);
				}
			}
			if (this.held.size === 0 || this.deps.busy()) return;
			const byPath = new Map(this.waiting().map((f) => [f.path, f]));
			const files: InboxFile[] = [];
			let startup = true;
			for (const [path, fromStartup] of this.held) {
				// Gone, or a lecture's recording by now (the note that embeds it was written meanwhile).
				const file = byPath.get(path);
				if (!file) continue;
				files.push(file);
				this.offered.set(path, file.size);
				if (!fromStartup) startup = false;
			}
			this.held.clear();
			if (files.length > 0) this.deps.offer(files, startup);
		} finally {
			this.ticking = false;
		}
	}

	/** "Not now": remembered by path and size, so these files are not offered at the next start either. */
	decline(files: InboxFile[]): void {
		for (const f of files) {
			this.arriving.delete(f.path);
			this.held.delete(f.path);
		}
		this.deps.declined.write(addDeclined(this.deps.declined.read(), files));
	}

	/**
	 * Asked when Transcribe is clicked (a notice or a list can be old) and again before the file is
	 * moved: whether the file is still as it was offered. "arriving": it is being watched again (a
	 * sync tool went on writing after a pause), or its size on disk is not the size it was found
	 * complete with (or, for a file never watched, the size it was offered with), or it was never
	 * found complete and was written less than `stableMs` ago (a list drawn before the start-up look,
	 * while a copy pauses, shows the same size it has now); it is watched from now on and offered
	 * again once its size stays the same. "gone": it is not on the disk any more. null: it may be read.
	 */
	async changedSince(file: InboxFile): Promise<InboxChange | null> {
		if (this.arriving.has(file.path)) return "arriving";
		const stat = await this.deps.stat(file.path).catch(() => null);
		if (stat === null) return "gone";
		const size = stat.size;
		const known = this.complete.get(file.path);
		if (size === (known ?? file.size)) {
			// Found complete by the tracker (its size stayed the same for `stableMs`), or untouched for as long.
			if (known !== undefined || this.deps.now() - stat.mtime >= (this.deps.stableMs ?? STABLE_MS)) return null;
		}
		this.held.delete(file.path);
		this.offered.delete(file.path);
		this.complete.delete(file.path);
		this.arriving.set(file.path, { size, since: this.deps.now(), startup: false });
		return "arriving";
	}

	/** The user asked for this file while something was running: it is offered again when that has ended. */
	later(file: InboxFile): void {
		this.arriving.delete(file.path);
		this.offered.delete(file.path);
		this.held.set(file.path, false);
	}
}

// ------------------------------------------------------ a lecture's recording

/**
 * Whether one of a note's embeds of the file stands in its Transcript section: that is where the
 * plugin puts a lecture's recording (`![[Machine Learning 2026-11-02 1002.webm]]` under
 * `## Transcript`, or `### Transcript` in a date section). An embed anywhere else (a phone app
 * that drops the recording into the open note) does not make it a lecture's. Lines count from 0;
 * `embedLines`: the lines of the embeds of this file.
 */
export function embeddedInTranscript(embedLines: number[], headings: { line: number; heading: string }[]): boolean {
	const sorted = [...headings].sort((a, b) => a.line - b.line);
	return embedLines.some((line) => {
		let under: string | undefined;
		for (const h of sorted) {
			if (h.line >= line) break;
			under = h.heading;
		}
		return under?.trim() === SECTION_TRANSCRIPT;
	});
}

// ------------------------------------------------- a transcription cut off

/**
 * A transcription from the inbox that has begun and not ended: kept outside the note (local to
 * this device and vault) from the moment its note is known until it has ended well. The note gets
 * the part that is transcribed every minute, so after a crash (or when the file was found still
 * growing) it holds part of this file's transcript; the next run on the file starts again from
 * `prior`, the transcript that was in the note before, instead of adding the whole after that part.
 */
export interface InboxRun {
	/** The inbox file. */
	path: string;
	/** The lecture note, and its date section when lectures are kept in the course note. */
	note: string;
	heading?: string;
	/** The note's transcript before the run (cleaned as the session reads it). */
	prior: string;
}

export function parseInboxRun(raw: unknown): InboxRun | null {
	if (typeof raw !== "object" || raw === null) return null;
	const { path, note, heading, prior } = raw as Record<string, unknown>;
	if (typeof path !== "string" || !path || typeof note !== "string" || !note || typeof prior !== "string") return null;
	return { path, note, ...(typeof heading === "string" && heading ? { heading } : {}), prior };
}

/**
 * The transcript a run of `path` into `target` starts from, given what is in the note now
 * (`current`) and a run that was cut off. That run's `prior` when it was the same file into the same
 * note and the note still begins with it (what follows is the part the cut-off run wrote), else
 * `current`. When an embedded recording follows, only the text up to it is the cut-off run's part
 * (that run embeds nothing before its file is moved): from the embed on it is a recording or a file
 * transcribed into the note since then, which is kept after `prior`. `resumed`: a cut-off run's
 * part is left out.
 */
export function priorForRun(run: InboxRun | null, path: string, target: { path: string; parentHeading?: string }, current: string): { prior: string; resumed: boolean } {
	if (!run || run.path !== path || run.note !== target.path || (run.heading ?? "") !== (target.parentHeading ?? "")) return { prior: current, resumed: false };
	if (!current.startsWith(run.prior)) return { prior: current, resumed: false };
	const after = current.slice(run.prior.length);
	const embed = /^[ \t]*!\[\[[^\]]*\]\][ \t]*$/m.exec(after);
	const part = embed ? after.slice(0, embed.index) : after;
	const since = embed ? after.slice(embed.index).trim() : "";
	return { prior: [run.prior, since].filter((s) => s !== "").join("\n\n"), resumed: part.trim() !== "" };
}
