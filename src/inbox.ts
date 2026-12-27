// The recording inbox in Obsidian: a vault folder where phone recordings arrive. This file is
// the thin part: vault events and a timer feed core/inbox, which says when a file is complete and
// may be offered; the notice and the list ask; "Transcribe" runs the same file transcription as
// the panel's audio-file button and then moves the recording next to the lecture note. Nothing is
// transcribed without a click, and there is no queue: one recording at a time, when nothing else
// is running.

import { type App, getLinkpath, Modal, normalizePath, TFile, TFolder } from "obsidian";
import { LcNotice as Notice, logError, noteWritten } from "./report-modal";
import { describeOffer, embeddedInTranscript, inboxFolder, inboxRecordingName, InboxTracker, isInboxAudio, parseDeclined, parseInboxRun, POLL_MS, priorForRun, STABLE_MS, type InboxFile, type InboxOffer, type InboxRun } from "./core/inbox";
import { parseWeeklySchedule } from "./core/schedule";
import { decodeAudioFile } from "./recorder";
import { dateLocale, reasonOf, t } from "./i18n";
import type LectureCompanionPlugin from "./main";

/** The "Not now" answers; local to this device and vault like the plugin's other lists, outside data.json. */
const DECLINED_KEY = "lecture-companion-inbox-not-now";
/** The transcription from the inbox that has begun and not ended well (core/inbox `InboxRun`), kept beside it. */
const RUN_KEY = "lecture-companion-inbox-run";
/** The files that are in the inbox at start-up are looked at this long after the layout is ready. */
const STARTUP_DELAY_MS = 8_000;
/** How long the length of a recording is waited for before the notice is shown without it. */
const LENGTH_TIMEOUT_MS = 5_000;

function asInboxFile(file: TFile): InboxFile {
	return { path: file.path, size: file.stat.size, mtime: file.stat.mtime };
}

function fileName(path: string): string {
	return path.split("/").pop() ?? path;
}

function button(parent: HTMLElement, text: string, primary: boolean, onClick: () => void): HTMLButtonElement {
	const el = parent.createEl("button", { text, cls: primary ? "mod-cta" : "" });
	el.addEventListener("click", onClick);
	return el;
}

export class RecordingInbox {
	private tracker: InboxTracker;
	/** A recording from the inbox is being read or transcribed. */
	private working = false;

	/** A recording from the inbox is being read or transcribed: the API's `activity().recording` (0.8.0). */
	get reading(): boolean {
		return this.working;
	}

	private setWorking(working: boolean): void {
		if (this.working === working) return;
		this.working = working;
		this.plugin.activityChanged();
	}
	private notices = new Set<Notice>();
	/** The folder that was looked through last (at start-up, or since it was set); null before the first look. */
	private looked: string | null = null;
	/** The folder in the setting, and since when: it is typed letter by letter. */
	private typed = { folder: "", since: 0 };

	/** The folder that was looked through is another one now: what is in the new one is offered as at start-up. */
	private followSetting(): void {
		const folder = inboxFolder(this.plugin.settings.recordingInboxFolder);
		if (folder !== this.typed.folder) this.typed = { folder, since: Date.now() };
		if (this.looked === null || folder === this.looked || Date.now() - this.typed.since < STABLE_MS) return;
		this.looked = folder;
		this.tracker.scan();
		if (folder && this.tracker.waiting().length === 0 && !(this.plugin.app.vault.getAbstractFileByPath(folder) instanceof TFolder)) new Notice(t("inbox.noFolder", { folder }), 12_000);
	}

	constructor(private plugin: LectureCompanionPlugin) {
		const app = plugin.app;
		this.tracker = new InboxTracker({
			now: () => Date.now(),
			folder: () => plugin.settings.recordingInboxFolder,
			files: () => this.files(),
			// From the disk, not from the vault's index, which can lag behind a file that is being copied.
			stat: async (path) => {
				const stat = await app.vault.adapter.stat(normalizePath(path));
				return stat ? { size: stat.size, mtime: stat.mtime } : null;
			},
			busy: () => this.busy(),
			declined: {
				read: () => parseDeclined(app.loadLocalStorage(DECLINED_KEY) as unknown),
				write: (list) => app.saveLocalStorage(DECLINED_KEY, list.length > 0 ? list : null),
			},
			offer: (files, startup) => this.offer(files, startup),
			inUse: (path) => this.lectureRecording(path),
		});
	}

