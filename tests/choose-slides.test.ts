// "Choose slides" and a Slides section that holds something.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer } from "./fake-machine";
import { CANVAS, haveCanvas, pdf, PHOTOSYNTHESIS, SORTING } from "./fake-campus";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const BIO = { id: 5, name: "Bio", decks: [SORTING, PHOTOSYNTHESIS] };
const MINE = "![[My deck.pdf]]\n\nProf said slide 4 has an error.";
const settled = (app: AppUnderTest) => until("the notices to go", () => app.stuckNotices().length === 0);
const start = async (decks = BIO.decks) => {
	haveCanvas([{ ...BIO, decks }]);
	const app = await startPlugin({ files: { "Courses/Bio/attachments/My deck.pdf": pdf("Sorting"), [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, slides: MINE }) }, settings: CANVAS });
	app.open(NOTE);
	await app.command("choose-slides");
	return app;
};

describe("Choose slides for a note that has some", () => {
	it("a download that fails leaves the section as it is, names the reason and does not say it is empty", async () => {
		const app = await start();
		await until("the picker", () => app.modals.length === 1);
		answer(/school\.example\/download/, () => {
			throw new Error("net::ERR_INTERNET_DISCONNECTED");
		});
		await app.press(t("pick.attach"));
		await until("the reason", () => app.notices().includes("Week 3 Sorting.pdf: "));
		expect(section(app.read(NOTE), "Slides")).toBe(MINE);
		expect(app.notices()).not.toContain(t("slides.cleared"));
	});

	it("a course without slide files: says that", async () => {
		const app = await start([]);
		await tick(50);
		await settled(app);
		expect(section(app.read(NOTE), "Slides")).toBe(MINE);
		expect(app.notices()).not.toContain(t("slides.cleared"));
		expect(app.notices()).toContain(t("slides.noFiles", { site: "Canvas" }));
	});

	it("None, then Attach: the message and the note agree", async () => {
		const app = await start();
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.none"));
		await app.press(t("pick.attach"));
		await settled(app);
		await tick(30);
		const saysEmpty = app.notices().includes(t("slides.cleared"));
		expect(section(app.read(NOTE), "Slides") === "_No slides yet._").toBe(saysEmpty);
	});

	// Guard: what the guide promises.
	it("a deck that was downloaded replaces the section", async () => {
		const app = await start();
		await until("the picker", () => app.modals.length === 1);
		await app.press(t("pick.attach"));
		await until("the slides", () => section(app.read(NOTE), "Slides").includes("Week 3 Sorting.pdf"));
		expect(section(app.read(NOTE), "Slides")).not.toContain("My deck");
	});
});
