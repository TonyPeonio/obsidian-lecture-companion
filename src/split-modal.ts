import { type App, Modal } from "obsidian";
import { t } from "./i18n";
import { lectureCount } from "./core/waiting";
import { LcNotice as Notice } from "./report-modal";
import type { NoteEntry } from "./core/split";
import { meetingCheckbox } from "./import";
import type LectureCompanionPlugin from "./main";
import { parseSlideMatching, type SlideMatching } from "./settings";

export interface SplitChoice {
	course: string;
	matchSlides: SlideMatching;
	summarize: boolean;
	meeting: boolean;
	/** Entries with their (possibly edited) dates; only included ones. */
	entries: NoteEntry[];
}

/** Preview of a note split into entries; each row has an include box and an editable date. */
export class SplitModal extends Modal {
	private resolve?: (choice: SplitChoice | null | "single") => void;

	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
		private sourceName: string,
		private entries: NoteEntry[],
		private defaults: { course: string },
	) {
		super(app);
	}

	ask(): Promise<SplitChoice | null | "single"> {
		this.open();
		return new Promise((resolve) => {
			this.resolve = resolve;
		});
	}

	onOpen(): void {
		this.modalEl.addClass("lc-split-modal");
		const dated = this.entries.filter((e) => e.date && !e.inherited).length;
		this.titleEl.setText(t("split.title", { name: this.sourceName, lectures: lectureCount(dated, t) }));
		this.contentEl.createEl("p", {
			cls: "lc-picker-hint",
			text: t("split.hint"),
		});

		const form = this.contentEl.createDiv({ cls: "lc-import-form" });
		form.createEl("label", { text: t("import.course") });
		const course = form.createEl("input", { attr: { list: "lc-split-courses", placeholder: t("import.course"), spellcheck: "false" } });
		const list = form.createEl("datalist", { attr: { id: "lc-split-courses" } });
		for (const name of this.plugin.courseNames()) list.createEl("option", { attr: { value: name } });
		course.value = this.defaults.course;
		form.createEl("label", { text: t("import.slides") });
		const slides = form.createEl("select");
		for (const [v, label] of [
			["auto", t("split.slidesAuto")],
			["always", t("split.slidesAlways")],
			["ask", t("split.slidesAsk")],
			["off", t("import.slidesOff")],
		] as const) {
			slides.createEl("option", { text: label, attr: { value: v } });
		}
		slides.value = this.plugin.settings.slideMatching;
		const meeting = meetingCheckbox(form, course, this.plugin, slides);
		form.createEl("label", { text: t("import.summary") });
		const sumLabel = form.createEl("label", { cls: "lc-import-check" });
		const summarize = sumLabel.createEl("input", { type: "checkbox" });
		summarize.checked = true;
		sumLabel.appendText(` ${t("split.summaryHint")}`);

		const table = this.contentEl.createDiv({ cls: "lc-split-list" });
		const rows: { entry: NoteEntry; include: HTMLInputElement; date: HTMLInputElement }[] = [];
		for (const e of this.entries) {
			const row = table.createDiv({ cls: "lc-split-row" });
			const include = row.createEl("input", { type: "checkbox" });
			include.checked = !e.preamble && e.date !== null;
			const body = row.createDiv({ cls: "lc-picker-body" });
			body.createDiv({ cls: "lc-picker-name", text: e.title });
			const meta: string[] = [t("split.characters", { count: e.text.length.toLocaleString() })];
			if (e.preamble) meta.push(t("split.beforeHeader"));
			if (e.inherited) meta.push(t("split.inherited"));
			if (!e.date && !e.preamble) meta.push(t("split.noDate"));
			body.createDiv({ cls: "lc-picker-meta", text: meta.join(" · ") });
			const date = row.createEl("input", { type: "date", cls: "lc-split-date" });
			date.value = e.date ?? "";
			date.addEventListener("change", () => {
				if (date.value) include.checked = true;
			});
			rows.push({ entry: e, include, date });
		}

		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const ok = buttons.createEl("button", { text: t("split.go"), cls: "mod-cta" });
		ok.addEventListener("click", () => {
			if (!course.value.trim()) {
				new Notice(t("import.needCourse"));
				course.focus();
				return;
			}
			const chosen: NoteEntry[] = [];
			for (const r of rows) {
				if (!r.include.checked) continue;
				if (!r.date.value) {
					new Notice(t("split.tickedNoDate", { name: r.entry.title }));
					r.date.focus();
					return;
				}
				chosen.push({ ...r.entry, date: r.date.value, inherited: false });
			}
			if (chosen.length === 0) {
				new Notice(t("split.nothing"));
				return;
			}
			this.finish({
				course: course.value.trim(),
				matchSlides: meeting.checked ? "off" : parseSlideMatching(slides.value),
				summarize: summarize.checked,
				meeting: meeting.checked,
				entries: chosen,
			});
		});
		buttons.createEl("button", { text: t("split.single") }).addEventListener("click", () => this.finish("single"));
		buttons.createEl("button", { text: t("import.cancel") }).addEventListener("click", () => this.finish(null));
	}

	onClose(): void {
		this.resolve?.(null);
		this.resolve = undefined;
		this.contentEl.empty();
	}

	private finish(choice: SplitChoice | null | "single"): void {
		this.resolve?.(choice);
		this.resolve = undefined;
		this.close();
	}
}
