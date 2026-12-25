// The recording inbox, asked for by hand: its list, the question which course it is, and what is said
// when a recording cannot be transcribed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine } from "./fake-machine";
import { press } from "./fake-dom";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";

const FILE = "Inbox/Recording 20260302 100200.m4a";
const files = { [FILE]: new Uint8Array([1, 2, 3]), "Inbox/sub/lab.mp3": new Uint8Array([1]) };
const settings = { recordingInboxFolder: "Inbox", summarizeOnStop: false };
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-02T12:00:00") }));
afterEach(() => vi.useRealTimers());
const look = async (app: AppUnderTest): Promise<void> => {
	// A file that was written a moment ago may still be growing, and is not read.
	vi.setSystemTime(new Date("2026-03-02T12:01:00"));
	await app.command("look-at-recording-inbox");
	await until("the list", () => app.modal.contentEl.querySelectorAll(".lc-inbox-buttons").length === 2);
};
const rowOf = (app: AppUnderTest, name: string) => {
	const row = app.modal.contentEl.querySelectorAll(".lc-inbox-row").find((r) => r.textContent.includes(name));
	if (!row) throw new Error(`no row ${name}`);
	return row;
};

describe("the list of the recording inbox", () => {
	it("knows the course of the hour from the schedule; Transcribe there writes the note", async () => {
		haveWhisper();
		machine.audio = 20;
		const app = await startPlugin({ files, settings: { ...settings, classSchedule: "Bio = Mon 10:00-11:00" } });
		await look(app);
		// The row says when it was recorded and which course that is; the other file has no such answer.
		expect(rowOf(app, "Recording 20260302").textContent).toMatch(/10:02[\s\S]*Bio/);
		expect(rowOf(app, "lab.mp3").textContent).not.toContain("Bio");
		await app.press(t("inbox.transcribe"), rowOf(app, "Recording 20260302"));
		await until("the note", () => app.notices().includes("Courses/Bio/2026-03-02.md"));
		expect(section(app.read("Courses/Bio/2026-03-02.md"), "Transcript")).toContain("Bubble sort");
		expect(app.has(FILE)).toBe(false);
		expect(app.has("Inbox/sub/lab.mp3")).toBe(true);
	});

	it("without a schedule asks for the course, and takes no empty one", async () => {
		haveWhisper();
		machine.audio = 20;
		const app = await startPlugin({ files, settings });
		await look(app);
		await app.press(t("inbox.choose"), rowOf(app, "Recording 20260302"));
		expect(app.modal.titleEl.textContent).toBe(t("inbox.chooseTitle"));
		await app.press(t("inbox.transcribe"));
		expect(app.notices()).toContain(t("inbox.needCourse"));
		await app.type("input[list]", "Chem");
		await app.type("input[type=date]", "2026-03-05");
		const course = app.modal.contentEl.querySelector("input[list]");
		if (course) press(course, "Enter");
		await until("the note", () => app.has("Courses/Chem/2026-03-05.md"));
		await until("the end", () => app.notices().includes("Courses/Chem/2026-03-05.md"));
		expect(app.read("Courses/Chem/2026-03-05.md")).toContain(".m4a]]");
	});

	it("cancelled, changes nothing", async () => {
		const app = await startPlugin({ files, settings });
		const before = app.paths();
		await look(app);
		await app.press(t("inbox.choose"), rowOf(app, "lab.mp3"));
		await app.press(t("inbox.cancel"));
		await tick();
		expect(app.paths()).toEqual(before);
		expect(app.plugin.session.isBusy).toBe(false);
	});

	it("a file that cannot be read stays where it is, and the reason is said", async () => {
		haveWhisper();
		machine.audio = new Error("Unable to decode audio data");
		const app = await startPlugin({ files, settings: { ...settings, classSchedule: "Bio = Mon 10:00-11:00" } });
		await look(app);
		await app.press(t("inbox.transcribe"), rowOf(app, "Recording 20260302"));
		await until("the reason", () => app.notices().includes("Unable to decode audio data"));
		expect(app.has(FILE)).toBe(true);
		expect(app.has("Courses/Bio/2026-03-02.md")).toBe(false);
	});

	it("while a lecture is recorded, nothing else is transcribed", async () => {
		haveWhisper();
		const app = await startPlugin({ files, settings: { ...settings, classSchedule: "Bio = Mon 10:00-11:00" } });
		const panel = await app.panel();
		await panel.type("Chem", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await look(app);
		await app.press(t("inbox.transcribe"), rowOf(app, "Recording 20260302"));
		expect(app.notices()).toContain(t("inbox.busy", { name: "Recording 20260302 100200.m4a" }));
		expect(app.plugin.session.status).toBe("recording");
		expect(app.has(FILE)).toBe(true);
	});

	it("an empty folder and one that is not there are two different answers", async () => {
		const empty = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings });
		await empty.command("look-at-recording-inbox");
		expect(empty.notices()).toContain(t("inbox.empty"));
		empty.unload();
		const none = await startPlugin({ files: { "Diary.md": "x" }, settings });
		await none.command("look-at-recording-inbox");
		expect(none.notices()).toContain(t("inbox.noFolder", { folder: "Inbox" }));
	});
});
