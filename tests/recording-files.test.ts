// Recordings chosen in the panel or found in the inbox: the right day, the same one again, and a wrong one stopped.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { FakeEvent } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const dateOnly = (now: string): void => void vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
const allTimers = (now: string): void => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date(now) });
afterEach(() => vi.useRealTimers());
async function advance(seconds: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(seconds * 1000);
	await tick();
}
const count = (text: string, part: string): number => text.split(part).length - 1;

async function choose(panel: Panel, file: File): Promise<void> {
	const input = panel.get("input.lc-file-input");
	Object.assign(input, { files: [file] });
	input.dispatchEvent(new FakeEvent("change"));
	await tick();
}
const file = (name: string, modified = "2026-12-26T09:00:00", bytes = [1, 2, 3]): File => new File([new Uint8Array(bytes)], name, { lastModified: new Date(modified).getTime() });
const written = (app: AppUnderTest, n: number): Promise<void> => until(`${n} notes written`, () => count(app.notices(), "Note written:") >= n);
const lectures = (app: AppUnderTest): string[] => app.paths().filter((p) => /\/\d{4}-\d\d-\d\d\.md$/.test(p));

describe("an old recording from the panel", () => {
	const start = async (): Promise<{ app: AppUnderTest; panel: Panel }> => {
		dateOnly("2026-12-26T12:00:00");
		haveWhisper((n) => `Words of part ${n}.`);
		machine.audio = 20;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		return { app, panel };
	};
	it("goes to the day in its name, and the next one to its own", async () => {
		const { app, panel } = await start();
		await choose(panel, file("2026-10-05 10.02.12.m4a", "2026-10-05T10:52:00"));
		await written(app, 1);
		await choose(panel, file("2026-10-07 10.01.00.m4a", "2026-10-07T10:52:00"));
		await written(app, 2);
		expect(lectures(app)).toEqual(["Courses/Bio/2026-10-05.md", "Courses/Bio/2026-10-07.md"]);
		// The panel is ready for today's lecture.
		expect(panel.date.value).toBe("2026-12-26");
	});
	it("a date the student has set wins over the name", async () => {
		const { app, panel } = await start();
		await panel.type("Bio", "2026-10-06");
		await choose(panel, file("2026-10-05 10.02.12.m4a"));
		await written(app, 1);
		expect(lectures(app)).toEqual(["Courses/Bio/2026-10-06.md"]);
	});
	it.each(["Lecture 5 Markov chains.m4a", "New Recording 12.m4a", "2027-03-01 10.00.00.m4a"])("no day in the name: the panel's date (%s)", async (name) => {
		const { app, panel } = await start();
		await choose(panel, file(name));
		await written(app, 1);
		expect(lectures(app)).toEqual(["Courses/Bio/2026-12-26.md"]);
	});
});

describe("the inbox is set while recordings are there", () => {
	const rec = (n: string): string => `Phone recordings/${n}.m4a`;
	const u = new Uint8Array([1, 2, 3]);
	it("they are offered as at start-up, without a restart", async () => {
		allTimers("2026-03-02T11:30:00");
		haveWhisper();
		const app = await startPlugin({ files: { [rec("Recording 20260302 100200")]: u, [rec("Voice 001")]: u } });
		await advance(60);
		await app.settings().set("Recording inbox folder", "Phone recordings");
		await advance(120);
		expect.soft(app.notices()).toContain(t("inbox.countMany", { count: 2 }));
		await advance(600);
		expect(count(app.notices(), "waiting in the recording inbox")).toBe(1);
	});
	it("a folder outside the vault: said without being asked", async () => {
		allTimers("2026-03-02T11:30:00");
		const app = await startPlugin({ files: { "a.md": "x" } });
		await advance(20);
		await app.settings().set("Recording inbox folder", "C:\\Users\\me\\OneDrive\\Recordings");
		await advance(120);
		expect(count(app.notices(), "There is no folder C:/Users/me/OneDrive/Recordings in this vault")).toBe(1);
	});
	it("nothing is said about a name that is still being typed", async () => {
		allTimers("2026-03-02T11:30:00");
		const app = await startPlugin({ files: { [rec("Voice 001")]: u } });
		await advance(20);
		const s = app.settings();
		for (const typed of ["P", "Pho", "Phone rec", "Phone recordings"]) {
			await s.set("Recording inbox folder", typed);
			await advance(3);
		}
		await advance(60);
		expect(app.notices()).not.toContain("There is no folder");
		expect(app.notices()).toContain(t("inbox.countOne"));
	});
	it("the folder set at start-up is offered once, as before", async () => {
		allTimers("2026-03-02T11:30:00");
		const app = await startPlugin({ files: { [rec("Voice 001")]: u }, settings: { recordingInboxFolder: "Phone recordings" } });
		await advance(300);
		expect(count(app.notices(), "waiting in the recording inbox")).toBe(1);
	});
});

