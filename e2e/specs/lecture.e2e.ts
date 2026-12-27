import { browser, expect } from "@wdio/globals";
import { slidesToMarkdown } from "../../src/core/notes";
import { samplePdf } from "../../src/core/sample";

/** The plugin instance (plugin ids are camel-cased by wdio-obsidian-service). */
type Lc = { renameCourse(from: string, to: string): Promise<unknown>; settings: Record<string, unknown> };

async function exists(path: string): Promise<boolean> {
	return browser.executeObsidian(({ app }, p) => app.vault.getAbstractFileByPath(p) !== null, path);
}

async function read(path: string): Promise<string> {
	return browser.executeObsidian(({ app }, p) => app.vault.adapter.read(p), path);
}

async function backups(): Promise<string[]> {
	return browser.executeObsidian(async ({ app }) => {
		const root = `${app.vault.configDir}/plugins/lecture-companion/backups`;
		return (await app.vault.adapter.exists(root)) ? (await app.vault.adapter.list(root)).folders : [];
	});
}

/**
 * The vault as an old version of the plugin left it: with settings that say nothing of the course notes' new place.
 * Without any settings the plugin is newly installed, and then it moves none of the student's own notes.
 */
async function updatedFromAnOldVersion(): Promise<void> {
	await browser.executeObsidian(async ({ app }) => {
		const plugins = (app as unknown as { plugins: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<boolean> } }).plugins;
		await plugins.disablePlugin("lecture-companion");
		await app.vault.adapter.write(`${app.vault.configDir}/plugins/lecture-companion/data.json`, JSON.stringify({ courseFolder: "Courses", setupShown: true }));
		await plugins.enablePlugin("lecture-companion");
	});
	await browser.waitUntil(() => exists("Courses/Bio/Bio.md"), { timeout: 30_000, timeoutMsg: "course note was not moved" });
	await browser.execute(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));
}

