import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TFile } from "obsidian";
import { createApi, type LectureIndex, type LectureInfo } from "../src/api";
import type LectureCompanionPlugin from "../src/main";
import type { AudioPlayer } from "../src/play-api";
import { captureBegins, captureRunning } from "../src/core/play-target";
import { saidParagraphs } from "../src/core/said";

function tfile(path: string): TFile {
	const name = path.split("/").pop() ?? path;
	return Object.assign(new TFile(), { path, name, extension: name.split(".").pop() ?? "", stat: { mtime: 1 } });
}

const NOTE = "Courses/Bio/2026-10-01.md";
const MD = "## Transcript\n\n![[Bio 2026-10-01 1000.webm]]\n\n**[0:00]** Welcome.\n\n**[0:02]** Gradient descent takes small steps downhill.\n";

function setUp() {
	const files = new Map([NOTE, "Bio 2026-10-01 1000.webm"].map((p) => [p, tfile(p)]));
	const events: string[] = [];
	const plugin = {
		app: {
			vault: {
				getAbstractFileByPath: (p: string) => files.get(p) ?? null,
				cachedRead: async () => MD,
				on: (name: string) => {
					events.push(name);
					return {};
				},
			},
			metadataCache: {
				getFileCache: () => ({ embeds: [{ link: "Bio 2026-10-01 1000.webm" }] }),
				getFirstLinkpathDest: (link: string) => files.get(link) ?? null,
			},
		},
		registerEvent: vi.fn(),
		settings: { ollamaUrl: "http://localhost:11434", ollamaModel: "m" },
	} as unknown as LectureCompanionPlugin;
	const infos: LectureInfo[] = [{ path: NOTE, course: "Bio", date: "2026-10-01", kind: "lecture", sentence: null }];
	const index = { list: (course?: string) => infos.filter((i) => !course || i.course === course) } as unknown as LectureIndex;
	const played: [string, number][] = [];
	const player: AudioPlayer = {
		audioFileOf: () => files.get("Bio 2026-10-01 1000.webm") ?? null,
		playFile: async (file, seconds) => {
			played.push([file.path, seconds]);
			return true;
		},
	};
	return { plugin, index, player, played, events };
}

describe("the public API: hasRecording, play, search", () => {
	beforeEach(() => vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms) }));
	afterEach(() => vi.unstubAllGlobals());

	it("offers the three methods, so a caller that feature-detects finds them", () => {
		const { plugin, index, player } = setUp();
		const api = createApi(plugin, index, { player });
		expect(api.version).toBe(1);
		expect(typeof api.hasRecording).toBe("function");
		expect(typeof api.play).toBe("function");
		expect(typeof api.search).toBe("function");
	});

	it("says whether a note has a recording, and plays it from a time", async () => {
		const { plugin, index, player, played } = setUp();
		const api = createApi(plugin, index, { player });
		expect(api.hasRecording?.(NOTE)).toBe(true);
		expect(api.hasRecording?.("Courses/Bio/none.md")).toBe(false);
		expect(api.hasRecording?.(undefined as unknown as string)).toBe(false);
		expect(await api.play?.(NOTE, 2)).toBe(true);
		expect(await api.play?.("Courses/Bio/none.md", 2)).toBe(false);
		expect(played).toEqual([["Bio 2026-10-01 1000.webm", 2]]);
	});

	it("without a player, has no recording and plays nothing", async () => {
		const { plugin, index } = setUp();
		const api = createApi(plugin, index);
		expect(api.hasRecording?.(NOTE)).toBe(false);
		expect(await api.play?.(NOTE, 2)).toBe(false);
	});

	it("searches the transcripts and keeps its cache up to date through vault events", async () => {
		const { plugin, index, player, events } = setUp();
		const api = createApi(plugin, index, { player });
		expect(events.sort()).toEqual(["delete", "modify", "rename"]);
		expect(await api.search?.("gradient DESCENT")).toEqual([
			{ path: NOTE, course: "Bio", date: "2026-10-01", start: 2, text: "Gradient descent takes small steps downhill.", score: 4 },
		]);
		expect(await api.search?.("gradient", { course: "Chem" })).toEqual([]);
		expect(await api.search?.("")).toEqual([]);
	});
});

