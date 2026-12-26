// Imported notes: dates with the day first, and check marks that are no tasks.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { t } from "../src/i18n";
import { detectDate, extractTodos } from "../src/core/notes";
import { environment } from "./obsidian-mock";

const NOTE = "Courses/Bio/2026-03-02.md";

describe("dates with the day first", () => {
	it("a folder of German names", async () => {
		environment.language = "de";
		const app = await startPlugin({ files: { "Alt/05.10.2026.md": "Grenzwerte", "Alt/12.10.2026.md": "Ableitungen", "Alt/19.10.2026.md": "Integrale" } });
		app.open("Alt/05.10.2026.md");
		await app.command("import-folder");
		await app.type("input", "Analysis");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the end", () => /3/.test(app.lastNotice.said.at(-1) ?? "") && app.stuckNotices().length === 0);
		await tick(50);
		for (const d of ["05", "12", "19"]) expect(app.has(`Courses/Analysis/2026-10-${d}.md`), `the ${d}th`).toBe(true);
	});
	it("a day over 12 is never a month", () => {
		expect(detectDate("19.10.2026 Analysis")).toBe("2026-10-19");
		expect(detectDate("25/11/2026")).toBe("2026-11-25");
		expect(detectDate("8.26.26")).toBe("2026-08-26");
		expect(detectDate("11-05-2026")).toBe("2026-11-05");
	});
});

describe("check marks in notes", () => {
	it("import", async () => {
		const app = await startPlugin({ files: { "Inbox/2026-03-02.md": "Merge sort\n- ✅ stable\n- ❌ needs extra memory\n\nQuicksort\n- ✅ in place\n" } });
		app.open("Inbox/2026-03-02.md");
		await app.command("import-note");
		await app.type("input", "Bio");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the note", () => app.has(NOTE) && app.stuckNotices().length === 0);
		await tick(50);
		expect(app.read(NOTE)).toContain("- ✅ stable");
		expect(app.read(NOTE)).toContain("- ❌ needs extra memory");
		expect(app.read("Courses/Bio/Bio.md")).not.toContain("stable");
	});
	it("tasks stay tasks", () => {
		expect(extractTodos("* Homework 2 📅 2026-09-06 ✅ 2026-09-04\n- [ ] read\n* Essay 🛫 2026-08-26").todos).toHaveLength(3);
	});
});
