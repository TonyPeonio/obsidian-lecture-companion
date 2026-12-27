// The API's `search()`: the transcript paragraphs of every lecture and meeting note, read once and
// kept by the note's modification time, searched with `core/said`. Notes are read a few at a time
// with a pause in between, so a first search of a large vault does not hold up Obsidian.

import { TFile, type App, type Plugin } from "obsidian";
import type { LectureInfo } from "./api";
import { sectionBody, SECTION_TRANSCRIPT, plainLines } from "./core/notes";
import { clampLimit, parseSaidQuery, saidParagraphs, searchNotes, type SaidHit, type SaidNote, type SaidParagraph } from "./core/said";

/** Notes read before the search lets Obsidian do something else. */
export const SAID_BATCH = 20;

export class TranscriptSearch {
	private cache = new Map<string, { mtime: number; paragraphs: SaidParagraph[] }>();

	constructor(
		private app: App,
		/** The lecture and meeting notes, optionally of one course: `LectureIndex.list`. */
		private list: (course?: string) => LectureInfo[],
		private batch = SAID_BATCH,
	) {}

	/** Drops what is kept for a note when it changes, is deleted or renamed. */
	register(plugin: Plugin): void {
		const { vault } = this.app;
		plugin.registerEvent(vault.on("modify", (f) => this.cache.delete(f.path)));
		plugin.registerEvent(vault.on("delete", (f) => this.cache.delete(f.path)));
		plugin.registerEvent(vault.on("rename", (f, old) => {
			this.cache.delete(old);
			this.cache.delete(f.path);
		}));
	}

	/** How many notes are kept (for tests). */
	get size(): number {
		return this.cache.size;
	}

	async search(query: string, opts?: { course?: string; limit?: number }): Promise<SaidHit[]> {
		try {
			const q = parseSaidQuery(query);
			if (!q) return [];
			const course = typeof opts?.course === "string" && opts.course.trim() ? opts.course : undefined;
			const infos = this.list(course);
			const listed = new Set(infos.map((i) => i.path));
			for (const path of this.cache.keys()) if (!listed.has(path) && !course) this.cache.delete(path);
			const notes: SaidNote[] = [];
			const size = Math.max(1, this.batch);
			for (let i = 0; i < infos.length; i += size) {
				let read = 0;
				await Promise.all(
					infos.slice(i, i + size).map(async (info) => {
						const got = await this.paragraphsOf(info.path, () => read++);
						if (got && got.length > 0) notes.push({ path: info.path, course: info.course, date: info.date, paragraphs: got });
					}),
				);
				// Notes that had to be read: let Obsidian draw before the next ones.
				if (read > 0 && i + size < infos.length) await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
			}
			return searchNotes(notes, q, clampLimit(opts?.limit));
		} catch {
			return [];
		}
	}

	/** The note's paragraphs, from what is kept when the note has not changed since; null when it cannot be read. */
	private async paragraphsOf(path: string, onRead: () => void): Promise<SaidParagraph[] | null> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return null;
		const known = this.cache.get(path);
		if (known && known.mtime === file.stat.mtime) return known.paragraphs;
		onRead();
		// Taken before the read: a note that changes while it is read (a live recording writes its
		// transcript every minute) must not keep what was read under its new time.
		const mtime = file.stat.mtime;
		try {
			const md = plainLines(await this.app.vault.cachedRead(file));
			const paragraphs = saidParagraphs(sectionBody(md, SECTION_TRANSCRIPT) ?? "");
			if (file.stat.mtime === mtime) this.cache.set(path, { mtime, paragraphs });
			return paragraphs;
		} catch {
			return null;
		}
	}
}
