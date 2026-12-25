// The first minutes with the plugin: the checklist, "Set it up for me", a service with a key, and the
// report a student sends when it does not work. This decides whether someone stays.

import { describe, expect, it } from "vitest";
import { onSystem, page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine } from "./fake-machine";
import { environment } from "./obsidian-mock";
import type { FakeElement } from "./fake-dom";
import { t, type MessageKey } from "../src/i18n";

const ROWS = ["setup.whisper", "setup.model", "setup.chatServer", "setup.chatModel", "setup.lms"] as const;
function row(app: AppUnderTest, name: MessageKey): FakeElement {
	const el = app.modals.find((m) => m.modalEl.hasClass("lc-setup-modal"))?.contentEl.querySelectorAll(".lc-setup-row").find((r) => r.querySelector(".lc-setup-label")?.textContent === t(name));
	if (!el) throw new Error(`no row ${name}`);
	return el;
}
const ok = (app: AppUnderTest, name: MessageKey): boolean => row(app, name).querySelector(".lc-setup-ok") !== null;
const checked = (app: AppUnderTest) => until("the checks", () => ROWS.every((r) => !row(app, r).querySelector(".lc-setup-checking")));
async function openSetup(app: AppUnderTest): Promise<void> {
	await app.command("setup-checklist");
	await checked(app);
}

describe("the first start", () => {
	it("opens the checklist once, with the panel", async () => {
		const app = await startPlugin({ settings: null });
		expect(app.modals).toEqual([]);
		await app.panel();
		expect(app.modal.titleEl.textContent).toBe(t("setup.title"));
		app.modal.close();
		await app.panel();
		expect(app.modals).toEqual([]);
		expect(app.saved().setupShown).toBe(true);
	});

	it("asks no address on the internet for anything", async () => {
		const app = await startPlugin({ settings: null });
		await app.panel();
		await checked(app);
		expect(machine.requests.filter((r) => !/^https?:\/\/(?:localhost|127\.0\.0\.1)/.test(r.url)).map((r) => r.url)).toEqual([]);
		expect(machine.downloads).toEqual([]);
		expect(machine.started).toEqual([]);
	});
});

describe("the checklist", () => {
	it("on an empty computer names what is missing and how to get it", async () => {
		const app = await startPlugin();
		await openSetup(app);
		expect(ROWS.map((r) => ok(app, r))).toEqual([false, false, false, false, false]);
		expect(row(app, "setup.whisper").textContent).toContain(t("setup.whisperMissing"));
		expect(app.buttons(row(app, "setup.whisper")).length).toBeGreaterThan(0);
		expect(app.buttons(row(app, "setup.model")).some((b) => b.textContent.startsWith(t("setup.download")))).toBe(true);
		expect(app.buttons(row(app, "setup.chatServer")).map((b) => b.textContent)).toContain(t("setup.getOllama"));
		expect(app.button(t("setup.hereStart"))).toBeTruthy();
	});

	it("on a computer that has everything says so, and offers nothing to set up", async () => {
		haveWhisper();
		haveOllama();
		const app = await startPlugin();
		await openSetup(app);
		expect(ROWS.slice(0, 4).map((r) => ok(app, r))).toEqual([true, true, true, true]);
		expect(app.buttons().map((b) => b.textContent)).not.toContain(t("setup.hereStart"));
	});

	it("with Ollama there and the model not, offers to download the model", async () => {
		haveWhisper();
		haveOllama("x", ["other:1b"]);
		const pulled: string[] = [];
		answer(/\/api\/pull$/, ({ body }) => {
			pulled.push((JSON.parse(body) as { model: string }).model);
			haveOllama("x", ["qwen3.5:9b"]);
			return { lines: [{ status: "downloading", total: 100, completed: 50 }, { status: "success" }] };
		});
		const app = await startPlugin();
		await openSetup(app);
		expect(ok(app, "setup.chatServer")).toBe(true);
		expect(ok(app, "setup.chatModel")).toBe(false);
		app.buttons(row(app, "setup.chatModel")).find((b) => /qwen3\.5/.test(b.textContent))?.click();
		await until("the model", () => ok(app, "setup.chatModel"));
		expect(pulled).toEqual(["qwen3.5:9b"]);
	});

	it("Test transcribes a moment of sound and says how fast it was", async () => {
		haveWhisper();
		const app = await startPlugin();
		await openSetup(app);
		app.buttons(row(app, "setup.model")).find((b) => b.textContent === t("setup.test"))?.click();
		await until("the result", () => /keeps up/.test(row(app, "setup.model").textContent));
		expect(machine.requests.some((r) => r.url.endsWith("/inference"))).toBe(true);
	});

	it("the language that is chosen is the one Whisper is told; an English model then is not enough", async () => {
		haveWhisper("Hallo.", "small.en");
		const app = await startPlugin({ settings: { whisperModel: "small.en" } });
		await openSetup(app);
		expect(ok(app, "setup.model")).toBe(true);
		await app.type("#lc-setup-language", "de");
		await until("the hint", () => !ok(app, "setup.model"));
		expect(app.saved().language).toBe("de");
		app.buttons(row(app, "setup.model")).find((b) => b.hasClass("mod-cta"))?.click();
		await until("the other model", () => app.saved().whisperModel === "small-q8_0");
	});

	it("in a German Obsidian points out that speech is taken for English", async () => {
		environment.language = "de";
		const app = await startPlugin();
		await openSetup(app);
		expect(app.modal.contentEl.querySelector("#lc-setup-language-hint")?.textContent).toContain("Deutsch");
	});

	it("closed in the middle of a download, stops it", async () => {
		haveWhisper();
		machine.files.clear();
		let stopped = false;
		machine.download = (_u, _p, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => ((stopped = true), reject(new DOMException("stop", "AbortError")))));
		const app = await startPlugin();
		await openSetup(app);
		app.buttons(row(app, "setup.model"))[0]?.click();
		await until("the download", () => machine.downloads.length === 1);
		app.modal.close();
		await tick();
		expect(stopped).toBe(true);
	});
});

