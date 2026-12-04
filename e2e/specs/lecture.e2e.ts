import { browser, expect } from "@wdio/globals";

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

describe("Lecture Companion in Obsidian", function () {
	beforeEach(async function () {
		await browser.reloadObsidian({ vault: "./e2e/vault" });
		// Close anything Obsidian shows on a fresh start, so clicks reach the note.
		await browser.execute(() => document.querySelectorAll<HTMLElement>(".modal-close-button").forEach((b) => b.click()));
	});

	it("moves a course note from before 0.1.19 into its folder on first start, keeping links, after a backup", async function () {
		await browser.waitUntil(() => exists("Courses/Bio/Bio.md"), { timeout: 30_000, timeoutMsg: "course note was not moved" });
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
		await browser.waitUntil(() => exists("Courses/Bio/Bio.md"), { timeout: 30_000 });
		await browser.executeObsidian(async ({ plugins }) => {
			await (plugins as unknown as { lectureCompanion: Lc }).lectureCompanion.renameCourse("ML Old", "Machine Learning");
		});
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

	it("plays the recording from a clicked transcript timestamp", async function () {
		await browser.executeObsidian(async ({ app, obsidian }) => {
			const file = app.vault.getAbstractFileByPath("Courses/ML Old/2026-10-01.md");
			if (!(file instanceof obsidian.TFile)) throw new Error("note missing");
			await app.workspace.getLeaf(true).openFile(file, { state: { mode: "preview" } });
		});
		const stamp = await browser.$("//span[contains(@class,'lc-timestamp') and text()='[0:02]']");
		await stamp.waitForExist({ timeout: 20_000 });
		await stamp.click();
		await browser.waitUntil(
			async () =>
				browser.execute(() => Array.from(document.querySelectorAll("audio")).some((a) => a.currentTime >= 1.5)),
			{ timeout: 15_000, timeoutMsg: "no audio element was moved to 0:02" },
		);
	});

	it("creates the sample lecture without any setup", async function () {
		await browser.executeObsidianCommand("lecture-companion:try-sample");
		const today = await browser.executeObsidian(({ obsidian }) => obsidian.moment().format("YYYY-MM-DD"));
		const path = `Courses/Sample course/${today}.md`;
		await browser.waitUntil(() => exists(path), { timeout: 20_000 });
		expect(await exists("Courses/Sample course/attachments/Binary search slides.pdf")).toBe(true);
		await browser.waitUntil(async () => (await read(path)).includes("#page=2|slide 2]]"), { timeout: 20_000, timeoutMsg: "slide links missing" });
		expect(await read("Courses/Sample course/Sample course.md")).toContain(today);
	});

	it("switches between the microphone and this computer's audio in the panel", async function () {
		await browser.executeObsidianCommand("lecture-companion:open-panel");
		const select = await browser.$(".lc-toolbar select.lc-source");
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
		const queue = await browser.$("details.lc-queue");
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
		const line = await browser.$("details.lc-queue > summary");
		await browser.waitUntil(async () => (await queue.isDisplayed()) && (await line.getText()).includes("1 lecture waiting for battery"), { timeout: 10_000, timeoutMsg: "the panel shows no line for the waiting lecture" });
		expect(await browser.$("details.lc-queue .lc-queue-row").isExisting()).toBe(false); // folded: no rows

		await browser.executeObsidianCommand("lecture-companion:show-waiting");
		const row = await browser.$("details.lc-queue .lc-queue-row");
		await row.waitForDisplayed({ timeout: 10_000, timeoutMsg: "the command did not unfold the list" });
		expect(await (await row.$(".lc-queue-open")).getText()).toBe("Algo 2026-09-01");
		expect(await (await row.$(".lc-queue-owed")).getText()).toContain("still to do: summary");
		expect(await (await row.$(".lc-queue-state")).getText()).toBe("waiting for the battery to be at 80% or more");

		// The summary is written by hand (as Summarize says it): the lecture waits no more, and the line is gone.
		await browser.executeObsidian(({ app }, path) => {
			const plugin = (app as unknown as { plugins: { plugins: Record<string, WithList> } }).plugins.plugins["lecture-companion"];
			plugin.waiting.summaryWritten({ path }, true);
			plugin.refreshViews();
		}, note);
		await browser.waitUntil(async () => !(await queue.isDisplayed()), { timeout: 10_000, timeoutMsg: "the line stayed with an empty list" });
	});

	it("imports a note as a lecture", async function () {
		await browser.executeObsidian(async ({ app, obsidian }) => {
			const file = app.vault.getAbstractFileByPath("Inbox/class-notes.md");
			if (!(file instanceof obsidian.TFile)) throw new Error("note missing");
			await app.workspace.getLeaf(true).openFile(file);
		});
		await browser.executeObsidianCommand("lecture-companion:import-note");
		const modal = await browser.$(".modal .lc-import-form");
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
		await (await browser.$("//div[contains(@class,'modal')]//button[text()='Import']")).click();
		await browser.waitUntil(() => exists("Courses/Algorithms/2026-11-02.md"), { timeout: 20_000 });
		const note = await read("Courses/Algorithms/2026-11-02.md");
		expect(note).toContain("Hash tables map keys to buckets");
		expect(note).toContain("## My notes");
	});
});
