// Settings. Every row is declared once (name, description, how to render its controls) and used
// two ways: Obsidian 1.13+ reads them through getSettingDefinitions(), which also makes every
// setting findable in the settings search; older versions get the same rows from display().

import { type App, Modal, PluginSettingTab, requireApiVersion, Setting, type SettingDefinitionItem } from "obsidian";
import { LcNotice as Notice } from "./report-modal";
import { findModel, formatBytes, isModelInstalled, VAD_MODEL, WHISPER_MODELS } from "./core/whisper/models";
import { installHint, locateWhisperServer } from "./core/whisper/locate";
import type LectureCompanionPlugin from "./main";
import { desktopCapturer, desktopPlatform, MicRecorder } from "./recorder";
import { AUDIO_SOURCES, parseAudioSource, systemAudioUnavailable } from "./core/audio/sources";
import { DEFAULT_SETTINGS, setCourseAlias, vaultCourseName, parseSlideMatching, hiddenCourseIds, type LectureCompanionSettings, type SlideMatching } from "./settings";
import { describeClass, parseWeeklySchedule } from "./core/schedule";
import { describeBattery } from "./core/battery";
import { lectureCount } from "./core/waiting";
import { LMS_LABELS, parseLms } from "./core/lms";
import { usesNvidia } from "./core/hardware";
import { cpuCount, defaultThreads, detectGpu, nodeDownloadDeps, nodeLocateDeps } from "./node/deps";
import { commandHere, downloadWhisperModel, installWhisperWindows, machineRecommendation, whisperProblem } from "./whisper-setup";
import { HostedSetupModal } from "./hosted-setup";
import { toISODate } from "./core/notes";
import { dateLocale, reasonOf, t, type MessageKey } from "./i18n";

interface Row {
	name: string;
	desc?: string;
	visible?: () => boolean;
	/** Few people ever change it: hidden until "Show all settings" is on. */
	advanced?: boolean;
	/** Adds the controls; may return a cleanup function. */
	render: (setting: Setting) => unknown;
}

interface Section {
	heading: MessageKey;
	rows: Row[];
	visible?: () => boolean;
}

type NumberKey = { [K in keyof LectureCompanionSettings]: LectureCompanionSettings[K] extends number ? K : never }[keyof LectureCompanionSettings];
type BoolKey = { [K in keyof LectureCompanionSettings]: LectureCompanionSettings[K] extends boolean ? K : never }[keyof LectureCompanionSettings];
/** Keys of plain string settings (not the ones restricted to a few values). */
type StringKey = { [K in keyof LectureCompanionSettings]: string extends LectureCompanionSettings[K] ? K : never }[keyof LectureCompanionSettings];

/** What each choice of "Match slides to the lecture" does, said under it. */
const MATCH_NOTES: Record<SlideMatching, MessageKey> = { ask: "set.matchAskNote", auto: "set.matchAutoNote", always: "set.matchAlwaysNote", off: "set.matchOffNote" };

/** What a Whisper model is good for. */
export const modelNote = (id: string): MessageKey => `model.${id}` as MessageKey;

