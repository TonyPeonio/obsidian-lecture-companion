// The rows of the setup checklist for people who are set up differently: a server of their own, a
// service with a key, Ollama that is not started, a model that is too slow; and the key dialog's refusals.

import { describe, expect, it } from "vitest";
import { onSystem, page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { answer, haveModel, haveOllama, haveWhisper, machine } from "./fake-machine";
import { press, type FakeElement } from "./fake-dom";
import { t, type MessageKey } from "../src/i18n";

function row(app: AppUnderTest, name: MessageKey): FakeElement {
	const el = app.modals.find((m) => m.modalEl.hasClass("lc-setup-modal"))?.contentEl.querySelectorAll(".lc-setup-row").find((r) => r.querySelector(".lc-setup-label")?.textContent === t(name));
	if (!el) throw new Error(`no row ${name}`);
	return el;
}
const ok = (app: AppUnderTest, name: MessageKey): boolean => row(app, name).querySelector(".lc-setup-ok") !== null;
const labels = (app: AppUnderTest, name: MessageKey): string[] => app.buttons(row(app, name)).map((b) => b.textContent);
async function openSetup(app: AppUnderTest): Promise<void> {
	await app.command("setup-checklist");
	await until("the checks", () => app.modal.contentEl.querySelector(".lc-setup-checking") === null);
}

describe("speech somewhere else", () => {
	it("a whisper-server on another computer is all that is needed", async () => {
		const app = await startPlugin({ settings: { remoteWhisperUrl: "http://10.0.0.5:8080" } });
		await openSetup(app);
		expect(row(app, "setup.whisper").textContent).toContain("http://10.0.0.5:8080");
		expect([ok(app, "setup.whisper"), ok(app, "setup.model")]).toEqual([true, true]);
		expect(labels(app, "setup.model")).toEqual([]);
	});

	it("a service with a key can be left again for this computer; the key stays for later", async () => {
		const app = await startPlugin({ settings: { speechProvider: "api", speechApiUrl: "https://speech.example/v1", speechApiKey: "test-key", speechApiModel: "whisper-large-v3" } });
		await openSetup(app);
		expect(row(app, "setup.whisper").textContent).toContain("speech.example");
		expect(row(app, "setup.model").textContent).toContain("whisper-large-v3");
		await app.press(t("setup.useLocal"), row(app, "setup.whisper"));
		await until("the row", () => row(app, "setup.whisper").textContent.includes(t("setup.whisperMissing")));
		expect(app.saved()).toMatchObject({ speechProvider: "whisper", speechApiKey: "test-key" });
	});
});

describe("the speech model", () => {
	it("that nobody knows is said to be unknown, and a known one is offered", async () => {
		const app = await startPlugin({ settings: { whisperModel: "my-model" } });
		await openSetup(app);
		expect(row(app, "setup.model").textContent).toContain(t("setup.unknownModel", { model: "my-model" }));
		const use = labels(app, "setup.model")[0] ?? "";
		expect(use).toMatch(new RegExp(`^${t("setup.use", { model: "" }).trim()}`));
		await app.press(use, row(app, "setup.model"));
		expect(use).toContain(String(app.saved().whisperModel));
	});

	it("that cannot be downloaded says why, and the button can be pressed again", async () => {
		machine.download = () => Promise.reject(new Error("getaddrinfo ENOTFOUND huggingface.co"));
		const app = await startPlugin();
		await openSetup(app);
		const download = app.buttons(row(app, "setup.model"))[0];
		download?.click();
		expect(download?.disabled).toBe(true);
		await until("the end", () => download?.disabled === false);
		expect(`${row(app, "setup.model").textContent}${app.notices()}`).toContain("ENOTFOUND");
		expect(ok(app, "setup.model")).toBe(false);
	});

	it("is not tested while a lecture is recorded: it would slow it down", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		await openSetup(app);
		await app.press(t("setup.test"), row(app, "setup.model"));
		await until("the answer", () => row(app, "setup.model").textContent.includes(t("setup.testBusy")));
		expect(app.plugin.session.status).toBe("recording");
	});

	it("whose test fails says so", async () => {
		haveWhisper();
		answer(/\/inference/, () => ({ status: 500, text: "out of memory" }));
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.test"), row(app, "setup.model"));
		await until("the reason", () => row(app, "setup.model").textContent.includes(t("setup.testFailed", { reason: "" }).trim().slice(0, 12)));
	});
});

