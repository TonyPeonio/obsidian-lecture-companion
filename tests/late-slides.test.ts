// Slides of a lecture that is finished beside the next one.
import { describe, expect, it } from "vitest";
import { startPlugin } from "./plugin-app";
import { answer, haveWhisper, machine } from "./fake-machine";
import { CANVAS, haveCanvas, pdf, PHOTOSYNTHESIS, SORTING } from "./fake-campus";
import { advance, clock, hear, NOTE, queue, record, slowOllama, slowWhisper } from "./lecture-clock";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";

const text = "Bubble sort compares neighbours and swaps them when out of order; merge sort splits halves, recursion merges the sorted pieces.";
const vague = "Today we talk about many general things of the course, the exam, and what is planned for the coming weeks of the term.";
const withSlides = (prompt: string): boolean => /neighbours swaps comparisons/.test(prompt);
function slowDecks(sec: number): void {
	haveCanvas([{ id: 1, name: "Bio", code: "BIO", decks: [SORTING, PHOTOSYNTHESIS] }]);
	answer(/school\.example\/download\//, async ({ url }) => {
		await new Promise((r) => setTimeout(r, sec * 1000));
		return { headers: { "content-type": "application/pdf" }, bytes: pdf(...(url.endsWith("/11") ? SORTING : PHOTOSYNTHESIS).pages).buffer as ArrayBuffer };
	});
}

describe("Record while the decks are being read", () => {
	for (const when of ["soon", "late"] as const)
		it(`the deck chosen ${when} is in the summary and linked`, async () => {
			clock();
			slowDecks(15);
			haveWhisper(text);
			const seen = slowOllama();
			const app = await startPlugin({ settings: { ...CANVAS } });
			const panel = await app.panel();
			await record(app, panel);
			await hear(150);
			await panel.press(t("panel.stop"));
			await advance(5);
			expect(app.plugin.session.status).toBe("matching");
			expect(app.modals).toHaveLength(0);
			await record(app, panel, "Chem");
			for (let i = 0; i < 12 && !(app.modals.length > 0 && when === "soon"); i++) await hear(15);
			expect(app.modal.titleEl.textContent).toContain("Bio");
			await app.press(t("pick.attach"));
			await hear(60);
			await panel.press(t("panel.stop"));
			for (let i = 0; i < 40; i++) await advance(30);
			expect(section(app.read(NOTE), "Slides")).toContain("Week 3 Sorting.pdf");
			expect(seen.prompts.filter((p) => p.includes("Bio")).some(withSlides)).toBe(true);
			expect(section(app.read(NOTE), "Transcript")).toMatch(/Week 3 Sorting\.pdf#page=/);
			expect(app.plugin.waiting?.count).toBe(0);
			// They were asked, so nothing says that nobody was.
			expect(app.notices()).not.toContain(t("cmd.chooseSlides"));
		});
	it("skipped: one summary, as before", async () => {
		clock();
		slowDecks(15);
		haveWhisper(text);
		const seen = slowOllama();
		const app = await startPlugin({ settings: { ...CANVAS } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(5);
		await record(app, panel, "Chem");
		await hear(60);
		await app.press(t("pick.skip"));
		await hear(60);
		for (let i = 0; i < 20; i++) await advance(30);
		expect(seen.asked).toBe(1);
		expect(app.notices()).not.toContain(t("cmd.chooseSlides"));
		expect(section(app.read(NOTE), "Slides")).toBe("_No slides yet._");
	});
	it("an ordinary Stop: the deck is in the summary", async () => {
		clock();
		slowDecks(15);
		haveWhisper(text);
		const seen = slowOllama();
		const app = await startPlugin({ settings: { ...CANVAS } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		for (let i = 0; i < 10 && app.modals.length === 0; i++) await advance(10);
		await app.press(t("pick.attach"));
		await advance(60);
		expect(seen.prompts.map(withSlides)).toEqual([true]);
		expect(section(app.read(NOTE), "Transcript")).toMatch(/Week 3 Sorting\.pdf#page=/);
	});
	// "Automatic" asks when the match is not clear.
	it("automatic and unclear: what the student picks is not thrown away", async () => {
		clock();
		slowDecks(15);
		haveWhisper(vague);
		slowOllama();
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "auto" } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(5);
		expect(app.plugin.session.status).toBe("matching");
		await record(app, panel, "Chem");
		for (let i = 0; i < 12 && app.modals.length === 0; i++) await hear(15);
		if (app.modals.length > 0) {
			for (const c of app.modal.modalEl.querySelectorAll("input")) if (!(c as unknown as { checked: boolean }).checked) c.click();
			await app.press(t("pick.attach"));
			await hear(60);
			expect(section(app.read(NOTE), "Slides")).toContain(".pdf");
		}
	});
});

describe("ask, finished in the background", () => {
	for (const how of ["background", "record"] as const)
		it(`${how}: says that no slides were chosen`, async () => {
			clock();
			haveCanvas([{ id: 1, name: "Bio", code: "BIO", decks: [SORTING, PHOTOSYNTHESIS] }]);
			slowWhisper(30, () => text);
			slowOllama();
			const app = await startPlugin({ settings: { ...CANVAS } });
			const panel = await app.panel();
			await record(app, panel);
			await hear(300);
			await panel.press(t("panel.stop"));
			await advance(10);
			machine.audio = 300;
			if (how === "background") await panel.press(t("panel.background"));
			else await record(app, panel, "Chem");
			if (how === "record") { await hear(600); await panel.press(t("panel.stop")); }
			for (let i = 0; i < 80; i++) await advance(30);
			expect(section(app.read(NOTE), "Summary")).toContain("A summary number");
			expect(section(app.read(NOTE), "Slides")).toBe("_No slides yet._");
			expect(app.notices()).toContain(t("cmd.chooseSlides"));
		});
});
