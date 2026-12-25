// Slides: fetched from Canvas or Moodle, chosen by the student, added by hand, read, linked to the
// transcript and used by the summary.

import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, requestsTo, speech } from "./fake-machine";
import { CANVAS, haveCanvas, haveMoodle, MOODLE, pdf, PHOTOSYNTHESIS, readablePdfs, SORTING } from "./fake-campus";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { toISODate } from "../src/core/notes";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const BIO = { id: 5, name: "Bio", code: "BIO1", decks: [SORTING, PHOTOSYNTHESIS] };
const settled = (app: AppUnderTest) => until("the notices to go", () => app.stuckNotices().length === 0);

describe("Choose slides for this lecture note", () => {
	it("puts the deck that fits the transcript on top and ticked; attaching writes it into the note", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "Mine." }) }, settings: { ...CANVAS } });
		app.open(NOTE);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		const rows = app.modal.contentEl.querySelectorAll(".lc-picker-row");
		expect(rows.map((r) => r.querySelector(".lc-picker-name")?.textContent)).toEqual(["Week 3 Sorting.pdf", "Week 7 Photosynthesis.pdf"]);
		expect(rows.map((r) => r.querySelector("input")?.checked)).toEqual([true, false]);
		await app.press(t("pick.attach"));
		await until("the slides", () => section(app.read(NOTE), "Slides").includes("Week 3 Sorting.pdf"));
		await until("the links", () => section(app.read(NOTE), "Transcript").includes("#page="));
		const slides = section(app.read(NOTE), "Slides");
		expect(slides).toMatch(/!\[\[[^\]]*Week 3 Sorting\.pdf\]\]/);
		expect(slides).toContain("--- Page 2 ---");
		expect(slides).toContain("neighbours swaps comparisons");
		expect(slides).not.toContain("Photosynthesis");
		expect(app.paths().filter((p) => p.endsWith(".pdf"))).toHaveLength(1);
		// The paragraphs of the transcript are linked to their pages; the rest of the note is as it was.
		const transcript = section(app.read(NOTE), "Transcript");
		// Where a slide begins, not at every paragraph.
		expect(transcript).toMatch(/Good morning[^\n]* · \[\[Week 3 Sorting\.pdf#page=2\|slide 2\]\]\n/);
		expect(transcript).toMatch(/Merge sort splits[^\n]* · \[\[Week 3 Sorting\.pdf#page=3\|slide 3\]\]\n/);
		expect(section(app.read(NOTE), "My notes")).toBe("Mine.");
	});

	it("skipped, leaves the note as it is", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: { ...CANVAS } });
		const before = app.read(NOTE);
		app.open(NOTE);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.skip"));
		await settled(app);
		expect(app.read(NOTE)).toBe(before);
	});

	it("reads each deck once: the second time nothing is downloaded that was read before", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: { ...CANVAS } });
		app.open(NOTE);
		for (let i = 0; i < 2; i++) {
			await app.command("choose-slides");
			await until("the picker", () => app.modals.length === 1);
			await app.press(t("pick.skip"));
			await settled(app);
		}
		expect(requestsTo("/download/")).toHaveLength(2);
	});

	it("a damaged list of decks that were read is made anew", async () => {
		haveCanvas([BIO]);
		const cache = ".obsidian/plugins/lecture-companion/slide-cache.json";
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: CANVAS });
		await app.app.vault.adapter.write(cache, "{ not json");
		app.open(NOTE);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.attach"));
		await until("the slides", () => section(app.read(NOTE), "Slides").includes("Week 3 Sorting.pdf"));
		expect(Object.keys((JSON.parse(await app.app.vault.adapter.read(cache)) as { entries: object }).entries)).toHaveLength(2);
	});

	it("a deck that cannot be downloaded again is named, and the note says that it has no slides", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: CANVAS });
		app.open(NOTE);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		answer(/school\.example\/download/, () => ({ status: 500, text: "Internal error" }));
		await app.press(t("pick.attach"));
		await until("the reason", () => app.notices().includes("Week 3 Sorting.pdf:"));
		expect(section(app.read(NOTE), "Slides")).toBe("_No slides yet._");
		expect(section(app.read(NOTE), "Transcript")).toBe(LONG_TRANSCRIPT);
	});

	it("without a course site, or for a course the site does not know, says what to do", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() } });
		app.open(NOTE);
		await app.command("choose-slides");
		expect(app.notices()).toContain(t("slides.noSite"));
		app.unload();
		haveCanvas([{ id: 9, name: "Quantum chemistry" }]);
		const other = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, settings: { ...CANVAS } });
		other.open(NOTE);
		await other.command("choose-slides");
		await until("the reason", () => other.notices().includes("No course on"));
	});
});

