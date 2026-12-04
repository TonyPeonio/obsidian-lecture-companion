import { describe, expect, it } from "vitest";
import { TFile, type App } from "obsidian";
import { VaultIO } from "../src/vault";

/**
 * VaultIO.rewriteSection: what the waiting list writes with (a transcript filled from the
 * recording, slide links). The list writes without the user having asked just now, so a note
 * that was deleted, renamed or moved meanwhile must never be made again at its old path, and an
 * edit made while Whisper worked must be kept. `writeSection`, which the list used before,
 * creates a note that is missing: the first test shows both side by side.
 */

/** The part of Obsidian's vault that VaultIO touches here. `process` reads, then writes, as the real one does: not in one turn. */
class FakeVault {
	private byPath = new Map<string, TFile>();
	private content = new Map<TFile, string>();
	created: string[] = [];
	/** A test holds this open: `process` has been handed the file and has not read it yet. */
	gate: Promise<void> = Promise.resolve();

	put(path: string, md: string): TFile {
		const file = new TFile();
		(file as { path: string }).path = path;
		this.byPath.set(path, file);
		this.content.set(file, md);
		return file;
	}

	text(path: string): string | undefined {
		const file = this.byPath.get(path);
		return file ? this.content.get(file) : undefined;
	}

	/** As Obsidian renames: the same TFile, at another path. */
	move(from: string, to: string): void {
		const file = this.byPath.get(from);
		if (!file) throw new Error(`nothing at ${from}`);
		this.byPath.delete(from);
		(file as { path: string }).path = to;
		this.byPath.set(to, file);
	}

	remove(path: string): void {
		const file = this.byPath.get(path);
		if (!file) return;
		this.byPath.delete(path);
		this.content.delete(file);
	}

	getAbstractFileByPath(path: string): TFile | null {
		return this.byPath.get(path) ?? null;
	}

	async read(file: TFile): Promise<string> {
		const md = this.content.get(file);
		if (md === undefined) throw new Error("ENOENT: no such file");
		return md;
	}

	async process(file: TFile, fn: (md: string) => string): Promise<string> {
		await this.gate;
		const md = this.content.get(file);
		if (md === undefined) throw new Error("ENOENT: no such file");
		const next = fn(md);
		this.content.set(file, next);
		return next;
	}

	async create(path: string, md: string): Promise<TFile> {
		this.created.push(path);
		return this.put(path, md);
	}

	async createFolder(): Promise<void> {}
}

function world(): { vault: FakeVault; io: VaultIO } {
	const vault = new FakeVault();
	return { vault, io: new VaultIO({ vault } as unknown as App) };
}

const NOTE = "Courses/Bio/2026-12-01.md";
const MD = "## Summary\n\n_No summary yet._\n\n## Transcript\n\nThe cell has a membrane.\n";

describe("VaultIO.rewriteSection: what is written without the user having asked just now", () => {
	it("never makes a note: with none at the path nothing is written, where writeSection creates one", async () => {
		const { vault, io } = world();
		let asked = 0;
		const written = await io.rewriteSection({ path: NOTE }, "Transcript", () => {
			asked++;
			return "Words from the recording.";
		});
		expect(written).toBe(false);
		expect(asked).toBe(0);
		expect(vault.created).toEqual([]);
		expect(vault.text(NOTE)).toBeUndefined();

		// The write the list used before: the deleted note is back, with nothing but this section in it.
		await io.writeSection({ path: NOTE }, "Transcript", "Words from the recording.", "replace");
		expect(vault.created).toEqual([NOTE]);
		expect(vault.text(NOTE)).toContain("Words from the recording.");
	});

	it("works the section out from the note as it is when it is written, so an edit made since the last read is kept", async () => {
		const { vault, io } = world();
		vault.put(NOTE, MD);
		const earlier = await io.readSection({ path: NOTE }, "Transcript"); // read before Whisper was asked
		expect(earlier).toBe("The cell has a membrane.");
		vault.put(NOTE, MD.replace("membrane.", "membrane. (see p. 12)")); // the user types meanwhile

		const written = await io.rewriteSection({ path: NOTE }, "Transcript", (section) => `${section("Transcript") ?? ""}\n\nAnd a nucleus.`);
		expect(written).toBe(true);
		expect(await io.readSection({ path: NOTE }, "Transcript")).toBe("The cell has a membrane. (see p. 12)\n\nAnd a nucleus.");
		expect(await io.readSection({ path: NOTE }, "Summary")).toBe("_No summary yet._");
		expect(vault.created).toEqual([]);
	});

	it("leaves the note exactly as it is when there is nothing to change", async () => {
		const { vault, io } = world();
		vault.put(NOTE, MD);
		const seen: (string | null)[] = [];
		const written = await io.rewriteSection({ path: NOTE }, "Transcript", (section) => {
			seen.push(section("Transcript"), section("Slides"));
			return null;
		});
		expect(written).toBe(true); // the note is there; nothing had to be written
		expect(seen).toEqual(["The cell has a membrane.", null]);
		expect(vault.text(NOTE)).toBe(MD);
	});

	it("a note renamed while it is being written is written where it is now, and nothing is made at its old path", async () => {
		const { vault, io } = world();
		vault.put(NOTE, MD);
		let open!: () => void;
		vault.gate = new Promise<void>((resolve) => (open = resolve));
		const writing = io.rewriteSection({ path: NOTE }, "Transcript", () => "Words from the recording.");
		const moved = "Courses/Biology/2026-12-01.md";
		vault.move(NOTE, moved);
		open();
		expect(await writing).toBe(true);
		expect(vault.text(NOTE)).toBeUndefined();
		expect(vault.text(moved)).toContain("Words from the recording.");
		expect(vault.created).toEqual([]);
	});

	it("a note deleted while it is being written is not made again: the write ends as failed, and the caller sees that the note is gone", async () => {
		const { vault, io } = world();
		vault.put(NOTE, MD);
		let open!: () => void;
		vault.gate = new Promise<void>((resolve) => (open = resolve));
		const writing = io.rewriteSection({ path: NOTE }, "Transcript", () => "Words from the recording.");
		vault.remove(NOTE);
		open();
		await expect(writing).rejects.toThrow("ENOENT");
		expect(io.file(NOTE)).toBeNull();
		expect(vault.created).toEqual([]);
		// And from here on there is no note to write into.
		expect(await io.rewriteSection({ path: NOTE }, "Transcript", () => "Words from the recording.")).toBe(false);
		expect(vault.created).toEqual([]);
	});

	it("writes into the lecture's own date section of a course note, and into no other", async () => {
		const { vault, io } = world();
		const course = "Courses/Bio.md";
		vault.put(course, "");
		await io.writeSection({ path: course, parentHeading: "2026-11-24" }, "Transcript", "Last week's words.", "replace");
		await io.writeSection({ path: course, parentHeading: "2026-12-01" }, "Transcript", "This week's words.", "replace");

		const written = await io.rewriteSection({ path: course, parentHeading: "2026-12-01" }, "Transcript", (section) => `${section("Transcript") ?? ""} And more of them.`);
		expect(written).toBe(true);
		expect(await io.readSection({ path: course, parentHeading: "2026-12-01" }, "Transcript")).toBe("This week's words. And more of them.");
		expect(await io.readSection({ path: course, parentHeading: "2026-11-24" }, "Transcript")).toBe("Last week's words.");
	});
});
