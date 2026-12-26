// The settings tab, drawn and used: every setting can be found, changed and is saved; the rows that
// make no sense stay away; and it works in every language and in Obsidian before 1.13, too.

import { describe, expect, it, vi } from "vitest";
import { FakeBattery, onSystem, page, startPlugin, until } from "./plugin-app";
import { answer, haveModel, haveOllama, haveWhisper, machine } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { DEFAULT_SETTINGS, type LectureCompanionSettings } from "../src/settings";
import { t, type MessageKey } from "../src/i18n";
import { WHISPER_MODELS } from "../src/core/whisper/models";

type Key = keyof LectureCompanionSettings;

/** Every row with a control: its name, the setting it changes, what is entered and what is saved. */
const ROWS: [MessageKey, Key, string | boolean, unknown, Partial<LectureCompanionSettings>?][] = [
	["set.showAll", "showAdvanced", false, false],
	["set.binary", "whisperBinaryPath", "  /opt/whisper-server ", "/opt/whisper-server"],
	["set.whisperModel", "whisperModel", "small.en", "small.en"],
	["set.threads", "threads", "6", 6],
	["set.args", "extraServerArgs", "-fa", "-fa"],
	["set.language", "language", "de", "de"],
	["set.vocabulary", "whisperVocabulary", false, false],
	["set.vocabularyExtra", "vocabularyExtra", "Bio = Krebs\n", "Bio = Krebs\n"],
	["set.vad", "useVad", true, true],
	["set.idle", "idleUnloadMinutes", "0", 0],
	["set.remote", "remoteWhisperUrl", " http://10.0.0.2:8080 ", "http://10.0.0.2:8080"],
	["set.serviceUrl", "speechApiUrl", "https://speech.example/v1", "https://speech.example/v1", { speechProvider: "api" }],
	["set.speechModel", "speechApiModel", "whisper-2", "whisper-2", { speechProvider: "api" }],
	["set.serviceKey", "speechApiKey", " test-key ", "test-key", { speechProvider: "api" }],
	["set.source", "audioSource", "both", "both"],
	["set.keepAudio", "keepAudio", false, false],
	["set.attachments", "attachmentFolder", "Files", "Files"],
	["set.inbox", "recordingInboxFolder", " Inbox/Audio ", "Inbox/Audio"],
	["set.maxMinutes", "maxRecordingMinutes", "90", 90],
	["set.silence", "autoStopSilenceMinutes", "0", 0],
	["set.questions", "detectQuestions", false, false],
	["set.catchUp", "catchUpMinutes", "8", 8],
	["set.chunk", "chunkSeconds", "30", 30],
	["set.pause", "silenceCutMs", "900", 900],
	["set.battery", "batterySaver", false, false],
	["set.batteryLive", "batteryTranscribeAbove", "35", 35],
	["set.batterySummary", "batterySummaryAtLeast", "60", 60],
	["set.batteryCharging", "batteryIgnoreWhenCharging", true, true],
	["set.beside", "catchUpWhileRecording", false, false],
	["set.remind", "classReminders", false, false],
	["set.schedule", "classSchedule", "Bio = Mon 10:00-11:00", "Bio = Mon 10:00-11:00"],
	["set.calendar", "classRemindersCanvas", false, false, { lms: "canvas" }],
	["set.lead", "reminderLeadMinutes", "5", 5],
	["set.courseFolder", "courseFolder", "University", "University"],
	["set.layout", "noteMode", "per-course-section", "per-course-section"],
	["set.dateHeading", "dateHeading", "### {{date}}", "### {{date}}"],
	["set.courses", "manualCourses", "Bio\nChem", "Bio\nChem"],
	["set.agent", "agentBridge", false, false],
	["set.meetingFolder", "meetingFolder", "Work", "Work"],
	["set.meetings", "meetings", "Standup", "Standup"],
	["set.site", "lms", "moodle", "moodle"],
	["set.canvasUrl", "canvasUrl", "https://school.example", "https://school.example", { lms: "canvas" }],
	["set.canvasToken", "canvasToken", " test-token ", "test-token", { lms: "canvas" }],
	["set.moodleUrl", "moodleUrl", "https://moodle.example", "https://moodle.example", { lms: "moodle" }],
	["set.moodleToken", "moodleToken", "test-token", "test-token", { lms: "moodle" }],
	["set.namesRaw", "courseAliases", "1 = Bio", "1 = Bio", { lms: "canvas" }],
	["set.overrides", "courseNotes", "1 = Bio.md", "1 = Bio.md", { lms: "canvas" }],
	["set.match", "slideMatching", "always", "always", { lms: "canvas" }],
	["set.daily", "autoPullDaily", true, true, { lms: "canvas" }],
	["set.lookBack", "lookbackDays", "3", 3, { lms: "canvas" }],
	["set.own", "readOwnSlides", false, false],
	["set.link", "alignSlides", false, false],
	["set.convert", "convertPptxToPdf", false, false, { lms: "canvas" }],
	["set.keepPptx", "keepPptx", true, true],
	["set.chatServer", "llmProvider", "openai", "openai"],
	["set.ollamaUrl", "ollamaUrl", "http://10.0.0.3:11434", "http://10.0.0.3:11434"],
	["set.chatModel", "ollamaModel", "llama3.2", "llama3.2"],
	["set.serverUrl", "openaiUrl", "http://localhost:8000", "http://localhost:8000", { llmProvider: "openai" }],
	["set.modelName", "openaiModel", "qwen", "qwen", { llmProvider: "openai" }],
	["set.apiKey", "openaiKey", " test-key ", "test-key", { llmProvider: "openai" }],
	["set.numCtx", "numCtx", "16384", 16384],
	["set.thinking", "thinking", "auto", "auto"],
	["set.summarizeOnStop", "summarizeOnStop", false, false],
	["set.deadlines", "deadlinesToTodo", false, false],
	["set.flashcards", "flashcards", true, true],
	["set.instructions", "summaryInstructions", "Use tables.", "Use tables."],
	["set.summaryLanguage", "summaryLanguage", "German", "German"],
	["set.translateTo", "translateLanguage", "French", "French"],
];

