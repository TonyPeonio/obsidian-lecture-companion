import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { audioLinkOfFrontmatter, choosePart, recordingParts } from "../src/core/play-target";
import { playNote, playTarget, recordingOf, startPlayback, type AudioPlayer } from "../src/play-api";

const TWO_PARTS = [
	"![[Bio 2026-10-01 1000.webm]]",
	"",
	"**[0:00]** Welcome.",
	"",
	"**[0:30]** ⭐ Important",
	"",
	"**[12:00]** Osmosis.",
	"",
	"**[50:00]** Break now.",
	"",
	"![[Bio 2026-10-01 1110.webm]]",
	"",
	"**[0:04]** Welcome back.",
	"",
	"**[12:01]** Diffusion.",
	"",
	"**[40:00]** ⚠ Not transcribed (40:00–end)",
].join("\n");

describe("which recording a time refers to", () => {
	it("reads the recordings of a Transcript section, each with the times below its embed", () => {
		expect(recordingParts(TWO_PARTS)).toEqual([
			{ audio: "Bio 2026-10-01 1000.webm", times: [0, 720, 3000] },
			{ audio: "Bio 2026-10-01 1110.webm", times: [4, 721, 2400] },
		]);
	});

	it("gives paragraphs above the first embed to the frontmatter recording, and none to slides or other embeds", () => {
		const section = "**[0:00]** Imported.\n\n![[slide.png]]\n\n**[5:00]** Still imported.";
		expect(recordingParts(section, "import.m4a")).toEqual([{ audio: "import.m4a", times: [0, 300] }]);
		expect(recordingParts(section)).toEqual([{ audio: null, times: [0, 300] }]);
		expect(recordingParts("", null)).toEqual([]);
	});

	it("starts a recording that was not kept where the time goes back without an embed", () => {
		const section = "![[a.webm]]\n\n**[0:00]** One.\n\n**[9:00]** Two.\n\n**[0:02]** Again from the start.";
		expect(recordingParts(section)).toEqual([
			{ audio: "a.webm", times: [0, 540] },
			{ audio: null, times: [2] },
		]);
	});

	it("reads the frontmatter audio value", () => {
		expect(audioLinkOfFrontmatter("[[rec.webm]]")).toBe("rec.webm");
		expect(audioLinkOfFrontmatter("[[att/rec.webm|the lecture]]")).toBe("att/rec.webm");
		expect(audioLinkOfFrontmatter("att/rec.mp3")).toBe("att/rec.mp3");
		expect(audioLinkOfFrontmatter("")).toBeNull();
		expect(audioLinkOfFrontmatter(["a"])).toBeNull();
		expect(audioLinkOfFrontmatter(undefined)).toBeNull();
	});

	it("picks the recording with a paragraph at exactly that second", () => {
		const parts = recordingParts(TWO_PARTS);
		const all = (): boolean => true;
		expect(choosePart(parts, 4, all)).toBe("Bio 2026-10-01 1110.webm");
		expect(choosePart(parts, 721, all)).toBe("Bio 2026-10-01 1110.webm");
		expect(choosePart(parts, 721.6, all)).toBe("Bio 2026-10-01 1110.webm");
		expect(choosePart(parts, 720, all)).toBe("Bio 2026-10-01 1000.webm");
		// A "not transcribed" line counts too (its time plays that stretch).
		expect(choosePart(parts, 2400, all)).toBe("Bio 2026-10-01 1110.webm");
	});

	it("else the first recording whose transcript reaches the time, else the longest", () => {
		const parts = recordingParts(TWO_PARTS);
		const all = (): boolean => true;
		expect(choosePart(parts, 100, all)).toBe("Bio 2026-10-01 1000.webm");
		// Part 1 reaches 50:00 + 90 s.
		expect(choosePart(parts, 3090, all)).toBe("Bio 2026-10-01 1000.webm");
		const later = recordingParts("![[a.webm]]\n\n**[0:00]** A.\n\n**[10:00]** A.\n\n![[b.webm]]\n\n**[0:00]** B.\n\n**[40:00]** B.");
		expect(choosePart(later, 20 * 60, all)).toBe("b.webm");
		expect(choosePart(later, 5 * 3600, all)).toBe("b.webm");
		expect(choosePart(later, -5, all)).toBe("a.webm");
		expect(choosePart(later, Number.NaN, all)).toBe("a.webm");
	});

	it("leaves out recordings whose file is gone and those that were not kept", () => {
		const parts = recordingParts(TWO_PARTS);
		// Changed in the round 3 review: 0:04 is a paragraph of the second recording only, whose file
		// is gone; playing the first recording at 0:04 would be another passage, so nothing plays.
		expect(choosePart(parts, 4, (l) => l !== "Bio 2026-10-01 1110.webm")).toBeNull();
		expect(choosePart(parts, 4, () => false)).toBeNull();
		expect(choosePart([{ audio: null, times: [4] }], 4, () => true)).toBeNull();
		// A recording that is still waiting for its transcript has no times: it plays only when nothing else does.
		expect(choosePart([{ audio: "x.webm", times: [] }], 50, () => true)).toBe("x.webm");
	});
});

