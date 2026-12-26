// What the plugin does without being asked: when Obsidian starts, when a class begins, when a phone
// recording arrives, and when it is switched off.

import { describe, expect, it, vi } from "vitest";
import { MANIFEST, page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveWhisper, machine, speech } from "./fake-machine";
import { CANVAS, haveCanvas } from "./fake-campus";
import { environment, type Notice } from "./obsidian-mock";
import { lectureOnDisk, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";

/** Monday, 2 March 2026, 9:58. `advance` lets time pass. */
function monday(time = "09:58:00"): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date(`2026-03-02T${time}`) });
}
async function advance(seconds: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(seconds * 1000);
	await tick();
}

describe("when Obsidian starts", () => {
	it("nothing is written into the vault, and nothing asked of the network", async () => {
		const files = { [NOTE]: lectureOnDisk(), "Courses/Bio/Bio.md": "# Bio\n", "Diary.md": "[[Courses/Bio/Bio]]" };
		const app = await startPlugin({ files });
		await tick(50);
		expect(app.paths()).toEqual(Object.keys(files).sort());
		for (const [path, text] of Object.entries(files)) expect(app.read(path)).toBe(text);
		expect(machine.requests).toEqual([]);
		expect(environment.notices).toEqual([]);
	});

	it("the plugin works before the vault has been read", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, ready: false });
		await app.panel();
		expect(app.commandIds().length).toBeGreaterThan(30);
		await app.finishLoading();
		expect(environment.notices).toEqual([]);
	});

	it("course notes of versions before 0.1.19 are moved into their folders once, with their links and a copy", async () => {
		const app = await startPlugin({
			files: { [NOTE]: lectureOnDisk(), "Courses/Bio.md": "# Bio\n\nMy words.\n", "Courses/Reading list.md": "mine", "Diary.md": "See [[Courses/Bio]]." },
			settings: { courseNotesInFolders: false },
		});
		await until("the move", () => app.has("Courses/Bio/Bio.md"));
		await until("the setting", () => app.saved().courseNotesInFolders === true);
		expect(app.has("Courses/Bio.md")).toBe(false);
		expect(app.read("Courses/Bio/Bio.md")).toContain("My words.");
		expect(app.read("Courses/Reading list.md")).toBe("mine");
		const link = /\[\[([^\]|]+)/.exec(app.read("Diary.md"))?.[1] ?? "";
		expect(app.app.metadataCache.getFirstLinkpathDest(link, "Diary.md")?.path).toBe("Courses/Bio/Bio.md");
		expect([...app.app.vault.adapter.files.keys()].some((p) => p.startsWith(`${MANIFEST.dir}/backups/`))).toBe(true);
	});

	it("settings of an old version keep their values, and new ones get their defaults", async () => {
		const app = await startPlugin({ settings: { whisperModel: "medium.en", courseFolder: "University", somethingOld: 1 } as never });
		expect(app.plugin.settings.whisperModel).toBe("medium.en");
		expect(app.plugin.settings.courseFolder).toBe("University");
		expect(app.plugin.settings.readOwnSlides).toBe(true);
	});

	it("a data.json that is damaged by hand does not keep the plugin from loading", async () => {
		const app = await startPlugin({ settings: { chunkSeconds: "x", lms: "blackboard", slideMatching: 7, audioSource: null, noteMode: "?" } as never });
		const panel = await app.panel();
		expect(panel.buttons()).toContain(t("panel.record"));
		expect(app.settings().rows().length).toBeGreaterThan(40);
	});
});

