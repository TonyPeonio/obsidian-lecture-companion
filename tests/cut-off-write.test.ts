// Obsidian writes a note by emptying its file and filling it again. The window that ends in between leaves an empty
// note: with one note per course, a whole semester. Seen in a real Obsidian on Windows, when it was closed during a recording.
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { nestedSectionBody } from "../src/core/notes";
import { isCutOff, joined, UnfinishedWrites, type NotesIO, type TextFiles } from "../src/core/unfinished";
type Any = any;

const NOTE = "Courses/Bio/2026-03-02.md";
const COURSE = "Courses/Bio/Bio.md";
const JOURNAL = "lecture-companion-open-recording";
const WAITING = "lecture-companion-waiting-lectures";
const SEMESTER = "## 2026-02-23\n\n### Transcript\n\n**[0:00]** Last week we looked at cells.\n\n### My notes\n\nask about mitosis\n\n## TODO\n\n- [ ] essay\n";
const LONG = "says that a for loop repeats its body for every item of the sequence, in order, and that the loop variable holds the last item when it has ended.";
const copies = (): string[] => [...machine.copies.keys()].filter((p) => p.includes("/unfinished-note-"));
const local = (app: AppUnderTest, key: string): Any => (app.app as Any).loadLocalStorage(key);

/** From now on the window ends in the middle of the next write of the note: the file is left as `left` makes it. */
function cutNextWrite(app: AppUnderTest, left: (text: string) => string = () => ""): { cut: boolean } {
	const vault = app.app.vault as Any;
	const real = vault.process.bind(vault);
	const state = { cut: false };
	vault.process = async (file: Any, change: (md: string) => string) => {
		if (state.cut) return new Promise(() => undefined);
		const before = await vault.read(file);
		const after = change(before);
		if (after === before) return real(file, change);
		state.cut = true;
		vault.adapter.put(file.path, left(after));
		return new Promise(() => undefined);
	};
	return state;
}
async function recording(settings: Any, files: Record<string, string> = {}): Promise<AppUnderTest> {
	haveOllama("### In one sentence\nLoops repeat.");
	haveWhisper((n) => `Sentence number ${n} ${LONG}`);
	const app = await startPlugin({ settings, files });
	const session = app.plugin.session as Any;
	await session.start("Bio", "2026-03-02");
	machine.recorder?.hear(speech(100));
	await until("the first sentences", () => session.segments.length > 0 && session.pipeline.lagSec === 0);
	return app;
}
/** The window is gone: the next start has the vault, local storage and the plugin's folder as they were left. */
async function nextStart(app: AppUnderTest, settings: Any): Promise<AppUnderTest> {
	const kept = [...(app.app as Any).localStorage] as [string, string][];
	const files = Object.fromEntries(app.paths().map((p) => [p, app.read(p)]));
	machine.audio = 160; // it was cut off a minute after the last sentence
	haveWhisper((n) => `Sentence number ${100 + n} ${LONG}`);
	return startPlugin({ settings, files, before: (a: Any) => kept.forEach(([k, v]) => a.localStorage.set(k, v)) });
}
function quit(app: AppUnderTest): Promise<unknown>[] {
	const tasks: Promise<unknown>[] = [];
	(app.app.workspace as Any).trigger("quit", { addPromise: (p: Promise<unknown>) => tasks.push(p), add: (fn: () => Promise<unknown>) => tasks.push(fn()), isEmpty: () => tasks.length === 0 });
	return tasks;
}