	/**
	 * A lecture's recording already, so never offered (an inbox folder set to one that holds the
	 * course folders would otherwise offer every recording again): the session's own file (a live
	 * recording's audio, the copy of a file it transcribes), or a file a note embeds in its
	 * Transcript section, where the plugin puts a lecture's recording.
	 */
	private lectureRecording(path: string): boolean {
		return this.plugin.session.audioPath === path || this.noteOf(path) !== null;
	}

	/** The note that a copy of this recording (same size, same type) was transcribed into already, or "". */
	alreadyIn(file: InboxFile): string {
		const type = file.path.split(".").pop()?.toLowerCase();
		const copies = this.plugin.app.vault.getFiles().filter((f) => f.stat.size === file.size && f.path !== file.path && f.extension.toLowerCase() === type);
		return copies.map((f) => this.noteOf(f.path)).find((note) => note !== null) ?? "";
	}

	/** The note that embeds the file in its Transcript section. */
	private noteOf(path: string): string | null {
		const cache = this.plugin.app.metadataCache;
		for (const [source, links] of Object.entries(cache.resolvedLinks)) {
			if (!links[path]) continue;
			const meta = cache.getCache(source);
			const lines = (meta?.embeds ?? []).filter((e) => cache.getFirstLinkpathDest(getLinkpath(e.link), source)?.path === path).map((e) => e.position.start.line);
			if (embeddedInTranscript(lines, (meta?.headings ?? []).map((h) => ({ line: h.position.start.line, heading: h.heading })))) return source;
		}
		return null;
	}

	/** The run that was cut off, if any (see core/inbox `InboxRun`). */
	private cutOffRun(): InboxRun | null {
		return parseInboxRun(this.plugin.app.loadLocalStorage(RUN_KEY) as unknown);
	}

	/** Whether a transcription of this inbox file began and was cut off (said in the notice and the list). */
	wasCutOff(path: string): boolean {
		return this.cutOffRun()?.path === path;
	}

	private keepRun(run: InboxRun | null): void {
		this.plugin.app.saveLocalStorage(RUN_KEY, run);
	}

	/** Nothing of a run of this file is left to be run again: it has its place, or it is gone. */
	private forgetRun(path: string): void {
		if (this.cutOffRun()?.path === path) this.keepRun(null);
	}

	register(): void {
		const plugin = this.plugin;
		const { vault, workspace } = plugin.app;
		plugin.addCommand({ id: "look-at-recording-inbox", name: t("cmd.lookInbox"), callback: () => this.look() });
		workspace.onLayoutReady(() => {
			// Only from here on: while the vault loads, it reports every file it finds as created.
			const seen = (file: unknown): void => {
				if (file instanceof TFile) this.tracker.saw(file.path, file.stat.size);
			};
			plugin.registerEvent(vault.on("create", seen));
			plugin.registerEvent(vault.on("modify", seen));
			plugin.registerEvent(
				vault.on("rename", (file, oldPath) => {
					if (file instanceof TFile) this.tracker.renamed(oldPath, file.path, file.stat.size);
				}),
			);
			plugin.registerEvent(
				vault.on("delete", (file) => {
					this.tracker.gone(file.path);
					// A cut-off run of a file that is gone has nothing left to be run again.
					if (this.cutOffRun()?.path === file.path) this.keepRun(null);
				}),
			);
			const first = window.setTimeout(() => {
				this.looked = inboxFolder(plugin.settings.recordingInboxFolder);
				this.tracker.scan();
			}, STARTUP_DELAY_MS);
			plugin.register(() => window.clearTimeout(first));
		});
		plugin.registerInterval(
			window.setInterval(() => {
				this.followSetting();
				void this.tracker.tick().catch((err: Error) => logError(`Recording inbox: ${err.message}`));
			}, POLL_MS),
		);
		plugin.register(() => {
			for (const notice of this.notices) notice.hide();
			this.notices.clear();
		});
	}

