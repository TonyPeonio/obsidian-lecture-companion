// What the plugin remembers on this computer (an open recording, the lectures that wait …) is in Obsidian's local
// storage, and that reaches the disk up to a minute late. After a crash the plugin would remember what was so a minute
// ago: a lecture that was finished would be finished a second time, one that was put on the list would be on no list.
// So the same is written into a small file of the plugin, which is on the disk at once, and the newer of the two counts.
// The file has a name of this computer: in a synced vault, another one has other things to remember. A computer that was
// set up as a copy of an old one has the old one's name too, and takes another when it sees that it is not that computer.

import type { TextFiles } from "./unfinished";

export interface LocalStorage {
	read(key: string): unknown;
	write(key: string, value: unknown): void;
}

/** Which computer this is (`id`, made up; `on`, see `machineMark`), and when something was remembered last. Kept in local storage itself. */
export const DEVICE_KEY = "lecture-companion-device";

interface Kept {
	at: number;
	values: Record<string, unknown>;
}

function parseKept(raw: string | null): Kept | null {
	try {
		const kept = JSON.parse(raw ?? "null") as Partial<Kept> | null;
		return kept && typeof kept.at === "number" && typeof kept.values === "object" && kept.values !== null ? { at: kept.at, values: kept.values } : null;
	} catch {
		return null;
	}
}

export class LocalStore implements LocalStorage {
	private kept: Kept | null = null;
	private id = "";

	constructor(
		private storage: LocalStorage,
		private folder: () => string,
		private files: TextFiles,
		private now: () => number = Date.now,
		/** Something that stays the same on one computer, and is another on most others. */
		private machine = "",
	) {}

	read(key: string): unknown {
		this.open();
		return this.storage.read(key);
	}

	write(key: string, value: unknown): void {
		const kept = this.open();
		this.storage.write(key, value);
		// After an update, the plugin's last instance can still be saving a recording while this one writes:
		// what both of them wrote is in the storage they share, and its names are in the file.
		const file = this.readFile();
		for (const known of [...Object.keys(kept.values), ...Object.keys(file?.values ?? {}), key]) kept.values[known] = this.storage.read(known) ?? null;
		kept.at = Math.max(this.now(), kept.at + 1, (file?.at ?? 0) + 1);
		this.sayDevice(kept.at);
		try {
			this.files.replace(this.file(), JSON.stringify(kept));
		} catch {
			// The file is held, or the disk is full: local storage has it, and is the newer one then.
		}
	}

	private sayDevice(at: number): void {
		this.storage.write(DEVICE_KEY, { id: this.id, at, on: this.machine });
	}

	private readFile(): Kept | null {
		try {
			return parseKept(this.files.read(this.file()));
		} catch {
			return null; // There is none yet, or it is held.
		}
	}

	private file(): string {
		return `${this.folder()}/remembered-${this.id}.json`;
	}

	/** At the first look: what the file knows and local storage does not know yet goes back into it. */
	private open(): Kept {
		if (this.kept) return this.kept;
		const device = this.storage.read(DEVICE_KEY) as { id?: unknown; at?: unknown; on?: unknown } | null;
		const at = typeof device?.at === "number" ? device.at : 0;
		let kept: Kept | null = null;
		if (typeof device?.id === "string" && /^[a-z0-9]+$/.test(device.id) && device.on === this.machine) {
			this.id = device.id;
			kept = this.readFile();
		} else {
			// Said at the first start already: by the first recording it is on the disk.
			this.id = Math.random().toString(36).slice(2, 10);
			this.sayDevice(at);
		}
		this.kept = kept ?? { at, values: {} };
		if (kept && kept.at > at) {
			for (const [key, value] of Object.entries(kept.values)) this.storage.write(key, value);
			this.sayDevice(kept.at);
		}
		// As new as the file, or newer (an earlier version of the plugin was used in between): local storage counts.
		else for (const key of Object.keys(this.kept.values)) this.kept.values[key] = this.storage.read(key) ?? null;
		this.kept.at = Math.max(this.kept.at, at);
		return this.kept;
	}
}