/** Settings without a control of their own, and why. */
const NOT_IN_THE_TAB: Partial<Record<Key, string>> = {
	inputDeviceId: "the microphone's list; it has a test of its own below",
	hiddenCourses: "the eye beside a course; it has a test of its own below",
	speechProvider: "the service dialog comes first; it has a test of its own below",
	setupShown: "set when the checklist was shown",
	flashcardsOffered: "set when the first summary offered them",
	courseNotesInFolders: "set by a one-time move",
	courseLinksRepaired: "set by a one-time repair",
	lastCanvasPull: "set by a pull",
	formerCourseNames: "set by a rename",
	pastCourses: "set by a rename",
};

/** Two sections have a "Model". */
const section = (name: MessageKey): string | undefined => (name === "set.whisperModel" ? t("h.whisper") : name === "set.chatModel" ? t("h.summaries") : undefined);

describe("every setting", () => {
	it("has a row in the settings tab, or a reason to have none", () => {
		const covered = [...ROWS.map(([, key]) => key), ...(Object.keys(NOT_IN_THE_TAB) as Key[])].sort();
		expect(covered).toEqual((Object.keys(DEFAULT_SETTINGS) as Key[]).sort());
	});

	it.each(ROWS)("%s changes %s and saves it", async (name, key, entered, saved, settings) => {
		const app = await startPlugin({ settings });
		const tab = app.settings();
		expect(app.plugin.settings[key]).not.toEqual(saved);
		await tab.set(t(name), entered, section(name));
		await until(`${key} to be saved`, () => JSON.stringify(app.saved()[key]) === JSON.stringify(saved));
		expect(app.plugin.settings[key]).toEqual(saved);
		// Only this one was changed.
		const before = { ...DEFAULT_SETTINGS, ...settings } as Record<string, unknown>;
		const changed = Object.entries(app.saved()).filter(([k, v]) => k !== key && k in DEFAULT_SETTINGS && JSON.stringify(v) !== JSON.stringify(before[k]) && !["setupShown", "courseNotesInFolders", "courseLinksRepaired", "showAdvanced"].includes(k));
		expect(changed).toEqual([]);
		// And it is there the next time the tab is opened.
		if (key !== "showAdvanced" && key !== "lms" && key !== "llmProvider") expect(String(app.settings().value(t(name), section(name))).trim()).toBe(String(saved).trim());
	});

	it("shows what is saved, not the default", async () => {
		const app = await startPlugin({ settings: { chunkSeconds: 45, language: "fr", keepAudio: false, noteMode: "per-course-section" } });
		const tab = app.settings();
		expect(tab.value(t("set.chunk"))).toBe("45");
		expect(tab.value(t("set.language"))).toBe("fr");
		expect(tab.value(t("set.keepAudio"))).toBe(false);
		expect(tab.value(t("set.layout"))).toBe("per-course-section");
	});
});

