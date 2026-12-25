import { CAPTION_EXTENSIONS } from "../src/core/captions";
import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { DE } from "../src/i18n-de";
import { fill, type Translate } from "../src/i18n-en";
import {
	addDeclined,
	describeLength,
	describeOffer,
	describeWhen,
	EMPTY_GIVE_UP_MS,
	embeddedInTranscript,
	guessCourse,
	INBOX_AUDIO_EXTENSIONS,
	inboxFolder,
	inboxRecordingName,
	InboxTracker,
	isDeclined,
	isInboxAudio,
	isTempName,
	MAX_DECLINED,
	parseDeclined,
	parseInboxRun,
	priorForRun,
	pruneDeclined,
	recordingSpan,
	recordingTime,
	STABLE_MS,
	type DeclinedFile,
	type InboxFile,
} from "../src/core/inbox";
import { parseWeeklySchedule } from "../src/core/schedule";

// Mon 2 Nov 2026 is a Monday; "now" is the Friday of that week unless a test says otherwise.
const NOW = new Date(2026, 10, 6, 18, 0);
const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0): Date => new Date(y, m - 1, d, h, min, s);
const SCHEDULE = parseWeeklySchedule(["Machine Learning = Mon Wed Fri 10:00-10:50", "Algorithms = Mon 11:00-11:50", "Databases = TTh 14:00-15:15"].join("\n")).classes;

describe("which files count", () => {
	it("normalizes the folder setting", () => {
		expect(inboxFolder("  /Phone recordings/ ")).toBe("Phone recordings");
		expect(inboxFolder("Inbox\\Phone//new")).toBe("Inbox/Phone/new");
		expect(inboxFolder(" / ")).toBe("");
	});

	it("takes audio files inside the folder, sub-folders included, whatever the case of the folder", () => {
		expect(isInboxAudio("Phone/New Recording 12.m4a", "Phone")).toBe(true);
		expect(isInboxAudio("Phone/2026/rec.MP3", "Phone/")).toBe(true);
		expect(isInboxAudio("phone/rec.wav", "Phone")).toBe(true);
		for (const ext of INBOX_AUDIO_EXTENSIONS) expect(isInboxAudio(`Phone/a.${ext}`, "Phone")).toBe(true);
	});

	it("leaves out other folders, other file types and an inbox that is off", () => {
		expect(isInboxAudio("Phone2/rec.m4a", "Phone")).toBe(false);
		expect(isInboxAudio("Courses/Phone/rec.m4a", "Phone")).toBe(false);
		expect(isInboxAudio("Phone/notes.md", "Phone")).toBe(false);
		expect(isInboxAudio("Phone/m4a", "Phone")).toBe(false);
		expect(isInboxAudio("Phone", "Phone")).toBe(false);
		expect(isInboxAudio("rec.m4a", "")).toBe(false);
		expect(isInboxAudio("rec.m4a", "/")).toBe(false);
	});

	it("leaves out files with the names sync tools and browsers use while they write", () => {
		for (const name of ["~rec.m4a", ".rec.m4a", ".syncthing.rec.m4a.tmp", "rec.m4a.tmp", "rec.m4a.partial", "rec.m4a.part", "rec.m4a.crdownload", "rec.m4a.download", "rec.m4a~"]) {
			expect(isTempName(name), name).toBe(true);
			expect(isInboxAudio(`Phone/${name}`, "Phone"), name).toBe(false);
		}
		expect(isTempName("rec.m4a")).toBe(false);
		// A sync tool's own hidden folder (old versions) is not the inbox.
		expect(isInboxAudio("Phone/.stversions/rec.m4a", "Phone")).toBe(false);
	});

	it("lists the audio extensions the panel's file picker lists (which takes caption files too)", () => {
		const view = readFileSync(path.join(__dirname, "..", "src", "view.ts"), "utf8");
		const accept = /accept: "([^"]+)"/.exec(view)?.[1] ?? "";
		const listed = accept
			.split(",")
			.filter((part) => part.startsWith("."))
			.map((part) => part.slice(1))
			.filter((ext) => !(CAPTION_EXTENSIONS as readonly string[]).includes(ext));
		expect(listed.length).toBeGreaterThan(0);
		expect([...INBOX_AUDIO_EXTENSIONS].sort()).toEqual(listed.sort());
	});
});

