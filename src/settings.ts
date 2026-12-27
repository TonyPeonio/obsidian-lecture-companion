import type { AudioSource } from "./core/audio/sources";
import type { LmsKind } from "./core/lms";
import type { SpeechProvider } from "./core/providers";
export type LlmProvider = "ollama" | "openai";
export type NoteMode = "per-lecture" | "per-course-section";
export type ThinkingMode = "auto" | "on" | "off";
/** ask = show the picker; auto = attach without asking when the match is clear; always = attach the top match without asking; off = never match. */
export type SlideMatching = "ask" | "auto" | "always" | "off";

/** Normalizes a dropdown value (or anything from settings data) to a slide-matching mode; unknown values mean "ask". */
export function parseSlideMatching(v: unknown): SlideMatching {
	return v === "auto" || v === "always" || v === "off" ? v : "ask";
}

export interface LectureCompanionSettings {
	// Whisper
	whisperBinaryPath: string;
	whisperModel: string;
	/** 0 = all logical CPUs. */
	threads: number;
	language: string;
	/** When set, use this whisper-server instead of spawning one. */
	remoteWhisperUrl: string;
	idleUnloadMinutes: number;
	useVad: boolean;
	/** Extra command-line arguments for whisper-server, e.g. "-fa" on a GPU build. */
	extraServerArgs: string;
	// Recording
	keepAudio: boolean;
	/**
	 * Where recordings and downloaded slides go. `{{notefolder}}` = the lecture note's folder.
	 * Empty = Obsidian's own "Default location for new attachments".
	 */
	attachmentFolder: string;
	chunkSeconds: number;
	silenceCutMs: number;
	/** Microphone, the computer's own output (a Zoom, Teams or YouTube lecture), or both mixed. */
	audioSource: AudioSource;
	inputDeviceId: string;
	/** Stop automatically after this long. 0 = never. */
	maxRecordingMinutes: number;
	/** Stop automatically after this long without any speech. 0 = never. */
	autoStopSilenceMinutes: number;
	// Canvas
	canvasUrl: string;
	canvasToken: string;
	/** "Today's" slides include files changed in the last N days (1 = today only). */
	lookbackDays: number;
	slideMatching: SlideMatching;
	/** Convert downloaded .pptx decks to PDF (needs PowerPoint or LibreOffice) so Obsidian shows them inline. */
	convertPptxToPdf: boolean;
	/** Keep the original .pptx next to the PDF. */
	keepPptx: boolean;
	/** One per line: `canvas course id, name or code = name used in the vault`. Learned automatically from the course picker. */
	courseAliases: string;
	/** Canvas course ids, one per line, left out of the course list, matching and the daily pull (courses you are enrolled in but never record). */
	hiddenCourses: string;
	courseFolder: string;
	/** One per line: `course id or name = path/to/note.md` */
	courseNotes: string;
	dateHeading: string;
	autoPullDaily: boolean;
	lastCanvasPull: string;
	// Summaries
	ollamaUrl: string;
	ollamaModel: string;
	summarizeOnStop: boolean;
	numCtx: number;
	thinking: ThinkingMode;
	summaryInstructions: string;
	/** After the summary, answer its review questions from the transcript and write a `## Flashcards` section (Spaced Repetition `Question::Answer` lines). One extra model call per lecture. */
	flashcards: boolean;
	// Notes
	noteMode: NoteMode;
	/** Course names typed by hand (one per line) for the picker when Canvas is not configured. */
	manualCourses: string;
	/** Append the lecture-note conventions to Local Vault Agent's AGENT.md when it exists. */
	agentBridge: boolean;
	// Meetings
	/** `old name = name now` of renamed courses, one per line: another course can have the old name now (see `noteSetFor`). */
	formerCourseNames: string;
	/** `name now = name before` of last year's courses, one per line: the site's course with a similar name is this year's. */
	pastCourses: string;
	/** Meeting series (work, club, 1:1s), one name per line: never looked up in Canvas, filed under `meetingFolder`, summarized as meetings. */
	meetings: string;
	meetingFolder: string;
	// 0.2.0
	/** Put a short course vocabulary (names, slide terms, defined terms) in front of each whisper prompt. */
	whisperVocabulary: boolean;
	/** Extra words for whisper, one line per course: `Course = Prof. Nguyen, Bayes` (a line without `=` applies to every course). */
	vocabularyExtra: string;
	/** After slides are matched, link transcript paragraphs to the slide being discussed. */
	alignSlides: boolean;
	/** Put the text of a deck the student added to the Slides section under it, for the summary and the links (see core/own-slides). */
	readOwnSlides: boolean;
	/** Mark short questions from the room with **Q:** in the transcript. */
	detectQuestions: boolean;
	/** "Catch me up" summarizes this many minutes of the live transcript. */
	catchUpMinutes: number;
	/** Ask "<course> starts in 2 min. Record?" before a class. */
	classReminders: boolean;
	/** Use Canvas calendar events as class times too. */
	classRemindersCanvas: boolean;
	/** Weekly class times, one per line: `Machine Learning = Mon Wed Fri 10:00-10:50`. */
	classSchedule: string;
	/** Minutes before the start to ask. */
	reminderLeadMinutes: number;
	// 0.3.0
	/** Where slides come from: none, Canvas or Moodle. */
	lms: LmsKind;
	moodleUrl: string;
	moodleToken: string;
	/** Ollama (default) or an OpenAI-compatible server (LM Studio, llama.cpp, Jan, vLLM). */
	llmProvider: LlmProvider;
	openaiUrl: string;
	openaiModel: string;
	/** Optional; most local servers need none. */
	openaiKey: string;
	/** Language of summaries, flashcards and review notes; empty = the lecture's language. */
	summaryLanguage: string;
	/** Target language of "Translate the transcript". */
	translateLanguage: string;
	/** The setup checklist was shown once. */
	setupShown: boolean;
	/** The student was told once that there are flashcards. */
	flashcardsOffered: boolean;
	/** Set once the course notes from before 0.1.19 (`<folder>/<course>.md`) were moved into their course folders. */
	courseNotesInFolders: boolean;
	/** Set once links left pointing at a course's old folder name (renames before 0.3.1) were repaired. */
	courseLinksRepaired: boolean;
	// 0.5.0
	/** Battery saver: on a low battery, record the audio only and write the transcript and the summary later. */
	batterySaver: boolean;
	/** Live transcription runs only while the battery is ABOVE this percentage. */
	batteryTranscribeAbove: number;
	/** The summary after Stop is written only when the battery is AT or above this percentage. */
	batterySummaryAtLeast: number;
	/** A battery that is charging is not restricted, whatever its level. Off: the level decides, plugged in or not. */
	batteryIgnoreWhenCharging: boolean;
	// 0.6.0
	/**
	 * Lectures on the waiting list are finished while another lecture is being recorded or a file is
	 * being transcribed (the live recording goes first). Off: the list waits until that has ended.
	 */
	catchUpWhileRecording: boolean;
	// 0.7.0
	/** After a lecture is summarized, add the bullets under "Announcements and deadlines" to the course note's TODO list (see core/deadlines). */
	deadlinesToTodo: boolean;
	/** A vault folder where phone recordings arrive; an audio file that appears there is offered for transcription (never transcribed by itself). Empty = off. */
	recordingInboxFolder: string;
	// 0.9.0
	/** whisper.cpp (this computer or a whisper-server elsewhere), or an OpenAI-compatible speech API. */
	speechProvider: SpeechProvider;
	speechApiUrl: string;
	speechApiModel: string;
	speechApiKey: string;
	/** Show every setting; off for a new install, where the settings tab shows the ones most people need. */
	showAdvanced: boolean;
}

