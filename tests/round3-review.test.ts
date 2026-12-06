// 0.8.0 (round 3) review fixes: which recording a time plays in a note recorded in parts, a time
// whose recording is gone, the search cache during a change, play() that starts late or not at
// all, and the panel's own files counted as recording for activity().

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { createApi, type LectureIndex, type LectureInfo } from "../src/api";
import type LectureCompanionPlugin from "../src/main";
import { ActivityFeed, FileReads, readActivity } from "../src/core/lc-activity";
import { choosePart, partsOfLines, recordingParts } from "../src/core/play-target";
import { saidParagraphs, searchNotes } from "../src/core/said";
import { PLAY_WAIT_MS, partOption, playNote, startOrPutAway, startPlayback, type AudioPlayer } from "../src/play-api";
import { TimestampLinks } from "../src/timestamps";
import { TranscriptSearch } from "../src/said-index";

const all = (): boolean => true;

/** A lecture recorded in two parts: both parts' times start at 0:00, and both have a paragraph at 12:00. */
const PARTS_AT_ZERO = [
	"![[a.webm]]",
	"",
	"**[0:00]** Welcome to part one.",
	"",
	"**[12:00]** Osmosis moves water.",
	"",
	"![[b.webm]]",
	"",
	"**[0:00]** Welcome back, this is part two.",
	"",
	"**[12:00]** Diffusion moves particles.",
].join("\n");

/** Part one kept, part two recorded with "Keep the audio" off: no embed, its times start again. */
const SECOND_NOT_KEPT = ["![[a.webm]]", "", "**[0:00]** Part one.", "", "**[50:00]** Part one ends.", "", "**[0:02]** Part two starts.", "", "**[12:34]** Part two goes on."].join("\n");

function tfile(path: string): TFile {
	const name = path.split("/").pop() ?? path;
	return Object.assign(new TFile(), { path, name, extension: name.split(".").pop() ?? "", stat: { mtime: 1 } });
}

/** The API over a vault in memory: one note with `section` as its transcript, and the audio files that exist. */
function apiOver(section: string, existing: string[]) {
	const NOTE = "Courses/Bio/2026-10-01.md";
	const files = new Map([NOTE, ...existing].map((p) => [p, tfile(p)]));
	const md = `## Transcript\n\n${section}\n`;
	const embeds = [...section.matchAll(/!\[\[([^\]]+)\]\]/g)].map((m) => ({ link: m[1] ?? "" }));
	const plugin = {
		app: {
			vault: {
				getAbstractFileByPath: (p: string) => files.get(p) ?? null,
				cachedRead: async () => md,
				on: () => ({}),
			},
			metadataCache: {
				getFileCache: () => ({ embeds }),
				getFirstLinkpathDest: (link: string) => files.get(link) ?? null,
			},
		},
		registerEvent: vi.fn(),
		settings: { ollamaUrl: "http://localhost:11434", ollamaModel: "m" },
	} as unknown as LectureCompanionPlugin;
	const infos: LectureInfo[] = [{ path: NOTE, course: "Bio", date: "2026-10-01", kind: "lecture", sentence: null }];
	const index = { list: () => infos } as unknown as LectureIndex;
	const played: [string, number][] = [];
	const player: AudioPlayer = {
		audioFileOf: () => {
			for (const e of embeds) {
				const f = files.get(e.link);
				if (f) return f;
			}
			return null;
		},
		playFile: async (file, seconds) => {
			played.push([file.path, seconds]);
			return true;
		},
	};
	return { api: createApi(plugin, index, { player }), plugin, player, played, NOTE };
}

