// Deadlines from a lecture's summary go to the course note's TODO list: each bullet under the
// summary's "Announcements and deadlines" becomes an unchecked checkbox there, with its [mm:ss]
// kept and a link back to the lecture, so the student can check it by ear. The words of a bullet
// are copied as the model wrote them: no date is computed or rewritten here.
//
// What counts as "already there" (so a re-summarize adds no near-duplicates, and an item the
// student ticked or deleted does not come back):
//   1. a line of the TODO list with the same words (the timestamp, the link back, capitals,
//      punctuation and spacing are not compared; a wikilink counts by the words it shows), unless
//      that line is ticked and links back to another lecture: that deadline is done, and the same
//      words in a later lecture ("Quiz on Friday" in week 1 and again in week 2) are a new one;
//   2. a line of the TODO list that links to this lecture and has the same timestamp (the same
//      announcement in other words);
//   3. a bullet an earlier summary of this lecture offered, by the same two tests: what the record
//      of offered deadlines keeps for the lecture (`OfferedDeadlines`, every summary whose deadlines
//      were offered), and the bullets of the summary that is being replaced. If it is not in the
//      list now, the student removed it.
// Pure functions; the record is kept by the caller.

import { addTodos, sectionBody, SECTION_TODO } from "./notes";
import { findTimestamps } from "./transcript";

export const SECTION_DEADLINES = "Announcements and deadlines";

export interface DeadlineSource {
	/** The summary that was just written. */
	summary: string;
	/** The Summary section as it was before this one replaced it (empty or a placeholder the first time). */
	previous?: string;
	/** Link target of the lecture: the note's path without `.md`, with `#heading` for a date section of a course note. */
	lecture: string;
	/** Text of the link back (the lecture's date). */
	label: string;
	/** What earlier summaries of this lecture offered (from the record, see `DeadlineRecord`). */
	offered?: { keys: readonly string[]; times: readonly number[] };
}

const BULLET = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/;
/** Dates the Tasks plugin writes after its markers (`✅ 2026-12-04` when an item is ticked). */
const TASK_DATES = /(?:📅|⏳|🛫|✅|➕|❌)\s*\d{4}-\d{2}-\d{2}/gu;
/** A bullet that says there is nothing ("None", "No announcements were made in this lecture"), as letters and digits only. */
const NOTHING =
	/^(?:none|nothing|n a|no (?:announcements?|deadlines?)(?: (?:or|and|nor) (?:announcements?|deadlines?))?)(?: (?:was|were))?(?: (?:mentioned|announced|given|stated|said|noted|made))?(?: (?:in|for|during) (?:this|the) (?:lecture|part|class|transcript|session))?$/;
/** The same with more words: "No upcoming deadlines were mentioned", "There were no announcements", "No homework, exams, or readings were mentioned". */
const NOTHING_SAID =
	/^(?:there (?:was|were|is|are) )?no(?: (?:specific|explicit|upcoming|new|further|other|particular))*(?: (?:announcements?|deadlines?|homework|assignments?|exams?|readings?|quiz|quizzes|tests?|projects?|due|dates?|logistics|information|and|or|nor|about))+(?: (?:was|were))(?: (?:mentioned|announced|given|stated|said|noted|made|discussed|provided))?(?: (?:in|for|during) (?:this|the) (?:lecture|part|class|transcript|session))?$|^there (?:was|were|is|are) no(?: (?:specific|explicit|upcoming|new|further|other|particular))*(?: (?:announcements?|deadlines?|homework|assignments?|exams?|readings?|and|or|nor))+(?: (?:mentioned|announced|given|stated|made|discussed))?(?: (?:in|for|during) (?:this|the) (?:lecture|part|class|transcript|session))?$/;
const NOTHING_ELSEWHERE: ReadonlySet<string> = new Set(["keine", "keiner", "nichts", "ninguno", "ninguna", "nada", "aucun", "aucune", "rien", "nessuno", "nessuna", "niente", "nenhum", "nenhuma", "geen"]);

/** The link back `addDeadlines` puts after a deadline's words: `([[lecture|date]])`. */
const LINK_BACK = /\(\[\[([^\]|]*)(?:\|[^\]]*)?\]\]\)/g;
const WIKILINK = /\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g;
const TICKED = /^\s*(?:[-*+]|\d{1,3}[.)])\s+\[[xX]\]/;

/**
 * What two lines are compared by: the words only. The list marker and checkbox, `[mm:ss]`
 * timestamps, the link back, the Tasks plugin's dates, capitals, punctuation, emphasis and
 * spacing are left out. Any other wikilink counts by its words (the text shown, else the note's
 * name): "chapter [[Ch5]]" and "chapter [[Ch6]]" are two deadlines.
 */