describe("when a recording was made", () => {
	const mtime = at(2026, 11, 6, 12, 0).getTime();

	it("reads the date and time phone recorders put in the name", () => {
		const cases: [string, Date][] = [
			["2026-11-02 10.02.12.m4a", at(2026, 11, 2, 10, 2, 12)],
			["Recording_20261102_100212.m4a", at(2026, 11, 2, 10, 2, 12)],
			["20261102 100212-1A2B3C4D.m4a", at(2026, 11, 2, 10, 2, 12)],
			["REC20261102100212.mp3", at(2026, 11, 2, 10, 2, 12)],
			["2026-11-02T10-02.wav", at(2026, 11, 2, 10, 2)],
			["PXL_20261102_100212345.mp4", at(2026, 11, 2, 10, 2, 12)],
			["Voice 261102_100212.m4a", at(2026, 11, 2, 10, 2, 12)],
			["Voice 201102_100212.m4a", at(2020, 11, 2, 10, 2, 12)],
			["Nov 2 at 10-02 AM.m4a", at(2026, 11, 2, 10, 2)],
			["Lecture 2 November 2026, 2.15 pm.ogg", at(2026, 11, 2, 14, 15)],
			["2026-11-02 at 14-05.m4a", at(2026, 11, 2, 14, 5)],
		];
		for (const [name, expected] of cases) {
			const time = recordingTime(name, mtime, NOW);
			expect(time.kind, name).toBe("start");
			expect(time.at.getTime(), name).toBe(expected.getTime());
		}
	});

	it("takes the file's modified time when the name says nothing, as the end of the recording", () => {
		for (const name of ["New Recording 12.m4a", "Voice 001.m4a", "Mark 12.m4a", "Marketing 3.mp3", "Recording 10-02-12.m4a", "AUD-WA0003.opus"]) {
			const time = recordingTime(name, mtime, NOW);
			expect(time.kind, name).toBe("end");
			expect(time.at.getTime(), name).toBe(mtime);
		}
	});

	it("takes a date without a time from the name: with the modified time when it is of that day, else the day alone", () => {
		const sameDay = recordingTime("AUD-20261106-WA0003.opus", mtime, NOW);
		expect(sameDay).toEqual({ at: new Date(mtime), kind: "end" });
		const otherDay = recordingTime("AUD-20261102-WA0003.opus", mtime, NOW);
		expect(otherDay).toEqual({ at: at(2026, 11, 2), kind: "day" });
		expect(recordingTime("Lecture Nov 2.m4a", mtime, NOW)).toEqual({ at: at(2026, 11, 2), kind: "day" });
	});

	it("does not believe a time that is not one, or one that has not come yet", () => {
		// Hour 25, month 13, a date in the future.
		for (const name of ["20261102_250000.m4a", "20261302_100212.m4a", "2031-01-01 10.00.00.m4a"]) {
			const time = recordingTime(name, mtime, NOW);
			expect(time.kind, name).not.toBe("start");
		}
		expect(recordingTime("2031-01-01 10.00.00.m4a", mtime, NOW)).toEqual({ at: new Date(mtime), kind: "end" });
	});

	it("uses the clock when the file has no modified time", () => {
		expect(recordingTime("rec.m4a", 0, NOW)).toEqual({ at: NOW, kind: "end" });
	});

	it("works the other end out from the length", () => {
		const start = { at: at(2026, 11, 2, 10, 2), kind: "start" as const };
		expect(recordingSpan(start)).toEqual({ start: start.at, end: null });
		expect(recordingSpan(start, 51 * 60)).toEqual({ start: start.at, end: at(2026, 11, 2, 10, 53) });
		const end = { at: at(2026, 11, 2, 10, 53), kind: "end" as const };
		expect(recordingSpan(end)).toEqual({ start: null, end: end.at });
		expect(recordingSpan(end, 51 * 60)).toEqual({ start: at(2026, 11, 2, 10, 2), end: end.at });
		expect(recordingSpan({ at: at(2026, 11, 2), kind: "day" }, 600)).toEqual({ start: null, end: null });
	});
});

