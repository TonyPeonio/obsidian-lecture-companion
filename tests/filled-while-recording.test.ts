// "Transcribe the missing parts" run by hand, and the next recording into the same note begins meanwhile.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveWhisper, machine, speech } from "./fake-machine";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const section = (md: string, heading: string): string => md.split(`## ${heading}\n`)[1]?.split("\n## ")[0]?.trim() ?? "";
const said = (text: string) => ({ json: { text, segments: [{ start: 0, end: 5, text, no_speech_prob: 0.01 }] } });

async function record(app: AppUnderTest, course = "Bio"): Promise<Panel> {
	const panel = await app.panel();
	await panel.type(course, "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording" && machine.recorder?.active);
	return panel;
}

async function story(when: "during" | "after", settings: Record<string, unknown> = {}): Promise<AppUnderTest> {
	haveWhisper();
	let mode: "fail" | "hold" | "live" = "fail";
	let release: () => void = () => undefined;
	const held = new Promise<void>((r) => (release = r));
	let holding = 0;
	answer(/\/inference$/, async () => {
		if (mode === "fail") return { status: 500, text: "out of memory" };
		if (mode === "hold") {
			mode = "live";
			holding++;
			await held;
			return said("The first half was about enzymes.");
		}
		return said("The second half was about membranes.");
	});
	const app = await startPlugin({ settings: { summarizeOnStop: false, ...settings } });
	let panel = await record(app);
	machine.recorder?.hear(speech(12));
	await panel.press(t("panel.stop"));
	await until("the end", () => app.plugin.session.status === "done");
	expect(app.read(NOTE)).toContain("⚠ Not transcribed");
	expect(app.plugin.waiting?.count).toBe(0);
	machine.audio = 12;
	mode = "hold";
	app.open(NOTE);
	await app.command("retranscribe-missing");
	await until("the fill is with Whisper", () => holding === 1);
	if (when === "during") panel = await record(app);
	release();
	await until("the notice", () => app.notices().includes("1 part transcribed from the recording"));
	expect(section(app.read(NOTE), "Transcript")).toContain("The first half was about enzymes.");
	if (when === "after") panel = await record(app);
	machine.recorder?.hear(speech(12));
	await panel.press(t("panel.stop"));
	await until("the end", () => app.plugin.session.status === "done");
	await tick(50);
	return app;
}

describe("the missing parts transcribed by hand", () => {
	it("stay when the next recording begins after it (control)", async () => {
		const app = await story("after");
		expect(section(app.read(NOTE), "Transcript")).toContain("The first half was about enzymes.");
		expect(section(app.read(NOTE), "Transcript")).toContain("The second half was about membranes.");
	});
	it("stay when the next recording begins while they are transcribed", async () => {
		const app = await story("during");
		const transcript = section(app.read(NOTE), "Transcript");
		expect(transcript).toContain("The second half was about membranes.");
		expect.soft(transcript).toContain("The first half was about enzymes.");
		expect.soft(transcript).not.toContain("⚠ Not transcribed");
		expect(app.plugin.waiting?.count).toBe(0);
	});
	it("stay in a note per course as well", async () => {
		const app = await (async () => {
			haveWhisper();
			let mode: "fail" | "hold" | "live" = "fail";
			let release: () => void = () => undefined;
			const held = new Promise<void>((r) => (release = r));
			let holding = 0;
			answer(/\/inference$/, async () => {
				if (mode === "fail") return { status: 500, text: "out of memory" };
				if (mode !== "hold") return said("The second half was about membranes.");
				mode = "live";
				holding++;
				await held;
				return said("The first half was about enzymes.");
			});
			const app = await startPlugin({ settings: { summarizeOnStop: false, noteMode: "per-course-section" } });
			let panel = await record(app);
			machine.recorder?.hear(speech(12));
			await panel.press(t("panel.stop"));
			await until("the end", () => app.plugin.session.status === "done");
			machine.audio = 12;
			mode = "hold";
			app.open("Courses/Bio/Bio.md");
			const target = app.plugin.session.target;
			if (!target) throw new Error("no note");
			const run = app.plugin.retranscribeMissing({ ...target });
			await until("the fill is with Whisper", () => holding === 1);
			panel = await record(app);
			release();
			await run;
			machine.recorder?.hear(speech(12));
			await panel.press(t("panel.stop"));
			await until("the end", () => app.plugin.session.status === "done");
			return app;
		})();
		const md = app.read("Courses/Bio/Bio.md");
		expect(md).toContain("The second half was about membranes.");
		expect(md).toContain("The first half was about enzymes.");
	});
});
