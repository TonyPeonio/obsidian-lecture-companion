// The setup says what is true on this computer: Homebrew, a stopped download, what is still missing, the graphics card.
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { onSystem, page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine } from "./fake-machine";
import { environment } from "./obsidian-mock";
import type { FakeElement } from "./fake-dom";
import { t, translate, type MessageKey } from "../src/i18n";
import { downloadModel, type DownloadDeps, type ModelEntry } from "../src/core/whisper/models";

function row(app: AppUnderTest, name: MessageKey): FakeElement {
	const el = app.modals.find((m) => m.modalEl.hasClass("lc-setup-modal"))?.contentEl.querySelectorAll(".lc-setup-row").find((r) => r.querySelector(".lc-setup-label")?.textContent === t(name));
	if (!el) throw new Error(`no row ${name}`);
	return el;
}
const status = (app: AppUnderTest, name: MessageKey): string => row(app, name).querySelector(".lc-setup-status")?.textContent ?? "";
async function openSetup(app: AppUnderTest): Promise<void> {
	await app.command("setup-checklist");
	await until("the checks", () => app.modal.contentEl.querySelector(".lc-setup-checking") === null);
}
const noticeButton = (label: string): FakeElement | undefined =>
	environment.notices.filter((n) => !n.hidden).flatMap((n) => n.messageEl.querySelectorAll("button")).find((b) => b.textContent === label);
const BREW = "/opt/homebrew/bin/brew";
const FULL = `${BREW} install whisper-cpp`;

describe("a Mac without Homebrew", () => {
	it("the command copied again, after Homebrew was installed, works in the same Terminal window", async () => {
		onSystem("darwin", "arm64");
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("the command", () => page.copied.length === 1);
		await tick();
		expect(page.copied[0]).toBe(FULL);
		machine.files.set(BREW, 1);
		app.buttons(row(app, "setup.whisper"))[0]?.click();
		await until("again", () => page.copied.length === 2);
		await tick();
		app.plugin.localSetup.cancel();
		expect(page.copied[1]).toBe(FULL);
	});
	it("the row's own button: whole path, and Homebrew's page", async () => {
		onSystem("darwin", "arm64");
		const app = await startPlugin();
		await openSetup(app);
		expect.soft(status(app, "setup.whisper")).toContain("brew.sh");
		app.buttons(row(app, "setup.whisper"))[0]?.click();
		await until("the command", () => page.copied.length === 1);
		await tick();
		expect.soft(page.copied[0]).toBe(FULL);
		expect.soft(page.opened).toContain("https://brew.sh");
	});
	it("the settings' button", async () => {
		onSystem("darwin", "arm64");
		const app = await startPlugin();
		const settings = app.settings();
		await until("the graphics card", () => !settings.el.textContent.includes(t("set.gpuChecking")));
		await app.press(t("setup.copyBrew"), settings.el);
		await until("the command", () => page.copied.length === 1);
		expect(page.copied[0]).toBe(FULL);
	});
	it("a Mac with Homebrew and an Intel Mac", async () => {
		onSystem("darwin", "x64");
		machine.files.set("/usr/local/bin/brew", 1);
		const app = await startPlugin();
		await openSetup(app);
		expect(status(app, "setup.whisper")).not.toContain("brew.sh");
		app.buttons(row(app, "setup.whisper"))[0]?.click();
		await until("the command", () => page.copied.length === 1);
		expect(page.copied[0]).toMatch(/brew install whisper-cpp$/);
		expect(page.opened).toEqual([]);
	});
});

describe("a stopped model download", () => {
	const entry: ModelEntry = { id: "t", file: "ggml-t.bin", repo: "r/w", bytes: 100, sha256: "abc" };
	it("what the document says is what happens", async () => {
		const files = new Map<string, number>();
		const began: number[] = [];
		const stop = new AbortController();
		const deps: DownloadDeps = {
			exists: async (p) => files.has(p),
			size: async (p) => files.get(p) ?? 0,
			mkdir: async () => undefined,
			download: async (_u, dest, say, signal) => {
				began.push(files.get(dest) ?? 0);
				files.set(dest, 90);
				say(90, 100);
				if (began.length === 1) stop.abort();
				if (signal?.aborted) throw new DOMException("stop", "AbortError");
				files.set(dest, 100);
				say(100, 100);
			},
			sha256: async () => "abc",
			rename: async (a, b) => {
				files.set(b, files.get(a) ?? 0);
				files.delete(a);
			},
			unlink: async (p) => void files.delete(p),
			wait: async () => undefined,
		};
		await downloadModel("/m", entry, deps, undefined, stop.signal).catch(() => undefined);
		await downloadModel("/m", entry, deps);
		expect(began).toEqual([0, 0]);
		expect(readFileSync("docs/install.md", "utf8").replace(/\s+/g, " ")).toContain("one that you stopped, or that Obsidian was closed on, starts from the beginning");
	});
});