describe("the course from the weekly schedule", () => {
	const start = (h: number, min: number, day = 2) => ({ at: at(2026, 11, day, h, min), kind: "start" as const });
	const end = (h: number, min: number, day = 2) => ({ at: at(2026, 11, day, h, min), kind: "end" as const });

	it("names the class a recording of known length overlaps most", () => {
		expect(guessCourse(SCHEDULE, start(10, 2), 51 * 60)).toBe("Machine Learning");
		expect(guessCourse(SCHEDULE, end(10, 53), 51 * 60)).toBe("Machine Learning");
		// Started in the last minutes of one class, runs through the next.
		expect(guessCourse(SCHEDULE, start(10, 45), 60 * 60)).toBe("Algorithms");
		// A short test recording inside a class.
		expect(guessCourse(SCHEDULE, start(10, 20), 30)).toBe("Machine Learning");
	});

	it("asks when a recording covers two classes about equally, or none enough", () => {
		expect(guessCourse(SCHEDULE, start(10, 0), 110 * 60)).toBeNull();
		// 08:00 to 08:30: no class.
		expect(guessCourse(SCHEDULE, start(8, 0), 30 * 60)).toBeNull();
		// An hour that only touches the first five minutes of a class.
		expect(guessCourse(SCHEDULE, start(9, 5), 60 * 60)).toBeNull();
	});

	it("with only a start, names the class that begins nearest", () => {
		expect(guessCourse(SCHEDULE, start(9, 50))).toBe("Machine Learning");
		expect(guessCourse(SCHEDULE, start(10, 20))).toBe("Machine Learning");
		// The last minutes of one class, twelve minutes before the next: the next.
		expect(guessCourse(SCHEDULE, start(10, 48))).toBe("Algorithms");
		// Half-way between two class starts is not clear enough to name one.
		const close = parseWeeklySchedule("A = Mon 10:00-10:50\nB = Mon 10:30-11:20").classes;
		expect(guessCourse(close, start(10, 14))).toBeNull();
		expect(guessCourse(close, start(10, 5))).toBe("A");
		expect(guessCourse(SCHEDULE, start(9, 30))).toBeNull();
		expect(guessCourse(SCHEDULE, start(12, 0))).toBeNull();
	});

	it("with only an end (the modified time), names the class that ended nearest", () => {
		expect(guessCourse(SCHEDULE, end(10, 53))).toBe("Machine Learning");
		expect(guessCourse(SCHEDULE, end(11, 55))).toBe("Algorithms");
		// Just after the next class has begun: the one that has just ended.
		expect(guessCourse(SCHEDULE, end(11, 3))).toBe("Machine Learning");
		expect(guessCourse(SCHEDULE, end(12, 30))).toBeNull();
		expect(guessCourse(SCHEDULE, end(10, 2))).toBeNull();
	});

	it("looks at the weekday of the recording", () => {
		// Tuesday 3 Nov: Databases at 14:00, no Machine Learning.
		expect(guessCourse(SCHEDULE, start(14, 1, 3), 70 * 60)).toBe("Databases");
		expect(guessCourse(SCHEDULE, start(10, 2, 3), 51 * 60)).toBeNull();
	});

	it("asks without a schedule, and for a name that gives only the day", () => {
		expect(guessCourse([], start(10, 2), 51 * 60)).toBeNull();
		expect(guessCourse(SCHEDULE, { at: at(2026, 11, 2), kind: "day" }, 51 * 60)).toBeNull();
	});

	it("does not ask because the same course is in the schedule twice", () => {
		const twice = parseWeeklySchedule("Machine Learning = Mon 10:00-10:50\nmachine learning = Mon 10:00-11:00").classes;
		expect(guessCourse(twice, start(10, 2), 51 * 60)?.toLowerCase()).toBe("machine learning");
	});
});

describe("what the notice says", () => {
	it("names the weekday within a week and the date before that", () => {
		expect(describeWhen(at(2026, 11, 2, 10, 2), true, NOW)).toBe("Mon 10:02");
		expect(describeWhen(at(2026, 11, 6, 9, 5), true, NOW)).toBe("Fri 09:05");
		expect(describeWhen(at(2026, 10, 26, 10, 2), true, NOW)).toBe("Mon 26 Oct 10:02");
		expect(describeWhen(at(2025, 12, 1, 10, 2), true, NOW)).toBe("Mon 1 Dec 2025 10:02");
		expect(describeWhen(at(2026, 11, 2), false, NOW)).toBe("Mon");
	});

	it("says it in the interface's language where that is not English", () => {
		expect(describeWhen(at(2026, 11, 2, 10, 2), true, NOW, "de")).toBe("Montag 10:02");
		expect(describeWhen(at(2026, 10, 26, 10, 2), true, NOW, "es")).toBe("lunes, 26 de octubre 10:02");
		expect(describeWhen(at(2025, 12, 1, 10, 2), true, NOW, "zh")).toBe("2025年12月1日星期一 10:02");
		const german: Translate = (key, vars) => fill(DE[key as keyof typeof DE], vars);
		expect(describeLength(20, german)).toBe("unter 1 min");
		expect(describeLength(85 * 60, german)).toBe("1 h 25 min");
	});

	it("says the length in minutes and hours", () => {
		expect(describeLength(51 * 60)).toBe("51 min");
		expect(describeLength(85 * 60 + 10)).toBe("1 h 25 min");
		expect(describeLength(2 * 3600)).toBe("2 h");
		expect(describeLength(20)).toBe("under 1 min");
		expect(describeLength(undefined)).toBe("");
		expect(describeLength(Number.POSITIVE_INFINITY)).toBe("");
		expect(describeLength(0)).toBe("");
	});

	it("puts when, how long, which lecture date and which course together", () => {
		const file: InboxFile = { path: "Phone/Recording_20261102_100212.m4a", size: 1000, mtime: at(2026, 11, 5, 20, 0).getTime() };
		expect(describeOffer(file, SCHEDULE, 51 * 60, NOW)).toEqual({ file, when: "Mon 10:02, 51 min", date: "2026-11-02", stamp: "1002", course: "Machine Learning" });
		// The length could not be read: the name's time alone still names the course.
		expect(describeOffer(file, SCHEDULE, undefined, NOW)).toEqual({ file, when: "Mon 10:02", date: "2026-11-02", stamp: "1002", course: "Machine Learning" });
	});

	it("works back from the modified time and the length when the name says nothing", () => {
		const file: InboxFile = { path: "Phone/New Recording 12.m4a", size: 1000, mtime: at(2026, 11, 2, 10, 53).getTime() };
		expect(describeOffer(file, SCHEDULE, 51 * 60, NOW)).toMatchObject({ when: "Mon 10:02, 51 min", date: "2026-11-02", stamp: "1002", course: "Machine Learning" });
		expect(describeOffer(file, SCHEDULE, undefined, NOW)).toMatchObject({ when: "Mon 10:53", date: "2026-11-02", stamp: "1053", course: "Machine Learning" });
	});

	it("asks instead of guessing when nothing in the schedule fits", () => {
		const file: InboxFile = { path: "Phone/New Recording 13.m4a", size: 1000, mtime: at(2026, 11, 1, 16, 0).getTime() };
		expect(describeOffer(file, SCHEDULE, 30 * 60, NOW).course).toBeNull();
		const dayOnly: InboxFile = { path: "Phone/AUD-20261102-WA0003.opus", size: 1000, mtime: at(2026, 11, 5, 9, 0).getTime() };
		expect(describeOffer(dayOnly, SCHEDULE, 51 * 60, NOW)).toMatchObject({ when: "Mon, 51 min", date: "2026-11-02", stamp: "", course: null });
	});

	it("names the moved recording like the plugin's own recordings", () => {
		expect(inboxRecordingName("Machine Learning", "2026-11-02", "1002", "New Recording 12.M4A")).toBe("Machine Learning 2026-11-02 1002.m4a");
		expect(inboxRecordingName("CS/101: Intro", "2026-11-02", "", "a.opus")).toBe("CS-101- Intro 2026-11-02.opus");
	});
});

