// Which lecture the panel, the course note and the inbox mean: after a recording of another day, a renamed note,
// a night with the panel open, and with a class that begins in between.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { FakeEvent } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { TimestampLinks } from "../src/timestamps";
import { t } from "../src/i18n";

afterEach(() => vi.useRealTimers());

const SAID = "### In one sentence\n\nSorting lists.\n\n### Key points\n\n- **Bubble** sort [1:10]";
const today = (now: string): void => void vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
const count = (text: string, part: string): number => text.split(part).length - 1;
const written = (app: AppUnderTest, n = 1): Promise<void> => until(`${n} notes written`, () => count(app.notices(), "Note written:") >= n);
const lectures = (app: AppUnderTest): string[] => app.paths().filter((p) => /^Courses\/.*\d{4}-\d\d-\d\d\.md$/.test(p));
const recording = (name: string, modified: string): File => new File([new Uint8Array([1, 2, 3])], name, { lastModified: new Date(modified).getTime() });
async function choose(panel: Panel, file: File): Promise<void> {
	const input = panel.get("input.lc-file-input");
	Object.assign(input, { files: [file] });
	input.dispatchEvent(new FakeEvent("change"));
	await tick();
}
async function recorded(app: AppUnderTest, panel: Panel, course: string, date: string): Promise<void> {
	await panel.type(course, date);
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(180));
	await tick();
	await panel.press(t("panel.stop"));
	await until("the end", () => app.plugin.session.status === "done");
	await tick(50);
}