// 0.8.0 (round 3), fitted to 0.7.0: play() beside a recording, and search() beside typed notes.
describe("the public API beside a recording and typed notes", () => {
	beforeEach(() => vi.stubGlobal("window", { setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms) }));
	afterEach(() => vi.unstubAllGlobals());

	it("play() plays nothing while a recording captures sound, and plays again once it has ended", async () => {
		const { plugin, index, player, played } = setUp();
		let status = "recording";
		const api = createApi(plugin, index, { player, capturing: () => captureRunning(status) });
		expect(await api.play?.(NOTE, 2)).toBe(false);
		status = "paused";
		expect(await api.play?.(NOTE, 2)).toBe(false);
		// The note still has its recording: a time stays clickable, the click is refused for now.
		expect(api.hasRecording?.(NOTE)).toBe(true);
		expect(played).toEqual([]);
		// A file being transcribed (one from the recording inbox too) captures nothing.
		status = "transcribing";
		expect(await api.play?.(NOTE, 2)).toBe(true);
		status = "done";
		expect(await api.play?.(NOTE, 3)).toBe(true);
		expect(played).toEqual([
			["Bio 2026-10-01 1000.webm", 2],
			["Bio 2026-10-01 1000.webm", 3],
		]);
	});

	it("play() stops the player again when a recording began while the file was loading", async () => {
		const { plugin, index, player, played } = setUp();
		let status = "idle";
		let paused = 0;
		const loading: AudioPlayer = {
			audioFileOf: player.audioFileOf,
			playFile: async (file, seconds) => {
				// Record is pressed while the recording loads.
				status = "recording";
				return player.playFile(file, seconds);
			},
			pause: () => void paused++,
		};
		const api = createApi(plugin, index, { player: loading, capturing: () => captureRunning(status) });
		expect(await api.play?.(NOTE, 2)).toBe(false);
		expect(played).toEqual([["Bio 2026-10-01 1000.webm", 2]]);
		expect(paused).toBe(1);
	});

	it("play() never rejects, also when asking whether a recording runs throws", async () => {
		const { plugin, index, player, played } = setUp();
		const api = createApi(plugin, index, {
			player,
			capturing: () => {
				throw new Error("no session");
			},
		});
		await expect(api.play?.(NOTE, 2)).resolves.toBe(false);
		expect(played).toEqual([]);
	});

	it("which statuses capture sound, and when the floating player is paused", () => {
		expect(["recording", "paused"].map(captureRunning)).toEqual([true, true]);
		expect(["idle", "starting", "transcribing", "finishing", "matching", "summarizing", "done", "error"].some(captureRunning)).toBe(false);
		// Record, and Resume after Pause: something playing would be recorded.
		expect(captureBegins("starting", "recording")).toBe(true);
		expect(captureBegins("paused", "recording")).toBe(true);
		// Not at every change while it records (a progress tick), not at Pause or Stop, not for a file.
		expect(captureBegins("recording", "recording")).toBe(false);
		expect(captureBegins("recording", "paused")).toBe(false);
		expect(captureBegins("recording", "finishing")).toBe(false);
		expect(captureBegins("starting", "transcribing")).toBe(false);
	});

	it("search() finds what was said, never a note the student typed (as transcript() leaves them out)", async () => {
		const section = [
			"![[Bio 2026-10-01 1000.webm]]",
			"",
			"**[0:00]** Welcome.",
			"",
			"**[0:02]** Gradient descent takes small steps downhill.",
			"",
			"**[0:05]** ✏ gradient descent is on the exam",
			"",
			"**[0:06]** ⭐ Important",
		].join("\n");
		expect(saidParagraphs(section).map((p) => [p.start, p.text])).toEqual([
			[0, "Welcome."],
			[2, "Gradient descent takes small steps downhill."],
		]);
		const { plugin, index, player } = setUp();
		(plugin.app.vault as unknown as { cachedRead: () => Promise<string> }).cachedRead = async () => `## Transcript\n\n${section}`;
		const api = createApi(plugin, index, { player });
		expect((await api.search?.("gradient descent"))?.map((h) => [h.start, h.text])).toEqual([[2, "Gradient descent takes small steps downhill."]]);
		expect(await api.search?.("exam")).toEqual([]);
		expect(await api.search?.("important")).toEqual([]);
	});
});
