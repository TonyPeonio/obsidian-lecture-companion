// The one thing the recording inbox adds to the session: a file transcription whose recording is
// already in the vault is moved to its place instead of being written from memory. Driven through
// the session itself, with a vault and a whisper-server in memory as in tests/meeting-points.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sectionBody, SECTION_TRANSCRIPT, upsertSection } from "../src/core/notes";
import { inboxRecordingName } from "../src/core/inbox";
import { ActivityFeed, readActivity, type LcActivity } from "../src/core/lc-activity";
import { captureRunning, choosePart, recordingParts } from "../src/core/play-target";
import type LectureCompanionPlugin from "../src/main";
import { LectureSession } from "../src/session";
import { DEFAULT_SETTINGS } from "../src/settings";

const RATE = 16000;
const NOTE = "Courses/Machine Learning/2026-11-02.md";

/** Ten seconds of a tone: enough for one chunk. */
function tone(): Float32Array {
	const out = new Float32Array(10 * RATE);
	for (let i = 0; i < out.length; i++) out[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / RATE);
	return out;
}

class World {
	notes = new Map<string, string>();
	/** Path → where the bytes came from. */
	files = new Map<string, string>([["Phone/New Recording 12.m4a", "phone"]]);
	written: string[] = [];
	/** Waited for when the transcript is read for a summary (the summary after a file transcription is held there). */
	summaryRead: () => Promise<void> = async () => undefined;
	/** The session the summary is read for. */
	session?: { status: string };

	plugin(): LectureCompanionPlugin {
		const vault = {
			readSection: async (target: { path: string }, heading: string) => {
				if (this.session?.status === "summarizing") await this.summaryRead();
				const md = this.notes.get(target.path);
				return md === undefined ? null : sectionBody(md, heading);
			},
			writeSection: async (target: { path: string }, heading: string, body: string, mode: "append" | "replace") => {
				this.notes.set(target.path, upsertSection(this.notes.get(target.path) ?? "", heading, body, mode));
			},
			attachmentPath: async (name: string) => `Courses/Machine Learning/attachments/${name}`,
			createBinary: async (path: string) => {
				this.written.push(path);
				this.files.set(path, "memory");
			},
			journal: () => ({ read: () => null, write: () => undefined }),
		};
		const fake = {
			settings: { ...DEFAULT_SETTINGS, summarizeOnStop: false, alignSlides: false },
			vault,
			startServer: async () => "http://127.0.0.1:1",
			learnCourseAlias: async () => undefined,
			recoverInterruptedRecording: async () => undefined,
			courseNamed: (name: string) => name.trim(),
			ensureLectureNote: async () => {
				if (!this.notes.has(NOTE)) this.notes.set(NOTE, "## Summary\n\n_No summary yet._\n\n## Transcript\n\n_No transcript yet._\n");
				return { path: NOTE };
			},
			courseVocabulary: async () => [],
			server: { ensureRunning: async () => "http://127.0.0.1:1", touch: () => undefined },
			http: async () => ({ status: 200, headers: {}, text: JSON.stringify({ text: " Gradient descent.", segments: [{ start: 0, end: 10, text: " Gradient descent." }] }), arrayBuffer: new ArrayBuffer(0) }),
			matchSlidesForSession: async () => undefined,
			readOwnDecks: async () => [],
			alignSlidesInNote: async () => 0,
			llm: () => ({}),
		};
		return fake as unknown as LectureCompanionPlugin;
	}

	transcript(): string {
		return sectionBody(this.notes.get(NOTE) ?? "", SECTION_TRANSCRIPT) ?? "";
	}
}