export function deadlineKey(line: string): string {
	return line
		.replace(/^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?/, "")
		.replace(LINK_BACK, " ")
		.replace(WIKILINK, (_link, target: string, shown?: string) => ` ${shown ?? target.split("/").pop() ?? ""} `)
		.replace(/\[\d{1,3}:\d{2}(?::\d{2})?\]/g, " ")
		.replace(TASK_DATES, " ")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

/** The key of a bullet that has lost its list mark already: "5. Oktober: …" begins with a day, not with a second mark. */
const bulletKey = (bullet: string): string => deadlineKey(`- ${bullet}`);

function saysNothing(key: string): boolean {
	return key === "" || NOTHING.test(key) || NOTHING_SAID.test(key) || NOTHING_ELSEWHERE.has(key);
}

/**
 * The bullets under "Announcements and deadlines", as written, `[mm:ss]` included. A bullet
 * indented under another is a detail of it and stays on its line; text that is not a bullet, and
 * a bullet that only says there is nothing, are left out.
 */
export function deadlineBullets(summary: string): string[] {
	const body = sectionBody(summary, SECTION_DEADLINES);
	if (!body) return [];
	const items: string[] = [];
	/** Indentation of the list's own bullets (-1: none seen yet). */
	let top = -1;
	/** The last item can still take a continuation line (no blank line since). */
	let open = false;
	for (const raw of body.split("\n")) {
		if (!raw.trim()) {
			open = false;
			continue;
		}
		const indent = /^\s*/.exec(raw)?.[0].length ?? 0;
		const bullet = BULLET.exec(raw);
		const last = items.length - 1;
		if (!bullet) {
			// A wrapped line of the bullet above; anything else is prose, not an item.
			if (open && top >= 0 && indent > top && !raw.trim().startsWith("#")) items[last] = `${items[last] ?? ""} ${raw.trim()}`;
			continue;
		}
		const text = (bullet[2] ?? "").trim();
		if (top < 0) top = indent;
		if (indent > top && last >= 0) {
			// "Project groups: [11:00]" is a label for what is under it; other details are set off with "; ".
			if (text) items[last] = `${items[last] ?? ""}${/:(?:\*\*|__)?(?:\s*\[\d{1,3}:\d{2}(?::\d{2})?\])?$/.test(items[last] ?? "") ? " " : "; "}${text}`;
		} else if (text) {
			items.push(text);
		}
		open = items.length > 0;
	}
	return items.filter((item) => !saysNothing(deadlineKey(item)));
}

/** Link target of a lecture for the link back (see `DeadlineSource.lecture`). */
export function lectureLinkTarget(target: { path: string; parentHeading?: string }): string {
	const heading = target.parentHeading?.replace(/^#+\s*/, "").trim();
	return `${target.path.replace(/\.md$/, "")}${heading ? `#${heading}` : ""}`;
}

function stamps(line: string): number[] {
	return findTimestamps(line).map((s) => s.seconds);
}

/**
 * Whether a link target names the lecture (`DeadlineSource.lecture`): the whole path, or the
 * shortest form Obsidian writes when links are updated after a rename (`2026-10-12`,
 * `Machine Learning/2026-10-12`, `Bio#2026-11-18`), with or without `.md`.
 */
function isLecture(target: string, lecture: string): boolean {
	const t = target.trim().replace(/\.md(?=#|$)/, "");
	return t !== "" && (t === lecture || lecture.endsWith(`/${t}`));
}

/**
 * The checkbox lines to add to the course note for this summary: its deadline bullets that are
 * not already there (the three tests at the top of this file), each as
 * `- [ ] <bullet as written> ([[<lecture>|<label>]])`.
 */
export function newDeadlines(courseNote: string, source: DeadlineSource): string[] {
	const bullets = deadlineBullets(source.summary);
	if (bullets.length === 0) return [];
	const seenWords = new Set<string>();
	const seenTimes = new Set<number>();
	const fromLecture = (line: string): boolean => [...line.matchAll(WIKILINK)].some((m) => isLecture(m[1] ?? "", source.lecture));
	for (const line of (sectionBody(courseNote, `## ${SECTION_TODO}`) ?? "").split("\n")) {
		const key = deadlineKey(line);
		const mine = fromLecture(line);
		// Ticked, from another lecture: done, and not this lecture's to repeat (see rule 1 above).
		const doneElsewhere = !mine && TICKED.test(line) && [...line.matchAll(LINK_BACK)].length > 0;
		if (key && !doneElsewhere) seenWords.add(key);
		if (mine) for (const s of stamps(line)) seenTimes.add(s);
	}
	for (const key of source.offered?.keys ?? []) seenWords.add(key);
	for (const s of source.offered?.times ?? []) seenTimes.add(s);
	for (const bullet of deadlineBullets(source.previous ?? "")) {
		seenWords.add(bulletKey(bullet));
		for (const s of stamps(bullet)) seenTimes.add(s);
	}
	const out: string[] = [];
	for (const bullet of bullets) {
		const key = bulletKey(bullet);
		if (seenWords.has(key) || stamps(bullet).some((s) => seenTimes.has(s))) continue;
		// Two announcements in one paragraph share a timestamp, so within one summary only the words are compared.
		seenWords.add(key);
		out.push(`- [ ] ${bullet} ([[${source.lecture}|${source.label}]])`);
	}
	return out;
}

// ------------------------------------------------- the record of offered deadlines

/** What the summaries of one lecture offered to the TODO list so far: the words and timestamps of their bullets. */
export interface OfferedDeadlines {
	/** `DeadlineSource.lecture`. */
	lecture: string;
	keys: string[];
	times: number[];
}

/** At most this many lectures are remembered, the oldest go first; and this many words and times per lecture. */
export const MAX_OFFERED_LECTURES = 400;
const MAX_OFFERED_PER_LECTURE = 100;

/** The record as it was stored; anything that is not such a list is an empty one. */
export function parseOffered(raw: unknown): OfferedDeadlines[] {
	if (!Array.isArray(raw)) return [];
	const out: OfferedDeadlines[] = [];
	for (const item of raw as unknown[]) {
		if (typeof item !== "object" || item === null) continue;
		const { lecture, keys, times } = item as Record<string, unknown>;
		if (typeof lecture !== "string" || !lecture || !Array.isArray(keys) || !Array.isArray(times)) continue;
		out.push({
			lecture,
			keys: (keys as unknown[]).filter((k): k is string => typeof k === "string" && k !== ""),
			times: (times as unknown[]).filter((s): s is number => typeof s === "number" && Number.isFinite(s)),
		});
	}
	return out;
}

/** The record with this summary's bullets added for the lecture (the lecture moves to the end, the newest). */
export function withOffered(list: OfferedDeadlines[], lecture: string, summary: string): OfferedDeadlines[] {
	const bullets = deadlineBullets(summary);
	if (bullets.length === 0) return list;
	const before = list.find((e) => e.lecture === lecture);
	const keys = new Set(before?.keys ?? []);
	const times = new Set(before?.times ?? []);
	for (const bullet of bullets) {
		keys.add(bulletKey(bullet));
		for (const s of stamps(bullet)) times.add(s);
	}
	const entry: OfferedDeadlines = { lecture, keys: [...keys].slice(-MAX_OFFERED_PER_LECTURE), times: [...times].slice(-MAX_OFFERED_PER_LECTURE) };
	return [...list.filter((e) => e !== before), entry].slice(-MAX_OFFERED_LECTURES);
}

/** The record after a note (`.md`) or a folder was renamed or moved: its lectures go with it. */
export function renameOffered(list: OfferedDeadlines[], oldPath: string, newPath: string): OfferedDeadlines[] {
	if (!oldPath || oldPath === newPath) return list;
	let changed = false;
	const out = list.map((e) => {
		const cut = e.lecture.indexOf("#");
		const path = cut < 0 ? e.lecture : e.lecture.slice(0, cut);
		const heading = cut < 0 ? "" : e.lecture.slice(cut);
		let to: string | null = null;
		if (`${path}.md` === oldPath) to = newPath.replace(/\.md$/, "");
		else if (path.startsWith(`${oldPath}/`)) to = `${newPath}/${path.slice(oldPath.length + 1)}`;
		if (to === null) return e;
		changed = true;
		return { ...e, lecture: `${to}${heading}` };
	});
	return changed ? out : list;
}

/** The record of offered deadlines, kept by the caller in `store` (the plugin: local to this device and vault). */
export class DeadlineRecord {
	constructor(private store: { read(): unknown; write(list: OfferedDeadlines[] | null): void }) {}

	/** What earlier summaries of the lecture offered: for `DeadlineSource.offered`. */
	offered(lecture: string): { keys: string[]; times: number[] } | undefined {
		const entry = parseOffered(this.store.read()).find((e) => e.lecture === lecture);
		return entry ? { keys: entry.keys, times: entry.times } : undefined;
	}

	/** The deadlines of this summary of the lecture were offered (added, or found there already). */
	remember(lecture: string, summary: string): void {
		const list = parseOffered(this.store.read());
		const next = withOffered(list, lecture, summary);
		if (next !== list) this.store.write(next);
	}

	/** A note or a folder was renamed or moved. */
	renamed(oldPath: string, newPath: string): void {
		const list = parseOffered(this.store.read());
		const next = renameOffered(list, oldPath, newPath);
		if (next !== list) this.store.write(next.length > 0 ? next : null);
	}
}

/** The course note with this summary's new deadlines under `## TODO`, and how many were added. Unchanged when there are none. */
export function addDeadlines(courseNote: string, source: DeadlineSource): { markdown: string; added: number } {
	const todos = newDeadlines(courseNote, source);
	return { markdown: todos.length > 0 ? addTodos(courseNote, todos) : courseNote, added: todos.length };
}
