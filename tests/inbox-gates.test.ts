// The recording inbox beside the user's own work (0.7.0 on top of 0.6.0): a click on Transcribe
// starts nothing while something the user started runs, under exactly the answer the waiting
// list gives way to (core/waiting-gates `userWork`, with the real chat owner), and the file is
// offered again afterwards. The plugin around RecordingInbox is a stand-in, as main.ts builds it;
// the file transcription itself is tested in tests/inbox-session.test.ts and, beside the waiting
// list, in tests/battery-session.test.ts.

import { TFile } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatOwner } from "../src/core/chat-owner";
import { describeOffer, type InboxTracker } from "../src/core/inbox";
import { waitingGates, type GateSession } from "../src/core/waiting-gates";
import { translate } from "../src/i18n";
import { importNotesAsLecture } from "../src/import";
import { RecordingInbox } from "../src/inbox";
import type LectureCompanionPlugin from "../src/main";
import { pluginLog } from "../src/report-modal";
import type { MovedRecording } from "../src/session";
import { DEFAULT_SETTINGS } from "../src/settings";

/** Decoding the file (Chromium's decoder in Obsidian); a test makes something start meanwhile. */
const decoder = vi.hoisted(() => ({ decode: async (): Promise<Float32Array> => new Float32Array(16_000) }));
vi.mock("../src/recorder", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/recorder")>()), decodeAudioFile: () => decoder.decode() }));

const PATH = "Phone/2026-11-02 10.02.12.m4a";
const NAME = "2026-11-02 10.02.12.m4a";
const NOTE = "Courses/Machine Learning/2026-11-02.md";

class Rig {
	session: GateSession & { audioPath?: string; transcribeAudio: (...args: unknown[]) => Promise<{ path: string }> } = {
		status: "idle",
		isLive: false,
		audioOnly: null,
		progress: { queued: 0, busy: false },
		lagSec: 0,
		transcribeAudio: async (_course, _date, _pcm, original) => {
			this.transcribed++;
			const moved = original as MovedRecording;
			// As the session does once the note is known: the transcript to start from.
			this.startedFrom = moved.prior ? moved.prior(this.noteTranscript, { path: NOTE }) : this.noteTranscript;
			await this.during();
			this.session.audioPath = (await moved.moveTo("Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.m4a")) ?? undefined;
			await this.afterMove();
			return { path: NOTE };
		},
	};
	/** The note's transcript when the run starts, and the transcript the run was told to start from. */
	noteTranscript = "";
	startedFrom: string | undefined;
	/** What happens while the file is transcribed (it grows, Obsidian is closed). */
	during: () => Promise<void> | void = () => undefined;
	/** What happens after the file was moved (the summary that follows; Obsidian is closed then). */
	afterMove: () => Promise<void> | void = () => undefined;
	/** Why the vault cannot move the file; null: it can. */
	renameError: Error | null = null;
	journalTaken = false;
	fills: string[] = [];
	chatOwner = new ChatOwner();
	reads = 0;
	transcribed = 0;
	moved: string[] = [];
	/** The file's size on the disk; a test makes it grow (a sync tool that went on writing). */
	diskSize: number | null = 480_000;
	/** When the file was last written, as the disk says (long ago unless a test says otherwise). */
	diskMtime = 0;
	unloaded = false;
	/** The panel's `showFor` calls, with their arguments. */
	shown: unknown[][] = [];
	/** The app's local storage (the cut-off run, the "Not now" answers). */
	stored = new Map<string, unknown>();
	file = Object.assign(new TFile(), { path: PATH, name: NAME, stat: { size: 480_000, mtime: 0, ctime: 0 } });
	/** As main.ts builds them: the real session, journal, gap fills by hand and chat owner. */
	gates = waitingGates({
		session: () => this.session,
		journalTaken: () => this.journalTaken,
		manualFillPaths: () => this.fills,
		catchUpWhileRecording: () => true,
		chatHeldByUser: () => this.chatOwner.heldByUser,
		importRunning: () => this.imports > 0,
	});
	/** `inbox.reading` each time the plugin's `activityChanged` was called. */
	activity: boolean[] = [];
	/** Imports of notes running (main.ts `importStarted`). */
	imports = 0;
	inbox: RecordingInbox;

	constructor() {
		const plugin = {
			app: {
				vault: {
					// The folder of the inbox is not looked through here: nothing else waits in it.
					getAbstractFileByPath: () => null,
					getFiles: () => [],
					readBinary: async () => {
						this.reads++;
						return new ArrayBuffer(8);
					},
					rename: async (_file: TFile, path: string) => {
						if (this.renameError) throw this.renameError;
						this.moved.push(path);
					},
					adapter: { stat: async (path: string) => (path === PATH && this.diskSize !== null ? { size: this.diskSize, mtime: this.diskMtime } : null) },
				},
				metadataCache: { resolvedLinks: {} },
			},
			settings: { ...DEFAULT_SETTINGS, recordingInboxFolder: "Phone" },
			vault: {
				file: (path: string) => (path === PATH ? this.file : null),
				local: {
					read: (key: string) => this.stored.get(key) ?? null,
					write: (key: string, value: unknown) => void (value === null ? this.stored.delete(key) : this.stored.set(key, value)),
				},
			},
			activateView: async () => ({ showFor: (...args: unknown[]) => void this.shown.push(args) }),
			// As in main.ts.
			userWorkRunning: () => this.gates.userWork(),
			session: this.session,
			// As in main.ts (0.8.0): the API's activity() is told when the inbox begins or ends reading a file.
			activityChanged: () => void this.activity.push(this.inbox.reading),
		};
		Object.defineProperty(plugin, "isUnloaded", { get: () => this.unloaded });
		this.inbox = new RecordingInbox(plugin as unknown as LectureCompanionPlugin);
	}

	get tracker(): InboxTracker {
		return (this.inbox as unknown as { tracker: InboxTracker }).tracker;
	}

	transcribe(): Promise<void> {
		const offer = describeOffer({ path: PATH, size: 480_000, mtime: 0 }, [], undefined, new Date(2026, 10, 2, 12));
		return this.inbox.transcribe(offer, "Machine Learning", "2026-11-02");
	}
}

const busyText = translate("en", "inbox.busy", { name: NAME });
const said = (): string[] => pluginLog.recent(50).map((e) => e.message);

beforeEach(() => {
	pluginLog.clear();
	decoder.decode = async () => new Float32Array(16_000);
});

describe("the recording inbox beside the user's own work", () => {
	const CONDITIONS: { name: string; set: (rig: Rig) => () => void }[] = [
		...["starting", "recording", "paused", "transcribing", "finishing", "matching"].map((status) => ({
			name: `a session that is ${status}`,
			set: (rig: Rig) => {
				Object.assign(rig.session, { status, isLive: true });
				return () => Object.assign(rig.session, { status: "done", isLive: false });
			},
		})),
		{
			name: "a summary the user started",
			set: (rig) => {
				Object.assign(rig.session, { status: "summarizing", summaryTarget: { path: "Courses/Bio/2026-10-01.md" } });
				return () => Object.assign(rig.session, { status: "done", summaryTarget: undefined });
			},
		},
		{
			name: "Transcribe the missing parts run by hand",
			set: (rig) => {
				rig.fills.push("Courses/Bio/2026-10-01.md");
				return () => void rig.fills.pop();
			},
		},
		{ name: "a request of the user's to the chat model (a translation, a review overview)", set: (rig) => rig.chatOwner.hold() },
		{
			name: "an import of notes (Paste notes, Import this note as a lecture), which may end in a summary",
			set: (rig) => {
				rig.imports++;
				return () => void rig.imports--;
			},
		},
		{
			name: "a cut-off recording that is not dealt with yet",
			set: (rig) => {
				rig.journalTaken = true;
				return () => (rig.journalTaken = false);
			},
		},
	];

	it.each(CONDITIONS)("with $name, Transcribe reads nothing and starts nothing, says so, and the file is offered again when it has ended", async ({ set }) => {
		const rig = new Rig();
		const later = vi.spyOn(rig.tracker, "later");
		const end = set(rig);
		await rig.transcribe();
		expect(rig.reads).toBe(0);
		expect(rig.transcribed).toBe(0);
		expect(rig.moved).toEqual([]);
		expect(later).toHaveBeenCalledWith(expect.objectContaining({ path: PATH }));
		expect(said()).toContain(busyText);
		end();
		await rig.transcribe();
		expect(rig.transcribed).toBe(1);
		expect(rig.moved).toEqual(["Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.m4a"]);
		expect(later).toHaveBeenCalledTimes(1);
	});

	it("what the user starts while the file is read and decoded goes first: nothing is transcribed, and the file is offered again", async () => {
		const rig = new Rig();
		const later = vi.spyOn(rig.tracker, "later");
		decoder.decode = async () => {
			// Record is pressed meanwhile.
			Object.assign(rig.session, { status: "starting", isLive: true });
			return new Float32Array(16_000);
		};
		await rig.transcribe();
		expect(rig.reads).toBe(1);
		expect(rig.transcribed).toBe(0);
		expect(rig.moved).toEqual([]);
		expect(later).toHaveBeenCalledTimes(1);
		expect(said()).toContain(busyText);
	});

	it("the waiting list at work is not the user's: with the chat model lent to it, or a session done, the file is transcribed (the list gives way to it then)", async () => {
		const rig = new Rig();
		const giveBack = rig.chatOwner.lend(() => undefined);
		expect(giveBack).not.toBeNull();
		Object.assign(rig.session, { status: "done", target: { path: "Courses/Bio/2026-10-01.md" } });
		await rig.transcribe();
		expect(rig.transcribed).toBe(1);
		expect(said()).not.toContain(busyText);
		giveBack?.();
	});
});

describe("an import of notes as the user's work", () => {
	it("is held from its start to its end, the summary at the end included, and let go when it fails", async () => {
		let running = 0;
		const seen: number[] = [];
		const plugin = {
			courseNamed: (name: string) => name.trim(),
			importStarted: () => {
				running++;
				return () => void running--;
			},
			settings: { ...DEFAULT_SETTINGS, noteMode: "per-lecture" },
			learnCourseAlias: async () => undefined,
			noteKind: () => "lecture",
			noteTargetFor: () => ({ path: "Courses/Bio/2026-11-02.md" }),
			vault: { createIfMissing: async () => true, writeSection: async () => undefined },
			ensureCourseLink: async () => undefined,
			addCourseTodos: async () => 0,
			lms: () => ({ configured: false }),
			session: {
				summarize: async () => {
					seen.push(running);
					return "summary";
				},
			},
		} as unknown as LectureCompanionPlugin;
		const result = await importNotesAsLecture(plugin, { course: "Bio", date: "2026-11-02", text: "cells divide", matchSlides: "off", summarize: true });
		expect(result.summarized).toBe(true);
		expect(seen).toEqual([1]);
		expect(running).toBe(0);
		await expect(importNotesAsLecture(plugin, { course: " ", date: "2026-11-02", text: "x", matchSlides: "off", summarize: false })).rejects.toThrow();
		expect(running).toBe(0);
	});

	it("writes the note and leaves out only the summary, saying so, when a transcription or summary started meanwhile", async () => {
		let asked = 0;
		const plugin = {
			courseNamed: (name: string) => name.trim(),
			importStarted: () => () => undefined,
			settings: { ...DEFAULT_SETTINGS, noteMode: "per-lecture" },
			learnCourseAlias: async () => undefined,
			noteKind: () => "lecture",
			noteTargetFor: () => ({ path: "Courses/Bio/2026-11-02.md" }),
			vault: { createIfMissing: async () => true, writeSection: async () => undefined },
			ensureCourseLink: async () => undefined,
			addCourseTodos: async () => 0,
			lms: () => ({ configured: false }),
			session: {
				isBusy: true,
				summarize: async () => {
					asked++;
					throw new Error("Wait until the transcription or summary has finished");
				},
			},
		} as unknown as LectureCompanionPlugin;
		const result = await importNotesAsLecture(plugin, { course: "Bio", date: "2026-11-02", text: "cells divide", matchSlides: "off", summarize: true });
		expect(result).toMatchObject({ target: { path: "Courses/Bio/2026-11-02.md" }, summarized: false });
		expect(asked).toBe(0);
		expect(said()).toContain(translate("en", "notice.importNoSummary", { path: "Courses/Bio/2026-11-02.md" }));
	});
});

const RUN_KEY = "lecture-companion-inbox-run";
const MOVED_TO = "Courses/Machine Learning/attachments/Machine Learning 2026-11-02 1002.m4a";

describe("a Transcribe from a notice or a list made earlier", () => {
	it("a file that grew since it was offered (a sync tool that went on after a pause) is not read, says so, and is watched until it is complete", async () => {
		const rig = new Rig();
		rig.diskSize = 600_000;
		await rig.transcribe();
		expect(rig.reads).toBe(0);
		expect(rig.transcribed).toBe(0);
		expect(rig.moved).toEqual([]);
		expect(said()).toContain(translate("en", "inbox.stillArriving", { name: NAME }));
		expect(rig.tracker.isArriving(PATH)).toBe(true);
	});

	it("a file the vault reports growing again is not read either", async () => {
		const rig = new Rig();
		rig.tracker.saw(PATH, 500_000);
		await rig.transcribe();
		expect(rig.reads).toBe(0);
		expect(rig.transcribed).toBe(0);
	});

	it("a file that grows while it is decoded is not transcribed; one that grows while it is transcribed is not moved, and is offered again", async () => {
		const rig = new Rig();
		decoder.decode = async () => {
			rig.diskSize = 520_000;
			return new Float32Array(16_000);
		};
		await rig.transcribe();
		expect(rig.reads).toBe(1);
		expect(rig.transcribed).toBe(0);
		expect(rig.tracker.isArriving(PATH)).toBe(true);

		const again = new Rig();
		again.during = () => void (again.diskSize = 700_000);
		await again.transcribe();
		expect(again.transcribed).toBe(1);
		expect(again.moved).toEqual([]);
		expect(again.session.audioPath).toBeUndefined();
		expect(said()).toContain(translate("en", "inbox.doneChanged", { path: NOTE, name: NAME }));
		expect(again.tracker.isArriving(PATH)).toBe(true);
		// The next run, on the whole file, writes its transcript in place of this one.
		expect(again.stored.get(RUN_KEY)).toEqual({ path: PATH, note: NOTE, prior: "" });
	});
});

describe("the panel during a Transcribe from the inbox", () => {
	it("keeps the course and date typed there, and shows the run only once it starts", async () => {
		const rig = new Rig();
		await rig.transcribe();
		expect(rig.transcribed).toBe(1);
		// Called without a course or a date: nothing typed in the panel is replaced.
		expect(rig.shown).toEqual([[]]);
	});

	it("is left alone when Record is pressed while the file is decoded (that recording goes where the panel says)", async () => {
		const rig = new Rig();
		decoder.decode = async () => {
			Object.assign(rig.session, { status: "recording", isLive: true });
			return new Float32Array(16_000);
		};
		await rig.transcribe();
		expect(rig.transcribed).toBe(0);
		expect(rig.shown).toEqual([]);
	});
});

describe("the plugin unloaded during a Transcribe from the inbox", () => {
	it("starts nothing when it was unloaded while the file was decoded, or before the click", async () => {
		const rig = new Rig();
		decoder.decode = async () => {
			rig.unloaded = true;
			return new Float32Array(16_000);
		};
		await rig.transcribe();
		expect(rig.reads).toBe(1);
		expect(rig.transcribed).toBe(0);
		expect(rig.moved).toEqual([]);
		expect(rig.shown).toEqual([]);
		await rig.transcribe();
		expect(rig.reads).toBe(1);
	});
});

describe("a Transcribe from the inbox that was cut off", () => {
	it("is started again from the transcript the note had before it: the part it wrote is replaced, not repeated, and the run is forgotten once it ends well", async () => {
		const rig = new Rig();
		rig.noteTranscript = "**[00:00]** the morning's recording";
		// Obsidian is closed (or Whisper stops) while the file is transcribed.
		rig.during = () => {
			throw new Error("Obsidian was closed");
		};
		await rig.transcribe();
		expect(rig.startedFrom).toBe("**[00:00]** the morning's recording");
		expect(rig.moved).toEqual([]);
		expect(rig.stored.get(RUN_KEY)).toEqual({ path: PATH, note: NOTE, prior: "**[00:00]** the morning's recording" });

		// The next start: the note holds the part written every minute; the file is offered again.
		const next = new Rig();
		next.stored = rig.stored;
		next.noteTranscript = "**[00:00]** the morning's recording\n\n**[00:00]** the first minutes of the phone recording";
		await next.transcribe();
		expect(next.startedFrom).toBe("**[00:00]** the morning's recording");
		expect(said()).toContain(translate("en", "inbox.resumed", { name: NAME }));
		expect(next.moved).toEqual([MOVED_TO]);
		expect(next.stored.has(RUN_KEY)).toBe(false);
	});
});

describe("a Transcribe from the Look list on a file the inbox never found complete", () => {
	it("is not read while the file was written to a moment ago, even at the size it was listed with (a copy that pauses): it is watched and offered once complete", async () => {
		const rig = new Rig();
		rig.diskMtime = Date.now();
		await rig.transcribe();
		expect(rig.reads).toBe(0);
		expect(rig.transcribed).toBe(0);
		expect(rig.moved).toEqual([]);
		expect(said()).toContain(translate("en", "inbox.stillArriving", { name: NAME }));
		expect(rig.tracker.isArriving(PATH)).toBe(true);
	});
});

describe("a recording that is gone from the inbox", () => {
	it("before it is read: nothing is read, it says so, and a run of it that was cut off is forgotten", async () => {
		const rig = new Rig();
		rig.stored.set(RUN_KEY, { path: PATH, note: NOTE, prior: "" });
		rig.diskSize = null;
		await rig.transcribe();
		expect(rig.reads).toBe(0);
		expect(rig.transcribed).toBe(0);
		expect(said()).toContain(translate("en", "inbox.gone", { name: NAME }));
		expect(rig.stored.has(RUN_KEY)).toBe(false);
	});

	it("while it is transcribed: it is not called grown, nothing is moved or embedded, and its run is forgotten", async () => {
		const rig = new Rig();
		rig.during = () => void (rig.diskSize = null);
		await rig.transcribe();
		expect(rig.transcribed).toBe(1);
		expect(rig.moved).toEqual([]);
		expect(rig.session.audioPath).toBeUndefined();
		expect(said()).toContain(translate("en", "inbox.doneGone", { path: NOTE, name: NAME }));
		expect(said()).not.toContain(translate("en", "inbox.doneChanged", { path: NOTE, name: NAME }));
		expect(rig.stored.has(RUN_KEY)).toBe(false);
		expect(rig.tracker.isArriving(PATH)).toBe(false);
	});
});

describe("the stored run of a Transcribe from the inbox once the file has its place", () => {
	it("is forgotten as soon as the file is moved: Obsidian closed during the summary that follows leaves no run behind", async () => {
		const rig = new Rig();
		rig.afterMove = () => {
			expect(rig.stored.has(RUN_KEY)).toBe(false);
			throw new Error("Obsidian was closed");
		};
		await rig.transcribe();
		expect(rig.moved).toEqual([MOVED_TO]);
		expect(rig.stored.has(RUN_KEY)).toBe(false);
		expect(rig.inbox.wasCutOff(PATH)).toBe(false);
	});

	it("is forgotten too when the file could not be moved and is embedded where it is", async () => {
		const rig = new Rig();
		rig.renameError = new Error("file is locked");
		rig.afterMove = () => {
			throw new Error("Obsidian was closed");
		};
		await rig.transcribe();
		expect(rig.moved).toEqual([]);
		expect(rig.session.audioPath).toBe(PATH);
		expect(rig.stored.has(RUN_KEY)).toBe(false);
	});
});

// 0.8.0 (round 3): the API's activity().recording covers the inbox's file from the moment it is read.
describe("the recording inbox and the API's activity()", () => {
	it("tells the plugin when it begins reading a file and when the run has ended, and says it is reading meanwhile", async () => {
		const rig = new Rig();
		const during: boolean[] = [];
		decoder.decode = async () => {
			during.push(rig.inbox.reading);
			return new Float32Array(16_000);
		};
		rig.during = () => void during.push(rig.inbox.reading);
		expect(rig.inbox.reading).toBe(false);
		await rig.transcribe();
		expect(rig.transcribed).toBe(1);
		expect(during).toEqual([true, true]);
		expect(rig.activity).toEqual([true, false]);
		expect(rig.inbox.reading).toBe(false);
	});

	it("tells the end too when the run stops early (the user started something while the file was read)", async () => {
		const rig = new Rig();
		decoder.decode = async () => {
			Object.assign(rig.session, { status: "starting", isLive: true });
			return new Float32Array(16_000);
		};
		await rig.transcribe();
		expect(rig.transcribed).toBe(0);
		expect(rig.activity).toEqual([true, false]);
	});

	it("tells nothing when it starts nothing (something of the user's runs at the click)", async () => {
		const rig = new Rig();
		Object.assign(rig.session, { status: "recording", isLive: true });
		await rig.transcribe();
		expect(rig.reads).toBe(0);
		expect(rig.activity).toEqual([]);
	});
});
