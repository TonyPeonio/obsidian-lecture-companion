// What the panel says while a lecture is finished, while Whisper loads, and after a meeting.
import { describe, expect, it } from "vitest";
import { FakeBattery, page, startPlugin } from "./plugin-app";
import { haveWhisper, machine } from "./fake-machine";
import { advance, clock, hear, queue, record, sentence, slowOllama, slowWhisper } from "./lecture-clock";
import { t } from "../src/i18n";

describe("the line of waiting lectures", () => {
	it("says nothing of the lecture that is being summarized here", async () => {
		clock();
		haveWhisper(sentence);
		slowOllama(1, 120);
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		const seen: string[] = [];
		for (let i = 0; i < 100; i++) {
			const now = `${app.plugin.session.status}|${queue(panel)}|${panel.text(".lc-queue-live")}`;
			if (seen.at(-1)?.replace(/^\d+ /, "") !== now) seen.push(`${i} ${now}`);
			await advance(1);
		}
		expect(seen.filter((s) => s.includes("waiting to be finished"))).toEqual([]);
	});
	it("is there at once when the battery holds the rest", async () => {
		clock();
		page.battery = new FakeBattery(0.3, false);
		haveWhisper(sentence);
		slowOllama();
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel);
		await hear(60);
		await panel.press(t("panel.stop"));
		await advance(0.2);
		expect(app.plugin.session.status).toBe("done");
		expect(queue(panel)).toContain("1 lecture waiting");
	});
});

describe("Whisper loads for long", () => {
	it("is not called a slow computer", async () => {
		clock();
		haveWhisper(sentence);
		machine.serverAnswers = false;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await panel.press(t("panel.record"));
		await advance(2);
		const slow = t("panel.tooSlow", { model: app.plugin.settings.whisperModel });
		const said: string[] = [];
		for (let i = 0; i < 7; i++) { await hear(15); said.push(panel.text(".lc-battery-note")); }
		machine.serverAnswers = true;
		for (let i = 0; i < 6; i++) { await hear(15); said.push(panel.text(".lc-battery-note")); }
		expect(said).not.toContain(slow);
	});
	it("a slow computer still is", async () => {
		clock();
		slowWhisper(45);
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(300);
		expect(panel.text(".lc-battery-note")).toBe(t("panel.tooSlow", { model: app.plugin.settings.whisperModel }));
	});
});

describe("a meeting, then a lecture", () => {
	it("while the meeting is still transcribed: the lecture is no meeting", async () => {
		clock();
		slowWhisper(30);
		slowOllama();
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Standup");
		panel.get("input[type=checkbox]").click();
		await panel.press(t("panel.record"));
		await advance(3);
		await hear(300);
		await panel.press(t("panel.stop"));
		await advance(5);
		machine.audio = 300;
		const box = panel.get("input[type=checkbox]") as unknown as { checked: boolean };
		expect(box.checked).toBe(true);
		await record(app, panel, "Chem");
		expect(box.checked).toBe(false);
		expect([app.plugin.isMeeting("Standup"), app.plugin.isMeeting("Chem")]).toEqual([true, false]);
		expect(app.paths()).toContain("Courses/Chem/2026-03-02.md");
	});
	it("when it is finished, without New recording", async () => {
		clock();
		haveWhisper(sentence);
		slowOllama();
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Standup");
		panel.get("input[type=checkbox]").click();
		await panel.press(t("panel.record"));
		await advance(3);
		await hear(60);
		await panel.press(t("panel.stop"));
		await advance(30);
		await record(app, panel, "Chem");
		expect(app.plugin.isMeeting("Chem")).toBe(false);
	});
});