describe("a note recorded in parts: a search hit names its part, and play() takes it", () => {
	beforeEach(() => vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms) }));
	afterEach(() => vi.unstubAllGlobals());

	it("gives each paragraph of a note with several recordings its part, and none in a note with one", () => {
		expect(saidParagraphs(PARTS_AT_ZERO).map((p) => [p.start, p.part])).toEqual([
			[0, 0],
			[720, 0],
			[0, 1],
			[720, 1],
		]);
		const single = saidParagraphs("![[a.webm]]\n\n**[0:00]** One.\n\n**[0:30]** Two.");
		expect(single.map((p) => "part" in p)).toEqual([false, false]);
		// A recording that was not kept is a part too, as play() counts them.
		expect(saidParagraphs(SECOND_NOT_KEPT).map((p) => p.part)).toEqual([0, 0, 1, 1]);
		// A typed note does not start a part, and its line has none.
		const typed = "![[a.webm]]\n\n**[0:00]** One.\n\n**[5:00]** ✏ my own note\n\n![[b.webm]]\n\n**[0:00]** Two.";
		const lines = partsOfLines(typed);
		expect([...(lines?.entries() ?? [])]).toEqual([
			[2, 0],
			[8, 1],
		]);
		expect(partsOfLines("![[a.webm]]\n\n**[0:00]** One.")).toBeNull();
	});

	it("hands the part on in a search hit, only for a note with several recordings", () => {
		const hits = searchNotes([{ path: "a.md", course: "Bio", date: "2026-10-01", paragraphs: saidParagraphs(PARTS_AT_ZERO) }], "welcome");
		expect(hits.map((h) => [h.start, h.part])).toEqual([
			[0, 0],
			[0, 1],
		]);
	});

	it("plays the part a hit names, also at a second that the other part has a paragraph at too", () => {
		const parts = recordingParts(PARTS_AT_ZERO);
		// By time alone the first part wins (the rule for a time cited without a part).
		expect(choosePart(parts, 0, all)).toBe("a.webm");
		expect(choosePart(parts, 720, all)).toBe("a.webm");
		expect(choosePart(parts, 0, all, 1)).toBe("b.webm");
		expect(choosePart(parts, 720, all, 1)).toBe("b.webm");
		expect(choosePart(parts, 720, all, 0)).toBe("a.webm");
		// The named part's file is gone: nothing plays, not the other part.
		expect(choosePart(parts, 0, (l) => l !== "b.webm", 1)).toBeNull();
		// A part the note does not have (edited since), or no whole number: the time decides.
		expect(choosePart(parts, 720, all, 7)).toBe("a.webm");
		expect(choosePart(parts, 720, all, -1)).toBe("a.webm");
		expect(choosePart(parts, 720, all, 0.5)).toBe("a.webm");
	});

	it("through the API: search() gives the part, play(path, start, { part }) plays that recording", async () => {
		const { api, played, NOTE } = apiOver(PARTS_AT_ZERO, ["a.webm", "b.webm"]);
		const hits = (await api.search?.("welcome back")) ?? [];
		expect(hits.map((h) => [h.start, h.part])).toEqual([[0, 1]]);
		const hit = hits[0];
		expect(await api.play?.(NOTE, hit?.start ?? -1, { part: hit?.part })).toBe(true);
		// Without the part (an older caller), the first part, as before.
		expect(await api.play?.(NOTE, 0)).toBe(true);
		expect(played).toEqual([
			["b.webm", 0],
			["a.webm", 0],
		]);
	});

	it("reads the part option only as a whole number from 0", () => {
		expect(partOption({ part: 2 })).toBe(2);
		expect(partOption({ part: 0 })).toBe(0);
		expect(partOption({ part: -1 })).toBeUndefined();
		expect(partOption({ part: 1.5 })).toBeUndefined();
		expect(partOption({ part: "1" })).toBeUndefined();
		expect(partOption({})).toBeUndefined();
		expect(partOption(undefined)).toBeUndefined();
		expect(partOption(3)).toBeUndefined();
	});
});

