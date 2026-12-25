// The commands when something is missing, refused or broken: that the reason is said, that nothing is
// half done, and that nothing of the student's is written over.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { type FakeElement, press } from "./fake-dom";
import { CANVAS, haveCanvas, SORTING } from "./fake-campus";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { toISODate } from "../src/core/notes";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const lecture = { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) };
const field = (app: AppUnderTest, n: number) => {
	const input = app.modal.modalEl.querySelectorAll("input")[n];
	if (!input) throw new Error(`no field ${n}`);
	return input;
};

describe("a review note, from its dialog", () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-20T12:00:00") }));
	const files = { [NOTE]: lectureOnDisk({ summary: "### In one sentence\nSorting was compared.", transcript: LONG_TRANSCRIPT }) };

	it("knows the course of the open note and the last four weeks, and opens what it wrote", async () => {
		haveOllama("The weeks were about sorting.");
		const app = await startPlugin({ files });
		app.open(NOTE);
		await app.command("review-note");
		expect([0, 1, 2].map((n) => field(app, n).value)).toEqual(["Bio", "2026-02-20", "2026-03-20"]);
		await app.press("Write review note");
		await until("the note", () => app.notices().includes("Review note written"));
		const path = "Courses/Bio/Review 2026-02-20–2026-03-20.md";
		expect(app.read(path)).toContain("The weeks were about sorting.");
		expect(app.read(path)).toContain("Sorting was compared.");
		expect(app.app.workspace.activeFile?.path).toBe(path);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("without a course asks for one; without lectures says so; cancelled, does nothing", async () => {
		const app = await startPlugin({ files });
		const before = app.paths();
		await app.command("review-note");
		await app.press("Write review note");
		expect(app.notices()).toContain("Choose a course.");
		await app.type("input", "Chem");
		await app.press("Write review note");
		await until("the reason", () => app.notices().includes("No lecture notes of Chem"));
		await app.command("review-note");
		await app.press("Cancel");
		expect(app.modals).toEqual([]);
		expect(app.paths()).toEqual(before);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("without a chat model fails with the reason, and writes nothing", async () => {
		const app = await startPlugin({ files });
		const before = app.paths();
		app.open(NOTE);
		await app.command("review-note");
		await app.press("Write review note");
		await until("the reason", () => app.notices().includes("Review note failed: Cannot reach Ollama"));
		expect(app.paths()).toEqual(before);
	});
});

describe("Rename a course, refused", () => {
	const rename = async (app: AppUnderTest, from: string, to: string): Promise<void> => {
		await app.command("rename-course");
		await app.type("input", from);
		field(app, 1).value = to;
		press(field(app, 1), "Enter");
		await tick();
	};

	it("the same name, or none", async () => {
		const app = await startPlugin({ files: lecture });
		await rename(app, "Bio", "Bio");
		expect(app.notices()).toContain("Choose a course and type a different new name.");
		expect(app.modals).toHaveLength(1);
		await app.press("Cancel");
		expect(app.modals).toEqual([]);
		await expect(app.plugin.renameCourse("Bio", " ")).rejects.toThrow("Both names are needed.");
	});

	it("a name no folder can have", async () => {
		const app = await startPlugin({ files: lecture });
		await rename(app, "Bio", "Bio: cells / genes?");
		await until("the reason", () => app.notices().includes("characters a file name cannot hold"));
		expect(app.has(NOTE)).toBe(true);
	});

	it("while this course is recorded", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await rename(app, "Bio", "Biology");
		await until("the reason", () => app.notices().includes("Stop the recording of this course first."));
		expect(app.has(NOTE)).toBe(true);
	});

	it("only in upper and lower case, it is done all the same", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ myNotes: "Mine." }), "Courses/Bio/Bio.md": "# Bio\n" } });
		await rename(app, "Bio", "BIO");
		await until("the end", () => app.notices().includes('Renamed "Bio" to "BIO"'));
		expect(app.paths().filter((p) => p.endsWith(".md")).sort()).toEqual(["Courses/BIO/2026-03-02.md", "Courses/BIO/BIO.md"]);
		expect(app.read("Courses/BIO/2026-03-02.md")).toContain("Mine.");
	});

	it("is known to the course site's course from then on", async () => {
		haveCanvas([{ id: 1, name: "Bio", code: "BIO1", decks: [] }]);
		const app = await startPlugin({ files: lecture, settings: CANVAS });
		await rename(app, "Bio", "Biology");
		await until("the end", () => app.notices().includes('Renamed "Bio" to "Biology"'));
		expect(app.saved().courseAliases).toMatch(/1 = Biology/);
	});
});

