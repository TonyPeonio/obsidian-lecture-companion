import { type App, ItemView, MarkdownRenderer, Menu, Modal, setIcon, type WorkspaceLeaf } from "obsidian";
import { LcNotice as Notice, noteWritten } from "./report-modal";
import { isVideoPage } from "./core/video-link";
import type { TranscriptSegment } from "./core/audio/pipeline";
import { formatTimestamp, SECTION_MY_NOTES, SECTION_TRANSCRIPT, toISODate } from "./core/notes";
import { recordingParts } from "./core/play-target";
import { ConfirmModal } from "./whisper-setup";
import { MARK_LABELS, TYPED_NOTE_MAX_CHARS } from "./core/transcript";
import { NoteDraft } from "./core/typed-note";
import { HOLD_RELEASE_MARGIN } from "./core/battery";
import { owedText, queueLine, queueLiveText, queueSignature, reconcileRows, rowKey, stateText } from "./core/waiting-view";
import { decodeAudioFile } from "./recorder";
import { recordingTime } from "./core/inbox";
import { AUDIO_SOURCES, parseAudioSource } from "./core/audio/sources";
import type LectureCompanionPlugin from "./main";
import type { ServerState } from "./core/whisper/server";
import { locateWhisperServer } from "./core/whisper/locate";
import { nodeDownloadDeps, nodeLocateDeps } from "./node/deps";
import { findModel, isModelInstalled } from "./core/whisper/models";
import { dayFirst, reasonOf, t } from "./i18n";
import { CaptionsModal, type CaptionsChoice } from "./captions-modal";
import { isCaptionFile, parseCaptions } from "./core/captions";
import { speechUrl } from "./speech";
import { LAGGING_SEC } from "./session";
import { noteButtons, type NoteBlock } from "./core/panel-state";
import type { NoteTarget } from "./vault";

export const VIEW_TYPE = "lecture-companion-view";

export class LectureView extends ItemView {
	private courseInput!: HTMLInputElement;
	private courseList!: HTMLDataListElement;
	private dateInput!: HTMLInputElement;
	private meetingBox!: HTMLInputElement;
	private sourceSelect!: HTMLSelectElement;
	/** The user ticked or unticked the Meeting box themselves, so typing no longer resets it. */
	private meetingTouched = false;
	private recordBtn!: HTMLButtonElement;
	private pauseBtn!: HTMLButtonElement;
	private stopBtn!: HTMLButtonElement;
	private backgroundBtn!: HTMLButtonElement;
	private newBtn!: HTMLButtonElement;
	private importBtn!: HTMLButtonElement;
	/** The speech address when the setup hint was last decided. */
	private speechUrlSeen = "";
	private pullBtn!: HTMLButtonElement;
	private summarizeBtn!: HTMLButtonElement;
	private openNoteBtn!: HTMLButtonElement;
	private askBtn!: HTMLButtonElement;
	/** What the note buttons were last decided for (session status, its note, course and date typed). */
	private noteButtonsKey = "";
	private noteCheckTimer?: number;
	private setupHint!: HTMLElement;
	private importantBtn!: HTMLButtonElement;
	private confusingBtn!: HTMLButtonElement;
	private catchUpBtn!: HTMLButtonElement;
	private catchUpEl!: HTMLElement;
	private catchUpBody!: HTMLElement;
	private catchUpAbort?: AbortController;
	private catchUpText = "";
	private renderedMarks = 0;
	/** "Type a note…": shown while a recording runs; Enter puts the line into the transcript. */
	private noteInput!: HTMLInputElement;
	/** Remembers when the note in the box was begun: that is the time it gets. */
	private noteDraft = new NoteDraft();
	/** The day on which the date was typed here. Typed on another day, or never, it is not meant for a new recording. */
	private dateTypedOn = "";
	/** Another course or date was typed since the session began: the note buttons mean that lecture (see `noteInQuestion`). */
	private typedSince = false;
	/** The session's state when it was last drawn: a new lecture begins with an empty panel. */
	private shown = "";
	private fileInput!: HTMLInputElement;
	private serverPill!: HTMLElement;
	private levelMeter!: HTMLProgressElement;
	private progressBar!: HTMLProgressElement;
	private progressText!: HTMLElement;
	private statusText!: HTMLElement;
	private errorEl!: HTMLElement;
	private batteryEl!: HTMLElement;
	/** The waiting list: hidden when it is empty, otherwise one line that unfolds into one row per lecture. */
	private queueEl!: HTMLDetailsElement;
	private queueLineEl!: HTMLElement;
	private queueRowsEl!: HTMLElement;
	/** Read out by a screen reader when the line changes in substance; not seen. */
	private queueLiveEl!: HTMLElement;
	/** The rows that are built (see `queueSignature`); "" when none are. */
	private queueBuilt = "";
	private queueRenderedAt = 0;
	/** The plugin said the list or the battery changed: the next render looks at the list at once. */
	private queueDirty = true;
	private transcriptEl!: HTMLElement;
	private summaryEl!: HTMLElement;
	private transcriptToEnd!: (again?: boolean) => void;
	private summaryToEnd!: (again?: boolean) => void;
	private unsubscribe: (() => void)[] = [];
	private renderedSegments = 0;
	private summaryStreaming = "";
	/** A summary is being written; when that ends it is shown with its headings and lists. */
	private summarizing = false;

	constructor(
		leaf: WorkspaceLeaf,
		private plugin: LectureCompanionPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Lecture Companion";
	}

	getIcon(): string {
		return "mic";
	}

	onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("lc-root");

		// Toolbar
		const bar = root.createDiv({ cls: "lc-toolbar" });
		this.courseInput = bar.createEl("input", { cls: "lc-course", attr: { list: "lc-course-list", placeholder: t("panel.coursePlaceholder"), spellcheck: "false", "aria-label": t("panel.courseLabel") } });
		this.courseList = bar.createEl("datalist", { attr: { id: "lc-course-list" } });
		this.dateInput = bar.createEl("input", { cls: "lc-date", type: "date", attr: { "aria-label": t("panel.dateLabel") } });
		this.dateInput.value = toISODate();
		const meetingLabel = bar.createEl("label", { cls: "lc-meeting", attr: { "aria-label": t("panel.meetingHint") } });
		this.meetingBox = meetingLabel.createEl("input", { type: "checkbox" });
		meetingLabel.appendText(t("panel.meeting"));
		this.courseInput.addEventListener("input", () => this.syncMeeting());
		this.meetingBox.addEventListener("change", () => {
			this.meetingTouched = true;
			this.syncMeeting();
		});

		// Microphone or this computer's audio: the same setting as in the settings tab, where a class
		// in the room and a class on Zoom are one click apart.
		this.sourceSelect = bar.createEl("select", { cls: "dropdown lc-source", attr: { "aria-label": t("panel.source"), title: t("panel.source") } });
		for (const key of AUDIO_SOURCES) this.sourceSelect.createEl("option", { value: key, text: t(`source.${key}`) });
		this.sourceSelect.value = parseAudioSource(this.plugin.settings.audioSource);
		this.sourceSelect.addEventListener("change", () => {
			this.plugin.settings.audioSource = parseAudioSource(this.sourceSelect.value);
			void this.plugin.saveSettings();
		});

