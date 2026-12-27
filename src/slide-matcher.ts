// Picks the deck(s) for a lecture from the course's Canvas files: gathers candidates (with a
// text cache so decks are downloaded once), ranks them against the transcript, asks the user
// unless the match is clear, then attaches the chosen files to the note.

import { loadPdfJs } from "obsidian";
import { LcNotice as Notice } from "./report-modal";
import type { CanvasCourse, CanvasFile } from "./core/canvas";
import { extractSlideText, slideKind } from "./core/extract";
import type { PdfJsLike } from "./core/extract/pdf";
import { isConfident, rankSlides, type RankedSlide, type SlideCandidate } from "./core/match";
import { addDays, safeFileName, SECTION_SLIDES, slidesToMarkdown, startOfDay, type SlideAttachment } from "./core/notes";
import type LectureCompanionPlugin from "./main";
import { cleanTranscript } from "./session";
import { withoutTypedNotes } from "./core/transcript";
import type { SlideMatching } from "./settings";
import type { NoteTarget } from "./vault";
import { reasonOf, t } from "./i18n";
import { SlidePickerModal } from "./slide-picker";

const MAX_CANDIDATES = 120;
const CACHE_LIMIT = 600;

interface CacheEntry {
	updatedAt: string;
	name: string;
	text: string;
	/** It was downloaded, and there is no text to be read in it (a password, damage, not a PDF or .pptx). */
	noText?: true;
}

interface SlideCache {
	version: 1;
	entries: Record<string, CacheEntry>;
}

export interface MatchRequest {
	canvasCourse: CanvasCourse;
	/** Name used for notes (alias), for the picker title. */
	course: string;
	date: string;
	target: NoteTarget;
	/** Transcript markdown; empty when matching before a recording. */
	transcript: string;
	/** Only files changed in the look-back window (the dated pull) instead of the whole course. */
	windowOnly: boolean;
	/** "ask" shows the picker; "auto" skips it when the top match is clear (or, without a transcript, attaches the pre-selected ones); "always" attaches the top match, however narrow its lead. */
	mode: Exclude<SlideMatching, "off">;
	/** Replace the Slides section instead of appending to it. */
	replace: boolean;
	/** Offer the "stop asking" buttons in the picker, which switch the slide-matching setting to "auto" or "always". */
	offerAutoAccept?: boolean;
	/**
	 * Never ask: where the picker would open, nothing is attached and the result says "skipped".
	 * For lectures finished in the background, long after the class, when a dialog would come out of nowhere.
	 */
	noPicker?: boolean;
	/** Makes the note when it is not there yet; called when there is a deck to put into it. */
	makeNote?(): Promise<unknown>;
	/** Asked before anything is downloaded or written; false ends the run with nothing attached. */
	canWrite?(): boolean;
	onStatus?(message: string): void;
}

export interface MatchResult {
	attached: string[];
	candidates: number;
	skipped: boolean;
	errors: string[];
}

export class SlideMatcher {
	private cache?: SlideCache;
	private cacheLoading?: Promise<SlideCache>;
	private cacheWriting: Promise<void> = Promise.resolve();

	constructor(private plugin: LectureCompanionPlugin) {}

