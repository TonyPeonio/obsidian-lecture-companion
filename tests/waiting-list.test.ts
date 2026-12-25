// The lectures that wait to be finished: what the panel shows of them, and that each is finished by
// itself once what it waited for is there. And what a summary adds to the course's list of deadlines.

import { describe, expect, it, vi } from "vitest";
import { FakeBattery, page, startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine, requestsTo } from "./fake-machine";
import { CANVAS, haveCanvas, pdf, PHOTOSYNTHESIS, readablePdfs, SORTING } from "./fake-campus";
import { FakeEvent } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const WAITING = "lecture-companion-waiting-lectures";
const OPEN = "lecture-companion-open-recording";
const path = (day: number): string => `Courses/Bio/2026-03-0${day}.md`;
const entry = (day: number, owed: Partial<Record<"transcript" | "slides" | "summary", boolean>> = { summary: true }) => ({ path: path(day), course: "Bio", date: `2026-03-0${day}`, owed: { transcript: false, slides: false, summary: false, ...owed }, attempts: 0, addedAt: day });
const files = { [path(2)]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }), [path(3)]: lectureOnDisk({ date: "2026-03-03", transcript: LONG_TRANSCRIPT }), "Courses/Bio/Bio.md": "# Bio\n" };
const waiting = (app: AppUnderTest) => app.plugin.waiting?.list().map((e) => e.path) ?? [];

function fakeTime(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-03-04T12:00:00") });
}
async function advance(seconds: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(seconds * 1000);
	await tick();
}
async function unfold(app: AppUnderTest): Promise<Panel> {
	const panel = await app.panel();
	const list = panel.get(".lc-queue");
	Object.assign(list, { open: true });
	list.dispatchEvent(new FakeEvent("toggle"));
	return panel;
}

