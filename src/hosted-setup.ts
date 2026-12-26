// "Set up with an API key": one dialog that points transcription and summaries at a service the
// student has a key for (or at a server of their own), after saying what is sent there. Nothing is
// sent before the key is checked, and nothing is switched over before "Use this service".

import { type App, Modal } from "obsidian";
import { chatModels, HOSTED_SERVICES, isOwnNetwork, speechModels, suggestChatModel, suggestSpeechModel, type HostedService } from "./core/providers";
import { testClip } from "./core/whisper/speed";
import { hostOf } from "./core/whisper/speech-api";
import { sendWav } from "./speech";
import { reasonOf, t } from "./i18n";
import type LectureCompanionPlugin from "./main";
import { LcNotice as Notice } from "./report-modal";

export class HostedSetupModal extends Modal {
	private service: HostedService = HOSTED_SERVICES[0];
	private urlInput!: HTMLInputElement;
	private keyInput!: HTMLInputElement;
	private speechBox!: HTMLInputElement;
	private chatBox!: HTMLInputElement;
	private speechSelect!: HTMLSelectElement;
	private chatSelect!: HTMLSelectElement;
	private modelsEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private privacyEl!: HTMLElement;
	private useBtn!: HTMLButtonElement;
	/** The address and key the model lists belong to; a change of either asks for a new check. */
	private checked = "";

	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
		/** Told whether the service is used now, once the dialog has closed. */
		private onDone: (used: boolean) => void = () => undefined,
	) {
		super(app);
	}

	private used = false;

	onOpen(): void {
		this.modalEl.addClass("lc-hosted-modal");
		this.titleEl.setText(t("hosted.title"));
		const c = this.contentEl;
		c.createEl("p", { cls: "setting-item-description", text: t("hosted.intro") });
		const form = c.createDiv({ cls: "lc-import-form" });

		form.createEl("label", { text: t("hosted.service"), attr: { for: "lc-hosted-service" } });
		const service = form.createEl("select", { cls: "dropdown", attr: { id: "lc-hosted-service" } });
		for (const s of HOSTED_SERVICES) service.createEl("option", { value: s.id, text: s.id === "custom" ? t("hosted.labelCustom") : s.label });

		const urlLabel = form.createEl("label", { text: t("hosted.url"), attr: { for: "lc-hosted-url" } });
		this.urlInput = form.createEl("input", { type: "url", attr: { id: "lc-hosted-url", placeholder: "http://192.168.1.20:8000", spellcheck: "false" } });

		form.createEl("label", { text: t("hosted.key"), attr: { for: "lc-hosted-key" } });
		const keyRow = form.createDiv({ cls: "lc-hosted-key" });
		this.keyInput = keyRow.createEl("input", { type: "password", attr: { id: "lc-hosted-key", spellcheck: "false", autocomplete: "off" } });
		const getKey = keyRow.createEl("button", { text: t("hosted.getKey") });
		getKey.addEventListener("click", () => window.open(this.service.keyUrl));

		const note = c.createEl("p", { cls: "setting-item-description" });
		const checkRow = c.createDiv({ cls: "lc-hosted-check" });
		const check = checkRow.createEl("button", { text: t("hosted.check") });
		check.addEventListener("click", () => void this.check(check));
		this.statusEl = checkRow.createSpan({ cls: "lc-setting-result", attr: { "aria-live": "polite" } });

		this.modelsEl = c.createDiv({ cls: "lc-import-form is-hidden" });
		const pick = (label: string): { box: HTMLInputElement; select: HTMLSelectElement } => {
			const wrap = this.modelsEl.createEl("label", { cls: "lc-import-check" });
			const box = wrap.createEl("input", { type: "checkbox" });
			box.checked = true;
			wrap.appendText(` ${label}`);
			const select = this.modelsEl.createEl("select", { cls: "dropdown", attr: { "aria-label": label } });
			box.addEventListener("change", () => {
				select.disabled = !box.checked;
				this.sync();
			});
			return { box, select };
		};
		({ box: this.speechBox, select: this.speechSelect } = pick(t("hosted.forSpeech")));
		({ box: this.chatBox, select: this.chatSelect } = pick(t("hosted.forChat")));

		this.privacyEl = c.createDiv({ cls: "lc-hosted-privacy" });

		const buttons = c.createDiv({ cls: "modal-button-container" });
		this.useBtn = buttons.createEl("button", { text: t("hosted.use"), cls: "mod-cta" });
		this.useBtn.addEventListener("click", () => void this.use());
		buttons.createEl("button", { text: t("hosted.cancel") }).addEventListener("click", () => this.close());

		const show = (): void => {
			const custom = this.service.id === "custom";
			urlLabel.toggleClass("is-hidden", !custom);
			this.urlInput.toggleClass("is-hidden", !custom);
			getKey.toggleClass("is-hidden", !this.service.keyUrl);
			note.setText(t(this.service.note));
			this.sync();
		};
		service.addEventListener("change", () => {
			this.service = HOSTED_SERVICES.find((s) => s.id === service.value) ?? (HOSTED_SERVICES[0]);
			// A key belongs to one service: it is never sent to the next one chosen.
			this.keyInput.value = "";
			show();
		});
		this.urlInput.addEventListener("input", () => this.sync());
		this.keyInput.addEventListener("input", () => this.sync());
		this.keyInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter") void this.check(check);
		});
		show();
	}

	onClose(): void {
		this.contentEl.empty();
		if (this.used) this.plugin.servicesChanged();
		this.onDone(this.used);
	}

	private url(): string {
		return this.service.id === "custom" ? this.urlInput.value.trim() : this.service.url;
	}

	private signature(): string {
		return `${this.url()}\n${this.keyInput.value.trim()}`;
	}

	/** What can be pressed, and what the dialog says is sent where. */
	private sync(): void {
		const valid = this.checked !== "" && this.checked === this.signature();
		if (!valid) this.statusEl.setText("");
		this.modelsEl.toggleClass("is-hidden", !valid);
		this.useBtn.disabled = !valid || !((this.speechBox.checked && this.speechSelect.value) || (this.chatBox.checked && this.chatSelect.value));
		const url = this.url();
		this.privacyEl.empty();
		if (!url) return;
		this.privacyEl.createEl("strong", { text: t(isOwnNetwork(url) ? "hosted.ownTitle" : "hosted.privacyTitle") });
		this.privacyEl.createEl("p", { text: t(isOwnNetwork(url) ? "hosted.own" : "hosted.privacy", { host: hostOf(url) }) });
	}

	private async check(btn: HTMLButtonElement): Promise<void> {
		const url = this.url();
		if (!/^https?:\/\/\S+/i.test(url)) return this.statusEl.setText(t("hosted.needUrl"));
		if (this.service.id !== "custom" && !this.keyInput.value.trim()) return this.statusEl.setText(t("hosted.needKey"));
		const asked = this.signature();
		btn.disabled = true;
		this.statusEl.removeClass("lc-ok");
		this.statusEl.setText(t("setup.checking"));
		try {
			const ids = (await this.plugin.openAiClient(() => url, () => this.keyInput.value).listModels()).map((m) => m.name);
			// Changed while the service was asked: the answer belongs to the old key or address.
			if (asked !== this.signature()) return;
			this.checked = asked;
			fill(this.speechSelect, speechModels(ids), suggestSpeechModel(ids, this.service.speechModel));
			fill(this.chatSelect, chatModels(ids), suggestChatModel(ids));
			this.sync();
			this.statusEl.setText(t("hosted.ok", { count: ids.length }));
			this.statusEl.addClass("lc-ok");
		} catch (err) {
			if (asked === this.signature()) this.statusEl.setText(t("hosted.failed", { reason: reasonOf(err) }));
		} finally {
			btn.disabled = false;
		}
	}

	private async use(): Promise<void> {
		if (this.checked !== this.signature()) return;
		const s = this.plugin.settings;
		const url = this.url();
		const key = this.keyInput.value.trim();
		if (this.speechBox.checked && this.speechSelect.value) {
			s.speechProvider = "api";
			s.speechApiUrl = url;
			s.speechApiKey = key;
			s.speechApiModel = this.speechSelect.value;
		}
		if (this.chatBox.checked && this.chatSelect.value) {
			s.llmProvider = "openai";
			s.openaiUrl = url;
			s.openaiKey = key;
			s.openaiModel = this.chatSelect.value;
		}
		await this.plugin.saveSettings();
		// A whisper-server that runs here is not needed any more.
		this.plugin.server.stop();
		this.plugin.refreshViews();
		this.used = true;
		new Notice(t("hosted.done", { host: hostOf(url) }), 8000);
		this.close();
		// The list of models says nothing about credit or limits: a refusal is to come here, not in the lecture hall.
		if (this.speechBox.checked && this.speechSelect.value) {
			await sendWav(this.plugin, url, testClip(), { language: "en" }).catch((err: unknown) => new Notice(t("setup.testFailed", { reason: reasonOf(err) }), 15_000));
		}
	}
}

function fill(select: HTMLSelectElement, ids: string[], suggested: string): void {
	select.empty();
	for (const id of suggested && !ids.includes(suggested) ? [suggested, ...ids] : ids) select.createEl("option", { value: id, text: id });
	select.value = suggested;
}