describe("Not now", () => {
	it("reads only a well-formed stored list", () => {
		expect(parseDeclined(null)).toEqual([]);
		expect(parseDeclined("x")).toEqual([]);
		expect(parseDeclined([{ path: "Phone/a.m4a", size: 10 }, { path: "", size: 1 }, { path: "b" }, 3, null, { path: "Phone/c.m4a", size: "9" }])).toEqual([{ path: "Phone/a.m4a", size: 10 }]);
	});

	it("is remembered by path and size", () => {
		const list = addDeclined([], [{ path: "Phone/a.m4a", size: 10 }]);
		expect(isDeclined(list, { path: "Phone/a.m4a", size: 10 })).toBe(true);
		// The same name with another size is another recording.
		expect(isDeclined(list, { path: "Phone/a.m4a", size: 11 })).toBe(false);
		expect(isDeclined(list, { path: "Phone/b.m4a", size: 10 })).toBe(false);
	});

	it("keeps one entry per path and at most MAX_DECLINED, the newest", () => {
		let list: DeclinedFile[] = addDeclined([{ path: "a", size: 1 }], [{ path: "a", size: 2 }]);
		expect(list).toEqual([{ path: "a", size: 2 }]);
		list = addDeclined([], Array.from({ length: MAX_DECLINED + 5 }, (_v, i) => ({ path: `f${i}`, size: i })));
		expect(list).toHaveLength(MAX_DECLINED);
		expect(list[0]?.path).toBe("f5");
	});

	it("forgets files that are gone or have changed", () => {
		const list = [{ path: "a", size: 1 }, { path: "b", size: 2 }, { path: "c", size: 3 }];
		expect(pruneDeclined(list, [{ path: "a", size: 1 }, { path: "b", size: 20 }])).toEqual([{ path: "a", size: 1 }]);
	});
});

// A fake inbox: files in a map, a clock that only moves when the test says, and what was offered.
function fakeInbox(folder = "Phone") {
	const files = new Map<string, InboxFile>();
	let now = 1_000_000;
	let busy = false;
	let declined: DeclinedFile[] = [];
	const offers: { paths: string[]; startup: boolean }[] = [];
	/** The lecture recordings (see `InboxTrackerDeps.inUse`). */
	const inUse = new Set<string>();
	const tracker = new InboxTracker({
		now: () => now,
		folder: () => folder,
		files: () => [...files.values()],
		stat: (p) => Promise.resolve(files.get(p) ?? null),
		busy: () => busy,
		declined: { read: () => declined, write: (list) => (declined = list) },
		offer: (list, startup) => offers.push({ paths: list.map((f) => f.path), startup }),
		inUse: (p) => inUse.has(p),
	});
	return {
		tracker,
		offers,
		files,
		inUse,
		get declined() {
			return declined;
		},
		setBusy: (value: boolean) => (busy = value),
		/** Writes a file (or changes its size) without telling the tracker: a copy the vault has not noticed. `mtime`: when it was written, now unless said. */
		put: (path: string, size: number, mtime = now) => files.set(path, { path, size, mtime }),
		/** Writes a file and reports it, as the vault's create or modify event does. */
		write(path: string, size: number) {
			files.set(path, { path, size, mtime: now });
			tracker.saw(path, size);
		},
		/** Lets `ms` pass, with a tick every two seconds as the plugin's timer does. */
		async wait(ms: number) {
			for (let passed = 0; passed < ms; passed += 2000) {
				now += Math.min(2000, ms - passed);
				await tracker.tick();
			}
		},
	};
}

