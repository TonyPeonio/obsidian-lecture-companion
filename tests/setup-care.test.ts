// Setup when something goes wrong half-way: each row says at once what happened and has its button.
import { describe, expect, it } from "vitest";
import { onSystem, page, startPlugin, until, type AppUnderTest } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine } from "./fake-machine";
import type { FakeElement } from "./fake-dom";
import { t, type MessageKey } from "../src/i18n";

function row(app: AppUnderTest, name: MessageKey): FakeElement {
	const el = app.modals.find((m) => m.modalEl.hasClass("lc-setup-modal"))?.contentEl.querySelectorAll(".lc-setup-row").find((r) => r.querySelector(".lc-setup-label")?.textContent === t(name));
	if (!el) throw new Error(`no row ${name}`);
	return el;
}
const status = (app: AppUnderTest, name: MessageKey): string => row(app, name).querySelector(".lc-setup-status")?.textContent ?? "";
const icon = (app: AppUnderTest, name: MessageKey): string => /lc-setup-(ok|missing|checking|optional)/.exec(row(app, name).querySelector(".lc-setup-icon")?.className ?? "")?.[1] ?? "?";
const labels = (app: AppUnderTest, name: MessageKey): string[] => app.buttons(row(app, name)).map((b) => b.textContent);
async function openSetup(app: AppUnderTest): Promise<void> {
	await app.command("setup-checklist");
	await until("the checks", () => app.modal.contentEl.querySelector(".lc-setup-checking") === null);
}
async function start(app: AppUnderTest): Promise<void> {
	await openSetup(app);
	await app.press(t("setup.hereStart"));
	await app.press(t("setup.planStart"));
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const EXE = "C:\\Users\\user\\AppData\\Local\\whisper.cpp\\whisper-server.exe";
const held = (at: number, stopped: () => void = () => undefined): typeof machine.download => (_u, onProgress, signal) =>
	new Promise((_, reject) => {
		onProgress(at, 100);
		signal?.addEventListener("abort", () => (stopped(), reject(new DOMException("stop", "AbortError"))));
	});

describe("a failed step while another runs", () => {
	it("the model's download breaks off, Ollama is still to be installed", async () => {
		onSystem("win32");
		machine.download = async (_u, onProgress) => {
			onProgress(43, 100);
			await wait(30);
			throw new Error("aborted");
		};
		const app = await startPlugin();
		await start(app);
		await until("the failure", () => app.plugin.localSetup.state("model").kind === "failed");
		await wait(1500);
		expect(app.plugin.localSetup.running).toBe(true);
		expect(status(app, "setup.model")).toContain("aborted");
		expect(icon(app, "setup.model")).toBe("missing");
		expect(labels(app, "setup.model").some((l) => l.startsWith(t("setup.download")))).toBe(true);
		// The row's own button works while the rest goes on; Stop can still be pressed.
		machine.download = null;
		app.buttons(row(app, "setup.model"))[0]?.click();
		await until("the model", () => icon(app, "setup.model") === "ok");
		expect(app.plugin.localSetup.running).toBe(true);
		expect(app.button(t("setup.hereStop")).disabled).toBeFalsy();
		app.plugin.localSetup.cancel();
		await until("the stop", () => !app.plugin.localSetup.running);
		await wait(50);
		// What the student got meanwhile is not called failed again.
		expect(icon(app, "setup.model")).toBe("ok");
		expect(status(app, "setup.model")).not.toContain("aborted");
	});

	it("Windows cannot start whisper.cpp, Ollama is still to be installed", async () => {
		onSystem("win32");
		machine.run = { code: 3221225781, output: "" };
		const app = await startPlugin();
		await start(app);
		await until("the installer", () => machine.installers.length === 1);
		machine.files.set(EXE, 1000);
		await until("the failure", () => app.plugin.localSetup.state("whisper").kind === "failed", 20_000);
		await wait(500);
		expect(app.plugin.localSetup.running).toBe(true);
		expect(status(app, "setup.whisper")).toBe(t("setup.runRuntime"));
		expect(labels(app, "setup.whisper")).toContain(t("setup.getRuntime"));
		app.plugin.localSetup.cancel();
	}, 40_000);
});

it("the row's own button made good what had failed: what the end says", async () => {
	haveWhisper();
	for (const f of [...machine.files.keys()]) if (f.endsWith(".bin")) machine.files.delete(f);
	machine.download = async () => {
		throw new Error("aborted");
	};
	const app = await startPlugin();
	await start(app);
	await until("the failure", () => app.plugin.localSetup.state("model").kind === "failed" && labels(app, "setup.model").length > 0, 5000);
	machine.download = null;
	app.buttons(row(app, "setup.model"))[0]?.click();
	await until("the model", () => icon(app, "setup.model") === "ok");
	haveOllama("x", [app.plugin.settings.ollamaModel]);
	await until("the end", () => !app.plugin.localSetup.running, 20_000);
	await wait(100);
	expect(app.notices()).toContain(t("notice.setupDone"));
	expect(app.notices()).not.toContain(t("notice.setupUnfinished"));
}, 40_000);

describe("a Mac without Homebrew", () => {
	it("is told where Homebrew comes from; one that has it is not", async () => {
		onSystem("darwin", "arm64");
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("the command", () => page.copied.length === 1);
		app.plugin.localSetup.cancel();
		const first = status(app, "setup.whisper");
		await until("the stop", () => !app.plugin.localSetup.running);
		app.modal.close();
		page.copied.length = 0;
		machine.files.set("/opt/homebrew/bin/brew", 1);
		await start(app);
		await until("the command", () => page.copied.length === 1);
		const second = status(app, "setup.whisper");
		app.plugin.localSetup.cancel();
		expect(second).not.toContain("brew.sh");
		expect(first).toContain("brew.sh");
	});
});

describe("a program Windows refuses to start", () => {
	it("is not shown as found", async () => {
		onSystem("win32");
		haveOllama("x", ["gemma4:e4b-it-qat"]);
		machine.files.set(EXE, 1000);
		machine.run = { code: null, output: "", error: "spawn UNKNOWN" };
		const app = await startPlugin();
		await openSetup(app);
		const before = icon(app, "setup.whisper");
		machine.serverAnswers = false;
		const refuse = setInterval(() => machine.started.filter((p) => p.running).forEach((p) => (p.say("spawn UNKNOWN\n"), p.exit(-1))), 5);
		await app.press(t("setup.hereStart"));
		await app.press(t("setup.planStart"));
		await until("the end", () => !app.plugin.localSetup.running, 30_000);
		await wait(200);
		clearInterval(refuse);
		expect(before).toBe("missing");
		expect(icon(app, "setup.whisper")).toBe("missing");
		expect(status(app, "setup.whisper")).toContain("spawn UNKNOWN");
	}, 40_000);
});

describe("a row that waits for the student", () => {
	it.each([["win32", "x64"], ["darwin", "arm64"], ["linux", "x64"]] as const)("%s: can be opened again without stopping the download", async (system, arch) => {
		onSystem(system, arch);
		if (system === "darwin") machine.files.set("/opt/homebrew/bin/brew", 1);
		let aborted = 0;
		let tell: (percent: number) => void = () => undefined;
		let finish: () => void = () => undefined;
		machine.download = (_u, onProgress, signal) =>
			new Promise((resolve, reject) => {
				tell = (n) => onProgress(n, 100);
				finish = resolve;
				tell(10);
				signal?.addEventListener("abort", () => (aborted++, reject(new DOMException("stop", "AbortError"))));
			});
		const app = await startPlugin();
		await start(app);
		await until("waiting", () => app.plugin.localSetup.state("whisper").kind === "yours" && app.plugin.localSetup.state("chat").kind === "yours" && machine.downloads.length === 1);
		// The way that is there today: the settings have the same button.
		const settings = app.settings();
		await until("the graphics card", () => !settings.el.textContent.includes(t("set.gpuChecking")));
		const again = app.buttons(row(app, "setup.whisper"))[0];
		expect(again).toBeDefined();
		// The other row's progress does not draw this button anew under the mouse.
		tell(50);
		tell(90);
		expect(app.buttons(row(app, "setup.whisper"))[0]).toBe(again);
		const count = () => (system === "win32" ? machine.installers.length : page.copied.length);
		expect(count()).toBe(1);
		again?.click();
		await until("again", () => count() === 2);
		const opened = page.opened.length;
		app.buttons(row(app, "setup.chatServer"))[0]?.click();
		await until("the page again", () => page.opened.length === opened + 1);
		expect(aborted).toBe(0);
		expect(app.plugin.localSetup.running).toBe(true);
		machine.files.set(system === "win32" ? EXE : "/usr/local/bin/whisper-server", 1000);
		answer(/\/inference$/, () => ({ json: { text: "", segments: [] } }));
		haveOllama("x", [app.plugin.settings.ollamaModel]);
		finish();
		await until("everything", () => !app.plugin.localSetup.running, 30_000);
		await wait(50);
		expect([icon(app, "setup.whisper"), icon(app, "setup.model"), icon(app, "setup.chatServer"), icon(app, "setup.chatModel")]).toEqual(["ok", "ok", "ok", "ok"]);
	}, 50_000);
});

describe("the row's own download and the closed checklist", () => {
	it("says that it was stopped", async () => {
		let stopped = 0;
		machine.download = held(90, () => stopped++);
		const app = await startPlugin();
		await openSetup(app);
		app.buttons(row(app, "setup.model"))[0]?.click();
		await until("the download", () => machine.downloads.length === 1);
		await app.press(t("setup.done"));
		await wait(100);
		expect(app.notices()).not.toBe("");
	});
});

describe("a key without credit", () => {
	it("is found out when the service is set up", async () => {
		answer(/speech\.example\/v1\/models/, () => ({ json: { data: [{ id: "whisper-1" }, { id: "gpt-5-mini" }] } }));
		answer(/audio\/transcriptions/, () => ({ status: 429, json: { error: { message: "You exceeded your current quota.", code: "insufficient_quota" } }, headers: { "retry-after": "3600" } }));
		const app = await startPlugin();
		await openSetup(app);
		await app.press(t("setup.hostedButton"));
		await app.type("#lc-hosted-service", "custom");
		await app.type("#lc-hosted-url", "https://speech.example/v1");
		await app.type("#lc-hosted-key", "test-key");
		await app.press(t("hosted.check"));
		await until("the models", () => app.modal.contentEl.querySelector(".lc-ok") !== null);
		await app.press(t("hosted.use"));
		await wait(500);
		expect(`${app.notices()} ${status(app, "setup.model")}`).toContain("exceeded your current quota");
	});
});
