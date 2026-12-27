// A deck that could not be downloaded once must be tried again at the next match.
import { describe, expect, it } from "vitest";
import { startPlugin, until, type AppUnderTest } from "./plugin-app";
import { answer, haveWhisper, machine, requestsTo, speech } from "./fake-machine";
import { CANVAS, haveCanvas, haveMoodle, MOODLE, PHOTOSYNTHESIS, SORTING, type Deck } from "./fake-campus";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const CACHE = ".obsidian/plugins/lecture-companion/slide-cache.json";
const settled = (app: AppUnderTest) => until("the notices to go", () => app.stuckNotices().length === 0);
const ticked = (app: AppUnderTest) => app.modal.contentEl.querySelectorAll(".lc-picker-row").filter((r) => r.querySelector("input")?.checked).map((r) => r.querySelector(".lc-picker-name")?.textContent);
const record = async (app: AppUnderTest, text: string, date: string) => {
	haveWhisper(text);
	const panel = await app.panel();
	await panel.type("Bio", date);
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(90));
	await panel.press(t("panel.stop"));
	await until("the end", () => app.plugin.session.status === "done");
};
const SORT = "Bubble sort compares neighbours and swaps them when they are out of order; merge sort splits the list in halves and merges the sorted pieces.";
const PLANTS = "Chlorophyll absorbs light in the chloroplast during photosynthesis, and the Calvin cycle then fixes carbon dioxide from the air into sugar for the plant.";
const picker = async (app: AppUnderTest) => {
	app.open(NOTE);
	await app.command("choose-slides");
	await until("the picker", () => app.modals.length === 1);
};

describe("a deck that could not be downloaded once", () => {
	for (const site of ["canvas", "moodle"] as const) {
		it(`${site}: no connection the first time, the next match reads it`, async () => {
			const course = [{ id: 5, name: "Bio", decks: [PHOTOSYNTHESIS, SORTING] }];
			if (site === "canvas") haveCanvas(course);
			else haveMoodle(course);
			const file = /\/(?:download|pluginfile\.php)\//;
			let offline = true;
			const good = machine.handlers.filter((h) => h.match.test("https://school.example/download/11") || h.match.test("https://moodle.example/pluginfile.php/11"))[0]!;
			answer(file, (r) => {
				if (offline) throw new Error("net::ERR_INTERNET_DISCONNECTED");
				return good.handle(r);
			});
			const app = await startPlugin({ settings: site === "canvas" ? CANVAS : MOODLE, files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
			await picker(app);
			expect(ticked(app)).toEqual([]);
			await app.press(t("pick.skip"));
			await settled(app);
			offline = false;
			machine.requests.length = 0;
			await picker(app);
			expect(machine.requests.filter((r) => file.test(r.url))).toHaveLength(2);
			expect(ticked(app)).toEqual(["Week 3 Sorting.pdf"]);
			await app.press(t("pick.skip"));
			await settled(app);
			// And now it is known: a third time downloads nothing.
			machine.requests.length = 0;
			await picker(app);
			expect(machine.requests.filter((r) => file.test(r.url))).toHaveLength(0);
			await app.press(t("pick.skip"));
		});
	}

	it("locked until its class: 'always' attaches it on that day", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING, PHOTOSYNTHESIS] }]);
		let locked = true;
		const good = machine.handlers.find((h) => h.match.test("https://school.example/api/v1/courses/5/files?x"))!;
		answer(/school\.example\/api\/v1\/courses\/5\/files\?/, async (r) => {
			const a = await good.handle(r);
			return locked ? { json: (a.json as { id: number }[]).map((f) => (f.id === 12 ? { ...f, url: "", locked_for_user: true } : f)) } : a;
		});
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always", summarizeOnStop: false } });
		await record(app, SORT, "2026-03-02");
		expect(section(app.read(NOTE), "Slides")).toContain("![[Week 3 Sorting.pdf]]");
		locked = false;
		await record(app, PLANTS, "2026-03-04");
		const later = section(app.read("Courses/Bio/2026-03-04.md"), "Slides");
		expect(later).toContain("Week 7 Photosynthesis.pdf");
		expect(later).not.toContain("Sorting");
	});

	it("a list that is blank already from an earlier version repairs itself", async () => {
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING, PHOTOSYNTHESIS] }]);
		const entries = Object.fromEntries([SORTING, PHOTOSYNTHESIS].map((d) => [String(d.id), { updatedAt: d.updated, name: d.name, text: "" }]));
		const app = await startPlugin({ settings: CANVAS, files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		await app.app.vault.adapter.write(CACHE, JSON.stringify({ version: 1, entries }));
		await picker(app);
		expect(ticked(app)).toEqual(["Week 3 Sorting.pdf"]);
		await app.press(t("pick.skip"));
	});

	// Guard for the fix: this holds today and must go on holding.
	it("a file that was downloaded and cannot be read, or is no PDF, is not downloaded at every match", async () => {
		const old: Deck = { id: 13, name: "Old deck.ppt", updated: "2026-02-01T08:00:00", pages: ["x"], type: "application/vnd.ms-powerpoint" };
		haveCanvas([{ id: 5, name: "Bio", decks: [SORTING, PHOTOSYNTHESIS, old] }]);
		answer(/download\/12/, () => ({ bytes: new TextEncoder().encode("encrypted").buffer as ArrayBuffer }));
		const app = await startPlugin({ settings: CANVAS, files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		for (let i = 0; i < 2; i++) {
			await picker(app);
			await app.press(t("pick.skip"));
			await settled(app);
		}
		expect(requestsTo("/download/12")).toHaveLength(1);
		expect(requestsTo("/download/11")).toHaveLength(1);
		expect(requestsTo("/download/13")).toHaveLength(0);
	});
});