		const buttons = bar.createDiv({ cls: "lc-buttons", attr: { role: "toolbar", "aria-label": t("panel.title") } });
		// The second click of a double-click on Stop lands here, where Record takes its place.
		this.recordBtn = labelButton(buttons, "mic", t("panel.recordShort"), t("panel.record"), (e) => void (e.detail > 1 || this.startRecording()));
		this.recordBtn.addClass("mod-cta");
		this.pauseBtn = iconButton(buttons, "pause", t("panel.pause"), () => this.togglePause());
		this.stopBtn = labelButton(buttons, "square", t("panel.stopShort"), t("panel.stop"), () => void this.stopRecording());
		this.backgroundBtn = labelButton(buttons, "list-end", t("panel.backgroundShort"), t("panel.background"), () => void this.plugin.session.finishInBackground());
		this.importantBtn = iconButton(buttons, "star", t("panel.important"), () => this.plugin.markMoment("important"));
		this.confusingBtn = iconButton(buttons, "help-circle", t("panel.confusing"), () => this.plugin.markMoment("confusing"));
		this.catchUpBtn = iconButton(buttons, "history", t("panel.catchUp"), () => void this.catchUp());
		this.newBtn = iconButton(buttons, "file-plus", t("panel.new"), () => this.newRecording());
		this.fileInput = root.createEl("input", { type: "file", cls: "lc-file-input", attr: { accept: "audio/*,video/*,.webm,.m4a,.mp3,.wav,.ogg,.opus,.flac,.aac,.mp4,.vtt,.srt,.sbv" } });
		this.fileInput.addEventListener("change", () => void this.transcribeChosenFile());
		// Everything that makes a lecture note from something that exists already, by name in one menu.
		this.importBtn = labelButton(buttons, "folder-input", t("panel.import"), t("panel.importHint"), () => this.showImportMenu());
		this.importBtn.setAttribute("aria-haspopup", "menu");
		this.pullBtn = iconButton(buttons, "download", t("panel.pull"), () => void this.pullSlides());
		this.summarizeBtn = iconButton(buttons, "sparkles", t("panel.summarize"), () => void this.summarize());
		this.summarizeBtn.addClass("lc-summarize");
		this.openNoteBtn = iconButton(buttons, "file-text", t("panel.openNote"), () => void this.openNote());
		this.openNoteBtn.addClass("lc-open-note");
		this.askBtn = iconButton(buttons, "message-circle", t("panel.ask"), () => this.askAboutLecture());
		this.askBtn.addClass("lc-ask", "is-hidden");
		// Summarize, Open note and Ask follow the course and date typed: one look whether the note
		// is there (a path lookup, the vault is not read), also when a note is created, renamed or
		// deleted, and when the pointer or the keyboard reaches the toolbar (Local Vault Agent may
		// have been switched on or off since).
		this.courseInput.addEventListener("input", () => {
			this.typedSince = true;
			this.syncNoteButtons();
		});
		this.dateInput.addEventListener("input", () => {
			this.typedSince = true;
			this.dateTypedOn = toISODate();
			this.syncNoteButtons();
		});
		this.dateInput.addEventListener("change", () => this.syncNoteButtons());
		buttons.addEventListener("pointerenter", () => this.syncNoteButtons());
		buttons.addEventListener("focusin", () => this.syncNoteButtons());
		// After the layout is ready: before that, "create" is called for every file in the vault.
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on("create", () => this.noteButtonsSoon()));
			this.registerEvent(this.app.vault.on("delete", () => this.noteButtonsSoon()));
			this.registerEvent(this.app.vault.on("rename", () => this.noteButtonsSoon()));
			this.syncNoteButtons();
		});

		// Status
		const status = root.createDiv({ cls: "lc-status" });
		this.serverPill = status.createSpan({ cls: "lc-pill" });
		this.statusText = status.createSpan({ cls: "lc-status-text" });
		const meterRow = root.createDiv({ cls: "lc-meter-row" });
		meterRow.createSpan({ text: t("panel.audio"), cls: "lc-label" });
		this.levelMeter = meterRow.createEl("progress", { cls: "lc-level", attr: { max: "1", value: "0", "aria-label": t("panel.audioLevel") } });
		const progressRow = root.createDiv({ cls: "lc-progress-row" });
		this.progressBar = progressRow.createEl("progress", { cls: "lc-progress", attr: { max: "1", value: "0", "aria-label": t("panel.progress") } });
		// Not a live region: while recording it changes twice a second.
		this.progressText = progressRow.createSpan({ cls: "lc-progress-text" });
		// The battery saver's line while recording: audio only, and why. Plain information, so it is
		// not the error line and not an alert.
		this.batteryEl = root.createDiv({ cls: "lc-battery-note is-hidden", attr: { "aria-live": "polite" } });
		// The lectures that wait to be finished: nothing at all while there are none, otherwise one
		// quiet line, folded. A <details>, so Tab reaches it and Enter or Space unfolds it without
		// any code of ours. The line itself is not a live region: its percent ticks. What a screen
		// reader is told stands in the element after it, and changes only when the sentence does
		// (a lecture is begun, finished or put down; not a chunk that waits for the live recording).
		this.queueEl = root.createEl("details", { cls: "lc-queue is-hidden" });
		this.queueLineEl = this.queueEl.createEl("summary", { cls: "lc-queue-line" });
		this.queueRowsEl = this.queueEl.createEl("ul", { cls: "lc-queue-rows", attr: { "aria-label": t("panel.queueLabel") } });
		this.queueLiveEl = root.createDiv({ cls: "lc-queue-live", attr: { "aria-live": "polite" } });
		this.queueEl.addEventListener("toggle", () => this.renderQueue(true));
		// "Will be tried again in 7 min" counts down without anything else happening.
		this.registerInterval(window.setInterval(() => {
			if (!this.queueEl.hasClass("is-hidden")) this.renderQueue(true);
		}, 30_000));
		this.errorEl = root.createDiv({ cls: "lc-error", attr: { role: "alert" } });
		this.setupHint = root.createDiv({ cls: "lc-setup-hint is-hidden" });
		this.setupHint.createSpan({ text: t("panel.setupHint") });
		const hintButtons = this.setupHint.createDiv({ cls: "lc-buttons" });
		hintButtons.createEl("button", { text: t("panel.setupButton"), cls: "mod-cta" }).addEventListener("click", () => this.plugin.openSetup());
		hintButtons.createEl("button", { text: t("setup.trySample") }).addEventListener("click", () => void this.plugin.createSample());
		void this.checkSetup();

		// Catch-up box (hidden until used)
		this.catchUpEl = root.createDiv({ cls: "lc-catchup is-hidden" });
		const catchUpHead = this.catchUpEl.createDiv({ cls: "lc-catchup-head" });
		catchUpHead.createSpan({ text: t("panel.catchUpTitle"), cls: "lc-label" });
		const catchUpActions = catchUpHead.createDiv({ cls: "lc-buttons" });
		iconButton(catchUpActions, "file-plus-2", t("panel.catchUpAdd"), () => void this.addCatchUpToNotes());
		iconButton(catchUpActions, "x", t("panel.close"), () => this.closeCatchUp());
		this.catchUpBody = this.catchUpEl.createDiv({ cls: "lc-catchup-body markdown-rendered", attr: { "aria-live": "polite" } });

		// A note typed while recording (hidden otherwise): one line, Enter adds it to the transcript.
		this.noteInput = root.createEl("input", { cls: "lc-note-input is-hidden", type: "text", attr: { placeholder: t("panel.notePlaceholder"), "aria-label": t("panel.noteLabel"), title: t("panel.noteLabel"), maxlength: String(TYPED_NOTE_MAX_CHARS), enterkeyhint: "done" } });
		this.noteInput.addEventListener("input", () => this.noteDraft.input(this.noteInput.value, this.plugin.session.recordedSec));
		this.noteInput.addEventListener("keydown", (e) => {
			// Enter that only confirms a word being composed (Chinese, Japanese, Korean input) is not the end of the note.
			if (e.key !== "Enter" || e.isComposing) return;
			e.preventDefault();
			this.addTypedNote();
		});

		// Transcript + summary
		const body = root.createDiv({ cls: "lc-body" });
		body.createEl("h5", { text: t("panel.transcript"), cls: "lc-heading" });
		this.transcriptEl = body.createDiv({ cls: "lc-transcript", attr: { role: "log", "aria-label": t("panel.transcript"), tabindex: "0" } });
		body.createEl("h5", { text: t("panel.summary"), cls: "lc-heading" });
		this.summaryEl = body.createDiv({ cls: "lc-summary markdown-rendered", attr: { "aria-label": t("panel.summary"), tabindex: "0" } });
		this.transcriptToEnd = followEnd(this.transcriptEl);
		this.summaryToEnd = followEnd(this.summaryEl);

		const session = this.plugin.session;
		this.unsubscribe.push(
			session.subscribe(() => {
				if (session.status === "starting" && this.shown !== "starting") {
					this.typedSince = false;
					this.rebuildTranscript();
				}
				// Which lecture is left out of the waiting list depends on it (see `renderQueue`).
				if (session.status !== this.shown) this.queueDirty = true;
				this.shown = session.status;
				this.render();
				this.appendMarks();
				this.followSummary();
			}),
			// However the recording is stopped (Stop here, the command or its hotkey, a stop on its own,
			// an unload), a note typed into the box and not entered yet goes into the transcript first.
			session.onBeforeStop(() => this.addTypedNote()),
			session.onSegments((segs) => this.appendSegments(segs)),
			session.onSummaryDelta((delta) => this.appendSummary(delta)),
			this.plugin.onServerState(() => this.render()),
		);
		this.refreshCourses();
		this.rebuildTranscript();
		this.render();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		// The panel is closed during a recording: a note left in the box is not lost with it.
		this.addTypedNote();
		for (const u of this.unsubscribe) u();
		this.unsubscribe = [];
		window.clearTimeout(this.noteCheckTimer);
		this.noteCheckTimer = undefined;
		return Promise.resolve();
	}

	/** The note Summarize, Open note and Ask work on: the session's own, else the one for the course and date typed. None without a course. */
	private noteInQuestion(): NoteTarget | undefined {
		const session = this.plugin.session;
		const course = this.courseInput.value.trim();
		const date = this.dateInput.value || toISODate();
		// The session's own (it may have been renamed since, and a recording can have a day of its own: `dateOf`),
		// until another lecture is typed after it.
		const own = session.isLive || !course || !this.typedSince || (date === session.date && course.toLowerCase() === session.course.toLowerCase());
		return (own ? session.target : undefined) ?? (course ? this.plugin.noteTargetFor(course, date) : undefined);
	}

	/** Greys out Summarize, Open note and Ask while their note is not there, and shows Ask only with Local Vault Agent. */
	private syncNoteButtons(): void {
		const session = this.plugin.session;
		const target = this.noteInQuestion();
		this.noteButtonsKey = this.noteButtonsNow();
		const state = noteButtons({
			sessionHasNote: !!session.target,
			course: this.courseInput.value,
			noteExists: !!target && this.plugin.vault.exists(target.path),
			summarizing: session.status === "summarizing",
			agentAvailable: typeof this.plugin.localVaultAgentApi()?.openChatAbout === "function",
		});
		setBlocked(this.summarizeBtn, t("panel.summarize"), state.summarize);
		setBlocked(this.openNoteBtn, t("panel.openNote"), state.openNote);
		setBlocked(this.askBtn, t("panel.ask"), state.ask);
		this.askBtn.toggleClass("is-hidden", !state.askVisible);
	}

	private noteButtonsNow(): string {
		const session = this.plugin.session;
		return [session.status, session.target?.path ?? "", this.courseInput.value, this.dateInput.value].join("\n");
	}

	/** Notes came or went: one look shortly, however many files it was (a sync client brings hundreds). */
	private noteButtonsSoon(): void {
		if (this.noteCheckTimer !== undefined) return;
		this.noteCheckTimer = window.setTimeout(() => {
			this.noteCheckTimer = undefined;
			this.listCourses();
			this.syncNoteButtons();
		}, 200);
	}

	/** The note in question when it exists; otherwise says what is missing and returns null. */
	private existingNote(): NoteTarget | null {
		const target = this.noteInQuestion();
		if (!target) {
			new Notice(t("notice.needCourse"));
			this.courseInput.focus();
			return null;
		}
		if (!this.plugin.vault.exists(target.path)) {
			new Notice(t("notice.noLectureNote", { path: target.path }));
			this.syncNoteButtons();
			return null;
		}
		return target;
	}

	/** The course typed, or "" after asking for one: before a file or a link is chosen, not after. */
	private courseOrAsk(): string {
		const course = this.courseInput.value.trim();
		if (!course) {
			new Notice(t("notice.needCourse"));
			this.courseInput.focus();
		}
		return course;
	}

	/** The battery or the waiting list changed (the plugin says so): the panel shows it. */
	refresh(): void {
		this.queueDirty = true;
		if (this.batteryEl) this.render();
		// The settings may say now that speech goes to a service (or no longer). Only then: the check
		// looks for files, and this is called at every step of the waiting list.
		if (this.setupHint && this.speechUrlSeen !== speechUrl(this.plugin.settings)) void this.checkSetup();
	}

	/** Unfolds the list of waiting lectures and brings it into view ("Show lectures waiting for battery"). */
	showQueue(): void {
		if (!this.queueEl) return;
		this.renderQueue(true);
		if (this.queueEl.hasClass("is-hidden")) return;
		this.queueEl.open = true;
		this.renderQueue(true);
		this.queueEl.scrollIntoView({ block: "nearest" });
		this.queueLineEl.focus();
	}

	/** Pre-fills the course picker (used by commands). */
	setCourse(course: string): void {
		this.courseInput.value = course;
		this.syncNoteButtons();
	}

	/** The names the course box offers. Touched only when they changed: the list may be open. */
	private listCourses(): void {
		const names = this.plugin.courseNames();
		if (Array.from(this.courseList.children, (o) => o.getAttribute("value")).join("\n") === names.join("\n")) return;
		this.courseList.empty();
		for (const name of names) this.courseList.createEl("option", { attr: { value: name } });
	}

	refreshCourses(): void {
		this.listCourses();
		if (!this.courseInput.value && this.plugin.session.course) this.courseInput.value = this.plugin.session.course;
		this.syncMeeting();
		this.syncNoteButtons();
	}

	/** A name already known as a meeting ticks (and locks) the box; otherwise it follows the user's choice. */
	private syncMeeting(): void {
		const known = this.plugin.isMeeting(this.courseInput.value);
		if (known) this.meetingBox.checked = true;
		else if (!this.meetingTouched) this.meetingBox.checked = false;
		this.meetingBox.disabled = known || !this.plugin.session.canRecord;
	}

	/** Records a ticked Meeting box in settings before the note is created. */
	private async applyMeeting(course: string): Promise<void> {
		if (this.meetingBox.checked) await this.plugin.markMeeting(course);
		// The tick was for this name, which is on the list now: the next one starts without.
		this.meetingTouched = false;
	}

	private async startRecording(): Promise<void> {
		const session = this.plugin.session;
		if (!session.canRecord) return;
		const course = this.courseInput.value.trim();
		if (!course) {
			new Notice(t("notice.needCourse"));
			this.courseInput.focus();
			return;
		}
		// The panel may have been open since yesterday.
		if (this.dateTypedOn !== toISODate()) {
			this.dateInput.value = toISODate();
			this.dateTypedOn = "";
		}
		try {
			await this.applyMeeting(course);
			await session.start(course, this.dateInput.value || toISODate());
		} catch (err) {
			new Notice(t("notice.couldNotStart", { reason: reasonOf(err) }), 8000);
		}
	}

	/** Fills in the course and date and starts recording (the class-time prompt's Record button). */
	async recordFor(course: string, date: string): Promise<void> {
		if (!this.plugin.session.canRecord) return;
		if (this.plugin.session.status === "done" || this.plugin.session.status === "error") this.plugin.session.reset();
		this.courseInput.value = course;
		this.dateInput.value = date;
		this.dateTypedOn = toISODate();
		this.meetingTouched = false;
		this.syncMeeting();
		await this.startRecording();
	}

	/**
	 * Clears the last session's text, for a transcription that is started outside the panel (the
	 * recording inbox), right before it starts. The course and date typed here are left as they are:
	 * the panel's status line names the file's course and date while it runs, and Record (pressed
	 * while the file was being read, or the next day) still goes into what the user typed.
	 */
	showFor(): void {
		if (this.plugin.session.isBusy) return;
		if (this.plugin.session.status === "done" || this.plugin.session.status === "error") this.plugin.session.reset();
		this.rebuildTranscript();
	}

	/** "Catch me up": streams a short summary of the last N minutes into the panel. */
	async catchUp(): Promise<void> {
		const session = this.plugin.session;
		if (session.status !== "recording" && session.status !== "paused") {
			new Notice(t("notice.catchUpOnlyLive"));
			return;
		}
		this.catchUpAbort?.abort();
		const abort = new AbortController();
		this.catchUpAbort = abort;
		const minutes = Math.max(1, this.plugin.settings.catchUpMinutes);
		this.catchUpText = "";
		this.catchUpEl.removeClass("is-hidden");
		this.catchUpBody.setText(t("panel.catchUpReading", { minutes }));
		try {
			let streamed = "";
			const text = await session.catchUp(
				minutes,
				(delta) => {
					streamed += delta;
					this.catchUpBody.setText(streamed);
				},
				abort.signal,
			);
			if (abort.signal.aborted) return;
			this.catchUpText = `**Catch-up at ${formatTimestamp(session.recordedSec)}** (last ${minutes} min)\n\n${text}`;
			this.catchUpBody.empty();
			await MarkdownRenderer.render(this.app, text, this.catchUpBody, session.target?.path ?? "", this);
		} catch (err) {
			if (err instanceof Error && err.name === "AbortError") return;
			this.catchUpBody.setText(t("panel.catchUpFailed", { reason: reasonOf(err) }));
		}
	}

	private closeCatchUp(): void {
		this.catchUpAbort?.abort();
		this.catchUpAbort = undefined;
		this.catchUpEl.addClass("is-hidden");
		this.catchUpBody.empty();
		this.catchUpText = "";
	}

	private async addCatchUpToNotes(): Promise<void> {
		const target = this.plugin.session.target;
		if (!target || !this.catchUpText) {
			new Notice(t("notice.nothingToAdd"));
			return;
		}
		await this.plugin.vault.writeSection(target, SECTION_MY_NOTES, this.catchUpText, "append");
		new Notice(t("notice.catchUpAdded"));
		this.closeCatchUp();
	}

	private askAboutLecture(): void {
		const target = this.existingNote();
		if (!target) return;
		this.plugin.askAboutLecture(target.path);
	}

	/** Shows the setup hint while whisper.cpp or its model is missing (and speech is not sent to a server or a service). */
	async checkSetup(): Promise<void> {
		const s = this.plugin.settings;
		this.speechUrlSeen = speechUrl(s);
		const model = findModel(s.whisperModel);
		const here = async (): Promise<boolean> =>
			(await locateWhisperServer(s.whisperBinaryPath, nodeLocateDeps())) !== null && model !== undefined && (await isModelInstalled(this.plugin.modelsDir, model, nodeDownloadDeps()));
		const ok = !!speechUrl(s) || (await here().catch(() => false));
		// Not there yet in a panel that Obsidian has restored but not shown.
		this.setupHint?.toggleClass("is-hidden", ok);
	}

	private showImportMenu(): void {
		const menu = new Menu();
		const add = (icon: string, title: string, run: () => void): void => {
			menu.addItem((item) => item.setIcon(icon).setTitle(title).onClick(run));
		};
		add("file-audio", t("panel.file"), () => this.pickAudioFile());
		add("captions", t("panel.captions"), () => this.pickCaptions());
		add("link", t("panel.url"), () => this.pickUrl());
		menu.addSeparator();
		add("clipboard-paste", t("panel.paste"), () => void this.pasteNotes());
		add("file-input", t("panel.importNote"), () => void this.plugin.importActiveNote());
		const at = this.importBtn.getBoundingClientRect();
		menu.showAtPosition({ x: at.left, y: at.bottom + 4 }, this.importBtn.ownerDocument);
	}

	/** Asks for captions or a transcript (a file or pasted text) and makes the lecture note from it. */
	pickCaptions(): void {
		if (this.plugin.session.isBusy) {
			new Notice(t("notice.sessionBusy"));
			return;
		}
		if (!this.courseOrAsk()) return;
		new CaptionsModal(this.app, (choice) => void this.importCaptions(choice)).open();
	}

	private async importCaptions(choice: CaptionsChoice): Promise<void> {
		const course = this.courseOrAsk();
		if (!course) return;
		if (this.plugin.session.isBusy) {
			new Notice(t("notice.sessionBusy"));
			return;
		}
		this.plugin.session.reset();
		this.rebuildTranscript();
		try {
			await this.applyMeeting(course);
			const target = await this.plugin.importCaptions(course, this.dateShown(), choice.captions.segments, choice.video);
			if (target) noteWritten(this.plugin, t("notice.captionsWritten", { path: target.path }), target.path);
		} catch (err) {
			new Notice(t("notice.captionsFailed", { reason: reasonOf(err) }), 10_000);
		}
	}

	/** Asks for a link to a media file, downloads it and transcribes it like a picked file. */
	pickUrl(): void {
		if (this.plugin.session.isBusy) {
			new Notice(t("notice.sessionBusy"));
			return;
		}
		// The course is asked for before the link, not after it.
		if (!this.courseOrAsk()) return;
		new UrlModal(this.app, (url) => void this.transcribeUrl(url)).open();
	}

	private async transcribeUrl(url: string): Promise<void> {
		const course = this.courseInput.value.trim();
		if (!course) {
			new Notice(t("notice.needCourse"));
			this.courseInput.focus();
			return;
		}
		if (isVideoPage(url)) {
			new CaptionsModal(this.app, (choice) => void this.importCaptions(choice), url).open();
			return;
		}
		const notice = new Notice("…", 0);
		try {
			// Counted as recording for the API's activity() from the download on, not only once the session transcribes.
			await this.plugin.fileReads.during(async () => {
				const media = await this.plugin.downloadMedia(url, (m) => notice.setMessage(m));
				notice.setMessage(t("notice.decoding", { name: media.name }));
				await this.applyMeeting(course);
				const pcm = await decodeAudioFile(media.bytes);
				notice.hide();
				this.rebuildTranscript();
				const target = await this.plugin.session.transcribeAudio(course, this.dateShown(), pcm, media);
				if (target) noteWritten(this.plugin, t("notice.noteWritten", { path: target.path }), target.path);
			});
		} catch (err) {
			notice.hide();
			this.plugin.sayEnded(err as Error, t("notice.linkFailed", { reason: reasonOf(err) }));
		}
	}

	/** Opens the OS file picker for an existing recording (used by the panel button and the command). */
	pickAudioFile(): void {
		if (this.plugin.session.isBusy) {
			new Notice(t("notice.sessionBusy"));
			return;
		}
		// The course is asked for before the file picker opens, not after a file was picked.
		if (!this.courseOrAsk()) return;
		this.fileInput.value = "";
		this.fileInput.click();
	}

	private async transcribeChosenFile(): Promise<void> {
		const file = this.fileInput.files?.[0];
		if (!file) return;
		const course = this.courseInput.value.trim();
		if (!course) {
			new Notice(t("notice.needCourse"));
			this.courseInput.focus();
			return;
		}
		if (isCaptionFile(file.name)) {
			const captions = parseCaptions(await file.text());
			if (captions) await this.importCaptions({ captions, video: "" });
			else new Notice(t("captions.none"), 8000);
			return;
		}
		this.rebuildTranscript();
		const notice = new Notice(t("notice.decoding", { name: file.name }), 0);
		try {
			// Counted as recording for the API's activity() from reading the file on, not only once the session transcribes.
			await this.plugin.fileReads.during(async () => {
				await this.applyMeeting(course);
				const bytes = await file.arrayBuffer();
				const pcm = await decodeAudioFile(bytes);
				notice.hide();
				const date = this.dateOf(file);
				const again = await this.sameRecording(course, date, file);
				if (again && !(await new ConfirmModal(this.app, t("again.title"), t("again.text", { name: file.name }), t("again.replace")).ask())) return;
				const target = await this.plugin.session.transcribeAudio(course, date, pcm, { name: file.name, bytes, ...(again ? { again } : {}) });
				if (target) noteWritten(this.plugin, t("notice.noteWritten", { path: target.path }), target.path);
			});
		} catch (err) {
			notice.hide();
			this.plugin.sayEnded(err as Error, t("notice.fileFailed", { name: file.name, reason: reasonOf(err) }));
		}
	}

	/** The recording in the lecture's transcript that this file is (by its name and size), or null. */
	private async sameRecording(course: string, date: string, file: File): Promise<{ link: string; path: string } | null> {
		const target = this.plugin.noteTargetFor(course, date);
		for (const { audio: link } of recordingParts((await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "")) {
			const dest = link === null ? null : this.app.metadataCache.getFirstLinkpathDest(link, target.path);
			if (link !== null && dest?.name === file.name && dest.stat.size === file.size) return { link, path: dest.path };
		}
		return null;
	}

	/**
	 * The lecture date for a chosen recording: the panel's, unless that is today's and the recorder has
	 * written another day into the file's name (then that one, as in the recording inbox). The panel
	 * keeps its date: it is the next recording's, and the status line names the file's.
	 */
	private dateOf(file: File): string {
		const shown = this.dateShown();
		const time = recordingTime(file.name, file.lastModified, undefined, dayFirst());
		return shown === toISODate() && time.kind !== "end" ? toISODate(time.at) : shown;
	}

	/** The date in the panel, for something that is imported: today where nobody typed another day (the panel may have been open since yesterday). */
	private dateShown(): string {
		const date = this.dateInput.value;
		return date && this.dateTypedOn && date !== this.dateTypedOn ? date : toISODate();
	}

	/** Paste box for notes that exist only as text (another app, an old file, a chat export). */
	private async pasteNotes(): Promise<void> {
		if (this.plugin.session.isBusy) {
			new Notice(t("notice.sessionBusy"));
			return;
		}
		const text = await new PasteModal(this.app).ask();
		if (!text) return;
		// A transcript with times (YouTube's "Show transcript", a caption file's text) belongs under
		// Transcript, where its times can be cited.
		const captions = this.courseInput.value.trim() ? parseCaptions(text, true) : null;
		if (captions) {
			new Notice(t("notice.pastedTranscript"), 8000);
			await this.importCaptions({ captions, video: "" });
			return;
		}
		await this.plugin.importText(text, {
			sourceName: "pasted notes",
			course: this.courseInput.value.trim(),
			date: this.dateInput.value || toISODate(),
		});
	}

	/** Clears the finished session so the panel is ready for the next class. The note is already written. */
	private newRecording(): void {
		const session = this.plugin.session;
		if (session.isBusy) return;
		session.reset();
		this.courseInput.value = "";
		this.dateInput.value = toISODate();
		this.dateTypedOn = "";
		this.meetingTouched = false;
		this.syncMeeting();
		this.rebuildTranscript();
		this.render();
		this.courseInput.focus();
	}

	private togglePause(): void {
		const session = this.plugin.session;
		if (session.status === "recording") session.pause();
		else if (session.status === "paused") session.resume();
	}

	/** Enter in the note box: the line goes into the transcript at the time it was begun, and the box is empty again. */
	private addTypedNote(): void {
		const text = this.noteInput.value;
		if (!text.trim()) return;
		// Not taken (nothing that can be seen was typed, or the recording has just ended): the box is left as it is.
		if (!this.plugin.typeNote(text, this.noteDraft.take(this.plugin.session.recordedSec))) return;
		this.noteInput.value = "";
	}

	private async stopRecording(): Promise<void> {
		if (this.plugin.session.canStopFile) {
			// Hours of work on a slow laptop: not with a slip of the hand.
			const sure = await new ConfirmModal(this.app, t("stopFile.title"), t("stopFile.text"), t("panel.stopShort")).ask();
			if (!sure || !this.plugin.session.canStopFile) return;
			this.plugin.session.stopFile();
			this.rebuildTranscript();
			return;
		}
		// A note that was typed and not yet entered is kept: `session.stop` asks for it first (`onBeforeStop`).
		try {
			const target = await this.plugin.session.stop();
			if (target) noteWritten(this.plugin, t("notice.lectureWritten", { path: target.path }), target.path);
		} catch (err) {
			this.plugin.sayEnded(err as Error, t("notice.stopFailed", { reason: reasonOf(err) }));
		}
	}

	private async pullSlides(): Promise<void> {
		const course = this.courseInput.value.trim();
		await this.plugin.pullSlidesCommand(this.dateInput.value || toISODate(), course || undefined);
	}

	private async summarize(): Promise<void> {
		const session = this.plugin.session;
		if (session.status === "summarizing") {
			session.cancelSummary();
			return;
		}
		if (session.isLive) {
			new Notice(t("notice.stopFirst"));
			return;
		}
		const target = this.existingNote();
		if (!target) return;
		this.summaryStreaming = "";
		this.summaryEl.empty();
		try {
			await session.summarize(target);
		} catch (err) {
			if (!(err instanceof Error && err.name === "AbortError")) new Notice(t("notice.summaryFailed", { reason: reasonOf(err) }), 8000);
		}
	}

	private async openNote(): Promise<void> {
		const target = this.existingNote();
		if (!target) return;
		await this.plugin.vault.open(target.path);
	}

	private render(): void {
		const session = this.plugin.session;
		const server: ServerState = this.plugin.server.state;
		const live = session.isLive;

		// Also while the last lecture is still being finished: the waiting list does the rest beside the recording.
		this.recordBtn.toggleClass("is-hidden", !session.canRecord);
		this.newBtn.toggleClass("is-hidden", !(session.status === "done" || session.status === "error"));
		this.importBtn.toggleClass("is-hidden", live || session.status === "summarizing");
		// Without a course site there is nothing to pull: the button goes away instead of nagging.
		this.pullBtn.toggleClass("is-hidden", !this.plugin.lms().configured);
		this.pauseBtn.toggleClass("is-hidden", !(session.status === "recording" || session.status === "paused"));
		const capturing = session.status === "recording" || session.status === "paused";
		// The source of a running recording cannot change; a change in the settings tab shows here.
		const source = parseAudioSource(this.plugin.settings.audioSource);
		if (this.sourceSelect.value !== source) this.sourceSelect.value = source;
		this.sourceSelect.disabled = !session.canRecord;
		this.importantBtn.toggleClass("is-hidden", !capturing);
		this.confusingBtn.toggleClass("is-hidden", !capturing);
		this.catchUpBtn.toggleClass("is-hidden", !capturing);
		this.noteInput.toggleClass("is-hidden", !capturing);
		// The recording is over: what was left in the box belongs to no recording time any more.
		if (!capturing && this.noteInput.value) {
			this.noteInput.value = "";
			this.noteDraft.reset();
		}
		this.stopBtn.toggleClass("is-hidden", !capturing && !session.canStopFile);
		this.stopBtn.setAttribute("aria-label", session.canStopFile ? t("stopFile.title") : t("panel.stop"));
		// For minutes or hours, and nothing that has to be watched.
		this.backgroundBtn.toggleClass("is-hidden", !((session.status === "finishing" || session.status === "transcribing") && session.canRecord && session.lagSec > LAGGING_SEC));
		setIcon(this.pauseBtn, session.status === "paused" ? "play" : "pause");
		this.pauseBtn.setAttribute("aria-label", session.status === "paused" ? t("panel.resume") : t("panel.pause"));
		this.courseInput.disabled = !session.canRecord;
		this.dateInput.disabled = !session.canRecord;
		this.syncMeeting();
		// Only when something they depend on changed: this runs many times a second while recording.
		if (this.noteButtonsNow() !== this.noteButtonsKey) this.syncNoteButtons();

		// The pill is about the program that turns speech into text: with a speech service there is none.
		this.serverPill.setText(this.plugin.settings.speechProvider === "api" ? t("server.api") : serverLabel(server));
		this.serverPill.className = `lc-pill lc-pill-${server.status}`;
		this.serverPill.setAttribute("aria-label", server.message ?? server.baseUrl ?? "");

		this.statusText.setText(statusLabel(session.status, session.course, session.date));
		this.levelMeter.value = Math.min(1, session.level * 4);

		const p = session.progress;
		const recorded = Math.max(p.recordedSec, session.recordedSec);
		this.progressBar.value = recorded > 0 ? Math.min(1, p.transcribedSec / recorded) : 0;
		if (session.status === "summarizing" && session.summaryProgress) {
			// A long lecture is summarized in parts: say which part the model is reading.
			this.progressText.setText(session.summaryProgress);
			this.progressBar.toggleClass("lc-lagging", false);
		} else if (recorded > 0 && session.audioOnly && capturing) {
			// Audio only: nothing is behind, the transcript is simply not being written. No "N s
			// behind", and no orange bar, which would read as a fault.
			this.progressText.setText(t("panel.recorded", { time: formatTimestamp(recorded) }));
			this.progressBar.toggleClass("lc-lagging", false);
		} else if (recorded > 0) {
			const lag = Math.max(0, recorded - p.transcribedSec);
			const bits = [t("panel.transcribed", { done: formatTimestamp(p.transcribedSec), total: formatTimestamp(recorded) })];
			const left = session.leftSec;
			if (left !== null) bits.push(left < 60 ? t("panel.lessThanMinute") : t("panel.minutesLeft", { minutes: Math.round(left / 60) }));
			else {
				if (lag >= 1) bits.push(t("panel.behind", { seconds: Math.round(lag) }));
				if (p.queued > 0) bits.push(t("panel.queued", { count: p.queued }));
			}
			this.progressText.setText(bits.join(" · "));
			this.progressBar.toggleClass("lc-lagging", lag > LAGGING_SEC);
		} else {
			this.progressText.setText("");
		}
		const note = this.batteryNote(capturing);
		this.batteryEl.setText(note);
		this.batteryEl.toggleClass("is-hidden", !note);
		this.renderQueue(this.queueDirty);
		this.errorEl.setText(session.error ?? "");
		this.errorEl.toggleClass("is-hidden", !session.error);
	}

	/** What the battery saver, or a computer that does not keep up, has to say right now; "" when nothing. */
	private batteryNote(capturing: boolean): string {
		const session = this.plugin.session;
		if (capturing && session.audioOnly) {
			if (session.audioOnly.reason !== "battery") return t("panel.audioOnlyWhisper");
			const { percent, above } = session.audioOnly;
			// Above the threshold and still held: the hold comes off a little higher (the same sum as
			// in `nextHold`), and "will be written when it is above 50%" at 51% would read as stuck.
			if (percent > above) return t("panel.audioOnlyBatteryRising", { percent, resumeAt: Math.min(100, above + HOLD_RELEASE_MARGIN) });
			return t("panel.audioOnlyBattery", { percent, above });
		}
		if (capturing && session.tooSlow && !speechUrl(this.plugin.settings)) return t("panel.tooSlow", { model: this.plugin.settings.whisperModel });
		if (!capturing && session.autoStopNotice) return session.autoStopNotice;
		// The lectures that wait have their own line (`renderQueue`), also during a recording.
		return "";
	}

	/**
	 * The list of waiting lectures. Nothing is shown for an empty list. The list is read at most
	 * once a second unless `force` (this runs with every audio-level tick of a recording, and the
	 * list is read from local storage). The rows exist only while the list is unfolded. A row's
	 * element is kept for as long as its lecture is on the list (`reconcileRows`) and what it says
	 * is updated in place, so the list stays unfolded and a button that has the keyboard focus
	 * keeps it while a percent ticks and when another lecture is finished or added. When the
	 * focused row's own lecture leaves the list, the focus goes to the line; when the whole list
	 * goes, to the next control of the panel.
	 */
	private renderQueue(force = false): void {
		if (!this.queueEl) return;
		const now = Date.now();
		if (!force && now - this.queueRenderedAt < 1000) return;
		this.queueRenderedAt = now;
		this.queueDirty = false;
		const snapshot = this.plugin.waiting?.snapshot() ?? { rows: [], levels: null };
		// The one that is being finished here is on the list only in case Obsidian is closed meanwhile.
		const session = this.plugin.session;
		const own = session.summaryTarget ?? (["transcribing", "finishing", "matching"].includes(session.status) ? session.target : undefined);
		if (own) snapshot.rows = snapshot.rows.filter((r) => r.path !== own.path || (r.parentHeading ?? "") !== (own.parentHeading ?? ""));
		if (snapshot.rows.length === 0) {
			if (this.queueEl.hasClass("is-hidden")) return;
			const hadFocus = this.queueEl.contains(this.queueEl.ownerDocument.activeElement);
			this.queueEl.addClass("is-hidden");
			this.queueEl.open = false;
			this.queueRowsEl.empty();
			this.queueBuilt = "";
			this.queueLineEl.setText("");
			this.queueLiveEl.setText("");
			// The list had the focus and is gone: not left on an element that is no longer shown.
			if (hadFocus) this.focusAfterQueue();
			return;
		}
		this.queueEl.removeClass("is-hidden");
		setTextIfChanged(this.queueLineEl, queueLine(snapshot, t));
		// Only when the sentence changes: a ticking percent or minute count is never read out, and
		// neither is a chunk that waits a moment for the live recording.
		setTextIfChanged(this.queueLiveEl, queueLiveText(snapshot, t));
		if (!this.queueEl.open) {
			if (this.queueBuilt) {
				this.queueRowsEl.empty();
				this.queueBuilt = "";
			}
			return;
		}
		const signature = queueSignature(snapshot);
		if (signature !== this.queueBuilt) {
			const list = this.queueRowsEl;
			let lostFocus = false;
			reconcileRows<HTMLElement>(
				{
					rows: () => Array.from(list.children) as HTMLElement[],
					keyOf: (li) => li.getAttribute("data-lecture") ?? "",
					create: (row) => {
						const li = list.createEl("li", { cls: "lc-queue-row", attr: { "data-lecture": rowKey(row) } });
						const open = li.createEl("button", { cls: "lc-queue-open", attr: { type: "button" } });
						open.addEventListener("click", () => this.openWaitingNote(row.path, open.textContent || row.label));
						li.createSpan({ cls: "lc-queue-owed" });
						li.createSpan({ cls: "lc-queue-state" });
						const remove = li.createEl("button", { cls: "lc-queue-remove clickable-icon", attr: { type: "button" } });
						setIcon(remove, "x");
						remove.addEventListener("click", () => this.plugin.waiting?.remove(row));
						return li;
					},
					place: (li, before) => list.insertBefore(li, before),
					remove: (li) => {
						if (li.contains(li.ownerDocument.activeElement)) lostFocus = true;
						li.remove();
					},
				},
				snapshot.rows,
			);
			// The lecture whose row had the focus has left the list: the focus stays with the list.
			if (lostFocus) this.queueLineEl.focus();
			this.queueBuilt = signature;
		}
		const items = Array.from(this.queueRowsEl.children);
		snapshot.rows.forEach((row, index) => {
			const li = items[index];
			if (!li) return;
			const open = li.querySelector<HTMLElement>(".lc-queue-open");
			const owed = li.querySelector<HTMLElement>(".lc-queue-owed");
			const state = li.querySelector<HTMLElement>(".lc-queue-state");
			// A renamed course: the same lecture, the same element, another name.
			if (open) {
				setTextIfChanged(open, row.label);
				const label = t("panel.queueOpenNote", { lecture: row.label });
				if (open.getAttribute("aria-label") !== label) open.setAttribute("aria-label", label);
			}
			const remove = li.querySelector<HTMLElement>(".lc-queue-remove");
			if (remove) {
				const label = t("panel.queueRemove", { lecture: row.label });
				if (remove.getAttribute("aria-label") !== label) remove.setAttribute("aria-label", label);
			}
			if (owed) setTextIfChanged(owed, owedText(row.owed, t));
			if (state) setTextIfChanged(state, stateText(row.state, t));
		});
	}

	/** A click on a waiting lecture's name: its note, or one sentence when the note is not there any more. */
	private openWaitingNote(path: string, lecture: string): void {
		if (this.plugin.vault.file(path)) void this.plugin.vault.open(path);
		else new Notice(t("notice.waitingNoteGone", { lecture }), 8000);
	}

	/** Moves the focus to where Tab would have gone from the list: the first control after it that is shown. */
	private focusAfterQueue(): void {
		const controls = Array.from(this.contentEl.querySelectorAll<HTMLElement>("button, input, select, textarea, summary, a[href], [tabindex]"));
		const next = controls.find(
			(el) => (this.queueEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !this.queueEl.contains(el) && el.tabIndex >= 0 && !el.hasAttribute("disabled") && el.closest(".is-hidden") === null,
		);
		next?.focus();
	}

	private rebuildTranscript(): void {
		this.transcriptEl.empty();
		this.renderedSegments = 0;
		this.renderedMarks = 0;
		this.appendSegments(this.plugin.session.segments);
		this.transcriptToEnd(true);
		this.appendMarks();
		this.summaryEl.empty();
		this.summaryStreaming = "";
		if (this.plugin.session.summary) void this.renderSummary(this.plugin.session.summary);
	}

	private appendSegments(segments: TranscriptSegment[]): void {
		for (const seg of segments) {
			const p = this.transcriptEl.createEl("p", { cls: "lc-segment" });
			p.createSpan({ cls: "lc-ts", text: formatTimestamp(seg.start) });
			p.appendText(` ${seg.text}`);
			this.renderedSegments++;
		}
		if (this.renderedSegments === 0) {
			this.transcriptEl.createEl("p", { cls: "lc-placeholder", text: t("panel.transcriptPlaceholder") });
		} else {
			this.transcriptEl.querySelector(".lc-placeholder")?.remove();
		}
		this.transcriptToEnd();
	}

	/** Shows marks set since the last render as lines in the live transcript. */
	private appendMarks(): void {
		const marks = this.plugin.session.marks;
		if (marks.length < this.renderedMarks) this.renderedMarks = 0;
		for (const m of marks.slice(this.renderedMarks)) {
			const p = this.transcriptEl.createEl("p", { cls: `lc-segment lc-mark lc-mark-${m.kind}` });
			p.createSpan({ cls: "lc-ts", text: formatTimestamp(m.at) });
			p.appendText(` ${MARK_LABELS[m.kind]}${m.text ? ` ${m.text}` : ""}`);
			this.transcriptEl.querySelector(".lc-placeholder")?.remove();
			this.transcriptToEnd();
		}
		this.renderedMarks = marks.length;
	}

	/** Whoever asked for the summary (Stop, this panel, the command): it begins in an empty box and ends rendered. */
	private followSummary(): void {
		const session = this.plugin.session;
		const now = session.status === "summarizing";
		if (now === this.summarizing) return;
		this.summarizing = now;
		this.summaryStreaming = "";
		if (now) this.summaryEl.empty();
		else void this.renderSummary(session.summary);
	}

	private appendSummary(delta: string): void {
		const first = this.summaryStreaming === "";
		this.summaryStreaming += delta;
		this.summaryEl.setText(this.summaryStreaming);
		this.summaryToEnd(first);
	}

	private async renderSummary(markdown: string): Promise<void> {
		this.summaryEl.empty();
		if (!markdown.trim()) return;
		// Into a box of its own: the next summary, or an emptied panel, can come before this one is done.
		await MarkdownRenderer.render(this.app, markdown, this.summaryEl.createDiv(), this.plugin.session.summarized?.path ?? "", this);
	}
}

/**
 * Keeps a box at its end while text is added to it. Whoever scrolls up in it to read stays there until they
 * are back at the end, or until something new begins in the box (`again`). What counts is that they scrolled,
 * not where the box stands: it is also away from its end after it became smaller or was behind another tab.
 */
function followEnd(box: HTMLElement): (again?: boolean) => void {
	let following = true;
	box.addEventListener("scroll", () => (following = box.scrollHeight - box.scrollTop - box.clientHeight < 40));
	return (again = false) => {
		following ||= again;
		if (following) box.scrollTop = box.scrollHeight;
	};
}

/** Sets the text only when it differs, so the page (and a screen reader's live region) is not touched for nothing. */
function setTextIfChanged(el: HTMLElement, text: string): void {
	if (el.textContent !== text) el.setText(text);
}

function iconButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): HTMLButtonElement {
	const btn = parent.createEl("button", { cls: "lc-btn clickable-icon", attr: { "aria-label": label } });
	setIcon(btn, icon);
	btn.addEventListener("click", onClick);
	return btn;
}