describe("the same recording again", () => {
	it("another recording of the day is added, as before", async () => {
		dateOnly("2026-12-26T12:00:00");
		haveWhisper("Second half.");
		machine.audio = 20;
		const p = "Courses/Bio/2026-12-26.md";
		const app = await startPlugin({
			files: { [p]: lectureOnDisk({ date: "2026-12-26", transcript: "![[Vorlesung.m4a]]\n\n**[0:00]** First half." }), "Courses/Bio/attachments/Vorlesung.m4a": new Uint8Array([1, 2, 3]) },
			settings: { summarizeOnStop: false },
		});
		const panel = await app.panel();
		await panel.type("Bio");
		await choose(panel, file("Vorlesung.m4a", undefined, [1, 2, 3, 4]));
		await written(app, 1);
		const md = section(app.read(p), "Transcript");
		expect(md).toContain("First half.");
		expect(md).toContain("Second half.");
	});
	it("copied from the phone again: the offer says that it is done", async () => {
		allTimers("2026-03-02T11:30:00");
		haveWhisper((n) => `Spoken words ${n}.`);
		machine.audio = 20;
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings: { recordingInboxFolder: "Inbox", classSchedule: "Bio = Mon 10:00-10:50", summarizeOnStop: false } });
		const offered = (): (typeof environment.notices)[number] | undefined => environment.notices.find((n) => !n.hidden && n.messageEl.querySelectorAll("button").length > 0);
		const copy = async (): Promise<string> => {
			await app.app.vault.createBinary("Inbox/Recording 20260302 100200.m4a", new Uint8Array([1, 2, 3]).buffer);
			await advance(20);
			return offered()?.text ?? "";
		};
		const first = await copy();
		await app.press(t("inbox.transcribe"), offered()?.messageEl);
		for (let i = 0; i < 15; i++) await advance(2);
		expect(app.read("Courses/Bio/2026-03-02.md")).toContain("Spoken words 0.");
		const second = await copy();
		expect(first).not.toContain("Courses/Bio");
		expect(second).toContain("Courses/Bio/2026-03-02.md");
	});
});

describe("a file that should not be transcribed", () => {
	const p = "Courses/Bio/2026-12-26.md";
	it("can be stopped in the panel: the note is as it was, and Record is there again", async () => {
		dateOnly("2026-12-26T12:00:00");
		haveWhisper();
		machine.audio = 60;
		let requests = 0;
		answer(/\/inference$/, () => (++requests, requests === 1 ? { json: { text: "Wrong words.", segments: [{ start: 0, end: 5, text: "Wrong words." }] } } : new Promise(() => undefined)));
		const app = await startPlugin({ files: { [p]: lectureOnDisk({ date: "2026-12-26", transcript: LONG_TRANSCRIPT, summary: "Mine." }) }, settings: { summarizeOnStop: true } });
		haveOllama("Never.");
		const panel = await app.panel();
		await panel.type("Bio");
		await choose(panel, file("wrong.m4a"));
		await until("transcribing", () => app.plugin.session.status === "transcribing" && requests === 2);
		expect(panel.buttons().some((b) => /^Stop/.test(b))).toBe(true);
		expect(panel.el.textContent).toContain("Wrong words.");
		await panel.press(/^Stop/);
		// Asked first: hours of work may be in it.
		expect(app.modal.titleEl.textContent).toBe(t("stopFile.title"));
		expect(panel.el.textContent).toContain("Wrong words.");
		await app.press(t("panel.stopShort"));
		await tick();
		expect(panel.el.textContent).not.toContain("Wrong words.");
		await until("the end", () => !app.plugin.session.isBusy);
		expect(section(app.read(p), "Transcript")).toBe(LONG_TRANSCRIPT);
		expect(section(app.read(p), "Summary")).toBe("Mine.");
		expect(app.paths().filter((f) => f.includes("wrong"))).toEqual([]);
		expect(panel.buttons().some((b) => /^Record|Start/.test(b))).toBe(true);
		expect(app.offers("start-recording")).toBe(true);
	});
	it("stopping whisper-server does not end it", async () => {
		dateOnly("2026-12-26T12:00:00");
		haveWhisper();
		machine.audio = 60;
		let fail: (() => void) | undefined;
		let requests = 0;
		answer(/\/inference$/, () => (++requests, new Promise((_, reject) => (fail = () => reject(new TypeError("Failed to fetch"))))));
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await choose(panel, file("wrong.m4a"));
		await until("transcribing", () => requests === 1);
		await app.command("stop-whisper-server");
		// Its process is gone, and the request with it.
		fail?.();
		await until("another request", () => requests === 2);
		expect(app.plugin.session.status).toBe("transcribing");
		expect(machine.started.length).toBe(2);
	});
	it("from the inbox: the recording stays there, and is not called cut off", async () => {
		allTimers("2026-03-02T11:30:00");
		haveWhisper();
		machine.audio = 60;
		answer(/\/inference$/, () => new Promise(() => undefined));
		const app = await startPlugin({ files: { "Inbox/readme.md": "x" }, settings: { recordingInboxFolder: "Inbox", classSchedule: "Bio = Mon 10:00-10:50", summarizeOnStop: false } });
		await app.app.vault.createBinary("Inbox/Recording 20260302 100200.m4a", new Uint8Array([1, 2, 3]).buffer);
		await advance(20);
		const offer = environment.notices.find((n) => !n.hidden && n.messageEl.querySelectorAll("button").length > 0);
		await app.press(t("inbox.transcribe"), offer?.messageEl);
		await advance(5);
		expect(app.plugin.session.status).toBe("transcribing");
		const panel = await app.panel();
		await panel.press(/^Stop/);
		await app.press(t("panel.stopShort"));
		await advance(5);
		expect(app.plugin.session.isBusy).toBe(false);
		expect(app.has("Inbox/Recording 20260302 100200.m4a")).toBe(true);
		await app.command("look-at-recording-inbox");
		await advance(6);
		expect(app.modal.contentEl.textContent).not.toContain("cut off");
		expect(app.modal.contentEl.textContent).toContain("Recording 20260302 100200.m4a");
	});
});
