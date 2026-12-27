import { type App, FileSystemAdapter, normalizePath, TFile, TFolder } from "obsidian";
import { DeadlineRecord } from "./core/deadlines";
import { courseNotePath, legacyCourseNotePath, nestedSectionBody, ownNotes, plainLines, safeFileName, sectionBody, upsertNestedSection, upsertSection } from "./core/notes";
import { parseOpenRecording, type AudioSink, type RecordingJournal } from "./core/recording";
import { UnfinishedWrites, type NotesIO, type Restored, type Write } from "./core/unfinished";
import type { LocalStorage } from "./core/local-store";
import { parseWaitingList, type WaitingStore } from "./core/waiting";
import { parseRunningServer, type RunningServerStore } from "./core/whisper/server";
import { parseSpeeds } from "./core/whisper/speed";
import { appendToFile } from "./node/audio-file";

const OPEN_RECORDING_KEY = "lecture-companion-open-recording";
const WAITING_LECTURES_KEY = "lecture-companion-waiting-lectures";
const DEADLINES_OFFERED_KEY = "lecture-companion-deadlines-offered";
const SPEEDS_KEY = "lecture-companion-whisper-speeds";
const WHISPER_RUNNING_KEY = "lecture-companion-whisper-running";

/** Where a lecture's sections live: a note, optionally nested under a date heading. */
export interface NoteTarget {
	path: string;
	parentHeading?: string;
}

/** Obsidian's local storage of this vault. */
export function localStorageOf(app: App): LocalStorage {
	return { read: (key) => app.loadLocalStorage(key) as unknown, write: (key, value) => app.saveLocalStorage(key, value ?? null) };
}

/** Thin, awaitable wrapper around the parts of the Vault API the plugin needs. */
export class VaultIO {
	constructor(
		private app: App,
		/** Attachment folder template; empty = Obsidian's default location. */
		private getAttachmentFolder: () => string = () => "",
		/** Keeps a copy of each note while it is written (see core/unfinished). */
		readonly writes?: UnfinishedWrites,
		/** What the plugin remembers on this computer (see core/local-store). */
		readonly local: LocalStorage = localStorageOf(app),
	) {}

	exists(path: string): boolean {
		return this.app.vault.getAbstractFileByPath(normalizePath(path)) !== null;
	}

	file(path: string): TFile | null {
		const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
		return f instanceof TFile ? f : null;
	}

