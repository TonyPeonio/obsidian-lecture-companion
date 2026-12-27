import { type App, Modal } from "obsidian";
import { LcNotice as Notice } from "./report-modal";
import type { RankedSlide } from "./core/match";
import { reasonOf, t } from "./i18n";

/** Lets the user confirm which decks belong to a lecture. Resolves with the chosen decks, or null when dismissed. */
export class SlidePickerModal extends Modal {
	private resolve?: (picked: RankedSlide[] | null) => void;
	private checks = new Map<number, HTMLInputElement>();

	constructor(
		app: App,
		private course: string,
		private date: string,
		private ranked: RankedSlide[],
		private hasTranscript: boolean,
		/** When given, the picker offers "stop asking" buttons: they attach the selection and call this to switch matching to "auto" (only when one deck clearly wins) or "always" (top match, no questions). */
		private onAutoAccept?: (mode: "auto" | "always") => Promise<void>,
	) {
		super(app);
	}

	ask(): Promise<RankedSlide[] | null> {
		this.open();
		return new Promise((resolve) => {
			this.resolve = resolve;
		});
	}

	onOpen(): void {
		this.titleEl.setText(t("pick.title", { course: this.course, date: this.date }));
		this.modalEl.addClass("lc-picker-modal");
		this.contentEl.createEl("p", {
			cls: "lc-picker-hint",
			text: !this.hasTranscript ? t("pick.hintNoTranscript") : this.ranked.some((r) => r.selected) ? t("pick.hint") : t("pick.hintNone", { command: t("cmd.chooseSlides") }),
		});
		if (this.onAutoAccept) {
			this.contentEl.createEl("p", {
				cls: "lc-picker-hint",
				text: t("pick.hintAuto"),
			});
		}
		const list = this.contentEl.createDiv({ cls: "lc-picker-list" });
		for (const r of this.ranked) {
			const row = list.createEl("label", { cls: "lc-picker-row" });
			const cb = row.createEl("input", { type: "checkbox" });
			cb.checked = r.selected;
			this.checks.set(r.id, cb);
			const body = row.createDiv({ cls: "lc-picker-body" });
			body.createDiv({ cls: "lc-picker-name", text: r.name });
			const meta: string[] = [];
			if (r.moduleName) meta.push(r.moduleName);
			meta.push(...r.reasons);
			body.createDiv({ cls: "lc-picker-meta", text: meta.join(" · ") });
			const bar = row.createEl("progress", { cls: "lc-picker-score", attr: { max: "1" } });
			bar.value = Math.min(1, r.similarity);
			bar.title = t("pick.match", { percent: Math.round(r.similarity * 100) });
		}
		this.contentEl.createEl("p", { cls: "lc-picker-hint", text: t("pick.notHere") });
		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const attach = buttons.createEl("button", { text: t("pick.attach"), cls: "mod-cta" });
		attach.addEventListener("click", () => this.finish(this.selected()));
		if (this.onAutoAccept) {
			const stop = (mode: "auto" | "always", label: string, done: string) => {
				const btn = buttons.createEl("button", { text: label });
				btn.addEventListener("click", () => {
					btn.disabled = true;
					void this.onAutoAccept?.(mode)
						.then(() => new Notice(`${done} ${t("pick.changeIt")}`, 8000))
						.catch((err: unknown) => new Notice(t("pick.saveFailed", { reason: reasonOf(err) }), 8000))
						.finally(() => this.finish(this.selected()));
				});
			};
			stop("auto", t("pick.auto"), t("pick.autoDone"));
			stop("always", t("pick.always"), t("pick.alwaysDone"));
		}
		buttons.createEl("button", { text: t("pick.all") }).addEventListener("click", () => this.checks.forEach((c) => (c.checked = true)));
		buttons.createEl("button", { text: t("pick.none") }).addEventListener("click", () => this.checks.forEach((c) => (c.checked = false)));
		buttons.createEl("button", { text: t("pick.skip") }).addEventListener("click", () => this.finish(null));
	}

	onClose(): void {
		this.resolve?.(null);
		this.resolve = undefined;
		this.contentEl.empty();
	}

	private selected(): RankedSlide[] {
		return this.ranked.filter((r) => this.checks.get(r.id)?.checked);
	}

	private finish(picked: RankedSlide[] | null): void {
		this.resolve?.(picked);
		this.resolve = undefined;
		this.close();
	}
}
