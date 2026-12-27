// The plugin's public API, `app.plugins.plugins["lecture-companion"].api`, used by Local Vault
// Agent (and anything else): list courses and lectures, read a transcript as timed paragraphs,
// transcribe audio with the plugin's whisper-server, and read the Ollama settings; since 0.8.0
// also search the transcripts by words, play a lecture's recording from a time, and say what the
// plugin is doing with the machine right now.

import { type App, normalizePath, TFile } from "obsidian";
import type { ActivityFeed, LcActivity } from "./core/lc-activity";
import { oneLineSummary, safeFileName, sectionBody, SECTION_SUMMARY, SECTION_TRANSCRIPT, plainLines } from "./core/notes";
import { parseTranscript } from "./core/transcript";
import { sendWav } from "./speech";
import type LectureCompanionPlugin from "./main";
import { partOption, playNote, recordingOf, type AudioPlayer } from "./play-api";
import { TranscriptSearch } from "./said-index";

export interface LectureInfo {
	path: string;
	course: string;
	/** YYYY-MM-DD */
	date: string;
	kind: "lecture" | "meeting";
	/** The one-sentence summary from the note's Summary section, or null when not summarized (or not read yet). */
	sentence: string | null;
}

export interface LectureCompanionApi {
	version: 1;
	courses(): string[];
	lectures(course?: string): LectureInfo[];
	transcript(path: string): Promise<{ start: number; text: string }[]>;
	transcribe(wav16kMono: ArrayBuffer): Promise<string>;
	ollama(): { url: string; model: string };
	/** True when the lecture note at `path` has a recording that play() can open. Synchronous, cheap (metadata cache only), never throws. */
	hasRecording?(path: string): boolean;
	/**
	 * Opens the recording of the lecture note at `path` and starts playing at `seconds`. Resolves
	 * true when playback was started, false when there is no recording or it cannot be played.
	 * Never rejects. A note with several recordings: see `core/play-target` for which one plays;
	 * `opts.part`, a `search()` hit's `part`, names it (optional, added after the round 3 contract:
	 * a caller that leaves it out gets the choice by time alone).
	 */
	play?(path: string, seconds: number, opts?: { part?: number }): Promise<boolean>;
	/**
	 * Words-only search of every lecture/meeting transcript, no model, no network. Newest lecture
	 * first within equal score. `start` is seconds from the start of the recording. `part` only in
	 * a note with several recordings: which one the paragraph is in (0 for the first), for `play()`.
	 */
	search?(query: string, opts?: { course?: string; limit?: number }): Promise<{ path: string; course: string; date: string; start: number; text: string; score: number; part?: number }[]>;
	/** What the plugin is doing with the machine right now (0.8.0; feature-detect it). */
	activity?(): LcActivity;
	/** Calls back whenever activity() would return something different. Returns an unsubscribe function. */
	onActivity?(cb: () => void): () => void;
}

/** The day of a lecture's own note: its name, or its properties when the student gave it a title ("2026-03-02 Enzymes"). "" for any other note. */
export function lectureDay(app: App, file: TFile): string {
	const named = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(file.name)?.[1];
	if (named) return named;
	const fm = app.metadataCache.getFileCache(file)?.frontmatter;
	const tags: unknown[] = [fm?.tags].flat();
	return tags.includes("lecture") || tags.includes("meeting") ? (/^\d{4}-\d{2}-\d{2}/.exec(String(fm?.date))?.[0] ?? "") : "";
}

/**
 * Per-lecture notes (`<course folder>/<course>/YYYY-MM-DD.md`, and the same under the meeting
 * folder) found synchronously from the vault's file list and metadata cache. One-sentence
 * summaries need the file contents, so they are cached and refreshed when a note changes.
 */
export class LectureIndex {
	private sentences = new Map<string, { mtime: number; sentence: string | null }>();
	private pending = new Set<string>();

	constructor(private plugin: LectureCompanionPlugin) {}

	register(): void {
		const { vault } = this.plugin.app;
		this.plugin.registerEvent(vault.on("modify", (f) => f instanceof TFile && this.isLecture(f) && this.refresh(f)));
		this.plugin.registerEvent(vault.on("delete", (f) => this.sentences.delete(f.path)));
		this.plugin.registerEvent(vault.on("rename", (f, old) => {
			this.sentences.delete(old);
			if (f instanceof TFile && this.isLecture(f)) this.refresh(f);
		}));
		this.plugin.app.workspace.onLayoutReady(() => {
			for (const f of this.files()) this.refresh(f);
		});
	}

	private roots(): string[] {
		const s = this.plugin.settings;
		return [...new Set([s.courseFolder, s.meetingFolder].map((r) => normalizePath(r)))];
	}

