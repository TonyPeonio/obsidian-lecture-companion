// Converting notes taken by hand into lecture notes: the text goes under "My notes", the deck
import { parseSlideMatching, type SlideMatching } from "./settings";
// is matched against it, and the summary is written from notes + slide text.

import { type App, Modal, TFile, TFolder } from "obsidian";
import { LcNotice as Notice } from "./report-modal";
import { serviceNotReady } from "./core/service-errors";
import { dayComesFirst, detectDate, extractTodos, headingsBelow, isLectureNote, renderLectureNote, SECTION_MY_NOTES, SECTION_SLIDES, SECTION_SUMMARY, SECTION_TRANSCRIPT, stripFrontmatter, toISODate } from "./core/notes";
import { isAbortError } from "./core/abort";
import type LectureCompanionPlugin from "./main";
import { dateOfNote } from "./core/split";
import { dayFirst, reasonOf, t } from "./i18n";
import { cleanTranscript } from "./session";
import type { NoteTarget } from "./vault";

export interface ImportOptions {
	course: string;
	date: string;
	/** The student's notes (markdown). */
	text: string;
	/** Source note, when the import comes from a file; upgraded in place when it already sits at the lecture path. */
	sourcePath?: string;
	matchSlides: SlideMatching;
	summarize: boolean;
	/** Add the name to the meeting list first (no Canvas, meeting layout and summary). */
	meeting?: boolean;
}

export interface ImportResult {
	target: NoteTarget;
	created: boolean;
	slides: boolean;
	summarized: boolean;
	/** Why there is no summary although one was asked for: the note is written all the same. */
	noSummary?: string;
	/** The chat model was not there: the waiting list writes the summary when there is one. */
	waits: boolean;
	/** Tasks moved to the course TODO list. */
	todos: number;
}

export async function importNotesAsLecture(plugin: LectureCompanionPlugin, opts: ImportOptions): Promise<ImportResult> {
	// The user's own work from here to its end (core/waiting-gates `userWork`): the recording inbox
	// starts no transcription beside it, which the summary at the end would otherwise run into.
	const ended = plugin.importStarted();
	try {
		return await importNotes(plugin, opts);
	} finally {
		ended();
	}
}