	/**
	 * Something the user started is running, the inbox's own transcription included: what the
	 * waiting list gives way to as the user's own work (a recording, a file transcription, a
	 * summary, "Transcribe the missing parts", a request to the chat model, a cut-off recording
	 * not dealt with yet; see core/waiting-gates `userWork`). Nothing is offered or started then.
	 */
	private busy(): boolean {
		return this.working || this.plugin.userWorkRunning();
	}

	/** The files under the inbox folder (every file of the vault when the folder is not found under the name as typed). */
	private files(): InboxFile[] {
		const { vault } = this.plugin.app;
		const folder = inboxFolder(this.plugin.settings.recordingInboxFolder);
		if (!folder) return [];
		const root = vault.getAbstractFileByPath(folder);
		if (!(root instanceof TFolder)) return vault.getFiles().map(asInboxFile);
		const out: InboxFile[] = [];
		const walk = (dir: TFolder): void => {
			for (const child of dir.children) {
				if (child instanceof TFile) out.push(asInboxFile(child));
				else if (child instanceof TFolder) walk(child);
			}
		};
		walk(root);
		return out;
	}

	private show(message: DocumentFragment): Notice {
		const notice = new Notice(message, 0);
		this.notices.add(notice);
		return notice;
	}

	private close(notice: Notice | undefined): void {
		if (!notice) return;
		notice.hide();
		this.notices.delete(notice);
	}

	/** One file that arrived is asked about; several, or what was there at start-up, get one notice with the count. */
	private offer(files: InboxFile[], startup: boolean): void {
		const only = files.length === 1 ? files[0] : undefined;
		if (only && !startup) {
			void this.ask(only);
			return;
		}
		let notice: Notice | undefined;
		const frag = createFragment();
		frag.createDiv({ text: files.length === 1 ? t("inbox.countOne") : t("inbox.countMany", { count: files.length }) });
		const row = frag.createDiv({ cls: "lc-inbox-buttons" });
		button(row, t("inbox.look"), true, () => {
			this.close(notice);
			this.look();
		});
		button(row, t("inbox.notNow"), false, () => {
			this.close(notice);
			this.tracker.decline(files);
		});
		notice = this.show(frag);
	}

	/** "Recording from Mon 10:02, 51 min. Machine Learning? [Transcribe] [Other course…] [Not now]" */
	private async ask(file: InboxFile): Promise<void> {
		const offer = await this.describe(file, true);
		if (!offer) return;
		let notice: Notice | undefined;
		const frag = createFragment();
		const course = offer.course;
		frag.createDiv({ text: course ? t("inbox.offer", { when: offer.when, course }) : t("inbox.offerAsk", { when: offer.when }) });
		frag.createDiv({ cls: "lc-inbox-file", text: fileName(file.path) });
		// Offered again after Obsidian was closed (or crashed) during its transcription.
		if (this.wasCutOff(file.path)) frag.createDiv({ cls: "lc-inbox-file", text: t("inbox.cutOff") });
		// Copied from the phone a second time: Transcribe would add the lecture to its note once more.
		const already = this.alreadyIn(file);
		if (already) frag.createDiv({ cls: "lc-inbox-file", text: t("inbox.already", { note: already }) });
		const row = frag.createDiv({ cls: "lc-inbox-buttons" });
		if (course) {
			button(row, t("inbox.transcribe"), true, () => {
				this.close(notice);
				void this.transcribe(offer, course, offer.date);
			});
		}
		button(row, course ? t("inbox.other") : t("inbox.choose"), !course, () => {
			this.close(notice);
			this.choose(offer);
		});
		button(row, t("inbox.notNow"), false, () => {
			this.close(notice);
			this.tracker.decline([offer.file]);
		});
		notice = this.show(frag);
	}

	/** What the notice says about a file: when, how long, which course. Null when the file is gone. */
	async describe(file: InboxFile, withLength: boolean): Promise<InboxOffer | null> {
		const current = this.plugin.vault.file(file.path);
		if (!current) return null;
		const length = withLength ? await this.lengthOf(current) : undefined;
		return describeOffer(asInboxFile(current), parseWeeklySchedule(this.plugin.settings.classSchedule).classes, length, new Date(), t, dateLocale());
	}