describe("Set it up for me", () => {
	it("says what it will download before it starts, and does nothing when that is declined", async () => {
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		expect(app.modal.titleEl.textContent).toBe(t("setup.planTitle"));
		expect(app.modal.contentEl.textContent).toContain("huggingface.co");
		app.modal.close();
		await tick();
		expect(machine.downloads).toEqual([]);
		expect(page.opened).toEqual([]);
		expect(page.copied).toEqual([]);
	});

	it("copies the command, waits for the program, downloads the model and tests it", async () => {
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("the command", () => page.copied.length === 1);
		await until("the model", () => machine.downloads.length === 1);
		// The student has pasted the command and installed Ollama.
		haveWhisper("", app.plugin.settings.whisperModel);
		haveOllama("x", [app.plugin.settings.ollamaModel]);
		await until("everything", () => !app.plugin.localSetup.running, 15_000);
		expect([ok(app, "setup.whisper"), ok(app, "setup.model"), ok(app, "setup.chatServer")]).toEqual([true, true, true]);
	}, 20_000);
});

describe("Set up with a key", () => {
	const service = () => answer(/speech\.example\/v1\/models/, ({ headers }) => (headers.Authorization === "Bearer test-key" ? { json: { data: [{ id: "whisper-large-v3" }, { id: "llama-3.3-70b" }] } } : { status: 401, json: { error: { message: "Invalid API key" } } }));
	const open = async (app: AppUnderTest): Promise<void> => {
		await openSetup(app);
		await app.press(t("setup.hostedButton"));
		await app.type("#lc-hosted-service", "custom");
		await app.type("#lc-hosted-url", "https://speech.example/v1");
	};

	it("checks the key, says what is sent where, and then uses it for both", async () => {
		service();
		const app = await startPlugin();
		await open(app);
		expect(app.modal.contentEl.querySelector(".lc-hosted-privacy")?.textContent).toContain("speech.example");
		await app.type("#lc-hosted-key", "test-key");
		await app.press(t("hosted.check"));
		await until("the models", () => app.modal.contentEl.textContent.includes(t("hosted.ok", { count: 2 })));
		await app.press(t("hosted.use"));
		expect(app.saved()).toMatchObject({ speechProvider: "api", speechApiUrl: "https://speech.example/v1", speechApiKey: "test-key", speechApiModel: "whisper-large-v3", llmProvider: "openai", openaiKey: "test-key", openaiModel: "llama-3.3-70b" });
		// Back in the checklist, its rows know.
		await until("the row", () => row(app, "setup.whisper").textContent.includes("speech.example"));
	});

	it("a wrong key is refused, and nothing is saved", async () => {
		service();
		const app = await startPlugin();
		await open(app);
		await app.type("#lc-hosted-key", "wrong");
		await app.press(t("hosted.check"));
		await until("the reason", () => app.modal.contentEl.textContent.includes("Invalid API key"));
		expect(app.modal.contentEl.querySelector(".mod-cta")?.disabled).toBe(true);
		expect(app.plugin.settings.speechProvider).toBe("whisper");
	});

	it("a key is never sent to another service than the one it was typed for", async () => {
		service();
		const app = await startPlugin();
		await open(app);
		await app.type("#lc-hosted-key", "test-key");
		await app.type("#lc-hosted-service", "groq");
		expect(app.modal.contentEl.querySelector("#lc-hosted-key")?.value).toBe("");
		expect(machine.requests.filter((r) => /groq|speech\.example/.test(r.url))).toEqual([]);
	});

	it("is checked once at a time", async () => {
		service();
		const app = await startPlugin();
		await open(app);
		await app.type("#lc-hosted-key", "test-key");
		const check = app.buttons(app.modal.contentEl).find((b) => b.textContent === t("hosted.check"));
		check?.click();
		expect(check?.disabled).toBe(true);
		await until("the models", () => app.modal.contentEl.textContent.includes(t("hosted.ok", { count: 2 })));
		expect(check?.disabled).toBe(false);
	});

	it("a key that was changed after the check has to be checked again", async () => {
		service();
		const app = await startPlugin();
		await open(app);
		await app.type("#lc-hosted-key", "test-key");
		await app.press(t("hosted.check"));
		await until("the models", () => app.modal.contentEl.textContent.includes(t("hosted.ok", { count: 2 })));
		await app.type("#lc-hosted-key", "test-key-2");
		expect(app.modal.contentEl.querySelector(".mod-cta")?.disabled).toBe(true);
	});
});