describe("a file transcription whose recording is moved, not copied", () => {
	beforeEach(() => {
		vi.stubGlobal("window", {
			setInterval: () => 0,
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
			clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const name = inboxRecordingName("Machine Learning", "2026-11-02", "1002", "New Recording 12.m4a");

	it("moves the inbox file to the attachment folder under the lecture's name and embeds it there", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		const asked: string[] = [];
		const target = await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), {
			name,
			moveTo: async (path) => {
				asked.push(path);
				world.files.delete("Phone/New Recording 12.m4a");
				world.files.set(path, "phone");
				return path;
			},
		});
		expect(target?.path).toBe(NOTE);
		expect(asked).toEqual(["Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.m4a"]);
		// Nothing was written from memory: the file in the attachment folder is the phone's own.
		expect(world.written).toEqual([]);
		expect([...world.files]).toEqual([["Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.m4a", "phone"]]);
		expect(session.audioPath).toBe("Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.m4a");
		expect(world.transcript()).toContain("![[Machine Learning 2026-11-02 1002.m4a]]");
		expect(world.transcript()).toContain("Gradient descent.");
		expect(session.status).toBe("done");
	});

	it("embeds the file where it is when it could not be moved, and loses no transcript over it", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async () => "Phone/New Recording 12.m4a" });
		expect(session.audioPath).toBe("Phone/New Recording 12.m4a");
		expect(world.transcript()).toContain("![[New Recording 12.m4a]]");
		expect(world.transcript()).toContain("Gradient descent.");
		expect(session.status).toBe("done");
	});

	it("embeds nothing when there is no recording left to point at", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async () => null });
		expect(session.audioPath).toBeUndefined();
		expect(world.transcript()).not.toContain("![[");
		expect(world.transcript()).toContain("Gradient descent.");
	});

	it("still copies a picked file from memory, as before", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name: "Lecture 5.MP3", bytes: new ArrayBuffer(8) });
		expect(world.written).toEqual(["Courses/Machine Learning/attachments/Lecture 5.mp3"]);
		expect(world.transcript()).toContain("![[Lecture 5.mp3]]");
	});

	it("starts from the transcript the inbox gives when a run of the file was cut off: the part it wrote is replaced, not repeated", async () => {
		const world = new World();
		world.notes.set(NOTE, "## Summary\n\n_No summary yet._\n\n## Transcript\n\n**[0:00]** The morning's recording.\n\n**[0:00]** Gradient descent.\n");
		const session = new LectureSession(world.plugin());
		const told: { current: string; note: string }[] = [];
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), {
			name,
			moveTo: async (path) => path,
			prior: (current, note) => {
				told.push({ current, note: note.path });
				return "**[0:00]** The morning's recording.";
			},
		});
		expect(told).toEqual([{ current: "**[0:00]** The morning's recording.\n\n**[0:00]** Gradient descent.", note: NOTE }]);
		expect(world.transcript().match(/Gradient descent\./g)).toHaveLength(1);
		expect(world.transcript().match(/The morning's recording\./g)).toHaveLength(1);
	});

	it("starts nothing after the plugin was unloaded while the file was decoded: no Whisper, no note, no move", async () => {
		const world = new World();
		const plugin = world.plugin() as unknown as { startServer: () => Promise<string> };
		let started = 0;
		plugin.startServer = async () => {
			started++;
			return "http://127.0.0.1:1";
		};
		const session = new LectureSession(plugin as unknown as LectureCompanionPlugin);
		await session.dispose();
		const moved: string[] = [];
		await expect(session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async (path) => (moved.push(path), path) })).rejects.toThrow(/unloaded/);
		expect(started).toBe(0);
		expect(world.notes.size).toBe(0);
		expect(moved).toEqual([]);
	});

	it("is not taken over by another summary (an import's) while the file is transcribed", async () => {
		const world = new World();
		const plugin = world.plugin() as unknown as { http: () => Promise<unknown> };
		const answer = plugin.http;
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => (release = resolve));
		plugin.http = async () => {
			await held;
			return answer();
		};
		const session = new LectureSession(plugin as unknown as LectureCompanionPlugin);
		const run = session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async (path) => path });
		await vi.waitFor(() => expect(session.status).toBe("transcribing"));
		await expect(session.summarize({ path: "Courses/Bio/2026-11-02.md" }, { course: "Bio", date: "2026-11-02" })).rejects.toThrow(/transcription or summary has finished/);
		expect(session.status).toBe("transcribing");
		expect(session.summaryTarget).toBeUndefined();
		release();
		await run;
		expect(session.status).toBe("done");
		expect(world.transcript()).toContain("Gradient descent.");
	});

	it("is not taken over by another summary while its own summary (the one after the transcription) is written either", async () => {
		const world = new World();
		const plugin = world.plugin() as unknown as { settings: { summarizeOnStop: boolean } };
		plugin.settings.summarizeOnStop = true;
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => (release = resolve));
		world.summaryRead = () => held;
		const session = new LectureSession(plugin as unknown as LectureCompanionPlugin);
		world.session = session;
		const run = session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async (path) => path });
		await vi.waitFor(() => expect(session.status).toBe("summarizing"));
		// An import that reaches its summary now.
		await expect(session.summarize({ path: "Courses/Bio/2026-11-02.md" }, { course: "Bio", date: "2026-11-02" })).rejects.toThrow(/transcription or summary has finished/);
		expect(session.status).toBe("summarizing");
		expect(session.summaryTarget).toEqual({ path: NOTE });
		release();
		await run;
		expect(session.status).toBe("done");
		// And once it has ended, a summary may be asked for again.
		world.session = undefined;
		await expect(session.summarize({ path: NOTE })).resolves.toBe("");
	});

	it("writes no note when the plugin is unloaded while Whisper is started, and nothing into the note when it is unloaded while the note is made", async () => {
		const world = new World();
		const plugin = world.plugin() as unknown as { startServer: () => Promise<string> };
		const session = new LectureSession(plugin as unknown as LectureCompanionPlugin);
		plugin.startServer = async () => {
			await session.dispose();
			return "http://127.0.0.1:1";
		};
		const asked: string[] = [];
		const moved: string[] = [];
		await expect(session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async (path) => (moved.push(path), path), prior: (current) => (asked.push(current), current) })).rejects.toThrow(/unloaded/);
		expect(world.notes.size).toBe(0);

		const second = new World();
		const other = second.plugin() as unknown as { ensureLectureNote: (course: string, date: string) => Promise<{ path: string }> };
		const later = new LectureSession(other as unknown as LectureCompanionPlugin);
		const make = other.ensureLectureNote;
		other.ensureLectureNote = async (course, date) => {
			const note = await make(course, date);
			await later.dispose();
			return note;
		};
		await expect(later.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async (path) => (moved.push(path), path), prior: (current) => (asked.push(current), current) })).rejects.toThrow(/unloaded/);
		expect(second.transcript()).toBe("_No transcript yet._");
		expect(second.transcript()).not.toContain("Gradient descent.");
		expect(asked).toEqual([]);
		expect(moved).toEqual([]);
	});
});