describe("a time of a recording that was not kept, or whose file is gone, plays nothing", () => {
	beforeEach(() => vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms) }));
	afterEach(() => vi.unstubAllGlobals());

	it("does not play another recording at the time of a part without audio", () => {
		const parts = recordingParts(SECOND_NOT_KEPT);
		// 12:34 and 0:02 are part two's, which was not kept; part one reaches 12:34 but is another passage.
		expect(choosePart(parts, 754, all)).toBeNull();
		expect(choosePart(parts, 2, all)).toBeNull();
		// Part one's own times still play.
		expect(choosePart(parts, 0, all)).toBe("a.webm");
		expect(choosePart(parts, 3000, all)).toBe("a.webm");
	});

	it("does not play the other part when the time's recording file was deleted", () => {
		const parts = recordingParts(PARTS_AT_ZERO.replace("**[12:00]** Osmosis", "**[11:00]** Osmosis"));
		const aGone = (l: string): boolean => l !== "a.webm";
		// 11:00 is part one's only; its file is gone.
		expect(choosePart(parts, 660, aGone)).toBeNull();
		// A time no paragraph has, within part one's transcript: part one's too.
		expect(choosePart(parts, 100, aGone)).toBeNull();
		// Part two's own times still play.
		expect(choosePart(parts, 720, aGone)).toBe("b.webm");
		// The part named by a search hit, gone: nothing.
		expect(choosePart(parts, 0, aGone, 0)).toBeNull();
	});

	it("play() resolves false for such a time and plays nothing, and still plays the kept part", async () => {
		const { plugin, player, played, NOTE } = apiOver(SECOND_NOT_KEPT, ["a.webm"]);
		expect(await playNote(plugin.app, player, NOTE, 754)).toBe(false);
		expect(played).toEqual([]);
		expect(await playNote(plugin.app, player, NOTE, 3000)).toBe(true);
		expect(played).toEqual([["a.webm", 3000]]);
	});

	it("does not give the paragraphs above the first embed to that embed's recording (part one not kept, part two kept)", async () => {
		const section = "**[0:00]** A.\n\n**[12:34]** Part one, not kept.\n\n![[b.webm]]\n\n**[0:00]** B.\n\n**[12:00]** Later.";
		expect(choosePart(recordingParts(section, null), 754, all)).toBeNull();
		const { plugin, player, played, NOTE } = apiOver(section, ["b.webm"]);
		expect(await playNote(plugin.app, player, NOTE, 754)).toBe(false);
		expect(await playNote(plugin.app, player, NOTE, 754, undefined, 0)).toBe(false);
		expect(played).toEqual([]);
		// Part two's own times still play.
		expect(await playNote(plugin.app, player, NOTE, 720)).toBe(true);
		expect(played).toEqual([["b.webm", 720]]);
	});

	it("still plays a recording the note only links to, when the transcript embeds none", async () => {
		const { plugin, player, played, NOTE } = apiOver("**[0:00]** Intro.\n\n**[12:34]** Osmosis.", ["c.webm"]);
		(plugin.app.metadataCache as unknown as { getFileCache: () => unknown }).getFileCache = () => ({ embeds: [], links: [{ link: "c.webm" }] });
		expect(await playNote(plugin.app, player, NOTE, 754)).toBe(true);
		expect(played).toEqual([["c.webm", 754]]);
	});
});

describe("the search cache while a note changes during its read", () => {
	beforeEach(() => vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms) }));
	afterEach(() => vi.unstubAllGlobals());

	it("does not keep the old paragraphs under the time of a change made while they were read", async () => {
		const path = "Courses/Bio/2026-10-01.md";
		// Obsidian updates a TFile's stat in place when the file changes.
		const file = Object.assign(new TFile(), { path, name: "2026-10-01.md", extension: "md", stat: { mtime: 1 } });
		let md = "## Transcript\n\n**[0:05]** Osmosis moves water.\n";
		let changeDuringRead = true;
		const app = {
			vault: {
				getAbstractFileByPath: (p: string) => (p === path ? file : null),
				cachedRead: async () => {
					const read = md;
					if (changeDuringRead) {
						// The live recording writes the next minute while the read is under way.
						changeDuringRead = false;
						md = "## Transcript\n\n**[0:05]** Osmosis moves water.\n\n**[1:00]** Diffusion as well.\n";
						file.stat.mtime = 2;
					}
					return read;
				},
			},
		};
		const search = new TranscriptSearch(app as never, () => [{ path, course: "Bio", date: "2026-10-01", kind: "lecture", sentence: null }]);
		expect((await search.search("osmosis")).length).toBe(1);
		expect((await search.search("diffusion")).map((h) => h.start)).toEqual([60]);
	});
});

// ------------------------------------------------------------- the floating player

/** An audio element whose `play()` starts only when `begin()` is called; `pause()` cancels a pending `play()` when `cancels`. */
class SlowAudio {
	readyState = 1;
	duration = 60;
	currentTime = 0;
	playing = false;
	pauses = 0;
	private epoch = 0;
	private start?: () => void;
	constructor(private cancels: boolean) {}
	addEventListener(): void {}
	removeEventListener(): void {}
	play(): Promise<void> {
		const epoch = this.epoch;
		return new Promise<void>((resolve, reject) => {
			this.start = () => {
				if (this.cancels && epoch !== this.epoch) {
					reject(new Error("AbortError"));
					return;
				}
				this.playing = true;
				resolve();
			};
		});
	}
	pause(): void {
		this.pauses++;
		this.playing = false;
		this.epoch++;
	}
	begin(): void {
		this.start?.();
	}
}