	/**
	 * The length of a recording in seconds, read from the file's header by an audio element that is
	 * never played or shown; undefined when the header does not say or does not come in time. The
	 * file is not decoded for this.
	 */
	private lengthOf(file: TFile): Promise<number | undefined> {
		return new Promise((resolve) => {
			const audio = createEl("audio");
			let done = false;
			const finish = (seconds: number | undefined): void => {
				if (done) return;
				done = true;
				window.clearTimeout(timer);
				// Let go of the file, so that it can be moved afterwards.
				audio.removeAttribute("src");
				audio.load();
				resolve(seconds);
			};
			const timer = window.setTimeout(() => finish(undefined), LENGTH_TIMEOUT_MS);
			audio.preload = "metadata";
			audio.addEventListener("loadedmetadata", () => finish(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : undefined));
			audio.addEventListener("error", () => finish(undefined));
			audio.src = this.plugin.app.vault.getResourcePath(file);
		});
	}

	/** "Other course…": the course and the lecture date, then the same as Transcribe. */
	choose(offer: InboxOffer): void {
		new CourseModal(this.plugin, offer, (course, date) => void this.transcribe(offer, course, date)).open();
	}

	/**
	 * Transcribes a recording from the inbox into the course's lecture note for `date`, on the same
	 * path as the panel's audio-file button, then moves the file into the course's attachment
	 * folder as the lecture's recording. While something else is running it only says so; the file
	 * is offered again when that has ended.
	 */
	async transcribe(offer: InboxOffer, course: string, date: string): Promise<void> {
		const plugin = this.plugin;
		if (plugin.isUnloaded) return;
		const file = plugin.vault.file(offer.file.path);
		if (!file) return;
		const name = file.name;
		if (this.busy()) {
			new Notice(t("inbox.busy", { name }), 10_000);
			this.tracker.later(asInboxFile(file));
			return;
		}
		this.setWorking(true);
		const reading = new Notice(t("inbox.reading", { name }), 0);
		let ended = false;
		let begun = false;
		try {
			// A notice stays until it is closed, and a list is drawn once: the file may have grown since
			// it was offered (a sync tool that went on after a pause). Then it is not read half-written.
			if (await this.stillArriving(offer, name)) {
				reading.hide();
				return;
			}
			const view = await plugin.activateView();
			// The file's own bytes are held only until they are decoded: afterwards the file is moved,
			// not written again from memory.
			const pcm = await decodeAudioFile(await plugin.app.vault.readBinary(file));
			reading.hide();
			// Unloaded meanwhile (turned off, or updated): nothing is started by a plugin that is gone.
			if (plugin.isUnloaded) return;
			// The user started something of their own while the file was read (Record, a summary, a gap
			// fill by hand): that goes first. Nothing is transcribed, and the file is offered again when
			// it has ended, as after a click in such a moment.
			if (plugin.userWorkRunning()) {
				new Notice(t("inbox.busy", { name }), 10_000);
				this.tracker.later(asInboxFile(file));
				return;
			}
			// And grown while it was read: what was decoded is not the whole recording.
			if (await this.stillArriving(offer, name)) return;
			// Only now, when it runs: the panel shows this transcription. The course and date typed there stay.
			view?.showFor();
			const from = file.path;
			let notMoved = "";
			let changed = false;
			let gone = false;
			let resumed = false;
			begun = true;
			const target = await plugin.session.transcribeAudio(course, date, pcm, {
				name: inboxRecordingName(course, date, offer.stamp, name),
				prior: (current, note) => {
					const start = priorForRun(this.cutOffRun(), from, note, current);
					resumed = start.resumed;
					// Kept until this run has ended well: a crash leaves part of its transcript in the note.
					this.keepRun({ path: from, note: note.path, ...(note.parentHeading ? { heading: note.parentHeading } : {}), prior: start.prior });
					return start.prior;
				},
				moveTo: async (path) => {
					const moved = asInboxFile(file);
					// Grown while it was transcribed: it is not moved while it may still be written, and not
					// embedded (the transcript is of part of it). It is offered again once it is complete,
					// and that run writes its transcript in place of this one.
					const change = await this.tracker.changedSince(offer.file);
					if (change === "arriving") {
						changed = true;
						return null;
					}
					// Deleted, or moved out of the inbox, while it was transcribed: there is nothing to move,
					// to embed, or to run again.
					if (change === "gone") {
						gone = true;
						this.forgetRun(from);
						return null;
					}
					try {
						// An attachment folder inside the inbox: the moved file is not a new arrival.
						if (isInboxAudio(path, plugin.settings.recordingInboxFolder)) this.tracker.decline([{ ...moved, path }]);
						await plugin.app.vault.rename(file, path);
						// In its place now, and never offered again: a crash in the summary that follows does
						// not make a later inbox file of the same name look like this run cut off.
						this.forgetRun(from);
						return path;
					} catch (err) {
						// The transcript is not lost over this: the note embeds the file where it is.
						this.forgetRun(from);
						if (!plugin.vault.file(from)) {
							gone = true;
							return null;
						}
						notMoved = reasonOf(err) || "unknown reason";
						this.tracker.decline([moved]);
						return from;
					}
				},
			});
			// Ended well, or stopped by hand: nothing of this run is left to be replaced (unless the file is to come again).
			if (!changed) this.forgetRun(from);
			if (target && resumed) new Notice(t("inbox.resumed", { name }), 12_000);
			if (target && changed) new Notice(t("inbox.doneChanged", { path: target.path, name }), 12_000);
			else if (target && gone) new Notice(t("inbox.doneGone", { path: target.path, name }), 12_000);
			else if (target && notMoved) new Notice(t("inbox.doneNotMoved", { path: target.path, reason: notMoved }), 12_000);
			else if (target) noteWritten(plugin, t("inbox.done", { path: target.path, recording: plugin.session.audioPath ?? file.path }), target.path);
			ended = target !== undefined;
		} catch (err) {
			reading.hide();
			const failed = t("inbox.failed", { name, reason: `${reasonOf(err).replace(/[.!?\s]+$/, "")}.` });
			// Only its summary is missing: the note is written and the recording is in its place, as after a file from the panel.
			ended = begun && plugin.session.onlySummaryMissing;
			if (ended) plugin.sayEnded(err as Error, failed);
			else new Notice(failed, 12_000);
		} finally {
			this.setWorking(false);
		}
		if (ended && !plugin.isUnloaded) this.offerRest();
	}