export const DEFAULT_SETTINGS: LectureCompanionSettings = {
	whisperBinaryPath: "",
	whisperModel: "large-v3-turbo",
	threads: 0,
	language: "en",
	remoteWhisperUrl: "",
	idleUnloadMinutes: 10,
	useVad: false,
	extraServerArgs: "",
	keepAudio: true,
	attachmentFolder: "{{notefolder}}/attachments",
	chunkSeconds: 20,
	silenceCutMs: 700,
	audioSource: "microphone",
	inputDeviceId: "",
	maxRecordingMinutes: 180,
	autoStopSilenceMinutes: 15,
	canvasUrl: "",
	canvasToken: "",
	lookbackDays: 1,
	slideMatching: "ask",
	convertPptxToPdf: true,
	keepPptx: false,
	courseAliases: "",
	hiddenCourses: "",
	courseFolder: "Courses",
	courseNotes: "",
	dateHeading: "## {{date}}",
	autoPullDaily: false,
	lastCanvasPull: "",
	ollamaUrl: "http://localhost:11434",
	ollamaModel: "qwen3.5:9b",
	summarizeOnStop: true,
	numCtx: 32768,
	thinking: "off",
	summaryInstructions: "",
	flashcards: false,
	noteMode: "per-lecture",
	manualCourses: "",
	agentBridge: true,
	meetings: "",
	formerCourseNames: "",
	pastCourses: "",
	meetingFolder: "Meetings",
	courseNotesInFolders: false,
	courseLinksRepaired: false,
	whisperVocabulary: true,
	vocabularyExtra: "",
	alignSlides: true,
	readOwnSlides: true,
	detectQuestions: true,
	catchUpMinutes: 5,
	classReminders: true,
	classRemindersCanvas: true,
	classSchedule: "",
	reminderLeadMinutes: 2,
	lms: "none",
	moodleUrl: "",
	moodleToken: "",
	llmProvider: "ollama",
	openaiUrl: "http://localhost:1234",
	openaiModel: "",
	openaiKey: "",
	summaryLanguage: "",
	translateLanguage: "English",
	setupShown: false,
	flashcardsOffered: false,
	batterySaver: true,
	batteryTranscribeAbove: 50,
	// Most laptops in a lecture hall are below 80%, and a first recording that ends without a summary
	// looks broken. An install from before 0.9.0 keeps its 80 (see migrateSettings).
	batterySummaryAtLeast: 40,
	batteryIgnoreWhenCharging: false,
	catchUpWhileRecording: true,
	deadlinesToTodo: true,
	recordingInboxFolder: "",
	speechProvider: "whisper",
	speechApiUrl: "https://api.groq.com/openai/v1",
	speechApiModel: "whisper-large-v3-turbo",
	speechApiKey: "",
	showAdvanced: false,
};