describe("which course a note belongs to", () => {
	it("is its property, else its folder, else its own name", async () => {
		const app = await startPlugin({ files: { "Courses/A/x.md": "---\ncourse: \"Machine Learning\"\n---\n", "Courses/Bio/y.md": "text", "Courses/Chem.md": "text", "Top.md": "text" } });
		expect(await app.plugin.seriesOfNote("Courses/A/x.md")).toBe("Machine Learning");
		expect(await app.plugin.seriesOfNote("Courses/Bio/y.md")).toBe("Bio");
		expect(await app.plugin.seriesOfNote("Courses/Chem.md")).toBe("Chem");
		expect(await app.plugin.seriesOfNote("Top.md")).toBe("Top");
		expect(app.plugin.courseOfPath("Courses/Bio/y.md")).toBe("Bio");
		expect(app.plugin.courseOfPath("Courses/Chem.md")).toBe("Chem");
		expect(app.plugin.courseOfPath("Elsewhere/Bio/y.md")).toBe("");
	});
});

describe("Move tasks and imports, with nothing to do", () => {
	it("say so and leave the note as it is", async () => {
		const app = await startPlugin({ files: { ...lecture, "Courses/Bio/Bio.md": "# Bio\n" } });
		app.open(NOTE);
		await app.command("move-todos");
		await until("the answer", () => app.notices().includes("No task lines found under My notes."));
		await app.command("import-folder");
		await until("the answer", () => app.notices().includes("No importable notes here"));
		expect(app.read(NOTE)).toBe(lecture[NOTE]);
	});

	it("an import counts as the student's work until it has ended, once", async () => {
		const app = await startPlugin();
		const ended = app.plugin.importStarted();
		const other = app.plugin.importStarted();
		expect(app.plugin.userWorkRunning()).toBe(true);
		ended();
		ended();
		expect(app.plugin.userWorkRunning()).toBe(true);
		other();
		expect(app.plugin.userWorkRunning()).toBe(false);
	});
});

describe("a chat model that is not there", () => {
	it.each([["make-flashcards", "Flashcards"], ["translate-transcript", "Translation failed"]])("%s says why and leaves the note as it is", async (id, said) => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: "### Overview\nSorting was compared.\n\n### Questions to review\n1. What does bubble sort do with neighbours?\n2. Why is merge sort faster?" }) } });
		const before = app.read(NOTE);
		app.open(NOTE);
		await app.command(id);
		await until("the reason", () => app.notices().includes("Cannot reach Ollama"));
		expect(app.notices().toLowerCase()).toContain(said.toLowerCase());
		expect(app.read(NOTE)).toBe(before);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("a recording that ends without its summary is not called failed", async () => {
		haveWhisper();
		haveOllama(() => { throw new Error("out of memory"); });
		const app = await startPlugin();
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(300));
		await app.command("stop-recording");
		await until("the end", () => !app.plugin.session.isBusy && app.notices().includes(NOTE));
		expect(app.notices()).not.toContain(t("notice.stopFailed", { reason: "" }).trim());
		expect(section(app.read(NOTE), "Transcript")).toContain("Bubble sort");
	});
});

describe("a link to a recording", () => {
	const failsWith = async (url: string): Promise<string> => {
		const app = await startPlugin();
		return app.plugin.downloadMedia(url).then(() => "", (err: Error) => err.message);
	};

	it("that is no address, is not there, or is a web page: three different reasons", async () => {
		answer(/files\.example\/gone/, () => ({ status: 404 }));
		answer(/files\.example\/page/, () => ({ headers: { "Content-Type": "text/html" }, text: "<html>" }));
		expect(await failsWith("lecture.mp3")).toBe(t("notice.urlBad"));
		expect(await failsWith("https://files.example/gone.mp3")).toBe(t("err.linkAnswered", { status: 404 }));
		expect(await failsWith("https://files.example/page")).toBe(t("notice.urlNotMedia", { type: "text/html" }));
	});

	it("says while it is downloaded what it is", async () => {
		answer(/files\.example/, () => ({ headers: { "content-type": "audio/mpeg" }, bytes: new Uint8Array([1]).buffer }));
		const app = await startPlugin();
		const said: string[] = [];
		expect((await app.plugin.downloadMedia("https://files.example/a/Lecture%203.mp3?token=1", (m) => said.push(m))).name).toBe("Lecture 3.mp3");
		expect(said).toEqual([t("notice.urlDownloading", { name: "Lecture 3.mp3" })]);
	});
});

