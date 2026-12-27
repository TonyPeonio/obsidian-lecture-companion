// Obsidian saves a note by emptying its file and filling it again. When the window ends in between (Obsidian is
// closed, the computer shuts down, the disk is full), the file stays empty, and all that stood in the note is gone:
// with one note per course, every lecture of it. So the whole text is written into a file of the plugin first, and
// that file is taken away when the note is written. One that is found at the next start belongs to a write that was cut off.

/** Small text files outside the vault's list. Synchronous: they are written while Obsidian has the note in its hands. */
export interface TextFiles {
	write(path: string, text: string): void;
	/** As `write`, but whoever reads the file finds the old text or the new one, never a part. */
	replace(path: string, text: string): void;
	read(path: string): string | null;
	/** Needs no room on the disk. */
	rename(from: string, to: string): void;
	remove(path: string): void;
	list(folder: string): string[];
	/** When the file was last written, by the clock of its disk. */
	writtenAt(path: string): number | null;
}

/** The notes themselves, for putting back what was cut off. */
export interface NotesIO {
	/** null when there is no such note. */
	read(path: string): Promise<string | null>;
	/** When the note's file was last written. */
	writtenAt(path: string): Promise<number | null>;
	/** Only when the note still is as it was read (`was`); false when it is not. */
	write(path: string, text: string, was: string): Promise<boolean>;
}

/** What a look at the copies found. */
export interface Restored {
	/** Notes that were empty or cut, and are whole again. */
	restored: string[];
	/** Notes that could not be written yet, and why. Their text is safe, and `whole` knows it. */
	held: { path: string; error: Error }[];
}

/** The copy holds what is written, or (`old`) what stood in the note before its properties were changed. */
interface Copy {
	path: string;
	text: string;
	at: number;
	old?: boolean;
}

/** One write of a note that is going on, and the name of its copy. */
export interface Write {
	readonly path: string;
	readonly text: string;
	/** What the note holds until then. */
	readonly before: string;
	readonly old: boolean;
	name: string;
}

const PREFIX = "unfinished-note-";
/** In the name of a copy whose note was found cut: whatever stands there now was written into the rest of it. */
const CUT = ".cut.json";
/** A write that was cut off left the note's file as it is at the time of the copy: a note changed later was changed by someone. */
const SAME_WRITE_MS = 60_000;

const PROPERTIES = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
/** What stands below the properties; null when they do not end (or there is only a beginning of them). */
function below(text: string): string | null {
	const own = PROPERTIES.exec(text)?.[0];
	if (own !== undefined) return text.slice(own.length);
	return text.startsWith("---") ? null : text;
}

/**
 * Whether `now` is what an unfinished write leaves of `text`: nothing, or its beginning (cut in the
 * middle of a letter, perhaps). After a power cut the file can have its length and hold only zeros.
 * `old`: `text` is from before the write, which changed the properties and nothing below them.
 */
export function isCutOff(now: string, text: string, old = false): boolean {
	const left = now.replace(/^\uFEFF/, "").replace(/[\0\uFFFD]+$/, "");
	const whole = text.replace(/^\uFEFF/, "");
	if (left.length < whole.length && whole.startsWith(left)) return true;
	if (!old) return false;
	const rest = below(left);
	const full = below(whole) ?? whole;
	return rest === null || (rest.length < full.length && full.startsWith(rest));
}

