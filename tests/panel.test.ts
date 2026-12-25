// The panel's buttons and its Import menu, before and after a lecture.

import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { FakeEvent, press } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const quiet = { settings: { summarizeOnStop: false } };
const ready = async (app: AppUnderTest): Promise<Panel> => {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	return panel;
};
/** Chooses a file in the picker the system would show. */
async function choose(panel: Panel, file: File): Promise<void> {
	const input = panel.get("input.lc-file-input");
	Object.assign(input, { files: [file] });
	input.dispatchEvent(new FakeEvent("change"));
	await tick();
}
const VTT = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nToday we sort.\n\n00:01:10.000 --> 00:01:14.000\nMerge sort splits.\n";

describe("the Import menu", () => {
	it("has everything that can become a lecture", async () => {
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		panel.get("button[aria-haspopup=menu]").click();
		expect(environment.menus.at(-1)?.items.map((i) => i.title).filter(Boolean)).toEqual([t("panel.file"), t("panel.captions"), t("panel.url"), t("panel.paste"), t("panel.importNote")]);
	});

	it("an audio file is transcribed into the note of the course and date typed", async () => {
		haveWhisper();
		machine.audio = 20;
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await panel.import(t("panel.file"));
		await choose(panel, new File([new Uint8Array([1, 2, 3])], "phone.m4a"));
		await until("the note", () => app.notices().includes(NOTE));
		expect(section(app.read(NOTE), "Transcript")).toContain("Bubble sort compares neighbours.");
		expect(app.paths().some((p) => p.startsWith("Courses/Bio/attachments/") && p.endsWith(".m4a"))).toBe(true);
	});

	it("a file that is no sound is named, and leaves no note", async () => {
		haveWhisper();
		machine.audio = new Error("Unable to decode audio data");
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await choose(panel, new File(["x"], "essay.docx"));
		await until("the reason", () => app.notices().includes("essay.docx"));
		expect(app.has(NOTE)).toBe(false);
		expect(app.plugin.session.isBusy).toBe(false);
	});

	it("a caption file chosen there is read as captions, not as sound", async () => {
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await choose(panel, new File([VTT], "lecture.vtt"));
		await until("the note", () => app.has(NOTE));
		await until("the transcript", () => section(app.read(NOTE), "Transcript").includes("**[1:10]** Merge sort splits."));
		await choose(panel, new File(["nothing"], "empty.vtt"));
		expect(app.notices()).toContain(t("captions.none"));
	});

	it.each([["panel.file"], ["panel.captions"], ["panel.url"]] as const)("%s asks for the course first", async (entry) => {
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		await panel.import(t(entry));
		expect(app.notices()).toContain(t("notice.needCourse"));
		expect(app.modals).toEqual([]);
	});

	it("notes that are pasted go below My notes of a new lecture", async () => {
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await panel.import(t("panel.paste"));
		await app.press(t("paste.continue"));
		expect(app.notices()).toContain(t("paste.empty"));
		await app.type("textarea", "Sorting is fun.\n- [ ] read chapter 4");
		await app.press(t("paste.continue"));
		await until("the question", () => app.modal.contentEl.querySelector(".lc-import-form"));
		const summary = app.modal.contentEl.querySelectorAll("input").filter((i) => i.type === "checkbox").at(-1);
		if (summary?.checked) summary.click();
		await app.press(t("import.go"));
		await until("the note", () => app.has(NOTE));
		await until("the tasks", () => app.read("Courses/Bio/Bio.md").includes("read chapter 4"));
		expect(section(app.read(NOTE), "My notes")).toContain("Sorting is fun.");
		expect(app.read(NOTE)).not.toContain("read chapter 4");
	});

	it("a transcript with times that is pasted goes below Transcript", async () => {
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await panel.import(t("panel.paste"));
		await app.type("textarea", VTT);
		await app.press(t("paste.continue"));
		await until("the note", () => app.has(NOTE));
		await until("the transcript", () => section(app.read(NOTE), "Transcript").includes("Today we sort."));
		expect(app.notices()).toContain(t("notice.pastedTranscript"));
	});

	it("nothing is imported while a lecture is recorded", async () => {
		haveWhisper();
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(panel.sees("button[aria-haspopup=menu]")).toBe(false);
		for (const id of ["transcribe-audio-file", "transcribe-url", "import-captions"]) {
			await expect(app.command(id)).rejects.toThrow("not offered now");
		}
		expect(app.plugin.session.status).toBe("recording");
	});
});