describe("Lecture Companion in Obsidian", function () {
	beforeEach(async function () {
		await browser.reloadObsidian({ vault: "./e2e/vault" });
		// Close anything Obsidian shows on a fresh start, so clicks reach the note.
		await browser.execute(() => document.querySelectorAll<HTMLElement>(".modal-close-button, .modal-container .modal-header-button").forEach((b) => b.click()));
		// And the plugin's own welcome, which lies over the panel's buttons for half a minute.
		await browser.execute(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));
	});

	it("newly installed, leaves the student's own notes where they are", async function () {
		await browser.pause(3_000);
		expect(await exists("Courses/Bio.md")).toBe(true);
		expect(await exists("Courses/Bio/Bio.md")).toBe(false);
		expect(await read("Courses/Algo/Algo.md")).toContain("Old Algo");
		expect(await backups()).toHaveLength(0);
	});

	it("moves a course note from before 0.1.19 into its folder after an update, keeping links, after a backup", async function () {
		await updatedFromAnOldVersion();
		expect(await exists("Courses/Bio.md")).toBe(false);
		// The lecture's link to the course note still works after the move. Check where it resolves,
		// not its text: with "Automatically update internal links" on, Obsidian rewrites it in its
		// own format ([[Bio|Bio]]); with it off, the plugin writes [[Courses/Bio/Bio|Bio]].
		await browser.waitUntil(
			() =>
				browser.executeObsidian(({ app }) => {
					const from = "Courses/Bio/2026-10-14.md";
					const resolved = app.metadataCache.resolvedLinks[from] ?? {};
					const unresolved = app.metadataCache.unresolvedLinks[from] ?? {};
					return (resolved["Courses/Bio/Bio.md"] ?? 0) > 0 && Object.keys(unresolved).length === 0;
				}),
			{ timeout: 15_000, timeoutMsg: "the lecture's link to the moved course note does not resolve to it" },
		);
		const made = await backups();
		expect(made.length).toBeGreaterThan(0);
	});

	it("repairs course-note links left at a course's old folder name, and nothing outside course folders", async function () {
		await updatedFromAnOldVersion();
		await browser.waitUntil(
			() =>
				browser.executeObsidian(
					({ app }, p) => (app.metadataCache.resolvedLinks[p]?.["Courses/Algo/2026-09-01.md"] ?? 0) > 0 && Object.keys(app.metadataCache.unresolvedLinks[p] ?? {}).length === 0,
					"Courses/Algo/Algo.md",
				),
			{ timeout: 30_000, timeoutMsg: "the course note's link to its lecture was not repaired" },
		);
		expect(await read("Courses/Algo/Algo.md")).toContain("- [[Courses/Algo/2026-09-01|2026-09-01 lecture]] — Dynamic programming.");
		expect(await read("Inbox/old-link.md")).toContain("[[Courses/Old Algo/2026-09-01]]");
		expect((await backups()).some((f) => f.includes("repair course links"))).toBe(true);
	});

	it("renames a course, its course note, recording and links", async function () {
		await updatedFromAnOldVersion();
		await browser.executeObsidian(async ({ plugins }) => {
			const lc = (plugins as unknown as { lectureCompanion: Lc }).lectureCompanion;
			// Notes that are set for courses: they move with the folder, and the settings must follow.
			lc.settings.courseNotes = "ML Old = Courses/ML Old/ML Old.md\nLab = Courses/ML Old/2026-10-01.md\nBio = Inbox/links.md";
			await lc.renameCourse("ML Old", "Machine Learning");
		});
		const set = await browser.executeObsidian(({ plugins }) => (plugins as unknown as { lectureCompanion: Lc }).lectureCompanion.settings.courseNotes);
		expect(set).toBe("Machine Learning = Courses/Machine Learning/Machine Learning.md\nLab = Courses/Machine Learning/2026-10-01.md\nBio = Inbox/links.md");
		expect(await exists("Courses/Machine Learning/Machine Learning.md")).toBe(true);
		expect(await exists("Courses/Machine Learning/attachments/Machine Learning 2026-10-01 1000.wav")).toBe(true);
		expect(await exists("Courses/ML Old")).toBe(false);
		const note = await read("Courses/Machine Learning/2026-10-01.md");
		expect(note).toContain('course: Machine Learning');
		expect(note).toContain("Machine Learning 2026-10-01 1000.wav");
		expect(note).not.toContain("ML Old 2026-10-01");
		const inbox = await read("Inbox/links.md");
		expect(inbox).not.toContain("ML Old");
		// The course note's own list of lectures follows the folder too (it used to keep the old path).
		const courseNote = "Courses/Machine Learning/Machine Learning.md";
		expect(await read(courseNote)).not.toContain("ML Old");
		await browser.waitUntil(
			() =>
				browser.executeObsidian(
					({ app }, p) => (app.metadataCache.resolvedLinks[p]?.["Courses/Machine Learning/2026-10-01.md"] ?? 0) > 0 && Object.keys(app.metadataCache.unresolvedLinks[p] ?? {}).length === 0,
					courseNote,
				),
			{ timeout: 15_000, timeoutMsg: "the course note's lecture link does not resolve after the rename" },
		);
		expect((await backups()).some((f) => f.includes("rename ML Old"))).toBe(true);
	});

	// What Obsidian knows of a note's blocks decides here, without a look at its text: the unit tests have a stand-in for that.
	it("leaves last year's note when only slides of this year's course are in it, but not when words are under them", async function () {
		const slides = slidesToMarkdown([
			{ vaultPath: "Syllabus.pdf", title: "Syllabus.pdf", text: "Welcome\n\n# What life is", source: "Canvas · Files" },
			{ vaultPath: "Week 1.pdf", title: "Week 1.pdf" },
		]);
		const target = (): Promise<string> =>
			browser.executeObsidian(({ plugins }) => {
				type Plugin = { noteTargetFor(course: string, date: string): { path: string } };
				return (plugins as unknown as { lectureCompanion: Plugin }).lectureCompanion.noteTargetFor("Biology", "2026-09-02").path;
			});
		await browser.executeObsidian(async ({ app, plugins }, md) => {
			const plugin = (plugins as unknown as { lectureCompanion: Lc & { courses: unknown[] } }).lectureCompanion;
			Object.assign(plugin.settings, { noteMode: "per-course-section", courseNotes: "BIO101 = Notes/bio.md", courseAliases: "1 = Biology 2025\n2 = Biology", formerCourseNames: "biology = Biology 2025" });
			plugin.courses = [
				{ id: 1, name: "BIO 101 2025", courseCode: "BIO101", began: "2025-08-25" },
				{ id: 2, name: "BIO 101 2026", courseCode: "BIO101", began: "2026-08-31" },
			];
			await app.vault.createFolder("Notes");
			await app.vault.create("Notes/bio.md", `## 2026-05-12\n\n### Summary\n\nMitosis.\n\n## 2026-09-01\n\n### Slides\n\n${md}\n`);
		}, slides);
		await browser.waitUntil(async () => (await target()) === "Courses/Biology/Biology.md", { timeout: 15_000, timeoutMsg: "the slides are taken for a lecture" });
		await browser.executeObsidian(({ app, obsidian }) => {
			const note = app.vault.getAbstractFileByPath("Notes/bio.md");
			if (!(note instanceof obsidian.TFile)) throw new Error("note missing");
			return app.vault.append(note, "\nLife has seven signs.\n");
		});
		await browser.waitUntil(async () => (await target()) === "Notes/bio.md", { timeout: 15_000, timeoutMsg: "the words under the slides are not seen" });
	});

	it("plays the recording from a clicked transcript timestamp", async function () {
		await browser.executeObsidian(async ({ app, obsidian }) => {
			const file = app.vault.getAbstractFileByPath("Courses/ML Old/2026-10-01.md");
			if (!(file instanceof obsidian.TFile)) throw new Error("note missing");
			await app.workspace.getLeaf(true).openFile(file, { state: { mode: "preview" } });
		});
		const stamp = browser.$("//span[contains(@class,'lc-timestamp') and text()='[0:02]']");
		await stamp.waitForExist({ timeout: 20_000 });
		await stamp.click();
		await browser.waitUntil(
			async () =>
				browser.execute(() => Array.from(document.querySelectorAll("audio")).some((a) => a.currentTime >= 1.5)),
			{ timeout: 15_000, timeoutMsg: "no audio element was moved to 0:02" },
		);
	});

	it("finds words in a transcript and plays the recording from their time through the API", async function () {
		type Hit = { path: string; course: string; date: string; start: number; text: string; score: number };
		type Api = { hasRecording(p: string): boolean; play(p: string, s: number): Promise<boolean>; search(q: string, o?: { course?: string; limit?: number }): Promise<Hit[]> };
		type WithApi = { api: Api };
		const note = "Courses/ML Old/2026-10-01.md";
		const hasRecording = (p: string): Promise<boolean> =>
			browser.executeObsidian(({ app }, path) => (app as unknown as { plugins: { plugins: Record<string, WithApi> } }).plugins.plugins["lecture-companion"].api.hasRecording(path), p);
		await browser.waitUntil(() => hasRecording(note), { timeout: 20_000, timeoutMsg: "the lecture with an embedded recording has none" });
		expect(await hasRecording("Courses/Algo/2026-09-01.md")).toBe(false);
		const hits = await browser.executeObsidian(({ app }) => (app as unknown as { plugins: { plugins: Record<string, WithApi> } }).plugins.plugins["lecture-companion"].api.search("GRADIENT descent"));
		expect(hits[0]).toMatchObject({ path: note, course: "ML Old", date: "2026-10-01", start: 2, text: "Gradient descent takes small steps downhill." });
		const played = await browser.executeObsidian(({ app }, p) => (app as unknown as { plugins: { plugins: Record<string, WithApi> } }).plugins.plugins["lecture-companion"].api.play(p, 2), note);
		expect(played).toBe(true);
		await browser.waitUntil(
			async () => browser.execute(() => Array.from(document.querySelectorAll(".lc-player audio")).some((a) => (a as HTMLAudioElement).currentTime >= 1.5)),
			{ timeout: 15_000, timeoutMsg: "the floating player was not moved to 0:02" },
		);
		expect(await browser.executeObsidian(({ app }) => (app as unknown as { plugins: { plugins: Record<string, WithApi> } }).plugins.plugins["lecture-companion"].api.play("Courses/Algo/2026-09-01.md", 0))).toBe(false);

		// While a recording runs (the session is only told so: nothing is recorded), play() plays nothing:
		// the player's sound would be recorded. The note keeps its recording.
		type WithSession = WithApi & { session: { status: string; reset(): void } };
		const whileRecording = await browser.executeObsidian(async ({ app }, p) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, WithSession> } }).plugins.plugins["lecture-companion"];
			plugin.session.status = "recording";
			try {
				return { has: plugin.api.hasRecording(p), played: await plugin.api.play(p, 2) };
			} finally {
				plugin.session.status = "idle";
				plugin.session.reset();
			}
		}, note);
		expect(whileRecording).toEqual({ has: true, played: false });
	});

	it("creates the sample lecture without any setup", async function () {
		await browser.executeObsidianCommand("lecture-companion:try-sample");
		// The day it is in Obsidian's own time zone, written as in a note's name.
		const today = await browser.execute(() => {
			const now = new Date();
			return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		});
		const path = `Courses/Sample course/${today}.md`;
		await browser.waitUntil(() => exists(path), { timeout: 20_000 });
		expect(await exists("Courses/Sample course/attachments/Binary search slides.pdf")).toBe(true);
		await browser.waitUntil(async () => (await read(path)).includes("#page=2|slide 2]]"), { timeout: 20_000, timeoutMsg: "slide links missing" });
		expect(await read("Courses/Sample course/Sample course.md")).toContain(today);
	});

	it("shows the note box only while a recording runs, takes a typed note, and inserts the recording time at the cursor", async function () {
		// No microphone, no Whisper, no model: the session is only told it is recording, which is all
		// the box and the command look at. Nothing is recorded and no note is written.
		type Typed = { session: { status: string; reset(): void }; refreshViews(): void; insertRecordingTime(editor: unknown): void };
		const setStatus = (status: string): Promise<void> =>
			browser.executeObsidian(({ app }, s) => {
				const plugin = (app as unknown as { plugins: { plugins: Record<string, Typed> } }).plugins.plugins["lecture-companion"];
				plugin.session.status = s;
				if (s === "idle") plugin.session.reset();
				plugin.refreshViews();
			}, status);
		const boxShown = (): Promise<boolean> => browser.execute(() => document.querySelector(".lc-root input.lc-note-input")?.classList.contains("is-hidden") === false);
		/** A note opened for editing with the cursor at its start; the command's own function is run on its editor. */
		const insertTime = async (path: string): Promise<{ line: string; cursor: number }> =>
			browser.executeObsidian(async ({ app, obsidian }, p) => {
				const plugin = (app as unknown as { plugins: { plugins: Record<string, Typed> } }).plugins.plugins["lecture-companion"];
				const file = app.vault.getAbstractFileByPath(p) ?? (await app.vault.create(p, "typed straight into my notes\n"));
				if (!(file instanceof obsidian.TFile)) throw new Error("note missing");
				const leaf = app.workspace.getLeaf(true);
				await leaf.openFile(file, { state: { mode: "source" } });
				if (!(leaf.view instanceof obsidian.MarkdownView)) throw new Error("no editor");
				const editor = leaf.view.editor;
				editor.setCursor({ line: 0, ch: 0 });
				plugin.insertRecordingTime(editor);
				return { line: editor.getLine(0), cursor: editor.getCursor().ch };
			}, path);

		await browser.executeObsidianCommand("lecture-companion:open-panel");
		await browser.$(".lc-root input.lc-note-input").waitForExist({ timeout: 10_000 });
		expect(await boxShown()).toBe(false);
		expect(await browser.executeObsidian(({ app }) => "lecture-companion:insert-recording-time" in (app as unknown as { commands: { commands: Record<string, unknown> } }).commands.commands)).toBe(true);

		// Without a recording the command writes nothing and says why.
		expect(await insertTime("Inbox/typed-notes.md")).toEqual({ line: "typed straight into my notes", cursor: 0 });
		await browser.waitUntil(() => browser.execute(() => Array.from(document.querySelectorAll(".notice")).some((n) => (n.textContent ?? "").includes("No recording is running"))), { timeout: 10_000, timeoutMsg: "no notice said that no recording is running" });

		// "Recording": the box is there, Enter puts the line into the panel's transcript and empties the box.
		await setStatus("recording");
		await browser.waitUntil(boxShown, { timeout: 10_000, timeoutMsg: "the note box did not appear while recording" });
		await browser.execute(() => {
			const box = document.querySelector<HTMLInputElement>(".lc-root input.lc-note-input");
			if (!box) throw new Error("no note box");
			box.value = "this proof is on the exam";
			box.dispatchEvent(new Event("input", { bubbles: true }));
			box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		await browser.waitUntil(() => browser.execute(() => (document.querySelector(".lc-transcript .lc-mark-note")?.textContent ?? "").endsWith("✏ this proof is on the exam")), { timeout: 10_000, timeoutMsg: "the typed note did not show in the panel's transcript" });
		expect(await browser.execute(() => document.querySelector<HTMLInputElement>(".lc-root input.lc-note-input")?.value)).toBe("");
		// And the command writes the time (0:00: nothing was recorded) in front of the line, cursor behind it.
		expect(await insertTime("Inbox/typed-notes.md")).toEqual({ line: "**[0:00]** typed straight into my notes", cursor: 11 });

		// The recording is over: the box goes away.
		await setStatus("idle");
		await browser.waitUntil(async () => !(await boxShown()), { timeout: 10_000, timeoutMsg: "the note box stayed after the recording" });
	});

	it("switches between the microphone and this computer's audio in the panel", async function () {
		await browser.executeObsidianCommand("lecture-companion:open-panel");
		const select = browser.$(".lc-toolbar select.lc-source");
		await select.waitForExist({ timeout: 10_000 });
		const source = (): Promise<unknown> => browser.executeObsidian(({ app }) => (app as unknown as { plugins: { plugins: Record<string, Lc> } }).plugins.plugins["lecture-companion"].settings.audioSource);
		expect(await select.getValue()).toBe("microphone");
		await select.selectByAttribute("value", "system");
		await browser.waitUntil(async () => (await source()) === "system", { timeout: 10_000, timeoutMsg: "the setting did not follow the panel" });
		// And the other way: a change of the setting (as the settings tab makes it) shows in the panel.
		await browser.executeObsidian(({ app }) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, Lc & { refreshViews(): void }> } }).plugins.plugins["lecture-companion"];
			plugin.settings.audioSource = "both";
			plugin.refreshViews();
		});
		await browser.waitUntil(async () => (await select.getValue()) === "both", { timeout: 10_000, timeoutMsg: "the panel did not follow the setting" });
	});

	it("shows the lectures that wait as one line in the panel, a row each when unfolded, and nothing with an empty list", async function () {
		type Waiting = { add(e: { path: string; course: string; date: string; owed: { transcript: boolean; slides: boolean; summary: boolean } }): void; summaryWritten(target: { path: string }, transcriptWhole: boolean): void; count: number };
		type WithList = Lc & { waiting: Waiting; battery: { reading(): unknown }; refreshViews(): void };
		const note = "Courses/Algo/2026-09-01.md";
		await browser.waitUntil(() => exists(note), { timeout: 30_000 });
		await browser.executeObsidianCommand("lecture-companion:open-panel");
		const queue = browser.$("details.lc-queue");
		await queue.waitForExist({ timeout: 10_000 });
		// Nothing waits: nothing is shown.
		expect(await queue.isDisplayed()).toBe(false);

		// One lecture that waits for its summary, on a battery too low for it: nothing is asked of
		// Whisper or of a chat model, so the line stays as it is for as long as the test looks.
		await browser.executeObsidian(({ app }, path) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, WithList> } }).plugins.plugins["lecture-companion"];
			plugin.battery.reading = () => ({ level: 0.3, charging: false });
			plugin.waiting.add({ path, course: "Algo", date: "2026-09-01", owed: { transcript: false, slides: false, summary: true } });
			plugin.refreshViews();
		}, note);
		const line = browser.$("details.lc-queue > summary");
		await browser.waitUntil(async () => (await queue.isDisplayed()) && (await line.getText()).includes("1 lecture waiting for battery"), { timeout: 10_000, timeoutMsg: "the panel shows no line for the waiting lecture" });
		expect(await browser.$("details.lc-queue .lc-queue-row").isExisting()).toBe(false); // folded: no rows

		await browser.executeObsidianCommand("lecture-companion:show-waiting");
		const row = browser.$("details.lc-queue .lc-queue-row");
		await row.waitForDisplayed({ timeout: 10_000, timeoutMsg: "the command did not unfold the list" });
		expect(await row.$(".lc-queue-open").getText()).toBe("Algo 2026-09-01");
		expect(await row.$(".lc-queue-owed").getText()).toContain("still to do: summary");
		expect(await row.$(".lc-queue-state").getText()).toBe("waiting for the battery to be at 40% or more");

		// The summary is written by hand (as Summarize says it): the lecture waits no more, and the line is gone.
		await browser.executeObsidian(({ app }, path) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, WithList> } }).plugins.plugins["lecture-companion"];
			plugin.waiting.summaryWritten({ path }, true);
			plugin.refreshViews();
		}, note);
		await browser.waitUntil(async () => !(await queue.isDisplayed()), { timeout: 10_000, timeoutMsg: "the line stayed with an empty list" });
	});

	it("while recording shows the note box, the line of waiting lectures (unfolded too) and the status bar item, none hiding another", async function () {
		// As in the two specs above: the session is only told it is recording, and the waiting lecture
		// sits behind a low battery reading, so nothing is asked of Whisper or of a chat model.
		type Waiting = { add(e: { path: string; course: string; date: string; owed: { transcript: boolean; slides: boolean; summary: boolean } }): void; summaryWritten(target: { path: string }, transcriptWhole: boolean): void };
		type Live = Lc & { session: { status: string; course: string; reset(): void }; waiting: Waiting; battery: { reading(): unknown }; refreshViews(): void };
		const note = "Courses/Algo/2026-09-01.md";
		await browser.waitUntil(() => exists(note), { timeout: 30_000 });
		// The first time the panel is opened in a fresh vault the setup checklist opens over the whole
		// window, and this spec looks at what is on top: it is told the checklist was shown already.
		// Whatever modal is still open is closed, not looked past.
		await browser.executeObsidian(({ app }) => {
			(app as unknown as { plugins: { plugins: Record<string, { settings: { setupShown: boolean } }> } }).plugins.plugins["lecture-companion"].settings.setupShown = true;
		});
		await browser.executeObsidianCommand("lecture-companion:open-panel");
		await browser.$(".lc-root input.lc-note-input").waitForExist({ timeout: 10_000 });
		await browser.execute(() => {
			for (const button of Array.from(document.querySelectorAll<HTMLElement>(".modal-container .modal-close-button, .modal-container .modal-header-button"))) button.click();
		});
		await browser.waitUntil(() => browser.execute(() => document.querySelector(".modal-container") === null), { timeout: 10_000, timeoutMsg: "a modal stayed open over the panel" });
		await browser.executeObsidian(({ app }, path) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, Live> } }).plugins.plugins["lecture-companion"];
			plugin.battery.reading = () => ({ level: 0.3, charging: false });
			plugin.waiting.add({ path, course: "Algo", date: "2026-09-01", owed: { transcript: false, slides: false, summary: true } });
			plugin.session.course = "Algo";
			plugin.session.status = "recording";
			// The status bar follows the session's own events; the panel is told directly.
			(plugin.session as unknown as { emit(): void }).emit();
			plugin.refreshViews();
		}, note);
		await browser.executeObsidianCommand("lecture-companion:show-waiting");
		await browser.$("details.lc-queue .lc-queue-row").waitForDisplayed({ timeout: 10_000, timeoutMsg: "the list did not unfold during the recording" });
		const shown = (): Promise<{ box: boolean; line: boolean; transcript: boolean; status: string }> =>
			browser.execute(() => {
				// Shown, and not covered by another element of the panel at its centre.
				const visible = (el: Element | null): boolean => {
					if (!(el instanceof HTMLElement) || el.offsetParent === null) return false;
					const r = el.getBoundingClientRect();
					if (r.width === 0 || r.height === 0) return false;
					const top = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 8));
					// A notice that happens to lie over the side panel for a moment is not part of the panel.
					return top !== null && (el === top || el.contains(top) || top.closest(".notice-container") !== null);
				};
				return {
					box: visible(document.querySelector(".lc-root input.lc-note-input")),
					line: visible(document.querySelector("details.lc-queue > summary")),
					transcript: visible(document.querySelector(".lc-root .lc-transcript")),
					status: document.querySelector(".status-bar .lc-statusbar:not(.is-hidden)")?.textContent ?? "",
				};
			});
		await browser.waitUntil(async () => {
			const now = await shown();
			return now.box && now.line && now.transcript && now.status.includes("Algo");
		}, { timeout: 10_000, timeoutMsg: "the note box, the queue line, the transcript and the status bar item were not all shown" });
		expect((await shown()).status).toBe("● 0:00 Algo");

		// The recording is over and the lecture finished: the box, the line and the status bar item go.
		await browser.executeObsidian(({ app }, path) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, Live> } }).plugins.plugins["lecture-companion"];
			plugin.waiting.summaryWritten({ path }, true);
			plugin.session.status = "idle";
			plugin.session.reset();
			plugin.refreshViews();
		}, note);
		await browser.waitUntil(async () => {
			const now = await shown();
			return !now.box && !now.line && now.status === "";
		}, { timeout: 10_000, timeoutMsg: "the box, the line or the status bar item stayed after the recording" });
	});

	it("greys out Summarize and Open note until the course and date have a lecture note, and hides Ask without Local Vault Agent", async function () {
		await browser.executeObsidianCommand("lecture-companion:open-panel");
		await browser.$(".lc-toolbar button.lc-summarize").waitForExist({ timeout: 10_000 });
		// Read from the page, nothing is clicked: the setup checklist may be open over the panel.
		const greyed = (): Promise<boolean[]> =>
			browser.execute(() => ["lc-summarize", "lc-open-note"].map((cls) => document.querySelector(`.lc-toolbar button.${cls}`)?.getAttribute("aria-disabled") === "true"));
		const allGreyed = async (): Promise<boolean> => (await greyed()).every((g) => g);
		const noneGreyed = async (): Promise<boolean> => (await greyed()).every((g) => !g);
		const type = (course: string, date: string): Promise<void> =>
			browser.execute(
				(c, d) => {
					const courseBox = document.querySelector<HTMLInputElement>(".lc-toolbar input.lc-course");
					const dateBox = document.querySelector<HTMLInputElement>(".lc-toolbar input.lc-date");
					if (!courseBox || !dateBox) throw new Error("no course or date box");
					courseBox.value = c;
					dateBox.value = d;
					courseBox.dispatchEvent(new Event("input", { bubbles: true }));
					dateBox.dispatchEvent(new Event("input", { bubbles: true }));
				},
				course,
				date,
			);
		// No course typed: both are there (not hidden) and greyed out, and the tooltip says why.
		await browser.waitUntil(allGreyed, { timeout: 15_000, timeoutMsg: "Summarize and Open note are not greyed out without a course" });
		expect(await browser.execute(() => ["lc-summarize", "lc-open-note"].map((cls) => document.querySelector(`.lc-toolbar button.${cls}`)?.classList.contains("is-hidden")))).toEqual([false, false]);
		expect(await browser.execute(() => document.querySelector(".lc-toolbar button.lc-summarize")?.getAttribute("aria-label"))).toContain("course first");
		// Local Vault Agent is not installed in this vault.
		expect(await browser.execute(() => document.querySelector(".lc-toolbar button.lc-ask")?.classList.contains("is-hidden"))).toBe(true);
		// A course and a date that have a note in the test vault.
		await type("Algo", "2026-09-01");
		await browser.waitUntil(noneGreyed, { timeout: 15_000, timeoutMsg: "Summarize and Open note stayed greyed out with a note there" });
		expect(await browser.execute(() => document.querySelector(".lc-toolbar button.lc-open-note")?.getAttribute("aria-label"))).toBe("Open lecture note");
		// The day after has none, until one is created.
		await type("Algo", "2026-09-02");
		await browser.waitUntil(allGreyed, { timeout: 15_000, timeoutMsg: "Summarize and Open note are not greyed out for a date without a note" });
		await browser.executeObsidian(async ({ app }) => {
			await app.vault.create("Courses/Algo/2026-09-02.md", "## My notes\n");
		});
		await browser.waitUntil(noneGreyed, { timeout: 15_000, timeoutMsg: "Summarize and Open note did not follow the new note" });
	});

	it("offers a recording that appears in the recording inbox, and remembers Not now", async function () {
		const recording = "Phone/2026-11-02 10.02.12.wav";
		await browser.executeObsidian(async ({ app }, path) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, Lc> } }).plugins.plugins["lecture-companion"];
			plugin.settings.recordingInboxFolder = "Phone";
			// 2 November 2026 is a Monday. The schedule is only for the guess: no "starts in 2 min" prompt on a Monday morning.
			plugin.settings.classSchedule = "Machine Learning = Mon 10:00-10:50";
			plugin.settings.classReminders = false;
			// One second of silence as a 16 kHz mono WAV: a real audio file, and nothing here needs Whisper or a model.
			const samples = 16000;
			const wav = new DataView(new ArrayBuffer(44 + samples * 2));
			const ascii = (at: number, s: string): void => {
				for (let i = 0; i < s.length; i++) wav.setUint8(at + i, s.charCodeAt(i));
			};
			ascii(0, "RIFF");
			wav.setUint32(4, 36 + samples * 2, true);
			ascii(8, "WAVEfmt ");
			wav.setUint32(16, 16, true);
			wav.setUint16(20, 1, true);
			wav.setUint16(22, 1, true);
			wav.setUint32(24, 16000, true);
			wav.setUint32(28, 32000, true);
			wav.setUint16(32, 2, true);
			wav.setUint16(34, 16, true);
			ascii(36, "data");
			wav.setUint32(40, samples * 2, true);
			if (!app.vault.getAbstractFileByPath("Phone")) await app.vault.createFolder("Phone");
			await app.vault.createBinary(path, wav.buffer);
		}, recording);
		// The file must keep its size for a few seconds before it is offered; a slow machine gets a minute.
		const offered = (): Promise<string> =>
			browser.execute(() => Array.from(document.querySelectorAll(".notice")).map((n) => n.textContent ?? "").find((text) => text.includes("Recording from")) ?? "");
		await browser.waitUntil(async () => (await offered()) !== "", { timeout: 60_000, interval: 1000, timeoutMsg: "the recording in the inbox was not offered" });
		const text = await offered();
		expect(text).toContain("10:02");
		expect(text).toContain("Machine Learning?");
		expect(text).toContain("Transcribe");
		await browser.execute(() => {
			const notice = Array.from(document.querySelectorAll(".notice")).find((n) => (n.textContent ?? "").includes("Recording from"));
			const notNow = Array.from(notice?.querySelectorAll("button") ?? []).find((b) => b.textContent === "Not now");
			if (!notNow) throw new Error("the notice has no Not now button");
			notNow.click();
		});
		const remembered = await browser.executeObsidian(({ app }) => JSON.stringify(app.loadLocalStorage("lecture-companion-inbox-not-now") ?? null));
		expect(remembered).toContain(recording);
		// Nothing was transcribed or moved, and the command still lists the file.
		expect(await exists(recording)).toBe(true);
		expect(await exists("Courses/Machine Learning")).toBe(false);
		await browser.executeObsidianCommand("lecture-companion:look-at-recording-inbox");
		const rowText = (): Promise<string> => browser.execute(() => document.querySelector(".modal .lc-inbox-row")?.textContent ?? "");
		await browser.waitUntil(async () => (await rowText()).includes("2026-11-02 10.02.12.wav"), { timeout: 15_000, timeoutMsg: "the command did not list the recording" });
		expect(await rowText()).toContain("Machine Learning?");
	});

	it("tells Local Vault Agent what it is doing, and holds a waiting summary while that plugin's user chats", async function () {
		type Activity = { recording: boolean; summarizing: boolean; background: boolean };
		type Api = { activity?(): Activity; onActivity?(cb: () => void): () => void };
		type Row = { state: { kind: string } };
		type WithApi = Lc & {
			api: Api;
			chatOwner: { hold(): () => void };
			battery: { reading(): unknown };
			waiting: { add(e: { path: string; course: string; date: string; owed: { transcript: boolean; slides: boolean; summary: boolean } }): void; run(): Promise<number>; snapshot(): { rows: Row[] }; summaryWritten(target: { path: string }, transcriptWhole: boolean): void };
		};
		type Plugins = { plugins: Record<string, unknown> };
		const note = "Courses/Algo/2026-09-01.md";
		await browser.waitUntil(() => exists(note), { timeout: 30_000 });

		// activity() and onActivity(): the user's request to the chat model is told, once on and once off.
		const told = await browser.executeObsidian(({ app }) => {
			const plugin = (app as unknown as { plugins: Plugins }).plugins.plugins["lecture-companion"] as WithApi;
			const seen: Activity[] = [];
			const before = plugin.api.activity?.();
			const off = plugin.api.onActivity?.(() => seen.push(plugin.api.activity?.() as Activity));
			const release = plugin.chatOwner.hold();
			release();
			off?.();
			plugin.chatOwner.hold()();
			return { before, seen };
		});
		expect(told.before).toEqual({ recording: false, summarizing: false, background: false });
		expect(told.seen).toEqual([
			{ recording: false, summarizing: true, background: false },
			{ recording: false, summarizing: false, background: false },
		]);

		// A stand-in for Local Vault Agent 0.13.0 whose user is chatting: the summary waits, and says why.
		const kind = await browser.executeObsidian(async ({ app }, path) => {
			const plugins = (app as unknown as { plugins: Plugins }).plugins.plugins;
			const plugin = plugins["lecture-companion"] as WithApi;
			(window as unknown as { lcE2eLva?: unknown }).lcE2eLva = plugins["local-vault-agent"];
			plugins["local-vault-agent"] = { api: { version: 1, activity: () => ({ chat: true, background: false }), onActivity: () => () => undefined } };
			plugin.battery.reading = () => ({ level: 1, charging: true });
			plugin.waiting.add({ path, course: "Algo", date: "2026-09-01", owed: { transcript: false, slides: false, summary: true } });
			await plugin.waiting.run();
			return plugin.waiting.snapshot().rows[0]?.state.kind;
		}, note);
		expect(kind).toBe("agent");

		await browser.executeObsidian(({ app }, path) => {
			const plugins = (app as unknown as { plugins: Plugins }).plugins.plugins;
			const plugin = plugins["lecture-companion"] as WithApi;
			plugin.waiting.summaryWritten({ path }, true);
			const before = (window as unknown as { lcE2eLva?: unknown }).lcE2eLva;
			if (before === undefined) delete plugins["local-vault-agent"];
			else plugins["local-vault-agent"] = before;
		}, note);
	});

	it("imports a note as a lecture", async function () {
		await browser.executeObsidian(async ({ app, obsidian }) => {
			const file = app.vault.getAbstractFileByPath("Inbox/class-notes.md");
			if (!(file instanceof obsidian.TFile)) throw new Error("note missing");
			await app.workspace.getLeaf(true).openFile(file);
		});
		await browser.executeObsidianCommand("lecture-companion:import-note");
		const modal = browser.$(".modal .lc-import-form");
		await modal.waitForExist({ timeout: 10_000 });
		await browser.execute(() => {
			const form = document.querySelector(".modal .lc-import-form");
			if (!form) throw new Error("no form");
			const course = form.querySelector<HTMLInputElement>("input[list]");
			const date = form.querySelector<HTMLInputElement>("input[type=date]");
			const slides = form.querySelector<HTMLSelectElement>("select");
			const summarize = form.querySelector<HTMLInputElement>(".lc-import-check input");
			if (course) course.value = "Algorithms";
			if (date) date.value = "2026-11-02";
			if (slides) slides.value = "off";
			if (summarize) summarize.checked = false;
		});
		await browser.$("//div[contains(@class,'modal')]//button[text()='Import']").click();
		await browser.waitUntil(() => exists("Courses/Algorithms/2026-11-02.md"), { timeout: 20_000 });
		const note = await read("Courses/Algorithms/2026-11-02.md");
		expect(note).toContain("Hash tables map keys to buckets");
		expect(note).toContain("## My notes");
	});

	// What a plugin is handed for a note from Notepad, or from Git on Windows, only a real Obsidian shows.
	it("finds the tasks of a note with Windows line ends, and leaves it with them", async function () {
		const path = "Courses/Windows/2026-11-05.md";
		const lines = ["---", "course: Windows", "date: 2026-11-05", "tags:", "  - lecture", "---", "", "## Summary", "", "### Overview", "Sorting.", "", "## Transcript", "", "**[0:00]** Welcome.", "", "## My notes", "", "Before.", "", "- [ ] Read chapter 4", "", "After.", ""];
		const handed = await browser.executeObsidian(async ({ app, obsidian }, [p, text]) => {
			await app.vault.createFolder("Courses/Windows");
			const note = await app.vault.create(p ?? "", text ?? "");
			if (note instanceof obsidian.TFile) await app.workspace.getLeaf(true).openFile(note);
			return app.vault.read(note);
		}, [path, lines.join("\r\n")]);
		expect(handed).toContain("## My notes\r\n");
		await browser.executeObsidianCommand("lecture-companion:move-todos");
		await browser.waitUntil(async () => (await exists("Courses/Windows/Windows.md")) && (await read("Courses/Windows/Windows.md")).includes("- [ ] Read chapter 4"), { timeout: 15_000, timeoutMsg: "the task is not in the course's list" });
		const note = await read(path);
		expect(note.split("\r\n")).toEqual(lines.filter((_, i) => i !== 20 && i !== 21));
	});

	// Obsidian's own PDF reader and link index are at work here: the unit tests have stand-ins for both.
	it("reads a deck the student put into the Slides section, and links the transcript to its pages", async function () {
		const deck = samplePdf([
			["Sorting", "We compare bubble sort and merge sort today"],
			["Bubble sort", "Neighbours are compared and swapped until nothing moves"],
			["Merge sort", "Split the list into halves, then merge the sorted halves"],
		]);
		await browser.executeObsidian(async ({ app, obsidian }, pdf) => {
			const dir = "Courses/Own Slides";
			await app.vault.createFolder(`${dir}/attachments`);
			await app.vault.createBinary(`${dir}/attachments/Week 3.pdf`, new TextEncoder().encode(pdf).buffer);
			const transcript = [
				"**[0:00]** Welcome, today we compare two ways of sorting, bubble sort and merge sort.",
				"**[1:10]** In bubble sort neighbours are compared and swapped, again and again, until nothing moves.",
				"**[4:55]** Merge sort splits the list into halves, and then merges the sorted halves.",
			].join("\n\n");
			const note = await app.vault.create(`${dir}/2026-11-04.md`, `---\ncourse: Own Slides\ndate: 2026-11-04\n---\n\n## Slides\n\n![[Week 3.pdf]]\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\n${transcript}\n\n## My notes\n`);
			if (note instanceof obsidian.TFile) await app.workspace.getLeaf(true).openFile(note);
		}, deck);
		await browser.waitUntil(() => browser.executeObsidian(({ app }) => app.metadataCache.getFirstLinkpathDest("Week 3.pdf", "Courses/Own Slides/2026-11-04.md") !== null), { timeout: 10_000, timeoutMsg: "Obsidian does not know the deck" });
		await browser.executeObsidianCommand("lecture-companion:align-slides");
		await browser.waitUntil(async () => (await read("Courses/Own Slides/2026-11-04.md")).includes("#page=3|slide 3]]"), { timeout: 30_000, timeoutMsg: "the transcript has no link to the third page" });
		const note = await read("Courses/Own Slides/2026-11-04.md");
		expect(note).toContain("> [!note]- Slide text: Week 3");
		expect(note).toContain("--- Page 2 ---");
		expect(note).toMatch(/\*\*\[4:55\]\*\*.*#page=3\|slide 3\]\]/);
	});

	// The way every request takes in the plugin: the window's, and Obsidian's own when that fails.
	it("says that the chat server cannot be reached, where nothing answers", async function () {
		const said = await browser.executeObsidian(async ({ plugins }) => {
			type Plugin = Lc & { llm(): { version(): Promise<string> } };
			const plugin = (plugins as unknown as { lectureCompanion: Plugin }).lectureCompanion;
			const out: string[] = [];
			for (const provider of ["ollama", "openai"]) {
				Object.assign(plugin.settings, { llmProvider: provider, ollamaUrl: "http://127.0.0.1:9", openaiUrl: "http://127.0.0.1:9" });
				out.push(await plugin.llm().version().then(() => "it answered", (err: Error) => err.message));
			}
			return out;
		});
		expect(said[0]).toContain("Cannot reach Ollama at http://127.0.0.1:9");
		expect(said[1]).toContain("http://127.0.0.1:9");
		expect(said[1]).not.toMatch(/^(?:Failed to fetch|net::)/);
	});

	// No Whisper and no model: the summary and the transcript are written by the test, and the
	// plugin's own methods are called with them. Nothing is timed but the start of Obsidian.
	it("adds a lecture's deadlines to the course TODO list once, and lists marked moments in a review note", async function () {
		const out = await browser.executeObsidian(async ({ app, plugins }) => {
			type Source = { summary: string; previous?: string; label: string };
			type Plugin = {
				addLectureDeadlines(course: string, target: { path: string }, source: Source): Promise<number>;
				makeReviewNote(course: string, from: string, to: string, overview: boolean): Promise<{ path: string; lectures: number }>;
			};
			const plugin = (plugins as unknown as { lectureCompanion: Plugin }).lectureCompanion;
			const dir = "Courses/Deadline Demo";
			const summary = "### In one sentence\nKernels.\n### Announcements and deadlines\n- Homework 3 is due Friday at noon [0:05]\n- The midterm is on 14 November [0:20]";
			const transcript = [
				"**[0:00]** Today we look at kernels.",
				"**[0:05]** Homework three is due Friday at noon.",
				"**[0:10]** ❓ Confusing",
				"**[0:12]** The kernel trick avoids computing the features.",
				"**[0:20]** The midterm is on the fourteenth of November.",
				"**[0:25]** ⭐ Important",
			].join("\n\n");
			await app.vault.createFolder(dir);
			await app.vault.create(`${dir}/2026-11-03.md`, `---\ncourse: Deadline Demo\ndate: 2026-11-03\n---\n\n## Summary\n\n${summary}\n\n## Transcript\n\n${transcript}\n\n## My notes\n`);
			const target = { path: `${dir}/2026-11-03.md` };
			const source: Source = { summary, previous: "", label: "2026-11-03" };
			const first = await plugin.addLectureDeadlines("Deadline Demo", target, source);
			// Summarized again: the same two announcements in other words, cited at the same paragraphs.
			const reworded = "### Announcements and deadlines\n- Friday at noon is the deadline for homework 3 [0:05]\n- Midterm: 14 November [0:20]";
			const second = await plugin.addLectureDeadlines("Deadline Demo", target, { ...source, summary: reworded, previous: summary });
			const review = await plugin.makeReviewNote("Deadline Demo", "2026-11-01", "2026-11-30", false);
			return { first, second, review: review.path, lectures: review.lectures };
		});
		expect(out.first).toBe(2);
		expect(out.second).toBe(0);
		const link = "([[Courses/Deadline Demo/2026-11-03|2026-11-03]])";
		const course = await read("Courses/Deadline Demo/Deadline Demo.md");
		expect(course).toContain("## TODO");
		expect(course).toContain(`- [ ] Homework 3 is due Friday at noon [0:05] ${link}`);
		expect(course).toContain(`- [ ] The midterm is on 14 November [0:20] ${link}`);
		expect(course.split("\n").filter((l) => l.startsWith("- [ ]"))).toHaveLength(2);
		expect(out.lectures).toBe(1);
		const review = await read(out.review);
		expect(review).toContain("## Marked confusing\n\n- [[Courses/Deadline Demo/2026-11-03|2026-11-03]] [0:10] — The kernel trick avoids computing the features.");
		// The mark at the very end of the transcript takes the paragraph before it.
		expect(review).toContain("## Marked important\n\n- [[Courses/Deadline Demo/2026-11-03|2026-11-03]] [0:25] — The midterm is on the fourteenth of November.");
	});
});