	async run(req: MatchRequest): Promise<MatchResult> {
		const result: MatchResult = { attached: [], candidates: 0, skipped: false, errors: [] };
		const { candidates, files } = await this.gather(req);
		result.candidates = candidates.length;
		if (candidates.length === 0) return result;

		const previousNames = await this.previousDeckNames(req.course, req.target.path);
		// Decks are matched against what was said: a note the student typed is their words, not the lecture's.
		const transcript = withoutTypedNotes(cleanTranscript(req.transcript, false));
		const ranked = rankSlides(transcript, candidates, { previousNames }, t);
		const hasTranscript = transcript.length > 0;

		let chosen: RankedSlide[];
		if (req.mode === "always") {
			chosen = ranked.slice(0, 1);
		} else if (req.mode === "auto" && (hasTranscript ? isConfident(ranked) : true)) {
			chosen = hasTranscript ? ranked.slice(0, 1) : ranked.filter((r) => r.selected);
		} else if (req.noPicker || (req.canWrite && !req.canWrite())) {
			result.skipped = true;
			return result;
		} else {
			const onAutoAccept = req.offerAutoAccept
				? async (mode: "auto" | "always") => {
						this.plugin.settings.slideMatching = mode;
						await this.plugin.saveSettings();
					}
				: undefined;
			const picked = await new SlidePickerModal(this.plugin.app, req.course, req.date, ranked, hasTranscript, onAutoAccept).ask();
			if (!picked) {
				result.skipped = true;
				return result;
			}
			chosen = picked;
		}
		if (chosen.length === 0) {
			// None ticked in the list that replaces the section: this lecture has no slides.
			if (req.replace) await this.plugin.vault.writeSection(req.target, SECTION_SLIDES, "_No slides yet._", "replace");
			return result;
		}
		if (req.canWrite && !req.canWrite()) {
			result.skipped = true;
			return result;
		}

		const existing = req.replace ? "" : ((await this.plugin.vault.readSection(req.target, SECTION_SLIDES)) ?? "");
		const attachments: SlideAttachment[] = [];
		for (const r of chosen) {
			const file = files.get(r.id);
			if (!file) continue;
			const safeName = safeFileName(file.displayName || file.filename);
			if (existing.includes(`[[${safeName}`) || existing.includes(`[[${safeName.replace(/\.pptx$/i, ".pdf")}`) || existing.includes(`|${file.displayName}]]`)) continue;
			req.onStatus?.(t("slides.downloading", { file: file.displayName }));
			try {
				const { bytes } = await this.plugin.lms().download(file);
				// Unloaded while it was downloaded: the plugin's next version attaches the deck, and saves it then.
				if (req.canWrite && !req.canWrite()) return result;
				await req.makeNote?.();
				const saved = await this.plugin.saveDeck(bytes, safeName, req.target.path);
				if (saved.note) result.errors.push(`${file.displayName}: ${saved.note}`);
				attachments.push({
					vaultPath: saved.vaultPath,
					title: file.displayName,
					text: r.text || undefined,
					source: file.moduleName ? `Canvas · ${file.moduleName}` : "Canvas · Files",
				});
				result.attached.push(file.displayName);
			} catch (err) {
				result.errors.push(`${file.displayName}: ${reasonOf(err)}`);
			}
		}
		// The decks took a while to download: the note may be gone, or the plugin unloaded, by now.
		if (req.canWrite && !req.canWrite()) return result;
		// Nothing could be downloaded: what the section holds stays.
		if (attachments.length > 0) {
			await this.plugin.vault.writeSection(req.target, SECTION_SLIDES, slidesToMarkdown(attachments), req.replace ? "replace" : "append");
		}
		return result;
	}

	/** Slide files of a course, newest first: the whole course, or only the look-back window around `date`. */
	async listFiles(canvasCourse: CanvasCourse, date: string, windowOnly: boolean): Promise<CanvasFile[]> {
		if (!windowOnly) return (await this.plugin.lms().listFiles(canvasCourse.id, {})).slice(0, MAX_CANDIDATES);
		const until = addDays(startOfDay(date), 1);
		const since = addDays(until, -Math.max(1, this.plugin.settings.lookbackDays));
		return (await this.plugin.lms().listFiles(canvasCourse.id, { since, until })).slice(0, MAX_CANDIDATES);
	}

	async candidateCount(canvasCourse: CanvasCourse, date: string, windowOnly: boolean): Promise<number> {
		return (await this.listFiles(canvasCourse, date, windowOnly)).length;
	}