	private isLecture(f: TFile): boolean {
		if (!lectureDay(this.plugin.app, f)) return false;
		const parent = f.parent;
		return !!parent?.parent && this.roots().includes(parent.parent.path);
	}

	private files(): TFile[] {
		return this.plugin.app.vault.getMarkdownFiles().filter((f) => this.isLecture(f));
	}

	private refresh(f: TFile): void {
		const known = this.sentences.get(f.path);
		if ((known && known.mtime === f.stat.mtime) || this.pending.has(f.path)) return;
		this.pending.add(f.path);
		void this.plugin.vault
			.cached(f)
			.then((md) => {
				const summary = sectionBody(md, SECTION_SUMMARY) ?? "";
				this.sentences.set(f.path, { mtime: f.stat.mtime, sentence: oneLineSummary(summary) });
			})
			.catch(() => undefined)
			.finally(() => this.pending.delete(f.path));
	}

	/** Lecture and meeting notes, oldest first, optionally of one course (case-insensitive; the folder name works too). */
	list(course?: string): LectureInfo[] {
		const want = course?.trim().toLowerCase();
		const out: LectureInfo[] = [];
		for (const f of this.files()) {
			const fm = this.plugin.app.metadataCache.getFileCache(f)?.frontmatter;
			const folder = f.parent?.name ?? "";
			const name = typeof fm?.course === "string" && fm.course.trim() ? fm.course.trim() : folder;
			if (want && name.toLowerCase() !== want && folder.toLowerCase() !== safeFileName(want).toLowerCase()) continue;
			const tags: unknown = fm?.tags;
			const tagged = Array.isArray(tags) ? tags.map(String) : typeof tags === "string" ? [tags] : [];
			const meeting = tagged.includes("meeting") || this.plugin.isMeeting(name);
			const cached = this.sentences.get(f.path);
			if (!cached || cached.mtime !== f.stat.mtime) this.refresh(f);
			out.push({ path: f.path, course: name, date: lectureDay(this.plugin.app, f), kind: meeting ? "meeting" : "lecture", sentence: cached?.sentence ?? null });
		}
		return out.sort((a, b) => a.date.localeCompare(b.date) || a.path.localeCompare(b.path));
	}
}

/** What `createApi` is given beside the plugin and the index; each left out: that part of the API answers "nothing" (no recording, idle). */
export interface ApiParts {
	/** What `hasRecording()`/`play()` find and play recordings with (`TimestampLinks`). */
	player?: AudioPlayer;
	/** What `activity()`/`onActivity()` read (see core/lc-activity). */
	activity?: ActivityFeed;
	/** True while a recording captures sound: `play()` then plays nothing (see core/play-target `captureRunning`). */
	capturing?: () => boolean;
}

export function createApi(plugin: LectureCompanionPlugin, index: LectureIndex, parts: ApiParts = {}): LectureCompanionApi {
	const { player, activity } = parts;
	const idle: LcActivity = { recording: false, summarizing: false, background: false };
	const said = new TranscriptSearch(plugin.app, (course) => index.list(course));
	said.register(plugin);
	return {
		version: 1,
		courses: () => plugin.courseNames(),
		lectures: (course?: string) => index.list(course),
		async transcript(path: string) {
			const file = plugin.app.vault.getAbstractFileByPath(normalizePath(path));
			if (!(file instanceof TFile)) throw new Error(`Note not found: ${path}`);
			const md = plainLines(await plugin.app.vault.cachedRead(file));
			return parseTranscript(sectionBody(md, SECTION_TRANSCRIPT) ?? "")
				.filter((p) => !p.mark && !p.gap && p.text.trim())
				.map((p) => ({ start: p.start, text: p.text }));
		},
		async transcribe(wav16kMono: ArrayBuffer) {
			const baseUrl = await plugin.startServer();
			const language = plugin.settings.language === "auto" ? undefined : plugin.settings.language;
			const result = await sendWav(plugin, baseUrl, wav16kMono, { language });
			plugin.server.touch();
			return result.text.replace(/\s+/g, " ").trim();
		},
		ollama: () => ({ url: plugin.settings.ollamaUrl, model: plugin.settings.ollamaModel }),
		hasRecording: (path: string) => (player ? recordingOf(plugin.app, player, path) !== null : false),
		play: (path: string, seconds: number, opts?: { part?: number }) => playNote(plugin.app, player, path, seconds, parts.capturing, partOption(opts)),
		search: (query: string, opts?: { course?: string; limit?: number }) => said.search(query, opts),
		activity: () => activity?.current() ?? { ...idle },
		onActivity: (cb: () => void) => activity?.subscribe(cb) ?? (() => undefined),
	};
}