/** The summary threshold of 0.5.0 to 0.8.1, kept by everyone who had the plugin then. */
export const SUMMARY_THRESHOLD_BEFORE_0_9 = 80;

/** The saved values without those a setting cannot have (null, a list): left by a hand or a sync in data.json, one of them would keep the plugin from starting. */
function usable(saved: Partial<LectureCompanionSettings>): Partial<LectureCompanionSettings> {
	const kinds = new Map(Object.entries(DEFAULT_SETTINGS).map(([key, value]) => [key, typeof value]));
	return Object.fromEntries(Object.entries(saved).filter(([key, value]) => !kinds.has(key) || typeof value === kinds.get(key)));
}

/**
 * Settings saved by an earlier version, with defaults filled in. Before 0.3.0 Canvas was the only
 * course site, so a saved Canvas URL and token mean "Canvas"; and an existing install has seen
 * the plugin already, so it skips the first-run checklist.
 */
export function migrateSettings(saved: Partial<LectureCompanionSettings> | null | undefined): LectureCompanionSettings {
	const out: LectureCompanionSettings = { ...DEFAULT_SETTINGS, ...usable(saved ?? {}) };
	// A new install has no notes from before 0.1.19 to move: a note beside a course's folder is the
	// student's own. (undefined: the settings could not be read, and nothing is known.)
	if (saved === null) {
		out.courseNotesInFolders = true;
		out.courseLinksRepaired = true;
	}
	// An install from before 0.9.0: its settings tab keeps every row, and the battery threshold for
	// summaries stays what it was.
	if (saved && saved.showAdvanced === undefined) {
		out.showAdvanced = true;
		if (saved.batterySummaryAtLeast === undefined) out.batterySummaryAtLeast = SUMMARY_THRESHOLD_BEFORE_0_9;
	}
	if (saved && saved.lms === undefined) {
		out.lms = saved.canvasUrl && saved.canvasToken ? "canvas" : "none";
		if (saved.setupShown === undefined && (saved.whisperBinaryPath !== undefined || saved.canvasUrl)) out.setupShown = true;
	}
	return out;
}

/** Parses the `key = path` overrides. Keys are matched case-insensitively against course id, name and code. */
export function parseCourseNotes(text: string): { key: string; path: string }[] {
	const out: { key: string; path: string }[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const idx = line.indexOf("=");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim().toLowerCase();
		let path = line.slice(idx + 1).trim();
		if (!key || !path) continue;
		if (!path.toLowerCase().endsWith(".md")) path += ".md";
		out.push({ key, path: path.replace(/^\/+/, "") });
	}
	return out;
}

export function courseNoteOverride(
	settings: LectureCompanionSettings,
	course: { id?: number; name: string; courseCode?: string },
): string | undefined {
	const keys = [course.id !== undefined ? String(course.id) : "", course.name, course.courseCode ?? ""]
		.filter(Boolean)
		.map((k) => k.toLowerCase());
	for (const entry of parseCourseNotes(settings.courseNotes)) {
		if (keys.includes(entry.key)) return entry.path;
	}
	return undefined;
}

