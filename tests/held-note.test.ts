// The lecture note is held by another program (a sync client, a virus scanner) at the moment of Stop.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine, silence, speech } from "./fake-machine";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const JOURNAL = "lecture-companion-open-recording";
const section = (md: string, heading: string): string => md.split(`## ${heading}\n`)[1]?.split("\n## ")[0]?.trim() ?? "";

async function record(app: AppUnderTest, course = "Bio"): Promise<Panel> {
	const panel = await app.panel();
	await panel.type(course, "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording" && machine.recorder?.active);
	return panel;
}
async function lockedAtStop(ms: number): Promise<AppUnderTest> {
	haveWhisper((n) => `Sentence number ${n + 1} of this lecture, which is long enough to be worth a summary because it goes on and on about the sorting of lists.`);
	haveOllama("### In one sentence\nSorting.");
	const app = await startPlugin();
	const panel = await record(app);
	for (let i = 0; i < 4; i++) {
		machine.recorder?.hear(speech(18));
		machine.recorder?.hear(silence(2));
	}
	await until("live text", () => app.plugin.session.segments.length >= 3);
	const { write } = app.app.vault.adapter.broken;
	write.add(NOTE);
	setTimeout(() => write.delete(NOTE), ms);
	await panel.press(t("panel.stop"));
	await until("the end", () => ["done", "error"].includes(app.plugin.session.status));
	await until("the file is free", () => !write.has(NOTE));
	await tick(50);
	return app;
}

describe("a lecture note that is held when Stop is pressed", () => {
	it("for a second: every word and the summary are written", async () => {
		const app = await lockedAtStop(1000);
		const transcript = section(app.read(NOTE), "Transcript");
		for (let n = 1; n <= 4; n++) expect.soft(transcript).toContain(`Sentence number ${n} `);
		expect.soft(section(app.read(NOTE), "Summary")).toContain("Sorting.");
		expect(app.notices()).not.toContain("EBUSY");
	});

	it("for longer: what is imported next does not wipe out that the lecture is unfinished", async () => {
		const app = await lockedAtStop(4000);
		expect(app.plugin.session.status).toBe("error");
		expect(app.app.loadLocalStorage(JOURNAL)).toBeTruthy();
		machine.audio = 80;
		await app.plugin.session.importTranscript("Math", "2026-03-02", [{ start: 0, end: 60, text: "Words about matrices. ".repeat(40) }]);
		await tick(50);
		expect(app.read("Courses/Math/2026-03-02.md")).toContain("Words about matrices.");
		await app.command("catch-up-waiting");
		await until("the list to be empty", () => app.plugin.waiting?.count === 0);
		await tick(50);
		// Found again: the rest is transcribed from the recording (the fake Whisper goes on counting), and the summary written.
		const transcript = section(app.read(NOTE), "Transcript");
		expect(transcript).toMatch(/Sentence number \d+ /);
		expect(transcript).not.toContain("⚠ Not transcribed");
		expect(section(app.read(NOTE), "Summary")).toContain("Sorting.");
	});

	it("for longer, and the next class is recorded: it is found again (control)", async () => {
		const app = await lockedAtStop(4000);
		machine.audio = 80;
		const panel = await record(app, "Math");
		machine.recorder?.hear(speech(10));
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		await app.command("catch-up-waiting");
		await until("the list to be empty", () => app.plugin.waiting?.count === 0);
		expect(section(app.read(NOTE), "Summary")).toContain("Sorting.");
	});
});
