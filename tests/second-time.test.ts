// Things that are done a second time or only half: notes imported again, a pull that loses the connection, the setup
// opened twice, an answer that was cut off in a code block, and the names used for all of it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine } from "./fake-machine";
import { CANVAS, haveCanvas, PHOTOSYNTHESIS, SORTING } from "./fake-campus";
import { environment } from "./obsidian-mock";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t, translate, type MessageKey } from "../src/i18n";
import { stripThinkTags, summarizeLectureDetailed } from "../src/core/summarize";
import { isVideoPage } from "../src/core/video-link";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T12:00:00") }));
afterEach(() => vi.useRealTimers());

const lectures = (app: AppUnderTest): string[] => app.paths().filter((p) => /^Courses\/.*\d{4}-\d\d-\d\d\.md$/.test(p));

describe("a folder of notes", () => {
	async function importFolder(app: AppUnderTest, open: string): Promise<string> {
		app.clearNotices();
		app.open(open);
		await app.command("import-folder");
		const title = app.modal.titleEl.textContent;
		await app.type("input", "Bio");
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
		await until("the end", () => /Imported \d+ of/.test(app.notices()));
		await tick();
		return title;
	}

	it("imported again does not bring back the tasks that were ticked", async () => {
		const app = await startPlugin({ files: { "Old/2026-10-05 Cells.md": "Cells are small.\n- [ ] read chapter 3\n", "Old/2026-10-07 Enzymes.md": "Enzymes.\n- [ ] read chapter 4\n" } });
		await importFolder(app, "Old/2026-10-05 Cells.md");
		const course = "Courses/Bio/Bio.md";
		const tasks = (): string[] => app.read(course).split("\n").filter((l) => /^- \[[ x]\]/.test(l)).map((l) => l.slice(0, 22));
		await app.write(course, app.read(course).replace("- [ ] read chapter 3", "- [x] read chapter 3"));
		// A new lecture has the task in the same words: that one is open.
		await app.write("Old/2026-10-12 Membranes.md", "Membranes.\n- [ ] read chapter 4\n");
		await app.write(course, app.read(course).replace("- [ ] read chapter 4", "- [x] read chapter 4"));
		await importFolder(app, "Old/2026-10-05 Cells.md");
		expect(tasks().filter((l) => l.includes("chapter 3"))).toEqual(["- [x] read chapter 3"]);
		expect(tasks().filter((l) => l.includes("chapter 4")).sort()).toEqual(["- [ ] read chapter 4", "- [x] read chapter 4"]);
	});

	it("exported from Notion, or named in French, goes to the days it says", async () => {
		const page = (title: string, day: string): string => `# ${title}\n\nClass: Biology\nCreated: ${day} 9:41 AM\nReviewed: No\n\nText of ${title}.\n`;
		const notion = await startPlugin({ files: { "Notion/Cells 1a2bc3d4e5f6.md": page("Cells", "October 5, 2026"), "Notion/Enzymes 9a8bc7d6e5f4.md": page("Enzymes", "October 7, 2026") } });
		await importFolder(notion, "Notion/Cells 1a2bc3d4e5f6.md");
		expect(lectures(notion)).toEqual(["Courses/Bio/2026-10-05.md", "Courses/Bio/2026-10-07.md"]);
		environment.language = "fr";
		const french = await startPlugin({ files: { "Notes/Cours 1 - 5 octobre 2026.md": "Cellules.", "Notes/Cours 2 - 1er décembre 2026.md": "Enzymes." } });
		await importFolder(french, "Notes/Cours 1 - 5 octobre 2026.md");
		expect(lectures(french)).toEqual(["Courses/Bio/2026-10-05.md", "Courses/Bio/2026-12-01.md"]);
	});

	it("with two undated notes on each of thirty days names three of the days", async () => {
		const files = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`Old/Lecture ${i}.md`, `Text ${i}.`]));
		const app = await startPlugin({ files });
		for (const [i, f] of app.app.vault.getFiles().filter((f) => f.path.startsWith("Old/")).entries()) {
			const time = Date.UTC(2026, 1, 1 + Math.floor(i / 2), 12);
			Object.assign(f.stat, { ctime: time, mtime: time });
		}
		app.open("Old/Lecture 0.md");
		await app.command("import-folder");
		await until("the dialog", () => app.modals.length > 0);
		const title = app.modal.titleEl.textContent;
		expect(title.match(/become one lecture/g)).toHaveLength(3);
		expect(title).toContain("and the same for 27 more days");
	});
});