describe("the window ends in the middle of a write", () => {
	const settings = { noteMode: "per-course-section", slideMatching: "off" };
	const lecture = (app: AppUnderTest, name: string): string => (nestedSectionBody(app.read(COURSE), "2026-03-02", name) ?? "").trim();

	it.each([
		["nothing is left of it", () => ""],
		["its beginning is left", (text: string) => text.slice(0, 60)],
		["it is full of zeros after a power cut", (text: string) => "\0".repeat(text.length)],
	])("a course note with a semester in it is whole again: %s", async (_, left) => {
		const one = await recording(settings, { [COURSE]: SEMESTER });
		const state = cutNextWrite(one, left);
		void (one.plugin.session as Any).flushPartial();
		await until("the cut", () => state.cut);
		expect(one.read(COURSE)).not.toContain("ask about mitosis");

		const two = await nextStart(one, settings);
		expect(two.read(COURSE)).toContain("Last week we looked at cells.");
		expect(two.read(COURSE)).toContain("ask about mitosis");
		expect(two.read(COURSE)).toContain("- [ ] essay");
		expect(copies()).toEqual([]);
		await (two.plugin as Any).waiting.run();
		await until("the list", () => !local(two, WAITING)?.length);
		expect(lecture(two, "Transcript")).toContain("Sentence number 0");
		expect(lecture(two, "Transcript")).not.toMatch(/_Recording|Not transcribed/);
		expect(lecture(two, "Summary")).toContain("Loops repeat.");
		expect(two.read(COURSE)).toContain("ask about mitosis");
	});

	it("a note that the student emptied themself stays empty", async () => {
		const one = await recording(settings, { [COURSE]: SEMESTER });
		const state = cutNextWrite(one);
		void (one.plugin.session as Any).flushPartial();
		await until("the cut", () => state.cut);
		one.plugin.vault.journal().write(null);
		const [file] = copies();
		machine.copies.set(file, JSON.stringify({ ...JSON.parse(machine.copies.get(file) ?? ""), at: Date.now() - 3_600_000 }));
		const two = await nextStart(one, settings);
		expect(two.read(COURSE)).toBe("");
		expect(copies()).toEqual([]);
	});

	it("a note that an earlier version left empty is no reason to give the lecture up", async () => {
		const mine = { slideMatching: "off" };
		const one = await recording(mine);
		const state = cutNextWrite(one);
		void (one.plugin.session as Any).flushPartial();
		await until("the cut", () => state.cut);
		machine.copies.clear();
		const two = await nextStart(one, mine);
		expect(two.notices()).toContain("The recording of Bio 2026-03-02 was cut off");
		expect(two.notices()).not.toContain("was not found");
		await (two.plugin as Any).waiting.run();
		await until("the list", () => !local(two, WAITING)?.length);
		expect(two.read(NOTE)).toMatch(/!\[\[Bio 2026-03-02 \d{4}\.webm\]\]/);
		expect(two.read(NOTE)).toContain("Sentence number 100");
		expect(two.read(NOTE)).toContain("Loops repeat.");
	});
});