describe("a value that cannot be used", () => {
	it.each([
		["set.threads", "threads", "-2"],
		["set.catchUp", "catchUpMinutes", "0"],
		["set.lead", "reminderLeadMinutes", "abc"],
		["set.numCtx", "numCtx", "100"],
		["set.maxMinutes", "maxRecordingMinutes", ""],
		["set.batteryLive", "batteryTranscribeAbove", "-1"],
	] as [MessageKey, Key, string][])("in %s falls back to the default", async (name, key, entered) => {
		const app = await startPlugin({ settings: { [key]: 7777 } });
		await app.settings().set(t(name), entered);
		await until("the default", () => app.saved()[key] === DEFAULT_SETTINGS[key]);
	});

	it.each([
		["set.language", "language"],
		["set.courseFolder", "courseFolder"],
		["set.meetingFolder", "meetingFolder"],
		["set.dateHeading", "dateHeading"],
		["set.translateTo", "translateLanguage"],
		["set.ollamaUrl", "ollamaUrl"],
		["set.chatModel", "ollamaModel"],
	] as [MessageKey, Key][])("%s left empty is the default again", async (name, key) => {
		const app = await startPlugin({ settings: { [key]: "something" } });
		await app.settings().set(t(name), "   ", section(name));
		await until("the default", () => app.saved()[key] === DEFAULT_SETTINGS[key]);
	});
});

/** What a new install shows, in this order. */
const NEWCOMERS_SEE: MessageKey[] = [
	"set.checklist", "set.showAll", "set.suggest", "set.report", "set.where", "set.binary", "set.install",
	"set.whisperModel", "set.language", "set.server", "set.source", "set.microphone", "set.keepAudio", "set.inbox",
	"set.maxMinutes", "set.battery", "set.remind", "set.schedule", "set.courseFolder", "set.layout", "set.courses",
	"set.meetings", "set.site", "set.own", "set.link", "set.chatServer", "set.ollamaUrl", "set.chatModel",
	"set.summarizeOnStop", "set.deadlines", "set.flashcards", "set.instructions", "set.summaryLanguage", "set.translateTo",
];