describe("the daily slide pull", () => {
	it("is tried again when the connection is lost after the first course", async () => {
		haveCanvas([4, 5, 6].map((id) => ({ id, name: `C${id}`, decks: [{ ...(id === 4 ? SORTING : PHOTOSYNTHESIS), id: id + 10, name: `Deck ${id}.pdf`, updated: "2026-12-26T08:00:00" }] })));
		answer(/school\.example\/api\/v1\/courses\/[56]\//, () => {
			throw new Error("net::ERR_INTERNET_DISCONNECTED");
		});
		const app = await startPlugin({ settings: { ...CANVAS, autoPullDaily: true, slideMatching: "always" } });
		await until("the pull to begin", () => app.notices() !== "");
		await until("the end", () => app.stuckNotices().length === 0);
		await tick(100);
		expect(app.notices()).toContain("Cannot reach Canvas");
		expect(app.notices()).not.toContain("C6:");
		expect(app.saved().lastCanvasPull ?? "").toBe("");
	});
});

it("a download link of Zoom is downloaded, its player asks for the transcript", async () => {
	expect(isVideoPage("https://us02web.zoom.us/rec/share/abc")).toBe(true);
	expect(isVideoPage("https://us02web.zoom.us/rec/play/abc")).toBe(true);
	expect(isVideoPage("https://us02web.zoom.us/rec/download/abc?access_token=1")).toBe(false);
	haveWhisper("words");
	machine.audio = 30;
	answer(/zoom\.us\/rec\/download/, () => ({ headers: { "content-type": "video/mp4" }, bytes: new Uint8Array([1, 2, 3]).buffer }));
	const app = await startPlugin({ settings: { summarizeOnStop: false } });
	const panel = await app.panel();
	await panel.type("Bio", "2026-09-01");
	await app.command("transcribe-url");
	await app.type("input", "https://us02web.zoom.us/rec/download/abc123?access_token=1");
	await app.press(t("url.go"));
	await until("the end", () => app.plugin.session.status === "done");
	expect(lectures(app)).toEqual(["Courses/Bio/2026-09-01.md"]);
});

describe("the welcome", () => {
	const setItUp = async (): Promise<void> => {
		environment.notices.flatMap((n) => n.messageEl.querySelectorAll("button")).find((b) => b.textContent === t("notice.welcomeButton"))?.click();
		await tick(50);
	};
	it("opens the checklist once", async () => {
		const app = await startPlugin({ settings: null });
		await tick(50);
		await setItUp();
		expect(app.modals).toHaveLength(1);
	});
	it("opens it again when it was opened and closed before", async () => {
		const app = await startPlugin({ settings: null });
		await tick(50);
		await app.command("setup-checklist");
		app.modal.close();
		await tick();
		await setItUp();
		expect(app.modals).toHaveLength(1);
	});
});