describe("the language of the lectures", () => {
	it("says what a choice means as soon as it is made", async () => {
		const app = await startPlugin();
		await openSetup(app);
		expect(app.modal.contentEl.textContent).toContain(t("setup.languageDesc"));
		await app.type("#lc-setup-language", "auto");
		expect(app.modal.contentEl.textContent).toContain(t("setup.languageSeveralDesc"));
	});
});

describe("on every system", () => {
	it.each(["win32", "darwin", "linux"] as const)("%s: the checklist gives a way to install Whisper", async (system) => {
		onSystem(system, system === "darwin" ? "arm64" : "x64");
		const app = await startPlugin();
		await openSetup(app);
		const buttons = app.buttons(row(app, "setup.whisper")).map((b) => b.textContent);
		expect(buttons.length).toBeGreaterThanOrEqual(2);
		expect(buttons).toContain(t("setup.guide"));
		if (system === "win32") {
			await app.press(buttons[0] ?? "", row(app, "setup.whisper"));
			await app.press(t("setup.installOpen"));
			await until("the installer", () => machine.installers.length === 1);
			expect(machine.installers[0]?.command).toMatch(/powershell|cmd/i);
		} else {
			await app.press(buttons[0] ?? "", row(app, "setup.whisper"));
			expect(page.copied).toHaveLength(1);
			expect(page.copied[0]).toMatch(system === "darwin" ? /brew install whisper-cpp/ : /curl/);
		}
	});
});

describe("Report a problem", () => {
	const SECRETS = { canvasToken: "canvas-secret-1", moodleToken: "moodle-secret-2", openaiKey: "openai-secret-3", speechApiKey: "speech-secret-4" };

	it("shows the report before anything leaves, without keys, names of notes or paths", async () => {
		const app = await startPlugin({ files: { "Courses/Secret course/2026-03-02.md": "x" }, settings: { ...SECRETS, lms: "canvas", canvasUrl: "https://school.example", classSchedule: "Secret course = Mon 10:00-11:00", summaryInstructions: "my private instruction" } });
		app.plugin.server.state = { ...app.plugin.server.state, message: `could not start /home/user/x with ${SECRETS.speechApiKey}` };
		await app.command("report-problem");
		const area = () => app.modal.contentEl.querySelector("textarea")?.value ?? "";
		await until("the report", () => area().includes("9.9.9"));
		for (const secret of [...Object.values(SECRETS), "Secret course", "my private instruction", "/home/user", "/vault"]) expect(area(), secret).not.toContain(secret);
		expect(area()).toContain("whisperModel");
		// What helps to understand a report: what runs, and what does not.
		for (const line of [/whisper-server: \w+/, /Recording session: idle/, /Chat model server: not reachable/, /Course files: canvas|Course files: not configured/, /Battery: .*battery saver on; 0 lectures waiting/]) expect(area()).toMatch(line);
		expect(page.opened).toEqual([]);
		// A key the student types into it by accident is taken out as well.
		await app.type("textarea", `it fails with ${SECRETS.openaiKey}`);
		await app.press("Copy");
		expect(page.copied).toHaveLength(1);
		expect(page.copied[0]).not.toContain(SECRETS.openaiKey);
		await app.press("Open on GitHub");
		expect(page.opened).toHaveLength(1);
		expect(decodeURIComponent(page.opened[0] ?? "")).not.toContain(SECRETS.openaiKey);
		expect(page.opened[0]).toMatch(/^https:\/\/github\.com\/TonyPeonio\/obsidian-lecture-companion\/issues\/new\?/);
	});
});