describe("play() that starts too late, or not at all", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms), clearTimeout: (id: number) => clearTimeout(id) });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("does not let the recording start after it said it did not play", async () => {
		for (const cancels of [true, false]) {
			const audio = new SlowAudio(cancels);
			const started = startPlayback(audio as never, 5, 2000);
			await vi.advanceTimersByTimeAsync(2000);
			expect(await started).toBe(false);
			// The slow disk delivers a moment later.
			audio.begin();
			await vi.advanceTimersByTimeAsync(0);
			expect(audio.playing).toBe(false);
			expect(audio.pauses).toBeGreaterThan(0);
		}
	});

	it("puts the floating player away when it did not play, and leaves it when it did", async () => {
		const putAway = vi.fn();
		const never = { readyState: 0, duration: Number.NaN, currentTime: 0, play: () => Promise.resolve(), pause: () => undefined, addEventListener: () => undefined, removeEventListener: () => undefined };
		const failed = startOrPutAway(never as never, 3, putAway, 1000);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await failed).toBe(false);
		expect(putAway).toHaveBeenCalledTimes(1);
		const fine = { ...never, readyState: 1, duration: 60 };
		expect(await startOrPutAway(fine as never, 3, putAway, 1000)).toBe(true);
		expect(putAway).toHaveBeenCalledTimes(1);
		// A call that a newer play took over leaves the player alone.
		const overtaken = startOrPutAway(never as never, 3, putAway, 1000, () => false);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await overtaken).toBe(false);
		expect(putAway).toHaveBeenCalledTimes(1);
		// Putting it away cannot turn the false into a rejection.
		const throwing = startOrPutAway(never as never, 3, () => {
			throw new Error("no DOM");
		}, 1000);
		await vi.advanceTimersByTimeAsync(1000);
		await expect(throwing).resolves.toBe(false);
	});
});

/**
 * The floating player's one audio element, as Chromium treats it: a new `src` or `pause()` rejects
 * every pending `play()` (AbortError); `begin()` is the slow disk delivering, which resolves them all.
 */
class SharedAudio {
	readyState = 1;
	duration = 60;
	currentTime = 0;
	playing = false;
	pauses = 0;
	private source = "";
	private pending: { resolve: () => void; reject: (e: Error) => void }[] = [];
	get src(): string {
		return this.source;
	}
	set src(v: string) {
		if (v !== this.source) this.abort();
		this.source = v;
	}
	addEventListener(): void {}
	removeEventListener(): void {}
	play(): Promise<void> {
		return new Promise<void>((resolve, reject) => this.pending.push({ resolve, reject }));
	}
	pause(): void {
		this.pauses++;
		this.playing = false;
		this.abort();
	}
	begin(): void {
		this.playing = true;
		for (const p of this.pending.splice(0)) p.resolve();
	}
	private abort(): void {
		for (const p of this.pending.splice(0)) p.reject(new Error("AbortError"));
	}
}

/** Just enough of Obsidian's DOM for `TimestampLinks`'s floating player. */
class FakeEl {
	classes = new Set<string>();
	constructor(private audio: SharedAudio) {}
	createDiv(): FakeEl {
		return new FakeEl(this.audio);
	}
	createEl(tag: string): FakeEl | SharedAudio {
		return tag === "audio" ? this.audio : new FakeEl(this.audio);
	}
	addEventListener(): void {}
	addClass(c: string): void {
		this.classes.add(c);
	}
	removeClass(c: string): void {
		this.classes.delete(c);
	}
	setText(): void {}
	remove(): void {}
}