describe("which rows are shown", () => {
	it("few to someone who has just installed it, all of them when asked", async () => {
		const app = await startPlugin({ settings: { showAdvanced: false } });
		const tab = app.settings();
		const few = tab.rows();
		for (const hidden of ["set.threads", "set.args", "set.numCtx", "set.chunk", "set.dateHeading"] as const) expect(few).not.toContain(t(hidden));
		for (const shown of ["set.where", "set.whisperModel", "set.language", "set.courseFolder", "set.chatServer", "set.site", "set.own", "set.link"] as const) expect(few).toContain(t(shown));
		expect(few.length).toBeLessThan(40);
		// Whoever adds a setting decides here whether someone who has just installed the plugin sees it.
		expect(few).toEqual(NEWCOMERS_SEE.map((k) => t(k)));
		await tab.set(t("set.showAll"), true);
		expect(tab.rows().length).toBeGreaterThan(few.length + 15);
		expect(tab.rows()).toContain(t("set.threads"));
	});

	it("those of the course site that is chosen", async () => {
		const app = await startPlugin();
		const tab = app.settings();
		const site = (["set.canvasUrl", "set.canvasToken", "set.moodleUrl", "set.moodleToken", "set.match", "set.daily", "set.names", "set.calendar"] as const).map((k) => t(k));
		const shown = (): string[] => tab.rows().filter((r) => site.includes(r));
		expect(shown()).toEqual([]);
		// A deck of one's own is read and linked without a course site.
		expect(tab.rows()).toEqual(expect.arrayContaining([t("set.own"), t("set.link"), t("set.keepPptx")]));
		await tab.set(t("set.site"), "canvas");
		expect(shown().sort()).toEqual((["set.canvasUrl", "set.canvasToken", "set.match", "set.daily", "set.names", "set.calendar"] as const).map((k) => t(k)).sort());
		await tab.set(t("set.site"), "moodle");
		expect(shown().sort()).toEqual((["set.moodleUrl", "set.moodleToken", "set.match", "set.daily", "set.names"] as const).map((k) => t(k)).sort());
	});

	it("those of the chat server that is chosen", async () => {
		const app = await startPlugin();
		const tab = app.settings();
		expect(tab.rows()).toEqual(expect.arrayContaining([t("set.ollamaUrl"), t("set.chatModel"), t("set.thinking")]));
		expect(tab.rows()).not.toContain(t("set.apiKey"));
		await tab.set(t("set.chatServer"), "openai");
		expect(tab.rows()).toEqual(expect.arrayContaining([t("set.serverUrl"), t("set.modelName"), t("set.apiKey")]));
		expect(tab.rows()).not.toContain(t("set.ollamaUrl"));
	});

	it("no row about Whisper on this computer when speech goes to a service", async () => {
		const app = await startPlugin({ settings: { speechProvider: "api", speechApiKey: "test-key" } });
		const rows = app.settings().rows();
		for (const local of ["set.binary", "set.install", "set.threads", "set.vad", "set.server", "set.remote"] as const) expect(rows).not.toContain(t(local));
		// The one that is left is the chat model's.
		expect(rows.filter((r) => r === t("set.whisperModel"))).toHaveLength(1);
		for (const hosted of ["set.serviceUrl", "set.speechModel", "set.serviceKey"] as const) expect(rows).toContain(t(hosted));
	});
});

describe("in every language", () => {
	it.each(["en", "de", "es", "fr", "pt-BR", "zh"])("%s: every row is there and has a name", async (language) => {
		environment.language = language;
		const app = await startPlugin({ settings: { lms: "canvas" } });
		const tab = app.settings();
		expect(tab.rows().length).toBeGreaterThan(55);
		expect(tab.rows().every((name) => name.trim().length > 0)).toBe(true);
		// No key and no unfilled place shows through.
		expect(tab.el.textContent).not.toMatch(/\b(?:set|setup|notice|h|cmd|server)\.[a-z]\w+/);
		expect(tab.el.textContent).not.toMatch(/\{(?!\{)\w+\}(?!\})/);
		if (language !== "en") expect(tab.headings()).not.toContain("Recording");
	});
});

describe("Obsidian before 1.13", () => {
	it("gets the same rows from display()", async () => {
		const app = await startPlugin({ settings: { lms: "canvas" } });
		const now = app.settings().rows();
		environment.apiVersion = "1.8.7";
		const old = app.settings();
		expect(old.rows()).toEqual(now);
		await old.set(t("set.site"), "none");
		expect(old.rows()).not.toContain(t("set.canvasUrl"));
		// Drawn anew, not a second time below.
		expect(old.headings().filter((h) => h === t("h.help"))).toHaveLength(1);
	});
});