/** The `course = note` lines with each note at its place now: `now` gives it for a path. Other lines stay as they are. */
export function withCourseNotesAt(text: string, now: (path: string) => string): string {
	return text
		.split("\n")
		.map((line) => {
			const [entry] = parseCourseNotes(line);
			const path = entry && now(entry.path);
			return !entry || path === entry.path ? line : `${line.slice(0, line.indexOf("=")).trim()} = ${path}`;
		})
		.join("\n");
}

/** The `course = note` lines, with the course `to` in those that `isTheirs` picks by their key (lower case) and path. Other lines stay as they are, and so do the ones that `stays` picks: they get the new line after them. */
export function withCourseNotesOf(text: string, to: string, isTheirs: (key: string, path: string) => boolean, stays: (key: string) => boolean = () => false): string {
	return mapLines(text, (line) => {
		const [entry] = parseCourseNotes(line);
		if (!entry || !isTheirs(entry.key, entry.path)) return null;
		const renamed = `${to} = ${line.slice(line.indexOf("=") + 1).trim()}`;
		return stays(entry.key) ? `${line}\n${renamed}` : renamed;
	});
}

/** Renames in a setting with one entry per line. `fn` gives the renamed line, or null for a line of another course. No line is there twice. */
function mapLines(text: string, fn: (line: string) => string | null): string {
	const renamed = new Set<string>();
	return text
		.split("\n")
		.flatMap((line) => {
			const now = fn(line);
			if (now === null) return [line];
			if (renamed.has(now)) return [];
			renamed.add(now);
			return [now];
		})
		.join("\n");
}

/** `key = value` lines; keys lower-cased. Shared by the alias and note-override settings. */
export function parseKeyValueLines(text: string): { key: string; value: string }[] {
	const out: { key: string; value: string }[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const idx = line.indexOf("=");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim().toLowerCase();
		const value = line.slice(idx + 1).trim();
		if (key && value) out.push({ key, value });
	}
	return out;
}

/** The name notes use for a Canvas course: an alias if one is set, else Canvas's full course name. */
export function vaultCourseName(settings: LectureCompanionSettings, course: { id: number; name: string; courseCode?: string }): string {
	const keys = [String(course.id), course.name, course.courseCode ?? ""].filter(Boolean).map((k) => k.toLowerCase());
	for (const entry of parseKeyValueLines(settings.courseAliases)) {
		if (keys.includes(entry.key)) return entry.value;
	}
	return course.name;
}

/** Adds `id = alias` unless the course already has an alias. Returns true when settings changed. */
export function addCourseAlias(settings: LectureCompanionSettings, course: { id: number; name: string; courseCode?: string }, alias: string): boolean {
	const keys = [String(course.id), course.name, course.courseCode ?? ""].filter(Boolean).map((k) => k.toLowerCase());
	const wanted = alias.trim();
	// Typing Canvas's own full name carries no preference; anything else (a short name, the course code) is worth remembering.
	if (!wanted || wanted.toLowerCase() === course.name.toLowerCase()) return false;
	if (parseKeyValueLines(settings.courseAliases).some((e) => keys.includes(e.key))) return false;
	const line = `${course.id} = ${wanted}`;
	settings.courseAliases = settings.courseAliases.trim() ? `${settings.courseAliases.trim()}\n${line}` : line;
	return true;
}

/** Sets (or clears, when `alias` is empty or equals Canvas's own full name) the vault name for a course. */
export function setCourseAlias(settings: LectureCompanionSettings, course: { id: number; name: string; courseCode?: string }, alias: string): void {
	const keys = [String(course.id), course.name, course.courseCode ?? ""].filter(Boolean).map((k) => k.toLowerCase());
	const kept = settings.courseAliases
		.split("\n")
		.filter((line) => {
			const parsed = parseKeyValueLines(line)[0];
			return !parsed || !keys.includes(parsed.key);
		})
		.filter((line) => line.trim().length > 0);
	const wanted = alias.trim();
	if (wanted && wanted.toLowerCase() !== course.name.toLowerCase()) kept.push(`${course.id} = ${wanted}`);
	settings.courseAliases = kept.join("\n");
}

/** Canvas ids of the courses the user hid. */
export function hiddenCourseIds(settings: LectureCompanionSettings): Set<number> {
	const ids = new Set<number>();
	for (const raw of settings.hiddenCourses.split("\n")) {
		const n = Number(raw.trim());
		if (raw.trim() && Number.isInteger(n)) ids.add(n);
	}
	return ids;
}