describe("two plays at once in the floating player: the one that gives up leaves the newer one alone", () => {
	let audio: SharedAudio;
	let body: FakeEl;
	let links: TimestampLinks;
	const wrap = (): FakeEl => (body as unknown as { last: FakeEl }).last;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms), clearTimeout: (id: number) => clearTimeout(id) });
		audio = new SharedAudio();
		body = new FakeEl(audio);
		const createDiv = body.createDiv.bind(body);
		body.createDiv = () => ((body as unknown as { last: FakeEl }).last = createDiv());
		vi.stubGlobal("activeDocument", { body });
		const plugin = { app: { vault: { getResourcePath: (f: TFile) => `app://local/${f.path}?1` } } };
		links = new TimestampLinks(plugin as unknown as LectureCompanionPlugin);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("a play of another file takes over while the first one's play() is pending", async () => {
		const first = links.playFile(tfile("a.webm"), 10);
		await vi.advanceTimersByTimeAsync(100);
		// The new src calls off the first play().
		const second = links.playFile(tfile("b.webm"), 20);
		await vi.advanceTimersByTimeAsync(0);
		expect(await first).toBe(false);
		expect(audio.pauses).toBe(0);
		expect(wrap().classes.has("is-hidden")).toBe(false);
		audio.begin();
		expect(await second).toBe(true);
		expect(audio.playing).toBe(true);
		expect(audio.src).toBe("app://local/b.webm?1");
		expect(wrap().classes.has("is-hidden")).toBe(false);
	});

	it("a play of the same file takes over, and the first one's wait runs out", async () => {
		const first = links.playFile(tfile("a.webm"), 10);
		await vi.advanceTimersByTimeAsync(1000);
		const second = links.playFile(tfile("a.webm"), 20);
		// The first call's 5 seconds end while both play() calls wait on the disk.
		await vi.advanceTimersByTimeAsync(PLAY_WAIT_MS - 1000);
		expect(await first).toBe(false);
		expect(audio.pauses).toBe(0);
		expect(wrap().classes.has("is-hidden")).toBe(false);
		audio.begin();
		expect(await second).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(audio.playing).toBe(true);
		expect(audio.currentTime).toBe(20);
		expect(wrap().classes.has("is-hidden")).toBe(false);
	});

	it("a play that gives up while it still owns the player pauses and hides it, as before", async () => {
		const only = links.playFile(tfile("a.webm"), 10);
		await vi.advanceTimersByTimeAsync(PLAY_WAIT_MS);
		expect(await only).toBe(false);
		expect(audio.pauses).toBeGreaterThan(0);
		expect(wrap().classes.has("is-hidden")).toBe(true);
	});

	it("an overtaken call does not seek the player once its recording has loaded", async () => {
		const listeners = new Map<string, () => void>();
		const loading = {
			readyState: 0,
			duration: 60,
			currentTime: 0,
			play: vi.fn(() => Promise.resolve()),
			pause: vi.fn(),
			addEventListener: (e: string, f: () => void) => listeners.set(e, f),
			removeEventListener: (e: string) => listeners.delete(e),
		};
		let owner = true;
		const started = startPlayback(loading as never, 30, 1000, () => owner);
		owner = false;
		// The metadata that arrives is that of the newer call's recording.
		listeners.get("loadedmetadata")?.();
		expect(await started).toBe(false);
		expect(loading.currentTime).toBe(0);
		expect(loading.play).not.toHaveBeenCalled();
		expect(loading.pause).not.toHaveBeenCalled();
	});
});

// ------------------------------------------------------------- activity() and the panel's files

describe("a link or audio file from the panel counts as recording from the click (FileReads)", () => {
	function feedWith() {
		const session = { isLive: false };
		const told: boolean[] = [];
		const holder: { feed?: ActivityFeed } = {};
		const reads = new FileReads(() => holder.feed?.changed());
		const feed = new ActivityFeed(() => readActivity(session, undefined, reads.active));
		holder.feed = feed;
		feed.subscribe(() => told.push(feed.current().recording));
		return { session, reads, feed, told };
	}

	it("is recording through the download and the decoding, before the session is live, and told once on and once off", async () => {
		const { session, reads, feed, told } = feedWith();
		let downloaded!: () => void;
		const run = reads.during(async () => {
			await new Promise<void>((resolve) => (downloaded = resolve));
			// transcribeAudio: the session is live, then done.
			session.isLive = true;
			feed.changed();
			session.isLive = false;
			feed.changed();
			return "note";
		});
		expect(reads.active).toBe(true);
		expect(feed.current().recording).toBe(true);
		downloaded();
		expect(await run).toBe("note");
		expect(reads.active).toBe(false);
		expect(feed.current().recording).toBe(false);
		expect(told).toEqual([true, false]);
	});

	it("ends also when the download fails, counts two at once as one, and survives a throwing callback", async () => {
		const { reads, feed, told } = feedWith();
		await expect(reads.during(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
		expect(feed.current().recording).toBe(false);
		let first!: () => void;
		const a = reads.during(() => new Promise<void>((resolve) => (first = resolve)));
		const b = reads.during(async () => undefined);
		await b;
		expect(feed.current().recording).toBe(true);
		first();
		await a;
		expect(feed.current().recording).toBe(false);
		expect(told).toEqual([true, false, true, false]);
		const loud = new FileReads(() => {
			throw new Error("subscriber broke");
		});
		await expect(loud.during(async () => 1)).resolves.toBe(1);
	});
});