// 0.8.0 (round 3): what Local Vault Agent is told while a file from the inbox is transcribed, and
// whether its clickable times find the recording afterwards.
describe("a file from the inbox, as the API's activity(), hasRecording() and play() see it", () => {
	beforeEach(() => {
		vi.stubGlobal("window", {
			setInterval: () => 0,
			clearInterval: () => undefined,
			setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
			clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	const name = inboxRecordingName("Machine Learning", "2026-11-02", "1002", "New Recording 12.m4a");
	const moved = `Courses/Machine Learning/attachments/${name}`;

	it("counts as recording from Start to the end, and never as a recording that captures sound (play() is not refused)", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		// Wired as main.ts wires it (the inbox's reading of the file is told by the inbox itself).
		const feed = new ActivityFeed(() => readActivity(session, undefined));
		session.subscribe(() => feed.changed());
		const seen: LcActivity[] = [];
		feed.subscribe(() => seen.push(feed.current()));
		const statuses: string[] = [];
		session.subscribe(() => statuses.push(session.status));
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async () => moved });
		expect(seen).toEqual([
			{ recording: true, summarizing: false, background: false },
			{ recording: false, summarizing: false, background: false },
		]);
		expect(statuses).toContain("transcribing");
		expect(statuses.some((s) => captureRunning(s))).toBe(false);
	});

	it("while it is still being read and decoded, before the session starts, it counts as recording too", () => {
		expect(readActivity({ isLive: false }, undefined, true)).toEqual({ recording: true, summarizing: false, background: false });
		expect(readActivity({ isLive: false }, undefined, false)).toEqual({ recording: false, summarizing: false, background: false });
	});

	it("the moved recording is the one a time in the note plays", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async () => moved });
		const parts = recordingParts(world.transcript());
		expect(parts).toEqual([{ audio: name, times: [0] }]);
		expect(choosePart(parts, 0, (link) => link === name)).toBe(name);
		// The file is gone afterwards: nothing to play.
		expect(choosePart(parts, 0, () => false)).toBeNull();
	});

	it("a recording that could not be moved is played where it is, in the inbox", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async () => "Phone/New Recording 12.m4a" });
		expect(choosePart(recordingParts(world.transcript()), 0, (link) => link === "New Recording 12.m4a")).toBe("New Recording 12.m4a");
	});

	it("with no recording left to point at, there is nothing to play", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.transcribeAudio("Machine Learning", "2026-11-02", tone(), { name, moveTo: async () => null });
		expect(choosePart(recordingParts(world.transcript()), 0, () => true)).toBeNull();
	});
});