describe("InboxTracker", () => {
	it("offers a new recording once its size has been the same for a few seconds", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 500);
		await inbox.wait(STABLE_MS - 2000);
		expect(inbox.offers).toEqual([]);
		expect(inbox.tracker.isArriving("Phone/rec.m4a")).toBe(true);
		await inbox.wait(2000);
		expect(inbox.offers).toEqual([{ paths: ["Phone/rec.m4a"], startup: false }]);
		expect(inbox.tracker.isArriving("Phone/rec.m4a")).toBe(false);
		expect(inbox.tracker.active).toBe(false);
		await inbox.wait(60_000);
		expect(inbox.offers).toHaveLength(1);
	});

	it("waits while a file is still growing, whether the vault reports it or only the disk shows it", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(4000);
		inbox.write("Phone/rec.m4a", 200);
		await inbox.wait(4000);
		// Grows on disk, no event.
		inbox.put("Phone/rec.m4a", 300);
		await inbox.wait(4000);
		inbox.put("Phone/rec.m4a", 400);
		await inbox.wait(4000);
		expect(inbox.offers).toEqual([]);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/rec.m4a"], startup: false }]);
	});

	it("ignores a file under a temporary name until it gets its real one", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/.syncthing.rec.m4a.tmp", 100);
		inbox.write("Phone/rec.m4a.partial", 100);
		inbox.write("Phone/~rec.m4a", 100);
		inbox.write("Phone/notes.md", 100);
		inbox.write("Elsewhere/rec.m4a", 100);
		expect(inbox.tracker.active).toBe(false);
		await inbox.wait(20_000);
		expect(inbox.offers).toEqual([]);
		// The sync tool is done and renames its file.
		inbox.files.delete("Phone/rec.m4a.partial");
		inbox.put("Phone/rec.m4a", 100);
		inbox.tracker.renamed("Phone/rec.m4a.partial", "Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/rec.m4a"], startup: false }]);
	});

	it("does not offer an empty file, and stops looking at one that stays empty", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 0);
		await inbox.wait(60_000);
		expect(inbox.offers).toEqual([]);
		expect(inbox.tracker.active).toBe(true);
		await inbox.wait(EMPTY_GIVE_UP_MS);
		expect(inbox.tracker.active).toBe(false);
		expect(inbox.offers).toEqual([]);
		// It is written after all.
		inbox.write("Phone/rec.m4a", 900);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/rec.m4a"], startup: false }]);
	});

	it("forgets a file that is deleted while it arrives", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/a.m4a", 100);
		inbox.write("Phone/b.m4a", 100);
		inbox.files.delete("Phone/a.m4a");
		inbox.tracker.gone("Phone/a.m4a");
		// Gone from the disk without an event.
		inbox.files.delete("Phone/b.m4a");
		await inbox.wait(STABLE_MS + 4000);
		expect(inbox.offers).toEqual([]);
		expect(inbox.tracker.active).toBe(false);
	});

	it("offers files that become complete together in one go", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/a.m4a", 100);
		inbox.write("Phone/b.m4a", 100);
		inbox.write("Phone/c.m4a", 100);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/a.m4a", "Phone/b.m4a", "Phone/c.m4a"], startup: false }]);
	});

	it("offers nothing while something is running, and offers it afterwards", async () => {
		const inbox = fakeInbox();
		inbox.setBusy(true);
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(60_000);
		expect(inbox.offers).toEqual([]);
		expect(inbox.tracker.active).toBe(true);
		inbox.setBusy(false);
		await inbox.wait(2000);
		expect(inbox.offers).toEqual([{ paths: ["Phone/rec.m4a"], startup: false }]);
		expect(inbox.tracker.active).toBe(false);
	});

	it("does not offer a file again in the same run unless it has changed", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		// A sync tool touches the file: a modify event, the same size.
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toHaveLength(1);
		// Replaced by a longer recording of the same name.
		inbox.write("Phone/rec.m4a", 5000);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toHaveLength(2);
	});

	it("offers what is in the inbox at start-up once, together, and marks it as found at start-up", async () => {
		const inbox = fakeInbox();
		inbox.put("Phone/a.m4a", 100);
		inbox.put("Phone/old/b.mp3", 200);
		inbox.put("Phone/readme.md", 5);
		inbox.put("Courses/ML/attachments/c.m4a", 300);
		inbox.tracker.scan();
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/a.m4a", "Phone/old/b.mp3"], startup: true }]);
		// A second scan (there is none in the plugin) would not offer them again.
		inbox.tracker.scan();
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toHaveLength(1);
	});

	it("waits at start-up too for a file that is still being synced", async () => {
		const inbox = fakeInbox();
		inbox.put("Phone/a.m4a", 100);
		inbox.put("Phone/b.m4a", 100);
		inbox.tracker.scan();
		await inbox.wait(4000);
		inbox.put("Phone/b.m4a", 150);
		await inbox.wait(2000);
		expect(inbox.offers).toEqual([{ paths: ["Phone/a.m4a"], startup: true }]);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers[1]).toEqual({ paths: ["Phone/b.m4a"], startup: true });
	});

	it("says a file found at start-up and one that arrived are not all from start-up", async () => {
		const inbox = fakeInbox();
		inbox.setBusy(true);
		inbox.put("Phone/a.m4a", 100);
		inbox.tracker.scan();
		inbox.write("Phone/b.m4a", 100);
		await inbox.wait(STABLE_MS);
		inbox.setBusy(false);
		await inbox.wait(2000);
		expect(inbox.offers).toEqual([{ paths: ["Phone/a.m4a", "Phone/b.m4a"], startup: false }]);
	});

	it("remembers Not now: not at the next start, not on a touch, but again when the file is another one", async () => {
		const first = fakeInbox();
		first.write("Phone/rec.m4a", 100);
		await first.wait(STABLE_MS);
		first.tracker.decline([first.files.get("Phone/rec.m4a") as InboxFile]);
		expect(first.declined).toEqual([{ path: "Phone/rec.m4a", size: 100 }]);

		// The next start: the same stored answers, the same file.
		const second = fakeInbox();
		second.tracker.decline(first.declined.map((d) => ({ ...d, mtime: 0 })));
		second.put("Phone/rec.m4a", 100);
		second.put("Phone/new.m4a", 70);
		second.tracker.scan();
		second.write("Phone/rec.m4a", 100);
		await second.wait(STABLE_MS);
		expect(second.offers).toEqual([{ paths: ["Phone/new.m4a"], startup: true }]);
		// The command still lists it.
		expect(second.tracker.waiting().map((f) => f.path)).toEqual(["Phone/new.m4a", "Phone/rec.m4a"]);
		// Another recording under the same name.
		second.write("Phone/rec.m4a", 4321);
		await second.wait(STABLE_MS);
		expect(second.offers[1]).toEqual({ paths: ["Phone/rec.m4a"], startup: false });
	});

	it("Not now on files that are waiting takes them off the list of what is offered", async () => {
		const inbox = fakeInbox();
		inbox.setBusy(true);
		inbox.write("Phone/a.m4a", 100);
		inbox.write("Phone/b.m4a", 100);
		await inbox.wait(STABLE_MS);
		inbox.tracker.decline([inbox.files.get("Phone/a.m4a") as InboxFile]);
		inbox.setBusy(false);
		await inbox.wait(2000);
		expect(inbox.offers).toEqual([{ paths: ["Phone/b.m4a"], startup: false }]);
	});

	it("drops remembered answers for files that are gone when it looks at start-up", () => {
		const inbox = fakeInbox();
		inbox.tracker.decline([
			{ path: "Phone/gone.m4a", size: 1, mtime: 0 },
			{ path: "Phone/kept.m4a", size: 2, mtime: 0 },
			{ path: "Phone/changed.m4a", size: 3, mtime: 0 },
		]);
		inbox.put("Phone/kept.m4a", 2);
		inbox.put("Phone/changed.m4a", 33);
		inbox.tracker.scan();
		expect(inbox.declined).toEqual([{ path: "Phone/kept.m4a", size: 2 }]);
	});

	it("keeps Not now when the file is renamed inside the inbox, and drops it when the file leaves", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		inbox.tracker.decline([inbox.files.get("Phone/rec.m4a") as InboxFile]);
		inbox.files.delete("Phone/rec.m4a");
		inbox.put("Phone/Monday.m4a", 100);
		inbox.tracker.renamed("Phone/rec.m4a", "Phone/Monday.m4a", 100);
		expect(inbox.declined).toEqual([{ path: "Phone/Monday.m4a", size: 100 }]);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toHaveLength(1);
		// Moved out (as after a transcription): nothing is remembered about it.
		inbox.files.delete("Phone/Monday.m4a");
		inbox.tracker.renamed("Phone/Monday.m4a", "Courses/ML/attachments/ML 2026-11-02 1002.m4a", 100);
		expect(inbox.declined).toEqual([]);
		expect(inbox.tracker.active).toBe(false);
	});

	it("a file that was complete may still be read right after it was renamed", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		inbox.files.delete("Phone/rec.m4a");
		inbox.put("Phone/Monday.m4a", 100);
		inbox.tracker.renamed("Phone/rec.m4a", "Phone/Monday.m4a", 100);
		expect(await inbox.tracker.changedSince(inbox.files.get("Phone/Monday.m4a") as InboxFile)).toBeNull();
	});

	it("a file that arrives while it is renamed is offered under its new name only", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(2000);
		inbox.files.delete("Phone/rec.m4a");
		inbox.put("Phone/Monday.m4a", 100);
		inbox.tracker.renamed("Phone/rec.m4a", "Phone/Monday.m4a", 100);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/Monday.m4a"], startup: false }]);
	});

	it("offers a file again when the user asked for it while something was running", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toHaveLength(1);
		// Transcribe was clicked during a recording.
		inbox.setBusy(true);
		inbox.tracker.later(inbox.files.get("Phone/rec.m4a") as InboxFile);
		await inbox.wait(30_000);
		expect(inbox.offers).toHaveLength(1);
		inbox.setBusy(false);
		await inbox.wait(2000);
		expect(inbox.offers[1]).toEqual({ paths: ["Phone/rec.m4a"], startup: false });
		await inbox.wait(30_000);
		expect(inbox.offers).toHaveLength(2);
	});

	it("does nothing while the inbox is off", async () => {
		const inbox = fakeInbox("");
		inbox.write("Phone/rec.m4a", 100);
		inbox.tracker.scan();
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([]);
		expect(inbox.tracker.waiting()).toEqual([]);
	});

	it("lists what is in the inbox, the oldest first", () => {
		const inbox = fakeInbox();
		inbox.files.set("Phone/b.m4a", { path: "Phone/b.m4a", size: 1, mtime: 300 });
		inbox.files.set("Phone/a.m4a", { path: "Phone/a.m4a", size: 1, mtime: 300 });
		inbox.files.set("Phone/c.m4a", { path: "Phone/c.m4a", size: 1, mtime: 100 });
		inbox.files.set("Phone/c.txt", { path: "Phone/c.txt", size: 1, mtime: 50 });
		expect(inbox.tracker.waiting().map((f) => f.path)).toEqual(["Phone/c.m4a", "Phone/a.m4a", "Phone/b.m4a"]);
	});
});