/** A button that says what it does; `hint` is its longer description. */
function labelButton(parent: HTMLElement, icon: string, text: string, hint: string, onClick: (e: MouseEvent) => void): HTMLButtonElement {
	const btn = parent.createEl("button", { cls: "lc-btn lc-btn-label", attr: { "aria-label": hint } });
	setIcon(btn.createSpan({ cls: "lc-btn-icon", attr: { "aria-hidden": "true" } }), icon);
	btn.createSpan({ text });
	btn.addEventListener("click", onClick);
	return btn;
}

/**
 * Greys a button out without hiding it, so the toolbar keeps its shape, and says why in its
 * tooltip. It is marked `aria-disabled` and not `disabled`: it can still be reached and hovered,
 * so the reason can be read, and a click says the reason instead of doing nothing.
 */
function setBlocked(btn: HTMLButtonElement, label: string, block: NoteBlock): void {
	const blocked = block !== "none";
	btn.toggleClass("is-disabled", blocked);
	if (blocked) btn.setAttribute("aria-disabled", "true");
	else btn.removeAttribute("aria-disabled");
	btn.setAttribute("aria-label", block === "no-course" ? t("panel.needsCourse", { action: label }) : block === "no-note" ? t("panel.needsNote", { action: label }) : label);
}

function serverLabel(s: ServerState): string {
	switch (s.status) {
		case "ready":
			return t("server.ready");
		case "starting":
			return t("server.starting");
		case "remote":
			return t("server.remote");
		case "error":
			return t("server.error");
		default:
			return t("server.stopped");
	}
}

