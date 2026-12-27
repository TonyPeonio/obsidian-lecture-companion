// What is pulled before class, and the lecture of that day.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine, requestsTo, speech } from "./fake-machine";
import { CANVAS, haveCanvas, pdf, PHOTOSYNTHESIS, SORTING, type Deck } from "./fake-campus";
import { lectureOnDisk, section } from "./notes-on-disk";
import { addDays, startOfDay, toISODate } from "../src/core/notes";
import { t } from "../src/i18n";

const TODAY = toISODate();
const NOTE = `Courses/Bio/${TODAY}.md`;
const now = startOfDay(TODAY);
const at = (days: number) => new Date(addDays(now, days).getTime() + 3600_000).toISOString();
const SAID = "Bubble sort compares neighbours and swaps them when they are out of order; merge sort splits the list in halves and merges the sorted pieces.";
const HOMEWORK: Deck = { id: 31, name: "Homework 4.pdf", updated: at(0), pages: ["Homework 4 due Friday\nProblem 1: prove that the sum of two even numbers is even"] };
const decks = (app: AppUnderTest) => [...section(app.read(NOTE), "Slides").matchAll(/!\[\[(?:.*\/)?([^\]/]+)\]\]/g)].map((m) => m[1]);
const lecture = async (app: AppUnderTest) => {
	haveWhisper(SAID);
	const panel = await app.panel();
	await panel.type("Bio", TODAY);
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(90));
	await panel.press(t("panel.stop"));
	await until("the end", () => app.plugin.session.status === "done");
};
const pull = async (app: AppUnderTest) => {
	await until("the pull", () => app.saved().lastCanvasPull === TODAY);
	await until("the notices to go", () => app.stuckNotices().length === 0);
};

describe("only a homework sheet is new, and there was no class", () => {
	for (const mode of ["ask", "auto"] as const) {
		it(`${mode}: no lecture note is made and none is listed`, async () => {
			haveCanvas([{ id: 5, name: "Bio", decks: [{ ...SORTING, updated: at(-5) }, HOMEWORK] }]);
			const app = await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, slideMatching: mode } });
			if (mode === "ask") {
				await until("the picker", () => app.modals.length === 1);
				await app.press(t("pick.skip"));
			}
			await pull(app);
			await tick(30);
			expect(app.paths().filter((p) => p.startsWith("Courses"))).toEqual([]);
		});
	}
	it("always: the homework sheet is filed", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [{ ...SORTING, updated: at(-5) }, HOMEWORK] }]);
		const app = await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, slideMatching: "always", summarizeOnStop: false } });
		await pull(app);
		expect(decks(app)).toEqual(["Homework 4.pdf"]);
	});

	it("a deck whose name was taken in the folder is not attached a second time after the lecture, nor by a second pull", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [{ ...SORTING, name: "slides.pdf", updated: at(0) }, { ...PHOTOSYNTHESIS, updated: at(-5) }] }]);
		const app = await startPlugin({ files: { "Courses/Bio/attachments/slides.pdf": pdf("last week") }, settings: { ...CANVAS, autoPullDaily: true, slideMatching: "always", summarizeOnStop: false } });
		await pull(app);
		await lecture(app);
		expect(decks(app)).toEqual(["slides 1.pdf"]);
		app.clearNotices();
		await app.command("pull-canvas-slides");
		await until("the end", () => app.notices() !== "" && app.stuckNotices().length === 0);
		expect(decks(app)).toEqual(["slides 1.pdf"]);
	});

	// Guard: a new deck still makes the note, with the course note's line.
	it("a new deck makes the note", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [{ ...SORTING, updated: at(0) }] }]);
		const app = await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, slideMatching: "ask" } });
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.attach"));
		await pull(app);
		expect(decks(app)).toEqual(["Week 3 Sorting.pdf"]);
		expect(app.read("Courses/Bio/Bio.md")).toContain(TODAY);
		expect(app.read(NOTE)).toContain("## Transcript");
		expect(app.read(NOTE)).toContain("course: \"Bio\"");
	});
});
