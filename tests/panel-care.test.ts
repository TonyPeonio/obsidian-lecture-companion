// The panel after a recording: what it shows, which lecture its buttons mean, and the Meeting box.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const quiet = { summarizeOnStop: false, batterySaver: false };
const WORDS = (n: number) => `Sentence ${n} of the lecture about something long enough to be summarized by a model.`;
const SUMMARY = "**In one sentence:** Sorting.\n\n### Key points\n\n- **Bubble** sort [1:10]";
async function record(app: AppUnderTest, panel: Panel, seconds = 30): Promise<void> {
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(seconds));
	await tick();
	await panel.press(t("panel.stop"));
	await until("the end", () => ["done", "error"].includes(app.plugin.session.status));
	await tick(50);
}

describe("the next lecture without New recording", () => {
	it("recording: the panel is empty and shows only the new lecture", async () => {
		haveWhisper(WORDS);
		haveOllama(SUMMARY);
		const app = await startPlugin({ settings: { ...quiet, summarizeOnStop: true } });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel, 180);
		expect(panel.text(".lc-transcript")).toContain("Sentence 0");
		const said = app.plugin.session.segments.length;
		await panel.type("Chemistry", "2026-09-01");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(30));
		await tick(50);
		expect(panel.text(".lc-transcript")).not.toContain("Sentence 0 ");
		expect(panel.text(".lc-transcript")).toContain(`Sentence ${said} `);
		expect(panel.text(".lc-summary")).toBe("");
	});
	it("a file", async () => {
		haveWhisper(WORDS);
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel, 30);
		await panel.type("Chemistry", "2026-09-01");
		const view = (await app.plugin.activateView()) as unknown as { fileInput: { files: unknown[] }; transcribeChosenFile(): Promise<void> };
		view.fileInput.files = [{ name: "chem.m4a", arrayBuffer: async () => new ArrayBuffer(8), text: async () => "" }];
		await view.transcribeChosenFile();
		await tick(50);
		expect(app.has("Courses/Chemistry/2026-09-01.md")).toBe(true);
		expect(panel.text(".lc-transcript")).not.toContain("Sentence 0 ");
	});
});

describe("Summarize, Open and the course typed", () => {
	const files = { "Courses/Chemistry/2026-08-30.md": lectureOnDisk({ course: "Chemistry", date: "2026-08-30", transcript: LONG_TRANSCRIPT }) };
	it("work on what is typed after a recording", async () => {
		haveWhisper(WORDS);
		haveOllama(SUMMARY);
		const app = await startPlugin({ settings: quiet, files });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel, 180);
		await panel.press(/^Open lecture note/);
		expect(app.app.workspace.activeFile?.path).toBe("Courses/Biology/2026-09-01.md");
		await panel.type("Chemistry", "2026-08-30");
		await panel.press(/^Open lecture note/);
		await panel.press(/^Summarize/);
		await until("done", () => app.plugin.session.status !== "summarizing");
		await tick(50);
		expect(app.app.workspace.activeFile?.path).toBe("Courses/Chemistry/2026-08-30.md");
		expect(section(app.read("Courses/Chemistry/2026-08-30.md"), "Summary")).toContain("Sorting.");
		expect(section(app.read("Courses/Biology/2026-09-01.md"), "Summary")).not.toContain("Sorting.");
	});
	it("are greyed out for a lecture that has no note", async () => {
		haveWhisper(WORDS);
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel);
		await panel.type("Chemistry", "2026-08-30");
		expect(panel.buttons().filter((b) => /^(Summarize|Open)/.test(b)).every((b) => b.endsWith("(off)"))).toBe(true);
	});
	it("still find the note of the session with an empty course box", async () => {
		haveWhisper(WORDS);
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel);
		await panel.type("");
		await panel.press(/^Open lecture note/);
		expect(app.app.workspace.activeFile?.path).toBe("Courses/Biology/2026-09-01.md");
	});
});

describe("the summary after Stop", () => {
	it("is shown with headings and lists; a second one replaces it", async () => {
		haveWhisper(WORDS);
		haveOllama(SUMMARY);
		const app = await startPlugin({ settings: { ...quiet, summarizeOnStop: true } });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel, 180);
		const afterStop = environment.rendered.length;
		app.open("Courses/Biology/2026-09-01.md");
		await app.command("summarize-lecture-note");
		await until("done", () => app.plugin.session.status !== "summarizing");
		await tick(100);
		const afterCommand = panel.text(".lc-summary");
		await panel.press(/^Summarize/);
		await until("done", () => app.plugin.session.status !== "summarizing");
		await tick(100);
		expect(afterStop).toBe(1);
		expect(afterCommand.split("Bubble").length).toBe(2);
		expect(panel.text(".lc-summary").split("Bubble").length).toBe(2);
	});
});

describe("the Meeting box", () => {
	it("is off again for the next course", async () => {
		haveWhisper(WORDS);
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		await panel.type("Robotics Club", "2026-09-01");
		const box = panel.el.querySelectorAll("input").find((i) => i.type === "checkbox")!;
		box.click();
		await tick();
		await record(app, panel);
		expect(app.has("Meetings/Robotics Club/2026-09-01.md")).toBe(true);
		expect([box.checked, box.disabled]).toEqual([true, true]);
		await panel.type("Biology", "2026-09-02");
		const before = box.checked;
		await record(app, panel);
		expect(before).toBe(false);
		expect(app.has("Courses/Biology/2026-09-02.md")).toBe(true);
		expect(app.saved().meetings).toBe("Robotics Club");
	});
	it("ticked before the name is typed it stays ticked", async () => {
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		const box = panel.el.querySelectorAll("input").find((i) => i.type === "checkbox")!;
		box.click();
		await panel.type("Robo");
		await panel.type("Robotics Club");
		expect(box.checked).toBe(true);
	});
});
