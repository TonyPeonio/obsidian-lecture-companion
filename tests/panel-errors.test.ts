// The panel and a recording when something goes wrong or is pressed at the wrong moment.

import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, silence, speech } from "./fake-machine";
import { CANVAS, haveCanvas, PHOTOSYNTHESIS, SORTING } from "./fake-campus";
import { environment } from "./obsidian-mock";
import { FakeEvent } from "./fake-dom";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const quiet = { settings: { summarizeOnStop: false } };
async function record(app: AppUnderTest): Promise<Panel> {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	return panel;
}

describe("the Import menu without a course", () => {
	it.each(["transcribe-audio-file", "transcribe-url", "import-captions"])("%s asks for the course first, and opens nothing", async (id) => {
		const app = await startPlugin(quiet);
		await app.panel();
		await app.command(id);
		expect(app.notices()).toContain(t("notice.needCourse"));
		expect(app.modals).toEqual([]);
	});

	it("a link that cannot be downloaded says why, and leaves no note", async () => {
		haveWhisper();
		answer(/files\.example/, () => ({ status: 403 }));
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await app.command("transcribe-url");
		await app.type("input", "https://files.example/lecture.mp3");
		await app.press(t("url.go"));
		await until("the reason", () => app.notices().includes(t("err.linkAnswered", { status: 403 })));
		expect(app.has(NOTE)).toBe(false);
		expect(app.stuckNotices()).toEqual([]);
		expect(app.plugin.session.isBusy).toBe(false);
	});
});

describe("Catch me up", () => {
	it("needs a recording, and something that was said", async () => {
		haveWhisper();
		haveOllama("You missed nothing.");
		const app = await startPlugin(quiet);
		const panel = await app.panel();
		expect(app.offers("catch-up")).toBe(false);
		const view = app.app.workspace.getLeavesOfType("lecture-companion-view")[0]?.view as unknown as { catchUp(): Promise<void>; addCatchUpToNotes(): Promise<void> };
		await view.catchUp();
		expect(app.notices()).toContain(t("notice.catchUpOnlyLive"));
		await view.addCatchUpToNotes();
		expect(app.notices()).toContain(t("notice.nothingToAdd"));
		await record(app);
		await app.command("catch-up");
		await until("the reason", () => panel.el.textContent.includes(t("panel.catchUpFailed", { reason: "" }).trim().slice(0, 14)));
		expect(machine.requests.filter((r) => r.url.endsWith("/api/chat"))).toEqual([]);
	});

	it("without a chat model says why, and the recording goes on", async () => {
		haveWhisper("The lecturer explains how bubble sort compares every pair of neighbours in the list.");
		const app = await startPlugin(quiet);
		const panel = await record(app);
		machine.recorder?.hear(speech(40));
		await until("live text", () => panel.text(".lc-transcript").includes("bubble sort"));
		await panel.press(t("panel.catchUp"));
		await until("the reason", () => panel.el.textContent.includes("Ollama"));
		expect(app.plugin.session.status).toBe("recording");
	});
});

describe("a recording that ends by itself", () => {
	const start = async (settings: Record<string, unknown>): Promise<AppUnderTest> => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-03-02T10:00:00") });
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false, ...settings } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await advance(1);
		expect(app.plugin.session.status).toBe("recording");
		machine.recorder?.hear(speech(12));
		return app;
	};
	const advance = async (seconds: number): Promise<void> => {
		await vi.advanceTimersByTimeAsync(seconds * 1000);
		await tick();
	};
	const ended = async (app: AppUnderTest): Promise<void> => {
		for (let i = 0; i < 40 && app.plugin.session.status !== "done"; i++) await advance(2);
		expect(app.plugin.session.status).toBe("done");
		expect(section(app.read(NOTE), "Transcript")).toContain("Bubble sort compares neighbours.");
	};

	it("because nobody has spoken for a long time", async () => {
		const app = await start({ autoStopSilenceMinutes: 2 });
		for (let i = 0; i < 6; i++) {
			machine.recorder?.hear(silence(15));
			await advance(15);
		}
		expect(app.plugin.session.status).toBe("recording");
		await advance(60);
		expect(app.notices()).toContain(t("notice.autoStopSilence", { minutes: 2 }));
		await ended(app);
	});

	it("because the computer was asleep", async () => {
		const app = await start({});
		vi.setSystemTime(Date.now() + 45 * 60_000);
		await advance(6);
		expect(app.notices()).toContain(t("notice.autoStopSleep", { minutes: 45 }));
		await ended(app);
	});

	it("not when that is switched off, and somebody is silent for an hour", async () => {
		const app = await start({ autoStopSilenceMinutes: 0, maxRecordingMinutes: 0 });
		for (let i = 0; i < 60; i++) await advance(20);
		expect(app.plugin.session.status).toBe("recording");
	});
});

describe("the row of buttons", () => {
	it("“Ask” is there with Local Vault Agent only, and hands it the note", async () => {
		const asked: string[] = [];
		const app = await startPlugin({ ...quiet, files: { [NOTE]: lectureOnDisk() }, before: (a) => (a.plugins.plugins["local-vault-agent"] = { api: { openChatAbout: (p: string) => asked.push(p) } }) });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.ask"));
		expect(asked).toEqual([NOTE]);
	});

	it("the download button fetches the slides of the course and date typed", async () => {
		haveCanvas([{ id: 5, name: "Bio", code: "BIO1", decks: [SORTING] }, { id: 6, name: "Chem", decks: [{ ...PHOTOSYNTHESIS, updated: SORTING.updated }] }]);
		const app = await startPlugin({ settings: { ...CANVAS, slideMatching: "always" } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.pull"));
		await until("the slides", () => app.has(NOTE) && app.read(NOTE).includes("Week 3 Sorting.pdf"));
		expect(app.has("Courses/Chem/2026-03-02.md")).toBe(false);
	});
});

describe("a waiting lecture whose note is gone", () => {
	it("says so when it is clicked", async () => {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) }, local: { "lecture-companion-waiting-lectures": [{ path: NOTE, course: "Bio", date: "2026-03-02", owed: { transcript: false, slides: false, summary: true }, attempts: 0, addedAt: 1 }] } });
		const panel = await app.panel();
		const list = panel.get(".lc-queue");
		Object.assign(list, { open: true });
		list.dispatchEvent(new FakeEvent("toggle"));
		const open = panel.get(".lc-queue-open");
		// Deleted outside of Obsidian: the list has not heard of it yet.
		vi.spyOn(app.plugin.vault, "file").mockReturnValue(null);
		open.click();
		await tick();
		expect(app.notices()).toContain(t("notice.waitingNoteGone", { lecture: "Bio 2026-03-02" }));
		vi.restoreAllMocks();
	});
});

describe("the panel's name and place", () => {
	it("are what Obsidian shows in its tab, in the user's language", async () => {
		environment.language = "de";
		const app = await startPlugin(quiet);
		await app.panel();
		const view = app.app.workspace.getLeavesOfType("lecture-companion-view")[0]?.view as unknown as { getDisplayText(): string; getIcon(): string };
		expect(view.getDisplayText()).toBe("Lecture Companion");
		expect(view.getIcon()).toBe("mic");
	});
});