// ----------------------------------------------------------------- the vault side

function tfile(path: string): TFile {
	const name = path.split("/").pop() ?? path;
	return Object.assign(new TFile(), { path, name, extension: name.split(".").pop() ?? "", stat: { mtime: 1 } });
}

interface FakeNote {
	md: string;
	audio?: string;
	embeds?: string[];
	links?: string[];
}

function appOf(notes: Record<string, FakeNote>, existing: string[]) {
	const files = new Map<string, TFile>();
	for (const p of [...Object.keys(notes), ...existing]) files.set(p, tfile(p));
	const byName = (link: string): TFile | null => [...files.values()].find((f) => f.path === link || f.name === link) ?? null;
	const app = {
		vault: {
			getAbstractFileByPath: (p: string) => files.get(p) ?? null,
			cachedRead: vi.fn(async (f: TFile) => notes[f.path]?.md ?? ""),
		},
		metadataCache: {
			getFileCache: (f: TFile) => {
				const n = notes[f.path];
				if (!n) return null;
				return { frontmatter: n.audio ? { audio: n.audio } : undefined, embeds: (n.embeds ?? []).map((link) => ({ link })), links: (n.links ?? []).map((link) => ({ link })) };
			},
			getFirstLinkpathDest: (link: string) => byName(link),
		},
	};
	// What TimestampLinks.audioFileOf does: frontmatter audio, else the first embedded audio file.
	const player: AudioPlayer & { played: [string, number][] } = {
		played: [],
		audioFileOf(path: string) {
			const n = notes[path];
			if (!n) return null;
			for (const l of [audioLinkOfFrontmatter(n.audio), ...(n.embeds ?? [])]) {
				const dest = l ? byName(l) : null;
				if (dest && /^(webm|wav|m4a|mp3)$/.test(dest.extension)) return dest;
			}
			return null;
		},
		async playFile(file: TFile, seconds: number) {
			this.played.push([file.path, seconds]);
			return true;
		},
	};
	return { app: app as never, player, files };
}