export class LectureCompanionSettingTab extends PluginSettingTab {
	/** The model download that runs, how far it is, and the row that shows it: the row is drawn anew whenever the settings are opened. */
	private downloading?: { abort: AbortController; fraction: number; text: string };
	private showDownload: () => void = () => undefined;

	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
	) {
		super(app, plugin);
	}

	private get s(): LectureCompanionSettings {
		return this.plugin.settings;
	}

	private save = (): Promise<void> => this.plugin.saveSettings();

	/** Re-evaluates which rows are visible (a dropdown changed what applies). */
	private refreshRows(): void {
		if (requireApiVersion("1.13.0")) this.refreshDomState();
		else this.draw();
	}

	/** Re-renders everything (new data to show, e.g. after loading courses). */
	private rerender(): void {
		if (requireApiVersion("1.13.0")) this.update();
		else this.draw();
	}

	/** Whether a row is on the page: what it depends on applies, and it is not one of the hidden few-people-need-it rows. */
	private shown(r: Row): boolean {
		return (!r.advanced || this.s.showAdvanced) && (r.visible?.() ?? true);
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return this.sections().map((sec) => ({
			type: "group" as const,
			heading: t(sec.heading),
			visible: sec.visible,
			items: sec.rows.map((r) => ({
				name: r.name,
				desc: r.desc,
				visible: () => this.shown(r),
				render: (setting: Setting) => {
					setting.setName(r.name);
					setting.settingEl.addClass("lc-setting");
					if (r.desc) setting.setDesc(r.desc);
					const cleanup = r.render(setting);
					return typeof cleanup === "function" ? (cleanup as () => void) : undefined;
				},
			})),
		}));
	}

	hide(): void {
		super.hide();
		this.plugin.servicesChanged();
	}

	/** For Obsidian before 1.13 (and as the declarative API's fallback). */
	display(): void {
		this.draw();
	}

	private draw(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const sec of this.sections()) {
			if (sec.visible && !sec.visible()) continue;
			new Setting(containerEl).setName(t(sec.heading)).setHeading();
			for (const r of sec.rows) {
				if (!this.shown(r)) continue;
				const setting = new Setting(containerEl).setName(r.name);
				setting.settingEl.addClass("lc-setting");
				if (r.desc) setting.setDesc(r.desc);
				r.render(setting);
			}
		}
	}

	// ------------------------------------------------------------- helpers

	private text(key: StringKey, opts: { placeholder?: string; trim?: boolean; fallback?: string; after?: () => void } = {}): (st: Setting) => void {
		return (st) => {
			st.addText((c) =>
				c.setPlaceholder(opts.placeholder ?? "").setValue(this.s[key]).onChange(async (v) => {
					const value = opts.trim === false ? v : v.trim();
					this.s[key] = value || (opts.fallback ?? "");
					await this.save();
					opts.after?.();
				}),
			);
		};
	}

	private area(key: StringKey, placeholder = "", after?: () => void): (st: Setting) => void {
		return (st) => {
			st.addTextArea((c) =>
				c.setPlaceholder(placeholder).setValue(this.s[key]).onChange(async (v) => {
					this.s[key] = v;
					await this.save();
					after?.();
				}),
			);
		};
	}

	private toggle(key: BoolKey, after?: (v: boolean) => void | Promise<void>): (st: Setting) => void {
		return (st) => {
			st.addToggle((c) =>
				c.setValue(this.s[key]).onChange(async (v) => {
					this.s[key] = v;
					await this.save();
					await after?.(v);
				}),
			);
		};
	}

	private number(key: NumberKey, min: number, after?: () => void): (st: Setting) => void {
		return (st) => {
			st.addText((c) => {
				c.inputEl.type = "number";
				c.inputEl.min = String(min);
				c.setValue(String(this.s[key])).onChange(async (v) => {
					const n = parseInt(v, 10);
					this.s[key] = Number.isFinite(n) && n >= min ? n : DEFAULT_SETTINGS[key];
					await this.save();
					after?.();
				});
			});
		};
	}

	private result(st: Setting): HTMLElement {
		return st.descEl.createDiv({ cls: "lc-setting-result", attr: { "aria-live": "polite" } });
	}

	// ------------------------------------------------------------ sections

	private sections(): Section[] {
		const s = this.s;
		const lmsOn = () => s.lms !== "none";
		const ollama = () => s.llmProvider === "ollama";
		return [
			{ heading: "h.help", rows: this.helpRows() },
			{ heading: "h.whisper", rows: this.whisperRows() },
			{
				heading: "h.recording",
				rows: [
					{
						name: t("set.source"),
						desc: t("set.sourceDesc"),
						render: (st) => {
							const note = st.descEl.createDiv({ cls: "lc-setting-note" });
							const describe = (): void => {
								const source = parseAudioSource(s.audioSource);
								const why = source === "microphone" ? undefined : systemAudioUnavailable(desktopPlatform(), desktopCapturer() !== undefined, t);
								note.setText(why ?? (source === "microphone" ? "" : t("set.sourceMute")));
							};
							st.addDropdown((d) => {
								for (const key of AUDIO_SOURCES) d.addOption(key, t(`sourceLong.${key}`));
								d.setValue(parseAudioSource(s.audioSource)).onChange(async (v) => {
									s.audioSource = parseAudioSource(v);
									describe();
									await this.save();
									// The panel has the same switch.
									this.plugin.refreshViews();
								});
							});
							describe();
						},
					},
					{
						name: t("set.microphone"),
						desc: t("set.microphoneDesc"),
						render: (st) =>
							st.addDropdown((d) => {
								d.addOption("", t("set.systemDefault")).setValue(s.inputDeviceId);
								void MicRecorder.listInputs().then((inputs) => {
									for (const i of inputs) if (i.id) d.addOption(i.id, i.label);
									d.setValue(s.inputDeviceId);
								});
								d.onChange(async (v) => {
									s.inputDeviceId = v;
									await this.save();
								});
							}),
					},
					{ name: t("set.keepAudio"), desc: t("set.keepAudioDesc"), render: this.toggle("keepAudio") },
					{
						name: t("set.attachments"), advanced: true,
						desc: t("set.attachmentsDesc"),
						render: this.text("attachmentFolder", { placeholder: DEFAULT_SETTINGS.attachmentFolder }),
					},
					{
						name: t("set.inbox"),
						desc: t("set.inboxDesc"),
						render: this.text("recordingInboxFolder", { placeholder: t("set.inboxPlaceholder") }),
					},
					{ name: t("set.maxMinutes"), desc: t("set.maxMinutesDesc"), render: this.number("maxRecordingMinutes", 0) },
					{ name: t("set.silence"), advanced: true, desc: t("set.silenceDesc"), render: this.number("autoStopSilenceMinutes", 0) },
					{
						name: t("set.questions"), advanced: true,
						desc: t("set.questionsDesc"),
						render: this.toggle("detectQuestions"),
					},
					{ name: t("set.catchUp"), advanced: true, desc: t("set.catchUpDesc"), render: this.number("catchUpMinutes", 1) },
					{
						name: t("set.chunk"), advanced: true,
						desc: t("set.chunkDesc"),
						render: (st) =>
							st.addSlider((sl) =>
								sl.setLimits(5, 60, 1).setValue(s.chunkSeconds).onChange(async (v) => {
									s.chunkSeconds = v;
									await this.save();
								}),
							),
					},
					{
						name: t("set.pause"), advanced: true,
						render: (st) =>
							st.addSlider((sl) =>
								sl.setLimits(300, 2000, 50).setValue(s.silenceCutMs).onChange(async (v) => {
									s.silenceCutMs = v;
									await this.save();
								}),
							),
					},
				],
			},
			{
				heading: "h.battery",
				rows: [
					{
						name: t("set.battery"),
						desc: t("set.batteryDesc"),
						render: (st) => {
							const out = this.result(st);
							const describe = (): void => {
								const waiting = this.plugin.waiting?.count ?? 0;
								out.setText(`${t("notice.batteryNow", { state: describeBattery(this.plugin.battery?.reading() ?? null, t) })}${waiting > 0 ? ` ${t("set.batteryWaiting", { lectures: lectureCount(waiting, t) })}` : ""}`);
							};
							this.toggle("batterySaver", () => this.plugin.waiting?.onBatteryChange())(st);
							describe();
							// The level changes while the tab is open. The listener goes when the row does: through
							// the cleanup below, or (Obsidian before 1.13, which asks for none) the first time the
							// battery changes after the row has left the page.
							const unsub = this.plugin.battery?.subscribe(() => {
								if (out.isConnected) describe();
								else unsub?.();
							});
							return () => void unsub?.();
						},
					},
					{
						name: t("set.batteryLive"), advanced: true,
						desc: t("set.batteryLiveDesc"),
						render: this.number("batteryTranscribeAbove", 0, () => this.plugin.waiting?.onBatteryChange()),
					},
					{
						name: t("set.batterySummary"), advanced: true,
						desc: t("set.batterySummaryDesc"),
						render: this.number("batterySummaryAtLeast", 0, () => this.plugin.waiting?.onBatteryChange()),
					},
					{
						name: t("set.batteryCharging"), advanced: true,
						desc: t("set.batteryChargingDesc"),
						render: this.toggle("batteryIgnoreWhenCharging", () => this.plugin.waiting?.onBatteryChange()),
					},
					{
						name: t("set.beside"), advanced: true,
						desc: t("set.besideDesc"),
						// Told at once: switched off during a recording, the work in progress stops now;
						// switched on, the list is looked at now and not at the next slow look.
						render: this.toggle("catchUpWhileRecording", () => {
							this.plugin.waiting?.interrupt();
							this.plugin.waiting?.nudge();
						}),
					},
				],
			},
			{
				heading: "h.reminders",
				rows: [
					{ name: t("set.remind"), desc: t("set.remindDesc"), render: this.toggle("classReminders") },
					{
						name: t("set.schedule"),
						desc: t("set.scheduleDesc"),
						render: (st) => {
							const out = this.result(st);
							const describe = (): void => {
								const parsed = parseWeeklySchedule(s.classSchedule);
								out.empty();
								if (parsed.errors.length > 0) out.createDiv({ text: t("set.scheduleBad", { lines: parsed.errors.join(" · ") }) });
								for (const c of parsed.classes) out.createDiv({ text: describeClass(c, dateLocale()) });
								out.toggleClass("lc-ok", parsed.errors.length === 0 && parsed.classes.length > 0);
							};
							this.area("classSchedule", "Machine Learning = Mon Wed Fri 10:00-10:50", describe)(st);
							describe();
						},
					},
					{
						name: t("set.calendar"), advanced: true,
						desc: t("set.calendarDesc"),
						visible: () => s.lms === "canvas",
						render: this.toggle("classRemindersCanvas"),
					},
					{ name: t("set.lead"), advanced: true, render: this.number("reminderLeadMinutes", 1) },
				],
			},
			{
				heading: "h.notes",
				rows: [
					{ name: t("set.courseFolder"), desc: t("set.courseFolderDesc"), render: this.text("courseFolder", { fallback: DEFAULT_SETTINGS.courseFolder }) },
					{
						name: t("set.layout"),
						desc: t("set.layoutDesc"),
						render: (st) =>
							st.addDropdown((d) =>
								d
									.addOption("per-lecture", t("set.layoutLecture"))
									.addOption("per-course-section", t("set.layoutCourse"))
									.setValue(s.noteMode)
									.onChange(async (v) => {
										s.noteMode = v === "per-course-section" ? "per-course-section" : "per-lecture";
										await this.save();
									}),
							),
					},
					{ name: t("set.dateHeading"), advanced: true, desc: t("set.dateHeadingDesc"), render: this.text("dateHeading", { fallback: DEFAULT_SETTINGS.dateHeading }) },
					{ name: t("set.courses"), desc: t("set.coursesDesc"), render: this.area("manualCourses") },
					{
						name: t("set.agent"), advanced: true,
						desc: t("set.agentDesc"),
						render: (st) => {
							this.toggle("agentBridge", async (v) => {
								if (v) await this.plugin.syncAgentConventions(true);
							})(st);
							st.addButton((b) => b.setButtonText(t("set.agentUpdate")).onClick(() => void this.plugin.syncAgentConventions(true)));
						},
					},
				],
			},
			{
				heading: "h.meetings",
				rows: [
					{ name: t("set.meetingFolder"), advanced: true, desc: t("set.meetingFolderDesc"), render: this.text("meetingFolder", { fallback: DEFAULT_SETTINGS.meetingFolder }) },
					{
						name: t("set.meetings"),
						desc: t("set.meetingsDesc"),
						render: this.area("meetings"),
					},
				],
			},
			{ heading: "h.lms", rows: this.lmsRows(lmsOn) },
			{ heading: "h.slides", rows: this.slideRows(lmsOn) },
			{ heading: "h.summaries", rows: this.summaryRows(ollama) },
			{
				heading: "h.languages",
				rows: [
					{ name: t("set.summaryLanguage"), desc: t("set.summaryLanguageDesc"), render: this.text("summaryLanguage", { placeholder: t("set.summaryLanguagePlaceholder") }) },
					{ name: t("set.translateTo"), desc: t("set.translateToDesc"), render: this.text("translateLanguage", { placeholder: "English", fallback: "English" }) },
					{ name: t("set.interface"), advanced: true, desc: t("set.interfaceDesc"), render: () => undefined },
				],
			},
		];
	}

	private helpRows(): Row[] {
		return [
			{
				name: t("set.checklist"),
				desc: t("set.checklistDesc"),
				render: (st) => {
					st.addButton((b) => b.setButtonText(t("cmd.setup")).setCta().onClick(() => this.plugin.openSetup()));
					st.addButton((b) => b.setButtonText(t("setup.trySample")).onClick(() => void this.plugin.createSample()));
				},
			},
			{
				name: t("set.showAll"),
				desc: t("set.showAllDesc"),
				render: this.toggle("showAdvanced", () => this.refreshRows()),
			},
			{
				name: t("set.suggest"),
				desc: t("set.suggestDesc"),
				render: (st) => st.addButton((b) => b.setButtonText(t("cmd.feedback")).onClick(() => this.plugin.openFeedback())),
			},
			{
				name: t("set.report"),
				desc: t("set.reportDesc"),
				render: (st) => st.addButton((b) => b.setButtonText(t("cmd.report")).onClick(() => this.plugin.openReport())),
			},
		];
	}

	private whisperRows(): Row[] {
		const s = this.s;
		const local = (): boolean => s.speechProvider === "whisper";
		const hosted = (): boolean => !local();
		const hint = installHint(process.platform, process.arch, t);
		let detectResult: HTMLElement | undefined;
		const detect = async (): Promise<void> => {
			const found = await locateWhisperServer(s.whisperBinaryPath, nodeLocateDeps());
			const problem = found ? await whisperProblem(this.plugin) : null;
			detectResult?.setText(problem ? `${problem.text}${problem.fix ? ` ${problem.fix.url}` : ""}` : found ? t("set.found", { path: found }) : t("set.notFound"));
			detectResult?.toggleClass("lc-ok", !!found && !problem);
		};
		return [
			{
				name: t("set.where"),
				desc: t("set.whereDesc"),
				render: (st) => {
					st.addDropdown((d) =>
						d
							.addOption("whisper", t("set.whereHere"))
							.addOption("api", t("set.whereService"))
							.setValue(s.speechProvider)
							.onChange(async (v) => {
								// Never switched over without the dialog that says what is sent, unless it was set up before.
								if (v === "api" && !s.speechApiKey) return this.setUpHosted();
								s.speechProvider = v === "api" ? "api" : "whisper";
								await this.save();
								this.plugin.server.stop();
								this.plugin.refreshViews();
								this.refreshRows();
							}),
					);
					st.addButton((b) => b.setButtonText(t("setup.hostedButton")).onClick(() => this.setUpHosted()));
				},
			},
			{
				name: t("set.serviceUrl"),
				desc: t("set.serviceUrlDesc"),
				visible: hosted,
				render: this.text("speechApiUrl", { placeholder: DEFAULT_SETTINGS.speechApiUrl, fallback: DEFAULT_SETTINGS.speechApiUrl }),
			},
			{
				name: t("set.speechModel"),
				desc: t("set.speechModelDesc"),
				visible: hosted,
				render: this.text("speechApiModel", { placeholder: DEFAULT_SETTINGS.speechApiModel, fallback: DEFAULT_SETTINGS.speechApiModel }),
			},
			{
				name: t("set.serviceKey"),
				desc: t("set.serviceKeyDesc"),
				visible: hosted,
				render: (st) =>
					st.addText((c) => {
						c.inputEl.type = "password";
						c.setValue(s.speechApiKey).onChange(async (v) => {
							s.speechApiKey = v.trim();
							await this.save();
						});
					}),
			},
			{
				name: t("set.binary"), visible: local,
				desc: t("set.binaryDesc"),
				render: (st) => {
					detectResult = this.result(st);
					this.text("whisperBinaryPath", { placeholder: t("set.binaryPlaceholder") })(st);
					st.addButton((b) => b.setButtonText(t("set.detect")).onClick(() => void detect()));
					void detect();
				},
			},
			{
				name: t("set.install"), visible: local,
				desc: hint.text,
				render: (st) => {
					const gpuLine = this.result(st);
					gpuLine.setText(t("set.gpuChecking"));
					void detectGpu().then((gpu) => {
						if (usesNvidia(gpu)) {
							gpuLine.setText(t("set.gpuNvidia", { name: gpu.name ? ` (${gpu.name}${gpu.vramGb ? `, ${Math.round(gpu.vramGb)} GB` : ""})` : "" }));
							gpuLine.addClass("lc-ok");
						} else if (gpu.vendor === "apple") {
							gpuLine.setText(t("set.gpuApple"));
							gpuLine.addClass("lc-ok");
						} else gpuLine.setText(t("set.gpuNone"));
						if (process.platform === "win32") {
							const nvidia = usesNvidia(gpu);
							st.addButton((b) => b.setButtonText(nvidia ? t("setup.installGpu") : t("setup.installCpu")).setCta().onClick(() => void installWhisperWindows(this.plugin, nvidia ? "cuda" : "cpu")));
							st.addButton((b) => b.setButtonText(nvidia ? t("set.installCpuInstead") : t("set.installGpuInstead")).onClick(() => void installWhisperWindows(this.plugin, nvidia ? "cpu" : "cuda")));
						}
						st.addButton((b) => b.setButtonText(t("setup.guide")).onClick(() => window.open(hint.guideUrl)));
						if (hint.command && process.platform !== "win32") {
							const shown = hint.command;
							st.addButton((b) =>
								b.setButtonText(hint.commandLabel ? t("setup.copyCommand") : t("setup.copyBrew").replace("brew install whisper-cpp", shown)).onClick(async () => {
									const { command } = await commandHere(shown);
									await navigator.clipboard.writeText(command);
									new Notice(`${t("setup.copied", { command: hint.commandLabel ?? `“${command}”` })}${hint.commandNote ? ` (${hint.commandNote})` : ""}`);
								}),
							);
						}
					});
				},
			},
			{
				name: t("set.whisperModel"), visible: local,
				desc: t("set.whisperModelDesc"),
				render: (st) => {
					const status = this.result(st);
					const recommended = this.result(st);
					const progress = st.descEl.createEl("progress", { cls: "lc-download is-hidden", attr: { max: "1", value: "0", "aria-label": t("set.downloadProgress") } });
					const refresh = async (): Promise<void> => {
						const entry = findModel(s.whisperModel);
						if (!entry) return void status.setText(t("set.unknownModel"));
						const installed = await isModelInstalled(this.plugin.modelsDir, entry, nodeDownloadDeps());
						if (this.downloading?.text) return;
						status.setText(`${t(modelNote(entry.id))}. ${installed ? t("set.installed") : t("set.notDownloaded", { size: formatBytes(entry.bytes) })}`);
						status.toggleClass("lc-ok", installed);
					};
					st.addDropdown((d) => {
						d.selectEl.addClass("lc-model-select");
						for (const m of WHISPER_MODELS) d.addOption(m.id, `${m.id} (${formatBytes(m.bytes)})`);
						d.setValue(s.whisperModel).onChange(async (v) => {
							s.whisperModel = v;
							await this.save();
							this.plugin.server.stop();
							await refresh();
						});
					});
					st.addButton((b) => {
						this.showDownload = () => {
							const now = this.downloading;
							b.setButtonText(t(now ? "setup.cancel" : "set.download"));
							progress.toggleClass("is-hidden", !now);
							if (!now) return void refresh();
							progress.value = now.fraction;
							if (now.text) status.setText(now.text);
						};
						b.onClick(async () => {
							if (this.downloading) return this.downloading.abort.abort();
							const entry = findModel(s.whisperModel);
							if (!entry) return;
							const now = { abort: new AbortController(), fraction: 0, text: "" };
							this.downloading = now;
							this.showDownload();
							await downloadWhisperModel(this.plugin, entry, (fraction, text) => {
								Object.assign(now, { fraction, text });
								this.showDownload();
							}, now.abort.signal);
							this.downloading = undefined;
							this.showDownload();
						});
						this.showDownload();
					});
					void machineRecommendation().then(({ rec }) => recommended.setText(t("set.recommended", { model: rec.whisperModel, why: rec.whisperWhy })));
				},
			},
			{ name: t("set.threads"), advanced: true, visible: local, desc: t("set.threadsDesc", { cores: defaultThreads(), cpus: cpuCount() }), render: this.number("threads", 0) },
			{ name: t("set.args"), advanced: true, visible: local, desc: t("set.argsDesc"), render: this.text("extraServerArgs", { placeholder: "-fa", after: () => this.plugin.server.stop() }) },
			{ name: t("set.language"), desc: t("set.languageDesc"), render: this.text("language", { fallback: "en" }) },
			{
				name: t("set.vocabulary"), advanced: true,
				desc: t("set.vocabularyDesc"),
				render: this.toggle("whisperVocabulary"),
			},
			{ name: t("set.vocabularyExtra"), advanced: true, desc: t("set.vocabularyExtraDesc"), render: this.area("vocabularyExtra", "Machine Learning = Prof. Nguyen, Kullback-Leibler") },
			{
				name: t("set.vad"), advanced: true, visible: local,
				desc: t("set.vadDesc"),
				render: this.toggle("useVad", async (v) => {
					if (v && !(await isModelInstalled(this.plugin.modelsDir, VAD_MODEL, nodeDownloadDeps()))) await downloadWhisperModel(this.plugin, VAD_MODEL, () => undefined, undefined, false);
					this.plugin.server.stop();
				}),
			},
			{ name: t("set.idle"), advanced: true, visible: local, desc: t("set.idleDesc"), render: this.number("idleUnloadMinutes", 0) },
			{ name: t("set.remote"), advanced: true, visible: local, desc: t("set.remoteDesc"), render: this.text("remoteWhisperUrl", { placeholder: "http://100.x.y.z:8080", after: () => this.plugin.server.stop() }) },
			{
				name: t("set.server"), visible: local,
				render: (st) => {
					const out = this.result(st);
					const render = (): void => {
						const state = this.plugin.server.state;
						out.setText(`${t(`server.${state.status}`)}${state.baseUrl ? ` · ${state.baseUrl}` : ""}${state.message ? ` · ${state.message}` : ""}`);
						out.toggleClass("lc-ok", state.status === "ready" || state.status === "remote");
					};
					render();
					const unsub = this.plugin.onServerState(render);
					st.addButton((b) =>
						b.setButtonText(t("set.start")).onClick(async () => {
							try {
								await this.plugin.startServer();
								new Notice(t("set.serverReady"));
							} catch (err) {
								new Notice(reasonOf(err), 8000);
							}
						}),
					);
					st.addButton((b) => b.setButtonText(t("set.stop")).onClick(() => this.plugin.server.stop()));
					st.addButton((b) => b.setButtonText(t("set.showLog")).onClick(() => new LogModal(this.app, this.plugin.server.stderrTail.join("\n") || t("set.logEmpty")).open()));
					return () => void unsub();
				},
			},
		];
	}

	/** The dialog for a service with an API key; the rows are read again after it, whatever was chosen. */
	private setUpHosted(): void {
		new HostedSetupModal(this.app, this.plugin, () => this.rerender()).open();
	}

	private lmsRows(lmsOn: () => boolean): Row[] {
		const s = this.s;
		const test = (st: Setting): void => {
			const out = this.result(st);
			st.addButton((b) =>
				b.setButtonText(t("setup.test")).onClick(async () => {
					try {
						const me = await this.plugin.lms().self();
						const courses = await this.plugin.refreshCourses();
						out.setText(t(courses.length === 1 ? "set.signedInOne" : "set.signedIn", { name: me.name, count: courses.length, list: courses.map((c) => c.name).join(", ") }));
						out.addClass("lc-ok");
					} catch (err) {
						out.setText(reasonOf(err));
						out.removeClass("lc-ok");
					}
				}),
			);
		};
		const password = (key: "canvasToken" | "moodleToken") => (st: Setting) =>
			st.addText((c) => {
				c.inputEl.type = "password";
				c.setValue(s[key]).onChange(async (v) => {
					s[key] = v.trim();
					await this.save();
				});
			});
		return [
			{
				name: t("set.site"),
				desc: t("set.siteDesc"),
				render: (st) =>
					st.addDropdown((d) => {
						for (const [k, label] of Object.entries(LMS_LABELS)) d.addOption(k, k === "none" ? t("set.siteNone") : label);
						d.setValue(s.lms).onChange(async (v) => {
							s.lms = parseLms(v);
							this.plugin.courses = [];
							this.plugin.allCourses = [];
							await this.save();
							this.refreshRows();
						});
					}),
			},
			{ name: t("set.canvasUrl"), desc: t("set.canvasUrlDesc"), visible: () => s.lms === "canvas", render: this.text("canvasUrl", { placeholder: "https://school.instructure.com" }) },
			{
				name: t("set.canvasToken"),
				desc: t("set.canvasTokenDesc"),
				visible: () => s.lms === "canvas",
				render: (st) => {
					password("canvasToken")(st);
					test(st);
				},
			},
			{ name: t("set.moodleUrl"), desc: t("set.moodleUrlDesc"), visible: () => s.lms === "moodle", render: this.text("moodleUrl", { placeholder: "https://moodle.school.edu" }) },
			{
				name: t("set.moodleToken"),
				desc: t("set.moodleTokenDesc"),
				visible: () => s.lms === "moodle",
				render: (st) => {
					password("moodleToken")(st);
					test(st);
				},
			},
			{
				name: t("set.names"),
				desc: t("set.namesDesc"),
				visible: lmsOn,
				render: (st) => {
					const rows = createDiv({ cls: "lc-alias-rows" });
					// Inside the row, on a line of its own: Obsidian 1.13+ hands the row over before it is on
					// the page, so there is no "after the row" to put the list at yet.
					st.settingEl.addClass("lc-alias-host");
					st.settingEl.appendChild(rows);
					const renderRows = (): void => {
						rows.empty();
						const courses = this.plugin.allCourses;
						if (courses.length === 0) {
							rows.createDiv({ cls: "lc-setting-result", text: this.plugin.lms().configured ? t("set.clickLoad") : t("set.siteFirst") });
							return;
						}
						const hidden = hiddenCourseIds(s);
						for (const course of courses) {
							const isHidden = hidden.has(course.id);
							const row = new Setting(rows).setName(course.name).setDesc(`${course.courseCode}${course.term ? ` · ${course.term}` : ""} · id ${course.id}${isHidden ? ` · ${t("set.hidden")}` : ""}`);
							row.settingEl.addClass("lc-alias-row");
							if (isHidden) row.settingEl.addClass("lc-alias-row-hidden");
							row.addText((c) => {
								const current = vaultCourseName(s, course);
								c.setPlaceholder(course.name)
									.setValue(current === course.name ? "" : current)
									.setDisabled(isHidden)
									.onChange(async (v) => {
										setCourseAlias(s, course, v);
										await this.save();
									});
							});
							row.addExtraButton((b) =>
								b
									.setIcon(isHidden ? "eye" : "eye-off")
									.setTooltip(isHidden ? t("set.showCourse") : t("set.hideCourse"))
									.onClick(async () => {
										await this.plugin.setCourseHidden(course.id, !isHidden);
										renderRows();
									}),
							);
						}
					};
					st.addButton((b) =>
						b.setButtonText(t("set.loadCourses")).onClick(async () => {
							try {
								await this.plugin.refreshCourses();
								renderRows();
							} catch (err) {
								new Notice(reasonOf(err), 8000);
							}
						}),
					);
					renderRows();
					if (this.plugin.lms().configured && this.plugin.allCourses.length === 0) void this.plugin.refreshCourses().then(renderRows).catch(() => undefined);
					return () => rows.remove();
				},
			},
			{ name: t("set.namesRaw"), advanced: true, desc: t("set.namesRawDesc"), visible: lmsOn, render: this.area("courseAliases", "12345 = CSCI578") },
			{ name: t("set.overrides"), advanced: true, desc: t("set.overridesDesc"), visible: lmsOn, render: this.area("courseNotes", "12345 = Courses/CS101.md") },
		];
	}

	/** Matching and pulling need a course site; reading, linking and keeping work with a deck of one's own, too. */
	private slideRows(lmsOn: () => boolean): Row[] {
		const s = this.s;
		return [
			{
				name: t("set.match"),
				desc: t("set.matchDesc"),
				visible: lmsOn,
				render: (st) => {
					// What the choice means, not all four at once.
					const note = st.descEl.createDiv({ cls: "lc-setting-note" });
					const describe = (): void => note.setText(t(MATCH_NOTES[parseSlideMatching(s.slideMatching)], { command: t(s.slideMatching === "off" ? "cmd.pullToday" : "cmd.chooseSlides") }));
					st.addDropdown((d) =>
						d
							.addOption("ask", t("set.matchAsk"))
							.addOption("auto", t("set.matchAuto"))
							.addOption("always", t("set.matchAlways"))
							.addOption("off", t("set.off"))
							.setValue(s.slideMatching)
							.onChange(async (v) => {
								s.slideMatching = parseSlideMatching(v);
								describe();
								await this.save();
							}),
					);
					describe();
				},
			},
			{
				name: t("set.daily"),
				desc: t("set.dailyDesc", { ask: t("set.matchAsk") }),
				visible: lmsOn,
				render: (st) => {
					const out = this.result(st);
					const describe = (): void => {
						const day = s.lastCanvasPull ? new Date(`${s.lastCanvasPull}T12:00`) : null;
						out.setText(day && !Number.isNaN(day.getTime()) ? t("set.lastPull", { date: day.toLocaleDateString(dateLocale(), { dateStyle: "long" }) }) : "");
					};
					this.toggle("autoPullDaily")(st);
					st.addButton((b) =>
						b.setButtonText(t("set.pullNow")).onClick(async () => {
							b.setDisabled(true);
							// It says itself what it found, and what went wrong.
							await this.plugin.pullSlidesCommand(toISODate());
							b.setDisabled(false);
							describe();
						}),
					);
					describe();
				},
			},
			{ name: t("set.lookBack"), advanced: true, desc: t("set.lookBackDesc"), visible: lmsOn, render: this.number("lookbackDays", 1) },
			{ name: t("set.own"), desc: t("set.ownDesc", { command: t("cmd.alignSlides") }), render: this.toggle("readOwnSlides") },
			{ name: t("set.link"), desc: t("set.linkDesc", { command: t("cmd.alignSlides") }), render: this.toggle("alignSlides") },
			{
				name: t("set.convert"),
				desc: t("set.convertDesc", { command: t("cmd.convertPptx") }),
				visible: lmsOn,
				render: (st) => {
					const out = this.result(st);
					const describe = async (): Promise<void> => {
						const c = s.convertPptxToPdf ? await this.plugin.pptxConverter() : undefined;
						out.setText(c === undefined ? "" : c ? t("set.converter", { name: c.kind === "powerpoint" ? "PowerPoint" : "LibreOffice", path: c.path }) : t("set.noConverter"));
						out.toggleClass("lc-ok", !!c);
					};
					this.toggle("convertPptxToPdf", describe)(st);
					void describe();
				},
			},
			{ name: t("set.keepPptx"), advanced: true, desc: t("set.keepPptxDesc"), render: this.toggle("keepPptx") },
		];
	}

	private summaryRows(ollama: () => boolean): Row[] {
		const s = this.s;
		const testRow = (st: Setting): void => {
			const out = this.result(st);
			st.addButton((b) =>
				b.setButtonText(t("setup.test")).onClick(async () => {
					try {
						const client = this.plugin.llm();
						const version = await client.version();
						const models = await client.listModels();
						out.setText(t("set.modelsFound", { server: ollama() ? `Ollama ${version}` : version, count: models.length, list: models.map((m) => m.name).join(", ") }));
						out.addClass("lc-ok");
					} catch (err) {
						out.setText(reasonOf(err));
						out.removeClass("lc-ok");
					}
				}),
			);
		};
		const lva = this.plugin.localVaultAgentApi();
		return [
			{
				name: t("set.chatServer"),
				desc: t("set.chatServerDesc"),
				render: (st) =>
					st.addDropdown((d) =>
						d
							.addOption("ollama", "Ollama")
							.addOption("openai", t("set.chatOpenAi"))
							.setValue(s.llmProvider)
							.onChange(async (v) => {
								s.llmProvider = v === "openai" ? "openai" : "ollama";
								await this.save();
								this.refreshRows();
							}),
					),
			},
			{
				name: t("set.ollamaUrl"),
				desc: t("set.ollamaUrlDesc"),
				visible: ollama,
				render: (st) => {
					this.text("ollamaUrl", { placeholder: DEFAULT_SETTINGS.ollamaUrl, fallback: DEFAULT_SETTINGS.ollamaUrl })(st);
					testRow(st);
				},
			},
			{
				name: t("set.lva"),
				desc: t("set.lvaDesc"),
				visible: () => ollama() && typeof lva?.ollama === "function",
				render: (st) =>
					st.addButton((b) =>
						b.setButtonText(t("set.lva")).onClick(async () => {
							try {
								const got = lva?.ollama?.();
								if (got?.url) s.ollamaUrl = got.url.trim();
								if (got?.model) s.ollamaModel = got.model.trim();
								await this.save();
								new Notice(`Ollama: ${s.ollamaUrl} · ${s.ollamaModel}`);
								this.rerender();
							} catch (err) {
								new Notice(t("set.lvaFailed", { reason: reasonOf(err) }), 8000);
							}
						}),
					),
			},
			{
				name: t("set.chatModel"),
				desc: t("set.chatModelDesc"),
				visible: ollama,
				render: (st) => {
					const rec = this.result(st);
					this.text("ollamaModel", { fallback: DEFAULT_SETTINGS.ollamaModel })(st);
					void machineRecommendation().then(({ rec: r }) => rec.setText(t("set.recommended", { model: r.chatModel, why: r.chatWhy })));
				},
			},
			{
				name: t("set.serverUrl"),
				desc: t("set.serverUrlDesc"),
				visible: () => !ollama(),
				render: (st) => {
					this.text("openaiUrl", { placeholder: "http://localhost:1234", fallback: "http://localhost:1234" })(st);
					testRow(st);
				},
			},
			{ name: t("set.modelName"), desc: t("set.modelNameDesc"), visible: () => !ollama(), render: this.text("openaiModel", { placeholder: "qwen3.5-9b-instruct" }) },
			{
				name: t("set.apiKey"),
				desc: t("set.apiKeyDesc"),
				visible: () => !ollama(),
				render: (st) =>
					st.addText((c) => {
						c.inputEl.type = "password";
						c.setValue(s.openaiKey).onChange(async (v) => {
							s.openaiKey = v.trim();
							await this.save();
						});
					}),
			},
			{ name: t("set.numCtx"), advanced: true, desc: t("set.numCtxDesc"), render: this.number("numCtx", 2048) },
			{
				name: t("set.thinking"), advanced: true,
				desc: t("set.thinkingDesc"),
				visible: ollama,
				render: (st) =>
					st.addDropdown((d) =>
						d
							.addOption("off", t("set.off"))
							.addOption("auto", t("set.thinkingAuto"))
							.addOption("on", t("set.on"))
							.setValue(s.thinking)
							.onChange(async (v) => {
								s.thinking = v === "on" ? "on" : v === "auto" ? "auto" : "off";
								await this.save();
							}),
					),
			},
			{ name: t("set.summarizeOnStop"), render: this.toggle("summarizeOnStop") },
			{
				name: t("set.deadlines"),
				desc: t("set.deadlinesDesc"),
				render: this.toggle("deadlinesToTodo"),
			},
			{
				name: t("set.flashcards"),
				desc: t("set.flashcardsDesc"),
				render: this.toggle("flashcards"),
			},
			{ name: t("set.instructions"), desc: t("set.instructionsDesc"), render: this.area("summaryInstructions") },
		];
	}
}

class LogModal extends Modal {
	constructor(
		app: App,
		private text: string,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(t("set.logTitle"));
		this.contentEl.createEl("pre", { text: this.text, cls: "lc-log" });
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