describe("after a phone recording of another day, imported from the panel", () => {
	const OF_THAT_DAY = "Courses/Bio/2026-10-05.md";
	const PHONE = (): File => recording("2026-10-05 10.02.12.m4a", "2026-10-05T10:52:00");

	it("Open lecture note opens its note", async () => {
		today("2026-12-26T12:00:00");
		haveWhisper((n) => `Words of part ${n}.`);
		machine.audio = 20;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await choose(panel, PHONE());
		await written(app);
		await tick(50);
		app.app.workspace.activeFile = null;
		await panel.press(/^Open lecture note/);
		expect(app.app.workspace.activeFile?.path).toBe(OF_THAT_DAY);
	});

	it("Summarize summarizes it, and leaves today's summary alone", async () => {
		today("2026-12-26T12:00:00");
		haveWhisper((n) => `Sentence ${n} of the lecture about something long enough to be summarized by a model. `.repeat(6));
		haveOllama(SAID);
		machine.audio = 200;
		const TODAY = "Courses/Bio/2026-12-26.md";
		const app = await startPlugin({ files: { [TODAY]: lectureOnDisk({ date: "2026-12-26", transcript: LONG_TRANSCRIPT, summary: "My corrected summary." }) }, settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await choose(panel, PHONE());
		await written(app);
		await tick(50);
		await panel.press(/^Summarize/);
		await until("the summary", () => app.plugin.session.status !== "summarizing");
		await tick(100);
		expect(section(app.read(OF_THAT_DAY), "Summary")).toContain("Sorting lists.");
		expect(section(app.read(TODAY), "Summary")).toBe("My corrected summary.");
		// Another lecture typed after it is meant at once.
		await panel.type("Bio", "2026-12-26");
		app.app.workspace.activeFile = null;
		await panel.press(/^Open lecture note/);
		expect(app.app.workspace.activeFile?.path).toBe(TODAY);
	});

	it("a name with the day first is read so where the language writes it so", async () => {
		today("2026-12-26T12:00:00");
		environment.language = "de";
		haveWhisper("Worte");
		machine.audio = 30;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await choose(panel, recording("05.10.2026 Analysis.m4a", "2026-12-26T11:00:00"));
		await until("the end", () => app.plugin.session.status === "done");
		expect(lectures(app)).toEqual([OF_THAT_DAY]);
	});
});

describe("the times in the panel's summary of another lecture", () => {
	const CHEM = "Courses/Chemistry/2026-08-30.md";
	it.each(["the command on the open note", "the panel's Summarize"])("play that lecture: %s", async (how) => {
		haveWhisper((n) => `Sentence ${n} of the lecture about something.`);
		haveOllama(SAID);
		const app = await startPlugin({
			settings: { summarizeOnStop: false, batterySaver: false },
			files: {
				[CHEM]: lectureOnDisk({ course: "Chemistry", date: "2026-08-30", transcript: `![[Chemistry 2026-08-30.webm]]\n\n${LONG_TRANSCRIPT}` }),
				"Courses/Chemistry/attachments/Chemistry 2026-08-30.webm": new Uint8Array([1, 2, 3]),
			},
		});
		const panel = await app.panel();
		await recorded(app, panel, "Biology", "2026-09-01");
		if (how.startsWith("the command")) {
			app.open(CHEM);
			await app.command("summarize-lecture-note");
		} else {
			await panel.type("Chemistry", "2026-08-30");
			await panel.press(/^Summarize/);
		}
		await until("the summary", () => app.plugin.session.status !== "summarizing");
		await tick(100);
		expect(app.read(CHEM)).toContain("Sorting lists.");
		const last = environment.rendered.at(-1);
		expect(last?.sourcePath).toBe(CHEM);
		expect(new TimestampLinks(app.plugin).audioFileOf(last?.sourcePath ?? "")?.path).toBe("Courses/Chemistry/attachments/Chemistry 2026-08-30.webm");
	});
});

describe("the panel was open overnight", () => {
	it("a file without a day in its name goes to the day that was typed last night", async () => {
		today("2026-12-25T21:00:00");
		haveWhisper((n) => `Words of part ${n}.`);
		machine.audio = 20;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-10-05");
		vi.setSystemTime(new Date("2026-12-26T09:00:00"));
		await choose(panel, recording("Lecture 5.m4a", "2026-12-20T10:52:00"));
		await written(app);
		expect(panel.date.value).toBe("2026-10-05");
		expect(lectures(app)).toEqual(["Courses/Bio/2026-10-05.md"]);
	});

	it("captions go to today when no day was typed", async () => {
		today("2026-12-25T21:00:00");
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		vi.setSystemTime(new Date("2026-12-26T09:00:00"));
		await choose(panel, new File(["WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello there.\n\n00:00:05.000 --> 00:00:09.000\nAnd on.\n"], "cap.vtt"));
		await tick(100);
		expect(lectures(app)).toEqual(["Courses/Bio/2026-12-26.md"]);
	});
});

describe("the line of a lecture note that was given a title", () => {
	const course = "Courses/Bio/Bio.md";
	const lines = (app: AppUnderTest): string[] => app.read(course).split("\n").filter((l) => l.startsWith("- [["));

	it("stays one line when Obsidian has shortened its link, also after the course note is rebuilt", async () => {
		haveWhisper((n) => `Sentence ${n} of the lecture about something long enough to be summarized by a model.`);
		haveOllama(SAID);
		const app = await startPlugin({ settings: { summarizeOnStop: false, batterySaver: false } });
		const panel = await app.panel();
		await recorded(app, panel, "Bio", "2026-03-02");
		const note = app.app.vault.getFileByPath("Courses/Bio/2026-03-02.md");
		await app.app.vault.rename(note as never, "Courses/Bio/2026-03-02 Enzymes.md");
		// The shortest form, which Obsidian writes when it updates the links after a rename.
		await app.write(course, app.read(course).replace("[[Courses/Bio/2026-03-02|", "[[2026-03-02 Enzymes|"));
		await tick(20);
		await panel.press(/^Summarize/);
		await until("the summary", () => app.plugin.session.status !== "summarizing");
		await tick(100);
		expect(lines(app)).toEqual(["- [[2026-03-02 Enzymes|2026-03-02 lecture]] — Sorting lists."]);
		await app.command("rebuild-course-index");
		await tick(100);
		expect(lines(app)).toEqual(["- [[2026-03-02 Enzymes|2026-03-02 lecture]] — Sorting lists."]);
	});

	it("gets its sentence when the day stands only in the note's properties", async () => {
		haveOllama(SAID);
		const note = "Courses/Bio/Enzymes.md";
		const app = await startPlugin({ files: { [note]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }), [course]: "## Lectures\n\n### 2026-03-02\n\n- [[Courses/Bio/Enzymes|2026-03-02 lecture]]\n\n## TODO\n" } });
		app.open(note);
		await app.command("summarize-lecture-note");
		await tick(200);
		expect(lines(app)).toEqual(["- [[Courses/Bio/Enzymes|2026-03-02 lecture]] — Sorting lists."]);
	});

	it("is not a link to another course's lecture of the same day", async () => {
		haveOllama(SAID);
		const note = "Courses/Bio/2026-03-02.md";
		const compared = "- [[Courses/Chem/2026-03-02|compare with this]]";
		const app = await startPlugin({
			files: { [note]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }), "Courses/Chem/2026-03-02.md": lectureOnDisk({ course: "Chem" }), [course]: `${compared}\n\n## Lectures\n\n### 2026-03-02\n\n- [[Courses/Bio/2026-03-02|2026-03-02 lecture]]\n\n## TODO\n` },
		});
		app.open(note);
		await app.command("summarize-lecture-note");
		await tick(200);
		expect(lines(app)).toEqual([compared, "- [[Courses/Bio/2026-03-02|2026-03-02 lecture]] — Sorting lists."]);
	});
});