	/** One of several recordings is done: the others are asked about again, unless a question about them is still there. */
	private offerRest(): void {
		const open = [...this.notices].some((n) => n.messageEl.isConnected);
		// By the next tick, which asks only when nothing is running: Record may have ended this one.
		for (const file of open ? [] : this.tracker.unanswered()) this.tracker.later(file);
	}

	/** Whether the offered file is still arriving (or gone): then it is not read now, and a file that grows is offered again later. */
	private async stillArriving(offer: InboxOffer, name: string): Promise<boolean> {
		const change = await this.tracker.changedSince(offer.file);
		if (change === "arriving") new Notice(t("inbox.stillArriving", { name }), 10_000);
		if (change === "gone") {
			new Notice(t("inbox.gone", { name }), 10_000);
			this.forgetRun(offer.file.path);
		}
		return change !== null;
	}

	/** "Look at the recording inbox": what is there, each with its offer; files answered with "Not now" too. */
	look(): void {
		const folder = inboxFolder(this.plugin.settings.recordingInboxFolder);
		if (!folder) {
			new Notice(t("inbox.off"), 8000);
			return;
		}
		const files = this.tracker.waiting();
		if (files.length === 0) {
			new Notice(this.plugin.app.vault.getAbstractFileByPath(folder) instanceof TFolder ? t("inbox.empty") : t("inbox.noFolder", { folder }), 8000);
			return;
		}
		new InboxModal(this.plugin.app, this, folder, files, (path) => this.tracker.isArriving(path)).open();
	}
}

/** The list behind "Look at the recording inbox". */
class InboxModal extends Modal {
	private closed = false;

