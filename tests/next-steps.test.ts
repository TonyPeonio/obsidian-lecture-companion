// What a student sees next: the note one click away, the other recordings, the slides that are not on the
// site yet, a video page in place of a file, the schedule as it was understood, and a vault left as it was.
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine, speech } from "./fake-machine";
import { CANVAS, haveCanvas } from "./fake-campus";
import { environment } from "./obsidian-mock";
import type { FakeElement } from "./fake-dom";
import { t } from "../src/i18n";
import { rankSlides, type SlideCandidate } from "../src/core/match";
import { describeClass, parseWeeklySchedule } from "../src/core/schedule";
import { isVideoPage } from "../src/core/video-link";
import { SlidePickerModal } from "../src/slide-picker";
import { toISODate } from "../src/core/notes";

afterEach(() => vi.useRealTimers());

/** The notice on the screen that says this. */
const shown = (words: string): FakeElement | undefined => environment.notices.find((n) => !n.hidden && n.text.includes(words))?.messageEl;

describe("the notice after a lecture", () => {
	it("opens the note", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await panel.press(t("panel.record"));
		await until("recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(30));
		await tick(30);
		await panel.press(t("panel.stop"));
		await until("the notice", () => shown("ecture note written") !== undefined);
		app.app.workspace.activeFile = null;
		shown("ecture note written")?.querySelector("a")?.click();
		await tick();
		expect(app.app.workspace.activeFile).toMatchObject({ path: `Courses/Bio/${toISODate()}.md` });
		expect(shown("ecture note written")).toBeUndefined();
	});
});

describe("several recordings in the inbox", () => {
	it("when one is done, the others are asked about again; an answered one is not", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"], now: new Date("2026-03-02T11:30:00") });
		const advance = async (seconds: number): Promise<void> => {
			for (let i = 0; i < seconds * 4; i++) await vi.advanceTimersByTimeAsync(250);
		};
		haveWhisper();
		machine.audio = 60;
		const app = await startPlugin({
			files: { "Inbox/readme.md": "x", "Inbox/Recording 20260302 100200.m4a": "a", "Inbox/Recording 20260223 100200.m4a": "b", "Inbox/Recording 20260216 100200.m4a": "c" },
			settings: { recordingInboxFolder: "Inbox", classSchedule: "Bio = Mon 10:00-10:50", summarizeOnStop: false },
		});
		await advance(30);
		await app.press(t("inbox.look"), shown("3 recordings"));
		await advance(3);
		app.buttons().find((b) => b.textContent === t("inbox.transcribe"))?.click();
		for (let i = 0; i < 60 && !app.notices().includes("ote written"); i++) await advance(1);
		await advance(5);
		expect(shown("2 recordings are waiting")).toBeDefined();
		await app.press(t("inbox.notNow"), shown("2 recordings"));
		await advance(30);
		expect(shown("recordings are waiting")).toBeUndefined();
	});
});

describe("slides that are not on the site yet", () => {
	const deck = (id: number, name: string, text: string): SlideCandidate => ({ id, name, text: `--- Page 1 ---\n${text}`, updatedAt: "2026-09-01T00:00:00Z" });
	const said = "Today we look at bubble sort. Bubble sort compares neighbouring elements and swaps them, pass after pass, until the list is sorted. Merge sort divides the list and merges the sorted halves.";
	const other = deck(1, "Week 2 Photosynthesis.pdf", "Chlorophyll absorbs light\nThe Calvin cycle fixes carbon\nStomata and gas exchange\nLight reactions in the thylakoid\nlist of plants");
	it("a deck that shares next to nothing with the lecture is listed and not ticked", () => {
		const ranked = rankSlides(said, [other], { previousNames: [] });
		expect(ranked.map((r) => r.selected)).toEqual([false]);
	});
	it("the deck of the lecture is ticked", () => {
		const ranked = rankSlides(said, [other, deck(2, "Week 3 Sorting.pdf", "Bubble sort\ncompares neighbouring elements\nswaps them\nMerge sort\ndivides the list\nmerges sorted halves")], { previousNames: [] });
		expect(ranked.filter((r) => r.selected).map((r) => r.id)).toEqual([2]);
	});
	it("the list says what to do when nothing fits, and where slides from elsewhere go", async () => {
		const app = await startPlugin();
		const ask = new SlidePickerModal(app.app as never, "Bio", "2026-09-01", rankSlides(said, [other], { previousNames: [] }), true).ask();
		expect(app.modal.contentEl.textContent).toContain(t("pick.hintNone", { command: t("cmd.chooseSlides") }));
		expect(app.modal.contentEl.textContent).toContain(t("pick.notHere"));
		await app.press(t("pick.skip"));
		expect(await ask).toBeNull();
	});
	it("the first reading of a course counts the files", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, name: `Week ${i + 1}.pdf`, updated: "2026-08-20T10:00:00Z", pages: [`Topic ${i + 1}`] })) }]);
		const note = "Courses/Bio/2026-09-01.md";
		const app = await startPlugin({
			files: { [note]: '---\ncourse: "Bio"\ndate: 2026-09-01\n---\n\n## Slides\n\n_No slides yet._\n\n## Transcript\n\n**[0:00]** Topic 3\n' },
			settings: { ...CANVAS },
		});
		const chosen = app.plugin.chooseSlidesForNote(note);
		await until("the list", () => app.modals.length === 1, 20_000);
		expect(app.notices()).toContain("(1 of 12)");
		expect(app.notices()).toContain("(12 of 12)");
		await app.press(t("pick.skip"));
		await chosen;
	});
});