describe("answers of the chat model", () => {
	const F = "```";
	const NOTE = "Courses/Bio/2026-03-02.md";
	/** Whether what follows the text would be shown as code. */
	const endsInCode = (md: string): boolean => {
		let open = "";
		for (const line of md.split("\n")) {
			const [, fence = "", rest = ""] = /^ {0,3}(`{3,})(.*)$/.exec(line) ?? [];
			if (!fence) continue;
			if (!open) open = rest.includes("`") ? "" : fence;
			else if (fence.length >= open.length && !rest.trim()) open = "";
		}
		return open !== "";
	};
	async function summarized(): Promise<string> {
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await until("the summary", () => !app.plugin.session.isBusy);
		await tick(30);
		return app.read(NOTE);
	}

	it("an answer in a fence that was cut off inside a code block leaves the rest of the note as it is", async () => {
		haveOllama();
		answer(/:11434\/api\/chat$/, () => ({ lines: [{ message: { content: `${F}markdown\n### In one sentence\nLoops.\n\n### Worked examples and formulas\n- A loop [1:10]\n\n${F}python\nfor i in x:` } }, { done: true, done_reason: "length" }] }));
		const md = await summarized();
		expect(endsInCode(md)).toBe(false);
		expect(section(md, "Summary")).toContain(`for i in x:\n${F}\n\n### Left out`);
		expect(section(md, "Summary")).not.toContain(`${F}markdown`);
	});

	it.each([
		["a block last", `### Key points\n- A [1:10]\n${F}python\nx = 1\n${F}`],
		["a block first and last", `${F}python\ny\n${F}\n\n### Key points\n- A [1:10]\n${F}python\nx = 1\n${F}`],
		["one plain fence around it", `${F}\n### Key points\n- A [1:10]\n${F}`],
		["a fence around it and a block last", `${F}md\n### Key points\n- A [1:10]\n${F}python\nx = 1\n${F}\n${F}`],
	])("a whole answer stays whole: %s", async (_what, text) => {
		const client = { chat: () => Promise.resolve(text) } as unknown as Parameters<typeof summarizeLectureDetailed>[0];
		const out = (await summarizeLectureDetailed(client, { model: "m", numCtx: 32768, temperature: 0.2 }, { course: "CS", date: "2026-03-02", transcript: LONG_TRANSCRIPT })).text;
		expect(endsInCode(out)).toBe(false);
		expect(out).toContain("- A [1:10]");
		expect(out.split("x = 1").length).toBe(text.split("x = 1").length);
	});

	it("a lecture about reasoning models may name both tags", async () => {
		haveOllama("### In one sentence\nReasoning models.\n\n### Key points\n- The reasoning begins with `<think>` [0:00]\n- Reasoning tokens are billed too [1:10]\n- It ends with `</think>` [2:31]\n- Then comes the answer [4:55]\n\n### Questions to review\n1. What comes after?");
		const summary = section(await summarized(), "Summary");
		expect(summary).toContain("begins with `<think>`");
		expect(summary).toContain("billed too");
	});

	it.each([
		["Between `<think>` and `</think>` it reasons", "Between `<think>` and `</think>` it reasons"],
		["<think>I mention `<think>` and `</think>` here.</think>\n### A", "### A"],
		["<think>`code`</think>### A\n- `</think>`", "### A\n- `</think>`"],
		["<think>Hm.</think>\n### A", "### A"],
		["<think>Hm. `</think>` is", ""],
		["Okay.\n</think>\n### A", "### A"],
	])("its own reasoning is taken out: %s", (text, left) => {
		expect(stripThinkTags(text)).toBe(left);
	});
});

it("flashcards of a lecture note with a title have its day in Anki", async () => {
	const cards = "\n## Flashcards\n\n#flashcards\n\nWhat is a cell?::A unit.\n";
	const app = await startPlugin({
		files: {
			"Courses/Bio/Enzymes.md": lectureOnDisk({ transcript: LONG_TRANSCRIPT }) + cards,
			"Courses/Bio/2026-03-04.md": lectureOnDisk({ date: "2026-03-04", transcript: LONG_TRANSCRIPT }) + cards.replace("cell", "membrane"),
		},
	});
	app.open("Courses/Bio/2026-03-04.md");
	await app.command("export-anki");
	const file = "Courses/Bio/Bio flashcards for Anki.txt";
	await until("the file", () => app.has(file));
	expect(app.read(file)).toContain("What is a cell?\tA unit.\tlecture-companion Bio 2026-03-02");
	expect(app.read(file)).toContain("lecture-companion Bio 2026-03-04");
});

it("the texts name the section as it stands in the note", () => {
	for (const language of ["en", "de", "fr", "es", "pt-br", "zh"])
		for (const key of ["slides.noFiles", "pick.notHere"] as MessageKey[]) expect.soft(translate(language, key), `${language} ${key}`).toContain("Slides");
});