describe("the chat server", () => {
	it("installed and not started: is to be started, not downloaded", async () => {
		machine.path.set("ollama", "/usr/local/bin/ollama");
		const app = await startPlugin();
		await openSetup(app);
		expect(row(app, "setup.chatServer").textContent).toContain(t("setup.chatStopped"));
		expect(labels(app, "setup.chatServer")).toEqual([t("setup.retry")]);
		await app.press(t("setup.retry"), row(app, "setup.chatServer"));
		expect(page.opened).toEqual([]);
		haveOllama("x", [app.plugin.settings.ollamaModel]);
		await app.press(t("setup.retry"), row(app, "setup.chatServer"));
		await until("the row", () => ok(app, "setup.chatServer") && ok(app, "setup.chatModel"));
	});

	it("of another kind has no model to download, and says when none is chosen", async () => {
		answer(/10\.0\.0\.7:1234\/v1\/models/, () => ({ json: { data: [{ id: "qwen" }] } }));
		const app = await startPlugin({ settings: { llmProvider: "openai", openaiUrl: "http://10.0.0.7:1234", openaiModel: "" } });
		await openSetup(app);
		expect(ok(app, "setup.chatServer")).toBe(true);
		expect(row(app, "setup.chatModel").textContent).toContain(t("setup.chatModelNone"));
		expect(labels(app, "setup.chatModel")).toEqual([t("setup.openSettings")]);
	});

	it("a model whose download fails says why", async () => {
		haveOllama("x", ["another"]);
		answer(/\/api\/pull/, () => ({ status: 500, json: { error: "no space left on device" } }));
		const app = await startPlugin();
		await openSetup(app);
		const pull = app.buttons(row(app, "setup.chatModel"))[0];
		pull?.click();
		await until("the reason", () => row(app, "setup.chatModel").textContent.includes("no space left on device"));
		expect(pull?.disabled).toBe(false);
	});
});

describe("the last row and the buttons below", () => {
	it("the course site is optional: with one it is named, without one the settings are offered", async () => {
		const app = await startPlugin({ settings: { lms: "moodle", moodleUrl: "https://moodle.example", moodleToken: "test-token" } });
		await openSetup(app);
		expect(row(app, "setup.lms").textContent).toContain("Moodle");
		app.modal.close();
		app.unload();
		const without = await startPlugin();
		await openSetup(without);
		expect(row(without, "setup.lms").textContent).toContain(t("setup.lmsNone"));
		await without.press(t("setup.openSettings"), row(without, "setup.lms"));
		expect(without.modals).toEqual([]);
	});

	it("the sample is offered for whoever wants to see it first", async () => {
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.trySample"));
		await until("the sample", () => app.paths().some((p) => p.endsWith(".pdf")));
		expect(app.modals).toEqual([]);
	});
});

describe("“Set it up for me” on each system", () => {
	it.each(["win32", "darwin"] as const)("%s: names how the program is got, and stops when it is told to", async (system) => {
		onSystem(system, system === "darwin" ? "arm64" : "x64");
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		const plan = app.modal.contentEl.textContent;
		if (system === "win32") expect(plan).toContain(t("setup.planWindows", { file: t("setup.buildFileCpu") }));
		else expect(plan).toContain("brew install whisper-cpp");
		await app.press(t("setup.planStart"));
		await until("the start", () => app.plugin.localSetup.running);
		app.plugin.localSetup.cancel();
		await until("the stop", () => !app.plugin.localSetup.running);
		expect(app.stuckNotices()).toEqual([]);
	});

	it("takes the model for every language when the lectures are not in English", async () => {
		haveModel("small.en");
		const app = await startPlugin({ settings: { language: "de", whisperModel: "small.en" } });
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("the start", () => app.plugin.localSetup.running);
		expect(app.saved().whisperModel).not.toMatch(/\.en/);
		app.plugin.localSetup.cancel();
	});
});

describe("the key dialog", () => {
	const open = async (app: AppUnderTest): Promise<void> => {
		await openSetup(app);
		await app.press(t("setup.hostedButton"));
	};

	it("asks for the key and the address before it asks the service", async () => {
		const app = await startPlugin();
		await open(app);
		const key = app.modal.contentEl.querySelector("#lc-hosted-key");
		if (key) press(key, "Enter");
		await tick();
		expect(app.modal.contentEl.textContent).toContain(t("hosted.needKey"));
		await app.type("#lc-hosted-service", "custom");
		await app.type("#lc-hosted-url", "speech");
		await app.press(t("hosted.check"));
		expect(app.modal.contentEl.textContent).toContain(t("hosted.needUrl"));
		expect(machine.requests.filter((r) => !/localhost|127\.0\.0\.1/.test(r.url))).toEqual([]);
	});

	it("says that nothing leaves the own network when the address is in it", async () => {
		const app = await startPlugin();
		await open(app);
		await app.type("#lc-hosted-service", "custom");
		await app.type("#lc-hosted-url", "http://192.168.1.20:8000/v1");
		expect(app.modal.contentEl.querySelector(".lc-hosted-privacy")?.textContent).toContain(t("hosted.ownTitle"));
		await app.type("#lc-hosted-url", "https://speech.example/v1");
		expect(app.modal.contentEl.querySelector(".lc-hosted-privacy")?.textContent).toContain(t("hosted.privacyTitle"));
	});

	it("opens the page where a key is made, and cancelled saves nothing", async () => {
		const app = await startPlugin();
		await open(app);
		const before = JSON.stringify(app.saved());
		await app.press(t("hosted.getKey"));
		expect(page.opened).toHaveLength(1);
		expect(page.opened[0]).toMatch(/^https:\/\//);
		await app.type("#lc-hosted-key", "test-key");
		await app.press(t("hosted.cancel"));
		expect(JSON.stringify(app.saved())).toBe(before);
		expect(app.plugin.settings.speechProvider).toBe("whisper");
	});
});