	constructor(
		app: App,
		private inbox: RecordingInbox,
		private folder: string,
		private files: InboxFile[],
		private arriving: (path: string) => boolean,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(t("inbox.title"));
		this.contentEl.createEl("p", { cls: "setting-item-description", text: t("inbox.intro", { folder: this.folder }) });
		const list = this.contentEl.createDiv({ cls: "lc-inbox-list" });
		for (const file of this.files) void this.row(list.createDiv({ cls: "lc-inbox-row" }), file);
		this.contentEl.createDiv({ cls: "modal-button-container" }).createEl("button", { text: t("panel.close") }).addEventListener("click", () => this.close());
	}

	/** One recording: first without its length (at once), then with it when the file's header has been read. */
	private async row(el: HTMLElement, file: InboxFile): Promise<void> {
		const draw = (offer: InboxOffer | null): void => {
			el.empty();
			const text = el.createDiv({ cls: "lc-inbox-text" });
			const name = file.path.slice(this.folder.length + 1);
			if (!offer || this.arriving(file.path)) {
				text.createDiv({ text: name });
				text.createDiv({ cls: "lc-inbox-file", text: t("inbox.arriving") });
				return;
			}
			const course = offer.course;
			text.createDiv({ text: course ? t("inbox.offer", { when: offer.when, course }) : t("inbox.offerAsk", { when: offer.when }) });
			text.createDiv({ cls: "lc-inbox-file", text: name });
			if (this.inbox.wasCutOff(file.path)) text.createDiv({ cls: "lc-inbox-file", text: t("inbox.cutOff") });
			const already = this.inbox.alreadyIn(file);
			if (already) text.createDiv({ cls: "lc-inbox-file", text: t("inbox.already", { note: already }) });
			const buttons = el.createDiv({ cls: "lc-inbox-buttons" });
			if (course) {
				button(buttons, t("inbox.transcribe"), true, () => {
					this.close();
					void this.inbox.transcribe(offer, course, offer.date);
				});
			}
			button(buttons, course ? t("inbox.other") : t("inbox.choose"), !course, () => {
				this.close();
				this.inbox.choose(offer);
			});
		};
		draw(await this.inbox.describe(file, false));
		if (this.arriving(file.path)) return;
		const full = await this.inbox.describe(file, true);
		if (!this.closed && full) draw(full);
	}

	onClose(): void {
		this.closed = true;
		this.contentEl.empty();
	}
}

/** Asks which course (and which lecture date) a recording belongs to. */
class CourseModal extends Modal {
	constructor(
		private plugin: LectureCompanionPlugin,
		private offer: InboxOffer,
		private onChoose: (course: string, date: string) => void,
	) {
		super(plugin.app);
	}

	onOpen(): void {
		this.titleEl.setText(t("inbox.chooseTitle"));
		this.contentEl.createEl("p", { cls: "setting-item-description", text: `${fileName(this.offer.file.path)} (${this.offer.when})` });
		const form = this.contentEl.createDiv({ cls: "lc-import-form" });
		form.createEl("label", { text: t("inbox.course") });
		const course = form.createEl("input", { attr: { list: "lc-inbox-courses", placeholder: t("panel.coursePlaceholder"), spellcheck: "false" } });
		const list = form.createEl("datalist", { attr: { id: "lc-inbox-courses" } });
		for (const name of this.plugin.courseNames()) list.createEl("option", { attr: { value: name } });
		course.value = this.offer.course ?? "";
		form.createEl("label", { text: t("inbox.date") });
		const date = form.createEl("input", { type: "date" });
		date.value = this.offer.date;
		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const submit = (): void => {
			const name = course.value.trim();
			if (!name) {
				new Notice(t("inbox.needCourse"));
				course.focus();
				return;
			}
			this.close();
			this.onChoose(name, date.value || this.offer.date);
		};
		button(buttons, t("inbox.transcribe"), true, submit);
		course.addEventListener("keydown", (e) => {
			if (e.key === "Enter") submit();
		});
		button(buttons, t("inbox.cancel"), false, () => this.close());
		window.setTimeout(() => course.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