	async ensureFolder(folder: string): Promise<void> {
		const parts = normalizePath(folder).split("/").filter(Boolean);
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (!this.app.vault.getAbstractFileByPath(current)) {
				try {
					await this.app.vault.createFolder(current);
				} catch {
					// created concurrently
				}
			}
		}
	}

	async read(path: string): Promise<string> {
		const f = this.file(path);
		if (!f) throw new Error(`Note not found: ${path}`);
		return this.text(f);
	}

	/** What the note holds, also while a write that was cut off has left less in its file (see core/unfinished). */
	private async text(f: TFile): Promise<string> {
		const raw = await this.app.vault.read(f);
		return plainLines(this.writes?.whole(f.path, raw) ?? raw);
	}

	/** The note as Obsidian has it in memory (`Vault.cachedRead`): for looking at it, not for changing it. */
	async cached(file: TFile): Promise<string> {
		return plainLines(await this.app.vault.cachedRead(file));
	}

	/** `Vault.process`, with plain line ends for `change`. The note keeps the line ends it has, and is as it was when nothing changes. */
	async process(file: TFile, change: (md: string) => string): Promise<string> {
		return this.rewrite(file, (raw) => {
			const md = plainLines(raw);
			const changed = change(md);
			if (changed === md) return raw;
			return raw.includes("\r\n") ? plainLines(changed).replace(/\n/g, "\r\n") : changed;
		});
	}

	/** `Vault.process`, with a copy beside it for as long as Obsidian writes: see core/unfinished. */
	private async rewrite(file: TFile, change: (raw: string) => string): Promise<string> {
		const { writes } = this;
		if (!writes) return this.app.vault.process(file, change);
		return writes.run(async () => {
			let going: Write | undefined;
			try {
				const text = await this.app.vault.process(file, (raw) => {
					const before = writes.whole(file.path, raw);
					const next = change(before);
					if (next !== raw) {
						if (going) writes.end(going);
						going = writes.begin(file.path, next, before, false, raw);
					}
					return next;
				});
				if (going) writes.end(going);
				writes.written(file.path);
				return text;
			} catch (err) {
				if (going) await writes.failed(going, this.plainNotes());
				throw err;
			}
		});
	}

	/**
	 * Changes properties of a note. Obsidian writes the whole note for it, so what stands in it is
	 * kept beside it meanwhile, as in `rewrite`.
	 */
	async changeProperties(file: TFile, change: (properties: Record<string, unknown>) => void): Promise<void> {
		const { writes } = this;
		const { fileManager, vault } = this.app;
		if (!writes) return fileManager.processFrontMatter(file, change);
		await writes.run(async () => {
			const raw = await vault.read(file);
			const before = writes.whole(file.path, raw);
			if (before !== raw) await this.rewrite(file, () => before);
			let going: Write | undefined;
			try {
				await fileManager.processFrontMatter(file, (properties) => {
					change(properties as Record<string, unknown>);
					if (going) writes.end(going);
					going = writes.begin(file.path, before, before, true);
				});
				if (going) writes.end(going);
			} catch (err) {
				if (going) await writes.failed(going, this.plainNotes());
				throw err;
			}
		});
	}

	/** The notes as they are on the disk, without a copy of what is written. */
	private plainNotes(): NotesIO {
		const { vault } = this.app;
		return {
			read: async (path) => {
				const f = this.file(path);
				return f ? vault.read(f) : null;
			},
			writtenAt: async (path) => (await vault.adapter.stat(normalizePath(path)))?.mtime ?? null,
			write: async (path, text, was) => {
				const f = this.file(path);
				let done = false;
				if (f)
					await vault.process(f, (now) => {
						done = now.replace(/^\uFEFF/, "") === was.replace(/^\uFEFF/, "");
						return done ? text : now;
					});
				return done;
			},
		};
	}

	/** Puts back what a write that was cut off (Obsidian was closed, the computer went off) has taken from a note. */
	async restoreUnfinished(): Promise<Restored> {
		return (await this.writes?.restore(this.plainNotes())) ?? { restored: [], held: [] };
	}

	/** Creates the note (and folders) or replaces its content. */
	async write(path: string, content: string): Promise<TFile> {
		const p = normalizePath(path);
		const existing = this.file(p);
		if (existing) {
			await this.rewrite(existing, () => content);
			return existing;
		}
		const dir = p.split("/").slice(0, -1).join("/");
		if (dir) await this.ensureFolder(dir);
		const { writes } = this;
		if (!writes || !content) return this.app.vault.create(p, content);
		return writes.run(async () => {
			const going = writes.begin(p, content);
			try {
				return await this.app.vault.create(p, content);
			} finally {
				writes.end(going);
			}
		});
	}

	/** Creates the note only when missing; returns true when it was created. */
	async createIfMissing(path: string, content: string): Promise<boolean> {
		if (this.file(path)) return false;
		await this.write(path, content);
		return true;
	}

	async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
		const p = normalizePath(path);
		const dir = p.split("/").slice(0, -1).join("/");
		if (dir) await this.ensureFolder(dir);
		const existing = this.file(p);
		if (existing) {
			await this.app.vault.modifyBinary(existing, data);
			return existing;
		}
		return this.app.vault.createBinary(p, data);
	}

	/**
	 * The audio file of a running recording as something that can only be appended to: the vault
	 * adapter's own binary append where it exists (Obsidian 1.12.3 and later), Node's otherwise.
	 */
	audioSink(path: string): AudioSink {
		const p = normalizePath(path);
		const adapter = this.app.vault.adapter;
		const append = (adapter as unknown as { appendBinary?: (path: string, data: ArrayBuffer) => Promise<void> }).appendBinary;
		return {
			append: async (bytes) => {
				if (typeof append === "function") await append.call(adapter, p, bytes);
				else if (adapter instanceof FileSystemAdapter) await appendToFile(adapter.getFullPath(p), bytes);
				else throw new Error("This Obsidian version cannot append to a file.");
			},
			size: async () => (await adapter.stat(p))?.size ?? null,
		};
	}

	/** Size of a file in bytes, read from disk; null when it does not exist. */
	async fileSize(path: string): Promise<number | null> {
		return (await this.app.vault.adapter.stat(normalizePath(path)))?.size ?? null;
	}

	/** Removes a file the way the user's "Deleted files" setting says. */
	async removeFile(path: string): Promise<void> {
		const f = this.file(path);
		if (f) await this.app.fileManager.trashFile(f);
	}

	/** The one slot that says "a recording is open"; local to this device and vault, not synced. */
	journal(): RecordingJournal {
		return {
			read: () => parseOpenRecording(this.local.read(OPEN_RECORDING_KEY)),
			write: (entry) => this.local.write(OPEN_RECORDING_KEY, entry),
		};
	}

	/**
	 * The lectures that wait for the battery (see core/waiting). Kept like the journal: local to
	 * this device and vault, because it is this device's battery they wait for, and outside
	 * data.json, so it survives a plugin update and is not rewritten with every setting.
	 */
	waitingStore(): WaitingStore {
		return {
			read: () => parseWaitingList(this.local.read(WAITING_LECTURES_KEY)),
			write: (list) => this.local.write(WAITING_LECTURES_KEY, list.length > 0 ? list : null),
		};
	}

	/** The whisper-server that runs for this vault: a crash leaves it behind, and the next start ends it. */
	whisperRunning(): RunningServerStore {
		return {
			read: () => parseRunningServer(this.local.read(WHISPER_RUNNING_KEY)),
			write: (server) => this.local.write(WHISPER_RUNNING_KEY, server),
		};
	}

	/**
	 * How quick Whisper is here (core/whisper/speed). Local to this device: with the settings, which
	 * sync, a laptop would take over what was measured on a desktop computer.
	 */
	speeds(): { read(): Record<string, number>; write(speeds: Record<string, number>): void } {
		return {
			read: () => parseSpeeds(this.local.read(SPEEDS_KEY)),
			write: (speeds) => this.local.write(SPEEDS_KEY, Object.keys(speeds).length > 0 ? speeds : null),
		};
	}

	/**
	 * What the summaries of each lecture offered to its course's TODO list (core/deadlines), so a
	 * deadline the student deleted does not come back with a later summary. Kept like the waiting
	 * list: local to this device and vault, outside data.json.
	 */
	deadlineRecord(): DeadlineRecord {
		return new DeadlineRecord({
			read: () => this.local.read(DEADLINES_OFFERED_KEY),
			write: (list) => this.local.write(DEADLINES_OFFERED_KEY, list),
		});
	}

	/**
	 * Path for a new attachment belonging to `forNotePath`. With the plugin's folder template set,
	 * the folder is created and names are de-duplicated; otherwise Obsidian's own attachment
	 * setting decides.
	 */
	async attachmentPath(filename: string, forNotePath: string): Promise<string> {
		const template = this.getAttachmentFolder().trim();
		if (!template) return this.app.fileManager.getAvailablePathForAttachment(filename, normalizePath(forNotePath));
		const noteFolder = normalizePath(forNotePath).split("/").slice(0, -1).join("/");
		const folder = normalizePath(template.replace(/\{\{\s*notefolder\s*\}\}/gi, noteFolder).replace(/^\/+/, ""));
		if (folder) await this.ensureFolder(folder);
		const dot = filename.lastIndexOf(".");
		const stem = dot > 0 ? filename.slice(0, dot) : filename;
		const ext = dot > 0 ? filename.slice(dot) : "";
		for (let n = 0; ; n++) {
			const candidate = normalizePath(`${folder ? `${folder}/` : ""}${stem}${n ? ` ${n}` : ""}${ext}`);
			if (!this.app.vault.getAbstractFileByPath(candidate)) return candidate;
		}
	}

	/** Read-modify-write of one section, atomically via `Vault.process`. */
	async writeSection(target: NoteTarget, heading: string, body: string, mode: "append" | "replace", skeleton = ""): Promise<void> {
		const p = normalizePath(target.path);
		let f = this.file(p);
		if (!f) f = await this.write(p, skeleton);
		await this.process(f, (md) =>
			target.parentHeading
				? upsertNestedSection(md, target.parentHeading, heading, body, mode)
				: upsertSection(md, heading, body, mode),
		);
	}

	/**
	 * Rewrites one section of a note that exists, from the note as it is at the moment of writing.
	 * `change` is handed a reader of the note's sections and returns the new body of `heading`, or
	 * null to leave the note as it is. Unlike `writeSection` this never creates a note: when none
	 * is at the path, nothing is written and the answer is false. The look for the note and the
	 * write are one step (nothing is awaited between them), so a note that is deleted, renamed or
	 * moved meanwhile is not made again at its old path; a renamed note is written where it is
	 * now. And the section is worked out from what `Vault.process` hands over, not from an earlier
	 * read, so an edit made in between is kept. For everything written without the user having
	 * asked for it just now (the waiting list).
	 */
	async rewriteSection(target: NoteTarget, heading: string, change: (section: (heading: string) => string | null) => string | null): Promise<boolean> {
		const f = this.file(target.path);
		if (!f) return false;
		const parent = target.parentHeading;
		await this.process(f, (md) => {
			const body = change((h) => (parent ? nestedSectionBody(md, parent, h) : sectionBody(md, h)));
			if (body === null) return md;
			return parent ? upsertNestedSection(md, parent, heading, body, "replace") : upsertSection(md, heading, body, "replace");
		});
		return true;
	}

	async readSection(target: NoteTarget, heading: string): Promise<string | null> {
		const f = this.file(target.path);
		if (!f) return null;
		const md = await this.text(f);
		return target.parentHeading ? nestedSectionBody(md, target.parentHeading, heading) : sectionBody(md, heading);
	}

	/** What the student wrote under My notes, with their own headings (in a date section those below the date's level). */
	async readOwnNotes(target: NoteTarget): Promise<string | null> {
		const f = this.file(target.path);
		if (!f) return null;
		const md = await this.text(f);
		if (!target.parentHeading) return ownNotes(md);
		return ownNotes(sectionBody(md, target.parentHeading) ?? "", (/^#+/.exec(target.parentHeading)?.[0].length ?? 2) + 1);
	}

	async open(path: string): Promise<void> {
		const f = this.file(path);
		if (!f) return;
		await this.app.workspace.getLeaf(false).openFile(f);
	}

	/** Course names implied by the course folder: sub-folders and top-level notes. */
	coursesInFolder(folder: string): string[] {
		const f = this.app.vault.getAbstractFileByPath(normalizePath(folder));
		if (!(f instanceof TFolder)) return [];
		const names = new Set<string>();
		for (const child of f.children) {
			if (child instanceof TFolder) names.add(child.name);
			else if (child instanceof TFile && child.extension === "md") names.add(child.basename);
		}
		return [...names].sort((a, b) => a.localeCompare(b));
	}

	/** Paths of the per-lecture notes (`<folder>/<course>/YYYY-MM-DD.md`) plus the course note itself. */
	lectureNotePaths(folder: string, course: string): string[] {
		const out: string[] = [];
		const dir = this.app.vault.getAbstractFileByPath(normalizePath(`${folder}/${safeFileName(course)}`));
		if (dir instanceof TFolder) {
			for (const child of dir.children) if (child instanceof TFile && child.extension === "md") out.push(child.path);
		}
		// The course note sits inside that folder now; a note still at the old place (next to it) counts too.
		for (const p of [courseNotePath(folder, course), legacyCourseNotePath(folder, course)].map((x) => normalizePath(x))) {
			if (this.file(p) && !out.includes(p)) out.push(p);
		}
		return out;
	}

	/** Absolute filesystem path of the plugin's folder (desktop only). */
	pluginDir(pluginId: string, manifestDir?: string): string {
		const adapter = this.app.vault.adapter as { getBasePath?: () => string };
		const base = adapter.getBasePath ? adapter.getBasePath() : "";
		const rel = manifestDir ?? `${this.app.vault.configDir}/plugins/${pluginId}`;
		return base ? `${base}/${rel}` : rel;
	}
}