describe("the lectures that wait", () => {
	it("are finished by themselves shortly after the start, and leave the list", async () => {
		fakeTime();
		haveWhisper();
		haveOllama("### Overview\nTwo ways of sorting.");
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2), entry(3)] } });
		expect(waiting(app)).toHaveLength(2);
		await advance(5);
		expect(machine.requests.filter((r) => r.url.endsWith("/api/chat"))).toEqual([]);
		for (let i = 0; i < 40 && waiting(app).length; i++) await advance(5);
		expect(waiting(app)).toEqual([]);
		for (const day of [2, 3]) expect(section(app.read(path(day)), "Summary")).toContain("Two ways of sorting.");
		expect(app.app.loadLocalStorage(WAITING)).toBeFalsy();
	});

	it("without a chat model stay on the list, are not counted as failed, and nothing is said over and over", async () => {
		fakeTime();
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2)] } });
		await advance(3600);
		expect(waiting(app)).toEqual([path(2)]);
		expect(app.notices().split("\n").filter(Boolean).length).toBeLessThanOrEqual(1);
		expect(app.read(path(2))).toBe(files[path(2)]);
		haveOllama("### Overview\nLate, but there.");
		for (let i = 0; i < 60 && waiting(app).length; i++) await advance(30);
		expect(section(app.read(path(2)), "Summary")).toContain("Late, but there.");
	});

	// The level decides, plugged in or not, unless "No limits while charging" is on.
	it.each([[false, 0.6], [true, 0.25]])("on a low battery wait until it is charged (no limits while charging: %s)", async (batteryIgnoreWhenCharging, enough) => {
		fakeTime();
		haveOllama("### Overview\nPlugged in.");
		page.battery = new FakeBattery(0.2);
		const app = await startPlugin({ files, settings: { batteryIgnoreWhenCharging }, local: { [WAITING]: [entry(2)] } });
		await advance(600);
		expect(waiting(app)).toEqual([path(2)]);
		page.battery.set(enough, true);
		for (let i = 0; i < 40 && waiting(app).length; i++) await advance(5);
		expect(section(app.read(path(2)), "Summary")).toContain("Plugged in.");
	});

	/** A lecture of which only the sound is there: it was recorded on a low battery. */
	const audio = "Courses/Bio/attachments/Bio 2026-03-02.webm";
	const onlySound = { [path(2)]: lectureOnDisk({ transcript: "![[Bio 2026-03-02.webm]]\n\n**[0:00]** ⚠ Not transcribed (0:00–end)" }), [audio]: new Uint8Array(5000) };
	const SAID = "Merge sort splits the list into halves and merges the sorted pieces, by recursion. Bubble sort compares neighbours and swaps them whenever they are out of order, again and again, until nothing moves any more and the whole list is sorted.";
	const all = { transcript: true, slides: true, summary: true };
	const finish = async (app: AppUnderTest): Promise<void> => {
		for (let i = 0; i < 60 && waiting(app).length; i++) await advance(5);
		expect(waiting(app)).toEqual([]);
	};

	it.each([["always", true], ["auto", true], ["ask", false], ["off", false]] as const)("get the transcript, then slides (set to %s), then the summary, and nothing is asked", async (slideMatching, attached) => {
		fakeTime();
		haveWhisper(SAID);
		machine.audio = 60;
		haveCanvas([{ id: 5, name: "Bio", code: "BIO1", decks: [SORTING, PHOTOSYNTHESIS] }]);
		let prompt = "";
		haveOllama(({ messages }) => {
			prompt = messages.map((m) => m.content).join("\n");
			return "### Overview\nTwo ways of sorting.";
		});
		const app = await startPlugin({ files: onlySound, settings: { ...CANVAS, slideMatching }, local: { [WAITING]: [entry(2, all)] } });
		await finish(app);
		const md = app.read(path(2));
		expect(section(md, "Transcript")).toContain("Merge sort splits the list");
		expect(section(md, "Transcript")).not.toContain("⚠");
		expect(section(md, "Transcript")).toContain("![[Bio 2026-03-02.webm]]");
		expect(section(md, "Slides").includes("Week 3 Sorting.pdf")).toBe(attached);
		expect(section(md, "Transcript").includes("Week 3 Sorting.pdf#page=")).toBe(attached);
		expect(prompt.includes("splits halves merges sorted pieces recursion")).toBe(attached);
		expect(prompt).toContain("Merge sort splits the list");
		expect(section(md, "Summary")).toContain("Two ways of sorting.");
		expect(app.modals).toEqual([]);
	});

	it("use a deck the student has put into the note meanwhile", async () => {
		fakeTime();
		haveWhisper(SAID);
		machine.audio = 60;
		readablePdfs();
		haveOllama("### Overview\nx");
		const files = { ...onlySound, [path(2)]: onlySound[path(2)]?.replace("## Slides\n", "## Slides\n\n![[Mine.pdf]]\n") ?? "", "Courses/Bio/attachments/Mine.pdf": pdf("Sorting algorithms", "Merge sort splits halves merges sorted pieces recursion") };
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2, all)] } });
		await finish(app);
		expect(section(app.read(path(2)), "Slides")).toContain("Slide text: Mine");
		expect(section(app.read(path(2)), "Transcript")).toContain("Mine.pdf#page=2");
	});

	it("without their recording are given up after some tries, with a word about it, and the note is left", async () => {
		fakeTime();
		haveWhisper(SAID);
		haveOllama("### Overview\nx");
		const only = { [path(2)]: onlySound[path(2)] ?? "" };
		const app = await startPlugin({ files: only, local: { [WAITING]: [entry(2, { transcript: true })] } });
		for (let i = 0; i < 400 && waiting(app).length; i++) await advance(60);
		expect(waiting(app)).toEqual([]);
		expect(app.notices()).toContain("2026-03-02");
		expect(section(app.read(path(2)), "Transcript")).toContain("⚠ Not transcribed");
		expect(requestsTo("/inference")).toEqual([]);
	});

	it("a note that was deleted leaves the list and is not made again", async () => {
		fakeTime();
		haveOllama("x");
		const app = await startPlugin({ files: { [path(3)]: files[path(3)] ?? "" }, local: { [WAITING]: [entry(2)] } });
		await advance(120);
		expect(waiting(app)).toEqual([]);
		expect(app.has(path(2))).toBe(false);
	});

	it("follow their note when it is renamed", async () => {
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2)] } });
		const file = app.app.vault.getFileByPath(path(2));
		if (file) await app.app.vault.rename(file, "Courses/Bio/2026-03-08.md");
		await tick();
		expect(waiting(app)).toEqual(["Courses/Bio/2026-03-08.md"]);
	});
});