describe("after a recording", () => {
	const lecture = async (app: AppUnderTest): Promise<void> => {
		haveWhisper("Bubble sort compares neighbours and swaps them when they are out of order; merge sort splits the list in halves and merges the sorted pieces.");
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(90));
		await panel.press(t("panel.stop"));
	};
	const done = (app: AppUnderTest) => until("the end", () => app.plugin.session.status === "done");

	it("“ask” shows the picker, and the summary gets the slides that were chosen", async () => {
		haveCanvas([BIO]);
		let prompt = "";
		haveOllama(({ messages }) => {
			prompt += messages.map((m) => m.content).join("\n");
			return "Sorted.";
		});
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "ask" } });
		await lecture(app);
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.attach"));
		await done(app);
		expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
		expect(prompt).toContain("splits halves merges sorted pieces recursion");
	});

	it("“always” takes the best one without asking", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always", summarizeOnStop: false } });
		await lecture(app);
		await done(app);
		expect(app.modals).toEqual([]);
		expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
	});

	it("“auto” attaches the clear winner without asking", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "auto", summarizeOnStop: false } });
		await lecture(app);
		await done(app);
		expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
	});

	it("“off” asks the course site for nothing", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "off", summarizeOnStop: false } });
		await lecture(app);
		await done(app);
		expect(requestsTo("/files")).toEqual([]);
		expect(section(app.read(NOTE), "Slides")).toBe("_No slides yet._");
	});

	it("“Attach and stop asking” is remembered", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "ask", summarizeOnStop: false } });
		await lecture(app);
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.auto"));
		await done(app);
		expect(app.saved().slideMatching).toBe("auto");
		expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
	});

	it("a course site that is down does not cost the lecture", async () => {
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always", summarizeOnStop: false } });
		await lecture(app);
		await done(app);
		expect(app.read(NOTE)).toContain("Bubble sort compares neighbours");
		expect(app.notices()).toContain(t("notice.slidesFailed", { reason: "" }).trim());
		await settled(app);
	});
});

describe("Pull today's slides", () => {
	const TODAY = toISODate();
	const fresh = { ...SORTING, updated: `${TODAY}T08:00:00` };

	it("makes today's note for a course with new files, and remembers the day", async () => {
		haveCanvas([{ ...BIO, decks: [fresh, PHOTOSYNTHESIS] }, { id: 6, name: "Chem", decks: [] }]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always" } });
		await app.command("pull-canvas-slides");
		await until("the end", () => app.notices().includes("Attached:"));
		expect(section(app.read(`Courses/Bio/${TODAY}.md`), "Slides")).toContain("Week 3 Sorting.pdf");
		expect(app.paths().some((p) => p.startsWith("Courses/Chem"))).toBe(false);
		await until("the day", () => app.saved().lastCanvasPull === TODAY);
	});

	it("says when there is nothing new, and why it failed", async () => {
		haveCanvas([{ ...BIO, decks: [PHOTOSYNTHESIS] }]);
		const app = await startPlugin({ settings: { ...CANVAS } });
		await app.command("pull-canvas-slides");
		await until("the answer", () => app.notices().includes(t("slides.noneNew")));
		app.unload();
		const wrong = await startPlugin({ settings: { ...CANVAS, canvasToken: "old-token" } });
		await wrong.command("pull-canvas-slides");
		await until("the reason", () => /failed/.test(wrong.notices()));
		await settled(wrong);
		expect(wrong.saved().lastCanvasPull ?? "").toBe("");
	});

	it("pulled twice, attaches each deck once", async () => {
		haveCanvas([{ ...BIO, decks: [fresh] }]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "off" } });
		for (let i = 0; i < 2; i++) {
			app.clearNotices();
			await app.command("pull-canvas-slides");
			await until("the end", () => app.notices() !== "" && app.stuckNotices().length === 0);
		}
		expect(section(app.read(`Courses/Bio/${TODAY}.md`), "Slides").split("![[Week 3 Sorting.pdf")).toHaveLength(2);
	});

	it("by itself once a day when that is switched on", async () => {
		haveCanvas([{ ...BIO, decks: [fresh] }]);
		const app = await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, slideMatching: "always" } });
		await until("the pull", () => app.saved().lastCanvasPull === TODAY);
		app.unload();
		machine.requests.length = 0;
		await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, lastCanvasPull: TODAY, slideMatching: "always" } });
		await tick(50);
		expect(requestsTo("/files")).toEqual([]);
	});

	it("a deck that cannot be downloaded is named; the others are attached", async () => {
		haveCanvas([{ ...BIO, decks: [fresh, { ...PHOTOSYNTHESIS, updated: `${TODAY}T09:00:00`, broken: true }] }]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "off" } });
		await app.command("pull-canvas-slides");
		await until("the end", () => /error/i.test(app.notices()));
		expect(section(app.read(`Courses/Bio/${TODAY}.md`), "Slides")).toContain("Week 3 Sorting.pdf");
	});
});

describe("Moodle", () => {
	it("gives decks as Canvas does, and its token never gets into the vault", async () => {
		haveMoodle([BIO]);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, settings: { ...MOODLE } });
		app.open(NOTE);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.attach"));
		await until("the slides", () => section(app.read(NOTE), "Slides").includes("Week 3 Sorting.pdf"));
		await settled(app);
		const inVault = app.paths().map((p) => app.read(p)).join("\n");
		expect(inVault).not.toContain("test-token");
	});
});