function noRoom(err: unknown): boolean {
	return /ENOSPC|EDQUOT/.test(`${(err as { code?: string } | null)?.code ?? ""} ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * `now` was written into a note that a write had cut, before its text could be put back: the text, and
 * below it what is new in `now`. null: the end of the text is in the note, so nothing is missing (it
 * came back from Obsidian's File recovery, or from another computer).
 */
export function joined(now: string, text: string): string | null {
	const lines = text.split(/\r?\n/);
	const there = new Set(now.split(/\r?\n/));
	const end = lines.filter((l) => l.trim()).slice(-3);
	if (end.every((l) => there.has(l))) return null;
	const known = new Set(lines.filter((l) => l.trim()));
	// The line in which the write had stopped is not new either.
	const added = now.split(/\r?\n/).filter((l) => !l.trim() || (!known.has(l) && !lines.some((whole) => whole.startsWith(l.replace(/[\0\uFFFD]+$/, "")))));
	const rest = added.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return rest ? `${text.trimEnd()}\n\n${rest}\n` : text;
}

/** A note whose text is known although the note does not hold it. */
interface Missing {
	text: string;
	/** What the write that failed was writing. */
	next: string;
	old: boolean;
	/** The note was seen cut. Otherwise it could not be read, and may be as it should be. */
	seen: boolean;
	/** The copies that hold it. They go when the note is written. */
	names: Set<string>;
}

export class UnfinishedWrites {
	private loaded = false;
	private count = 0;
	private running = 0;
	private whenDone: (() => void)[] = [];
	/** Copies of writes that this instance has begun and not ended. */
	private readonly mine = new Set<string>();
	/** Copies that are not needed any more and could not be removed: another program was reading them. */
	private readonly done = new Set<string>();
	/** What a write that failed, or was cut off, took from a note that could not be written again yet. */
	private readonly missing = new Map<string, Missing>();
	/** The last write that was begun of each note: when it fails, the next one may come before `failed`. */
	private readonly going = new Map<string, Write>();

	constructor(
		private folder: () => string,
		private files: TextFiles,
		private now: () => number = Date.now,
	) {}

	/** What the note holds, as far as is known: `raw`, with what a write that was cut off took from it. */
	whole(path: string, raw: string): string {
		this.load();
		const last = this.going.get(path);
		if (last && raw !== last.before && isCutOff(raw, last.text, last.old)) return last.before;
		const kept = this.missing.get(path);
		if (!kept || raw === kept.text) return raw;
		if (isCutOff(raw, kept.next, kept.old)) return kept.text;
		return (kept.seen ? joined(raw, kept.text) : null) ?? raw;
	}

	/** What a window left behind is known before the first note is read or written, whoever does that. */
	private load(): void {
		if (this.loaded) return;
		this.loaded = true;
		for (const { name, copy } of this.newest()) this.remember(copy.path, { text: copy.text, next: copy.text, old: copy.old === true, seen: name.endsWith(CUT) }, name);
	}

	/**
	 * `text` is about to be written into the note; `end` or `failed` follows. With no room left on
	 * the disk this throws, and the note stays as it is: it would be emptied, and not filled.
	 * `old`: Obsidian changes the properties of the note, and `text` is what it holds before that.
	 */
	begin(path: string, text: string, before = "", old = false): Write {
		this.sweep();
		const at = this.now();
		const write = { path, text, before, old, name: `${PREFIX}${at}-${++this.count}-${Math.random().toString(36).slice(2, 8)}.json` };
		this.mine.add(write.name);
		try {
			const copy: Copy = { path, text, at, ...(old ? { old } : {}) };
			this.files.write(this.at(write.name), JSON.stringify(copy));
		} catch (err) {
			this.drop(write.name);
			// Another reason (a folder that cannot be written to) is no reason not to write the note.
			if (noRoom(err)) throw err;
		}
		this.going.set(path, write);
		return write;
	}

	/** The write is done, or was not made. */
	end(write: Write): void {
		if (this.going.get(write.path) === write) this.going.delete(write.path);
		this.drop(write.name);
	}

	/** Runs one write of a note. Counted, so that closing Obsidian can wait for it. */
	async run<T>(write: () => Promise<T>): Promise<T> {
		this.running++;
		try {
			return await write();
		} finally {
			if (--this.running === 0) for (const done of this.whenDone.splice(0)) done();
		}
	}

	get writing(): boolean {
		return this.running > 0;
	}

	/** Resolves when no note is being written. */
	async settled(): Promise<void> {
		while (this.running > 0) await new Promise<void>((resolve) => this.whenDone.push(resolve));
		this.sweep();
	}

	/** A write failed. A note that it left empty or cut gets back what stood in it, now or with the next write. */
	async failed(write: Write, io: NotesIO): Promise<void> {
		const { path, text: next, before, old } = write;
		let seen = false;
		try {
			await this.putBack(path, io, (now) => {
				if (now === before || !isCutOff(now, next, old)) return null;
				seen = true;
				write.name = this.mark(write.name) ?? write.name;
				return before;
			});
			this.end(write);
			if (seen) this.written(path);
		} catch {
			// The drive is away, or the disk is still full.
			this.remember(path, { text: before, next, old, seen }, write.name);
			if (this.going.get(path) === write) this.going.delete(path);
		}
	}

	/** Writes into the note what `missing` says of it as it is now. false: nothing was missing. */
	private async putBack(path: string, io: NotesIO, missing: (now: string) => string | null | Promise<string | null>): Promise<boolean> {
		for (let tries = 0; tries < 5; tries++) {
			const now = await io.read(path);
			const put = now === null ? null : await missing(now);
			if (now === null || put === null || put === now) return false;
			if (await io.write(path, put, now)) return true;
			// Something was written into it in the meantime.
		}
		throw new Error("It is being written all the time.");
	}

	private remember(path: string, what: Omit<Missing, "names">, name: string): void {
		this.missing.set(path, { ...what, names: new Set([...(this.missing.get(path)?.names ?? []), name]) });
	}

	/** The note was written: nothing of it is missing any more. */
	written(path: string): void {
		const names = this.missing.get(path)?.names;
		this.missing.delete(path);
		for (const name of names ?? []) this.drop(name);
	}

	/**
	 * Puts back what writes that were cut off have taken from notes. A copy goes away only when its
	 * text is in the note, or the note was changed by someone since.
	 */
	async restore(io: NotesIO): Promise<Restored> {
		const found: Restored = { restored: [], held: [] };
		const held = (path: string, err: unknown): void => void found.held.push({ path, error: err instanceof Error ? err : new Error(String(err)) });
		this.sweep();
		for (const { name, copy } of this.newest()) {
			const { path, text, old = false } = copy;
			let file: string | null = name;
			let seen = name.endsWith(CUT);
			try {
				const done = await this.putBack(path, io, async (now) => {
					const put = file && (await this.lost(now, file, copy, io));
					// Said before the note is touched: a write that fails changes when it was last written.
					if (put !== null && file) file = this.mark(file);
					// The window that was closing has just ended this write itself.
					if (file === null) return null;
					seen ||= put !== null;
					return put;
				});
				if (done) found.restored.push(path);
				if (done || this.missing.get(path)?.names.has(name)) this.written(path);
				this.drop(file ?? name);
			} catch (err) {
				// Held by another program, or there is no room: the next write of the note, or the next look, does it.
				this.remember(path, { text, next: text, old, seen }, file ?? name);
				held(path, err);
			}
		}
		// And what a write of this window has taken, when it could not be put back at once.
		for (const path of [...this.missing.keys()].filter((p) => !found.held.some((h) => h.path === p))) {
			try {
				if (await this.putBack(path, io, (now) => this.whole(path, now))) found.restored.push(path);
				this.written(path);
			} catch (err) {
				held(path, err);
			}
		}
		return found;
	}

	/** What is to be written into the note of this copy; null when nothing of it is missing there. */
	private async lost(now: string, name: string, { path, text, at, old }: Copy, io: NotesIO): Promise<string | null> {
		if (now === text) return null;
		const seen = name.endsWith(CUT);
		if (!isCutOff(now, text, old)) return seen ? joined(now, text) : null;
		if (seen) return text;
		// Emptied later than the copy was written, it was emptied by the student (or by a sync). A drive
		// in the network has a clock of its own, and the copy is on the same one.
		const written = await io.writtenAt(path);
		return written !== null && [at, this.copiedAt(name)].some((then) => then !== null && Math.abs(written - then) <= SAME_WRITE_MS) ? text : null;
	}

	private copiedAt(name: string): number | null {
		try {
			return this.files.writtenAt(this.at(name));
		} catch {
			return null;
		}
	}

	/** The note of this copy was seen cut. Answers the copy's name from now on; null when the copy is gone. */
	private mark(name: string): string | null {
		if (name.endsWith(CUT)) return name;
		const marked = `${name.slice(0, -".json".length)}${CUT}`;
		try {
			this.files.rename(this.at(name), this.at(marked));
		} catch (err) {
			// Without the mark it is put back all the same.
			return (err as { code?: string }).code === "ENOENT" ? null : name;
		}
		if (this.mine.delete(name)) this.mine.add(marked);
		return marked;
	}

	/** The copies that a window left behind, the newest of each note: an older one is of a write that was done. */
	private newest(): { name: string; copy: Copy }[] {
		let names: string[] = [];
		try {
			names = this.files.list(this.folder());
		} catch {
			return []; // There is no folder yet.
		}
		const byNote = new Map<string, { name: string; copy: Copy }>();
		for (const name of names.filter((n) => n.startsWith(PREFIX) && !this.mine.has(n) && !this.done.has(n)).sort()) {
			let copy: Partial<Copy> | null;
			try {
				copy = JSON.parse(this.files.read(this.at(name)) ?? "null") as Partial<Copy> | null;
			} catch (err) {
				// The copy itself was cut off: the note was not touched yet. One that cannot be read now is looked at again.
				if (err instanceof SyntaxError) this.drop(name);
				continue;
			}
			if (typeof copy?.path !== "string" || typeof copy.text !== "string" || typeof copy.at !== "number") {
				this.drop(name);
				continue;
			}
			const other = byNote.get(copy.path);
			const older = other !== undefined && other.copy.at > copy.at;
			if (other) this.drop(older ? name : other.name);
			if (!older) byNote.set(copy.path, { name, copy: copy as Copy });
		}
		return [...byNote.values()];
	}

	private at(name: string): string {
		return `${this.folder()}/${name}`;
	}

	private drop(name: string): void {
		this.mine.delete(name);
		this.done.add(name);
		this.sweep();
	}

	/** Windows does not remove a file that another program is reading at that moment: it is tried again with the next write. */
	private sweep(): void {
		for (const name of [...this.done]) {
			try {
				this.files.remove(this.at(name));
				this.done.delete(name);
			} catch {
				// Later.
			}
		}
	}
}