describe("an offer that is old by the time Transcribe is clicked", () => {
	it("says a file is not to be read when it grew on the disk after it was offered (a sync tool that went on after a pause), and offers it again once complete", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		const offered = inbox.files.get("Phone/rec.m4a") as InboxFile;
		expect(await inbox.tracker.changedSince(offered)).toBeNull();
		// The sync tool goes on, and the vault has not noticed.
		inbox.put("Phone/rec.m4a", 250);
		expect(await inbox.tracker.changedSince(offered)).toBe("arriving");
		expect(inbox.tracker.isArriving("Phone/rec.m4a")).toBe(true);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([
			{ paths: ["Phone/rec.m4a"], startup: false },
			{ paths: ["Phone/rec.m4a"], startup: false },
		]);
		expect(await inbox.tracker.changedSince(inbox.files.get("Phone/rec.m4a") as InboxFile)).toBeNull();
	});

	it("says so too when the vault reported the file growing again, and when the file is gone", async () => {
		const inbox = fakeInbox();
		inbox.write("Phone/rec.m4a", 100);
		await inbox.wait(STABLE_MS);
		const offered = inbox.files.get("Phone/rec.m4a") as InboxFile;
		inbox.write("Phone/rec.m4a", 180);
		expect(await inbox.tracker.changedSince(offered)).toBe("arriving");
		inbox.files.delete("Phone/rec.m4a");
		inbox.tracker.gone("Phone/rec.m4a");
		expect(await inbox.tracker.changedSince(offered)).toBe("gone");
	});

	it("compares a file it never watched (the list before the start-up look) with the size it was offered with", async () => {
		const inbox = fakeInbox();
		// Written long ago (a file answered with "Not now" at an earlier start, say).
		inbox.put("Phone/rec.m4a", 100, 0);
		const listed = inbox.files.get("Phone/rec.m4a") as InboxFile;
		expect(await inbox.tracker.changedSince(listed)).toBeNull();
		inbox.put("Phone/rec.m4a", 120);
		expect(await inbox.tracker.changedSince(listed)).toBe("arriving");
		expect(inbox.tracker.isArriving("Phone/rec.m4a")).toBe(true);
	});

	it("does not read a file it never found complete that was written a moment ago, even at the size it was listed with (a copy that pauses): it watches it and offers it once complete", async () => {
		const inbox = fakeInbox();
		inbox.put("Phone/rec.m4a", 100);
		const listed = inbox.files.get("Phone/rec.m4a") as InboxFile;
		await inbox.wait(2000);
		// The copy paused; the size on the disk is still the listed one.
		expect(await inbox.tracker.changedSince(listed)).toBe("arriving");
		expect(inbox.tracker.isArriving("Phone/rec.m4a")).toBe(true);
		expect(inbox.offers).toEqual([]);
		await inbox.wait(STABLE_MS);
		expect(inbox.offers).toEqual([{ paths: ["Phone/rec.m4a"], startup: false }]);
		// Found complete now: read at once.
		expect(await inbox.tracker.changedSince(listed)).toBeNull();
	});
});