describe("the buttons for a note", () => {
	it("are there only for a note that exists, and follow what is typed", async () => {
		const app = await startPlugin({ ...quiet, files: { [NOTE]: lectureOnDisk() } });
		const panel = await app.panel();
		const off = (label: string): boolean => panel.buttons().includes(`${label} (off)`) || panel.buttons().some((b) => b.startsWith(label) && b.endsWith("(off)"));
		await panel.type("Chem", "2026-03-02");
		expect(off(t("panel.openNote"))).toBe(true);
		await panel.type("Bio");
		expect(off(t("panel.openNote"))).toBe(false);
		await panel.press(new RegExp(`^${t("panel.openNote")}`));
		expect(app.app.workspace.activeFile?.path).toBe(NOTE);
	});

	it("notice when the note is made or deleted elsewhere", async () => {
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		const usable = (): boolean => panel.buttons().includes(t("panel.openNote"));
		expect(usable()).toBe(false);
		await app.write(NOTE, lectureOnDisk());
		await until("the button", usable);
		const file = app.app.vault.getFileByPath(NOTE);
		if (file) await app.app.vault.delete(file);
		await until("the button to go", () => !usable());
	});

	it("Summarize writes the summary, and pressed again it stops", async () => {
		haveOllama("### Overview\nTwo ways of sorting.");
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		const panel = await ready(app);
		await panel.press(new RegExp(`^${t("panel.summarize")}`));
		await until("the summary", () => section(app.read(NOTE), "Summary").includes("Two ways of sorting."));
		await until("the end", () => !app.plugin.session.isBusy);
		// Now with a model that takes its time.
		haveOllama(() => new Promise<string>(() => undefined));
		await panel.press(new RegExp(`^${t("panel.summarize")}`));
		await until("the start", () => app.plugin.session.status === "summarizing");
		panel.get(".lc-summarize").click();
		await until("the stop", () => app.plugin.session.status !== "summarizing");
		expect(section(app.read(NOTE), "Summary")).toContain("Two ways of sorting.");
	});

	it("Summarize without a model says why", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
		const panel = await ready(app);
		await panel.press(new RegExp(`^${t("panel.summarize")}`));
		await until("the reason", () => app.notices().includes("Ollama"));
		expect(section(app.read(NOTE), "Transcript")).toContain("Merge sort");
	});
});

describe("the fields", () => {
	it("the source that is chosen is kept", async () => {
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		await app.type("select.lc-source", "both", panel.el);
		expect(app.saved().audioSource).toBe("both");
	});

	it("the source shows what was chosen in the settings, too", async () => {
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		expect(panel.get("select.lc-source").value).toBe("microphone");
		app.plugin.settings.audioSource = "system";
		app.plugin.refreshViews();
		expect(panel.get("select.lc-source").value).toBe("system");
	});

	it("a known meeting ticks the box by itself; ticked by hand, it is remembered", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { meetings: "Standup", summarizeOnStop: false } });
		const panel = await app.panel();
		const box = panel.el.querySelectorAll("input").find((i) => i.type === "checkbox");
		await panel.type("Standup");
		expect(box?.checked).toBe(true);
		await panel.type("Bio");
		expect(box?.checked).toBe(false);
		await panel.type("Retro", "2026-03-02");
		box?.click();
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		expect(app.saved().meetings).toContain("Retro");
		expect(app.has("Meetings/Retro/2026-03-02.md")).toBe(true);
	});

	it("New clears the panel after a lecture and leaves the note", async () => {
		haveWhisper();
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		await panel.press(t("panel.new"));
		expect(panel.course.value).toBe("");
		expect(app.plugin.session.status).toBe("idle");
		// Drawn anew: the next lecture can be recorded, and the last one's note is no longer offered.
		expect(panel.buttons()).toContain(t("panel.record"));
		expect(panel.buttons()).not.toContain(t("panel.new"));
		expect(app.has(NOTE)).toBe(true);
	});

	it("Enter in the note box is taken only during a recording", async () => {
		haveWhisper();
		const app = await startPlugin(quiet);
		const panel = await ready(app);
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		const input = panel.el.querySelectorAll("input").find((i) => i.placeholder && !i.hasClass("lc-course") && i.closest(".is-hidden") === null);
		if (!input) throw new Error("no note box");
		await app.type(`[placeholder="${input.placeholder}"]`, "exam question", panel.el);
		press(input, "Enter");
		await tick();
		expect(input.value).toBe("");
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		expect(app.read(NOTE)).toContain("exam question");
	});
});

describe("the list of courses", () => {
	it("has each course once, also after it was drawn again", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk() }, settings: { manualCourses: "Bio\nChem" } });
		const panel = await app.panel();
		app.plugin.refreshViews();
		app.plugin.refreshViews();
		const names = panel.get("datalist").children.map((o) => o.getAttribute("value"));
		expect(names.filter((n) => n === "Chem")).toHaveLength(1);
		expect(names.filter((n) => n === "Bio")).toHaveLength(1);
	});
});

describe("the hint that something is missing", () => {
	it("goes when the last missing part is there, without the panel being opened again", async () => {
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		await until("the hint", () => panel.sees(".lc-setup-hint"));
		haveWhisper();
		app.plugin.setupChanged();
		await until("the hint to go", () => !panel.sees(".lc-setup-hint"));
	});

	it("is there without Whisper, opens the checklist, and goes when a service is used", async () => {
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		await until("the hint", () => panel.sees(".lc-setup-hint"));
		await panel.press(t("panel.setupButton"));
		expect(app.modal.titleEl.textContent).toBe(t("setup.title"));
		app.modal.close();
		Object.assign(app.plugin.settings, { speechProvider: "api", speechApiUrl: "https://speech.example/v1" });
		app.plugin.refreshViews();
		await until("the hint to go", () => !panel.sees(".lc-setup-hint"));
	});

	it("is not there with Whisper and its model", async () => {
		haveWhisper();
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		await tick(20);
		expect(panel.sees(".lc-setup-hint")).toBe(false);
	});
});