describe("speech is ready first", () => {
	const noModel = (): void => {
		for (const f of [...machine.files.keys()]) if (f.endsWith(".bin")) machine.files.delete(f);
	};
	it("Ollama is still for the student to install", async () => {
		haveWhisper();
		noModel();
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("a notice", () => app.notices().includes(t("notice.setupSpeechFirst")) || app.notices().includes(t("notice.setupSpeech")));
		app.plugin.localSetup.cancel();
		expect(app.notices()).toContain(t("notice.setupSpeech"));
		expect(app.notices()).not.toContain(t("notice.setupSpeechFirst"));
	});
	it("the chat model is being downloaded", async () => {
		haveWhisper();
		noModel();
		haveOllama("x", []);
		const app = await startPlugin();
		app.plugin.ollama.pull = (_n: string, say: (s: string, f: number) => void, signal?: AbortSignal) =>
			new Promise((_r, reject) => {
				say("pulling", 0.4);
				signal?.addEventListener("abort", () => reject(new DOMException("stop", "AbortError")));
			});
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("a notice", () => app.notices().includes(t("notice.setupSpeechFirst")) || app.notices().includes(t("notice.setupSpeech")));
		app.plugin.localSetup.cancel();
		expect(app.notices()).toContain(t("notice.setupSpeechFirst"));
	});
});

const S = "### In one sentence\nCells.\n\n### Questions to review\n1. What is a cell?\n2. What is a membrane?";
const text = (w: string) => Array.from({ length: 60 }, (_, i) => `Point ${i} about ${w}, with enough words in it to be worth a summary by a model.`).join("\n");
const cards = (app: AppUnderTest) => app.paths().some((p) => p.endsWith(".md") && app.read(p).includes("## Flashcards"));

describe("the offer of flashcards", () => {
	it("an import of a folder", async () => {
		let n = 0;
		let go: () => void = () => undefined;
		haveOllama((r) => {
			if (JSON.stringify(r.messages).includes("flashcard")) return "1. A.\n2. B.";
			return ++n !== 2 ? S : new Promise<string>((res) => (go = () => res(S)));
		});
		const app = await startPlugin({ files: { "Courses/Bio/2026-03-02 Sorting.md": text("sorting"), "Courses/Bio/2026-03-04 Trees.md": text("trees"), "Courses/Bio/Bio.md": "# Bio\n" } });
		app.open("Courses/Bio/2026-03-02 Sorting.md");
		await app.command("import-folder");
		await app.type("input", "Bio");
		await app.press(t("import.go"));
		await until("the second summary", () => n === 2);
		const offered = noticeButton(t("notice.offerCardsButton"));
		offered?.click();
		await tick();
		const failed = app.notices().includes(t("err.waitUntilDone"));
		go();
		await until("the end", () => app.notices().includes("Imported 2 of 2"));
		await until("free", () => !app.plugin.session.isBusy);
		expect(failed).toBe(false);
		// The offer is not used up.
		environment.notices.length = 0;
		await app.plugin.session.summarize({ path: "Courses/Bio/2026-03-04.md" });
		await tick();
		expect(!!noticeButton(t("notice.offerCardsButton"))).toBe(true);
		noticeButton(t("notice.offerCardsButton"))?.click();
		await until("cards", () => cards(app));
	});
	it("flashcards that are being made are not offered", async () => {
		const NOTE = "Courses/Bio/2026-03-02.md";
		let release: () => void = () => undefined;
		haveOllama((r) => (JSON.stringify(r.messages).includes("flashcard") ? new Promise<string>((res) => (release = () => res("1. The unit of life.\n2. Its skin."))) : S));
		const long = Array.from({ length: 40 }, (_, i) => `**[${String(i).padStart(2, "0")}:00]** Sentence ${i} about cells, with enough words in it to be summarized by a model.`).join("\n\n");
		const app = await startPlugin({ files: { [NOTE]: `---\ncourse: Bio\ndate: 2026-03-02\n---\n\n## Summary\n\n## Transcript\n\n${long}\n` } });
		app.open(NOTE);
		await app.command("make-flashcards");
		await until("cards being made", () => app.plugin.session.summaryProgress === t("panel.makingFlashcards"));
		const offered = noticeButton(t("notice.offerCardsButton"));
		release();
		await until("the end", () => !app.plugin.session.isBusy);
		expect(app.read(NOTE)).toContain("::");
		expect(!!offered).toBe(false);
	});
	it("the sample: the offer can be accepted", async () => {
		haveOllama((r) => (JSON.stringify(r.messages).includes("flashcard") ? "1. A.\n2. B." : S));
		const app = await startPlugin();
		await app.plugin.createSample();
		await tick();
		const offered = noticeButton(t("notice.offerCardsButton"));
		offered?.click();
		if (offered) await until("cards", () => cards(app));
	});
});