const STATUS_KEYS = { starting: "status.starting", recording: "status.recording", paused: "status.paused", transcribing: "status.transcribing", finishing: "status.finishing", matching: "status.matching", summarizing: "status.summarizing", done: "status.done", error: "status.error" } as const;

function statusLabel(status: string, course: string, date: string): string {
	const key = STATUS_KEYS[status as keyof typeof STATUS_KEYS];
	if (!key) return t("status.ready");
	return `${t(key)}${course ? ` · ${course} ${date}` : ""}`;
}

class PasteModal extends Modal {
	private resolve?: (text: string | null) => void;

	constructor(app: App) {
		super(app);
	}

	ask(): Promise<string | null> {
		this.open();
		return new Promise((resolve) => {
			this.resolve = resolve;
		});
	}

	onOpen(): void {
		this.modalEl.addClass("lc-paste-modal");
		this.titleEl.setText(t("paste.title"));
		this.contentEl.createEl("p", {
			cls: "lc-picker-hint",
			text: t("paste.hint"),
		});
		const area = this.contentEl.createEl("textarea", { cls: "lc-paste-area", attr: { placeholder: t("paste.placeholder"), spellcheck: "false" } });
		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const ok = buttons.createEl("button", { text: t("paste.continue"), cls: "mod-cta" });
		ok.addEventListener("click", () => {
			if (!area.value.trim()) {
				new Notice(t("paste.empty"));
				return;
			}
			this.finish(area.value);
		});
		buttons.createEl("button", { text: t("paste.cancel") }).addEventListener("click", () => this.finish(null));
		window.setTimeout(() => area.focus(), 0);
	}

	onClose(): void {
		this.resolve?.(null);
		this.resolve = undefined;
		this.contentEl.empty();
	}

	private finish(text: string | null): void {
		this.resolve?.(text);
		this.resolve = undefined;
		this.close();
	}
}

class UrlModal extends Modal {
	constructor(
		app: App,
		private onUrl: (url: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(t("cmd.transcribeUrl"));
		this.contentEl.createEl("p", {
			cls: "lc-picker-hint",
			text: t("url.hint"),
		});
		const input = this.contentEl.createEl("input", { type: "url", cls: "lc-url-input", attr: { placeholder: t("url.placeholder"), "aria-label": t("url.label"), spellcheck: "false" } });
		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const go = () => {
			const url = input.value.trim();
			if (!url) return;
			this.close();
			this.onUrl(url);
		};
		buttons.createEl("button", { text: t("url.go"), cls: "mod-cta" }).addEventListener("click", go);
		buttons.createEl("button", { text: t("url.cancel") }).addEventListener("click", () => this.close());
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") go();
		});
		window.setTimeout(() => input.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