describe("hasRecording and play on the vault", () => {
	const notes: Record<string, FakeNote> = {
		"Courses/Bio/2026-10-01.md": { md: `## Transcript\n\n${TWO_PARTS}\n`, embeds: ["Bio 2026-10-01 1000.webm", "Bio 2026-10-01 1110.webm"] },
		"Courses/Bio/2026-10-08.md": { md: "## Transcript\n\n**[0:00]** Imported.\n", audio: "[[import.m4a]]" },
		"Courses/Bio/2026-10-15.md": { md: "## Transcript\n\n**[0:00]** Linked.\n", links: ["Bio/linked.mp3"] },
		"Courses/Bio/2026-10-22.md": { md: "## Transcript\n\n**[0:00]** No recording.\n", embeds: ["slides.pdf"], links: ["Courses/Bio/Bio"] },
		"Courses/Bio/2026-10-29.md": { md: "## Transcript\n\n![[gone.webm]]\n\n**[0:00]** Gone.\n", embeds: ["gone.webm"] },
	};
	const existing = ["Bio 2026-10-01 1000.webm", "Bio 2026-10-01 1110.webm", "import.m4a", "Bio/linked.mp3", "slides.pdf"];

	it("hasRecording reads the metadata cache only: frontmatter, embeds, links", () => {
		const { app, player } = appOf(notes, existing);
		expect(recordingOf(app, player, "Courses/Bio/2026-10-01.md")?.path).toBe("Bio 2026-10-01 1000.webm");
		expect(recordingOf(app, player, "Courses/Bio/2026-10-08.md")?.path).toBe("import.m4a");
		expect(recordingOf(app, player, "Courses/Bio/2026-10-15.md")?.path).toBe("Bio/linked.mp3");
		expect(recordingOf(app, player, "Courses/Bio/2026-10-22.md")).toBeNull();
		expect(recordingOf(app, player, "Courses/Bio/2026-10-29.md")).toBeNull();
		expect(recordingOf(app, player, "Courses/Bio/missing.md")).toBeNull();
		expect(recordingOf(app, player, "Bio 2026-10-01 1000.webm")).toBeNull(); // not a note
		expect(recordingOf(app, player, "")).toBeNull();
		expect((app as unknown as { vault: { cachedRead: ReturnType<typeof vi.fn> } }).vault.cachedRead).not.toHaveBeenCalled();
		const throwing = { ...player, audioFileOf: () => { throw new Error("boom"); } };
		expect(recordingOf(app, throwing, "Courses/Bio/2026-10-01.md")).toBeNull();
	});

	it("play opens the part the time is in, at that time", async () => {
		const { app, player } = appOf(notes, existing);
		expect(await playNote(app, player, "Courses/Bio/2026-10-01.md", 721)).toBe(true);
		expect(await playNote(app, player, "Courses/Bio/2026-10-01.md", 720)).toBe(true);
		expect(await playNote(app, player, "Courses/Bio/2026-10-08.md", 3)).toBe(true);
		expect(await playNote(app, player, "Courses/Bio/2026-10-15.md", Number.NaN)).toBe(true);
		expect(player.played).toEqual([
			["Bio 2026-10-01 1110.webm", 721],
			["Bio 2026-10-01 1000.webm", 720],
			["import.m4a", 3],
			["Bio/linked.mp3", 0],
		]);
		expect((await playTarget(app, player, "Courses/Bio/2026-10-01.md", 4))?.path).toBe("Bio 2026-10-01 1110.webm");
	});

	it("play resolves false, never rejects, with no recording, a file that is gone, a failing player or none", async () => {
		const { app, player } = appOf(notes, existing);
		expect(await playNote(app, player, "Courses/Bio/2026-10-22.md", 0)).toBe(false);
		expect(await playNote(app, player, "Courses/Bio/2026-10-29.md", 0)).toBe(false);
		expect(await playNote(app, player, "Courses/Bio/missing.md", 0)).toBe(false);
		expect(await playNote(app, undefined, "Courses/Bio/2026-10-01.md", 0)).toBe(false);
		expect(player.played).toEqual([]);
		const refusing = { ...player, playFile: () => Promise.reject(new Error("NotAllowedError")) };
		expect(await playNote(app, refusing, "Courses/Bio/2026-10-01.md", 0)).toBe(false);
		const declining = { ...player, playFile: () => Promise.resolve(false) };
		expect(await playNote(app, declining, "Courses/Bio/2026-10-01.md", 0)).toBe(false);
	});
});

// ------------------------------------------------------------- starting the audio element