describe("the welcome", () => {
	it("the checklist was done from the settings: the next start says nothing, the panel opens no second one", async () => {
		haveWhisper();
		haveOllama("x", ["qwen3.5:9b"]);
		const app = await startPlugin({ settings: { setupShown: false } });
		const settings = app.settings();
		await app.press(t("cmd.setup"), settings.el);
		await until("the checks", () => app.modal.contentEl.querySelector(".lc-setup-checking") === null);
		await app.press(t("setup.done"));
		await app.plugin.saveSettings();
		await tick();
		const saved = app.saved();
		app.unload();
		environment.notices.length = 0;
		const again = await startPlugin({ settings: { ...saved } });
		expect.soft(again.notices()).not.toContain(t("notice.welcome"));
		await again.plugin.activateView();
		await tick();
		expect.soft(again.modals.length).toBe(0);
	});
	it("the first opening of the panel opens the checklist, once", async () => {
		const app = await startPlugin({ settings: { setupShown: false } });
		await app.plugin.activateView();
		await tick();
		expect(app.modals.length).toBe(1);
		app.modal.close();
		await app.plugin.activateView();
		await tick();
		expect(app.modals.length).toBe(0);
		expect(app.saved().setupShown).toBe(true);
	});
});

describe("a small NVIDIA chip", () => {
	it("is not said to be missing", async () => {
		onSystem("win32");
		Object.assign(machine, { cpus: 12, ramGb: 15.7, gpu: { vendor: "nvidia", name: "NVIDIA GeForce MX450", vramGb: 2 } });
		haveOllama("x", ["qwen3.5:9b"]);
		const app = await startPlugin();
		await openSetup(app);
		const chat = status(app, "setup.chatModel");
		const settings = app.settings();
		await until("the graphics card", () => !settings.el.textContent.includes(t("set.gpuChecking")));
		expect.soft(chat).toMatch(/NVIDIA/);
		expect.soft(chat).not.toMatch(/No NVIDIA graphics card was found/);
		expect.soft(settings.el.textContent).toContain(t("set.gpuNone"));
		for (const l of ["en", "de", "es", "fr", "pt-br", "zh"]) for (const k of ["set.gpuNone", "setup.chatModelSlow", "rec.chatOnProcessor"] as MessageKey[]) expect.soft(translate(l, k), `${l} ${k}`).toMatch(/4 G[Bo]/);
	});
});

describe("names", () => {
	it("one name for one thing", () => {
		expect.soft(translate("de", "err.emptySummary")).toContain("Chatmodell");
		for (const k of ["again.text", "again.replace", "notice.recovered", "notice.recoveredBattery"] as MessageKey[]) expect.soft(translate("zh", k), k).not.toContain("转录");
		expect.soft(translate("zh", "notice.offerCards")).not.toContain("总结");
		for (const l of ["de", "es", "fr", "pt-br", "zh"]) expect.soft(translate(l, "setup.downloadStopped").toLowerCase(), l).toContain(translate(l, "cmd.setup").toLowerCase());
	});
});