describe("a lecture's recording in an inbox folder that holds the course folders", () => {
	it("is never offered nor listed: a live recording's audio, the copy the file button made, a file a note embeds as its recording", async () => {
		const inbox = fakeInbox("Courses");
		const own = "Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.webm";
		inbox.inUse.add(own);
		inbox.write(own, 0);
		// The recording grows on the disk while it runs, and stops growing at Stop.
		for (const size of [40_000, 80_000, 120_000]) {
			inbox.put(own, size);
			await inbox.wait(2000);
		}
		inbox.write("Courses/phone 2026-11-04 10.01.m4a", 500);
		await inbox.wait(STABLE_MS + 4000);
		expect(inbox.offers).toEqual([{ paths: ["Courses/phone 2026-11-04 10.01.m4a"], startup: false }]);
		expect(inbox.tracker.waiting().map((f) => f.path)).toEqual(["Courses/phone 2026-11-04 10.01.m4a"]);
		// Not at start-up either.
		const next = fakeInbox("Courses");
		next.inUse.add(own);
		next.put(own, 120_000);
		next.tracker.scan();
		await next.wait(STABLE_MS);
		expect(next.offers).toEqual([]);
	});

	it("is not offered when it became one while it was waiting (the note that embeds it was written meanwhile)", async () => {
		const inbox = fakeInbox("Courses");
		const copy = "Courses/Bio/attachments/lecture.m4a";
		inbox.setBusy(true);
		inbox.write(copy, 900);
		await inbox.wait(STABLE_MS);
		inbox.inUse.add(copy);
		inbox.setBusy(false);
		await inbox.wait(2000);
		expect(inbox.offers).toEqual([]);
	});

	it("is a file a note embeds under its Transcript heading; an embed anywhere else is not", () => {
		const headings = [
			{ line: 0, heading: "My notes" },
			{ line: 4, heading: "Transcript" },
			{ line: 9, heading: "Summary" },
		];
		expect(embeddedInTranscript([5], headings)).toBe(true);
		expect(embeddedInTranscript([2], headings)).toBe(false);
		expect(embeddedInTranscript([10], headings)).toBe(false);
		expect(embeddedInTranscript([2, 6], headings)).toBe(true);
		// A lecture kept as a date section of the course note: ### Transcript under ## 2026-11-02.
		expect(embeddedInTranscript([3], [{ line: 0, heading: "2026-11-02" }, { line: 2, heading: "Transcript" }])).toBe(true);
		expect(embeddedInTranscript([1], [])).toBe(false);
	});
});