	/** Resolves the candidates' text, downloading only what the cache lacks. */
	private async gather(req: MatchRequest): Promise<{ candidates: SlideCandidate[]; files: Map<number, CanvasFile> }> {
		const list = await this.listFiles(req.canvasCourse, req.date, req.windowOnly);
		const cache = await this.loadCache();
		const files = new Map<number, CanvasFile>();
		const candidates: SlideCandidate[] = [];
		let dirty = false;
		// Canvas keys are bare ids (caches from before 0.3.0 stay valid); other sites get a prefix.
		const kind = this.plugin.lms().kind;
		const keyOf = (file: CanvasFile): string => (kind === "canvas" ? String(file.id) : `${kind}:${file.id}`);
		// Empty without that mark: from a version that kept a deck it could not download as one without text.
		const known = (file: CanvasFile): string | undefined => {
			const hit = cache.entries[keyOf(file)];
			return hit && hit.updatedAt === file.updatedAt && (hit.text || hit.noText) ? hit.text : undefined;
		};
		const count = list.filter((file) => known(file) === undefined).length;
		let n = 0;
		// One message for files that cannot be downloaded: they are tried again at every match.
		let told = false;
		for (const file of list) {
			files.set(file.id, file);
			let text = known(file);
			if (text === undefined) {
				n++;
				req.onStatus?.(t("slides.reading", { file: file.displayName, n, count }));
				const read = await this.extract(file, !told);
				if (read === null && !file.locked) told = true;
				text = read ?? "";
				// Not downloaded (no connection, or not open to students yet): tried again at the next match.
				if (read !== null) {
					cache.entries[keyOf(file)] = { updatedAt: file.updatedAt, name: file.displayName, text, ...(text ? {} : { noText: true as const }) };
					dirty = true;
				}
				// The first reading of a course takes minutes: what was read is not lost when Obsidian is closed.
				if (dirty && n % 10 === 0) {
					await this.saveCache(cache);
					dirty = false;
				}
			}
			candidates.push({ id: file.id, name: file.displayName, text, moduleName: file.moduleName, linkText: file.linkText, updatedAt: file.updatedAt });
		}
		if (dirty) await this.saveCache(cache);
		return { candidates, files };
	}

	/** A deck's text, "" when it has none that can be read; null when it could not be downloaded. */
	private async extract(file: CanvasFile, tell: boolean): Promise<string | null> {
		if (slideKind(file.displayName, file.contentType) === "other") return "";
		let downloaded = false;
		try {
			const { bytes, contentType } = await this.plugin.lms().download(file);
			downloaded = true;
			return (await extractSlideText(file.displayName, bytes, { loadPdfJs: () => loadPdfJs() as Promise<PdfJsLike> }, contentType)) ?? "";
		} catch (err) {
			// Not open to students yet: nothing they can do about it, and it is tried again at every lecture.
			if (!file.locked && (tell || downloaded)) new Notice(t("slides.notRead", { file: file.displayName, reason: reasonOf(err) }), 6000);
			return downloaded ? "" : null;
		}
	}

	/** Deck names already embedded in this course's other lecture notes. */
	private async previousDeckNames(course: string, exceptPath: string): Promise<string[]> {
		const names = new Set<string>();
		for (const path of this.plugin.vault.lectureNotePaths(this.plugin.folderFor(course), course)) {
			if (path === exceptPath) continue;
			let md: string;
			try {
				md = await this.plugin.vault.read(path);
			} catch {
				continue;
			}
			for (const m of md.matchAll(/!\[\[([^\]|]+\.(?:pdf|pptx|ppt))\]\]/gi)) {
				const name = m[1]?.split("/").pop();
				if (name) names.add(name);
			}
		}
		return [...names];
	}

	private cachePath(): string {
		return `${this.plugin.manifest.dir ?? `${this.plugin.app.vault.configDir}/plugins/${this.plugin.manifest.id}`}/slide-cache.json`;
	}

	/**
	 * The one cache object, also for two runs at the same moment (slides of a lecture from the
	 * waiting list are matched while a recording that has just stopped matches its own): both wait
	 * for the same read, so neither works on a copy the other one replaces.
	 */
	private loadCache(): Promise<SlideCache> {
		this.cacheLoading ??= this.readCache();
		return this.cacheLoading;
	}

	private async readCache(): Promise<SlideCache> {
		if (this.cache) return this.cache;
		const adapter = this.plugin.app.vault.adapter;
		const path = this.cachePath();
		try {
			if (await adapter.exists(path)) {
				const parsed = JSON.parse(await adapter.read(path)) as Partial<SlideCache>;
				if (parsed.version === 1 && parsed.entries) {
					this.cache = { version: 1, entries: parsed.entries };
					return this.cache;
				}
			}
		} catch {
			// corrupt cache: start over
		}
		this.cache = { version: 1, entries: {} };
		return this.cache;
	}

	private async saveCache(cache: SlideCache): Promise<void> {
		const keys = Object.keys(cache.entries);
		if (keys.length > CACHE_LIMIT) {
			for (const k of keys.slice(0, keys.length - CACHE_LIMIT)) delete cache.entries[k];
		}
		// One write at a time: two runs that finish together must not write the file at once. A
		// write that fails is that run's to report; the next one is made all the same.
		const write = this.cacheWriting.then(() => this.plugin.app.vault.adapter.write(this.cachePath(), JSON.stringify(cache)));
		this.cacheWriting = write.catch(() => undefined);
		await write;
	}
}