describe("several recordings in the inbox", () => {
	const advance = async (seconds: number): Promise<void> => {
		for (let i = 0; i < seconds * 4; i++) await vi.advanceTimersByTimeAsync(250);
	};
	const clock = (): void => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], now: new Date("2026-03-02T11:30:00") });
	const shown = (words: string) => environment.notices.find((n) => !n.hidden && n.text.includes(words))?.messageEl;
	const onScreen = (): string => environment.notices.filter((n) => !n.hidden).map((n) => n.text).join("\n");
	const settings = { recordingInboxFolder: "Inbox", classSchedule: "Bio = Mon 10:00-10:50" };

	it("when only the summary fails, the message says so, and the next recording is offered", async () => {
		clock();
		haveWhisper((n) => `Sentence ${n} of the lecture about something long enough to be summarized by a model. `.repeat(6));
		haveOllama("x");
		answer(/\/api\/chat$/, () => ({ status: 500, json: { error: "model requires more system memory (9.1 GiB) than is available (5.2 GiB)" } }));
		machine.audio = 200;
		const app = await startPlugin({ files: { "Inbox/readme.md": "x", "Inbox/Recording 20260302 100200.m4a": "a", "Inbox/Recording 20260223 100200.m4a": "b" }, settings: { ...settings, summarizeOnStop: true } });
		await advance(30);
		await app.press(t("inbox.look"), shown("2 recordings"));
		await advance(3);
		app.buttons().filter((b) => b.textContent === t("inbox.transcribe")).at(-1)?.click();
		await advance(40);
		expect(app.has("Courses/Bio/2026-02-23.md")).toBe(true);
		expect(app.notices()).not.toContain("Could not transcribe");
		expect(app.notices()).toContain("model requires more system memory");
		expect(onScreen()).toContain("Recording 20260302 100200");
	});

	it("nobody is asked about the others in the middle of a class", async () => {
		clock();
		haveWhisper();
		machine.audio = 60;
		let n = 0;
		answer(/\/inference$/, () => (++n === 1 ? new Promise(() => undefined) : { json: { text: "Said.", segments: [{ start: 0, end: 5, text: "Said." }] } }));
		const app = await startPlugin({
			files: { "Inbox/readme.md": "x", "Inbox/Recording 20260302 100200.m4a": "a", "Inbox/Recording 20260223 100200.m4a": "b", "Inbox/Recording 20260216 100200.m4a": "c" },
			settings: { ...settings, summarizeOnStop: false },
		});
		await advance(30);
		await app.press(t("inbox.look"), shown("3 recordings"));
		await advance(3);
		app.buttons().find((b) => b.textContent === t("inbox.transcribe"))?.click();
		await advance(5);
		const panel = await app.panel();
		await panel.type("Chem");
		await panel.press(t("panel.record"));
		await advance(8);
		expect([app.plugin.session.status, app.plugin.session.course]).toEqual(["recording", "Chem"]);
		expect(onScreen()).not.toContain("recordings are waiting");
		machine.recorder?.hear(speech(30));
		await advance(60);
		await panel.press(t("panel.stop"));
		await advance(60);
		expect(onScreen()).toContain("2 recordings are waiting");
	});
});