describe("a transcription from the inbox that was cut off", () => {
	const NOTE = { path: "Courses/ML/2026-11-02.md" };
	const run = { path: "Phone/rec.m4a", note: NOTE.path, prior: "**[00:00]** an earlier recording" };

	it("starts again from what the note held before it, so the part it wrote is replaced and not repeated", () => {
		const current = `${run.prior}\n\n**[00:00]** the first minutes of the phone recording`;
		expect(priorForRun(run, "Phone/rec.m4a", NOTE, current)).toEqual({ prior: run.prior, resumed: true });
		// Cut off before it wrote anything: the same, nothing to say.
		expect(priorForRun(run, "Phone/rec.m4a", NOTE, run.prior)).toEqual({ prior: run.prior, resumed: false });
		expect(priorForRun({ ...run, prior: "" }, "Phone/rec.m4a", NOTE, "**[00:00]** part")).toEqual({ prior: "", resumed: true });
	});

	it("leaves the note's transcript alone for another file, another note, or when the text before the part was edited", () => {
		const current = `${run.prior}\n\n**[00:00]** part`;
		expect(priorForRun(null, "Phone/rec.m4a", NOTE, current)).toEqual({ prior: current, resumed: false });
		expect(priorForRun(run, "Phone/other.m4a", NOTE, current)).toEqual({ prior: current, resumed: false });
		expect(priorForRun(run, "Phone/rec.m4a", { path: "Courses/ML/2026-11-04.md" }, current)).toEqual({ prior: current, resumed: false });
		expect(priorForRun(run, "Phone/rec.m4a", { ...NOTE, parentHeading: "2026-11-02" }, current)).toEqual({ prior: current, resumed: false });
		// The student edited the transcript before the part: it is not known what to replace.
		expect(priorForRun(run, "Phone/rec.m4a", NOTE, "edited\n\n**[00:00]** part")).toEqual({ prior: "edited\n\n**[00:00]** part", resumed: false });
	});

	it("cuts out only the cut-off part when something was recorded into the note since: that recording's transcript is kept, and the part is not repeated", () => {
		// A live recording went into the note after the crash: its embed and transcript follow the part.
		const recorded = `${run.prior}\n\n**[00:00]** part\n\n![[ML 2026-11-03 1002.webm]]\n\n**[00:00]** live`;
		expect(priorForRun(run, "Phone/rec.m4a", NOTE, recorded)).toEqual({ prior: `${run.prior}\n\n![[ML 2026-11-03 1002.webm]]\n\n**[00:00]** live`, resumed: true });
		// Nothing was transcribed before the crash: the note is kept as it is.
		const nothing = `${run.prior}\n\n![[ML 2026-11-03 1002.webm]]\n\n**[00:00]** live`;
		expect(priorForRun(run, "Phone/rec.m4a", NOTE, nothing)).toEqual({ prior: nothing, resumed: false });
		// The note was empty before the cut-off run.
		expect(priorForRun({ ...run, prior: "" }, "Phone/rec.m4a", NOTE, "**[00:00]** part\n\n![[x.webm]]\n\nlive")).toEqual({ prior: "![[x.webm]]\n\nlive", resumed: true });
	});

	it("reads only a well-formed stored run", () => {
		expect(parseInboxRun(run)).toEqual(run);
		expect(parseInboxRun({ ...run, heading: "2026-11-02" })).toEqual({ ...run, heading: "2026-11-02" });
		expect(parseInboxRun({ ...run, heading: "" })).toEqual(run);
		for (const bad of [null, "x", 3, [], { ...run, path: "" }, { ...run, note: 2 }, { path: "a", note: "b" }]) expect(parseInboxRun(bad)).toBeNull();
	});
});
