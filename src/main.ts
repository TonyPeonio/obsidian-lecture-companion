import { FileSystemAdapter, loadPdfJs, Modal, normalizePath, Platform, Plugin, requestUrl, TFile, TFolder, type App, type Editor, type HeadingCache, type TAbstractFile, type WorkspaceLeaf } from "obsidian";
import { LcNotice as Notice, logError, noteWritten } from "./report-modal";
import { describePull, pullSlides } from "./canvas-pull";
import { conventionsBlock, upsertConventions } from "./core/agent-bridge";
import { CanvasClient, resolveCourse, type CanvasCourse } from "./core/canvas";
import type { HttpRequest } from "./core/http";
import { alignTranscriptToSlides } from "./core/align";
import { extractSlideText } from "./core/extract";
import type { PdfJsLike } from "./core/extract/pdf";
import { addDeckText, decksWithoutText, usableDeckText } from "./core/own-slides";
import { buildReviewNote, buildReviewOverviewMessages, lecturesInRange, reviewNotePath } from "./core/review";
import { addDeadlines, deadlineBullets, lectureLinkTarget, type DeadlineSource } from "./core/deadlines";
import { buildVocabulary, definedTerms, extraVocabulary, requestPrompt } from "./core/vocab";
import { stripThinkTags } from "./core/summarize";
import { LectureIndex, createApi, lectureDay, type LectureCompanionApi } from "./api";
import { ClassReminders } from "./reminders";
import { TimestampLinks } from "./timestamps";
import { RecordingInbox } from "./inbox";
import type { MarkKind } from "./core/transcript";
import type { TranscriptSegment } from "./core/audio/pipeline";
import { recordingTimeInsert } from "./core/typed-note";
import { addLectureLink, addTodos, courseNotePath, courseProperty, planCourseLinkRepairs, formatTimestamp, renamedAttachment, sectionBody, ensureTodoSection, retargetLinks, extractTodos, takeOwnTodos, replaceAttachmentRefs, renameAttachmentRefs, refersToAttachment, SECTION_MY_NOTES, dateHeading, detectDate, lectureNotePath, migrateCourseIndex, oneLineSummary, renderLectureNote, safeFileName, SECTION_SLIDES, SECTION_SUMMARY, setLectureLinkSummary, SECTION_TRANSCRIPT, stripFrontmatter, toISODate, type NoteKind } from "./core/notes";
import { ImportModal, importNotesAsLecture, listImportableNotes, type ImportResult } from "./import";
import { dateOfNote, groupEntriesByDate, splitEntries } from "./core/split";
import { SplitModal, type SplitChoice } from "./split-modal";
import { SlideMatcher } from "./slide-matcher";
import { OllamaClient, type ChatClient } from "./core/ollama";
import { OpenAiClient } from "./core/openai";
import { MoodleClient } from "./core/moodle";
import { NoLms, type CourseFilesProvider } from "./core/lms";
import { ReportModal, setReporter } from "./report-modal";
import { SetupModal } from "./setup";
import type { LocalSetup } from "./core/local-setup";
import { makeLocalSetup } from "./whisper-setup";
import { ankiFile, flashcardsOfNote, type AnkiNote } from "./core/anki";
import { extractReviewQuestions } from "./core/flashcards";
import { VIDEO_PROPERTY } from "./core/video-link";
import { REPO_URL } from "./core/report";
import { serviceNotReady } from "./core/service-errors";
import { dayFirst, reasonOf, t } from "./i18n";
import type { Said } from "./i18n-en";
import { said } from "./i18n-en";
import { backupPlan, backupStamp, backupsToPrune } from "./core/backup";
import { isHttpUrl, isMediaResponse, mediaFileName } from "./core/media";
import { buildTranslateMessages, cleanTranslation, translatedHeading, translationChunks } from "./core/translate";
import { hasGaps, parseTranscript } from "./core/transcript";
import { LocalStore } from "./core/local-store";
import { UnfinishedWrites } from "./core/unfinished";
import { recoverInterrupted, recoveryNotice, type OpenRecording } from "./core/recording";
import { applyGapFills, fillGaps, gapFillSummary, type GapFillResult } from "./core/retranscribe";
import { chunkLengths, sendWav, speechUrl } from "./speech";
import { decodeAudioFile, TARGET_RATE } from "./recorder";
import { SAMPLE_COURSE, SAMPLE_DECK, sampleLectureNote, samplePdf } from "./core/sample";
import { locateWhisperServer } from "./core/whisper/locate";
import { findModel, modelPath, VAD_MODEL } from "./core/whisper/models";
import { parseExtraArgs, WhisperServerManager, type ServerConfig, type ServerState } from "./core/whisper/server";
import { defaultThreads, machineMark, nodeLocateDeps, nodeServerDeps, nodeTextFiles } from "./node/deps";
import { convertPptxToPdf, findPptxConverter, type PptxConverter } from "./node/convert";
import { abortError, isAbortError } from "./core/abort";
import { KeepAwake } from "./awake";
import { batteryPercent, batteryPolicy, batteryRulesApply, describeBattery, isSummaryPlaceholder, type BatterySource } from "./core/battery";
import { lectureCount, lectureLabel, type WaitingEntry } from "./core/waiting";
import { WaitingRunner, type StepContext } from "./core/waiting-runner";
import { afterLongBreak, contentByCache, contentOfDays, lectureDateOf, withoutEarlySlides, type DayContent } from "./core/years";
import { waitingGates, type WaitingGates } from "./core/waiting-gates";
import { ChatOwner } from "./core/chat-owner";
import { AgentChatGate } from "./core/agent-activity";
import { ActivityFeed, FileReads, readActivity } from "./core/lc-activity";
import { captureBegins, captureRunning } from "./core/play-target";
import { BatteryMonitor } from "./battery-monitor";
import { cleanTranscript, LectureSession } from "./session";
import { migrateSettings, parseKeyValueLines, withCourseNotesOf, addCourseAlias, addMeeting, courseListsInSettings, courseNoteOverride, DEFAULT_SETTINGS, manualCourseList, meetingList, parseCourseNotes, renameCourseInSettings, withCourseNotesAt, setCourseAlias, vaultCourseName, type LectureCompanionSettings, type SlideMatching, setCourseHidden, visibleCourses } from "./settings";
import { LectureCompanionSettingTab } from "./settings-tab";
import { localStorageOf, VaultIO, type NoteTarget } from "./vault";
import { LectureView, VIEW_TYPE } from "./view";
import { registerRecordingStatus } from "./status-bar";

/** The day a note was written. A copied or unzipped file was created just now, but last changed before that. */
function dayOfFile(file: TFile): string {
	return toISODate(new Date(Math.min(file.stat.ctime, file.stat.mtime)));
}

/** The lectures that had no summary when they were recorded (`LectureSession.noSummaryYet`); local to this device and vault. */
const NO_SUMMARY_KEY = "lecture-companion-no-summary-yet";
/** The questions of the flashcards that the plugin wrote (`LectureSession.cardsMade`); local to this device and vault. */
const CARDS_MADE_KEY = "lecture-companion-cards-made";
/** Where the summaries end that the plugin wrote (`LectureSession.summaryEnds`); local to this device and vault. */
const SUMMARY_ENDS_KEY = "lecture-companion-summary-ends";

/** How long closing Obsidian waits for a recording to be saved. It takes a moment; a drive that hangs must not keep the window open. */
const QUIT_WAIT_MS = 8000;

/** How soon a recording that the plugin's last instance is still saving is looked at again. */
const CLOSING_LOOK_MS = 2000;
/** A note that another program holds is free again soon. A disk that is full, or a drive that is away, takes longer. */
const HELD_LOOKS = 10;
const HELD_LOOK_MS = 60_000;
/** The next recording is about to begin: it does not wait longer than this for the note of the one before. */
const HELD_PAUSE_MS = 250;

export default class LectureCompanionPlugin extends Plugin {
	settings: LectureCompanionSettings = { ...DEFAULT_SETTINGS };
	vault!: VaultIO;
	http!: HttpRequest;
	server!: WhisperServerManager;
	canvasClient!: CanvasClient;
	moodle!: MoodleClient;
	private noLms = new NoLms();
	ollama!: OllamaClient;
	openai!: OpenAiClient;
	session!: LectureSession;
	matcher!: SlideMatcher;
	modelsDir = "";
	/** "Set it up for me". It goes on when its dialog is closed. */
	localSetup!: LocalSetup;
	private converterPromise?: Promise<PptxConverter | null>;
	/** Active Canvas courses minus the hidden ones, loaded on demand (`refreshCourses`). Everything else works from this list. */
	courses: CanvasCourse[] = [];
	/** Every active Canvas course, hidden ones included (for the settings tab). */
	allCourses: CanvasCourse[] = [];
	private serverListeners = new Set<(state: ServerState) => void>();
	lectureIndex!: LectureIndex;
	reminders!: ClassReminders;
	/** Public API for other plugins (Local Vault Agent): see api.ts and the README. */
	api!: LectureCompanionApi;
	/**
	 * The battery, as far as it is known (0.5.0). Optional on purpose: the session asks
	 * `battery?.reading()`, and without a monitor everything runs as it did before the battery saver.
	 */
	battery?: BatterySource;
	/** The lectures that wait for the battery, and the work that finishes them (see core/waiting-runner). */
	waiting?: WaitingRunner;
	private batteryMonitor?: BatteryMonitor;
	/** Set once start-up is through (after the look for a cut-off recording): from then on the waiting list is worked on. */
	private waitingStarted = false;
	/** The next look for a recording that was cut off, and how many have failed since one did what it had to. */
	private nextLook: number | undefined;
	private failedLooks = 0;
	/** What the student was told of since then: the notes and the recordings that wait. */
	private readonly told = new Set<string>();
	private looking: Promise<void> = Promise.resolve();
	/**
	 * Who may ask the chat model: everything the user starts takes it (`llm()`), the waiting list
	 * borrows it (`backgroundLlm()`), so this plugin never has two requests with the model on the
	 * list's account. Optional on purpose, like `battery`: without it nothing is shared or recalled.
	 */
	chatOwner?: ChatOwner;
	/** What the plugin is doing, for the API's `activity()`/`onActivity()` (see core/lc-activity). */
	private activityFeed?: ActivityFeed;
	/** The recording inbox; while it reads a file for a transcription, `activity().recording` is true. */
	private inbox?: RecordingInbox;
	/** The new name (lower case) of a course whose rename is going on, or has failed half-way. */
	private halfRenamed = "";
	/** The panel's links and audio files on their way to a transcription; while one is, `activity().recording` is true. */
	readonly fileReads = new FileReads(() => this.activityChanged());
	/**
	 * The notes "Transcribe the missing parts" is running on, for the runs the user started that
	 * have not ended. While there is one, no transcript of the waiting list is filled (there is one
	 * Whisper, and a battery event would otherwise start the background fill again beside the
	 * user's own), and the notes named here are left alone entirely.
	 */
	private manualFillPaths: string[] = [];
	/** The notes whose slides the student is being asked about right now. */
	private slidesAsked = new Set<string>();
	/** What the waiting list is told about the user's own work (see core/waiting-gates). */
	private gates: WaitingGates = waitingGates({
		session: () => this.session,
		journalTaken: () => this.journalTaken(),
		manualFillPaths: () => this.manualFillPaths,
		catchUpWhileRecording: () => this.settings.catchUpWhileRecording,
		chatHeldByUser: () => this.chatOwner?.heldByUser === true,
		importRunning: () => this.importsRunning > 0,
	});
	/** Imports of notes the user started that have not ended (see `importStarted`). */
	private importsRunning = 0;
	/** The plugin was unloaded: nothing is started and nothing is written any more. */
	private unloaded = false;

	/** True once the plugin has been unloaded: work that was waiting on something (a file being decoded) starts nothing then. */
	get isUnloaded(): boolean {
		return this.unloaded;
	}

	/**
	 * An import of notes begins (core of "Paste notes" and "Import this note as a lecture"): it is
	 * the user's own work until the returned function is called, so the recording inbox starts no
	 * transcription beside it. Call the function once, when the import has ended.
	 */
	importStarted(): () => void {
		this.importsRunning++;
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			this.importsRunning--;
		};
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		const pluginDir = (): string => this.vault.pluginDir(this.manifest.id, this.manifest.dir);
		const files = nodeTextFiles();
		const ofThisComputer = (): string => `${pluginDir()}/this-computer`;
		this.vault = new VaultIO(this.app, () => this.settings.attachmentFolder, new UnfinishedWrites(ofThisComputer, files, Date.now, machineMark()), new LocalStore(localStorageOf(this.app), ofThisComputer, files, Date.now, machineMark()));
		if (this.vault.writes) this.vault.writes.onHeld = () => this.lookAgain(CLOSING_LOOK_MS);
		this.modelsDir = `${pluginDir()}/models`;
		this.localSetup = makeLocalSetup(this);

		this.http = async (opts) => {
			const res = await requestUrl({
				url: opts.url,
				method: opts.method ?? "GET",
				headers: opts.headers,
				body: opts.body,
				contentType: opts.contentType,
				throw: false,
			});
			return { status: res.status, headers: res.headers, text: res.text, arrayBuffer: res.arrayBuffer };
		};

		this.server = new WhisperServerManager(
			nodeServerDeps(),
			() => this.serverConfigSync(),
			(state) => this.serverListeners.forEach((l) => l(state)),
			this.vault.whisperRunning(),
		);
		void this.server.endLeftover();
		// Obsidian does not unload its plugins when it quits, and macOS and Linux do not end a program with the one that started it.
		// It waits ("Saving…") for what it is given: without that the window can end while a note is written, and the note is empty.
		this.registerEvent(
			this.app.workspace.on("quit", (tasks) => {
				const saved = this.saveAndEnd();
				if (saved) tasks.addPromise(saved);
			}),
		);
		// Nor when its window is reloaded, which is said by the page alone.
		this.registerDomEvent(window, "pagehide", () => this.server.dispose());
		this.canvasClient = new CanvasClient(
			() => this.settings.canvasUrl,
			() => this.settings.canvasToken,
			this.http,
		);
		this.ollama = new OllamaClient(
			() => this.settings.ollamaUrl,
			// Streaming summaries need fetch (requestUrl cannot stream); requestUrl below is the fallback.
			(input, init) => window.fetch(input, init),
			async (url, method, body) => {
				const res = await requestUrl({ url, method, body, contentType: body === undefined ? undefined : "application/json", throw: false });
				return { status: res.status, text: res.text };
			},
		);
		this.moodle = new MoodleClient(
			() => this.settings.moodleUrl,
			() => this.settings.moodleToken,
			this.http,
		);
		this.openai = this.openAiClient(
			() => this.settings.openaiUrl,
			() => this.settings.openaiKey,
		);
		setReporter((summary) => new ReportModal(this.app, this, summary).open());
		this.setUpBatterySaver();
		this.session = new LectureSession(this);
		const kept = (name: string, keys: Set<string>): (() => void) => {
			const read = this.vault.local.read(name);
			for (const key of Array.isArray(read) ? (read as unknown[]) : []) if (typeof key === "string") keys.add(key);
			return () => this.vault.local.write(name, keys.size > 0 ? [...keys] : null);
		};
		this.session.saveNoSummaryYet = kept(NO_SUMMARY_KEY, this.session.noSummaryYet);
		this.session.saveCardsMade = kept(CARDS_MADE_KEY, this.session.cardsMade);
		this.session.saveSummaryEnds = kept(SUMMARY_ENDS_KEY, this.session.summaryEnds);
		const awake = new KeepAwake();
		const finishing = ["transcribing", "finishing", "matching", "summarizing"];
		this.register(this.session.subscribe(() => awake.set(finishing.includes(this.session.status))));
		this.registerDomEvent(activeDocument, "visibilitychange", () => void awake.apply());
		this.register(() => awake.set(false));
		this.setUpActivity();
		this.matcher = new SlideMatcher(this);
		this.lectureIndex = new LectureIndex(this);
		this.lectureIndex.register();
		const timestamps = new TimestampLinks(this);
		this.api = createApi(this, this.lectureIndex, { player: timestamps, activity: this.activityFeed, capturing: () => captureRunning(this.session.status) });
		timestamps.register();
		this.keepPlayerOutOfRecordings(timestamps);
		this.inbox = new RecordingInbox(this);
		this.inbox.register();
		this.reminders = new ClassReminders(this);
		this.reminders.register();

		this.registerView(VIEW_TYPE, (leaf) => new LectureView(leaf, this));
		this.addRibbonIcon("mic", "Lecture Companion", () => void this.activateView());
		// The recording shows in the status bar too, for when the panel is hidden.
		registerRecordingStatus(this);
		this.addSettingTab(new LectureCompanionSettingTab(this.app, this));

