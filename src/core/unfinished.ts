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
	remove(path: string): void;
	list(folder: string): string[];
}

/** The notes themselves, for putting back what was cut off. */
export interface NotesIO {
	/** null when there is no such note. */
	read(path: string): Promise<string | null>;
	/** When the note's file was last written. */
	writtenAt(path: string): Promise<number | null>;
	write(path: string, text: string): Promise<void>;
}

const PREFIX = "unfinished-note-";
/** A write that was cut off left the note's file as it is at the time of the copy: a note changed later was changed by someone. */
const SAME_WRITE_MS = 60_000;

/**
 * Whether `now` is what an unfinished write leaves of `text`: nothing, or its beginning (cut in the
 * middle of a letter, perhaps). After a power cut the file can have its length and hold only zeros.
 */
export function isCutOff(now: string, text: string): boolean {
	const left = now.replace(/[\0\uFFFD]+$/, "");
	return left.length < text.length && text.startsWith(left);
}

function noRoom(err: unknown): boolean {
	return /ENOSPC|EDQUOT/.test(`${(err as { code?: string } | null)?.code ?? ""} ${err instanceof Error ? err.message : String(err)}`);
}

export class UnfinishedWrites {
	private count = 0;
	private running = 0;
	private whenDone: (() => void)[] = [];
	private readonly mine = new Set<string>();
	/** What stood in a note that a failed write left empty, until it can be written again. */
	private readonly before = new Map<string, string>();

	constructor(
		private folder: () => string,
		private files: TextFiles,
		private now: () => number = Date.now,
	) {}

	/** What the note holds, as far as is known: `raw`, or what a failed write took from it. */
	whole(path: string, raw: string): string {
		return raw === "" ? (this.before.get(path) ?? raw) : raw;
	}

	/**
	 * `text` is about to be written into the note. Answers what to call when it is. With no room left
	 * on the disk this throws, and the note stays as it is: it would be emptied, and not filled.
	 */
	begin(path: string, text: string): () => void {
		const name = `${PREFIX}${this.now()}-${++this.count}-${Math.random().toString(36).slice(2, 8)}.json`;
		const file = `${this.folder()}/${name}`;
		this.mine.add(name);
		const end = (): void => {
			this.mine.delete(name);
			this.drop(file);
		};
		try {
			this.files.write(file, JSON.stringify({ path, text, at: this.now() }));
		} catch (err) {
			end();
			// Another reason (a folder that cannot be written to) is no reason not to write the note.
			if (noRoom(err)) throw err;
		}
		return end;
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
	}

	/** A write failed: a note that it left empty gets back what stood in it, now or with the next write. */
	async failed(path: string, before: string, io: NotesIO): Promise<boolean> {
		const now = await io.read(path).catch(() => null);
		if (now === null || now !== "" || before === "") return true;
		try {
			await io.write(path, before);
			return true;
		} catch {
			this.before.set(path, before);
			return false;
		}
	}

	/** The note was written: nothing of it is missing any more. */
	written(path: string): void {
		this.before.delete(path);
	}

	/** Puts back what writes that were cut off have taken from notes. Answers the notes that were empty or cut. */
	async restore(io: NotesIO): Promise<string[]> {
		const restored: string[] = [];
		let names: string[] = [];
		try {
			names = this.files.list(this.folder());
		} catch {
			return restored;
		}
		for (const name of names.filter((n) => n.startsWith(PREFIX) && !this.mine.has(n)).sort()) {
			const file = `${this.folder()}/${name}`;
			try {
				const { path, text, at } = JSON.parse(this.files.read(file) ?? "null") as { path: string; text: string; at: number };
				const now = await io.read(path);
				const writtenAt = await io.writtenAt(path);
				if (now !== null && writtenAt !== null && Math.abs(writtenAt - at) <= SAME_WRITE_MS && isCutOff(now, text)) {
					await io.write(path, text);
					restored.push(path);
				}
			} catch (err) {
				// The copy itself was cut off: then the note was not touched yet. But one that could not be written is tried again.
				if (!(err instanceof SyntaxError || err instanceof TypeError)) continue;
			}
			this.drop(file);
		}
		return restored;
	}

	private drop(file: string): void {
		try {
			this.files.remove(file);
		} catch {
			// It is not there, or is looked at again at the next start.
		}
	}
}