describe("a link to a page that plays the recording", () => {
	it.each([
		["https://www.youtube.com/watch?v=abc", true],
		["https://youtu.be/abc", true],
		["https://vimeo.com/123", true],
		["https://uni.hosted.panopto.com/Panopto/Pages/Viewer.aspx?id=1", true],
		["https://uni.hosted.panopto.com/Panopto/Podcast/Download/1.mp4?mediaTargetType=videoPodcast", false],
		["https://us02web.zoom.us/rec/share/abc", true],
		["https://ssrweb.zoom.us/replay04/2026/recording.mp4?key=1", false],
		["https://echo360.org.uk/lesson/1/classroom", true],
		["https://mediaspace.uni.edu/media/t/1_abc", true],
		["https://school.example/lecture5.mp3", false],
		["https://school.example/files/42/download", false],
		["not an address", false],
	])("%s: %s", (address, page) => {
		expect(isVideoPage(address)).toBe(page);
	});
	it("asks for its captions, with the address filled in, and downloads nothing", async () => {
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-09-01");
		await app.command("transcribe-url");
		await app.type("input", "https://www.youtube.com/watch?v=abc");
		await app.press(t("url.go"));
		expect(app.modal.titleEl.textContent).toBe(t("captions.title"));
		expect(app.modal.contentEl.textContent).toContain(t("captions.noAudio"));
		expect(machine.requests).toEqual([]);
		await app.type("textarea", "0:00\nWelcome to the lecture on sorting\n0:42\nBubble sort compares neighbours\n");
		await app.press(t("captions.go"));
		await until("the note", () => app.has("Courses/Bio/2026-09-01.md"));
		await tick(50);
		expect(app.read("Courses/Bio/2026-09-01.md")).toContain("youtube.com/watch?v=abc");
	});
});

describe("the class schedule", () => {
	it("is shown as it was understood", () => {
		const { classes } = parseWeeklySchedule("Algorithms = TTh 2-3:15pm\nBio = Sun 23:30-23:59");
		expect(classes.map((c) => describeClass(c, "en-GB"))).toEqual(["Algorithms: Tue, Thu 14:00–15:15", "Bio: Sun 23:30–23:59"]);
		expect(classes.map((c) => describeClass(c, "de"))).toEqual(["Algorithms: Di, Do 14:00–15:15", "Bio: So 23:30–23:59"]);
	});
});

describe("a first install", () => {
	it("moves no note of the student's: the one beside a course's folder is theirs", async () => {
		const files = { "Courses/Biology.md": "My own overview\n", "Courses/Biology/reading.md": "[[Courses/Biology]]\n" };
		const app = await startPlugin({ files, settings: null });
		await tick(100);
		expect(app.read("Courses/Biology.md")).toBe(files["Courses/Biology.md"]);
		expect(app.read("Courses/Biology/reading.md")).toBe(files["Courses/Biology/reading.md"]);
	});
	it("the checklist says where the notes go", async () => {
		const app = await startPlugin();
		app.plugin.openSetup();
		await tick(20);
		expect(app.modal.contentEl.textContent).toContain(t("setup.where", { folder: "Courses" }));
	});
});