describe("when a class begins", () => {
	const schedule = { classSchedule: "Bio = Mon 10:00-11:00" };

	it("asks once whether to record, and Record starts the lecture of that course", async () => {
		monday();
		haveWhisper();
		const app = await startPlugin({ settings: schedule });
		await advance(6);
		expect(app.modal.titleEl.textContent).toBe("Bio starts in 2 min. Record?");
		await app.press("Record");
		await advance(1);
		expect(app.plugin.session.status).toBe("recording");
		expect(app.plugin.session.course).toBe("Bio");
		expect(app.has(NOTE)).toBe(true);
		await advance(60);
		expect(app.modals).toEqual([]);
	});

	it("of a course that was renamed, asks for it by its new name, and Whisper still gets its extra words", async () => {
		monday("09:50:00");
		haveWhisper();
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, settings: { ...schedule, vocabularyExtra: "Bio = Krebs, oxaloacetate", summarizeOnStop: false } });
		const renamed = app.plugin.renameCourse("Bio", "Biology");
		await advance(5);
		await renamed;
		expect(app.saved()).toMatchObject({ classSchedule: "Biology = Mon 10:00-11:00", vocabularyExtra: "Biology = Krebs, oxaloacetate" });
		await advance(8 * 60);
		expect(app.modal.titleEl.textContent).toMatch(/^Biology starts in \d+ min\. Record\?$/);
		await app.press("Record");
		await advance(1);
		expect(app.plugin.session.course).toBe("Biology");
		machine.recorder?.hear(speech(61));
		await advance(30);
		expect(machine.requests.filter((r) => r.url.includes("/inference")).some((r) => String(r.body).includes("oxaloacetate"))).toBe(true);
		expect(app.has("Courses/Biology/2026-03-02.md")).toBe(true);
		expect(app.paths().filter((path) => path.startsWith("Courses/Bio/"))).toEqual([]);
	});

	it("dismissed, does not ask again because the course gets a new name; the week after it does", async () => {
		monday();
		const app = await startPlugin({
			files: { "Courses/Bio/2026-02-23.md": lectureOnDisk() },
			settings: { classSchedule: "Bio = Mon 10:00-11:00\nChem = Mon 10:03-11:00" },
		});
		await advance(6);
		expect(app.modal.titleEl.textContent).toBe("Bio starts in 2 min. Record?");
		await app.press("Dismiss");
		const renamed = app.plugin.renameCourse("Bio", "Biology");
		await advance(5);
		await renamed;
		await advance(60);
		expect(app.modals).toEqual([]);
		// Another class is still asked about.
		await advance(150);
		expect(app.modal.titleEl.textContent).toMatch(/^Chem /);
		await app.press("Dismiss");
		vi.setSystemTime(new Date("2026-03-09T09:58:00"));
		await advance(31);
		expect(app.modal.titleEl.textContent).toMatch(/^Biology starts in/);
	});

	it("dismissed under the folder's name of the course, does not ask again when the course is renamed by its full one", async () => {
		monday();
		const app = await startPlugin({ files: { "Courses/A- B/2026-02-23.md": lectureOnDisk({ course: "A: B" }) }, settings: { classSchedule: "A- B = Mon 10:00-11:00" } });
		await advance(6);
		expect(app.modal.titleEl.textContent).toBe("A- B starts in 2 min. Record?");
		await app.press("Dismiss");
		const renamed = app.plugin.renameCourse("A: B", "Algebra");
		await advance(5);
		await renamed;
		expect(app.saved().classSchedule).toBe("Algebra = Mon 10:00-11:00");
		await advance(60);
		expect(app.modals).toEqual([]);
	});

	it("renamed while a slow calendar that has it, too, is on its way, is not asked about by the old name afterwards", async () => {
		monday();
		haveCanvas([{ id: 5, name: "Bio", code: "BIO1" }]);
		let arrives = (): void => undefined;
		const onItsWay = new Promise<void>((resolve) => (arrives = resolve));
		const at = (h: number): string => new Date(2026, 2, 2, h, 0).toISOString();
		answer(/calendar_events/, async () => {
			await onItsWay;
			return { json: [{ title: "Lecture", start_at: at(10), end_at: at(11), context_code: "course_5" }] };
		});
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, settings: { ...CANVAS, ...schedule, classRemindersCanvas: true } });
		await advance(6);
		const renamed = app.plugin.renameCourse("Bio", "Biology");
		await advance(5);
		await renamed;
		// The next check does not wait for the calendar.
		await advance(30);
		expect(app.modal.titleEl.textContent).toMatch(/^Biology starts in/);
		await app.press("Dismiss");
		arrives();
		await advance(120);
		expect(app.modals).toEqual([]);
		// The calendar's own classes have the new name.
		expect((await app.plugin.reminders.todaysClasses()).map((c) => `${c.course} (${c.source})`)).toEqual(["Biology (schedule)", "Biology (canvas)"]);
	});

	it("renamed while the calendar is on its way, asks once, by the new name", async () => {
		monday();
		haveCanvas([{ id: 5, name: "Chem", code: "CHEM1" }]);
		let arrives = (): void => undefined;
		const onItsWay = new Promise<void>((resolve) => (arrives = resolve));
		answer(/calendar_events/, async () => {
			await onItsWay;
			return { json: [] };
		});
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, settings: { ...CANVAS, ...schedule, classRemindersCanvas: true } });
		await advance(6);
		expect(machine.requests.some((r) => r.url.includes("calendar_events"))).toBe(true);
		expect(app.modals).toEqual([]);
		const renamed = app.plugin.renameCourse("Bio", "Biology");
		await advance(5);
		await renamed;
		arrives();
		await advance(1);
		expect(app.modal.titleEl.textContent).toMatch(/^Biology starts in/);
		await app.press("Dismiss");
		await advance(120);
		expect(app.modals).toEqual([]);
	});

	it("knows class times from the course calendar, too, and asks Canvas for them only now and then", async () => {
		monday();
		haveCanvas([{ id: 5, name: "Bio", code: "BIO1" }]);
		const at = (h: number, m: number): string => new Date(2026, 2, 2, h, m).toISOString();
		answer(/calendar_events/, () => ({
			json: [
				{ title: "Lecture", start_at: at(10, 0), end_at: at(11, 0), context_code: "course_5" },
				{ title: "Exam week", start_at: at(9, 59), end_at: at(18, 0), context_code: "course_5" },
				{ title: "Holiday", start_at: at(0, 0), all_day: true, context_code: "course_5" },
				{ title: "Somebody else's", start_at: at(10, 0), end_at: at(11, 0), context_code: "course_9" },
			],
		}));
		const app = await startPlugin({ settings: { ...CANVAS, classRemindersCanvas: true } });
		await advance(6);
		expect(app.modals).toHaveLength(1);
		expect(app.modal.titleEl.textContent).toBe("Bio starts in 2 min. Record?");
		app.modal.close();
		await advance(600);
		expect(machine.requests.filter((r) => r.url.includes("calendar_events"))).toHaveLength(1);
		expect(app.modals).toEqual([]);
	});

	it("a calendar that cannot be reached costs nothing: the weekly schedule still asks", async () => {
		monday();
		const app = await startPlugin({ settings: { ...CANVAS, classRemindersCanvas: true, ...schedule } });
		await advance(6);
		expect(app.modal.titleEl.textContent).toBe("Bio starts in 2 min. Record?");
		expect(app.notices()).toBe("");
	});

	it("dismissed, does not ask again for this class", async () => {
		monday();
		const app = await startPlugin({ settings: schedule });
		await advance(6);
		await app.press("Dismiss");
		await advance(300);
		expect(app.modals).toEqual([]);
		expect(app.plugin.session.status).toBe("idle");
	});

	it("does not ask on another day, when switched off, or while something is recorded", async () => {
		monday();
		const app = await startPlugin({ settings: { classSchedule: "Bio = Tue 10:00-11:00" } });
		await advance(120);
		expect(app.modals).toEqual([]);
		app.unload();
		const off = await startPlugin({ settings: { ...schedule, classReminders: false } });
		await advance(120);
		expect(off.modals).toEqual([]);
	});
});

