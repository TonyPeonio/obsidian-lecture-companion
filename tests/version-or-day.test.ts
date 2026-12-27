// "Unity 2022.3.10f1" is a version, "2026.9.9" a day.
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { detectDate } from "../src/core/notes";
import { splitEntries } from "../src/core/split";

const NOW = new Date("2026-10-15T12:00:00");

describe("the number of a program's version", () => {
	it("is no day", () => {
		for (const [text, day] of [
			["Oct 5 2026 Unity 2022.3.10f1 setup", "2026-10-05"],
			["10-12-2026 Unity 2022.3.10f1 physics", "2026-10-12"],
			["Unity 2022.3.10f1 setup", null],
			["Unity 2021.3.5b2", null],
			["MATH 2040-1-3 exercises", null],
			["Room 1010-2-3", null],
		] as const) expect.soft(detectDate(text, NOW), text).toBe(day);
	});
	it("days with dots stay days, whatever stands behind them", () => {
		for (const [text, day] of [
			["2026.9.9 Water", "2026-09-09"],
			["2026.9.9", "2026-09-09"],
			["高数 2026.9.9", "2026-09-09"],
			["2026.9.9高数", "2026-09-09"],
			["2026.9.9a", "2026-09-09"],
			["2026.9.9_v2", "2026-09-09"],
			["2026.9.9 HW due Sep 16", "2026-09-09"],
			["2026.9.9 作业9月16日交", "2026-09-09"],
			["2026.9.9 10.30.15", "2026-09-09"],
			["2026-9-5 Intro", "2026-09-05"],
		] as const) expect.soft(detectDate(text, NOW), text).toBe(day);
	});
	it("does not cut a lecture in two", () => {
		const entries = splitEntries("## Lecture 1 - 10/5/2026\nWelcome.\n\n### Install Unity 2022.3.10f1\nUse the hub.\n\n## Lecture 2 - 10/12/2026\nPhysics.\n", NOW);
		expect(entries.map((e) => e.date)).toEqual(["2026-10-05", "2026-10-12"]);
		expect(entries[0]?.text).toContain("Use the hub.");
	});
	it("whole plugin: a folder of game development notes", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: NOW });
		const app = await startPlugin({ files: { "Games/Oct 5 2026 Unity 2022.3.10f1 setup.md": "Install the editor.", "Games/10-12-2026 Unity 2022.3.10f1 physics.md": "Rigid bodies.", "Games/2026.10.14 Sprites.md": "Sprites." }, settings: { slideMatching: "off" } });
		app.open("Games/2026.10.14 Sprites.md");
		await app.command("import-folder");
		await app.type("input", "Game Dev");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press("Import");
		await until("the end", () => /Imported \d+ of/.test(app.notices()));
		await tick(50);
		expect(app.paths().filter((p) => /^Courses\/Game Dev\/\d/.test(p))).toEqual(["05", "12", "14"].map((d) => `Courses/Game Dev/2026-10-${d}.md`));
	});
});
