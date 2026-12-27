// One course that refuses, and the pull of the others.
import { describe, expect, it } from "vitest";
import { startPlugin, until, type AppUnderTest } from "./plugin-app";
import { answer } from "./fake-machine";
import { CANVAS, haveCanvas, haveMoodle, MOODLE, SORTING } from "./fake-campus";
import { section } from "./notes-on-disk";
import { toISODate } from "../src/core/notes";
import { t } from "../src/i18n";

const TODAY = toISODate();
const NOTE = `Courses/Bio/${TODAY}.md`;
const COURSES = [{ id: 4, name: "Library training", decks: [] }, { id: 5, name: "Bio", decks: [{ ...SORTING, updated: `${TODAY}T08:00:00` }] }];
const refusals: Record<string, () => void> = {
	"Canvas: files and modules closed (403)": () => (haveCanvas(COURSES), answer(/school\.example\/api\/v1\/courses\/4\//, () => ({ status: 403, json: {} }))),
	"Canvas: a server error for one course": () => (haveCanvas(COURSES), answer(/school\.example\/api\/v1\/courses\/4\//, () => ({ status: 500, text: "" }))),
	"Moodle: not accessible": () => (haveMoodle(COURSES), answer(/courseid=4(?!\d)/, () => ({ json: { exception: "require_login_exception", errorcode: "requireloginerror", message: "Course or activity not accessible. (Not enrolled)" } }))),
};
const ended = async (app: AppUnderTest) => {
	await until("the pull to begin", () => app.notices() !== "");
	await until("the end", () => app.stuckNotices().length === 0);
	await until("the last word", () => /failed|attached|added|no new/i.test(app.notices()));
};

describe("a course that refuses", () => {
	for (const [why, refuse] of Object.entries(refusals)) {
		it(`${why}: the daily pull goes on with the next one, names the first, and is done for today`, async () => {
			refuse();
			const app = await startPlugin({ settings: { ...(why.startsWith("Canvas") ? CANVAS : MOODLE), autoPullDaily: true, slideMatching: "always" } });
			await ended(app);
			expect(app.has(NOTE)).toBe(true);
			expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
			expect(app.notices()).toMatch(/Library training: /);
			await until("the day", () => app.saved().lastCanvasPull === TODAY);
		});
	}

	it("'Off' names the course, too", async () => {
		refusals["Moodle: not accessible"]!();
		const app = await startPlugin({ settings: { ...MOODLE, autoPullDaily: true, slideMatching: "off" } });
		await ended(app);
		expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
		expect(app.notices()).toMatch(/Library training: /);
	});

	// Guards: a site that is down, or a wrong token, is one failure and not one per course; the day is not done.
	it("no connection at all: one message, and it is tried again", async () => {
		haveCanvas(COURSES);
		let calls = 0;
		answer(/school\.example\/api\/v1\/courses\/\d+\//, () => {
			calls++;
			throw new Error("net::ERR_INTERNET_DISCONNECTED");
		});
		const app = await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, slideMatching: "always" } });
		await ended(app);
		expect(app.notices()).toContain(t("slides.pullFailed", { site: "Canvas", reason: "" }).trim());
		expect(app.saved().lastCanvasPull ?? "").toBe("");
	});
});