describe("their list in the panel", () => {
	it("is not there when nothing waits", async () => {
		const app = await startPlugin({ files });
		expect((await app.panel()).sees(".lc-queue")).toBe(false);
	});

	it("names each, opens its note, and takes one off", async () => {
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2, { transcript: true, summary: true }), entry(3)] } });
		const panel = await unfold(app);
		expect(panel.text(".lc-queue-line")).toContain(t("panel.queueCount", { lectures: t("count.lectures", { count: 2 }) }));
		const rows = panel.el.querySelectorAll(".lc-queue-row");
		expect(rows.map((r) => r.querySelector(".lc-queue-open")?.textContent)).toEqual(["Bio 2026-03-02", "Bio 2026-03-03"]);
		expect(rows[0]?.querySelector(".lc-queue-owed")?.textContent).toContain(t("panel.stepTranscript"));
		rows[1]?.querySelector(".lc-queue-open")?.click();
		await tick();
		expect(app.app.workspace.activeFile?.path).toBe(path(3));
		rows[0]?.querySelector(".lc-queue-remove")?.click();
		await tick();
		expect(waiting(app)).toEqual([path(3)]);
		expect(panel.el.querySelectorAll(".lc-queue-row")).toHaveLength(1);
		expect(app.read(path(2))).toBe(files[path(2)]);
		panel.el.querySelector(".lc-queue-remove")?.click();
		await tick();
		expect(panel.sees(".lc-queue")).toBe(false);
	});

	it("the command opens it", async () => {
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2)] } });
		await app.command("show-waiting");
		const panel = await app.panel();
		expect(panel.sees(".lc-queue")).toBe(true);
		expect(panel.el.querySelectorAll(".lc-queue-row")).toHaveLength(1);
	});

	it("“Catch up waiting lectures now” does not look at the battery, and says when there is nothing", async () => {
		haveOllama("### Overview\nNow.");
		page.battery = new FakeBattery(0.1);
		const app = await startPlugin({ files, local: { [WAITING]: [entry(2)] } });
		await app.command("catch-up-waiting");
		await until("the summary", () => waiting(app).length === 0);
		expect(section(app.read(path(2)), "Summary")).toContain("Now.");
		await app.command("catch-up-waiting");
		expect(app.notices()).toContain(t("notice.noneWaiting"));
	});
});

describe("a recording that was cut off", () => {
	it("while the plugin was just updated is looked at half a minute later, not at once", async () => {
		fakeTime();
		const audio = "Courses/Bio/attachments/Bio 2026-03-02.webm";
		const app = await startPlugin({
			files: { ...files, [path(2)]: lectureOnDisk({ transcript: "**[0:00]** Hello." }), [audio]: new Uint8Array(5000) },
			local: { [OPEN]: { audioPath: audio, notePath: path(2), course: "Bio", date: "2026-03-02", transcribedSec: 10, closingAt: Date.now() - 1000 } },
		});
		await advance(5);
		expect(app.read(path(2))).not.toContain("⚠");
		await advance(60);
		expect(section(app.read(path(2)), "Transcript")).toContain("⚠ Not transcribed");
		expect(section(app.read(path(2)), "Transcript")).toContain("![[Bio 2026-03-02.webm]]");
		expect(app.app.loadLocalStorage(OPEN)).toBeFalsy();
	});
});

describe("deadlines from a summary", () => {
	const SUMMARY = "### Overview\nSorting.\n\n### Announcements and deadlines\n- Homework 3 is due on Friday [1:10]\n- The exam is on 12 April [2:31]";

	it("go to the course's list once, with a link back; what is deleted there stays deleted", async () => {
		haveOllama(SUMMARY);
		const app = await startPlugin({ files });
		const asked = (): number => machine.requests.filter((r) => r.url.endsWith("/api/chat")).length;
		const summarize = async (): Promise<void> => {
			const before = asked();
			await app.open(path(2));
			await app.command("summarize-lecture-note");
			// Not only "nothing is busy": that is so before it has begun, too.
			await until("the summary", () => asked() > before && !app.plugin.session.isBusy);
			await tick(20);
		};
		await summarize();
		const list = (): string[] => app.read("Courses/Bio/Bio.md").split("\n").filter((l) => /^- \[.\]/.test(l));
		await until("the list", () => list().length === 2);
		expect(list()[0]).toMatch(/^- \[ \] Homework 3 is due on Friday.*\[\[.*2026-03-02/);
		await summarize();
		expect(list()).toHaveLength(2);
		await app.write("Courses/Bio/Bio.md", app.read("Courses/Bio/Bio.md").split("\n").filter((l) => !l.includes("exam")).join("\n"));
		await summarize();
		expect(list()).toHaveLength(1);
	});

	it("switched off, leaves the course note alone", async () => {
		haveOllama(SUMMARY);
		const app = await startPlugin({ files, settings: { deadlinesToTodo: false } });
		await app.open(path(2));
		await app.command("summarize-lecture-note");
		await until("the end", () => section(app.read(path(2)), "Summary").includes("Homework 3"));
		await tick(20);
		expect(app.read("Courses/Bio/Bio.md")).not.toContain("- [ ]");
	});
});