describe("a PowerPoint deck from the site", () => {
	const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
	const deck = { ...SORTING, name: "Week 3 Sorting.pptx", type: PPTX, updated: `${toISODate()}T08:00:00` };
	const pull = async (settings = {}): Promise<AppUnderTest> => {
		haveCanvas([{ ...BIO, decks: [deck] }]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always", ...settings } });
		await app.command("pull-canvas-slides");
		await until("the end", () => app.notices().includes("Attached:"));
		return app;
	};

	it("is saved as a PDF when there is a program that can make one", async () => {
		machine.converter = { kind: "powerpoint", path: "powerpnt" };
		const app = await pull();
		expect(app.paths().filter((p) => /\.(?:pdf|pptx)$/.test(p)).map((p) => p.split(".").pop())).toEqual(["pdf"]);
	});

	it("keeps the original beside it when asked to", async () => {
		machine.converter = { kind: "powerpoint", path: "powerpnt" };
		const app = await pull({ keepPptx: true });
		expect(app.paths().filter((p) => /\.(?:pdf|pptx)$/.test(p)).map((p) => p.split(".").pop()).sort()).toEqual(["pdf", "pptx"]);
	});

	it("stays a .pptx when there is none, or when the conversion fails", async () => {
		const app = await pull();
		expect(app.paths().some((p) => p.endsWith(".pptx"))).toBe(true);
		app.unload();
		machine.converter = { kind: "powerpoint", path: "powerpnt" };
		machine.convertError = "PowerPoint is busy";
		const failed = await pull();
		expect(failed.paths().some((p) => p.endsWith(".pptx"))).toBe(true);
		expect(failed.notices()).toContain("PowerPoint is busy");
	});
});

describe("a deck the student puts into the note", () => {
	const own = { "Courses/Bio/attachments/My deck.pdf": pdf("Sorting", "Bubble sort\nneighbours swaps out of order", "Merge sort\nsplits halves merges pieces") };

	it("is read and linked by “Link transcript paragraphs to slides”, without any course site", async () => {
		readablePdfs();
		const app = await startPlugin({ files: { ...own, [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, slides: "![[My deck.pdf]]" }) } });
		app.open(NOTE);
		await app.command("align-slides");
		await until("the links", () => section(app.read(NOTE), "Transcript").includes("#page=2"));
		const slides = section(app.read(NOTE), "Slides");
		expect(slides).toContain("![[My deck.pdf]]");
		expect(slides).toContain("--- Page 3 ---");
		expect(app.notices()).toMatch(/linked to/);
		// Once more changes nothing.
		const now = app.read(NOTE);
		await app.command("align-slides");
		await tick(50);
		expect(app.read(NOTE)).toBe(now);
		expect(machine.requests).toEqual([]);
	});

	it("switched off, is left alone", async () => {
		readablePdfs();
		const app = await startPlugin({ files: { ...own, [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, slides: "![[My deck.pdf]]" }) }, settings: { readOwnSlides: false } });
		app.open(NOTE);
		await app.command("align-slides");
		await until("the answer", () => app.notices().includes(t("slides.noText")));
		expect(section(app.read(NOTE), "Slides")).toBe("![[My deck.pdf]]");
	});

	it("that has no text in it is named", async () => {
		readablePdfs();
		const app = await startPlugin({ files: { "Courses/Bio/attachments/Scan.pdf": pdf("", ""), [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, slides: "![[Scan.pdf]]" }) } });
		app.open(NOTE);
		await app.command("align-slides");
		await until("the answer", () => app.notices().includes(t("slides.unread", { list: "Scan.pdf" })));
	});

	it("dropped in during the recording, is read before the summary", async () => {
		readablePdfs();
		haveWhisper("Bubble sort compares neighbours and swaps them when they are out of order; merge sort splits the list in halves and merges the sorted pieces.");
		let prompt = "";
		haveOllama(({ messages }) => {
			prompt += messages.map((m) => m.content).join("\n");
			return "Sorted.";
		});
		const app = await startPlugin({ files: own });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(90));
		await app.write(NOTE, app.read(NOTE).replace("_No slides yet._", "![[My deck.pdf]]"));
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		expect(prompt).toContain("splits halves merges pieces");
		expect(section(app.read(NOTE), "Slides")).toContain("![[My deck.pdf]]");
	});
});

describe("Pull slides for a date", () => {
	it("asks for the date", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always" } });
		await app.command("pull-canvas-slides-for-date");
		await app.type("input", "2026-03-02");
		await app.press("Pull");
		await until("the slides", () => app.has(NOTE) && section(app.read(NOTE), "Slides").includes("Week 3 Sorting.pdf"));
		// Another day's files are not the pull of today.
		expect(app.saved().lastCanvasPull ?? "").toBe("");
	});
});