/** Adds the text under My notes. False: it stands in the note already (the same notes imported a second time). */
async function addNotes(plugin: LectureCompanionPlugin, target: NoteTarget, text: string): Promise<boolean> {
	// In a date section their headings go below My notes: one of a higher level would end it, and even the date's section.
	const notes = target.parentHeading ? headingsBelow(text, (/^#+/.exec(target.parentHeading)?.[0].length ?? 2) + 1, true) : text;
	// The whole note for a lecture of its own: headings in the notes end the section "My notes" early.
	const there = target.parentHeading ? ((await plugin.vault.readSection(target, SECTION_MY_NOTES)) ?? "") : await plugin.vault.read(target.path);
	if (`\n\n${there.trim()}\n\n`.includes(`\n\n${notes}\n\n`)) return false;
	await plugin.vault.writeSection(target, SECTION_MY_NOTES, notes, "append");
	return true;
}

async function importNotes(plugin: LectureCompanionPlugin, opts: ImportOptions): Promise<ImportResult> {
	const course = plugin.courseNamed(opts.course);
	if (!course) throw new Error(t("err.chooseCourse"));
	// Task lines go to the course note's TODO list instead of staying in the day's notes.
	const { remaining, todos } = extractTodos(opts.text.trim());
	const notes = remaining || (todos.length ? "_Only tasks; see the course TODO list._" : "");
	if (!notes) throw new Error(t("import.empty"));
	if (opts.meeting) await plugin.markMeeting(course);
	await plugin.learnCourseAlias(course, opts.date);
	const kind = plugin.noteKind(course);

	const perLecture = plugin.settings.noteMode === "per-lecture";
	const target = plugin.noteTargetFor(course, opts.date);
	const inPlace = opts.sourcePath !== undefined && opts.sourcePath === target.path;
	let created = false;
	let isNew = true;
	if (perLecture) {
		if (inPlace) {
			// Upgrade the existing file: keep its text, add the layout around it.
			const existing = await plugin.vault.read(target.path);
			if (!isLectureNote(existing)) {
				const split = extractTodos(stripFrontmatter(existing));
				todos.splice(0, todos.length, ...split.todos);
				const layout = renderLectureNote({ course, date: opts.date, myNotes: split.remaining, kind });
				const own = /^---\n[\s\S]*?\n---\n/.exec(existing)?.[0];
				await plugin.vault.write(target.path, own ? `${own}${stripFrontmatter(layout)}` : layout);
				const file = own ? plugin.vault.file(target.path) : null;
				// The note's own properties stay, and the lecture's come to them. Properties that Obsidian cannot read are left as they are.
				if (file) {
					await plugin.app.fileManager
						.processFrontMatter(file, (fm: Record<string, unknown>) => {
							const tags = Array.isArray(fm.tags) ? (fm.tags as unknown[]).map(String) : typeof fm.tags === "string" ? fm.tags.split(/[,\s]+/).filter(Boolean) : [];
							Object.assign(fm, { course, date: opts.date, tags: [...new Set([...tags, kind])] });
						})
						.catch(() => undefined);
				}
				created = true;
			}
		} else {
			created = await plugin.vault.createIfMissing(target.path, renderLectureNote({ course, date: opts.date, myNotes: notes, kind }));
			if (!created) isNew = await addNotes(plugin, target, notes);
		}
		await plugin.ensureCourseLink(course, opts.date, target.path);
	} else {
		await plugin.ensureLectureNote(course, opts.date);
		isNew = await addNotes(plugin, target, notes);
	}

	// The same notes a second time: a task that was ticked since then is done, not a new one in the same words.
	const todosAdded = await plugin.addCourseTodos(course, todos, isNew);

	let slides = false;
	if (opts.matchSlides !== "off" && plugin.lms().configured && kind === "lecture") {
		const before = cleanTranscript((await plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		if (!before) {
			await plugin.matchSlides(course, opts.date, target, notes, opts.matchSlides);
			slides = !!cleanTranscript((await plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		} else {
			slides = true;
		}
	}

	let summarized = false;
	let noSummary: string | undefined;
	let waits = false;
	// A transcription or summary started while the import ran (the modal and the slide picker wait for
	// the user): the session refuses a second summary then. The note and its slides are written; only
	// the summary is left for later, and the import does not end as failed over it.
	if (opts.summarize && plugin.session.isBusy) new Notice(t("notice.importNoSummary", { path: target.path }), 12_000);
	// A recorded lecture is summarized from its transcript, so these notes would not be in a new summary:
	// the one that is there, perhaps corrected by hand, stays.
	else if (opts.summarize && (created || !(await holds(plugin, target, SECTION_TRANSCRIPT)) || !(await holds(plugin, target, SECTION_SUMMARY)))) {
		try {
			await plugin.session.summarize(target, { course, date: opts.date }, false);
			summarized = true;
		} catch (err) {
			// Cancelled, or it gave way to a recording: the notes are imported all the same. And any other
			// error is one of the summary, not of the import.
			if (!isAbortError(err)) {
				noSummary = reasonOf(err);
				// No chat model yet: as after a recording, the waiting list writes the summary once there is one.
				if (plugin.waiting && serviceNotReady(err) === "chat") {
					plugin.waiting.add({ ...target, course, date: opts.date, owed: { transcript: false, slides: false, summary: true } });
					waits = true;
				}
			}
		}
	}
	return { target, created, slides, summarized, ...(noSummary === undefined ? {} : { noSummary }), waits, todos: todosAdded };
}

/** Whether a section has more in it than a placeholder. */
async function holds(plugin: LectureCompanionPlugin, target: NoteTarget, heading: string): Promise<boolean> {
	return cleanTranscript((await plugin.vault.readSection(target, heading)) ?? "", false) !== "";
}

/** Notes in a folder that are not lecture notes yet, with the date each file name implies. */
export async function listImportableNotes(plugin: LectureCompanionPlugin, folder: TFolder): Promise<{ file: TFile; date: string | null }[]> {
	const out: { file: TFile; date: string | null }[] = [];
	// "05.10.2026" next to "19.10.2026" is 5 October.
	const dayIsFirst = dayComesFirst(folder.children.map((c) => c.name), dayFirst());
	for (const child of folder.children) {
		if (!(child instanceof TFile) || child.extension !== "md") continue;
		// The course note lives in the course folder too (`<course>/<course>.md`); it is not a lecture.
		if (child.basename === folder.name) continue;
		const md = await plugin.vault.cached(child);
		if (isLectureNote(md)) continue;
		if (!stripFrontmatter(md).trim()) continue;
		const date = detectDate(child.basename, undefined, dayIsFirst) ?? dateOfNote(md, undefined, dayIsFirst);
		out.push({ file: child, date });
	}
	return out.sort((a, b) => a.file.basename.localeCompare(b.file.basename));
}

export interface ImportChoice {
	course: string;
	date: string;
	matchSlides: SlideMatching;
	summarize: boolean;
	meeting: boolean;
}

/**
 * "Meeting, not a class" checkbox for the import dialogs. Ticked (and locked) when the typed name
 * is already a meeting series; ticking it disables the Slides choice.
 */
export function meetingCheckbox(form: HTMLElement, course: HTMLInputElement, plugin: LectureCompanionPlugin, slides: HTMLSelectElement): HTMLInputElement {
	form.createEl("label", { text: t("import.meeting") });
	const label = form.createEl("label", { cls: "lc-import-check" });
	const box = label.createEl("input", { type: "checkbox" });
	label.appendText(` ${t("import.meetingHint")}`);
	let touched = false;
	const sync = () => {
		const known = plugin.isMeeting(course.value);
		if (known) box.checked = true;
		else if (!touched) box.checked = false;
		box.disabled = known;
		slides.disabled = box.checked;
	};
	course.addEventListener("input", sync);
	box.addEventListener("change", () => {
		touched = true;
		sync();
	});
	sync();
	return box;
}

/** Asks for course and date (and what to run) before importing. */
export class ImportModal extends Modal {
	private resolve?: (choice: ImportChoice | null) => void;

	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
		private heading: string,
		private defaults: Partial<ImportChoice>,
		/** Hide the date field (batch import takes dates from file names). */
		private withDate = true,
	) {
		super(app);
	}

	ask(): Promise<ImportChoice | null> {
		this.open();
		return new Promise((resolve) => {
			this.resolve = resolve;
		});
	}

	onOpen(): void {
		this.titleEl.setText(this.heading);
		const form = this.contentEl.createDiv({ cls: "lc-import-form" });

		form.createEl("label", { text: t("import.course") });
		const course = form.createEl("input", { attr: { list: "lc-import-courses", placeholder: t("import.course"), spellcheck: "false" } });
		const list = form.createEl("datalist", { attr: { id: "lc-import-courses" } });
		for (const name of this.plugin.courseNames()) list.createEl("option", { attr: { value: name } });
		course.value = this.defaults.course ?? "";

		let date: HTMLInputElement | undefined;
		if (this.withDate) {
			form.createEl("label", { text: t("import.date") });
			date = form.createEl("input", { type: "date" });
			date.value = this.defaults.date ?? toISODate();
		}

		form.createEl("label", { text: t("import.slides") });
		const slides = form.createEl("select");
		for (const [v, label] of [
			["ask", t("import.slidesAsk")],
			["auto", t("import.slidesAuto")],
			["always", t("import.slidesAlways")],
			["off", t("import.slidesOff")],
		] as const) {
			slides.createEl("option", { text: label, attr: { value: v } });
		}
		slides.value = this.defaults.matchSlides ?? this.plugin.settings.slideMatching;
		const meeting = meetingCheckbox(form, course, this.plugin, slides);

		form.createEl("label", { text: t("import.summary") });
		const summarizeLabel = form.createEl("label", { cls: "lc-import-check" });
		const summarize = summarizeLabel.createEl("input", { type: "checkbox" });
		summarize.checked = this.defaults.summarize ?? true;
		summarizeLabel.appendText(` ${t("import.summaryHint")}`);

		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const ok = buttons.createEl("button", { text: t("import.go"), cls: "mod-cta" });
		ok.addEventListener("click", () => {
			if (!course.value.trim()) {
				new Notice(t("import.needCourse"));
				course.focus();
				return;
			}
			this.finish({
				course: course.value.trim(),
				date: date?.value || this.defaults.date || toISODate(),
				matchSlides: meeting.checked ? "off" : parseSlideMatching(slides.value),
				summarize: summarize.checked,
				meeting: meeting.checked,
			});
		});
		buttons.createEl("button", { text: t("import.cancel") }).addEventListener("click", () => this.finish(null));
		window.setTimeout(() => course.focus(), 0);
	}

	onClose(): void {
		this.resolve?.(null);
		this.resolve = undefined;
		this.contentEl.empty();
	}

	private finish(choice: ImportChoice | null): void {
		this.resolve?.(choice);
		this.resolve = undefined;
		this.close();
	}
}