describe("slides, chosen or pulled by hand", () => {
	const BIO = { id: 1, name: "Bio", code: "BIO1", decks: [SORTING] };

	it("a meeting has none, and is not looked for on the course site", async () => {
		haveCanvas([BIO]);
		const note = "Meetings/Standup/2026-03-02.md";
		const app = await startPlugin({ files: { [note]: lectureOnDisk({ course: "Standup", meeting: true }) }, settings: CANVAS });
		app.open(note);
		await app.command("choose-slides");
		await until("the reason", () => app.notices().includes(t("slides.meeting", { name: "Standup" })));
		await app.plugin.pullSlidesCommand("2026-03-02", "Standup");
		expect(app.notices()).toContain(t("slides.meetingPull", { name: "Standup" }));
		expect(machine.requests.filter((r) => r.url.includes("/files"))).toEqual([]);
	});

	it("a course the site does not know is named", async () => {
		haveCanvas([BIO]);
		const app = await startPlugin({ settings: CANVAS });
		await app.plugin.pullSlidesCommand("2026-03-02", "Astronomy");
		expect(app.notices()).toContain(t("slides.noCourse", { site: "Canvas", course: "Astronomy" }));
		expect(app.stuckNotices()).toEqual([]);
	});

	it("a site that is down is said to be, and no notice stays", async () => {
		const app = await startPlugin({ files: lecture, settings: CANVAS });
		await app.plugin.pullSlidesCommand("2026-03-02");
		expect(app.notices()).toContain("Cannot reach Canvas");
		expect(app.stuckNotices()).toEqual([]);
		expect(app.read(NOTE)).toBe(lecture[NOTE]);
	});
});

describe("Ask about this lecture", () => {
	it.each([["at once", () => { throw new Error("no model"); }], ["later", () => Promise.reject(new Error("no model"))]])("says what Local Vault Agent answered when it fails %s", async (_when, openChatAbout) => {
		const app = await startPlugin({ files: lecture, before: (a) => (a.plugins.plugins["local-vault-agent"] = { api: { openChatAbout } }) });
		app.open(NOTE);
		await app.command("ask-about-lecture");
		await until("the reason", () => app.notices().includes("Local Vault Agent: no model"));
	});
});

describe("Transcribe the missing parts again", () => {
	it("without any missing part, or without the recording, says so and changes nothing", async () => {
		haveWhisper();
		const cut = lectureOnDisk({ transcript: "![[Bio 2026-03-02.webm]]\n\n**[0:00]** Hello.\n\n**[0:10]** ⚠ Not transcribed (0:10–0:40)" });
		const app = await startPlugin({ files: { ...lecture, "Courses/Bio/2026-03-04.md": cut } });
		app.open(NOTE);
		await app.command("retranscribe-missing");
		await until("the answer", () => app.notices().includes(t("notice.noGaps")));
		expect(app.read(NOTE)).toBe(lecture[NOTE]);
		app.clearNotices();
		app.open("Courses/Bio/2026-03-04.md");
		await app.command("retranscribe-missing");
		await until("the answer", () => app.notices() !== "" && !app.plugin.userWorkRunning() && app.stuckNotices().length === 0);
		expect(app.notices()).not.toContain(t("notice.noGaps"));
		expect(app.read("Courses/Bio/2026-03-04.md")).toBe(cut);
	});
});

describe("Try a sample, with a chat model", () => {
	it("gets a summary of its own from the model", async () => {
		haveOllama("### Overview\nWritten by the model.");
		const app = await startPlugin();
		await app.command("try-sample");
		await until("the summary", () => app.paths().some((p) => p.endsWith(`${toISODate()}.md`) && app.read(p).includes("Written by the model.")));
		expect(app.notices()).toContain(t("notice.sampleSummarizing"));
	});
});

describe("the ribbon", () => {
	it("the microphone opens the panel", async () => {
		const app = await startPlugin();
		expect(app.app.workspace.getLeavesOfType("lecture-companion-view")).toEqual([]);
		(app.plugin as unknown as { ribbon: { el: FakeElement }[] }).ribbon[0]?.el.click();
		await tick();
		expect(app.app.workspace.getLeavesOfType("lecture-companion-view")).toHaveLength(1);
		expect(page.opened).toEqual([]);
	});
});