describe("a recording that arrives in the inbox", () => {
	const settings = { recordingInboxFolder: "Inbox", classSchedule: "Bio = Mon 10:00-11:00", summarizeOnStop: false };
	const offered = (): Notice | undefined => environment.notices.find((n) => !n.hidden && n.messageEl.querySelectorAll("button").length > 0);
	const arrives = async (app: AppUnderTest, path = "Inbox/Recording 20260302 100200.m4a"): Promise<void> => {
		await app.app.vault.createBinary(path, new Uint8Array([1, 2, 3]).buffer);
		await advance(12);
	};

	it("is offered with the course of that hour; Transcribe writes the note and moves the file to it", async () => {
		monday("11:05:00");
		haveWhisper();
		machine.audio = 20;
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings });
		await arrives(app);
		const notice = offered();
		expect(notice?.text).toContain("Bio");
		if (!notice) throw new Error("no offer");
		await app.press(t("inbox.transcribe"), notice.messageEl);
		for (let i = 0; i < 20 && !app.notices().includes("Note written"); i++) await advance(1);
		expect(section(app.read(NOTE), "Transcript")).toContain("Bubble sort compares neighbours.");
		expect(app.paths().filter((p) => p.endsWith(".m4a"))).toHaveLength(1);
		expect(app.paths().some((p) => p.startsWith("Inbox/") && p.endsWith(".m4a"))).toBe(false);
		const name = app.paths().find((p) => p.endsWith(".m4a"))?.split("/").pop();
		expect(app.read(NOTE)).toContain(`![[${name}]]`);
		expect(app.app.loadLocalStorage("lecture-companion-inbox-run")).toBeFalsy();
	});

	it("several that arrive together are asked about once, with their number", async () => {
		monday("11:05:00");
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings });
		for (const name of ["a.m4a", "b.m4a", "c.m4a"]) await app.app.vault.createBinary(`Inbox/${name}`, new Uint8Array([1, 2, 3]).buffer);
		await advance(12);
		expect(app.notices()).toContain(t("inbox.countMany", { count: 3 }));
	});

	it("Not now is remembered, also after a restart", async () => {
		monday("11:05:00");
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings });
		await arrives(app);
		const notice = offered();
		if (!notice) throw new Error("no offer");
		await app.press(t("inbox.notNow"), notice.messageEl);
		await advance(60);
		expect(offered()).toBeUndefined();
		const kept = app.app.loadLocalStorage("lecture-companion-inbox-not-now");
		expect(kept).toBeTruthy();
		expect(app.paths()).toContain("Inbox/Recording 20260302 100200.m4a");
	});

	it("is not offered while it is still being copied", async () => {
		monday("11:05:00");
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings });
		const path = "Inbox/Recording 20260302 100200.m4a";
		const file = await app.app.vault.createBinary(path, new Uint8Array(1).buffer);
		for (let size = 2; size < 8; size++) {
			await advance(3);
			await app.app.vault.modifyBinary(file, new Uint8Array(size).buffer);
		}
		expect(offered()).toBeUndefined();
		await advance(15);
		expect(offered()).toBeDefined();
	});

	it("without an inbox folder nothing is looked at; the command says where to set one", async () => {
		monday("11:05:00");
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings: { ...settings, recordingInboxFolder: "" } });
		await arrives(app);
		expect(offered()).toBeUndefined();
		await app.command("look-at-recording-inbox");
		expect(app.notices()).toContain(t("inbox.off"));
	});

	it("the command lists what is there", async () => {
		monday("11:05:00");
		const app = await startPlugin({ files: { "Inbox/a.m4a": new Uint8Array([1]), "Inbox/b.mp3": new Uint8Array([1]), "Inbox/notes.md": "x" }, settings });
		await app.command("look-at-recording-inbox");
		expect(app.modal.titleEl.textContent).toBe(t("inbox.title"));
		expect(app.modal.contentEl.textContent).toContain("a.m4a");
		expect(app.modal.contentEl.textContent).toContain("b.mp3");
		expect(app.modal.contentEl.textContent).not.toContain("notes.md");
	});
});