describe("Obsidian is closed", () => {
	it.each([["during a recording", false], ["after Stop, while the last words are transcribed", true]])("%s: it waits until the note is written", async (_, stopped) => {
		const app = await recording({ slideMatching: "off" });
		const session = app.plugin.session as Any;
		if (stopped) {
			const slow = new Promise<never>(() => undefined);
			session.pipeline.transcribe = () => slow;
			machine.recorder?.hear(speech(20));
			void session.stop().catch(() => undefined);
			await until("finishing", () => session.status === "finishing");
		}
		const vault = app.app.vault as Any;
		const real = vault.process.bind(vault);
		let go: () => void = () => undefined;
		const held = new Promise<void>((r) => (go = r));
		vault.process = async (file: Any, change: Any) => {
			await held;
			return real(file, change);
		};
		const tasks = quit(app);
		expect(tasks).toHaveLength(1);
		let closed = false;
		void tasks[0].then(() => (closed = true));
		await tick(60);
		expect(closed).toBe(false);
		go();
		await tasks[0];
		expect(app.read(NOTE)).toContain("Sentence number 0");
		expect(app.read(NOTE)).not.toContain("_Recording");
		expect(local(app, JOURNAL)).toBeNull();
		expect(local(app, WAITING)).toMatchObject([{ path: NOTE, owed: { summary: true } }]);
		expect(copies()).toEqual([]);
	});

	it.each([["Stop", false], ["closing Obsidian", true]])("%s: the waiting list knows of the lecture before the journal forgets it", async (_, closing) => {
		const app = await recording({ slideMatching: "off" });
		const session = app.plugin.session as Any;
		session.pipeline.setHold(true); // the rest is left for later, as on a low battery
		machine.recorder?.hear(speech(20));
		const storage = (app.app as Any).localStorage as Map<string, string>;
		const known: boolean[] = [];
		for (const change of ["set", "delete"] as const) {
			const real = (storage[change] as Any).bind(storage);
			(storage as Any)[change] = (...args: Any[]) => {
				const answer = real(...args);
				known.push([JOURNAL, WAITING].some((key) => (storage.get(key) ?? "null") !== "null"));
				return answer;
			};
		}
		if (closing) await Promise.all(quit(app));
		else await session.stop();
		expect(local(app, JOURNAL)).toBeNull();
		expect(local(app, WAITING)).toMatchObject([{ owed: { transcript: true, slides: true, summary: true } }]);
		expect(known.length).toBeGreaterThan(1);
		expect(known).not.toContain(false);
	});

	it("a drive that hangs does not keep the window open", async () => {
		const app = await recording({ slideMatching: "off" });
		(app.app.vault as Any).process = () => new Promise(() => undefined);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const [task] = quit(app);
			let closed = false;
			void task.then(() => (closed = true));
			await vi.advanceTimersByTimeAsync(7000);
			expect(closed).toBe(false);
			await vi.advanceTimersByTimeAsync(1500);
			expect(closed).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("with nothing to save it closes at once", async () => {
		const app = await startPlugin({});
		expect(quit(app)).toEqual([]);
	});
});

describe("the disk is full", () => {
	it("the note stays as it is: it would be emptied, and not filled", async () => {
		const app = await recording({ noteMode: "per-course-section", slideMatching: "off" }, { [COURSE]: SEMESTER });
		const before = app.read(COURSE);
		machine.copyError = "ENOSPC: no space left on device, write";
		await expect(app.plugin.vault.writeSection({ path: COURSE }, "TODO", "- [ ] new", "replace")).rejects.toThrow(/ENOSPC/);
		expect(app.read(COURSE)).toBe(before);
		machine.copyError = "EPERM: operation not permitted";
		await app.plugin.vault.writeSection({ path: COURSE }, "TODO", "- [ ] new", "replace");
		expect(app.read(COURSE)).toContain("- [ ] new");
	});

	it.each([[1, "at once"], [2, "with the next write"]])("a write that fails after the note was emptied gives it back (%i failed: %s)", async (failures) => {
		const app = await startPlugin({ files: { [COURSE]: SEMESTER } });
		const vault = app.app.vault as Any;
		const real = vault.process.bind(vault);
		let left = failures;
		vault.process = async (file: Any, change: Any) => {
			if (left === 0) return real(file, change);
			left--;
			change(await vault.read(file));
			vault.adapter.put(file.path, "");
			throw new Error("ENOSPC: no space left on device, write");
		};
		await expect(app.plugin.vault.writeSection({ path: COURSE }, "TODO", "- [ ] new", "append")).rejects.toThrow(/ENOSPC/);
		expect(app.read(COURSE)).toBe(failures === 1 ? SEMESTER : "");
		await app.plugin.vault.writeSection({ path: COURSE }, "TODO", "- [ ] new", "append");
		expect(app.read(COURSE)).toContain("ask about mitosis");
		expect(app.read(COURSE).match(/- \[ \] new/g)).toHaveLength(1);
	});
});

describe("the copies", () => {
	it("knows what an unfinished write leaves", () => {
		expect(isCutOff("", "text")).toBe(true);
		expect(isCutOff("te", "text")).toBe(true);
		expect(isCutOff("Zell\uFFFD", "Zellkern")).toBe(true);
		expect(isCutOff("\0\0\0\0", "text")).toBe(true);
		expect(isCutOff("text", "text")).toBe(false);
		expect(isCutOff("another", "text")).toBe(false);
		expect(isCutOff("text and more", "text")).toBe(false);
	});

	it("are files on the disk, one for each write, and go away", async () => {
		const real = await vi.importActual<typeof import("../src/node/deps")>("../src/node/deps");
		const folder = mkdtempSync(join(tmpdir(), "lecture-companion-test-"));
		try {
			const notes = new Map([["a.md", ""], ["b.md", "whole"], ["c.md", "changed since"]]);
			const io: NotesIO = { read: async (p) => notes.get(p) ?? null, writtenAt: async () => Date.now(), write: async (p, t) => (notes.set(p, t), true) };
			const one = new UnfinishedWrites(() => folder, real.nodeTextFiles());
			one.begin("a.md", "Zellkern — 细胞核 🧬");
			one.begin("b.md", "whole");
			one.begin("c.md", "other");
			one.begin("gone.md", "text");
			one.end(one.begin("d.md", "text"));
			expect(readdirSync(folder)).toHaveLength(4);
			// Its own are being written; those that a window left behind are looked at.
			expect(await one.restore(io)).toEqual({ restored: [], held: [] });
			expect(readdirSync(folder)).toHaveLength(4);
			const files = real.nodeTextFiles();
			files.write(join(folder, "unfinished-note-1-1-x.json"), '{"path":"a.md","te');
			expect(await new UnfinishedWrites(() => folder, files).restore(io)).toEqual({ restored: ["a.md"], held: [] });
			expect(Object.fromEntries(notes)).toEqual({ "a.md": "Zellkern — 细胞核 🧬", "b.md": "whole", "c.md": "changed since" });
			// The drive of a note that is not there may be away: its copy stays for a month.
			expect(readdirSync(folder).map((name) => JSON.parse(files.read(join(folder, name)) ?? "").path)).toEqual(["gone.md"]);
			expect(await new UnfinishedWrites(() => folder, files, () => Date.now() + 31 * 86_400_000).restore(io)).toEqual({ restored: [], held: [] });
			expect(readdirSync(folder)).toEqual([]);
			expect(await new UnfinishedWrites(() => join(folder, "none"), files).restore(io)).toEqual({ restored: [], held: [] });
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it("the first one makes the folder, which Git leaves out; a file that is replaced is never there in part", async () => {
		const real = await vi.importActual<typeof import("../src/node/deps")>("../src/node/deps");
		const folder = mkdtempSync(join(tmpdir(), "lecture-companion-test-"));
		try {
			const files = real.nodeTextFiles();
			const file = `${folder}/plugin/this-computer/remembered-a.json`;
			files.replace(file, "one");
			files.replace(file, "two");
			files.write(`${folder}/plugin/this-computer/copy.json`, "copy");
			expect(readdirSync(`${folder}/plugin/this-computer`).sort()).toEqual([".gitignore", "copy.json", "remembered-a.json"]);
			expect([files.read(file), files.read(`${folder}/plugin/this-computer/.gitignore`)]).toEqual(["two", "*\n"]);
			files.remove(file);
			files.remove(file);
			expect(files.list(`${folder}/plugin/this-computer`).sort()).toEqual([".gitignore", "copy.json"]);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});
});

/** The plugin's folder and the notes on one disk, with everything that can go wrong with them. */
class Disk {
	copies = new Map<string, string>();
	notes = new Map<string, { text: string; at: number }>();
	time = 1_000_000;
	/** What the next writes of a note do instead. */
	writes: ((path: string, text: string) => void)[] = [];
	unreadable = false;
	/** Another program reads the copies: Windows does not remove them then. */
	watched = false;

	files: TextFiles = {
		write: (p, t) => void this.copies.set(p, t),
		replace: (p, t) => void this.copies.set(p, t),
		read: (p) => this.copies.get(p) ?? null,
		rename: (from, to) => {
			const text = this.copies.get(from);
			if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			this.copies.delete(from);
			this.copies.set(to, text);
		},
		remove: (p) => {
			if (this.watched) throw new Error("EPERM");
			this.copies.delete(p);
		},
		list: () => [...this.copies.keys()].map((p) => p.slice(2)),
		writtenAt: () => null,
	};
	io: NotesIO = {
		read: async (p) => {
			if (this.unreadable) throw new Error("File system operation timed out.");
			return this.notes.get(p)?.text ?? null;
		},
		writtenAt: async (p) => this.notes.get(p)?.at ?? null,
		write: async (p, text, was) => {
			if (this.text(p) !== was) return false;
			this.put(p, text);
			return true;
		},
	};
	window(computer = ""): UnfinishedWrites {
		return new UnfinishedWrites(() => "f", this.files, () => this.time, computer);
	}
	text(path: string): string {
		return this.notes.get(path)?.text ?? "";
	}
	/** Obsidian's write: the file is emptied, and filled. */
	put(path: string, text: string): void {
		const instead = this.writes.shift();
		if (instead) return instead(path, text);
		this.notes.set(path, { text, at: this.time });
	}
	/** Leaves this of the note, and the program that writes gets an error. */
	cut = (left: string) => (path: string): void => {
		this.notes.set(path, { text: left, at: this.time });
		throw new Error("ENOSPC: no space left on device, write");
	};
	/** One write of the plugin, as `VaultIO` does it. */
	async write(w: UnfinishedWrites, path: string, change: (text: string) => string): Promise<void> {
		const raw = this.text(path);
		const before = w.whole(path, raw);
		const going = w.begin(path, change(before), before);
		try {
			this.put(path, change(before));
			w.end(going);
			w.written(path);
		} catch {
			await w.failed(going, this.io);
		}
	}
}

describe("the text of a note is never thrown away while the note does not hold it", () => {
	const OLD = SEMESTER;
	const more = (text: string): string => `${text}\nThe plugin's new line.\n`;
	const disk = (text = OLD): Disk => {
		const d = new Disk();
		d.notes.set("a.md", { text, at: d.time });
		return d;
	};
	/** The window ended in the middle of a write. */
	const killed = (left = ""): Disk => {
		const d = disk();
		d.window().begin("a.md", more(OLD), OLD);
		d.notes.set("a.md", { text: left, at: d.time });
		d.time += 600_000;
		return d;
	};

	it.each([["nothing", ""], ["its beginning", OLD.slice(0, 40)], ["most of it", more(OLD).slice(0, -9)]])("the disk is full, %s is left, and there is no room to put it back: the next write has all of it", async (_, left) => {
		const d = disk();
		const w = d.window();
		d.writes = [d.cut(left), d.cut(left)];
		await d.write(w, "a.md", more);
		expect(d.text("a.md")).toBe(left);
		expect(d.copies.size).toBe(1);
		await d.write(w, "a.md", more);
		expect(d.text("a.md")).toBe(more(OLD));
		expect(d.copies.size).toBe(0);
	});

	it("the same when Obsidian ends before there is room", async () => {
		const d = disk();
		d.writes = [d.cut(OLD.slice(0, 40)), d.cut("")];
		await d.write(d.window(), "a.md", more);
		d.time += 86_400_000;
		expect((await d.window().restore(d.io)).restored).toEqual(["a.md"]);
		expect(d.text("a.md")).toBe(more(OLD));
		expect(d.copies.size).toBe(0);
	});

	it("the drive is away: the note cannot be read either", async () => {
		const d = disk();
		const w = d.window();
		d.writes = [d.cut("")];
		d.unreadable = true;
		await d.write(w, "a.md", more);
		d.unreadable = false;
		expect(w.whole("a.md", d.text("a.md"))).toBe(OLD);
		expect(await w.restore(d.io)).toEqual({ restored: ["a.md"], held: [] });
		expect(d.text("a.md")).toBe(OLD);
		expect(d.copies.size).toBe(0);
	});

	it("a write that failed and left the note as it was, or whole, is nothing to put back", async () => {
		for (const left of [OLD, more(OLD), "Written by someone else."]) {
			const d = disk();
			const w = d.window();
			d.writes = [d.cut(left)];
			await d.write(w, "a.md", more);
			expect(d.text("a.md")).toBe(left);
			expect(d.copies.size).toBe(0);
			expect(w.whole("a.md", "")).toBe("");
		}
	});

	it("two writes were waiting, and the first one failed: the second one has the whole note", async () => {
		const d = disk();
		const w = d.window();
		const one = w.begin("a.md", more(OLD), OLD);
		d.notes.set("a.md", { text: "", at: d.time });
		await d.write(w, "a.md", more);
		await w.failed(one, d.io);
		expect(d.text("a.md")).toBe(more(OLD));
		expect(d.copies.size).toBe(0);
	});

	it.each([
		["the disk is still full at the next start", (d: Disk) => (d.writes = [d.cut("")])],
		["and at the one after it", (d: Disk) => (d.writes = [d.cut(""), d.cut("")])],
	])("%s: the text comes back when there is room, a day later too", async (_, wrong) => {
		const d = killed();
		wrong(d);
		while (d.writes.length > 0) {
			expect(await d.window().restore(d.io)).toMatchObject({ restored: [], held: [{ path: "a.md" }] });
			expect(d.copies.size).toBe(1);
			d.time += 86_400_000;
		}
		expect(await d.window().restore(d.io)).toEqual({ restored: ["a.md"], held: [] });
		expect(d.text("a.md")).toBe(more(OLD));
		expect(d.copies.size).toBe(0);
	});

	it("Obsidian ends again while the text is put back", async () => {
		const d = killed();
		const never = { ...d.io, write: async (p: string) => (d.notes.set(p, { text: "", at: d.time }), new Promise<never>(() => undefined)) };
		void d.window().restore(never);
		await tick();
		d.time += 600_000;
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(more(OLD));
	});

	it("held at the start: whoever reads or writes the note has its text, and a later look puts it back", async () => {
		const d = killed();
		const w = d.window();
		expect(w.whole("a.md", "")).toBe(more(OLD)); // before the first look, too
		d.writes = [d.cut("")];
		expect((await w.restore(d.io)).held).toHaveLength(1);
		expect(w.whole("a.md", "")).toBe(more(OLD));
		expect(await w.restore(d.io)).toEqual({ restored: ["a.md"], held: [] });
		expect(d.text("a.md")).toBe(more(OLD));
		expect(await w.restore(d.io)).toEqual({ restored: [], held: [] });
	});

	it.each(["the same window", "the next one"])("the student writes into the empty note before it is free: both are there (%s)", async (who) => {
		const d = killed(OLD.slice(0, 60));
		const w = d.window();
		d.writes = [d.cut(OLD.slice(0, 60))];
		await w.restore(d.io);
		d.notes.set("a.md", { text: `my new line\n${OLD.slice(0, 60)}\n\nand another one\n`, at: (d.time += 600_000) });
		await (who === "the same window" ? w : d.window()).restore(d.io);
		expect(d.text("a.md")).toBe(`${more(OLD)}\nmy new line\n\nand another one\n`);
		expect(d.copies.size).toBe(0);
	});

	it("the student took the note from File recovery and went on: it stays as it is", async () => {
		const d = killed();
		const w = d.window();
		d.writes = [d.cut("")];
		await w.restore(d.io);
		const mine = `${more(OLD).replace("ask about mitosis", "asked")}\nwritten since\n`;
		d.notes.set("a.md", { text: mine, at: (d.time += 600_000) });
		expect(await w.restore(d.io)).toEqual({ restored: [], held: [] });
		expect(d.text("a.md")).toBe(mine);
		expect(d.copies.size).toBe(0);
	});

	it("a copy that another program was reading goes away later, and puts nothing back", async () => {
		const d = disk();
		const w = d.window();
		d.watched = true;
		await d.write(w, "a.md", more);
		expect(d.copies.size).toBe(1);
		d.notes.set("a.md", { text: OLD, at: d.time }); // the student deletes the new line at once
		expect(await w.restore(d.io)).toEqual({ restored: [], held: [] });
		d.watched = false;
		await w.settled();
		expect(d.copies.size).toBe(0);
		expect(d.text("a.md")).toBe(OLD);
	});

	it("of two copies of one note the newer one counts", async () => {
		const d = disk();
		d.window().begin("a.md", more(OLD), OLD);
		d.time += 1000;
		d.window().begin("a.md", more(more(OLD)), more(OLD));
		d.notes.set("a.md", { text: "", at: d.time });
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(more(more(OLD)));
		expect(d.copies.size).toBe(0);
	});

	it("something is written into the note while it is put back: that is looked at again, not written over", async () => {
		const d = killed();
		const { write } = d.io;
		let first = true;
		d.io.write = async (p, t, was) => {
			if (first) d.notes.set(p, { text: more(more(OLD)), at: d.time });
			first = false;
			return write(p, t, was);
		};
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(more(more(OLD)));
		expect(d.copies.size).toBe(0);
	});

	it("a clock that is wrong, on a drive in the network: the time of the copy on the same drive counts", async () => {
		const d = killed();
		d.notes.set("a.md", { text: "", at: 5 });
		d.files.writtenAt = () => 6;
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(more(OLD));
	});

	it.each([
		["cut to nothing", ""],
		["cut in the properties", "---\ncourse: Biol"],
		["cut below them", "---\ncourse: Biology\n---\n# Loo"],
	])("Obsidian ends while it changes a property, and the note is %s: it is as it was before", async (_, left) => {
		const text = "---\ncourse: Bio\n---\n# Loops\n\nmy words\n";
		const d = disk(text);
		d.window().begin("a.md", text, text, true);
		d.notes.set("a.md", { text: left, at: d.time });
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(text);
		// Written to its end, it stays.
		const whole = text.replace("Bio", "Biology");
		d.window().begin("a.md", text, text, true);
		d.notes.set("a.md", { text: whole, at: d.time });
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(whole);
		expect(d.copies.size).toBe(0);
	});

	it("the drive was away for a moment and the note is as it was: what the student deletes later stays deleted", async () => {
		const d = disk();
		const w = d.window();
		let held = 0;
		w.onHeld = () => void held++;
		d.writes = [d.cut(OLD)];
		d.unreadable = true;
		await d.write(w, "a.md", more);
		expect([held, d.copies.size]).toEqual([1, 1]);
		d.unreadable = false;
		// The look that follows (`onHeld`) finds nothing missing.
		expect(await w.restore(d.io)).toEqual({ restored: [], held: [] });
		expect(d.copies.size).toBe(0);
		const mine = OLD.slice(0, 40);
		expect(w.whole("a.md", mine)).toBe(mine);
	});

	it("the same when the plugin reads the note before that look", async () => {
		const d = disk();
		const w = d.window();
		d.writes = [d.cut(OLD)];
		d.unreadable = true;
		await d.write(w, "a.md", more);
		d.unreadable = false;
		expect(w.whole("a.md", OLD)).toBe(OLD);
		expect(w.whole("a.md", "")).toBe("");
		expect(d.copies.size).toBe(0);
	});

	it("a write that failed after the next one was begun takes nothing back from it", async () => {
		const d = disk();
		const w = d.window();
		const one = w.begin("a.md", more(OLD), OLD);
		// The next one is done, and what it wrote is a beginning of what the first one was to write.
		await d.write(w, "a.md", () => OLD.slice(0, 40));
		await w.failed(one, d.io);
		expect(d.text("a.md")).toBe(OLD.slice(0, 40));
		expect(d.copies.size).toBe(0);
	});

	it.each([
		["the note is renamed", "a.md", "b.md", "a.md", "b.md"],
		["its folder is renamed", "Bio", "Biology", "Bio/a.md", "Biology/a.md"],
	])("%s while its text waits: it is put back there, in this window or the next", async (_, from, to, path, now) => {
		for (const again of [false, true]) {
			const d = new Disk();
			d.notes.set(path, { text: OLD, at: d.time });
			const w = d.window();
			d.writes = [d.cut(""), d.cut("")];
			await d.write(w, path, more);
			d.notes.set(now, { text: "", at: d.time });
			d.notes.delete(path);
			w.renamed(from, to);
			d.time += 86_400_000;
			expect(await (again ? d.window() : w).restore(d.io)).toEqual({ restored: [now], held: [] });
			expect(d.text(now)).toContain(OLD.trimEnd());
			expect(d.copies.size).toBe(0);
		}
	});

	it("it is renamed while the write that fails is going on", async () => {
		const d = disk();
		const w = d.window();
		const going = w.begin("a.md", more(OLD), OLD);
		d.notes.delete("a.md");
		d.notes.set("b.md", { text: "", at: d.time });
		w.renamed("a.md", "b.md");
		await w.failed(going, d.io);
		expect(d.text("b.md")).toBe(OLD);
		expect(d.copies.size).toBe(0);
	});

	it("a note that is not where it was: its text is kept for some weeks, and is there when the note is", async () => {
		const d = disk();
		const w = d.window();
		d.writes = [d.cut(""), d.cut("")];
		await d.write(w, "a.md", more);
		d.notes.delete("a.md");
		await w.restore(d.io);
		await d.window().restore(d.io);
		expect(d.copies.size).toBe(1);
		const later = new Disk();
		later.copies = new Map(d.copies);
		d.notes.set("a.md", { text: "", at: d.time });
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(more(OLD));
		expect(d.copies.size).toBe(0);
		later.time = d.time + 40 * 86_400_000;
		await later.window().restore(later.io);
		expect(later.copies.size).toBe(0);
	});

	it.each(["", "the exam is on 14 March\n"])("it could be read again and not written (the student has typed %j meanwhile), and Obsidian is started again later: the text is there", async (typed) => {
		const d = disk();
		const w = d.window();
		d.writes = [d.cut("")];
		d.unreadable = true;
		await d.write(w, "a.md", more);
		d.unreadable = false;
		// The looks empty the file again, minutes after the copy was made.
		for (let i = 0; i < 3; i++) {
			d.time += 60_000;
			d.writes = [d.cut("")];
			expect((await w.restore(d.io)).held).toHaveLength(1);
			if (i === 1) d.notes.set("a.md", { text: typed, at: d.time });
		}
		expect(d.text("a.md")).toBe("");
		d.time += 600_000;
		expect((await d.window().restore(d.io)).restored).toEqual(["a.md"]);
		expect(d.text("a.md")).toContain(OLD.trimEnd());
		expect(d.text("a.md")).toContain(typed.trim());
		expect(d.copies.size).toBe(0);
	});

	it.each([true, false])("the drive is away, and the note with it (already when the write fails: %s): its text is kept until the note is there again", async (atOnce) => {
		const d = disk();
		const w = d.window();
		const going = w.begin("a.md", more(OLD), OLD);
		d.unreadable = !atOnce;
		d.notes.delete("a.md");
		await w.failed(going, d.io);
		d.unreadable = false;
		expect((await w.restore(d.io)).restored).toEqual([]);
		d.notes.set("a.md", { text: "", at: d.time });
		expect(w.whole("a.md", "")).toBe(OLD);
		expect((await w.restore(d.io)).restored).toEqual(["a.md"]);
		expect(d.text("a.md")).toBe(OLD);
		expect(d.copies.size).toBe(0);
	});

	it("a note whose last lines stand in it more than once is not taken for whole", () => {
		const day = (n: number): string => `## Day ${n}\n\n### Summary\n\nSaid on day ${n}.\n\n### Deadlines\n\n_None._\n\n### My notes\n\n_None._\n`;
		const text = [1, 2, 3, 4].map(day).join("\n");
		const now = `${[1, 2].map(day).join("\n")}\nbring the lab book\n`;
		expect(joined(now, text)).toBe(`${text.trimEnd()}\n\nbring the lab book\n`);
		// All of it is there, and more.
		expect(joined(`${text}\nbring the lab book\n`, text)).toBeNull();
	});

	it("two computers in one synced folder: neither takes away the other one's copy, and each puts back its own", async () => {
		const laptop = disk();
		const next = `The plugin's first line.\n${OLD}`;
		laptop.window("laptop").begin("a.md", next, OLD);
		// The copy came to the other computer, where the note is whole.
		const desktop = disk();
		desktop.copies = new Map(laptop.copies);
		const w = desktop.window("desktop");
		expect(await w.restore(desktop.io)).toEqual({ restored: [], held: [] });
		await desktop.write(w, "a.md", (text) => `${text}Written on the desktop.\n`);
		await desktop.window("desktop").restore(desktop.io);
		expect([...desktop.copies.keys()]).toEqual([...laptop.copies.keys()]);
		// Also when the note is not there yet.
		const third = new Disk();
		third.copies = new Map(laptop.copies);
		await third.window("third").restore(third.io);
		expect(third.copies.size).toBe(1);
		// What the student deletes there stays deleted.
		expect(desktop.window("desktop").whole("a.md", "")).toBe("");
		laptop.notes.set("a.md", { text: "", at: laptop.time });
		laptop.time += 600_000;
		await laptop.window("laptop").restore(laptop.io);
		expect(laptop.text("a.md")).toBe(next);
		expect(laptop.copies.size).toBe(0);
		// The laptop never comes back: the copy does not stay for ever.
		desktop.time += 40 * 86_400_000;
		await desktop.window("desktop").restore(desktop.io);
		expect(desktop.copies.size).toBe(0);
	});

	it("the note came to the other computer empty: it is whole again there", async () => {
		const d = disk();
		d.window("laptop").begin("a.md", more(OLD), OLD);
		d.notes.set("a.md", { text: "", at: d.time });
		d.time += 600_000;
		expect((await d.window("desktop").restore(d.io)).restored).toEqual(["a.md"]);
		expect(d.text("a.md")).toBe(more(OLD));
		expect(d.copies.size).toBe(0);
	});

	it("a note that begins with a byte order mark is whole again too", async () => {
		const d = killed("\uFEFF## 2026");
		expect(isCutOff("## 20", "\uFEFF## 2026")).toBe(true);
		await d.window().restore(d.io);
		expect(d.text("a.md")).toBe(more(OLD));
	});
});