class FakeAudio {
	readyState = 0;
	duration = Number.NaN;
	currentTime = 0;
	playing = false;
	private listeners = new Map<string, Set<() => void>>();
	playResult: () => Promise<void> = () => Promise.resolve();
	addEventListener(name: string, cb: () => void): void {
		if (!this.listeners.has(name)) this.listeners.set(name, new Set());
		this.listeners.get(name)?.add(cb);
	}
	removeEventListener(name: string, cb: () => void): void {
		this.listeners.get(name)?.delete(cb);
	}
	fire(name: string): void {
		for (const cb of [...(this.listeners.get(name) ?? [])]) cb();
	}
	count(name: string): number {
		return this.listeners.get(name)?.size ?? 0;
	}
	play(): Promise<void> {
		return this.playResult().then(() => {
			this.playing = true;
		});
	}
}

describe("starting the recording at a time", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms), clearTimeout: (id: number) => clearTimeout(id) });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("waits for the metadata, cuts the time to the recording and plays", async () => {
		const audio = new FakeAudio();
		const started = startPlayback(audio as never, 9999);
		audio.readyState = 1;
		audio.duration = 120;
		audio.fire("loadedmetadata");
		expect(await started).toBe(true);
		expect(audio.currentTime).toBe(120);
		expect(audio.playing).toBe(true);
		expect(audio.count("loadedmetadata") + audio.count("error")).toBe(0);
		expect(await startPlayback(audio as never, -4)).toBe(true);
		expect(audio.currentTime).toBe(0);
		expect(await startPlayback(audio as never, 33.5)).toBe(true);
		expect(audio.currentTime).toBe(33.5);
	});

	it("works out the length of a recording that has none yet (WebM from MediaRecorder)", async () => {
		const audio = new FakeAudio();
		audio.readyState = 1;
		const started = startPlayback(audio as never, 50);
		expect(audio.currentTime).toBe(1e101);
		audio.duration = 40;
		audio.fire("durationchange");
		expect(await started).toBe(true);
		expect(audio.currentTime).toBe(40);
	});

	it("gives up after a bounded wait when the recording does not load, or cannot be read", async () => {
		const audio = new FakeAudio();
		const started = startPlayback(audio as never, 10, 3000);
		await vi.advanceTimersByTimeAsync(3000);
		expect(await started).toBe(false);
		expect(audio.playing).toBe(false);
		const broken = new FakeAudio();
		const failed = startPlayback(broken as never, 10);
		broken.fire("error");
		expect(await failed).toBe(false);
	});

	it("is false when play() is refused (autoplay) or does not start in time", async () => {
		const audio = new FakeAudio();
		audio.readyState = 1;
		audio.duration = 60;
		audio.playResult = () => Promise.reject(new Error("NotAllowedError"));
		expect(await startPlayback(audio as never, 5)).toBe(false);
		audio.playResult = () => new Promise(() => undefined);
		const hanging = startPlayback(audio as never, 5, 2000);
		await vi.advanceTimersByTimeAsync(2000);
		expect(await hanging).toBe(false);
	});
});

// 0.8.0 (round 3) on 0.7.0: a note typed while recording is the student's, not a paragraph of the recording.
describe("which recording a time plays, beside typed notes", () => {
	it("does not count the time of a typed note as a paragraph of its recording", () => {
		const section = ["![[Bio 2026-10-01 1000.webm]]", "", "**[0:00]** Welcome.", "", "**[12:00]** Osmosis.", "", "**[12:30]** ✏ ask about osmosis", "", "![[Bio 2026-10-01 1110.webm]]", "", "**[0:04]** Welcome back.", "", "**[12:30]** Diffusion."].join("\n");
		expect(recordingParts(section)).toEqual([
			{ audio: "Bio 2026-10-01 1000.webm", times: [0, 720] },
			{ audio: "Bio 2026-10-01 1110.webm", times: [4, 750] },
		]);
		// 12:30 is a paragraph of the second recording only; the typed note at 12:30 under the first does not take it.
		expect(choosePart(recordingParts(section), 750, () => true)).toBe("Bio 2026-10-01 1110.webm");
	});
});