		this.addCommand({ id: "open-panel", name: t("cmd.openPanel"), callback: () => void this.activateView() });
		this.addCommand({
			id: "start-recording",
			name: t("cmd.startRecording"),
			checkCallback: (checking) => {
				if (!this.session.canRecord) return false;
				if (!checking) void this.activateView(true);
				return true;
			},
		});
		this.addCommand({
			id: "pause-resume-recording",
			name: t("cmd.pauseResume"),
			checkCallback: (checking) => {
				const s = this.session.status;
				if (s !== "recording" && s !== "paused") return false;
				if (!checking) {
					if (s === "recording") this.session.pause();
					else this.session.resume();
				}
				return true;
			},
		});
		this.addCommand({
			id: "stop-recording",
			name: t("cmd.stop"),
			checkCallback: (checking) => {
				const s = this.session.status;
				if (s !== "recording" && s !== "paused") return false;
				if (!checking) {
					this.session.stop().then(
						(target) => target && noteWritten(this, t("notice.lectureWritten", { path: target.path }), target.path),
						(err: Error) => this.sayEnded(err, t("notice.stopFailed", { reason: reasonOf(err) })),
					);
				}
				return true;
			},
		});
		this.addCommand({
			id: "transcribe-audio-file",
			name: t("cmd.transcribeFile"),
			checkCallback: (checking) => {
				if (this.session.isBusy) return false;
				if (!checking) void this.activateView().then((view) => view?.pickAudioFile());
				return true;
			},
		});
		this.addCommand({
			id: "pull-canvas-slides",
			name: t("cmd.pullToday"),
			callback: () => void this.pullSlidesCommand(toISODate()),
		});
		this.addCommand({
			id: "pull-canvas-slides-for-date",
			name: t("cmd.pullDate"),
			callback: () => {
				new DateModal(this.app, (date) => void this.pullSlidesCommand(date)).open();
			},
		});
		this.addCommand({
			id: "import-note",
			name: t("cmd.importNote"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) {
					const editor = this.app.workspace.activeEditor?.editor;
					void this.importActiveNote(editor?.getSelection() || undefined);
				}
				return true;
			},
		});
		this.addCommand({
			id: "split-note",
			name: t("cmd.splitNote"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) void this.importActiveNote(undefined, true);
				return true;
			},
		});
		this.addCommand({
			id: "import-folder",
			name: t("cmd.importFolder"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || this.session.isBusy) return false;
				if (!checking) void this.importFolder();
				return true;
			},
		});
		this.addCommand({
			id: "rename-course",
			name: t("cmd.renameCourse"),
			callback: () => {
				const active = this.app.workspace.getActiveFile();
				const folder = active ? this.courseOfPath(active.path) : "";
				new RenameCourseModal(this.app, this, folder ? this.courseInFolder(folder) : "", (from, to) => {
					this.renameCourse(from, to).then(
						(r) => new Notice(`Renamed "${from}" to "${to}": ${r.moved ? "folder and course note moved, " : ""}${r.notes} note${r.notes === 1 ? "" : "s"} updated${r.attachments ? `, ${r.attachments} recording${r.attachments === 1 ? "" : "s"} renamed` : ""}.${r.stays ? ` "${r.stays}" is still the name of the course that your course site has now: it starts long after the last lecture here. If it is the same course, rename "${from}" to "${to}" once more, before its next lecture or slides.` : ""}${r.early ? ` Slides of ${r.early.join(", ")} that seem to belong to "${r.stays}" stayed in the notes of "${to}". Move them if you want them with this year's.` : ""}${r.skipped.length ? ` Could not read or update ${r.skipped.length === 1 ? "this file; check it for links to the old names" : "these files; check them for links to the old names"}: ${r.skipped.join(", ")}.` : ""}`, r.skipped.length || r.early ? 20_000 : r.stays ? 14_000 : 8000),
						(err: Error) => new Notice(`Rename failed: ${err.message}`, 10_000),
					);
				}).open();
			},
		});
		this.addCommand({
			id: "repair-course-links",
			name: t("cmd.repairCourseLinks"),
			callback: () => {
				this.repairCourseLinks().then(
					(r) => new Notice(r.links > 0 ? `Repaired ${r.links} link${r.links === 1 ? "" : "s"} in ${r.notes} note${r.notes === 1 ? "" : "s"} (backed up first).` : "No broken links to renamed course folders found.", 8000),
					(err: Error) => new Notice(`Repair failed: ${err.message}`, 10_000),
				);
			},
		});
		this.addCommand({
			id: "rebuild-course-index",
			name: t("cmd.rebuildIndex"),
			callback: async () => {
				await this.moveCourseNotesIntoFolders();
				const courses = this.vault.coursesInFolder(this.settings.courseFolder).filter((c) => !this.isMeeting(c));
				const meetings = this.meetingFolderSeparate() ? this.vault.coursesInFolder(this.settings.meetingFolder) : [];
				let total = 0;
				for (const c of [...courses, ...meetings]) total += await this.rebuildCourseIndex(c);
				new Notice(`Course notes updated for ${courses.length} course${courses.length === 1 ? "" : "s"}${meetings.length ? ` and ${meetings.length} meeting series` : ""} (${total} notes linked).`);
			},
		});
		this.addCommand({
			id: "move-todos",
			name: t("cmd.moveTodos"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md") return false;
				if (!checking) void this.moveTodosFromNote(file.path);
				return true;
			},
		});
		this.addCommand({
			id: "convert-pptx-in-note",
			name: t("cmd.convertPptx"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md") return false;
				if (!checking) {
					const notice = new Notice(t("slides.converting"), 0);
					this.convertPptxInNote(file.path).then(
						(r) => {
							notice.hide();
							new Notice(`${t(r.converted === 1 ? "slides.convertedOne" : "slides.converted", { count: r.converted })}${r.errors.length ? ` ${r.errors.join("; ")}` : ""}`, 8000);
						},
						(err: Error) => {
							notice.hide();
							new Notice(reasonOf(err), 8000);
						},
					);
				}
				return true;
			},
		});
		this.addCommand({
			id: "choose-slides",
			name: t("cmd.chooseSlides"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) void this.chooseSlidesForNote(file.path);
				return true;
			},
		});
		this.addCommand({
			id: "summarize-lecture-note",
			name: t("cmd.summarize"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) {
					const target = this.targetForExistingNote(file.path);
					this.session.summarize(target).then(
						(text) => (text ? new Notice(t("notice.summaryWritten")) : undefined),
						(err: Error) => (isAbortError(err) ? undefined : new Notice(t("notice.summaryFailed", { reason: reasonOf(err) }), 8000)),
					);
					void this.activateView();
				}
				return true;
			},
		});
		for (const kind of ["important", "confusing"] as MarkKind[]) {
			this.addCommand({
				id: `mark-${kind}`,
				name: kind === "important" ? t("cmd.markImportant") : t("cmd.markConfusing"),
				checkCallback: (checking) => {
					const s = this.session.status;
					if (s !== "recording" && s !== "paused") return false;
					if (!checking) this.markMoment(kind);
					return true;
				},
			});
		}
		// Shown whenever a note is being edited, recording or not: without a recording it says so,
		// instead of a hotkey that seems to do nothing.
		this.addCommand({
			id: "insert-recording-time",
			name: t("cmd.insertTime"),
			editorCallback: (editor) => this.insertRecordingTime(editor),
		});
		this.addCommand({
			id: "catch-up",
			name: t("cmd.catchUp"),
			checkCallback: (checking) => {
				const s = this.session.status;
				if (s !== "recording" && s !== "paused") return false;
				if (!checking) void this.activateView().then((view) => view?.catchUp());
				return true;
			},
		});
		this.addCommand({
			id: "align-slides",
			name: t("cmd.alignSlides"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) void this.linkSlidesCommand(this.targetForExistingNote(file.path)).catch((err: Error) => new Notice(t("notice.linkSlidesFailed", { reason: reasonOf(err) }), 8000));
				return true;
			},
		});
		this.addCommand({
			id: "review-note",
			name: t("cmd.reviewNote"),
			callback: () => {
				const active = this.app.workspace.getActiveFile();
				new ReviewModal(this.app, this, active ? this.courseOfPath(active.path) : "", (choice) => {
					const notice = new Notice("Writing the review note…", 0);
					this.makeReviewNote(choice.course, choice.from, choice.to, choice.overview).then(
						(r) => {
							notice.hide();
							new Notice(`Review note written: ${r.path} (${r.lectures} lecture${r.lectures === 1 ? "" : "s"}).`, 8000);
							void this.vault.open(r.path);
						},
						(err: Error) => {
							notice.hide();
							new Notice(`Review note failed: ${err.message}`, 10_000);
						},
					);
				}).open();
			},
		});
		this.addCommand({
			id: "ask-about-lecture",
			name: t("cmd.askLva"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const path = file instanceof TFile && file.extension === "md" ? file.path : this.session.target?.path;
				if (!path) return false;
				if (!checking) this.askAboutLecture(path);
				return true;
			},
		});
		this.addCommand({
			id: "import-captions",
			name: t("cmd.importCaptions"),
			checkCallback: (checking) => {
				if (this.session.isBusy) return false;
				if (!checking) void this.activateView().then((view) => view?.pickCaptions());
				return true;
			},
		});
		this.addCommand({
			id: "make-flashcards",
			name: t("cmd.makeFlashcards"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) this.flashcardsFor(this.targetForExistingNote(file.path));
				return true;
			},
		});
		this.addCommand({
			id: "export-anki",
			name: t("cmd.exportAnki"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const course = file ? this.courseOfPath(file.path) : "";
				if (!course) return false;
				if (!checking) void this.exportAnki(course).catch((err: Error) => new Notice(t("notice.flashcardsFailed", { reason: reasonOf(err) }), 10_000));
				return true;
			},
		});
		this.addCommand({ id: "feedback", name: t("cmd.feedback"), callback: () => this.openFeedback() });
		this.addCommand({ id: "report-problem", name: t("cmd.report"), callback: () => this.openReport() });
		this.addCommand({ id: "setup-checklist", name: t("cmd.setup"), callback: () => this.openSetup() });
		this.addCommand({ id: "try-sample", name: t("cmd.sample"), callback: () => void this.createSample() });
		this.addCommand({ id: "open-backups", name: t("cmd.restoreBackup"), callback: () => void this.revealBackups() });
		this.addCommand({
			id: "transcribe-url",
			name: t("cmd.transcribeUrl"),
			checkCallback: (checking) => {
				if (this.session.isBusy) return false;
				if (!checking) void this.activateView().then((view) => view?.pickUrl());
				return true;
			},
		});
		this.addCommand({
			id: "translate-transcript",
			name: t("cmd.translate"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) {
					const notice = new Notice(`Translating to ${this.settings.translateLanguage || "English"}…`, 0);
					this.translateTranscript(this.targetForExistingNote(file.path), (m) => notice.setMessage(m)).then(
						() => notice.hide(),
						(err: Error) => {
							notice.hide();
							new Notice(`Translation failed: ${err.message}`, 10_000);
						},
					);
				}
				return true;
			},
		});
		this.addCommand({
			id: "retranscribe-missing",
			name: t("cmd.retranscribeMissing"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!(file instanceof TFile) || file.extension !== "md" || this.session.isBusy) return false;
				if (!checking) {
					const notice = new Notice("Looking for parts that were not transcribed…", 0);
					this.targetWithGaps(file.path).then((target) => this.retranscribeMissing(target, (m) => notice.setMessage(m))).then(
						(result) => {
							notice.hide();
							new Notice(gapFillSummary(result), 10_000);
						},
						(err: Error) => {
							notice.hide();
							new Notice(`Transcribing the missing parts failed: ${err.message}`, 10_000);
						},
					);
				}
				return true;
			},
		});
		this.addCommand({
			id: "catch-up-waiting",
			name: t("cmd.catchUpWaiting"),
			checkCallback: (checking) => {
				if (this.session.isBusy) return false;
				if (!checking) this.catchUpWaitingNow();
				return true;
			},
		});
		this.addCommand({ id: "show-waiting", name: t("cmd.showWaiting"), callback: () => void this.showWaiting() });
		this.addCommand({ id: "start-whisper-server", name: t("cmd.startServer"), callback: () => void this.startServer().catch((e: Error) => new Notice(reasonOf(e), 8000)) });
		this.addCommand({ id: "stop-whisper-server", name: t("cmd.stopServer"), callback: () => this.server.stop() });
		this.addCommand({ id: "agent-conventions", name: t("cmd.agentConventions"), callback: () => void this.syncAgentConventions(true) });

		this.app.workspace.onLayoutReady(() => {
			// One-time move of old course notes into their folders; it runs before the daily pull,
			// which would otherwise create the new course note first and leave the old one behind.
			const migrated = this.settings.courseNotesInFolders ? Promise.resolve() : this.migrateCourseNotes();
			const moved = this.settings.courseLinksRepaired ? migrated : migrated.then(() => this.repairCourseLinksOnce());
			// The waiting list is looked at only after a cut-off recording has been dealt with: that
			// recording may be put on the list, and its note must not be written by two hands at once.
			void this.recoverInterruptedRecording().then(() => this.startWaitingList());
			if (!this.settings.setupShown) this.offerSetup();
			void this.syncAgentConventions(false);
			if (this.lms().configured) {
				void this.refreshCourses().catch(() => undefined);
				if (this.settings.autoPullDaily && this.settings.lastCanvasPull !== toISODate()) {
					void moved.then(() => this.pullSlidesCommand(toISODate()));
				}
			}
		});
	}

	/** Obsidian is closed: a recording is saved, and what is written is written to its end. null when there is nothing to wait for. */
	private saveAndEnd(): Promise<void> | null {
		const { status } = this.session;
		// Slides and a summary are not waited for: they are on the waiting list.
		const saving = status === "recording" || status === "paused" || status === "finishing" || status === "transcribing";
		const busy = this.session.isBusy || this.vault.writes?.writing === true;
		const saved = this.session.dispose();
		this.waiting?.dispose();
		this.server.dispose();
		if (!busy) return null;
		const written = saved
			.then(() => (saving ? this.session.ended() : undefined))
			.then(() => this.vault.writes?.settled())
			.catch((err: Error) => logError(`Closing Obsidian: ${err.message}`));
		// Whatever hangs, the window closes.
		return Promise.race([written, new Promise<void>((resolve) => window.setTimeout(resolve, QUIT_WAIT_MS))]);
	}

	onunload(): void {
		this.unloaded = true;
		window.clearTimeout(this.nextLook);
		setReporter(undefined);
		// The session first: a recording with stretches held back puts itself on the waiting list
		// before its first await. Then the background work is cancelled, before the server is
		// stopped, so that no request of it starts the server again.
		void this.session.dispose();
		this.waiting?.dispose();
		this.batteryMonitor?.stop();
		this.localSetup?.cancel();
		// For good: a start that is still under way spawns nothing afterwards.
		this.server.dispose();
	}

	// ------------------------------------------------------------ battery saver

	/** The battery monitor and the waiting list. Nothing here throws, and nothing is worked on before start-up is through. */
	private setUpBatterySaver(): void {
		const monitor = new BatteryMonitor();
		this.batteryMonitor = monitor;
		this.battery = monitor;
		const chatOwner = new ChatOwner();
		this.chatOwner = chatOwner;
		// Local Vault Agent's user goes first: no summary of the list is begun while its chat runs.
		const agentGate = new AgentChatGate({
			api: () => this.localVaultAgentApi(),
			released: () => {
				if (this.waitingStarted && !this.unloaded) this.waiting?.nudge();
			},
			now: () => Date.now(),
			setTimer: (fn, ms) => window.setTimeout(fn, ms),
			clearTimer: (handle) => window.clearTimeout(handle as number),
		});
		this.register(() => agentGate.dispose());
		const waiting = new WaitingRunner({
			store: this.vault.waitingStore(),
			battery: () => monitor.reading(),
			policy: () => batteryPolicy(this.settings),
			// Whether the list must leave everything alone, which notes the user's own work uses, and
			// what the live recording asks of Whisper: all four are worked out in core/waiting-gates.
			busy: () => this.gates.busy(),
			busyWith: (path) => this.gates.busyWith(path),
			targetPending: () => this.gates.targetPending(),
			live: () => this.gates.live(),
			chat: chatOwner,
			agent: agentGate,
			noteExists: (path) => this.vault.file(path) !== null,
			fillTranscript: async (entry, ctx) => {
				const target = waitingTarget(entry);
				if (!hasGaps((await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "")) return null;
				return this.retranscribeMissing(target, undefined, ctx);
			},
			matchSlides: (entry, ctx) => this.slidesForWaiting(entry, ctx),
			summarize: async (entry, ctx) => {
				const target = waitingTarget(entry);
				const outcome = await this.session.summarizeInBackground(target, { course: entry.course || (await this.seriesOfNote(entry.path)), date: entry.date || toISODate() }, ctx);
				// Too short to summarize: no summary is owed, and the note must not go on promising one.
				if (outcome === "too-short") await this.clearSummaryPlaceholder(target, ctx);
				return outcome === "written";
			},
			notReady: serviceNotReady,
			givenUp: (entry) => this.clearSummaryPlaceholder(waitingTarget(entry), { signal: new AbortController().signal, canWrite: () => !this.unloaded && this.vault.file(entry.path) !== null }),
			notify: (message) => new Notice(message, 12_000),
			log: (message) => logError(message),
			commands: { transcript: t("cmd.retranscribeMissing"), summary: t("cmd.summarize") },
			tr: t,
		});
		this.waiting = waiting;
		// The user's request to the chat model has ended: a summary of the list that gave way to it
		// (or waited for it) has its turn again.
		this.register(
			chatOwner.onFree(() => {
				if (this.waitingStarted && !this.unloaded) waiting.nudge();
			}),
		);
		// A falling battery stops background work at once; a rising one starts it (once start-up is through).
		monitor.subscribe(() => {
			if (this.waitingStarted) waiting.onBatteryChange();
		});
		this.register(waiting.subscribe(() => this.refreshViews()));
		this.register(monitor.subscribe(() => this.refreshViews()));
		// A note that is renamed or moved (or whose folder is) takes its place on the list with it.
		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				waiting.rename(oldPath, file.path);
				// So do the deadlines a stopped background summary still owes the course TODO list, and
				// the record of the deadlines that were offered.
				this.session.notesRenamed(oldPath, file.path);
				this.vault.deadlineRecord().renamed(oldPath, file.path);
				this.vault.writes?.renamed(oldPath, file.path);
			}),
		);
		monitor.start();
	}

	/**
	 * `activity()`/`onActivity()` of the API: told of every change of the session, of the chat owner
	 * and of the recording inbox or the panel reading a file (`activityChanged`), and dropped on unload.
	 */
	private setUpActivity(): void {
		const feed = new ActivityFeed(() => readActivity(this.session, this.chatOwner, this.inbox?.reading === true || this.fileReads.active));
		this.activityFeed = feed;
		this.register(this.session.subscribe(() => feed.changed()));
		if (this.chatOwner) this.register(this.chatOwner.onChange(() => feed.changed()));
		this.register(() => feed.dispose());
	}

	/** Something the API's `activity()` reads outside the session and the chat owner has changed (the recording inbox or the panel began or ended reading a file). */
	activityChanged(): void {
		this.activityFeed?.changed();
	}

	/**
	 * The floating player is paused when a recording begins to capture sound (Record, or Resume
	 * after Pause): what it plays would be recorded. While one runs, the API's `play()` plays nothing
	 * (core/play-target `captureRunning`); a timestamp the student clicks still plays.
	 */
	private keepPlayerOutOfRecordings(player: TimestampLinks): void {
		let before: string = this.session.status;
		this.register(
			this.session.subscribe(() => {
				const now = this.session.status;
				if (captureBegins(before, now)) player.pause();
				before = now;
			}),
		);
	}

	/**
	 * Whether the waiting list must leave everything alone for now: the recording journal's slot is
	 * taken by a recording that is not this session's, or a session is live and "Catch up while
	 * recording" is off. What else the user does (a recording into another note, a summary or gap
	 * fill by hand) holds back only the work it touches: see core/waiting-gates.
	 */
	private waitingMustWait(): boolean {
		return this.gates.busy();
	}

	/**
	 * Whether work the user started is running: a recording or file transcription, a summary, a gap
	 * fill by hand, a request of theirs to the chat model, an import of notes, or a cut-off recording that is not dealt
	 * with yet (core/waiting-gates `userWork`). The recording inbox starts nothing beside it.
	 */
	userWorkRunning(): boolean {
		return this.gates.userWork();
	}

	/**
	 * Whether the recording journal's slot is taken by a recording that is not this session's own.
	 * The slot is empty unless a recording is open, is being saved by an unload, or was cut off and
	 * has not been dealt with yet (the look is put off by half a minute after a quick restart), and
	 * such a recording owns its note until then. One case does not count: the slot is this
	 * session's own, which is a recording that runs (its note is kept free by `busyWith`) or a Stop
	 * that failed. Nothing writes the note of a failed Stop until the next Record (which deals with
	 * the entry, with the list held back meanwhile) or a restart, and the list would otherwise
	 * stand still until then. The same with a note that could not be written for a while now.
	 */
	private journalTaken(): boolean {
		if (this.session.ownsJournal || this.failedLooks > HELD_LOOKS) return false;
		try {
			return this.vault.journal().read() !== null;
		} catch {
			// A journal that cannot be read holds nothing that could be recovered either.
			return false;
		}
	}

	/** Start-up is through: the list is looked at shortly, then every few minutes, and whenever the battery changes. */
	private startWaitingList(): void {
		if (this.unloaded || this.waitingStarted) return;
		this.waitingStarted = true;
		// Not at once: a plugin update loads this version while the old one may still be saving.
		const first = window.setTimeout(() => void this.waiting?.run(), 15_000);
		this.register(() => window.clearTimeout(first));
		this.registerInterval(window.setInterval(() => void this.waiting?.run(), 5 * 60_000));
		this.registerDomEvent(window, "online", () => this.servicesChanged());
	}

	/** Whisper, a model or a service was set up, or the network came back: lectures that waited for it have their turn. */
	servicesChanged(): void {
		this.setupChanged();
		if (this.waitingStarted && !this.unloaded) this.waiting?.servicesChanged();
	}

	refreshViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (leaf.view instanceof LectureView) leaf.view.refresh();
	}

	/** "Catch up waiting lectures now": the user asked, so the battery is not looked at. */
	private catchUpWaitingNow(): void {
		const waiting = this.waiting;
		const count = waiting?.count ?? 0;
		if (!waiting || count === 0) {
			new Notice(t("notice.noneWaiting"));
			return;
		}
		new Notice(t("notice.catchingUp", { lectures: lectureCount(count, t) }), 8000);
		// Resolves when the work has really ended, also when a run was already in progress. Nothing
		// is said when it was cancelled (a recording, a gap fill by hand): then more could be done.
		// Nor while a later pass is at work (the command was run twice): `lastRunCancelled` is then
		// that pass's, and the later call says what is true once it has ended. Nor when what is left
		// waits for the user's own work and is owed still (`owesNow`): the first notice has said
		// that it goes on by itself, and "nothing more could be done" would say the opposite.
		void waiting.run(true).then((finished) => {
			const left = waiting.count;
			if (finished === 0 && left > 0 && !waiting.isRunning && !this.waitingMustWait() && !waiting.lastRunCancelled && !waiting.owesNow) {
				const missing = waiting.missingService;
				new Notice(t(missing === "speech" ? "notice.waitsForSpeech" : missing === "chat" ? "notice.waitsForChat" : "notice.stillWaiting", { lectures: lectureCount(left, t) }), 10_000);
			}
		});
	}

	/**
	 * "Show lectures waiting for battery": opens the panel with its list of waiting lectures
	 * unfolded. With nothing waiting, or where there is no panel to open, the one notice says it.
	 */
	private async showWaiting(): Promise<void> {
		if ((this.waiting?.count ?? 0) === 0) {
			new Notice(this.waitingSummary(), 12_000);
			return;
		}
		const view = await this.activateView().catch(() => null);
		if (view) view.showQueue();
		else new Notice(this.waitingSummary(), 12_000);
	}

	/** One sentence on the battery and the lectures that wait: the notice of "Show lectures waiting for battery" when there is no list to show. */
	waitingSummary(): string {
		const list = this.waiting?.list() ?? [];
		const battery = t("notice.batteryNow", { state: describeBattery(this.battery?.reading() ?? null, t) });
		if (list.length === 0) return `${t("notice.noneWaiting")} ${battery}`;
		const policy = batteryPolicy(this.settings);
		const items = list.map((e) => `${lectureLabel(e)} (${[e.owed.transcript ? t("panel.stepTranscript") : "", e.owed.slides && !e.owed.transcript ? t("panel.stepSlides") : "", e.owed.summary ? t("panel.stepSummary") : ""].filter(Boolean).join(", ")})`);
		// The levels are named only where they are what the lectures wait for: not on a computer
		// without a battery (or full on mains), where a lecture waits because Whisper did not start.
		const levels = batteryRulesApply(policy, this.battery?.reading() ?? null) ? ` ${t("notice.waitingLevels", { above: policy.transcribeAbove, atLeast: policy.summaryAtLeast })}` : "";
		return `${t("notice.waitingList", { lectures: lectureCount(list.length, t), items: items.join("; ") })}${levels} ${battery}`;
	}

	/** The battery and the waiting list for "Report a problem": numbers only, no note paths. */
	batteryStatusLine(): string {
		const reading = this.battery?.reading() ?? null;
		const policy = batteryPolicy(this.settings);
		const level = reading ? `${batteryPercent(reading)}%, ${reading.charging ? "charging" : "on battery"}` : "not known";
		return `Battery: ${level}; battery saver ${policy.enabled ? "on" : "off"}; ${lectureCount(this.waiting?.count ?? 0)} waiting`;
	}

	/**
	 * Slides for a lecture from the waiting list: matched and linked as after Stop, but without ever
	 * asking. With slide matching set to "ask" nothing is matched (the user chooses with "Choose
	 * slides for this lecture note"); with "auto" a deck is attached only when the match is clear.
	 */
	private async slidesForWaiting(entry: WaitingEntry, ctx: StepContext): Promise<void> {
		const target = waitingTarget(entry);
		const mode = this.settings.slideMatching;
		const course = entry.course || (await this.seriesOfNote(entry.path));
		if ((mode === "auto" || mode === "always") && course && this.lms().configured && !this.isMeeting(course)) {
			const transcript = cleanTranscript((await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "", false);
			const existing = cleanTranscript((await this.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
			if (transcript && !existing) {
				if (this.courses.length === 0) await this.refreshCourses();
				const canvasCourse = this.canvasCourseFor(course);
				// A recording that is starting says first which note it goes into: until then every
				// note counts as in use, and this step would be put off for nothing.
				await this.session.targetSettled();
				if (canvasCourse && ctx.canWrite()) {
					await this.matcher.run({ canvasCourse, course, date: entry.date || toISODate(), target, transcript, windowOnly: false, mode, replace: false, noPicker: true, canWrite: () => ctx.canWrite() });
				}
			}
		}
		await this.session.targetSettled();
		if (ctx.canWrite()) await this.readOwnDecks(target, () => ctx.canWrite());
		await this.session.targetSettled();
		if (this.settings.alignSlides && ctx.canWrite()) await this.alignSlidesInNote(target, false);
		// Nobody was asked, and the student would look for the slides in vain.
		if (mode !== "ask" || !this.lms().configured || this.isMeeting(course) || !this.canvasCourseFor(course) || this.slidesAsked.has(target.path) || !ctx.canWrite()) return;
		if (cleanTranscript((await this.vault.readSection(target, SECTION_SLIDES)) ?? "", false)) return;
		new Notice(t("wait.noSlides", { lecture: lectureLabel(entry), command: t("cmd.chooseSlides") }), 15_000);
	}

	/** Puts "no summary yet" back where the note still says a summary is coming and none will be written. */
	private async clearSummaryPlaceholder(target: NoteTarget, ctx: StepContext): Promise<void> {
		if (!ctx.canWrite()) return;
		// One step that never makes a note (nothing is awaited between the check and the write): a
		// note deleted or renamed meanwhile is not created again holding only a Summary section.
		try {
			await this.vault.rewriteSection(target, SECTION_SUMMARY, (section) => (isSummaryPlaceholder(section(SECTION_SUMMARY) ?? "") ? "_No summary yet._" : null));
		} catch (err) {
			// The note went away while it was being written: nothing to clear, and not an error.
			if (this.vault.file(target.path)) throw err;
		}
	}

	/** Appends the conventions block to AGENT.md when the setting is on and the note exists. */
	async syncAgentConventions(verbose: boolean): Promise<void> {
		if (!this.settings.agentBridge && !verbose) return;
		const file = this.vault.file("AGENT.md");
		if (!file) {
			if (verbose) new Notice(t("notice.agentMissing"), 8000);
			return;
		}
		const block = conventionsBlock({
			courseFolder: this.settings.courseFolder,
			noteMode: this.settings.noteMode,
			dateHeading: this.settings.dateHeading,
			meetingFolder: this.settings.meetingFolder,
		});
		let changed = false;
		try {
			await this.vault.process(file, (md) => {
				const res = upsertConventions(md, block);
				changed = res.changed;
				return res.text;
			});
		} catch (err) {
			if (verbose) new Notice(t("notice.agentFailed", { reason: reasonOf(err) }), 8000);
			return;
		}
		if (verbose) new Notice(t(changed ? "notice.agentWritten" : "notice.agentCurrent"));
	}

	// ----------------------------------------------------------------- settings

	async loadSettings(): Promise<void> {
		const saved = (await this.loadData()) as Partial<LectureCompanionSettings> | null | undefined;
		// null: there is no data.json yet. undefined: there is one, and Obsidian cannot read it.
		if (saved === undefined) await this.keepDamagedSettings();
		this.settings = migrateSettings(saved);
	}

	/** The defaults are about to be saved over a data.json that cannot be read: a copy stays beside it, and the student is told. */
	private async keepDamagedSettings(): Promise<void> {
		const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		const copy = `${dir}/data damaged ${backupStamp()}.json`;
		try {
			await this.app.vault.adapter.write(copy, await this.app.vault.adapter.read(`${dir}/data.json`));
			new Notice(t("notice.settingsDamaged", { path: copy }), 0);
		} catch (err) {
			new Notice(t("notice.settingsLost", { reason: reasonOf(err) }), 0);
		}
	}

	/** Obsidian: data.json was changed by something else, such as a sync tool that brings the settings of another computer. */
	async onExternalSettingsChange(): Promise<void> {
		// A lecture in progress keeps the settings it began with: the other computer's model may not be here.
		if (this.session.isBusy) {
			const stop = this.session.subscribe(() => {
				if (this.session.isBusy) return;
				stop();
				void this.onExternalSettingsChange();
			});
			return;
		}
		const saved = (await this.loadData()) as Partial<LectureCompanionSettings> | null | undefined;
		// Half written: what is known here stays. (The same object, since dialogs and the settings tab hold it.)
		if (!saved || this.unloaded) return;
		Object.assign(this.settings, migrateSettings(saved));
		this.applyHiddenCourses();
		this.refreshViews();
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/** Seconds one request to Whisper takes on this computer, by model: measured by the setup's test and by recordings. */
	get whisperSpeeds(): Record<string, number> {
		return this.vault.speeds().read();
	}

	recordSpeed(model: string, requestSec: number): void {
		this.vault.speeds().write({ ...this.whisperSpeeds, [model]: Math.round(requestSec * 10) / 10 });
	}

	/** Whether the waiting list has a transcript with Whisper: what is timed meanwhile says nothing about the computer. */
	get whisperShared(): boolean {
		return this.waiting?.working.some((w) => w.lane === "whisper") ?? false;
	}

	/** The course site slides come from (Canvas, Moodle, or none). */
	lms(): CourseFilesProvider {
		switch (this.settings.lms) {
			case "canvas":
				return this.canvasClient;
			case "moodle":
				return this.moodle;
			default:
				return this.noLms;
		}
	}

	/** A client for an OpenAI-compatible server (the one in the settings, or one that is being tried in the setup dialog). */
	openAiClient(url: () => string, key: () => string): OpenAiClient {
		return new OpenAiClient(url, key, (input, init) => window.fetch(input, init), async (address, method, body, headers) => {
			const res = await requestUrl({ url: address, method, body, headers, contentType: body === undefined ? undefined : "application/json", throw: false });
			return { status: res.status, text: res.text };
		});
	}

	/**
	 * The chat server for everything the user starts: summaries, flashcards, catch-up, review notes,
	 * translation, the test in the settings. Each request takes the chat model for as long as it
	 * runs, and a summary the waiting list is writing at that moment is cancelled first (it is
	 * written again afterwards): see core/chat-owner.
	 */
	llm(): ChatClient {
		const client = this.backgroundLlm();
		return this.chatOwner ? this.chatOwner.forUser(client) : client;
	}

	/** The same chat server for the waiting list's summaries, which borrow the model instead of taking it. */
	backgroundLlm(): ChatClient {
		return this.settings.llmProvider === "openai" ? this.openai : this.ollama;
	}

	/** The chat model of the selected provider. */
	chatModel(): string {
		return this.settings.llmProvider === "openai" ? this.settings.openaiModel.trim() : this.settings.ollamaModel;
	}

	onServerState(fn: (state: ServerState) => void): () => void {
		this.serverListeners.add(fn);
		return () => this.serverListeners.delete(fn);
	}

	/** Server config is read synchronously by the manager; the binary lookup is cached by `prepareServer`. */
	private cachedBinary = "";
	private serverConfigSync(): ServerConfig {
		const s = this.settings;
		const model = findModel(s.whisperModel);
		return {
			binary: s.whisperBinaryPath.trim() || this.cachedBinary,
			modelPath: model ? modelPath(this.modelsDir, model) : "",
			threads: s.threads > 0 ? s.threads : defaultThreads(),
			language: s.language,
			vadModelPath: s.useVad ? modelPath(this.modelsDir, VAD_MODEL) : undefined,
			extraArgs: parseExtraArgs(s.extraServerArgs),
			remoteUrl: speechUrl(s) || undefined,
			idleUnloadMs: s.idleUnloadMinutes * 60_000,
		};
	}

	/** Resolves the binary (async) and then starts or reuses the server. Use this instead of `server.ensureRunning()` directly. */
	async startServer(): Promise<string> {
		// After an unload nothing starts whisper-server again: `onunload` stopped it, and nobody would
		// stop it a second time. Asked again after every wait: the plugin can be unloaded meanwhile
		// (the server manager, disposed then, spawns nothing either; see `WhisperServerManager.dispose`).
		const unloaded = (): Error => new Error("Lecture Companion was unloaded; Whisper is not started.");
		if (this.unloaded) throw unloaded();
		if (!speechUrl(this.settings) && !this.server.isRunning) {
			this.cachedBinary = (await locateWhisperServer(this.settings.whisperBinaryPath, nodeLocateDeps())) ?? "";
			if (this.unloaded) throw unloaded();
		}
		const url = await this.server.ensureRunning();
		if (this.unloaded) {
			this.server.stop();
			throw unloaded();
		}
		return url;
	}

	// ------------------------------------------------------------------ courses

	async refreshCourses(): Promise<CanvasCourse[]> {
		this.allCourses = await this.lms().listCourses();
		this.applyHiddenCourses();
		return this.courses;
	}

	/** Hides a Canvas course from the course list, matching and the daily pull (or shows it again). */
	async setCourseHidden(id: number, hidden: boolean): Promise<void> {
		if (!setCourseHidden(this.settings, id, hidden)) return;
		await this.saveSettings();
		this.applyHiddenCourses();
	}

	private applyHiddenCourses(): void {
		this.courses = visibleCourses(this.settings, this.allCourses);
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
			const view = leaf.view;
			if (view instanceof LectureView) view.refreshCourses();
		}
	}

	/** Names for the course box: Canvas courses under their vault name (alias), typed courses, existing folders and meeting series. */
	courseNames(): string[] {
		const names = new Set<string>();
		for (const c of this.courses) names.add(vaultCourseName(this.settings, c));
		for (const c of manualCourseList(this.settings)) names.add(c);
		for (const c of this.vault.coursesInFolder(this.settings.courseFolder)) names.add(c);
		for (const m of meetingList(this.settings)) names.add(m);
		if (this.meetingFolderSeparate()) for (const m of this.vault.coursesInFolder(this.settings.meetingFolder)) names.add(m);
		return [...names].sort((a, b) => a.localeCompare(b));
	}

	// ----------------------------------------------------------------- meetings

	/** False when the meeting folder is set to the course folder (then only the list marks meetings). */
	private meetingFolderSeparate(): boolean {
		return this.settings.meetingFolder.trim().toLowerCase() !== this.settings.courseFolder.trim().toLowerCase();
	}

	/** A meeting series (work, club, 1:1): listed in settings, or already filed under the meeting folder. Never looked up in Canvas. */
	isMeeting(name: string): boolean {
		const wanted = name.trim().toLowerCase();
		if (!wanted) return false;
		if (meetingList(this.settings).some((m) => m.toLowerCase() === wanted)) return true;
		if (!this.meetingFolderSeparate()) return false;
		const file = safeFileName(name).toLowerCase();
		return this.vault.coursesInFolder(this.settings.meetingFolder).some((m) => m.toLowerCase() === wanted || m.toLowerCase() === file);
	}

	noteKind(name: string): NoteKind {
		return this.isMeeting(name) ? "meeting" : "lecture";
	}

	/** Root folder for a course or meeting series. */
	folderFor(name: string): string {
		return this.isMeeting(name) ? this.settings.meetingFolder : this.settings.courseFolder;
	}

	/** Adds a name to the meeting list (from the panel's or import dialog's "Meeting" box). */
	async markMeeting(name: string): Promise<void> {
		if (this.isMeeting(name)) return;
		if (addMeeting(this.settings, name)) await this.saveSettings();
	}

	/** The course or meeting series a note belongs to: frontmatter `course:`, else its folder (or its own name for a series note at the top). */
	async seriesOfNote(path: string): Promise<string> {
		const fromFm = courseProperty(await this.vault.read(path).catch(() => ""));
		if (fromFm) return fromFm;
		const parts = path.split("/");
		const parent = parts.length >= 2 ? (parts[parts.length - 2] ?? "") : "";
		const roots = [this.settings.courseFolder, this.settings.meetingFolder].map((f) => f.split("/").pop()?.toLowerCase());
		if (!parent || roots.includes(parent.toLowerCase())) return (parts[parts.length - 1] ?? "").replace(/\.md$/, "");
		return parent;
	}

	// ----------------------------------------------------------- moving notes

	/** The course a vault path belongs to: the first folder under the course or meeting folder. */
	courseOfPath(path: string): string {
		for (const root of [this.settings.courseFolder, this.settings.meetingFolder]) {
			const prefix = `${normalizePath(root)}/`;
			if (!path.startsWith(prefix)) continue;
			const rest = path.slice(prefix.length).split("/");
			return rest.length > 1 ? (rest[0] ?? "") : (rest[0] ?? "").replace(/\.md$/, "");
		}
		return "";
	}

	/** Every name the settings and the course site have for a course or meeting, one list per kind of setting. */
	courseNamesInUse(): string[][] {
		const { aliases, ...lists } = courseListsInSettings(this.settings);
		return [[...this.courses.map((c) => vaultCourseName(this.settings, c)), ...aliases], ...Object.values(lists)];
	}

	/** The name of the course in a folder, for a rename: its full name (see {@link fullNameIn}), else the folder's. */
	courseInFolder(folder: string, inUse = this.courseNamesInUse()): string {
		const full = this.fullNameIn(folder, inUse);
		return full && safeFileName(full) === folder ? full : folder;
	}

	/**
	 * The full name of the course in a folder that cannot hold it: "CS 101: Intro" is in "CS 101- Intro".
	 * It is looked for in the settings and at the site (`inUse`) and in the `course:` of the folder's
	 * notes; `typed` is a name the user gave. Some of them can have the folder's name instead (the
	 * panel offers it, too): a rename changes both. "" when there is no full name, or when something has
	 * the folder's name and it is not clear that both are names of one course.
	 */
	private fullNameIn(folder: string, inUse: string[][], typed = ""): string {
		const names = inUse.flat();
		const paths = new Set([this.settings.courseFolder, this.settings.meetingFolder].map((root) => normalizePath(`${root}/${folder}`)));
		// A course and a meeting with folders of the same name: a rename moves only one of them. (A course
		// note from before 0.1.19 lies beside the folders; the rename makes one for it.)
		if ([...paths].filter((path) => this.app.vault.getAbstractFileByPath(path) || this.vault.file(`${path}.md`)).length > 1) return "";
		const dirs = [...paths].map((path) => this.app.vault.getAbstractFileByPath(path)).filter((dir) => dir instanceof TFolder);
		for (const path of dirs.flatMap((dir) => this.notesUnder(dir))) {
			const file = this.vault.file(path);
			const course: unknown = file ? this.app.metadataCache.getFileCache(file)?.frontmatter?.course : undefined;
			if (typeof course === "string") names.push(course);
		}
		const own = folder.toLowerCase();
		const ownInUse = names.some((name) => name.trim().toLowerCase() === own);
		// "[[Bio]]" is a link to the course note, not a name.
		const fitting = [typed, ...names].map((name) => name.trim()).filter((name) => name && !name.startsWith("[[") && name.toLowerCase() !== own && safeFileName(name).toLowerCase() === own);
		// The one the folder was named after; else one in other letter case.
		const exact = fitting.filter((name) => safeFileName(name) === folder);
		const full = new Map((exact.length > 0 ? exact : fitting).map((name) => [name.toLowerCase(), name]));
		const [name = ""] = full.values();
		return full.size === 1 && !(ownInUse && this.areTwoCourses(name, folder, inUse)) ? name : "";
	}

	/**
	 * Whether a full name and the name of its folder are two courses that share the folder, as
	 * "Intro to C#" and "Intro to C" do. They are when the site has a course of each name (a hidden one
	 * counts, too). Nobody else calls a course "CS 101- Intro"; but when the folder's name is a plain
	 * part of the full one, they are also two when a setting has both, or when a course of the site
	 * ("CSC110 Intro to C") has the folder's name in its names and not the full one. As long as the
	 * site's courses are not known, they may be two.
	 */
	private areTwoCourses(full: string, folder: string, inUse: string[][]): boolean {
		const plain = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
		const [whole, own] = [plain(full), plain(folder)];
		if (whole === own) return false;
		const hasBoth = (list: string[]) => [whole, own].every((name) => list.some((other) => plain(other) === name));
		if (hasBoth(this.allCourses.map((c) => c.name))) return true;
		if (!whole.includes(own)) return false;
		if (this.allCourses.length === 0 && this.lms().configured) return true;
		// As whole words: the "c" in "Chemistry" is not the course "C".
		const words = (name: string) => ` ${name.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
		const site = this.allCourses.map((c) => [c.name, vaultCourseName(this.settings, c)].map(plain));
		return inUse.some(hasBoth) || site.some((names) => names.some((name) => words(name).includes(words(own))) && !names.some((name) => name.includes(whole)));
	}

	/** Markdown files that link to any of `paths` (by resolved link), so their links can be fixed after a move. */
	private linkersOf(paths: string[]): string[] {
		const wanted = new Set(paths);
		const out: string[] = [];
		for (const [source, targets] of Object.entries(this.app.metadataCache.resolvedLinks)) {
			if (Object.keys(targets).some((t) => wanted.has(t))) out.push(source);
		}
		return out;
	}

	/**
	 * Waits (up to `timeoutMs`) until Obsidian has resolved the links of every note, so
	 * {@link linkersOf} sees all of them. Right after startup the index is still being built, and
	 * its first "resolved" event can come before every note is in it.
	 */
	private async waitForLinkIndex(timeoutMs = 30_000): Promise<void> {
		const started = Date.now();
		const ready = () => this.app.vault.getMarkdownFiles().every((f) => this.app.metadataCache.resolvedLinks[f.path] !== undefined);
		while (!ready() && Date.now() - started < timeoutMs) await new Promise((r) => window.setTimeout(r, 200));
	}

	/** Notes whose text links to one of `paths` by its full vault path (`[[path`, `](path`): found without the link index. */
	private async pathLinkersOf(paths: string[]): Promise<string[]> {
		const needles = paths.flatMap((p) => {
			const s = p.replace(/\.md$/, "");
			return [`[[${s}`, `](${s}`, `](<${s}`, `](${encodeURI(s)}`];
		});
		const out: string[] = [];
		for (const file of this.app.vault.getMarkdownFiles()) {
			const md = await this.vault.cached(file);
			if (needles.some((n) => md.includes(n))) out.push(file.path);
		}
		return out;
	}

	/**
	 * Moves a note or folder and keeps links pointing at it. Obsidian rewrites links itself when
	 * "Automatically update internal links" is on; otherwise (and as a safety net) the links in
	 * every note that pointed at a moved note are rewritten here. A rename that only changes
	 * letter case goes through a temporary name, since Windows and macOS see both names as one.
	 */
	private async moveWithLinks(item: TAbstractFile, to: string): Promise<void> {
		const dest = normalizePath(to);
		if (item.path === dest) return;
		const notes = item instanceof TFolder ? this.notesUnder(item) : item instanceof TFile && item.extension === "md" ? [item.path] : [];
		const renames = notes.map((p) => ({ from: p, to: dest + p.slice(item.path.length) }));
		// Links found by the index (any form) plus links by full path found in the text, so a link
		// is fixed even if the index has not caught up yet.
		const linkers = [...new Set([...this.linkersOf(notes), ...(await this.pathLinkersOf(notes))])];
		await this.vault.ensureFolder(dest.split("/").slice(0, -1).join("/"));
		if (item.path.toLowerCase() === dest.toLowerCase()) {
			await this.renameQuietly(item, `${dest}.renaming-${Date.now()}`);
		}
		await this.renameQuietly(item, dest);
		const moved = new Map(renames.map((r) => [r.from, r.to]));
		for (const source of linkers) {
			const file = this.vault.file(moved.get(source) ?? source);
			if (!file) continue;
			await this.vault.process(file, (md) => renames.reduce((text, r) => retargetLinks(text, r.from.replace(/\.md$/, ""), r.to.replace(/\.md$/, "")), md));
		}
	}

	/**
	 * Renames a file or folder without stopping for a dialog. With Obsidian's "Automatically update
	 * internal links" on, Obsidian renames it and rewrites every link itself. With it off (Obsidian's
	 * default), `fileManager.renameFile` stops and asks "Update links?" and waits for a click, which
	 * would stall a bulk move; the file is renamed directly instead and the caller rewrites links.
	 */
	private async renameQuietly(item: TAbstractFile, dest: string): Promise<void> {
		const autoUpdate = (this.app.vault as unknown as { getConfig?(key: string): unknown }).getConfig?.("alwaysUpdateLinks") === true;
		if (autoUpdate) await this.app.fileManager.renameFile(item, dest);
		else await this.app.vault.rename(item, dest);
	}

	private notesUnder(folder: TFolder): string[] {
		const out: string[] = [];
		for (const child of folder.children) {
			if (child instanceof TFolder) out.push(...this.notesUnder(child));
			else if (child instanceof TFile && child.extension === "md") out.push(child.path);
		}
		return out;
	}

	/** Startup: moves the old course notes once (it waits for Obsidian's link index itself). */
	private async migrateCourseNotes(): Promise<void> {
		try {
			const moved = await this.moveCourseNotesIntoFolders();
			this.settings.courseNotesInFolders = true;
			await this.saveSettings();
			if (moved > 0) new Notice(`Lecture Companion moved ${moved} course note${moved === 1 ? "" : "s"} into ${moved === 1 ? "its course folder" : "their course folders"} (links kept).`, 10_000);
		} catch (err) {
			new Notice(`Could not move course notes into their folders: ${(err as Error).message}`, 10_000);
		}
	}

	/**
	 * Moves course notes from before 0.1.19 (`<folder>/<course>.md`, next to the course folder)
	 * into the folder (`<folder>/<course>/<course>.md`). Only notes that have a course folder
	 * beside them, or that carry the plugin's Lectures/Meetings list, are moved; any other note at
	 * the top of the course folder is left alone. Returns how many were moved.
	 */
	async moveCourseNotesIntoFolders(): Promise<number> {
		const roots = [this.settings.courseFolder, ...(this.meetingFolderSeparate() ? [this.settings.meetingFolder] : [])];
		const moves: { file: TFile; dest: string }[] = [];
		for (const root of roots) {
			const folder = this.app.vault.getAbstractFileByPath(normalizePath(root));
			if (!(folder instanceof TFolder)) continue;
			for (const child of [...folder.children]) {
				if (!(child instanceof TFile) || child.extension !== "md") continue;
				const sibling = folder.children.some((c) => c instanceof TFolder && c.name === child.basename);
				const ours = sibling || /^##\s+(Lectures|Meetings)\s*$/m.test(await this.vault.cached(child));
				if (!ours) continue;
				const dest = `${folder.path}/${child.basename}/${child.basename}.md`;
				if (this.vault.file(dest)) continue;
				moves.push({ file: child, dest });
			}
		}
		if (moves.length === 0) return 0;
		await this.waitForLinkIndex();
		const paths = moves.map((m) => m.file.path);
		await this.backupNotes([...paths, ...this.linkersOf(paths)], "move course notes");
		for (const m of moves) await this.moveWithLinks(m.file, m.dest);
		return moves.length;
	}

	/**
	 * Repairs links left pointing at a course folder's old name (see {@link planCourseLinkRepairs}):
	 * only links that are broken now are changed, and every note it edits is backed up first.
	 */
	async repairCourseLinks(): Promise<{ links: number; notes: number }> {
		await this.waitForLinkIndex();
		const roots = [this.settings.courseFolder, ...(this.meetingFolderSeparate() ? [this.settings.meetingFolder] : [])];
		const markdown = this.app.vault.getMarkdownFiles();
		const notes = markdown.map((f) => ({ path: f.path, unresolved: Object.keys(this.app.metadataCache.unresolvedLinks[f.path] ?? {}) }));
		const plans = planCourseLinkRepairs(notes, roots, new Set(markdown.map((f) => f.path)));
		if (plans.length === 0) return { links: 0, notes: 0 };
		await this.backupNotes(plans.map((p) => p.path), "repair course links");
		let links = 0;
		for (const plan of plans) {
			const file = this.vault.file(plan.path);
			if (!file) continue;
			await this.vault.process(file, (md) => plan.swaps.reduce((text, [from, to]) => retargetLinks(text, from, to), md));
			links += plan.swaps.length;
		}
		return { links, notes: plans.length };
	}

	/** Startup, once: repairs links that Rename a course before 0.3.1 left pointing at old folder names. */
	private async repairCourseLinksOnce(): Promise<void> {
		try {
			const r = await this.repairCourseLinks();
			this.settings.courseLinksRepaired = true;
			await this.saveSettings();
			if (r.links > 0) new Notice(`Lecture Companion repaired ${r.links} link${r.links === 1 ? "" : "s"} in ${r.notes} note${r.notes === 1 ? "" : "s"} that still pointed at a course's old folder name (backed up first).`, 12_000);
		} catch (err) {
			new Notice(`Could not repair links to renamed courses: ${(err as Error).message}`, 10_000);
		}
	}

	/**
	 * "Rename a course": renames the course folder and its course note, sets `course:` in its
	 * notes, rewrites links to them, and updates the settings that name the course (a Canvas
	 * alias is added or changed, so new lectures and slide pulls use the new name). What has the
	 * folder's name instead of the course's full one is renamed as well, whichever of them is given
	 * (see {@link fullNameIn}). A note that is set for the course ("Course note overrides") stays its
	 * note, also when it moves with the folder. `skipped` names the notes (or recordings) that could
	 * not be read, renamed or rewritten while the recordings were renamed. `stays` is the name that
	 * this year's course of the site keeps, when it was last year's course that was renamed.
	 */
	async renameCourse(fromName: string, toName: string): Promise<{ moved: boolean; notes: number; attachments: number; skipped: string[]; stays?: string; early?: string[] }> {
		const from = fromName.trim();
		const to = toName.trim();
		if (!from || !to) throw new Error("Both names are needed.");
		if (safeFileName(to) !== to.replace(/\s+/g, " ")) throw new Error(`"${to}" has characters a file name cannot hold (\\ / : * ? " < > | # ^ [ ]).`);
		// By folder: that is what moves, whichever of its names the recording was started with.
		// (A summary of an open note has no course, and safeFileName makes "untitled" of none.)
		const recordedThere = () => !!this.session.course && safeFileName(this.session.course).toLowerCase() === safeFileName(from).toLowerCase();
		if (this.session.isBusy && recordedThere()) throw new Error("Stop the recording of this course first.");
		await this.waitForLinkIndex();
		await this.withSetNotesFollowing(() => this.moveCourseNotesIntoFolders());
		// The courses of the site must be known to save the new name for one; otherwise the next slide
		// pull would file lectures under the site's own title again.
		if (this.lms().configured && this.courses.length === 0) await this.refreshCourses().catch(() => undefined);
		const folderName = safeFileName(from);
		const full = this.fullNameIn(folderName, this.courseNamesInUse(), from);
		const names = full ? [full, folderName] : [from];
		const isOld = (name: string) => names.some((n) => n.toLowerCase() === name.toLowerCase());
		// A meeting can be listed by one of the names only, and its notes can still be in the course folder.
		const roots = names.map((name) => normalizePath(this.folderFor(name)));
		const root = roots.find((r) => this.app.vault.getAbstractFileByPath(`${r}/${folderName}`) instanceof TFolder) ?? normalizePath(this.folderFor(from));
		const oldDir = `${root}/${folderName}`;
		const newDir = `${root}/${safeFileName(to)}`;
		// A lecture of this course is being finished in the background: its note is being written
		// to, and it must not move under that. The work is short; the user tries again.
		const inWork = this.waiting?.working ?? [];
		if (inWork.some(({ entry }) => isOld(entry.course)) || this.waiting?.isWorkingUnder(oldDir)) throw new Error("A lecture of this course is being finished in the background right now. Try again in a moment.");
		const folder = this.app.vault.getAbstractFileByPath(oldDir);
		const isNew = (name: string) => name.toLowerCase() === to.toLowerCase();
		const lineOf = (name: string) => courseNoteOverride(this.settings, { name });
		// This year's course gets the name that last year's has now: they are one course after all. But not when
		// each of them has a note, and not when the rename of last year's is only done again since it failed.
		const past = parseKeyValueLines(this.settings.pastCourses);
		const kept = past.find((line) => isNew(line.key))?.value ?? "";
		// (Its longer name at the site is given instead: "Fall 2026 Biology".)
		const keptAtSite = this.canvasCourseFor(kept);
		const isGiven = [from, folderName].some((name) => name.toLowerCase() === kept.toLowerCase());
		const isSiteName = !isGiven && !!keptAtSite && isOld(vaultCourseName(this.settings, keptAtSite));
		const isOfLastYears = isSiteName || isGiven;
		const joins = isOfLastYears && !folder && this.halfRenamed !== to.toLowerCase() && names.every((name) => (lineOf(name) ?? lineOf(to)) === (lineOf(to) ?? lineOf(name)));
		if (!joins && oldDir.toLowerCase() !== newDir.toLowerCase() && this.app.vault.getAbstractFileByPath(newDir)) throw new Error(`${newDir} already exists.${isOfLastYears && folder ? ` To make them one course, move everything in ${oldDir} there, delete the empty folder and try again.` : ""}`);
		if (joins && isSiteName) return this.renameCourse(kept, to);
		// Every note this rename may change is copied first: the course notes, the notes that link them,
		// and the notes that refer to a recording that will be renamed (by the link index or by their text).
		const backedUp = new Set<string>();
		if (folder instanceof TFolder) {
			const inside = this.notesUnder(folder);
			const { plan } = this.courseAttachmentPlan(from, to, folder);
			const byText = await this.attachmentLinkersOf(plan.map((p) => p.oldName));
			const saved = [...inside, ...this.linkersOf([...inside, ...plan.map((p) => p.file.path)]), ...byText.paths];
			await this.backupNotes(saved, `rename ${from}`);
			// Where each of them is once the course note and folder have moved.
			const oldNote = `${oldDir}/${safeFileName(from)}.md`;
			for (const p of saved) backedUp.add(p === oldNote ? `${newDir}/${safeFileName(to)}.md` : p.startsWith(`${oldDir}/`) ? `${newDir}/${p.slice(oldDir.length + 1)}` : p);
		}
		// What the notes of the course have of each day: a lecture, or only its slides.
		const days = new Map<string, Map<string, DayContent>>();
		for (const path of [...this.notesIn(oldDir), ...parseCourseNotes(this.settings.courseNotes).map((line) => line.path)]) {
			const file = this.vault.file(path);
			// (The days of a note that cannot be read count as lectures.)
			if (file) days.set(path, contentOfDays(file.basename, await this.vault.cached(file).catch(() => ""), this.settings.dateHeading));
		}
		// Settings first, so isMeeting/folderFor/vault names follow the new name from here on.
		const vaultName = (c: CanvasCourse) => vaultCourseName(this.settings, c);
		// The notes with the lectures. For a course of the site, its slides that were filed before its first lecture are none.
		const inFolder = this.notesIn(oldDir);
		// (But when it is renamed once more to the name of last year's, to make them one course, all of them count.)
		const isOnceMore = isOfLastYears && this.halfRenamed !== to.toLowerCase();
		const lecturesFor = (c: CanvasCourse, notes: string[]) => (isOnceMore ? this.lecturesIn(notes) : withoutEarlySlides(this.lecturesIn(notes), notes.map((path) => days.get(path)), c.began));
		// The name that last year's course got can resemble the one that this year's has at the site.
		const similar = this.canvasCourseFor(from);
		const last = similar && lecturesFor(similar, [...inFolder, ...names.flatMap((name) => lineOf(name) ?? [])]).at(-1);
		const found = similar && last && this.isAddedLate(from, last, similar) ? undefined : similar;
		const hasOldName = (c: CanvasCourse) => isOld(vaultName(c)) || (c === found && (isOld(c.courseCode) || names.some((name) => c.name.toLowerCase().includes(name.toLowerCase()))));
		const ofName = this.allCourses.filter((c) => hasOldName(c) && !isNew(vaultName(c)));
		// This year's courses of the same name: they began a long break after the last lecture of the one that
		// is renamed. They keep the name, and all that the settings have for it but last year's note.
		// Lectures of this year in the folder, or in one note with last year's: that is one course that goes on.
		// But each of the two can have a note, one set by the name and one by what the site has.
		const today = toISODate();
		const given = parseKeyValueLines(this.settings.formerCourseNames);
		// The name can be free since another course was renamed, and what the site has for both can still lead to that one's note.
		const other = given.find((line) => isOld(line.key) && !isNew(line.value))?.value;
		const isOther = (c: CanvasCourse) => vaultName(c).toLowerCase() === other?.toLowerCase();
		const isOthers = (c: CanvasCourse, note: string) => {
			if (!other || isOther(c) || note === this.noteSetFor(from, today)) return false;
			// Not when that one's lectures had all ended before the first one in this note.
			const isLater = (this.lecturesIn(this.notesIn(`${root}/${safeFileName(other)}`)).at(-1) ?? "9") < (this.lecturesIn([note])[0] ?? "");
			return note === (lineOf(other) ?? (isLater ? undefined : note));
		};
		// (And this rename may be done again, since the folder could not be moved.)
		const setNotes = [...names, ...(isOfLastYears && !joins ? [to] : [])].flatMap((name) => lineOf(name) ?? []);
		for (const c of ofName) {
			const note = courseNoteOverride(this.settings, c);
			if (note && !isOthers(c, note)) setNotes.push(note);
		}
		const inNotes = setNotes.map((path) => [path]);
		const isOver = (notes: string[], c: CanvasCourse) => afterLongBreak(lecturesFor(c, notes).at(-1), c.began);
		const isAnother = (c: CanvasCourse) => (lecturesFor(c, inFolder).length > 0 ? isOver(inFolder, c) : inNotes.some((n) => isOver(n, c))) && inNotes.every((n) => isOver(n, c) || !afterLongBreak(this.lecturesIn(n)[0], c.began));
		const thisYears = joins || isOld(to) ? [] : ofName.filter((c) => !isOther(c) && isAnother(c)).map((course) => ({ course, name: vaultName(course) }));
		// The renamed one can still go on, when the site has the next one long before it begins.
		const goesOn = [inFolder, ...inNotes].some((n) => thisYears.some(({ course }) => isOver(n, course) && !afterLongBreak(lecturesFor(course, n).at(-1), today)));
		const isThisYears = (course?: CanvasCourse) => thisYears.some((c) => c.course === course);
		// The days with this year's slides that stay in last year's notes. (A set note with nothing else is this year's own.)
		const early = thisYears.flatMap(({ course }) => [inFolder, ...inNotes.filter((n) => isOver(n, course))].flatMap((n) => {
			const lectures = lecturesFor(course, n);
			return this.lecturesIn(n).filter((day) => !lectures.includes(day));
		}));
		const canvasCourse = this.courses.find((c) => isOld(vaultName(c)) && !isThisYears(c)) ?? (isThisYears(found) ? undefined : found);
		// Not for an ordinary name: renaming the "Biology" of last year, which has an alias, leaves the name
		// to the "Biology" that the site has this year.
		const filedThere = full || folderName !== from ? this.courses.filter((c) => isOld(vaultName(c)) && !isThisYears(c)) : [];
		const siteNotes = this.allCourses.map((course) => ({ course, note: courseNoteOverride(this.settings, course), hadName: isNew(vaultName(course)) }));
		// Another course can have the new name already: at the site, in a line of the "Course note overrides",
		// or as a folder in other letter case (then the move fails where the computer takes both for one). A
		// meeting can have it, too.
		const meetingOfName = this.isMeeting(to);
		const lineOfName = lineOf(to);
		const folderOfName = this.vault.coursesInFolder(root).some((n) => isNew(n) && this.app.vault.getAbstractFileByPath(`${root}/${n}`) instanceof TFolder);
		const hasOtherNote = (note: string) => !isOld(to) && (meetingOfName || folderOfName || (lineOfName ?? note) !== note || siteNotes.some((c) => c.hadName && c.note !== note));
		const itsNote = canvasCourse && courseNoteOverride(this.settings, canvasCourse);
		const othersNote = itsNote && isOthers(canvasCourse, itsNote) ? itsNote : undefined;
		const { classSchedule, courseNotes, vocabularyExtra } = this.settings;
		const aliased = renameCourseInSettings(this.settings, names, to);
		if (thisYears.length > 0) {
			for (const { course, name } of thisYears) if (vaultName(course) !== name) setCourseAlias(this.settings, course, name);
			// A course that is over has no classes. Its words are those of this year's, too.
			if (!goesOn) this.settings.classSchedule = classSchedule;
			const words = vocabularyExtra.split("\n");
			this.settings.vocabularyExtra = [...words, ...this.settings.vocabularyExtra.split("\n").filter((line) => !words.includes(line))].join("\n");
			// Last year's note can also be set for what the site has for this year's: the same name or code, or
			// the number. A note that is not made yet, or has a lecture of this year, was set for this year's.
			const siteNames = thisYears.flatMap(({ course }) => [String(course.id), course.name.toLowerCase(), course.courseCode.toLowerCase()]);
			this.settings.courseNotes = withCourseNotesOf(courseNotes, to, (key, path) => {
				if (!isOld(key) && !siteNames.includes(key)) return false;
				if (path.toLowerCase().startsWith(`${oldDir}/`.toLowerCase())) return true;
				return thisYears.some(({ course }) => isOver([path], course)) || (isOld(key) && this.lecturesIn([path]).length === 0 && !!this.vault.file(path));
			}, (key) => goesOn && !isOld(key));
		}
		if ((!aliased || thisYears.length > 0) && canvasCourse) setCourseAlias(this.settings, canvasCourse, to);
		// An alias of another course can have had the same name; this one's own is still the old one then.
		for (const c of filedThere) if (vaultName(c) !== to) setCourseAlias(this.settings, c, to);
		// A course of the site is found in the "Course note overrides" by the site's id, name or code. Where
		// the old name was the site's own, the line with the new one does not lead to the note: the id does.
		for (const { course, note, hadName } of siteNotes) {
			if (!note || !isNew(vaultName(course))) continue;
			const byId = `${course.id} = ${note}`;
			if (courseNoteOverride(this.settings, course) !== note) {
				// Not with the name of another one: its lectures would go into this note, too. The course can
				// have the new name itself already, when only its folder still has the old one.
				if (hadName ? [course.name, course.courseCode].some(isOld) : !hasOtherNote(note)) this.settings.courseNotes = `${byId}\n${this.settings.courseNotes}`;
			} else if (!hadName && isNew(course.name)) {
				// Back at the site's own name, the line with the name is enough again.
				const courseNotes = this.settings.courseNotes.split("\n").filter((line) => line !== byId).join("\n");
				if (courseNoteOverride({ ...this.settings, courseNotes }, course) === note) this.settings.courseNotes = courseNotes;
			}
		}
		// The two are one course now, with the note that this year's has, or else last year's.
		const noteOfBoth = isOnceMore ? lineOf(to) : undefined;
		for (const c of noteOfBoth ? this.allCourses.filter((c) => isNew(vaultName(c)) && !courseNoteOverride(this.settings, c)) : []) this.settings.courseNotes = `${c.id} = ${noteOfBoth}\n${this.settings.courseNotes}`;
		if (canvasCourse) {
			const note = courseNoteOverride(this.settings, canvasCourse);
			// Last year's would use this year's note, by what the site has for both.
			if (note && !lineOf(to) && thisYears.some(({ course }) => courseNoteOverride(this.settings, course) === note)) this.settings.courseNotes += `\n${to} = ${newDir}/${safeFileName(to)}.md`;
			// And here this year's would use last year's, whose rename was an ordinary one: the site had no other course then.
			if (other && othersNote) {
				this.settings.courseNotes = withCourseNotesOf(this.settings.courseNotes, other, (key, path) => path === othersNote && [canvasCourse.name, canvasCourse.courseCode].some((name) => name.toLowerCase() === key));
				past.push({ key: other.toLowerCase(), value: to });
				if (lineOf(to)) this.settings.courseNotes = `${canvasCourse.id} = ${lineOf(to)}\n${this.settings.courseNotes}`;
			}
		}
		const before = past.find((line) => isOld(line.key))?.value ?? (thisYears.length > 0 ? folderName : "");
		// The old names are free now, or this year's. (Joined, they are one more name of the course.)
		const freed = joins || (thisYears.length > 0 && !goesOn) ? [] : names.map((name) => ({ key: name.toLowerCase(), value: to }));
		// (Without the names of a course that is renamed back.)
		const asLines = (lines: { key: string; value: string }[]) => lines.filter((line) => line.value && line.key !== line.value.toLowerCase()).map((line) => `${line.key} = ${line.value}`).join("\n");
		this.settings.pastCourses = asLines([...past.filter((line) => !isOld(line.key) && !isNew(line.key)), { key: to.toLowerCase(), value: before }]);
		this.settings.formerCourseNames = asLines([...given.filter((line) => !isOld(line.key)).map((line) => (isOld(line.value) ? { ...line, value: to } : line)), ...freed]);
		this.halfRenamed = to.toLowerCase();
		for (const name of names) this.reminders.courseRenamed(name, to);
		await this.saveSettings();
		let notes = 0;
		if (folder instanceof TFolder) {
			const note = this.vault.file(`${oldDir}/${safeFileName(from)}.md`);
			await this.withSetNotesFollowing(
				async () => {
					if (note) await this.moveWithLinks(note, `${oldDir}/${safeFileName(to)}.md`);
					await this.moveWithLinks(folder, newDir);
				},
				// Not made yet, or written in other letter case than it has: it would be made in the old folder.
				(path) => {
					if (folder.path !== newDir || !path.toLowerCase().startsWith(`${oldDir}/`.toLowerCase())) return path;
					// Where the computer tells letter case apart, that can be another folder.
					if (this.app.vault.getAbstractFileByPath(path.slice(0, oldDir.length)) instanceof TFolder) return path;
					const inside = path.slice(oldDir.length + 1);
					return `${newDir}/${inside.toLowerCase() === `${folderName}.md`.toLowerCase() ? `${safeFileName(to)}.md` : inside}`;
				},
			);
			const renamed = this.app.vault.getAbstractFileByPath(newDir);
			if (renamed instanceof TFolder) {
				for (const path of this.notesUnder(renamed)) {
					const file = this.vault.file(path);
					if (!file) continue;
					let changed = false;
					await this.vault.changeProperties(file, (fm) => {
						if (typeof fm.course === "string" && isOld(fm.course.trim())) {
							fm.course = to;
							changed = true;
						}
					});
					if (changed) notes++;
				}
			}
		}
		// Lectures of this course that wait for the battery follow the notes to their new paths. The
		// rename events did this already where Obsidian sends one per note; this covers the rest.
		if (folder instanceof TFolder) this.waiting?.rename(oldDir, newDir, to);
		// (Those of this year's course keep its name.)
		const setNote = this.noteSetFor(to, today);
		for (const name of names) this.waiting?.renameCourse(name, to, (path) => thisYears.length === 0 || path === setNote || path.startsWith(`${newDir}/`));
		const attachments = await this.renameCourseAttachments(from, to, newDir, backedUp);
		if (recordedThere() && !this.session.isBusy) this.session.reset();
		this.halfRenamed = "";
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (leaf.view instanceof LectureView) leaf.view.refreshCourses();
		return { moved: folder instanceof TFolder, notes, attachments: attachments.renamed, skipped: attachments.skipped, ...(thisYears[0] ? { stays: thisYears[0].name } : {}), ...(early.length > 0 ? { early: [...new Set(early)].sort() } : {}) };
	}

	/** The notes in the folder at this path; none when there is no folder. */
	private notesIn(dir: string): string[] {
		const folder = this.app.vault.getAbstractFileByPath(dir);
		return folder instanceof TFolder ? this.notesUnder(folder) : [];
	}

	/** The dates of the lectures in these notes, oldest first: a lecture's note has it as its name, a course note in headings. */
	private lecturesIn(paths: string[]): string[] {
		return paths
			.flatMap((path) => {
				const file = this.vault.file(path);
				return file ? [file.basename, ...(this.app.metadataCache.getFileCache(file)?.headings ?? []).map((h) => h.heading)] : [];
			})
			.map((heading) => lectureDateOf(heading, this.settings.dateHeading))
			.filter(Boolean)
			.sort();
	}

	/**
	 * Moves notes, then gives the "Course note overrides" the places where their notes are now, also
	 * when the move fails half-way. `unmade` gives the new place for the path of a note that is not there.
	 */
	private async withSetNotesFollowing(move: () => Promise<unknown>, unmade = (path: string) => path): Promise<void> {
		const files = new Map(parseCourseNotes(this.settings.courseNotes).map(({ path }) => [path, this.vault.file(path)]));
		try {
			await move();
		} finally {
			const courseNotes = withCourseNotesAt(this.settings.courseNotes, (path) => {
				const written = normalizePath(path);
				const now = files.get(path)?.path ?? unmade(written);
				return now === written ? path : now;
			});
			if (courseNotes !== this.settings.courseNotes) {
				this.settings.courseNotes = courseNotes;
				await this.saveSettings();
			}
		}
	}

	/**
	 * Renames the course's recordings (and any other attachment named after the course, e.g.
	 * `<course> <date> <time>.webm`) and points the embeds and links to them at the new names.
	 * Looks in the course folder and at every file its notes embed or link (so recordings kept in
	 * Obsidian's own attachment folder are found too). An existing file of the new name is left alone.
	 *
	 * The new names are worked out and the notes to fix are found (by Obsidian's link index and by
	 * their text) before anything is renamed, so a note that cannot be read leaves every file as it
	 * was; notes not in `backedUp` are copied to the backups first. A note that cannot be read or
	 * rewritten, or a file that cannot be renamed, is skipped and named in `skipped`; the rest go on.
	 */
	private async renameCourseAttachments(from: string, to: string, courseDir: string, backedUp: ReadonlySet<string> = new Set()): Promise<{ renamed: number; skipped: string[] }> {
		const dir = this.app.vault.getAbstractFileByPath(courseDir);
		if (!(dir instanceof TFolder)) return { renamed: 0, skipped: [] };
		const { notes, plan } = this.courseAttachmentPlan(from, to, dir);
		const todo = plan.filter((p) => !this.app.vault.getAbstractFileByPath(p.dest));
		if (todo.length === 0) return { renamed: 0, skipped: [] };
		// Obsidian rewrites links itself when "Automatically update internal links" is on; this is the
		// fallback (and a no-op when it already happened). Notes elsewhere that link the files are fixed
		// too. They are found by their text as well as by Obsidian's link index: the index re-resolves
		// links in the background after each rename, so right now it can still hold the path from
		// before the course folder moved, or already hold the old name as an unresolved link.
		const indexed = new Set([...notes, ...this.linkersOf(todo.map((p) => p.file.path))]);
		const byText = await this.attachmentLinkersOf(todo.map((p) => p.oldName));
		const targets = [...new Set([...indexed, ...byText.paths])];
		const unsaved = targets.filter((p) => !backedUp.has(p));
		if (unsaved.length > 0) await this.backupNotes(unsaved, `rename ${from} recordings`);
		const skipped = byText.unreadable.filter((p) => !indexed.has(p));
		const renamed: { oldName: string; newName: string }[] = [];
		for (const p of todo) {
			if (this.app.vault.getAbstractFileByPath(p.dest)) continue;
			try {
				await this.renameQuietly(p.file, p.dest);
				renamed.push({ oldName: p.oldName, newName: p.newName });
			} catch {
				skipped.push(p.file.path);
			}
		}
		if (renamed.length > 0) {
			for (const path of targets) {
				const file = this.vault.file(path);
				if (!file) continue;
				// In a note found only by its text, a reference that still finds a file by the old name is
				// to another file of that name, and stays.
				const stillResolves = indexed.has(path) ? undefined : (linkpath: string) => this.app.metadataCache.getFirstLinkpathDest(linkpath, path) !== null;
				try {
					await this.vault.process(file, (md) => renameAttachmentRefs(md, renamed, stillResolves));
				} catch {
					skipped.push(path);
				}
			}
		}
		return { renamed: renamed.length, skipped: [...new Set(skipped)] };
	}

	/**
	 * The course's notes, and the files {@link renameCourseAttachments} renames: the ones in the
	 * course folder and the ones its notes embed or link, named after the course. A file whose new
	 * name is another of these files' old name is left out: with "Automatically update internal
	 * links" on, Obsidian would point links at that name, and the other file's rename would then
	 * take them along to its own new name.
	 */
	private courseAttachmentPlan(from: string, to: string, dir: TFolder): { notes: string[]; plan: { file: TFile; oldName: string; newName: string; dest: string }[] } {
		const notes = this.notesUnder(dir);
		const candidates = new Map<string, TFile>();
		const walk = (folder: TFolder): void => {
			for (const child of folder.children) {
				if (child instanceof TFolder) walk(child);
				else if (child instanceof TFile && child.extension !== "md") candidates.set(child.path, child);
			}
		};
		walk(dir);
		for (const path of notes) {
			const file = this.vault.file(path);
			const cache = file ? this.app.metadataCache.getFileCache(file) : null;
			for (const ref of [...(cache?.embeds ?? []), ...(cache?.links ?? [])]) {
				const dest = this.app.metadataCache.getFirstLinkpathDest(ref.link.split("#")[0] ?? "", path);
				if (dest && dest.extension !== "md") candidates.set(dest.path, dest);
			}
		}
		const plan: { file: TFile; oldName: string; newName: string; dest: string }[] = [];
		for (const file of candidates.values()) {
			const newName = renamedAttachment(file.name, from, to);
			if (newName) plan.push({ file, oldName: file.name, newName, dest: normalizePath(`${file.parent?.path ?? ""}/${newName}`) });
		}
		return { notes, plan: plan.filter((p) => !plan.some((q) => q !== p && q.oldName.toLowerCase() === p.newName.toLowerCase())) };
	}

	/**
	 * Notes whose text refers to a file of one of these names (see {@link refersToAttachment}): found
	 * without the link index. A note that cannot be read is skipped and listed in `unreadable`.
	 */
	private async attachmentLinkersOf(names: string[]): Promise<{ paths: string[]; unreadable: string[] }> {
		const paths: string[] = [];
		const unreadable: string[] = [];
		if (names.length === 0) return { paths, unreadable };
		for (const file of this.app.vault.getMarkdownFiles()) {
			try {
				if (refersToAttachment(await this.vault.cached(file), names)) paths.push(file.path);
			} catch {
				unreadable.push(file.path);
			}
		}
		return { paths, unreadable };
	}

	// -------------------------------------------------------------------- notes

	/**
	 * The course as its folder has it: "biology" is "Biology" when that is the folder there is. Windows
	 * and macOS see one folder in the two, Obsidian does not: nothing could be written into the second.
	 */
	courseNamed(typed: string): string {
		const name = typed.trim();
		const file = safeFileName(name);
		const folders = this.vault.coursesInFolder(this.folderFor(name));
		const folder = !name || folders.includes(file) ? undefined : folders.find((f) => f.toLowerCase() === file.toLowerCase());
		return folder ? this.courseInFolder(folder) : name;
	}

	/** Where a lecture goes. `ofSite`: slides that the course site has for this course, which can come long before its first lecture. */
	noteTargetFor(typed: string, date: string, ofSite = false): NoteTarget {
		const course = this.courseNamed(typed);
		const s = this.settings;
		if (s.noteMode === "per-course-section") {
			return { path: this.noteSetFor(course, date, ofSite) ?? courseNotePath(this.folderFor(course), course), parentHeading: dateHeading(s.dateHeading, date) };
		}
		return { path: lectureNotePath(this.folderFor(course), course, date) };
	}

	/** Creates the lecture note skeleton (and the course note link) when missing. `course` is the vault name (alias); `ofSite` as in {@link noteTargetFor}. */
	async ensureLectureNote(typed: string, date: string, ofSite = false): Promise<NoteTarget> {
		const course = this.courseNamed(typed);
		const target = this.noteTargetFor(course, date, ofSite);
		// Course notes carry no H1 either: the file name is the title.
		if (target.parentHeading) {
			await this.vault.createIfMissing(target.path, "");
			return target;
		}
		await this.vault.createIfMissing(target.path, renderLectureNote({ course, date, kind: this.noteKind(course) }));
		await this.ensureCourseLink(course, date, target.path);
		return target;
	}

	/** Makes sure the course note (`Courses/<course>.md`) lists this lecture under `## Lectures` → `### <date>` (`## Meetings` for a meeting series). Idempotent. */
	async ensureCourseLink(course: string, date: string, lecturePath: string, summary?: string, before = ""): Promise<void> {
		const meeting = this.isMeeting(course);
		const coursePath = courseNotePath(this.folderFor(course), course);
		const link = `[[${lecturePath.replace(/\.md$/, "")}|${date} ${meeting ? "meeting" : "lecture"}]]`;
		// The day's one-sentence summary goes after the link, so the course note reads as an outline.
		const sentence = summary ? oneLineSummary(summary) : null;
		const f = this.vault.file(coursePath) ?? (await this.vault.write(coursePath, ""));
		// After a rename Obsidian writes the link in its shortest form ("[[2026-03-02 Enzymes|2026-03-02 lecture]]"): that line is the lecture's, too.
		const isLecture = (to: string): boolean => this.app.metadataCache.getFirstLinkpathDest(to, coursePath)?.path === normalizePath(lecturePath);
		await this.vault.process(f, (md) => {
			const there = md.includes(link) ? link : ([...md.matchAll(/^\s*[-*+]\s+(\[\[([^\]|#]+)(?:\|[^\]]*)?\]\])/gm)].find((m) => isLecture(m[2] ?? ""))?.[1] ?? link);
			const out = ensureTodoSection(addLectureLink(md, date, there, meeting ? "## Meetings" : "## Lectures"));
			return sentence ? setLectureLinkSummary(out, there, sentence, oneLineSummary(before)) : out;
		});
	}

	/** Moves task lines into the course note's `## TODO` section. Returns how many were added. */
	async addCourseTodos(course: string, todos: string[], again = false): Promise<number> {
		if (todos.length === 0) return 0;
		const coursePath = courseNotePath(this.folderFor(course), course);
		const f = this.vault.file(coursePath) ?? (await this.vault.write(coursePath, ""));
		let added = 0;
		await this.vault.process(f, (md) => {
			const out = addTodos(md, todos, again);
			added = (out.match(/^- \[[ xX]\]/gm)?.length ?? 0) - (md.match(/^- \[[ xX]\]/gm)?.length ?? 0);
			return out;
		});
		return Math.max(0, added);
	}

	/**
	 * Adds the bullets under a lecture summary's "Announcements and deadlines" to the course note's
	 * `## TODO` section, as unchecked checkboxes with a link back to the lecture (`target`). What is
	 * already there, and what the student ticked or deleted, is not added again (the rule is in
	 * core/deadlines). `summary.previous`: the Summary section this summary replaced. Returns how
	 * many were added.
	 */
	async addLectureDeadlines(course: string, target: NoteTarget, summary: Omit<DeadlineSource, "lecture">): Promise<number> {
		// Nothing announced: the course note is not touched (nor created).
		if (deadlineBullets(summary.summary).length === 0) return 0;
		// A lecture kept as a date section sits in the note that is its course note (the course's own,
		// one set under "Course notes", or any note the summary command was run on): the list goes
		// there, and no other note is made for it.
		const coursePath = target.parentHeading ? normalizePath(target.path) : courseNotePath(this.folderFor(course), course);
		const lecture = lectureLinkTarget(target);
		// What every earlier summary of this lecture offered, not only the one being replaced: an item
		// the student deleted stays deleted when a summary in between left it out.
		const record = this.vault.deadlineRecord();
		const source: DeadlineSource = { ...summary, lecture, offered: record.offered(lecture) };
		const f = this.vault.file(coursePath) ?? (await this.vault.write(coursePath, ""));
		let added = 0;
		await this.vault.process(f, (md) => {
			const out = addDeadlines(md, source);
			added = out.added;
			return out.markdown;
		});
		record.remember(lecture, summary.summary);
		return added;
	}

	/** "Move tasks from this note to the course TODO": pulls task lines out of the open note's My notes section. */
	async moveTodosFromNote(path: string): Promise<void> {
		const course = await this.seriesOfNote(path);
		if (!course) {
			new Notice("Cannot tell which course this note belongs to (no course in frontmatter or folder).");
			return;
		}
		const target: NoteTarget = { path };
		let todos: string[] = [];
		const lecture = this.dayOf(path) ? this.vault.file(path) : null;
		if (lecture) {
			await this.vault.process(lecture, (md) => {
				const taken = takeOwnTodos(md);
				todos = taken.todos;
				return taken.markdown;
			});
		} else {
			// Only up to the next heading: in a course note the other days and the TODO list itself come after it.
			const found = extractTodos((await this.vault.readSection(target, SECTION_MY_NOTES)) ?? "");
			todos = found.todos;
			if (todos.length > 0) await this.vault.writeSection(target, SECTION_MY_NOTES, found.remaining, "replace");
		}
		if (todos.length === 0) {
			new Notice("No task lines found under My notes.");
			return;
		}
		const added = await this.addCourseTodos(course, todos, true);
		new Notice(`${todos.length} task${todos.length === 1 ? "" : "s"} moved to ${courseNotePath(this.folderFor(course), course)} (${added} new).`);
	}

	/** Rebuilds the course note's lecture list from the notes on disk (and converts the old per-date layout). */
	async rebuildCourseIndex(course: string): Promise<number> {
		const coursePath = courseNotePath(this.folderFor(course), course);
		const existing = this.vault.file(coursePath);
		if (existing && !this.isMeeting(course)) await this.vault.process(existing, (md) => migrateCourseIndex(md));
		const paths = this.vault.lectureNotePaths(this.folderFor(course), course).filter((p) => this.dayOf(p)).sort();
		for (const p of paths) {
			const date = this.dayOf(p);
			const summary = (await this.vault.readSection({ path: p }, SECTION_SUMMARY)) ?? "";
			await this.ensureCourseLink(course, date, p, summary);
		}
		return paths.length;
	}

	/** The day of a lecture's own note (see `lectureDay`); "" for any other note. */
	dayOf(path: string): string {
		const file = this.vault.file(path);
		return file ? lectureDay(this.app, file) : "";
	}

	/** Where the sections of the lecture in this note are: a lecture's own note is used as it is, whatever it is called. */
	targetForExistingNote(path: string): NoteTarget {
		const file = this.vault.file(path);
		const headings = (file && this.app.metadataCache.getFileCache(file)?.headings) ?? [];
		// One whose properties are gone is known by its sections.
		const hasSections = this.settings.noteMode === "per-lecture" && [SECTION_SUMMARY, SECTION_TRANSCRIPT].every((s) => headings.some((h) => h.level === 2 && h.heading === s));
		if (this.dayOf(path) || hasSections) return { path };
		// A note with a section for each lecture: the one the cursor is in, else today's, else the last.
		const template = this.settings.dateHeading;
		const { today, level, days } = this.lectureHeadings(headings);
		const cursor = this.app.workspace.getActiveFile()?.path === path ? (this.app.workspace.activeEditor?.editor?.getCursor().line ?? -1) : -1;
		const day = days.filter((h) => h.position.start.line <= cursor).at(-1) ?? days.find((h) => lectureDateOf(h.heading, template) === toISODate()) ?? days.at(-1);
		return { path, parentHeading: day ? `${"#".repeat(level)} ${day.heading}` : today };
	}

	/** The headings of the lectures in a course note, and today's as it would be. */
	private lectureHeadings(headings: readonly HeadingCache[]): { today: string; level: number; days: HeadingCache[] } {
		const template = this.settings.dateHeading;
		const today = dateHeading(template, toISODate());
		const level = /^#+/.exec(today)?.[0].length ?? 2;
		return { today, level, days: headings.filter((h) => h.level === level && lectureDateOf(h.heading, template)) };
	}

	/** The lecture whose missing parts are to be transcribed by hand. In a course note the cursor is seldom in it: then the last one that has any. */
	private async targetWithGaps(path: string): Promise<NoteTarget> {
		const target = this.targetForExistingNote(path);
		const missing = async (of: NoteTarget): Promise<boolean> => hasGaps((await this.vault.readSection(of, SECTION_TRANSCRIPT)) ?? "");
		if (!target.parentHeading || (await missing(target))) return target;
		const file = this.vault.file(path);
		const { level, days } = this.lectureHeadings((file && this.app.metadataCache.getFileCache(file)?.headings) ?? []);
		for (const day of days.reverse()) {
			const other = { path, parentHeading: `${"#".repeat(level)} ${day.heading}` };
			if (await missing(other)) return other;
		}
		return target;
	}

	// ------------------------------------------------------------------ 0.2.0

	/**
	 * Words whisper should spell right in this course: the course name and code, its teachers
	 * (Canvas), the extra words from settings, distinctive terms from this lecture's slides (else
	 * the most recent lecture that has slide text), and terms defined in recent summaries.
	 */
	async courseVocabulary(course: string, target: NoteTarget): Promise<string[]> {
		const names = [course];
		const canvasCourse = this.isMeeting(course) ? undefined : this.canvasCourseFor(course);
		if (canvasCourse) names.push(canvasCourse.courseCode, ...(canvasCourse.teachers ?? []));
		names.push(...extraVocabulary(this.settings.vocabularyExtra, course));
		const earlier = this.vault
			.lectureNotePaths(this.folderFor(course), course)
			.filter((p) => this.dayOf(p) && p !== target.path)
			.sort()
			.reverse();
		let slideText = cleanTranscript((await this.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		const defined: string[] = [];
		for (const [i, path] of earlier.slice(0, 8).entries()) {
			const md = await this.vault.read(path).catch(() => "");
			if (!/^>/m.test(slideText) && i < 3) slideText = cleanTranscript(sectionBody(md, SECTION_SLIDES) ?? "", false);
			defined.push(...definedTerms(sectionBody(md, SECTION_SUMMARY) ?? ""));
		}
		// Only the extracted slide text (the folded callout), not the deck links and Canvas labels.
		const calloutText = slideText.split("\n").filter((l) => l.startsWith(">")).join("\n");
		return buildVocabulary({ names: names.filter(Boolean), defined, slideText: calloutText });
	}

	/**
	 * Puts the text of the decks the student added to the Slides section under them, where it is
	 * missing (see core/own-slides). Returns the files no text could be read from; it never fails:
	 * the lecture is finished without that text.
	 */
	async readOwnDecks(target: NoteTarget, canWrite: () => boolean = () => true): Promise<string[]> {
		if (!this.settings.readOwnSlides) return [];
		const unread: string[] = [];
		const slides = await this.vault.readSection(target, SECTION_SLIDES).catch(() => null);
		for (const link of decksWithoutText(slides ?? "")) {
			const file = this.app.metadataCache.getFirstLinkpathDest(link, target.path);
			if (!file) continue;
			try {
				const text = await extractSlideText(file.name, await this.app.vault.readBinary(file), { loadPdfJs: () => loadPdfJs() as Promise<PdfJsLike> });
				if (!usableDeckText(text)) {
					unread.push(file.name);
					continue;
				}
				// Reading a long deck takes a moment: the note may be another one's by now, or gone.
				if (!canWrite()) return unread;
				await this.vault.rewriteSection(target, SECTION_SLIDES, (section) => addDeckText(section(SECTION_SLIDES) ?? "", link, file.basename, text));
			} catch {
				unread.push(file.name);
			}
		}
		return unread;
	}

	/** "Link transcript paragraphs to slides in this note": reads the student's own decks first, then says how it went. */
	async linkSlidesCommand(target: NoteTarget): Promise<void> {
		const unread = await this.readOwnDecks(target);
		if (unread.length > 0) new Notice(t("slides.unread", { list: unread.join(", ") }), 10_000);
		await this.alignSlidesInNote(target, true);
	}

	/**
	 * Adds slide links to the note's transcript paragraphs (see core/align). Returns how many.
	 * The note is read and written in one step and is never created: the waiting list calls this
	 * right after it asked whether it may write, and a note that is deleted or renamed in that
	 * moment must not be made again at its old path from a transcript read earlier.
	 */
	async alignSlidesInNote(target: NoteTarget, verbose: boolean): Promise<number> {
		const found: { links: number | null } = { links: null };
		await this.vault.rewriteSection(target, SECTION_TRANSCRIPT, (section) => {
			const transcript = section(SECTION_TRANSCRIPT) ?? "";
			const slides = section(SECTION_SLIDES) ?? "";
			if (!/--- (?:Page|Slide) \d+ ---/.test(slides)) return null;
			const aligned = alignTranscriptToSlides(transcript, slides);
			found.links = aligned.links;
			return aligned.text.trim() !== transcript.trim() ? aligned.text : null;
		});
		const links = found.links;
		if (links === null) {
			if (verbose) new Notice(t("slides.noText"), 8000);
			return 0;
		}
		if (verbose) new Notice(links === 0 ? t("slides.linkedNone") : t(links === 1 ? "slides.linkedOne" : "slides.linked", { count: links }), 6000);
		return links;
	}

	/** Puts a ⭐ / ❓ mark in the live transcript (command and panel button). */
	markMoment(kind: MarkKind): void {
		const mark = this.session.mark(kind);
		if (mark) new Notice(t(kind === "important" ? "notice.markedImportant" : "notice.markedConfusing", { time: formatTimestamp(mark.at) }), 2500);
	}

	/**
	 * Puts a note the student typed into the live transcript (the panel's box). `at`: the recording
	 * time it belongs to. False when it was not taken (no recording runs, or nothing was typed).
	 * No notice: the line shows in the panel's transcript at once.
	 */
	typeNote(text: string, at?: number): boolean {
		return this.session.note(text, at) !== null;
	}

	/**
	 * "Insert the current recording time": writes `**[23:10]** ` at the cursor, so a line typed
	 * straight into My notes plays the recording from there when it is clicked. Nothing that is
	 * selected is replaced.
	 */
	insertRecordingTime(editor: Editor): void {
		const text = recordingTimeInsert(this.session.status, this.session.recordedSec);
		if (text === null) {
			new Notice(t("notice.noRecordingTime"), 6000);
			return;
		}
		const at = editor.getCursor("from");
		editor.replaceRange(text, at);
		editor.setCursor({ line: at.line, ch: at.ch + text.length });
	}

	/** The class-time prompt's Record button: opens the panel with the course and today's date, and starts. */
	async recordNow(course: string): Promise<void> {
		if (!this.session.canRecord) {
			new Notice(t("notice.recordingRuns"));
			return;
		}
		const view = await this.activateView();
		if (!view) return;
		await view.recordFor(course, toISODate());
	}

	/** "Ask about this lecture": opens Local Vault Agent's chat about the note, when it is installed. */
	askAboutLecture(path: string): void {
		const lva = this.localVaultAgentApi();
		if (typeof lva?.openChatAbout !== "function") {
			new Notice("Asking about a lecture needs the Local Vault Agent plugin (installed and enabled).", 8000);
			return;
		}
		try {
			void Promise.resolve(lva.openChatAbout(path)).catch((err: Error) => new Notice(`Local Vault Agent: ${err.message}`, 8000));
		} catch (err) {
			new Notice(`Local Vault Agent: ${(err as Error).message}`, 8000);
		}
	}

	/** Local Vault Agent's API object, when that plugin is installed and enabled. */
	localVaultAgentApi(): LocalVaultAgentApi | undefined {
		const plugins = (this.app as unknown as { plugins?: { plugins?: Record<string, { api?: unknown } | undefined> } }).plugins?.plugins;
		const api = plugins?.["local-vault-agent"]?.api;
		return api && typeof api === "object" ? api : undefined;
	}

	/** Writes `<course folder>/Review <from>–<to>.md` from the lectures' summaries (and an optional model-written overview). */
	async makeReviewNote(course: string, from: string, to: string, overview: boolean): Promise<{ path: string; lectures: number }> {
		const name = course.trim();
		if (!name) throw new Error("Choose a course.");
		const listed = lecturesInRange(this.lectureIndex.list(name), from, to);
		const lectures: { path: string; date: string; summary: string; transcript: string }[] = [];
		for (const l of listed) {
			const md = await this.vault.read(l.path).catch(() => "");
			// The transcript is read for the moments the student marked (⭐ / ❓) only.
			lectures.push({ path: l.path, date: l.date, summary: sectionBody(md, SECTION_SUMMARY) ?? "", transcript: sectionBody(md, SECTION_TRANSCRIPT) ?? "" });
		}
		if (lectures.length === 0) throw new Error(`No lecture notes of ${name} between ${from || "the start"} and ${to || "today"}.`);
		const input = { course: name, from: from || (lectures[0]?.date ?? ""), to: to || toISODate(), lectures };
		let text: string | undefined;
		if (overview) {
			const s = this.settings;
			text = stripThinkTags(
				await this.llm().chat({ model: this.chatModel(), messages: buildReviewOverviewMessages(input, undefined, s.summaryLanguage), options: { num_ctx: s.numCtx, temperature: 0.3 }, keep_alive: "10m", think: false }),
			).trim();
		}
		const first = reviewNotePath(`${normalizePath(this.folderFor(name))}/${safeFileName(name)}`, input.from, input.to);
		const note = buildReviewNote({ ...input, overview: text });
		// One that is there may hold the student's answers: it stays, and the new one gets a number.
		let path = first;
		for (let n = 2; this.vault.file(path) && (await this.vault.read(path)) !== note; n++) path = first.replace(/\.md$/, ` ${n}.md`);
		await this.vault.write(path, note);
		return { path, lectures: lectures.length };
	}

	// ------------------------------------------------------------------ 0.3.0

	openSettings(): void {
		const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
		setting?.open();
		setting?.openTabById(this.manifest.id);
	}

	/** "Canvas" or "Moodle", for messages. */
	lmsName(): string {
		return this.settings.lms === "moodle" ? "Moodle" : this.settings.lms === "canvas" ? "Canvas" : "the course site";
	}

	/** A part of the setup changed: the panel's hint is looked at again. */
	setupChanged(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (leaf.view instanceof LectureView) void leaf.view.checkSetup();
	}

	openSetup(): void {
		if (!this.settings.setupShown) {
			this.settings.setupShown = true;
			void this.saveSettings();
		}
		new SetupModal(this.app, this).open();
	}

	openReport(summary?: string): void {
		new ReportModal(this.app, this, summary).open();
	}

	/** Vault-relative folder of the plugin's backups. */
	private backupRoot(): string {
		return `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/backups`;
	}

	/**
	 * Copies notes into the plugin's backups folder before a bulk move or rename, keeping the
	 * newest backups only. A failure stops the operation: nothing is moved without a copy.
	 */
	async backupNotes(paths: string[], reason: string): Promise<string | null> {
		const files = [...new Set(paths)].filter((p) => this.vault.file(p));
		if (files.length === 0) return null;
		const adapter = this.app.vault.adapter;
		const plan = backupPlan(files, this.backupRoot(), backupStamp(), reason);
		for (const c of plan.copies) {
			const dir = c.to.split("/").slice(0, -1).join("/");
			if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
			await adapter.write(c.to, await this.vault.read(c.from));
		}
		try {
			const listed = await adapter.list(this.backupRoot());
			for (const name of backupsToPrune(listed.folders.map((f) => f.split("/").pop() ?? f))) await adapter.rmdir(`${this.backupRoot()}/${name}`, true);
		} catch {
			// pruning is best effort
		}
		new Notice(t("notice.backup", { count: files.length, s: files.length === 1 ? "" : "s", folder: plan.folder }), 6000);
		return plan.folder;
	}

	/** Shows the backups folder in the system file manager (desktop). */
	async revealBackups(): Promise<void> {
		const root = this.backupRoot();
		if (!(await this.app.vault.adapter.exists(root))) {
			new Notice("No backups yet: they are made before course notes are moved or a course is renamed.");
			return;
		}
		const full = `${this.vault.pluginDir(this.manifest.id, this.manifest.dir)}/backups`;
		const shell = (window.require?.("electron") as { shell?: { openPath(p: string): Promise<string> } } | undefined)?.shell;
		if (shell) await shell.openPath(full);
		else new Notice(`Backups are in ${root}`, 10_000);
	}

	/** Captions or a transcript that exists already become the lecture note; the video's address goes into its properties. */
	async importCaptions(course: string, date: string, segments: TranscriptSegment[], video: string): Promise<NoteTarget | undefined> {
		return this.session.importTranscript(course, date, segments, async (target) => {
			const file = target.parentHeading ? null : this.vault.file(target.path);
			if (!file || !video) return;
			await this.vault.changeProperties(file, (fm) => {
				// The first video stays: the times of the transcript above belong to it.
				fm[VIDEO_PROPERTY] ??= video;
			});
		});
	}

	/** Writes the course's flashcards as a file Anki imports, next to the course note, and shows it in the file manager. */
	async exportAnki(course: string): Promise<void> {
		const paths = new Set(this.api.lectures(course).map((l) => l.path));
		paths.add(this.noteTargetFor(course, toISODate()).path);
		paths.add(courseNotePath(this.folderFor(course), course));
		const notes: AnkiNote[] = [];
		let lectures = 0;
		for (const path of paths) {
			const file = this.vault.file(path);
			if (!file) continue;
			const cards = flashcardsOfNote(await this.vault.cached(file));
			if (cards.length > 0) lectures++;
			notes.push(...cards.map((c) => ({ ...c, date: this.dayOf(path) || (/(\d{4}-\d{2}-\d{2})/.exec(file.name)?.[1] ?? "") })));
		}
		if (notes.length === 0) {
			new Notice(t("notice.noFlashcards", { course, command: t("cmd.makeFlashcards") }), 10_000);
			return;
		}
		const name = safeFileName(course);
		const path = normalizePath(`${this.folderFor(course)}/${name}/${name} flashcards for Anki.txt`);
		// Not through the vault: Obsidian does not index .txt files, and the export is made anew each time.
		await this.app.vault.adapter.write(path, ankiFile(course, notes));
		new Notice(t("notice.ankiWritten", { count: notes.length, lectures, path }), 15_000);
		const adapter = this.app.vault.adapter;
		const shell = (window.require?.("electron") as { shell?: { showItemInFolder(p: string): void } } | undefined)?.shell;
		if (adapter instanceof FileSystemAdapter) shell?.showItemInFolder(adapter.getFullPath(path));
	}

	/** Right after it was switched on nothing is to be seen of the plugin but an icon: said until the checklist was open once. */
	private offerSetup(): void {
		const frag = createFragment();
		frag.createDiv({ text: t("notice.welcome") });
		const button = frag.createDiv({ cls: "lc-inbox-buttons" }).createEl("button", { text: t("notice.welcomeButton"), cls: "mod-cta" });
		const notice = new Notice(frag, 30_000);
		button.addEventListener("click", () => {
			notice.hide();
			// The panel opens it the first time; it may have been opened and closed since the notice came.
			const again = this.settings.setupShown;
			void this.activateView().then(() => again && this.openSetup());
		});
	}

	/** After the first summary with questions, once: that there are flashcards. */
	offerFlashcards(target: NoteTarget, summary: string): void {
		if (this.settings.flashcards || this.settings.flashcardsOffered || extractReviewQuestions(summary).length === 0) return;
		this.settings.flashcardsOffered = true;
		void this.saveSettings();
		const frag = createFragment();
		frag.createDiv({ text: t("notice.offerCards") });
		const button = frag.createDiv({ cls: "lc-inbox-buttons" }).createEl("button", { text: t("notice.offerCardsButton"), cls: "mod-cta" });
		const notice = new Notice(frag, 30_000);
		button.addEventListener("click", () => {
			notice.hide();
			this.flashcardsFor(target);
		});
	}

	private flashcardsFor(target: NoteTarget): void {
		void this.activateView();
		this.session.makeFlashcards(target).catch((err: Error) => {
			if (!isAbortError(err)) new Notice(t("notice.flashcardsFailed", { reason: reasonOf(err) }), 10_000);
		});
	}

	/**
	 * The notice for a recording or a file that ended with an error. When the transcript is in the
	 * note and only the summary is missing, it says that, not that the lecture failed: it is what
	 * everyone sees who records before a chat model is set up.
	 */
	sayEnded(err: Error, failed: string): void {
		const { onlySummaryMissing, target } = this.session;
		if (!onlySummaryMissing || !target) new Notice(failed, 10_000);
		else if (err.name === "AbortError") noteWritten(this, t("notice.lectureWritten", { path: target.path }), target.path);
		else noteWritten(this, t("notice.writtenNoSummary", { path: target.path, reason: reasonOf(err) }), target.path, 15_000);
	}

	/** Opens GitHub's new-issue page for a suggestion; the user writes and posts it, or not. */
	openFeedback(): void {
		window.open(`${REPO_URL}/issues/new?title=${encodeURIComponent("Suggestion: ")}`);
	}

	/** "Try a sample": a lecture note with transcript, slides (a small generated PDF) and summary, no setup needed. */
	async createSample(): Promise<void> {
		const date = toISODate();
		const path = lectureNotePath(this.settings.courseFolder, SAMPLE_COURSE, date);
		const deckPath = normalizePath(`${this.settings.courseFolder}/${SAMPLE_COURSE}/attachments/${SAMPLE_DECK}`);
		if (!this.vault.file(deckPath)) await this.vault.createBinary(deckPath, new TextEncoder().encode(samplePdf()).buffer);
		if (!this.vault.file(path)) await this.vault.write(path, sampleLectureNote(date));
		await this.ensureCourseLink(SAMPLE_COURSE, date, path);
		await this.alignSlidesInNote({ path }, false).catch(() => 0);
		await this.vault.open(path);
		// A real summary when a chat model answers; the hand-written example otherwise.
		const ready = await Promise.race([this.llm().version().then(() => true, () => false), new Promise<boolean>((r) => window.setTimeout(() => r(false), 2500))]);
		if (ready && !this.session.isBusy) {
			new Notice(t("notice.sampleSummarizing"), 6000);
			await this.session.summarize({ path }, { course: SAMPLE_COURSE, date }).catch(() => undefined);
		} else new Notice(t("notice.sampleWritten", { path }), 6000);
	}

	/** Downloads a media file from a direct link (no streaming-site extraction) for transcription. */
	async downloadMedia(url: string, onStatus?: (m: string) => void): Promise<{ name: string; bytes: ArrayBuffer }> {
		if (!isHttpUrl(url)) throw new Error(t("notice.urlBad"));
		const name = mediaFileName(url);
		onStatus?.(t("notice.urlDownloading", { name }));
		const res = await requestUrl({ url: url.trim(), method: "GET", throw: false });
		if (res.status < 200 || res.status >= 300) throw new Error(t("err.linkAnswered", { status: res.status }));
		const type = Object.entries(res.headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
		if (!isMediaResponse(type, url)) throw new Error(t("notice.urlNotMedia", { type: type || t("err.unknownType") }));
		return { name: mediaFileName(url, type), bytes: res.arrayBuffer };
	}

	/**
	 * A recording that was cut off (Obsidian quit or crashed while it ran): its audio is on disk
	 * already; the note gets the embed if it is missing and a line for what was not transcribed,
	 * and the user is told once. `force`: a new recording is about to take the journal's slot, so
	 * what is in it is finished now (see `recoverInterrupted`).
	 */
	recoverInterruptedRecording(force = false): Promise<void> {
		// One after the other: a look that was put off can come just when Record is pressed.
		const look = this.looking.then(() => this.lookForInterrupted(force));
		this.looking = look.catch(() => undefined);
		return look;
	}

	private async lookForInterrupted(force: boolean): Promise<void> {
		for (let tries = 1; ; tries++) {
			try {
				const held = await this.putBackCutNotes(this.failedLooks >= HELD_LOOKS);
				await this.finishInterrupted(force);
				// Its text goes into it with the next write of the plugin; until then the student sees an empty note.
				if (held) throw held;
				this.failedLooks = 0;
				this.told.clear();
				return;
			} catch (err) {
				if (this.failedLooks === 0 && tries === 1) logError(`A note or a recording that was cut off cannot be finished yet: ${(err as Error).message}`);
				if (this.unloaded) return;
				if (!force) return this.lookFailed();
				if (tries < HELD_LOOKS) {
					await new Promise((resolve) => window.setTimeout(resolve, HELD_PAUSE_MS));
					continue;
				}
				// The next recording takes the journal's slot, and nothing would know of this one any more.
				const entry = this.vault.journal().read();
				if (entry) this.tellUnfinished(entry);
				return this.lookFailed();
			}
		}
	}

	/** Notes that a write which was cut off has emptied get their text back. Answers why one of them could not, and tells (`tell`) the student. */
	private async putBackCutNotes(tell: boolean): Promise<Error | null> {
		const { restored, held } = await this.vault.restoreUnfinished();
		for (const path of restored) logError(`A write of ${path} was cut off; the note has its text again.`);
		if (tell) for (const { path, error } of held) this.tellOnce(path, t("notice.noteHeld", { note: path, reason: error.message }));
		return held.length > 0 ? new Error(held.map(({ path, error }) => `${path}: ${error.message}`).join("; ")) : null;
	}

	/** Looks again soon, and after a while less often. */
	private lookFailed(): void {
		this.failedLooks++;
		if (this.failedLooks > HELD_LOOKS) {
			const entry = this.session.ownsJournal ? null : this.vault.journal().read();
			if (entry) this.tellUnfinished(entry);
		}
		this.lookAgain(this.failedLooks > HELD_LOOKS ? HELD_LOOK_MS : CLOSING_LOOK_MS);
	}

	/** The recording is in the vault, and its note cannot be written: the student is told where it is, and what they typed. */
	private tellUnfinished(entry: OpenRecording): void {
		const message = recoveryNotice({ entry, audioKept: entry.audioPath !== "", audioBytes: 0, noteFound: false, noteHeld: true, hasTranscript: false, embedAdded: false, gapAdded: false, ...(entry.typed ? { typedLost: entry.typed } : {}) }, "");
		if (message) this.tellOnce(entry.run ?? entry.audioPath, message);
	}

	private tellOnce(what: string, message: string): void {
		if (this.told.has(what)) return;
		this.told.add(what);
		new Notice(message, 0);
	}

	/** The waiting list stays away until then (the journal's slot is taken) and is looked at right after. */
	private lookAgain(ms: number): void {
		if (this.unloaded) return;
		window.clearTimeout(this.nextLook);
		this.nextLook = window.setTimeout(() => {
			// A file is being transcribed into the very note: its next write would take out again what is written now.
			const { target, isLive, ownsJournal } = this.session;
			if (isLive && !ownsJournal && target && this.vault.journal().read()?.notePath === target.path) return this.lookAgain(ms);
			void this.recoverInterruptedRecording().then(() => {
				if (this.waitingStarted && this.vault.journal().read() === null) void this.waiting?.run();
			});
		}, ms);
	}

	/** Finishes the recording that is in the journal, if it is not one that runs. */
	private async finishInterrupted(force: boolean): Promise<void> {
		const result = await recoverInterrupted(
			this.vault.journal(),
			{
				fileSize: (path) => this.vault.fileSize(path),
				readSection: (target, heading) => this.vault.readSection(target, heading),
				writeSection: (target, heading, body) => this.vault.writeSection(target, heading, body, "replace"),
				noteExists: (path) => this.vault.file(path) !== null,
				removeFile: (path) => this.vault.removeFile(path),
				// The look that was put off below can come after the next recording has been started.
				recordingNow: () => this.session.ownsJournal,
			},
			Date.now(),
			{ force },
		);
		if (result === "closing") {
			// The version of the plugin that was just unloaded is still saving it: look again in a moment.
			return this.lookAgain(CLOSING_LOOK_MS);
		}
		// What the recording holds and the note does not is written from it by itself, like the rest of
		// a lecture that was stopped properly.
		const later = result !== null && result.audioKept && result.noteFound && this.waiting !== undefined;
		if (result && later) {
			const e = result.entry;
			this.waiting?.add({ path: e.notePath, ...(e.parentHeading ? { parentHeading: e.parentHeading } : {}), course: e.course, date: e.date, owed: { transcript: true, slides: true, summary: this.settings.summarizeOnStop } });
		}
		const battery = batteryRulesApply(batteryPolicy(this.settings), this.battery?.reading() ?? null);
		const cutOff = (entry: { path: string; course: string; date: string }): string => t(battery ? "notice.recoveredBattery" : "notice.recovered", { lecture: lectureLabel(entry) });
		// On Windows the window that closes is often still there long enough to save the recording itself.
		for (const e of this.waiting?.takeCutOff() ?? []) {
			// Said below: the window was gone before it had saved the recording that it had put on the list.
			if (result && e.path === result.entry.notePath && e.parentHeading === result.entry.parentHeading) continue;
			if (e.owed.transcript) new Notice(cutOff(e), 20_000);
			// No audio was kept, and the end was still to be transcribed: it is gone, and the student is told.
			else if (e.cutOff === "lost") {
				const entry = { audioPath: "", notePath: e.path, course: e.course, date: e.date, transcribedSec: 0 };
				new Notice(recoveryNotice({ entry, audioKept: false, audioBytes: 0, noteFound: true, hasTranscript: true, embedAdded: false, gapAdded: false }, ""), 20_000);
			}
		}
		const message = result && later ? cutOff({ path: result.entry.notePath, course: result.entry.course, date: result.entry.date }) : result ? recoveryNotice(result, t("cmd.retranscribeMissing"), later, battery) : "";
		if (message) new Notice(message, 20_000);
	}

	/**
	 * "Transcribe the missing parts again": every "not transcribed" line of the note's transcript
	 * is replaced by the transcript of that stretch of the recording embedded above it.
	 */
	async retranscribeMissing(target: NoteTarget, onStatus?: (m: string) => void, background?: StepContext): Promise<GapFillResult> {
		if (background) return this.fillMissing(target, onStatus, background);
		// Run by hand, it is the user's own request: the battery is not looked at, and a transcript
		// being filled in the background gives way (there is one Whisper, and it does one thing at a
		// time; the stretch it had in flight is kept unless it is in this very note). Summaries of
		// other notes go on. Said before the interrupt, and for as long as this runs: the work that is
		// cancelled already sees the user's, and no battery event starts another fill beside it.
		this.manualFillPaths.push(target.path);
		this.waiting?.interrupt();
		try {
			const result = await this.fillMissing(target, onStatus);
			// Filled by hand: the list must not go on owing a transcript the note already has (a
			// summary the user then writes would otherwise be written a second time later).
			if (!this.unloaded && this.vault.file(target.path) && !hasGaps((await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "")) this.waiting?.transcriptWritten(target);
			return result;
		} finally {
			const at = this.manualFillPaths.indexOf(target.path);
			if (at >= 0) this.manualFillPaths.splice(at, 1);
			// The user's work is done: lectures that gave way to it have their turn again (the battery is looked at there).
			if (!this.unloaded && this.waitingStarted) this.waiting?.nudge();
		}
	}

	/** The gap fill itself, for the command and for the waiting list (`background`). */
	private async fillMissing(target: NoteTarget, onStatus?: (m: string) => void, background?: StepContext): Promise<GapFillResult> {
		const section = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
		if (!hasGaps(section)) throw new Error(t("notice.noGaps"));
		const signal = background?.signal;
		/** After an unload nothing is asked of the server: a request would start it again, and nothing would ever stop it. */
		const stillWanted = (): void => {
			if (this.unloaded) {
				this.server.stop();
				throw abortError();
			}
			if (signal?.aborted) throw abortError();
		};
		await this.startServer();
		stillWanted();
		const settings = this.settings;
		/** Fills that could not be written (the note is gone, or nothing may be written any more). */
		let unwritten = 0;
		const vocab = settings.whisperVocabulary ? await this.courseVocabulary(await this.seriesOfNote(target.path), target).catch(() => []) : [];
		const result = await fillGaps(section, {
			sampleRate: TARGET_RATE,
			chunker: chunkLengths(settings),
			markQuestions: settings.detectQuestions,
			loadAudio: async (link) => {
				const file = this.app.metadataCache.getFirstLinkpathDest(link, target.path);
				if (!file) return null;
				onStatus?.(`Reading ${file.name}…`);
				const decode = (): Promise<Float32Array> => this.app.vault.readBinary(file).then(decodeAudioFile);
				// For the waiting list, this is the step that is counted against the lecture while it
				// lasts: the whole recording is in memory here, and if that kills the window the next
				// start must find it counted. Only this step, not the transcription that follows.
				// The list is told the file's size first (known without reading it): while a recording
				// runs it does not let a long one be decoded, because a window that dies here would
				// take that recording with it. The fill is then cancelled and waits for its end.
				return background?.decoding ? background.decoding(decode, file.stat.size) : decode();
			},
			transcribe: async (wav, request) => {
				// For the waiting list: the live recording goes first. This waits while a live chunk is
				// queued or with Whisper, or the live transcript is behind, and ends the fill (with the
				// signal cancelled) when Whisper is not to be shared at all. See `whisperTurn`.
				await background?.turn?.();
				stillWanted();
				const baseUrl = await this.server.ensureRunning();
				stillWanted();
				const send = (): ReturnType<typeof sendWav> =>
					sendWav(this, baseUrl, wav, {
						// `plain`: the first answer looped or repeated the prompt, so this request carries none.
						prompt: requestPrompt(vocab, request),
						language: settings.language === "auto" ? undefined : settings.language,
						quiet: request.quiet,
					});
				// For the waiting list the request itself is timed: a live chunk that is cut meanwhile
				// waits for it, and one that took too long is the last one sent beside a recording.
				const res = await (background?.timed ? background.timed(send) : send());
				this.server.touch();
				return res;
			},
			onProgress: (index, total) => onStatus?.(`Transcribing missing part ${index + 1} of ${total}…`),
			// For the panel's list of waiting lectures: how far the stretch in progress is.
			onStretchProgress: (index, total, doneSec, lengthSec) => background?.progress?.({ part: index + 1, parts: total, doneSec, totalSec: lengthSec }),
			signal,
			notReady: (err) => serviceNotReady(err) !== null,
			// Each stretch goes into the note as soon as it is done: a lecture recorded on a low battery
			// has many of them (or one very long one), and work that is interrupted keeps what was finished.
			onFill: async (fill) => {
				// A recording that has just started cancelled this work, and its note is not known yet:
				// wait until it is, so that the answer is kept when the recording goes into another
				// note. Only this cancelled work waits; the recording waits for nothing.
				if (background) await this.session.targetSettled();
				// Never into a note that is gone: writing would create it again at the old path.
				if (this.unloaded || !this.vault.file(target.path) || (background && !background.canWrite())) {
					unwritten++;
					return;
				}
				// The fill is put into the transcript as the note holds it at the moment of writing (it
				// may have been edited while Whisper worked), and only into a note that is there: asked
				// above, and looked for once more in the same step as the write, with nothing awaited in
				// between. A note deleted or renamed in that moment is not made again at the old path.
				let written = false;
				try {
					written = await this.vault.rewriteSection(target, SECTION_TRANSCRIPT, (section) => {
						const now = section(SECTION_TRANSCRIPT);
						return now === null ? null : applyGapFills(now, [fill]);
					});
				} catch (err) {
					// The note went away while it was being written: not written, and not an error.
					if (this.vault.file(target.path)) throw err;
				}
				if (written) this.session.partFilled(target, fill);
				else unwritten++;
			},
		});
		// What was transcribed but not written is not done: the lines are still in the note.
		if (unwritten > 0) result.aborted = true;
		return result;
	}

	/** "Translate the transcript": the transcript in another language, same timestamps, under its own heading. */
	async translateTranscript(target: NoteTarget, onStatus?: (m: string) => void): Promise<void> {
		const section = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
		const chunks = translationChunks(parseTranscript(section));
		if (chunks.length === 0) throw new Error(t("notice.noTranscript"));
		const language = this.settings.translateLanguage.trim() || "English";
		const out: string[] = [];
		// One request per part: the chat model is held for all of them, so that a summary of the
		// waiting list does not slip in between two parts.
		const releaseModel = this.chatOwner?.hold();
		try {
			for (const [i, chunk] of chunks.entries()) {
				onStatus?.(`Translating to ${language}: part ${i + 1} of ${chunks.length}…`);
				const text = await this.llm().chat({ model: this.chatModel(), messages: buildTranslateMessages(language, chunk), options: { num_ctx: this.settings.numCtx, temperature: 0.1 }, keep_alive: "10m", think: false });
				out.push(cleanTranslation(stripThinkTags(text)));
			}
		} finally {
			releaseModel?.();
		}
		const heading = translatedHeading(language);
		await this.vault.writeSection(target, heading, out.filter(Boolean).join("\n\n"), "replace");
		new Notice(t("notice.translated", { heading }), 6000);
	}

	// ------------------------------------------------------------------- canvas

	/** PowerPoint or LibreOffice, looked up once per session. */
	pptxConverter(): Promise<PptxConverter | null> {
		this.converterPromise ??= findPptxConverter();
		return this.converterPromise;
	}

	/**
	 * Saves a downloaded deck into the attachment folder; a .pptx becomes a PDF when a converter is
	 * available and the setting is on (the original is kept only if asked). Returns the vault path to embed.
	 */
	async saveDeck(bytes: ArrayBuffer, fileName: string, forNotePath: string): Promise<{ vaultPath: string; converted: boolean; note?: string }> {
		const isPptx = /\.pptx$/i.test(fileName);
		if (isPptx && this.settings.convertPptxToPdf) {
			const converter = await this.pptxConverter();
			if (converter) {
				try {
					const pdf = await convertPptxToPdf(converter, bytes, fileName);
					const pdfPath = await this.vault.attachmentPath(fileName.replace(/\.pptx$/i, ".pdf"), forNotePath);
					await this.vault.createBinary(pdfPath, pdf);
					if (this.settings.keepPptx) await this.vault.createBinary(await this.vault.attachmentPath(fileName, forNotePath), bytes);
					return { vaultPath: pdfPath, converted: true };
				} catch (err) {
					const vaultPath = await this.vault.attachmentPath(fileName, forNotePath);
					await this.vault.createBinary(vaultPath, bytes);
					return { vaultPath, converted: false, note: t("slides.convertFailed", { reason: reasonOf(err) }) };
				}
			}
		}
		const vaultPath = await this.vault.attachmentPath(fileName, forNotePath);
		await this.vault.createBinary(vaultPath, bytes);
		return { vaultPath, converted: false };
	}

	/** Converts every .pptx embedded in a note to PDF and repoints the links. Returns how many were converted. */
	async convertPptxInNote(path: string): Promise<{ converted: number; errors: string[] }> {
		const converter = await this.pptxConverter();
		if (!converter) throw said((m) => new Error(m), "slides.noConverter");
		const md = await this.vault.read(path);
		const names = [...new Set([...md.matchAll(/\[\[(?:[^\]|]*\/)?([^\]|/]+\.pptx)(?:\||\]\])/gi)].map((m) => m[1] ?? "").filter(Boolean))];
		let converted = 0;
		const errors: string[] = [];
		for (const name of names) {
			const file = this.app.metadataCache.getFirstLinkpathDest(name, path);
			if (!file) {
				errors.push(`${name}: ${t("notice.fileUnreachable")}`);
				continue;
			}
			try {
				const bytes = await this.app.vault.readBinary(file);
				const pdf = await convertPptxToPdf(converter, bytes, file.name);
				const pdfPath = await this.vault.attachmentPath(file.basename + ".pdf", path);
				await this.vault.createBinary(pdfPath, pdf);
				const pdfName = pdfPath.split("/").pop() ?? pdfPath;
				const target = this.vault.file(path);
				if (target) await this.vault.process(target, (text) => replaceAttachmentRefs(text, file.name, pdfName));
				if (!this.settings.keepPptx) await this.app.fileManager.trashFile(file);
				converted++;
			} catch (err) {
				errors.push(`${name}: ${(err as Error).message}`);
			}
		}
		return { converted, errors };
	}

	/** The Canvas course behind a name typed in the picker or stored in a note (alias first, then fuzzy, but not for a course that is over). */
	canvasCourseFor(name: string): CanvasCourse | undefined {
		const wanted = name.trim().toLowerCase();
		if (!wanted) return undefined;
		const named = this.courses.find((c) => vaultCourseName(this.settings, c).toLowerCase() === wanted);
		if (named || this.isPastCourse(name)) return named;
		return resolveCourse(this.courses, name) ?? undefined;
	}

	/** Is this the name that last year's course got when it was renamed? */
	private isPastCourse(name: string): boolean {
		return parseKeyValueLines(this.settings.pastCourses).some((line) => line.key === name.trim().toLowerCase());
	}

	/** The note that the "Course note overrides" have for a lecture's course (or for slides of the site's: `ofSite`). */
	private noteSetFor(course: string, date: string, ofSite = false): string | undefined {
		const s = this.settings;
		const canvasCourse = this.canvasCourseFor(course);
		const name = course.trim();
		const lastYears = this.isPastCourse(name) ? courseNoteOverride(s, { name }) : undefined;
		if (lastYears) return lastYears;
		const former = parseKeyValueLines(s.formerCourseNames);
		// (Only the code can still be that of last year's: the number is this year's, and the name is if it was freed.)
		const isFree = former.some((line) => line.key === canvasCourse?.name.toLowerCase());
		const isLate = !!canvasCourse && this.isAddedLate(name, date, canvasCourse);
		const set = courseNoteOverride(s, isLate ? { name: isFree ? name : canvasCourse.name, courseCode: canvasCourse.courseCode } : (canvasCourse ?? { name: course }));
		const nameNow = former.find((line) => line.key === name.toLowerCase())?.value;
		if (!canvasCourse || !set || !nameNow) return set;
		// A rename has taken this name from a course. Right after it, the name is an old habit or still stands
		// in the panel; after a long break it is that of a new course, which the site may not have yet.
		const isRenamed = vaultCourseName(s, canvasCourse).toLowerCase() === nameNow.toLowerCase();
		const own = courseNoteOverride(s, { id: isRenamed ? undefined : canvasCourse.id, name });
		if (isRenamed && own) return own;
		// The site can have the new one already, and the line a code that both have: its slides can be in this note, too.
		const began = isRenamed ? undefined : canvasCourse.began;
		const file = this.vault.file(set);
		const content = contentByCache((file && this.app.metadataCache.getFileCache(file)) ?? {}, s.dateHeading);
		const days = this.lecturesIn([set]);
		const theirs = courseNoteOverride(s, { name: nameNow }) ?? courseNoteOverride(s, this.canvasCourseFor(nameNow) ?? { name: nameNow });
		// Not where it can be the new one's own note, since it has nothing else, or nothing from before the summer.
		const isOwn = days.every((day) => content.get(day) === "slides") || (set !== theirs && !afterLongBreak(days[0], began, 90));
		const last = (isOwn ? days : withoutEarlySlides(days, [content], began)).at(-1);
		if (began && last && last >= began) return set;
		// (The site's slides are the new one's, however early they come.)
		return (afterLongBreak(last, date) || (ofSite && !isOwn && afterLongBreak(last, began))) && (set === theirs || afterLongBreak(last, began)) ? own : set;
	}

	/**
	 * Is this a lecture of last year's course that is added late, under the name it got when it was renamed,
	 * while the site has only this year's, which that name resembles? It must not count as this year's.
	 */
	private isAddedLate(typed: string, date: string, course: CanvasCourse): boolean {
		const name = typed.trim().toLowerCase();
		const isNameNow = parseKeyValueLines(this.settings.formerCourseNames).some((line) => line.value.toLowerCase() === name);
		return isNameNow && vaultCourseName(this.settings, course).toLowerCase() !== name && afterLongBreak(date, course.began);
	}

	/** Remembers "typed name → Canvas course" so pulls use the same note name the user chose. `date` is that of the lecture. */
	async learnCourseAlias(typed: string, date: string): Promise<void> {
		if (!this.lms().configured || this.isMeeting(typed)) return;
		if (this.courses.length === 0) await this.refreshCourses().catch(() => undefined);
		const course = this.canvasCourseFor(typed);
		if (course && !this.isAddedLate(typed, date, course) && addCourseAlias(this.settings, course, typed)) await this.saveSettings();
	}

	/** Called by the session after the transcript is written and before the summary. `canWrite` false: nothing is attached any more. */
	async matchSlidesForSession(course: string, date: string, target: NoteTarget, transcript: string, canWrite?: () => boolean): Promise<void> {
		if (this.settings.slideMatching === "off") return;
		this.slidesAsked.add(target.path);
		try {
			await this.matchSlides(course, date, target, transcript, this.settings.slideMatching, canWrite);
		} finally {
			this.slidesAsked.delete(target.path);
		}
	}

	/**
	 * Matches a deck against `text` (transcript or the student's notes) when the Slides section is still empty.
	 * `mode` is what the caller or dialog chose, but "Always" in settings overrides it, so a long import stops
	 * asking the moment the setting changes (the picker's "Always take the best match" button sets it mid-run).
	 */
	async matchSlides(course: string, date: string, target: NoteTarget, text: string, requested: Exclude<SlideMatching, "off">, canWrite?: () => boolean): Promise<void> {
		if (!this.lms().configured || this.isMeeting(course)) return;
		const mode: Exclude<SlideMatching, "off"> = this.settings.slideMatching === "always" ? "always" : requested;
		const existing = cleanTranscript((await this.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
		if (existing) return; // slides already chosen for this lecture
		if (this.courses.length === 0) await this.refreshCourses();
		const canvasCourse = this.canvasCourseFor(course);
		if (!canvasCourse) {
			new Notice(t("slides.noCourse", { site: this.lmsName(), course }), 10_000);
			return;
		}
		const notice = new Notice(t("notice.matchingSlides"), 0);
		try {
			const result = await this.matcher.run({ canvasCourse, course, date, target, transcript: text, windowOnly: false, mode, replace: false, offerAutoAccept: true, ...(canWrite ? { canWrite } : {}), onStatus: (m) => notice.setMessage(m) });
			notice.hide();
			if (result.attached.length) new Notice(t("notice.slidesAttached", { list: result.attached.join(", ") }), 6000);
			else if (!result.skipped && result.candidates === 0) new Notice(t("slides.noFiles", { site: this.lmsName() }), 12_000);
			for (const e of result.errors) new Notice(e, 8000);
		} catch (err) {
			notice.hide();
			throw err;
		}
	}

	/** "Import this note as a lecture": the open note (or selection) becomes My notes of a lecture note. A note holding several dated entries is offered for splitting. */
	async importActiveNote(selection?: string, forceSplit = false): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		if (!file) return;
		const md = await this.vault.cached(file);
		const text = selection?.trim() || stripFrontmatter(md);
		const parts = file.path.split("/");
		const folderName = parts.length >= 2 ? (parts[parts.length - 2] ?? "") : "";
		await this.importText(text, {
			sourceName: file.basename,
			sourcePath: selection ? undefined : file.path,
			course: this.courseNames().find((c) => c === folderName) ?? "",
			date: detectDate(file.basename, undefined, dayFirst()) ?? dateOfNote(md, undefined, dayFirst()) ?? dayOfFile(file),
			forceSplit,
		});
	}

	/** Notes were imported and their summary was not written: said once, as after a recording. */
	private sayNoSummary(result: ImportResult | undefined): void {
		if (result?.noSummary) new Notice(t(result.waits ? "notice.summaryWaits" : "notice.writtenNoSummary", { path: result.target.path, reason: result.noSummary }), 15_000);
	}

	/** Shared by the open-note import and the panel's paste box. */
	async importText(text: string, opts: { sourceName: string; sourcePath?: string; course: string; date: string; forceSplit?: boolean }): Promise<void> {
		if (!text.trim()) {
			new Notice(t("import.noText"));
			return;
		}
		const entries = splitEntries(text, undefined, dayFirst());
		const datedEntries = entries.filter((e) => e.date && !e.inherited).length;
		if (opts.forceSplit || datedEntries >= 2) {
			const choice = await new SplitModal(this.app, this, opts.sourceName, entries, { course: opts.course }).ask();
			if (choice === null) return;
			if (choice !== "single") {
				await this.importSplit(choice);
				return;
			}
		}
		const choice = await new ImportModal(this.app, this, t("import.title", { name: opts.sourceName }), { course: opts.course, date: opts.date }).ask();
		if (!choice) return;
		const notice = new Notice(t("import.importing"), 0);
		try {
			const result = await importNotesAsLecture(this, { ...choice, text, sourcePath: opts.sourcePath });
			notice.hide();
			new Notice(t(result.created ? (result.summarized ? "import.createdSummary" : "import.created") : result.summarized ? "import.updatedSummary" : "import.updated", { path: result.target.path }), 8000);
			this.sayNoSummary(result);
			await this.vault.open(result.target.path);
		} catch (err) {
			notice.hide();
			new Notice(t("import.failed", { reason: reasonOf(err) }), 10_000);
		}
	}

	/** Imports the entries of a split note, one lecture per date (same-day entries merged). */
	private async importSplit(choice: SplitChoice): Promise<void> {
		const groups = groupEntriesByDate(choice.entries);
		let unsummarized: ImportResult | undefined;
		const notice = new Notice(t("import.importing"), 0);
		let done = 0;
		const failures: string[] = [];
		for (const g of groups) {
			notice.setMessage(t("import.importingOne", { name: g.date, number: done + 1, total: groups.length }));
			try {
				const result = await importNotesAsLecture(this, { course: choice.course, date: g.date, text: g.text, matchSlides: choice.matchSlides, summarize: choice.summarize, meeting: choice.meeting });
				if (result.noSummary) unsummarized = result;
				done++;
			} catch (err) {
				failures.push(`${g.date}: ${reasonOf(err)}`);
			}
		}
		notice.hide();
		const imported = t(this.isMeeting(choice.course) ? "import.doneMeetings" : "import.doneLectures", { done, total: groups.length, path: `${this.folderFor(choice.course)}/${choice.course}` });
		new Notice(failures.length ? `${imported} ${t("import.someFailed", { list: failures.join("; ") })}` : imported, 12_000);
		this.sayNoSummary(unsummarized);
	}

	/** "Import all notes in this folder": every non-lecture note in the active note's folder, one course, dates from file names. */
	async importFolder(): Promise<void> {
		const file = this.app.workspace.getActiveFile();
		const folder = file?.parent;
		if (!folder) {
			new Notice("Open a note inside the folder you want to import.");
			return;
		}
		const notes = await listImportableNotes(this, folder);
		if (notes.length === 0) {
			new Notice("No importable notes here (notes that are already lectures are skipped).");
			return;
		}
		let unsummarized: ImportResult | undefined;
		const undated = notes.filter((n) => !n.date);
		const perDay = new Map<string, number>();
		for (const n of undated) perDay.set(dayOfFile(n.file), (perDay.get(dayOfFile(n.file)) ?? 0) + 1);
		// Notes of one day become one lecture: said before, with the day, not found out afterwards.
		const several = [...perDay].filter(([, count]) => count > 1);
		const sameDay = several.slice(0, 3).map(([day, count]) => `${count} notes of ${day} become one lecture`);
		if (several.length > 3) sameDay.push(`and the same for ${several.length - 3} more days`);
		const choice = await new ImportModal(
			this.app,
			this,
			`Import ${notes.length} note${notes.length === 1 ? "" : "s"} from "${folder.name}"${undated.length ? ` (${undated.length} without a date in the name will use the file's date${sameDay.length ? `: ${sameDay.join(", ")}` : ""})` : ""}`,
			{ course: this.courseNames().find((c) => c === folder.name) ?? "", matchSlides: this.settings.slideMatching },
			false,
		).ask();
		if (!choice) return;
		const notice = new Notice(t("import.importing"), 0);
		let done = 0;
		const failures: string[] = [];
		for (const n of notes) {
			const date = n.date ?? dayOfFile(n.file);
			notice.setMessage(`Importing ${n.file.basename} (${done + 1}/${notes.length})…`);
			try {
				const md = await this.vault.cached(n.file);
				const result = await importNotesAsLecture(this, { ...choice, date, text: stripFrontmatter(md), sourcePath: n.file.path });
				if (result.noSummary) unsummarized = result;
				done++;
			} catch (err) {
				failures.push(`${n.file.basename}: ${(err as Error).message}`);
			}
		}
		notice.hide();
		new Notice(`Imported ${done} of ${notes.length} notes into ${this.folderFor(choice.course)}/${choice.course}.${failures.length ? ` Failed: ${failures.join("; ")}` : ""}`, 12_000);
		this.sayNoSummary(unsummarized);
	}

	/** "Choose slides for this lecture note": re-pick from the whole course and replace the Slides section. */
	async chooseSlidesForNote(path: string): Promise<void> {
		if (!this.lms().configured) {
			new Notice(t("slides.noSite"), 10_000);
			return;
		}
		const md = await this.vault.read(path);
		const fm = /^---\n([\s\S]*?)\n---/.exec(md)?.[1] ?? "";
		const courseFromFm = courseProperty(md);
		const parts = path.split("/");
		const course = courseFromFm || (parts.length >= 2 ? (parts[parts.length - 2] ?? "") : "");
		const date = /^date:\s*(\d{4}-\d{2}-\d{2})/m.exec(fm)?.[1] ?? /(\d{4}-\d{2}-\d{2})\.md$/.exec(path)?.[1] ?? toISODate();
		const target = this.targetForExistingNote(path);
		if (this.isMeeting(course)) {
			new Notice(t("slides.meeting", { name: course }), 8000);
			return;
		}
		await this.learnCourseAlias(course, date);
		const canvasCourse = this.canvasCourseFor(course);
		if (!canvasCourse) {
			new Notice(t("slides.noCourse", { site: this.lmsName(), course }), 10_000);
			return;
		}
		const transcript = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
		const notice = new Notice(t("slides.readingAll"), 0);
		try {
			const result = await this.matcher.run({ canvasCourse, course, date, target, transcript, windowOnly: false, mode: "ask", replace: true, onStatus: (m) => notice.setMessage(m) });
			notice.hide();
			if (result.skipped) return;
			if (this.settings.alignSlides && result.attached.length) await this.alignSlidesInNote(target, false).catch(() => 0);
			if (result.attached.length) new Notice(t("slides.replaced", { list: result.attached.join(", "), command: t("cmd.summarize") }), 8000);
			else if (result.candidates === 0) new Notice(t("slides.noFiles", { site: this.lmsName() }), 12_000);
			else if (result.errors.length === 0) new Notice(t("slides.cleared"), 8000);
			for (const e of result.errors) new Notice(e, 8000);
		} catch (err) {
			notice.hide();
			new Notice(t("notice.slidesFailed", { reason: reasonOf(err) }), 8000);
		}
	}

	async pullSlidesCommand(date: string, courseQuery?: string): Promise<void> {
		if (!this.lms().configured) {
			new Notice(t("slides.noSite"), 10_000);
			return;
		}
		const notice = new Notice(t("slides.pulling", { site: this.lmsName() }), 0);
		try {
			if (this.courses.length === 0) await this.refreshCourses();
			let courses = this.courses;
			if (courseQuery && this.isMeeting(courseQuery)) {
				notice.hide();
				new Notice(t("slides.meetingPull", { name: courseQuery }), 8000);
				return;
			}
			if (courseQuery) {
				const course = this.canvasCourseFor(courseQuery);
				if (!course) {
					notice.hide();
					new Notice(t("slides.noCourse", { site: this.lmsName(), course: courseQuery }), 10_000);
					return;
				}
				courses = [course];
			}
			if (this.settings.slideMatching === "off") {
				const results = await pullSlides(this, { date, course: courseQuery ? courses[0] : undefined, onStatus: (m) => notice.setMessage(m) });
				notice.hide();
				new Notice(describePull(results, t), 8000);
			} else {
				let refused = 0;
				const attached: string[] = [];
				const errors: string[] = [];
				for (const canvasCourse of courses) {
					const course = vaultCourseName(this.settings, canvasCourse);
					notice.setMessage(t("slides.checking", { course }));
					try {
						// Only create a lecture note when the window holds a deck that is wanted (`makeNote`).
						const probe = await this.matcher.candidateCount(canvasCourse, date, true);
						if (probe === 0) continue;
						const target = this.noteTargetFor(course, date, true);
						const transcript = (await this.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "";
						const result = await this.matcher.run({ canvasCourse, course, date, target, transcript, windowOnly: true, mode: this.settings.slideMatching, replace: false, makeNote: () => this.ensureLectureNote(course, date, true), offerAutoAccept: true, onStatus: (m) => notice.setMessage(m) });
						attached.push(...result.attached.map((n) => `${n} (${course})`));
						errors.push(...result.errors);
					} catch (err) {
						// One course that refuses does not keep the others from their slides; all of them: the site does.
						// So does a connection that is lost on the way: the day's pull is not done, and is tried again.
						if (++refused === courses.length || (err as { said?: Said }).said?.key === "err.siteUnreachable") throw err;
						errors.push(`${course}: ${reasonOf(err)}`);
					}
				}
				notice.hide();
				new Notice(attached.length ? t("notice.slidesAttached", { list: attached.join(", ") }) : t("slides.noneNew"), 8000);
				for (const e of errors) new Notice(e, 8000);
			}
			// One course, or another day's files, is not the day's pull: that is still to come.
			if (!courseQuery && date === toISODate()) {
				this.settings.lastCanvasPull = date;
				await this.saveSettings();
			}
		} catch (err) {
			notice.hide();
			new Notice(t("slides.pullFailed", { site: this.lmsName(), reason: reasonOf(err) }), 8000);
		}
	}

	// --------------------------------------------------------------------- view

	async activateView(focusRecord = false): Promise<LectureView | null> {
		if (!Platform.isDesktopApp) return null;
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return null;
			await leaf.setViewState({ type: VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
		const view = leaf.view instanceof LectureView ? leaf.view : null;
		if (!this.settings.setupShown) this.openSetup();
		if (view && focusRecord) view.containerEl.querySelector<HTMLInputElement>(".lc-course")?.focus();
		return view;
	}
}

interface LocalVaultAgentApi {
	openChatAbout?: (path: string) => unknown;
	ollama?: () => { url: string; model: string };
}

/** "Make a review note": course, date range, and whether the model writes an overview. */
class ReviewModal extends Modal {
	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
		private current: string,
		private onChoose: (choice: { course: string; from: string; to: string; overview: boolean }) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("Make a review note");
		const form = this.contentEl.createDiv({ cls: "lc-import-form" });
		form.createEl("label", { text: "Course" });
		const course = form.createEl("input", { attr: { list: "lc-review-courses", placeholder: "Course", spellcheck: "false" } });
		const list = form.createEl("datalist", { attr: { id: "lc-review-courses" } });
		for (const name of this.plugin.courseNames()) list.createEl("option", { attr: { value: name } });
		course.value = this.current;
		form.createEl("label", { text: "Since" });
		const from = form.createEl("input", { type: "date" });
		from.value = toISODate(new Date(Date.now() - 28 * 86_400_000));
		form.createEl("label", { text: "Until" });
		const to = form.createEl("input", { type: "date" });
		to.value = toISODate();
		const overviewLabel = form.createEl("label", { cls: "lc-meeting" });
		const overview = overviewLabel.createEl("input", { type: "checkbox" });
		overview.checked = true;
		overviewLabel.appendText(" Overview written by the model (Ollama)");
		this.contentEl.createEl("p", {
			cls: "setting-item-description",
			text: "Writes Review <since>–<until>.md in the course folder: each lecture's one-sentence summary and key points, every term and definition, the review questions, and the moments you marked confusing or important, with links back to the lectures. Clear Since to start at the first lecture.",
		});
		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Write review note", cls: "mod-cta" }).addEventListener("click", () => {
			if (!course.value.trim()) {
				new Notice("Choose a course.");
				return;
			}
			this.close();
			this.onChoose({ course: course.value.trim(), from: from.value, to: to.value, overview: overview.checked });
		});
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Asks for the course to rename and its new name. */
class RenameCourseModal extends Modal {
	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
		private current: string,
		private onRename: (from: string, to: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("Rename a course");
		const form = this.contentEl.createDiv({ cls: "lc-import-form" });
		form.createEl("label", { text: "Course" });
		const from = form.createEl("input", { attr: { list: "lc-rename-courses", placeholder: "Current name", spellcheck: "false" } });
		const list = form.createEl("datalist", { attr: { id: "lc-rename-courses" } });
		const inUse = this.plugin.courseNamesInUse();
		for (const name of new Set(this.plugin.courseNames().map((n) => this.plugin.courseInFolder(n, inUse)))) list.createEl("option", { attr: { value: name } });
		from.value = this.current;
		// A folder's name typed here becomes the full name of its course when the field is left.
		from.addEventListener("change", () => (from.value = this.plugin.courseInFolder(from.value.trim(), inUse)));
		form.createEl("label", { text: "New name" });
		const to = form.createEl("input", { attr: { placeholder: "e.g. Advanced Software Engineering", spellcheck: "false" } });
		// The new name must be one a folder can have, so the current one is offered as its folder has it.
		to.value = this.current ? safeFileName(this.current) : "";
		let typed = false;
		for (const field of [from, to]) field.addEventListener("input", () => (typed = true));
		this.contentEl.createEl("p", {
			cls: "setting-item-description",
			text: "Renames the course folder and its course note, sets course: in its notes, keeps links working, and remembers the new name for the course-site course so new lectures and slide pulls use it.",
		});
		const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		const ok = buttons.createEl("button", { text: "Rename", cls: "mod-cta" });
		const submit = () => {
			if (!typed || !from.value.trim() || !to.value.trim() || from.value.trim() === to.value.trim()) {
				new Notice("Choose a course and type a different new name.");
				return;
			}
			this.close();
			this.onRename(from.value.trim(), to.value.trim());
		};
		ok.addEventListener("click", submit);
		to.addEventListener("keydown", (e) => {
			if (e.key === "Enter") submit();
		});
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
		window.setTimeout(() => (this.current ? to.select() : from.focus()), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class DateModal extends Modal {
	constructor(
		app: App,
		private onPick: (date: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("Pull Canvas slides for which date?");
		const input = this.contentEl.createEl("input", { type: "date" });
		input.value = toISODate();
		const row = this.contentEl.createDiv({ cls: "modal-button-container" });
		const ok = row.createEl("button", { text: "Pull", cls: "mod-cta" });
		ok.addEventListener("click", () => {
			if (input.value) this.onPick(input.value);
			this.close();
		});
		row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** The note of a lecture on the waiting list, as it was recorded: the stored path and heading, never worked out again. */
function waitingTarget(entry: WaitingEntry): NoteTarget {
	return { path: entry.path, ...(entry.parentHeading ? { parentHeading: entry.parentHeading } : {}) };
}
