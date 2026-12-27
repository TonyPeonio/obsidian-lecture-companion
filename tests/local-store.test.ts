// What the plugin remembers on this computer is in Obsidian's local storage, which reaches the disk up to a minute late,
// and in a small file of the plugin, which is there at once (src/core/local-store.ts).
import { describe, expect, it } from "vitest";
import { DEVICE_KEY, LocalStore } from "../src/core/local-store";

const JOURNAL = "lecture-companion-open-recording", LIST = "lecture-companion-waiting-lectures";

/** A computer: its local storage as the running Obsidian sees it, and what of it is on the disk. */
class Computer {
	storage = new Map<string, string>();
	time = 1000;
	full = false;
	mark = "old laptop";
	constructor(readonly files = new Map<string, string>()) {}

	start(): LocalStore {
		const files = this.files;
		return new LocalStore(
			{
				read: (key) => JSON.parse(this.storage.get(key) ?? "null") as unknown,
				write: (key, value) => void (value === null || value === undefined ? this.storage.delete(key) : this.storage.set(key, JSON.stringify(value))),
			},
			() => "plugins/lecture-companion",
			{
				write: () => undefined,
				replace: (path, text) => {
					if (this.full) throw new Error("ENOSPC");
					files.set(path, text);
				},
				read: (path) => files.get(path) ?? null,
				rename: () => undefined,
				writtenAt: () => null,
				remove: (path) => void files.delete(path),
				list: () => [...files.keys()],
			},
			() => this.time,
			this.mark,
		);
	}
	saved(): Map<string, string> {
		return new Map(this.storage);
	}
}

describe("what is remembered on this computer", () => {
	it("is there after a crash that came before local storage was on the disk", () => {
		const pc = new Computer();
		const one = pc.start();
		one.write(JOURNAL, { audioPath: "a.webm" });
		const onDisk = pc.saved();
		pc.time += 20_000;
		one.write(LIST, [{ path: "n.md" }]);
		one.write(JOURNAL, null);
		pc.storage = onDisk;
		const two = pc.start();
		expect(two.read(LIST)).toEqual([{ path: "n.md" }]);
		expect(two.read(JOURNAL)).toBeNull();
	});

	it("is there after a crash in the first recording ever", () => {
		const pc = new Computer();
		const one = pc.start();
		one.read(JOURNAL);
		const onDisk = pc.saved();
		one.write(JOURNAL, { audioPath: "a.webm" });
		pc.storage = onDisk;
		expect(pc.start().read(JOURNAL)).toEqual({ audioPath: "a.webm" });
	});

	it("a clock that was set back does not make the older one count", () => {
		const pc = new Computer();
		const one = pc.start();
		one.write(LIST, ["before"]);
		const onDisk = pc.saved();
		pc.time -= 3_600_000;
		one.write(LIST, ["after"]);
		pc.storage = onDisk;
		expect(pc.start().read(LIST)).toEqual(["after"]);
	});

	it("local storage counts when it is as new: an earlier version of the plugin, which knows no file, was used in between", () => {
		const pc = new Computer();
		pc.start().write(LIST, ["old"]);
		pc.storage.set(LIST, JSON.stringify(["written by 0.14.1"]));
		const two = pc.start();
		expect(two.read(LIST)).toEqual(["written by 0.14.1"]);
		two.write(JOURNAL, null);
		pc.storage.delete(LIST);
		pc.storage.set(DEVICE_KEY, JSON.stringify({ ...JSON.parse(pc.storage.get(DEVICE_KEY) ?? "{}"), at: 0 }));
		expect(pc.start().read(LIST)).toEqual(["written by 0.14.1"]);
	});

	it("what 0.14.1 left in local storage is read before there is any file", () => {
		const pc = new Computer();
		pc.storage.set(JOURNAL, JSON.stringify({ audioPath: "a.webm" }));
		expect(pc.start().read(JOURNAL)).toEqual({ audioPath: "a.webm" });
		expect(pc.files.size).toBe(0);
	});

	it("is another computer's own in a synced vault", () => {
		const laptop = new Computer();
		laptop.start().write(JOURNAL, { audioPath: "a.webm" });
		const desktop = new Computer(laptop.files);
		const there = desktop.start();
		expect(there.read(JOURNAL)).toBeNull();
		there.write(LIST, ["desktop"]);
		expect(laptop.files.size).toBe(2);
		expect(laptop.start().read(LIST)).toBeNull();
	});

	it("two of the plugin at once (an update during a recording) do not undo what the other wrote", () => {
		const pc = new Computer();
		const old = pc.start();
		old.write(JOURNAL, { audioPath: "a.webm" });
		const fresh = pc.start();
		expect(fresh.read(JOURNAL)).toEqual({ audioPath: "a.webm" });
		const onDisk = pc.saved();
		// The old one has saved the recording; the new one remembers something else.
		old.write(LIST, [{ path: "n.md" }]);
		old.write(JOURNAL, null);
		fresh.write("lecture-companion-whisper-speeds", { small: 2 });
		pc.storage = onDisk;
		const next = pc.start();
		expect(next.read(LIST)).toEqual([{ path: "n.md" }]);
		expect(next.read(JOURNAL)).toBeNull();
		expect(next.read("lecture-companion-whisper-speeds")).toEqual({ small: 2 });
	});

	it("a full disk or a file that is broken leaves local storage to count", () => {
		const pc = new Computer();
		const one = pc.start();
		one.write(LIST, ["one"]);
		pc.full = true;
		one.write(LIST, ["two"]);
		expect(one.read(LIST)).toEqual(["two"]);
		expect(pc.start().read(LIST)).toEqual(["two"]);
		for (const broken of ["", "{", "null", "[]", '{"at":"x"}', "\0\0\0"]) {
			for (const path of pc.files.keys()) pc.files.set(path, broken);
			expect(pc.start().read(LIST)).toEqual(["two"]);
		}
	});

	it("a new computer that was set up as a copy of the old one has a memory of its own, in one synced folder", () => {
		const synced = new Map<string, string>();
		const old = new Computer(synced);
		old.start().write(LIST, [{ path: "old.md" }]);
		const fresh = new Computer(synced);
		fresh.mark = "new laptop";
		fresh.storage = old.saved();
		fresh.time += 5000;
		// What it had when it was copied, and what it adds.
		expect(fresh.start().read(LIST)).toEqual([{ path: "old.md" }]);
		fresh.start().write(LIST, [{ path: "monday.md" }]);
		old.time += 9000;
		old.start().write(JOURNAL, { audioPath: "old.webm" });
		expect(fresh.start().read(LIST)).toEqual([{ path: "monday.md" }]);
		expect(fresh.start().read(JOURNAL)).toBeNull();
		expect(old.start().read(LIST)).toEqual([{ path: "old.md" }]);
		expect(synced.size).toBe(2);
	});

	it("after a crash, a start that remembers nothing new, and an older version of the plugin: what that one wrote counts", () => {
		const pc = new Computer();
		const one = pc.start();
		one.write(LIST, ["a"]);
		const onDisk = pc.saved();
		pc.time += 5000;
		one.write(LIST, null);
		pc.storage = onDisk;
		expect(pc.start().read(LIST)).toBeNull();
		pc.storage.set(LIST, JSON.stringify(["written by 0.14.1"]));
		expect(pc.start().read(LIST)).toEqual(["written by 0.14.1"]);
	});
});