/** Hides or shows a Canvas course. Returns true when settings changed. */
export function setCourseHidden(settings: LectureCompanionSettings, id: number, hidden: boolean): boolean {
	const ids = hiddenCourseIds(settings);
	if (hidden === ids.has(id)) return false;
	if (hidden) ids.add(id);
	else ids.delete(id);
	settings.hiddenCourses = [...ids].sort((a, b) => a - b).join("\n");
	return true;
}

/** The courses that are not hidden, in the given order. */
export function visibleCourses<T extends { id: number }>(settings: LectureCompanionSettings, courses: T[]): T[] {
	const hidden = hiddenCourseIds(settings);
	return courses.filter((c) => !hidden.has(c.id));
}

export function manualCourseList(settings: LectureCompanionSettings): string[] {
	return settings.manualCourses
		.split("\n")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** Meeting series names from settings (trimmed, non-empty). */
export function meetingList(settings: LectureCompanionSettings): string[] {
	return settings.meetings
		.split("\n")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/** Adds a meeting series to the list unless it is already there (case-insensitive). Returns true when settings changed. */
export function addMeeting(settings: LectureCompanionSettings, name: string): boolean {
	const wanted = name.trim();
	if (!wanted || meetingList(settings).some((m) => m.toLowerCase() === wanted.toLowerCase())) return false;
	settings.meetings = settings.meetings.trim() ? `${settings.meetings.trim()}\n${wanted}` : wanted;
	return true;
}

/**
 * The names of courses and meetings in the settings: all that {@link renameCourseInSettings} finds
 * there. One list per kind of setting (the course list and the meetings together), so that two names
 * in the same list can be told from one name that two settings have.
 */
export function courseListsInSettings(settings: LectureCompanionSettings): { aliases: string[]; listed: string[]; notes: string[]; vocabulary: string[]; schedule: string[] } {
	const before = (text: string, find: "indexOf" | "lastIndexOf") =>
		text
			.split("\n")
			.filter((line) => !line.trim().startsWith("#"))
			.map((line) => line.slice(0, Math.max(0, line[find]("="))).trim())
			.filter(Boolean);
	return {
		aliases: parseKeyValueLines(settings.courseAliases).map((alias) => alias.value),
		listed: [...meetingList(settings), ...manualCourseList(settings)],
		notes: before(settings.courseNotes, "indexOf"),
		vocabulary: before(settings.vocabularyExtra, "indexOf"),
		schedule: before(settings.classSchedule, "lastIndexOf"),
	};
}

/**
 * Renames a course everywhere the settings mention it by name: the value of a Canvas alias
 * (`id = name`), the meeting list, the manual course list, the keys of course-note overrides, and
 * the courses of the class schedule and of the extra vocabulary. Comparison ignores case. A course
 * can have more than one old name; lines that are the same once they are renamed are kept once.
 * Returns true when an alias pointed at an old name.
 */
export function renameCourseInSettings(settings: LectureCompanionSettings, oldNames: string | readonly string[], newName: string): boolean {
	const from = new Set([oldNames].flat().map((name) => name.trim().toLowerCase()));
	const isOld = (name: string) => from.has(name.trim().toLowerCase());
	const to = newName.trim();
	let aliased = false;
	settings.courseAliases = mapLines(settings.courseAliases, (line) => {
		const idx = line.indexOf("=");
		if (idx <= 0 || !isOld(line.slice(idx + 1))) return null;
		aliased = true;
		return `${line.slice(0, idx).trim()} = ${to}`;
	});
	settings.courseNotes = mapLines(settings.courseNotes, (line) => {
		const idx = line.indexOf("=");
		if (idx <= 0 || !isOld(line.slice(0, idx))) return null;
		return `${to} = ${line.slice(idx + 1).trim()}`;
	});
	// `course = …`, where the course ends at `idx`. A line that starts with "#" is a comment in both.
	const renameCourseOf = (line: string, idx: number) => {
		if (idx <= 0 || line.trim().startsWith("#") || !isOld(line.slice(0, idx))) return null;
		return `${to} = ${line.slice(idx + 1).trim()}`;
	};
	// A class's days and time stand after the last "=" (`parseWeeklySchedule`), the words after the
	// first (`extraVocabulary`): there a new name with a "=" would give the words to another course.
	settings.classSchedule = mapLines(settings.classSchedule, (line) => renameCourseOf(line, line.lastIndexOf("=")));
	if (!to.includes("=")) settings.vocabularyExtra = mapLines(settings.vocabularyExtra, (line) => renameCourseOf(line, line.indexOf("=")));
	const rename = (line: string) => (isOld(line) ? to : null);
	settings.meetings = mapLines(settings.meetings, rename);
	settings.manualCourses = mapLines(settings.manualCourses, rename);
	return aliased;
}
