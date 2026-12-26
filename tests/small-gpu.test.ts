// An NVIDIA chip too small to be of use. In a file of its own: the computer is looked at once per session (whisper-setup.ts, `cached`).
import { expect, it } from "vitest";
import { onSystem, startPlugin, until, type AppUnderTest } from "./plugin-app";
import { machine } from "./fake-machine";
import type { FakeElement } from "./fake-dom";
import { recommendModels } from "../src/core/hardware";
import { t, type MessageKey } from "../src/i18n";

function row(app: AppUnderTest, name: MessageKey): FakeElement {
	const el = app.modals.find((m) => m.modalEl.hasClass("lc-setup-modal"))?.contentEl.querySelectorAll(".lc-setup-row").find((r) => r.querySelector(".lc-setup-label")?.textContent === t(name));
	if (!el) throw new Error(`no row ${name}`);
	return el;
}

it("a laptop with a small NVIDIA chip gets one answer, and no smaller chat model than without the chip", async () => {
	onSystem("win32");
	Object.assign(machine, { cpus: 12, ramGb: 15.7, gpu: { vendor: "nvidia", name: "NVIDIA GeForce MX450", vramGb: 2 } });
	const app = await startPlugin();
	await app.command("setup-checklist");
	await until("the checks", () => app.modal.contentEl.querySelector(".lc-setup-checking") === null);
	const offered = app.buttons(row(app, "setup.whisper")).map((b) => b.textContent);
	const settings = app.settings();
	await until("the graphics card", () => !settings.el.textContent.includes(t("set.gpuChecking")));
	await app.press(t("setup.hereStart"));
	const plan = app.modal.contentEl.textContent;
	await app.press(t("setup.planStart"));
	await until("the installer", () => machine.installers.length === 1);
	app.plugin.localSetup.cancel();
	expect(offered).toContain(t("setup.installCpu"));
	expect(plan).toContain(t("setup.buildFileCpu"));
	expect(app.saved().ollamaModel).toBe("gemma4:e4b-it-qat");
	expect(app.saved().extraServerArgs ?? "").not.toContain("-fa");
});

it("what is suggested with more and more video memory", () => {
	const pc = { platform: "win32", arch: "x64", cpuCores: 6, logicalCpus: 12, ramGb: 15.7 };
	const bare = recommendModels({ ...pc, gpu: { vendor: "none" } });
	expect(recommendModels({ ...pc, gpu: { vendor: "nvidia", name: "MX450", vramGb: 2 } })).toMatchObject({ whisperModel: bare.whisperModel, chatModel: bare.chatModel, build: bare.build });
	expect(recommendModels({ ...pc, gpu: { vendor: "nvidia", name: "RTX", vramGb: 12 } }).chatModel).toBe("qwen3.5:9b");
});
