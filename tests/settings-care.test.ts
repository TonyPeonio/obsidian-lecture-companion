// Times in the class schedule, the progress line, and a model download while the settings are closed.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startPlugin, tick } from "./plugin-app";
import { haveWhisper, machine } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { parseWeeklySchedule } from "../src/core/schedule";
import { DEFAULT_SETTINGS, migrateSettings } from "../src/settings";
import { t } from "../src/i18n";

const quiet = { summarizeOnStop: false, batterySaver: false };
const hm = (n: number): string => `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
const read = (times: string): string => {
	const c = parseWeeklySchedule(`A = TTh ${times}`).classes[0];
	return c ? `${hm(c.start)}-${hm(c.end)}` : "error";
};

describe("am/pm only at the end", () => {
	it.each([
		["1:00-2:15pm", "13:00-14:15"],
		["11-12:15pm", "11:00-12:15"],
		["11:00-12:15pm", "11:00-12:15"],
		["12:30-1:45pm", "12:30-13:45"],
		["3:30 - 4:45 p.m.", "15:30-16:45"],
		["9-12pm", "9:00-12:00"],
		["10-2pm", "10:00-14:00"],
		["8:00-9:30pm", "20:00-21:30"],
		// As before.
		["2-3:15pm", "14:00-15:15"],
		["9:00-9:50am", "9:00-9:50"],
		["2pm-3:15pm", "14:00-15:15"],
		["1:00 PM - 2:15 PM", "13:00-14:15"],
		["11am-12:15pm", "11:00-12:15"],
		["13:00-2:15pm", "13:00-14:15"],
		["10:00-10:50", "10:00-10:50"],
		["14:00", "14:00-14:50"],
		["2pm", "14:00-14:50"],
	])("%s is %s", (times, is) => {
		expect(read(times)).toBe(is);
	});
});

describe("the progress line", () => {
	it("may wrap", () => {
		const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
		const rule = /^\.lc-progress-text \{([^}]*)\}/m.exec(css)?.[1] ?? "";
		expect(rule).not.toContain("nowrap");
		expect(rule).not.toMatch(/flex:\s*0 0/);
	});
});

describe("a model download and the settings", () => {
	it.each(["1.13.0", "1.12.0"])("goes on, is shown and can be cancelled after the settings were closed (Obsidian %s)", async (version) => {
		environment.apiVersion = version;
		haveWhisper();
		let aborted = false;
		let started = 0;
		let progress: (received: number, total: number) => void = () => undefined;
		let finish: () => void = () => undefined;
		machine.download = (_url, onProgress, signal) =>
			new Promise((resolve, reject) => {
				started++;
				progress = onProgress;
				finish = resolve;
				onProgress(100, 1000);
				signal?.addEventListener("abort", () => {
					aborted = true;
					reject(Object.assign(new Error("cancelled"), { name: "AbortError" }));
				});
			});
		const app = await startPlugin({ settings: { ...quiet, whisperModel: "small.en" } });
		let s = app.settings();
		const row = () => s.row(t("set.whisperModel"), t("h.whisper"));
		const button = () => row().querySelectorAll("button")[0]!;
		await tick();
		expect(row().textContent).toContain(t("set.notDownloaded", { size: "" }).split("(")[0]!.trim().slice(0, 12));
		button().click();
		await tick();
		environment.modals.at(-1)!.modalEl.querySelectorAll("button").find((b) => b.textContent === t("setup.download"))!.click();
		await tick();
		expect([started, button().textContent]).toEqual([1, t("setup.cancel")]);

		// The settings are closed and opened again.
		(s.tab as unknown as { hide(): void }).hide();
		s = app.settings();
		await tick();
		const bar = row().querySelector("progress")!;
		const reopened = { button: button().textContent, hidden: bar.hasClass("is-hidden") };
		progress(500, 1000);
		await tick();
		const moved = Number(bar.value);
		if (reopened.button !== t("setup.cancel")) {
			button().click();
			await tick();
		}
		expect(reopened).toEqual({ button: t("setup.cancel"), hidden: false });
		expect(moved).toBe(0.5);
		finish();
		await tick(50);
		expect(button().textContent).toBe(t("set.download"));
		expect(bar.hasClass("is-hidden")).toBe(true);
		expect(row().textContent).toContain(t("set.installed"));

		// Cancel, after another redraw, stops it and the row says so.
		machine.files.forEach((_size, path) => void (path.includes("small.en") && machine.files.delete(path)));
		button().click();
		await tick();
		environment.modals.at(-1)!.modalEl.querySelectorAll("button").find((b) => b.textContent === t("setup.download"))!.click();
		await tick();
		s = app.settings();
		await tick();
		button().click();
		await tick(50);
		expect([aborted, button().textContent]).toEqual([true, t("set.download")]);
	});
});

describe("settings somebody or a sync has damaged", () => {
	it("a value that a setting cannot have is its default, the others stay", () => {
		const saved = JSON.parse('{"meetings": null, "manualCourses": ["Bio"], "courseFolder": null, "chunkSeconds": "20", "keepAudio": null, "ollamaModel": "gemma3:12b", "numCtx": 8192, "lms": "canvas", "showAdvanced": false, "somethingNewer": null}');
		expect(migrateSettings(saved)).toEqual({ ...DEFAULT_SETTINGS, ollamaModel: "gemma3:12b", numCtx: 8192, lms: "canvas", somethingNewer: null });
	});
	it("the plugin starts with them, and the panel opens", async () => {
		const app = await startPlugin({ settings: { meetings: null, manualCourses: null, courseFolder: null, classSchedule: null, formerCourseNames: null, pastCourses: null } as never });
		const panel = await app.panel();
		expect(() => app.button(t("panel.record"), panel.el)).not.toThrow();
	});
});
