// Obsidian writes a note by emptying its file and filling it again. The window that ends in between leaves an empty
// note: with one note per course, a whole semester. Seen in a real Obsidian on Windows, when it was closed during a recording.
import { mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { nestedSectionBody } from "../src/core/notes";
import { isCutOff, UnfinishedWrites, type NotesIO, type TextFiles } from "../src/core/unfinished";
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
			const io: NotesIO = { read: async (p) => notes.get(p) ?? null, writtenAt: async () => Date.now(), write: async (p, t) => void notes.set(p, t) };
			const one = new UnfinishedWrites(() => folder, real.nodeTextFiles());
			one.begin("a.md", "Zellkern — 细胞核 🧬");
			one.begin("b.md", "whole");
			one.begin("c.md", "other");
			one.begin("gone.md", "text");
			one.begin("d.md", "text")();
			expect(readdirSync(folder)).toHaveLength(4);
			// Its own are being written; those that a window left behind are looked at.
			expect(await one.restore(io)).toEqual([]);
			expect(readdirSync(folder)).toHaveLength(4);
			const files = real.nodeTextFiles();
			files.write(join(folder, "unfinished-note-1-1-x.json"), '{"path":"a.md","te');
			expect(await new UnfinishedWrites(() => folder, files).restore(io)).toEqual(["a.md"]);
			expect(Object.fromEntries(notes)).toEqual({ "a.md": "Zellkern — 细胞核 🧬", "b.md": "whole", "c.md": "changed since" });
			expect(readdirSync(folder)).toEqual([]);
			expect(await new UnfinishedWrites(() => join(folder, "none"), files).restore(io)).toEqual([]);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it("one that cannot be put back now stays for the next start", async () => {
		const kept = new Map<string, string>();
		const files: TextFiles = { write: (p, t) => void kept.set(p, t), replace: (p, t) => void kept.set(p, t), read: (p) => kept.get(p) ?? null, remove: (p) => void kept.delete(p), list: () => [...kept.keys()].map((p) => p.slice(2)) };
		new UnfinishedWrites(() => "f", files).begin("a.md", "text");
		const io: NotesIO = { read: async () => "", writtenAt: async () => Date.now(), write: () => Promise.reject(new Error("EBUSY")) };
		expect(await new UnfinishedWrites(() => "f", files).restore(io)).toEqual([]);
		expect(kept.size).toBe(1);
	});
});