describe("the rows that do something", () => {
	it("Setup checklist, Try a sample, Suggest and Report open what they name", async () => {
		const app = await startPlugin();
		const tab = app.settings();
		await app.press(t("cmd.setup"), tab.row(t("set.checklist")));
		expect(app.modal.titleEl.textContent).toBe(t("setup.title"));
		app.modal.close();
		await app.press(t("cmd.feedback"), tab.row(t("set.suggest")));
		expect(page.opened.at(-1)).toContain("github.com/TonyPeonio/obsidian-lecture-companion/issues/new");
		await app.press(t("cmd.report"), tab.row(t("set.report")));
		expect(app.modal.modalEl.hasClass("lc-report-modal")).toBe(true);
	});

	it("Detect says where Whisper is, or that it is not there", async () => {
		const app = await startPlugin();
		const tab = app.settings();
		const row = tab.row(t("set.binary"));
		await until("the answer", () => row.textContent.includes(t("set.notFound")));
		haveWhisper();
		await app.press(t("set.detect"), row);
		await until("the path", () => row.textContent.includes("/usr/local/bin/whisper-server"));
		expect(row.querySelector(".lc-setting-result")?.hasClass("lc-ok")).toBe(true);
	});

	it("the model's row says whether it is downloaded, and downloads it after asking", async () => {
		const app = await startPlugin({ settings: { whisperModel: "small" } });
		const row = app.settings().row(t("set.whisperModel"), t("h.whisper"));
		await until("its state", () => /Not downloaded|465/.test(row.textContent));
		expect(row.querySelectorAll("option")).toHaveLength(WHISPER_MODELS.length);
		await app.press(t("set.download"), row);
		expect(app.modal.contentEl.textContent).toContain("huggingface.co");
		await app.press(t("setup.download"));
		await until("the file", () => [...machine.files.keys()].some((f) => f.endsWith("ggml-small.bin")));
		expect(app.notices()).toContain("ggml-small.bin");
		await until("the row", () => row.textContent.includes(t("set.installed")));
	});

	it("a download that is cancelled says nothing and can be started again", async () => {
		const app = await startPlugin({ settings: { whisperModel: "small" } });
		const row = app.settings().row(t("set.whisperModel"), t("h.whisper"));
		await app.press(t("set.download"), row);
		await app.press(t("setup.cancel"));
		expect(machine.downloads).toEqual([]);
		machine.download = (_url, _progress, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("stop", "AbortError"))));
		await app.press(t("set.download"), row);
		await app.press(t("setup.download"));
		await until("the download", () => machine.downloads.length === 1);
		app.clearNotices();
		await app.press(t("setup.cancel"), row);
		await until("the button", () => app.buttons(row).some((b) => b.textContent === t("set.download")));
		expect(app.notices()).toBe("");
	});

	it("Whisper's server is started, shown, and stopped", async () => {
		haveWhisper();
		const app = await startPlugin();
		const row = app.settings().row(t("set.server"));
		await app.press(t("set.start"), row);
		await until("ready", () => row.textContent.includes(t("server.ready")));
		expect(machine.started).toHaveLength(1);
		await app.press(t("set.stop"), row);
		expect(machine.started[0]?.running).toBe(false);
		await app.press(t("set.showLog"), row);
		expect(app.modal.titleEl.textContent).toBe(t("set.logTitle"));
	});

	it("Whisper's server says why it does not start", async () => {
		const app = await startPlugin();
		await app.press(t("set.start"), app.settings().row(t("set.server")));
		await until("a notice", () => app.notices().length > 0);
		expect(app.notices()).toMatch(/whisper/i);
	});

	it("choosing a service opens the dialog that says what is sent, and changes nothing by itself", async () => {
		const app = await startPlugin();
		await app.settings().set(t("set.where"), "api");
		expect(app.modal.titleEl.textContent).toBe(t("hosted.title"));
		expect(app.plugin.settings.speechProvider).toBe("whisper");
		app.modal.close();
		expect(app.settings().value(t("set.where"))).toBe("whisper");
	});

	it("a service that was set up before is switched to and back", async () => {
		const app = await startPlugin({ settings: { speechApiKey: "test-key" } });
		const tab = app.settings();
		await tab.set(t("set.where"), "api");
		expect(app.saved().speechProvider).toBe("api");
		await tab.set(t("set.where"), "whisper");
		expect(app.saved().speechProvider).toBe("whisper");
	});

	it("the microphones of this computer are listed", async () => {
		machine.inputs = [{ id: "a", label: "Webcam" }, { id: "b", label: "Lapel" }];
		const app = await startPlugin({ settings: { inputDeviceId: "b" } });
		const tab = app.settings();
		await until("the list", () => tab.control(t("set.microphone")).options.length === 3);
		expect(tab.value(t("set.microphone"))).toBe("b");
		await tab.set(t("set.microphone"), "a");
		expect(app.saved().inputDeviceId).toBe("a");
	});

	it("the schedule says how many classes it understood, and which lines it did not", async () => {
		const app = await startPlugin();
		const tab = app.settings();
		await tab.set(t("set.schedule"), "Bio = Mon Wed 10:00-11:00\nChem = Tue 9:00-10:00");
		const row = tab.row(t("set.schedule"));
		expect(row.querySelector(".lc-setting-result")?.hasClass("lc-ok")).toBe(true);
		await tab.set(t("set.schedule"), "Bio = sometime");
		expect(row.textContent).toContain("Bio = sometime");
		expect(row.querySelector(".lc-setting-result")?.hasClass("lc-ok")).toBe(false);
	});

	it("the battery's row follows the battery, and stops when the tab is closed", async () => {
		const battery = (page.battery = new FakeBattery(0.62));
		const app = await startPlugin();
		await until("the battery", () => app.plugin.battery?.reading() !== null);
		const tab = app.settings();
		const row = (): string => tab.row(t("set.battery")).textContent;
		expect(row()).toContain("62%");
		battery.set(0.41);
		expect(row()).toContain("41%");
		tab.tab.hide();
		expect(() => battery.set(0.3)).not.toThrow();
	});

	it("the chat server's Test lists its models, or says why there are none", async () => {
		const app = await startPlugin();
		const row = app.settings().row(t("set.ollamaUrl"));
		await app.press(t("setup.test"), row);
		await until("an answer", () => (row.querySelector(".lc-setting-result")?.textContent ?? "").length > 0);
		expect(row.textContent).toContain("11434");
		haveOllama("x", ["qwen3.5:9b", "llama3.2:3b"]);
		await app.press(t("setup.test"), row);
		await until("the models", () => row.textContent.includes("llama3.2:3b"));
		expect(row.querySelector(".lc-setting-result")?.hasClass("lc-ok")).toBe(true);
	});

	it("the course site's Test signs in and names the courses", async () => {
		answer(/users\/self/, () => ({ json: { id: 1, name: "Sam" } }));
		answer(/\/courses\?/, () => ({ json: [{ id: 1, name: "Biology", course_code: "BIO1" }] }));
		const app = await startPlugin({ settings: { lms: "canvas", canvasUrl: "https://school.example", canvasToken: "test-token" } });
		const row = app.settings().row(t("set.canvasToken"));
		await app.press(t("setup.test"), row);
		await until("the answer", () => row.textContent.includes("Biology"));
		expect(row.textContent).toContain("Sam");
	});

	it("a course can be named and hidden", async () => {
		answer(/\/courses\?/, () => ({ json: [{ id: 1, name: "Biology 101", course_code: "BIO1" }, { id: 2, name: "Tutoring", course_code: "TUT" }] }));
		const app = await startPlugin({ settings: { lms: "canvas", canvasUrl: "https://school.example", canvasToken: "test-token" } });
		const tab = app.settings();
		const host = tab.row(t("set.names"));
		await until("the courses", () => host.textContent.includes("Tutoring"));
		const [bio, tutoring] = host.querySelectorAll(".lc-alias-row");
		if (!bio || !tutoring) throw new Error("no rows");
		await app.type("input", "Bio", bio);
		expect(app.saved().courseAliases).toBe("1 = Bio");
		await app.press(t("set.hideCourse"), tutoring);
		expect(app.saved().hiddenCourses).toBe("2");
		expect(app.plugin.courseNames()).toEqual(["Bio"]);
		await app.press(t("set.showCourse"), host);
		expect(app.saved().hiddenCourses).toBe("");
	});

	it("Slides: what a choice means is said for the one that is chosen", async () => {
		const app = await startPlugin({ settings: { lms: "canvas" } });
		const tab = app.settings();
		const seen = new Set<string>();
		for (const mode of ["ask", "auto", "always", "off"]) {
			await tab.set(t("set.match"), mode);
			seen.add(tab.row(t("set.match")).querySelector(".lc-setting-note")?.textContent ?? "");
		}
		expect(seen.size).toBe(4);
		expect([...seen].every((s) => s.length > 20)).toBe(true);
	});

	it("Slides: the converter that was found is named", async () => {
		machine.converter = { kind: "libreoffice", path: "/usr/bin/soffice" };
		const app = await startPlugin({ settings: { lms: "canvas" } });
		const row = app.settings().row(t("set.convert"));
		await until("its name", () => row.textContent.includes("LibreOffice"));
	});

	it("the settings of Local Vault Agent are taken over", async () => {
		const app = await startPlugin({ before: (a) => (a.plugins.plugins["local-vault-agent"] = { api: { ollama: () => ({ url: " http://10.0.0.9:11434 ", model: "gemma" }) } }) });
		const tab = app.settings();
		await app.press(t("set.lva"), tab.row(t("set.lva")));
		expect(app.saved()).toMatchObject({ ollamaUrl: "http://10.0.0.9:11434", ollamaModel: "gemma" });
		expect(tab.value(t("set.chatModel"), t("h.summaries"))).toBe("gemma");
	});

	it.each([["darwin", "arm64", "brew install whisper-cpp"], ["linux", "x64", "curl"]] as const)("on %s the command is copied; no installer for Windows is offered", async (system, arch, command) => {
		onSystem(system, arch);
		machine.gpu = { vendor: system === "darwin" ? "apple" : "none" };
		const app = await startPlugin();
		const row = app.settings().row(t("set.install"));
		await until("the buttons", () => app.buttons(row).length > 1);
		expect(row.textContent).toContain(t(system === "darwin" ? "set.gpuApple" : "set.gpuNone"));
		const labels = app.buttons(row).map((b) => b.textContent);
		for (const windows of ["setup.installCpu", "setup.installGpu", "set.installCpuInstead", "set.installGpuInstead"] as const) expect(labels).not.toContain(t(windows));
		app.buttons(row).at(-1)?.click();
		await until("the copy", () => page.copied.length === 1);
		expect(page.copied[0]).toContain(command);
	});

	it("on Windows the installer is offered, for the GPU that is there", async () => {
		onSystem("win32");
		machine.gpu = { vendor: "nvidia", name: "GeForce RTX 4070", vramGb: 12 };
		const app = await startPlugin();
		const row = app.settings().row(t("set.install"));
		await until("the buttons", () => app.buttons(row).length >= 3);
		expect(row.textContent).toContain("RTX 4070");
		await app.press(t("setup.installGpu"), row);
		expect(app.modal.contentEl.textContent).toContain(t("setup.installWindow"));
		await app.press(t("setup.installOpen"));
		await until("the installer", () => machine.installers.length === 1);
		expect(app.saved().extraServerArgs).toBe("-fa");
	});

	it("speech detection downloads its small model by itself", async () => {
		haveModel("large-v3-turbo");
		const app = await startPlugin();
		await app.settings().set(t("set.vad"), true);
		await until("the download", () => machine.downloads.length === 1);
		expect(machine.downloads[0]).toContain("silero");
	});

	it("closing the tab leaves nothing behind", async () => {
		const app = await startPlugin();
		const count = vi.fn();
		app.plugin.onServerState(count);
		const listeners = (app.plugin as unknown as { serverListeners: Set<unknown> }).serverListeners;
		const before = listeners.size;
		const tab = app.settings();
		expect(listeners.size).toBe(before + 1);
		tab.tab.hide();
		expect(listeners.size).toBe(before);
	});
});