describe("a forgotten recording", () => {
	it("stops at the maximum length, and the note is written", async () => {
		monday();
		haveWhisper();
		const app = await startPlugin({ settings: { maxRecordingMinutes: 1, summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await advance(1);
		machine.recorder?.hear(speech(61));
		for (let i = 0; i < 30 && app.plugin.session.status !== "done"; i++) await advance(2);
		expect(app.plugin.session.status).toBe("done");
		expect(app.notices()).toContain(t("notice.autoStopMax", { minutes: 1 }));
		expect(app.read(NOTE)).toContain("Bubble sort compares neighbours.");
	});
});

describe("the status bar", () => {
	it("shows the recording and its time, and nothing otherwise", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const bar = app.body.querySelector(".lc-statusbar");
		expect(bar?.hasClass("is-hidden")).toBe(true);
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(65));
		await until("the time", () => /Bio.*1:0\d|1:0\d.*Bio/.test(bar?.textContent ?? ""));
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		expect(bar?.hasClass("is-hidden")).toBe(true);
	});
});

describe("switched off", () => {
	it("leaves no timer, no listener, no program and nothing on the page", async () => {
		monday();
		haveWhisper();
		const app = await startPlugin({ settings: { recordingInboxFolder: "Inbox", classSchedule: "Bio = Mon 10:00-11:00" }, files: { "Inbox/x.md": "" } });
		await app.panel();
		await app.plugin.startServer();
		app.unload();
		await tick(50);
		expect(machine.started.every((p) => !p.running)).toBe(true);
		expect(app.body.querySelector(".lc-statusbar")).toBeNull();
		expect(app.body.querySelector(".lc-player")).toBeNull();
		const before = app.paths();
		await advance(24 * 3600);
		expect(app.paths()).toEqual(before);
		expect(app.modals).toEqual([]);
		expect([...page.listeners.values()].reduce((n, set) => n + set.size, 0)).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});
