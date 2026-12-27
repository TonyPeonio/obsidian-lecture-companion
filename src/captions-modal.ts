// "Captions or transcript": a caption file or a pasted transcript, and the video it belongs to.

import { type App, Modal } from "obsidian";
import { CAPTION_EXTENSIONS, parseCaptions, type ParsedCaptions } from "./core/captions";
import { formatTimestamp } from "./core/notes";
import { videoUrl } from "./core/video-link";
import { t } from "./i18n";

export interface CaptionsChoice {
	captions: ParsedCaptions;
	/** Address of the video, for the timestamps; "" when none was given. */
	video: string;
}

export class CaptionsModal extends Modal {
	constructor(
		app: App,
		private onChoose: (choice: CaptionsChoice) => void,
		/** The page of a video that gives no audio: its captions are asked for in its place. */
		private page = "",
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("lc-paste-modal");
		this.titleEl.setText(t("captions.title"));
		const c = this.contentEl;
		c.createEl("p", { cls: "lc-picker-hint", text: t("captions.hint") });
		if (this.page) c.createEl("p", { text: t("captions.noAudio") });
		const accept = CAPTION_EXTENSIONS.map((e) => `.${e}`).join(",");
		const fileInput = c.createEl("input", { type: "file", cls: "lc-file-input", attr: { accept: `${accept},.txt` } });
		const pick = c.createEl("button", { text: t("captions.file") });
		pick.addEventListener("click", () => fileInput.click());
		const area = c.createEl("textarea", { cls: "lc-paste-area", attr: { placeholder: t("captions.placeholder"), "aria-label": t("captions.placeholder"), spellcheck: "false" } });
		const status = c.createDiv({ cls: "lc-setting-result", attr: { "aria-live": "polite" } });
		const video = c.createEl("input", { type: "url", cls: "lc-url-input", attr: { placeholder: t("captions.video"), "aria-label": t("captions.video"), spellcheck: "false" } });
		video.value = this.page;
		const buttons = c.createDiv({ cls: "modal-button-container" });
		const ok = buttons.createEl("button", { text: t("captions.go"), cls: "mod-cta" });
		buttons.createEl("button", { text: t("paste.cancel") }).addEventListener("click", () => this.close());

		let parsed: ParsedCaptions | null = null;
		const read = (): void => {
			parsed = area.value.trim() ? parseCaptions(area.value) : null;
			const last = parsed?.segments[parsed.segments.length - 1];
			status.setText(parsed && last ? t("captions.found", { count: parsed.segments.length, end: formatTimestamp(last.end) }) : area.value.trim() ? t("captions.none") : "");
			status.toggleClass("lc-ok", parsed !== null);
			ok.disabled = parsed === null;
		};
		area.addEventListener("input", read);
		fileInput.addEventListener("change", () => {
			const file = fileInput.files?.[0];
			fileInput.value = "";
			if (!file) return;
			void file.text().then((text) => {
				area.value = text;
				read();
			});
		});
		ok.addEventListener("click", () => {
			if (!parsed) return;
			const address = videoUrl(video.value);
			if (video.value.trim() && !address) {
				status.setText(t("captions.badVideo"));
				status.removeClass("lc-ok");
				video.focus();
				return;
			}
			const captions = parsed;
			this.close();
			this.onChoose({ captions, video: address ?? "" });
		});
		read();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
