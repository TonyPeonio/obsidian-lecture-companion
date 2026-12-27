// What must stay as it is because something outside this code depends on it: the notes and settings of
// everyone who has the plugin, the names other plugins use, what a hotkey or a style of the user names.
// A test here that fails is a question, not a chore: what happens to those who have the old one?
// Change it only together with something that carries the old form over (see migrateSettings).

import { readdirSync, readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { isLectureNote, renderLectureNote, sectionBody, slidesToMarkdown } from "../src/core/notes";
import { parseTranscript } from "../src/core/transcript";
import { parseSlidePages } from "../src/core/align";
import { parseOpenRecording } from "../src/core/recording";
import { parseWaitingList } from "../src/core/waiting";
import { DEFAULT_SETTINGS, migrateSettings } from "../src/settings";

const root = path.resolve(__dirname, "..");
const read = (file: string): string => readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");
const sources = (dir = "src"): string[] => readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(`${dir}/${e.name}`) : e.name.endsWith(".ts") ? [`${dir}/${e.name}`] : []));
const code = sources().filter((f) => !/i18n-/.test(f)).map(read).join("\n");

describe("a lecture note", () => {
	// Every note anyone has written looks like this, and the plugin finds its parts by these headings.
	it("is written in this form", () => {
		const note = renderLectureNote({ course: 'Bio "A"', date: "2026-03-02", audioPath: "Courses/Bio/attachments/Bio 2026-03-02.webm", slides: [{ vaultPath: "Courses/Bio/attachments/Week 3.pdf", title: "Week 3", source: "Canvas", text: "--- Page 1 ---\nSorting" }], summary: "### Overview\nText", transcript: [{ start: 0, end: 4, text: "Hello." }, { start: 70, end: 72, text: "Next." }], myNotes: "mine" } as Parameters<typeof renderLectureNote>[0]);
		expect(note).toBe(`---
course: "Bio \\"A\\""
date: 2026-03-02
tags:
  - lecture
audio: "[[Bio 2026-03-02.webm]]"
---

## Slides

![[Week 3.pdf]]
[[Week 3.pdf|Week 3]] — Canvas

> [!note]- Slide text: Week 3
> --- Page 1 ---
> Sorting

## Summary

### Overview
Text

## Transcript

**[0:00]** Hello.

**[1:10]** Next.

## My notes

mine
`);
		expect(isLectureNote(note)).toBe(true);
		expect(parseTranscript(sectionBody(note, "Transcript") ?? "").map((p) => p.start)).toEqual([0, 70]);
		expect(parseSlidePages(sectionBody(note, "Slides") ?? "")).toHaveLength(1);
	});

	it("of a meeting has no slides and another tag", () => {
		const note = renderLectureNote({ course: "Standup", date: "2026-03-02", kind: "meeting" } as Parameters<typeof renderLectureNote>[0]);
		expect(note).toContain("  - meeting");
		expect([...note.matchAll(/^## (.+)$/gm)].map((m) => m[1])).toEqual(["Summary", "Transcript", "My notes"]);
	});

	it("without anything yet has its headings and says so", () => {
		const note = renderLectureNote({ course: "Bio", date: "2026-03-02" } as Parameters<typeof renderLectureNote>[0]);
		for (const text of ["_No slides yet._", "_No summary yet._", "_No transcript yet._"]) expect(note).toContain(text);
	});

	it("a deck without text is embedded and linked", () => {
		expect(slidesToMarkdown([{ vaultPath: "a/b.pdf", title: "B" }] as Parameters<typeof slidesToMarkdown>[0])).toBe("![[b.pdf]]\n[[b.pdf|B]]");
	});
});

describe("the settings in data.json", () => {
	// A renamed setting loses what the user chose. A changed default changes the plugin for everyone who
	// never touched that setting.
	it("have these names and defaults", () => {
		expect(DEFAULT_SETTINGS).toEqual({
			whisperBinaryPath: "", whisperModel: "large-v3-turbo", threads: 0, language: "en", remoteWhisperUrl: "", idleUnloadMinutes: 10, useVad: false, extraServerArgs: "",
			keepAudio: true, attachmentFolder: "{{notefolder}}/attachments", chunkSeconds: 20, silenceCutMs: 700, audioSource: "microphone", inputDeviceId: "", maxRecordingMinutes: 180, autoStopSilenceMinutes: 15,
			canvasUrl: "", canvasToken: "", lookbackDays: 1, slideMatching: "ask", convertPptxToPdf: true, keepPptx: false, courseAliases: "", hiddenCourses: "",
			courseFolder: "Courses", courseNotes: "", dateHeading: "## {{date}}", autoPullDaily: false, lastCanvasPull: "",
			ollamaUrl: "http://localhost:11434", ollamaModel: "qwen3.5:9b", summarizeOnStop: true, numCtx: 32768, thinking: "off", summaryInstructions: "", flashcards: false,
			noteMode: "per-lecture", manualCourses: "", agentBridge: true, formerCourseNames: "", pastCourses: "", meetings: "", meetingFolder: "Meetings", courseNotesInFolders: false, courseLinksRepaired: false,
			whisperVocabulary: true, vocabularyExtra: "", alignSlides: true, readOwnSlides: true, detectQuestions: true, catchUpMinutes: 5,
			classReminders: true, classRemindersCanvas: true, classSchedule: "", reminderLeadMinutes: 2, lms: "none", moodleUrl: "", moodleToken: "",
			llmProvider: "ollama", openaiUrl: "http://localhost:1234", openaiModel: "", openaiKey: "", summaryLanguage: "", translateLanguage: "English", setupShown: false, flashcardsOffered: false,
			batterySaver: true, batteryTranscribeAbove: 50, batterySummaryAtLeast: 40, batteryIgnoreWhenCharging: false, catchUpWhileRecording: true, deadlinesToTodo: true, recordingInboxFolder: "",
			speechProvider: "whisper", speechApiUrl: "https://api.groq.com/openai/v1", speechApiModel: "whisper-large-v3-turbo", speechApiKey: "", showAdvanced: false,
		});
	});

	it("of someone who had the plugin before Moodle was there keep Canvas", () => {
		const old = migrateSettings({ canvasUrl: "https://school.example", canvasToken: "x", whisperBinaryPath: "" });
		expect(old).toMatchObject({ lms: "canvas", setupShown: true, showAdvanced: true, batterySummaryAtLeast: 80 });
	});

	it("of a first start are the defaults; the checklist is still to be shown", () => {
		// There are no notes of an earlier version to move: what is in the course folder is the student's own.
		expect(migrateSettings(null)).toEqual({ ...DEFAULT_SETTINGS, courseNotesInFolders: true, courseLinksRepaired: true });
		// Settings that could not be read say nothing about that.
		expect(migrateSettings(undefined)).toEqual(DEFAULT_SETTINGS);
		expect(migrateSettings(null).setupShown).toBe(false);
	});

	it("that are saved now are not changed at the next start", () => {
		const saved = { ...DEFAULT_SETTINGS, slideMatching: "always" as const, canvasUrl: "https://school.example", canvasToken: "x", lms: "none" as const };
		expect(migrateSettings(saved)).toEqual(saved);
	});
});

describe("what is kept on this device", () => {
	it("is kept under these names", () => {
		const keys = [...code.matchAll(/_KEY = "([^"]+)"/g)].map((m) => m[1]).sort();
		expect(keys).toEqual(["lecture-companion-cards-made", "lecture-companion-deadlines-offered", "lecture-companion-device", "lecture-companion-inbox-not-now", "lecture-companion-inbox-run", "lecture-companion-no-summary-yet", "lecture-companion-open-recording", "lecture-companion-summary-ends", "lecture-companion-waiting-lectures", "lecture-companion-whisper-running", "lecture-companion-whisper-speeds"]);
	});

	// A recording that was cut off by an update of the plugin is read by the next version.
	it("a cut-off recording and a waiting lecture in the form of 0.12 are understood", () => {
		const open = { audioPath: "a.webm", notePath: "n.md", course: "Bio", date: "2026-03-02", transcribedSec: 40, typed: [{ at: 12, text: "exam" }] };
		expect(parseOpenRecording(open)).toMatchObject({ audioPath: "a.webm", notePath: "n.md", course: "Bio", date: "2026-03-02", transcribedSec: 40 });
		const waiting = [{ path: "n.md", course: "Bio", date: "2026-03-02", owed: { transcript: true, slides: false, summary: true }, attempts: 1, addedAt: 5 }];
		expect(parseWaitingList(waiting)).toEqual(waiting);
	});
});

describe("names others use", () => {
	it("the plugin's id, its panel and what it runs on", () => {
		const manifest = JSON.parse(read("manifest.json")) as Record<string, unknown>;
		expect(manifest).toMatchObject({ id: "lecture-companion", isDesktopOnly: true, minAppVersion: "1.8.7" });
		// The place of the panel in everyone's workspace is saved under this name.
		expect(code).toContain('VIEW_TYPE = "lecture-companion-view"');
	});
});

describe("styles", () => {
	const styles = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
	const styled = [...new Set([...styles.matchAll(/\.(lc-[\w-]+)/g)].map((m) => m[1] ?? ""))];

	it("are there for a class the code uses, not for one that was renamed", () => {
		const built = [...code.matchAll(/(lc-[\w-]*-)\$\{/g)].map((m) => m[1] ?? "");
		expect(styled.filter((name) => !new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code) && !built.some((b) => name.startsWith(b)))).toEqual([]);
	});

	it("touch only what is the plugin's own", () => {
		const selectors = styles.replace(/@[\w-]+[^{;]*;/g, "").match(/[^{}]+(?=\{)/g) ?? [];
		const foreign = selectors.filter((s) => !s.trim().startsWith("@") && !/^\s*(?:from|to|\d+%)/.test(s)).flatMap((s) => s.split(/,(?![^(]*\))/)).map((s) => s.trim()).filter((s) => !s.includes("lc-"));
		expect(foreign).toEqual([]);
	});
});
