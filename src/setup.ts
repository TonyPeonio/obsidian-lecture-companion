// First-run setup checklist: each requirement with its live status and a button that fixes it,
// models recommended for this computer, a sample lecture to see results at once, and the way
// around all of it: a service the student has an API key for.

import { type App, Modal, setIcon } from "obsidian";
import { forEveryLanguage, interfaceCode, knowsLanguage, languageChoices, SEVERAL_LANGUAGES, SPEECH_LANGUAGES, speechCode } from "./core/whisper/languages";
import { findModel, formatBytes, isModelInstalled } from "./core/whisper/models";
import { installHint, locateWhisperServer } from "./core/whisper/locate";
import { nodeDownloadDeps, nodeLocateDeps } from "./node/deps";
import { LMS_LABELS } from "./core/lms";
import { suggestedIsQuicker, usesNvidia } from "./core/hardware";
import { isThisComputer } from "./core/providers";
import { hostOf } from "./core/whisper/speech-api";
import { fasterModel, keepsUp, offeredModel, processorOf } from "./core/whisper/speed";
import { HostedSetupModal } from "./hosted-setup";
import { hasOllama, SETUP_STEPS, type SetupState, type SetupStep } from "./core/local-setup";
import { commandHere, downloadWhisperModel, installWhisperWindows, machineRecommendation, setUpHere, testWhisper, whisperProblem } from "./whisper-setup";
import { LcNotice as Notice } from "./report-modal";
import { currentLocale, languageName, reasonOf, t } from "./i18n";
import type LectureCompanionPlugin from "./main";

type State = "ok" | "missing" | "optional" | "checking";

interface RowEls {
	icon: HTMLElement;
	status: HTMLElement;
	actions: HTMLElement;
}

export class SetupModal extends Modal {
	private rows = new Map<string, RowEls>();
	private abort = new AbortController();
	private closed = false;
	private hereBtn!: HTMLButtonElement;
	/** What this dialog has shown of each step of "Set it up for me": the progress of one must not draw the others again. */
	private shown = new Map<SetupStep, SetupState>();
	private wasRunning = false;
	/** The Whisper model's own Download button is at work. */
	private downloading = false;
	/** The rows whose part is not there. */
	private missing = new Set<string>();
	private stopListening: () => void = () => undefined;
	private watchTimer?: number;

	constructor(
		app: App,
		private plugin: LectureCompanionPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("lc-setup-modal");
		this.titleEl.setText(t("setup.title"));
		const c = this.contentEl;
		c.createEl("p", { cls: "setting-item-description", text: `${t("setup.intro")} ${t("setup.where", { folder: this.plugin.settings.courseFolder })}` });
		this.askLanguage(c);
		const sample = c.createDiv({ cls: "lc-setup-sample" });
		const sampleText = sample.createDiv();
		sampleText.createDiv({ cls: "lc-setup-label", text: t("setup.sample") });
		sampleText.createDiv({ cls: "lc-setup-status", text: t("setup.sampleDesc") });
		sample.createEl("button", { text: t("setup.trySample") }).addEventListener("click", () => {
			this.close();
			void this.plugin.createSample();
		});
		c.createEl("h4", { text: t("setup.waysTitle") });
		const ways = c.createDiv({ cls: "lc-setup-ways" });
		const way = (title: string, desc: string): HTMLElement => {
			const el = ways.createDiv({ cls: "lc-setup-way" });
			el.createDiv({ cls: "lc-setup-label", text: title });
			el.createDiv({ cls: "lc-setup-status", text: desc });
			return el;
		};
		this.hereBtn = way(t("setup.localTitle"), t("setup.localDesc")).createEl("button", { cls: "mod-cta" });
		this.hereBtn.addEventListener("click", () => {
			const setup = this.plugin.localSetup;
			if (setup.running) return setup.cancel();
			void setUpHere(this.plugin);
		});
		way(t("setup.hostedTitle"), t("setup.hostedDesc"))
			.createEl("button", { text: t("setup.hostedButton") })
			.addEventListener("click", () => new HostedSetupModal(this.app, this.plugin, (used) => {
				if (!used) return;
				this.showProgress();
				void this.refresh();
			}).open());
		const rec = c.createDiv({ cls: "lc-setup-rec", attr: { "aria-live": "polite" } });
		rec.setText(`${t("setup.recommended")}: ${t("setup.checking")}`);
		void machineRecommendation().then(({ hw, rec: r }) => {
			rec.empty();
			rec.createEl("strong", { text: `${t("setup.recommended")}: ` });
			const computer = [t("setup.computer", { cores: hw.cpuCores, ram: Math.round(hw.ramGb) }), hw.gpu.name ?? (hw.gpu.vendor === "apple" ? "Apple silicon" : "")].filter(Boolean).join(", ");
			rec.appendText(t("setup.models", { whisper: r.whisperModel, chat: r.chatModel, build: r.build, computer }));
		});
		const list = c.createEl("ul", { cls: "lc-setup-list", attr: { role: "list" } });
		for (const [id, label] of [
			["whisper", t("setup.whisper")],
			["model", t("setup.model")],
			["chat", t("setup.chatServer")],
			["chatModel", t("setup.chatModel")],
			["lms", t("setup.lms")],
		] as const) {
			const li = list.createEl("li", { cls: "lc-setup-row" });
			const icon = li.createSpan({ cls: "lc-setup-icon", attr: { "aria-hidden": "true" } });
			const body = li.createDiv({ cls: "lc-setup-body" });
			body.createDiv({ cls: "lc-setup-label", text: label });
			const status = body.createDiv({ cls: "lc-setup-status", attr: { "aria-live": "polite" } });
			const actions = li.createDiv({ cls: "lc-setup-actions" });
			this.rows.set(id, { icon, status, actions });
		}
		const buttons = c.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: t("setup.openSettings") }).addEventListener("click", () => {
			this.close();
			this.plugin.openSettings();
		});
		const done = buttons.createEl("button", { text: t("setup.done"), cls: "mod-cta" });
		done.addEventListener("click", () => this.close());
		this.stopListening = this.plugin.localSetup.subscribe(() => this.showProgress());
		this.showProgress();
		void this.refresh();
		// Obsidian gives the keyboard to the first control, which is the list of languages: a letter or an
		// arrow key, pressed to scroll, would choose another one. Tab still goes there first.
		c.tabIndex = -1;
		window.setTimeout(() => c.focus({ preventScroll: true }), 0);
	}

	onClose(): void {
		this.closed = true;
		this.stopListening();
		if (this.downloading) new Notice(t("setup.downloadStopped"), 10_000);
		window.clearInterval(this.watchTimer);
		this.abort.abort();
		this.contentEl.empty();
		this.plugin.servicesChanged();
	}

	/**
	 * The language of the lectures, before the ways to set it up: it counts for both of them. Whisper is
	 * told it with every request, and a wrong one gives a transcript that is of no use.
	 */
	private askLanguage(parent: HTMLElement): void {
		const s = this.plugin.settings;
		const row = parent.createDiv({ cls: "lc-setup-sample lc-setup-language" });
		const text = row.createDiv();
		text.createEl("label", { cls: "lc-setup-label", text: t("setup.language"), attr: { for: "lc-setup-language" } });
		const hint = text.createDiv({ cls: "lc-setup-status", attr: { id: "lc-setup-language-hint", "aria-live": "polite" } });
		const select = row.createEl("select", { cls: "dropdown", attr: { id: "lc-setup-language", "aria-describedby": "lc-setup-language-hint" } });
		for (const { code, name } of languageChoices(s.language, currentLocale(), t("setup.languageSeveral"), languageName)) select.createEl("option", { value: code, text: name });
		select.value = speechCode(s.language);
		const own = interfaceCode(currentLocale()) || "en";
		let answered = false;
		const explain = (): void =>
			hint.setText(
				select.value === SEVERAL_LANGUAGES
					? t("setup.languageSeveralDesc")
					: select.value === "en" && own !== "en" && !answered
						? t("setup.languageInterface", { language: languageName(own, SPEECH_LANGUAGES[own] ?? own) })
						: t("setup.languageDesc"),
			);
		explain();
		select.addEventListener("change", () => {
			answered = true;
			// With several languages every request takes longer: what was timed before says nothing now.
			if ((speechCode(s.language) === SEVERAL_LANGUAGES) !== (select.value === SEVERAL_LANGUAGES)) this.plugin.vault.speeds().write({});
			s.language = select.value;
			explain();
			// A Whisper that is running is started again with the language at the next request.
			void this.plugin.saveSettings().then(() => this.checkModel());
		});
	}

	/** What "Set it up for me" is doing, in the rows it works on; the rows it is done with are checked again. */
	private showProgress(): void {
		const setup = this.plugin.localSetup;
		const ended = this.wasRunning && !setup.running;
		this.wasRunning = setup.running;
		this.showHereButton();
		if (!setup.running && !ended) return;
		for (const step of SETUP_STEPS) {
			const now = setup.state(step);
			if (this.shown.get(step) === now && !(ended && now.kind === "idle")) continue;
			this.shown.set(step, now);
			if (now.kind === "working") this.show(step, "checking", now.text || t("setup.checking"));
			else if (now.kind === "yours") {
				const again = this.againLabel(step, now.text);
				this.show(step, "missing", now.text, again ? [{ label: again, run: () => setup.again(step) }] : []);
			}
			else if (now.kind !== "idle" || ended) {
				// Done, stopped, or it did not work: the row has its own buttons again, also while other steps go on, and says why.
				void this.check(step).then(() => {
					if (now.kind === "failed" && setup.state(step) === now) this.show(step, "missing", now.reason, null);
				});
			}
		}
	}

	/** What opens the installer (or the page) again, or copies the command again; "" where there is nothing to open. */
	private againLabel(step: SetupStep, text: string): string {
		if (step === "chat") return text === t("setup.doStartOllama") ? "" : t("setup.getOllama");
		if (process.platform === "win32") return t("setup.installOpen");
		return installHint(process.platform, process.arch, t).command ? t("setup.copyCommand") : "";
	}

	/** The button is there while something it can get is missing (or being got). */
	private showHereButton(): void {
		const setup = this.plugin.localSetup;
		const { speechProvider, llmProvider } = this.plugin.settings;
		const speech = speechProvider !== "api" && (this.missing.has("whisper") || this.missing.has("model"));
		const chat = llmProvider === "ollama" && (this.missing.has("chat") || this.missing.has("chatModel"));
		this.hereBtn.setText(t(setup.running ? "setup.hereStop" : "setup.hereStart"));
		this.hereBtn.toggleClass("mod-cta", !setup.running);
		this.hereBtn.toggleClass("is-hidden", !setup.running && !speech && !chat);
		// The same file must not be downloaded twice at once.
		this.hereBtn.disabled = this.downloading && !setup.running;
	}

	/** Whether "Set it up for me" has this row at the moment: it is not checked or given buttons then. */
	private busy(step: string): boolean {
		const kind = this.plugin.localSetup.state(step as SetupStep).kind;
		return kind === "working" || kind === "yours";
	}

	private check(step: SetupStep): Promise<void> {
		return step === "whisper" ? this.checkWhisper() : step === "model" ? this.checkModel() : this.checkChat();
	}

	/** The installer runs in a window of its own: looked for until the program is there. */
	private watchWhisper(): void {
		window.clearInterval(this.watchTimer);
		this.watchTimer = window.setInterval(() => {
			void locateWhisperServer(this.plugin.settings.whisperBinaryPath, nodeLocateDeps()).then(async (found) => {
				// Also what it needs to start: the student may be installing the runtime at the moment.
				if (!found || (await whisperProblem(this.plugin)) || this.closed) return;
				window.clearInterval(this.watchTimer);
				void this.checkWhisper();
				this.plugin.servicesChanged();
			});
		}, 4000);
	}

	private set(id: string, state: State, text: string, actions: { label: string; cta?: boolean; run: (btn: HTMLButtonElement) => unknown }[] = []): void {
		if (id !== "lms" && this.busy(id)) return;
		this.show(id, state, text, actions);
	}

	/** `actions` null: the row keeps the buttons it has. */
	private show(id: string, state: State, text: string, actions: { label: string; cta?: boolean; run: (btn: HTMLButtonElement) => unknown }[] | null = []): void {
		const row = this.rows.get(id);
		if (!row || this.closed) return;
		row.icon.empty();
		setIcon(row.icon, state === "ok" ? "check-circle" : state === "missing" ? "alert-circle" : state === "checking" ? "loader" : "circle-dashed");
		row.icon.className = `lc-setup-icon lc-setup-${state}`;
		// A row that is being checked again keeps what it was: the button does not come and go.
		if (state === "missing") this.missing.add(id);
		else if (state !== "checking") this.missing.delete(id);
		this.showHereButton();
		row.status.setText(text);
		if (!actions) return;
		row.actions.empty();
		for (const a of actions) {
			const btn = row.actions.createEl("button", { text: a.label, cls: a.cta ? "mod-cta" : "" });
			btn.addEventListener("click", () => void a.run(btn));
		}
	}

	async refresh(): Promise<void> {
		for (const id of this.rows.keys()) this.set(id, "checking", t("setup.checking"));
		this.checkLms();
		await Promise.all([this.checkWhisper(), this.checkModel(), this.checkChat()]);
	}

	private async checkWhisper(): Promise<void> {
		const s = this.plugin.settings;
		if (s.speechProvider === "api") {
			return this.set("whisper", "ok", t("setup.speechHosted", { host: hostOf(s.speechApiUrl) }), [{ label: t("setup.useLocal"), run: async () => {
				s.speechProvider = "whisper";
				await this.plugin.saveSettings();
				this.plugin.server.stop();
				this.plugin.refreshViews();
				this.showProgress();
				await this.refresh();
			} }]);
		}
		if (s.remoteWhisperUrl) return this.set("whisper", "ok", t("setup.remoteWhisper", { url: s.remoteWhisperUrl }));
		const found = await locateWhisperServer(s.whisperBinaryPath, nodeLocateDeps());
		const problem = found ? await whisperProblem(this.plugin) : null;
		if (found && !problem) return this.set("whisper", "ok", t("setup.whisperFound", { path: found }));
		const hint = installHint(process.platform, process.arch, t);
		const { hw } = await machineRecommendation();
		const needsBrew = hint.command !== undefined && (await commandHere(hint.command)).needsBrew;
		const actions: { label: string; cta?: boolean; run: () => unknown }[] = [];
		const fix = problem?.fix;
		if (fix) actions.push({ label: fix.label, cta: true, run: () => {
			window.open(fix.url);
			this.watchWhisper();
		} });
		if (process.platform === "win32") {
			const nvidia = usesNvidia(hw.gpu);
			actions.push({ label: nvidia ? t("setup.installGpu") : t("setup.installCpu"), cta: !fix, run: async () => {
				if (await installWhisperWindows(this.plugin, nvidia ? "cuda" : "cpu")) this.watchWhisper();
			} });
		} else if (hint.command) {
			const shown = hint.command;
			actions.push({ label: hint.commandLabel ? t("setup.copyCommand") : t("setup.copyBrew").replace("brew install whisper-cpp", shown), cta: true, run: async () => {
				// Asked again: Homebrew was perhaps installed since the row was drawn.
				const { command, needsBrew } = await commandHere(shown);
				if (needsBrew) window.open("https://brew.sh");
				await navigator.clipboard.writeText(command);
				new Notice(t("setup.copied", { command: hint.commandLabel ?? `“${command}”` }));
				this.watchWhisper();
			} });
		}
		actions.push({ label: t("setup.guide"), run: () => window.open(hint.guideUrl) }, { label: t("setup.detect"), run: () => this.checkWhisper() });
		this.set("whisper", "missing", problem ? problem.text : `${t("setup.whisperMissing")} ${needsBrew ? `${t("setup.needBrew")} ` : ""}${hint.text}`, actions);
	}

	private async checkModel(): Promise<void> {
		const s = this.plugin.settings;
		if (s.speechProvider === "api") return this.set("model", "ok", t("setup.speechHostedModel", { model: s.speechApiModel }));
		if (s.remoteWhisperUrl) return this.set("model", "ok", t("setup.remoteModel"));
		const entry = findModel(s.whisperModel);
		const { rec } = await machineRecommendation();
		const suggested = offeredModel(s.whisperModel, rec.whisperModel, this.plugin.whisperSpeeds, processorOf(process.platform, process.arch));
		const sec = this.plugin.whisperSpeeds[s.whisperModel];
		const use = (id: string, cta: boolean): { label: string; cta: boolean; run: () => Promise<void> } => ({ label: t("setup.use", { model: id }), cta, run: async () => {
			s.whisperModel = id;
			await this.plugin.saveSettings();
			this.plugin.server.stop();
			await this.checkModel();
		} });
		if (!knowsLanguage(s.whisperModel, s.language)) {
			const code = speechCode(s.language);
			const text = code === SEVERAL_LANGUAGES ? t("setup.modelEnglishSeveral", { model: s.whisperModel }) : t("setup.modelEnglish", { model: s.whisperModel, language: languageName(code, SPEECH_LANGUAGES[code] ?? code) });
			return this.set("model", "missing", text, [use(forEveryLanguage(s.whisperModel), true)]);
		}
		const useRec = suggested ? [use(suggested, sec !== undefined && !keepsUp(sec))] : [];
		if (!entry) return this.set("model", "missing", t("setup.unknownModel", { model: s.whisperModel }), useRec);
		if (await isModelInstalled(this.plugin.modelsDir, entry, nodeDownloadDeps())) {
			const text = sec === undefined ? "setup.modelInstalled" : keepsUp(sec) ? (suggested ? "setup.modelRoom" : "setup.modelTested") : fasterModel(entry.id) ? "setup.modelSlow" : "setup.modelSlowest";
			return this.set("model", "ok", t(text, { model: entry.id, sec: String(sec ?? ""), better: suggested ?? "" }), [{ label: t("setup.test"), run: (btn: HTMLButtonElement) => this.testModel(btn) }, ...useRec]);
		}
		this.set("model", "missing", t("setup.modelMissing", { model: entry.id, size: formatBytes(entry.bytes) }), [
			{
				label: `${t("setup.download")} (${formatBytes(entry.bytes)})`,
				cta: true,
				run: async (btn: HTMLButtonElement) => {
					btn.disabled = true;
					this.downloading = true;
					this.showHereButton();
					const status = this.rows.get("model")?.status;
					const ok = await downloadWhisperModel(this.plugin, entry, (_f, text) => status?.setText(text), this.abort.signal, false);
					this.downloading = false;
					this.showHereButton();
					if (ok) await this.checkModel();
					else btn.disabled = false;
				},
			},
			...useRec,
		]);
	}

	/** Transcribes a few seconds with the chosen model: whether it works here, and whether it keeps up. */
	private async testModel(btn: HTMLButtonElement): Promise<void> {
		btn.disabled = true;
		const status = this.rows.get("model")?.status;
		status?.setText(t("setup.testing"));
		try {
			const sec = await testWhisper(this.plugin);
			await this.checkModel();
			if (sec === null) this.rows.get("model")?.status.setText(t("setup.testBusy"));
		} catch (err) {
			btn.disabled = false;
			status?.setText(t("setup.testFailed", { reason: reasonOf(err) }));
		}
	}

	private async checkChat(): Promise<void> {
		const s = this.plugin.settings;
		const ollama = s.llmProvider === "ollama";
		const client = this.plugin.llm();
		const name = ollama ? "Ollama" : t("setup.openAiServer");
		try {
			await Promise.race([client.version(), new Promise((_, reject) => window.setTimeout(() => reject(new Error("timed out")), 4000))]);
		} catch {
			// Installed and only not started (after a restart, say): there is nothing to download then.
			const stopped = ollama && isThisComputer(client.baseUrl) && (await hasOllama(nodeLocateDeps()).catch(() => false));
			this.set("chat", "missing", stopped ? t("setup.chatStopped") : t("setup.chatUnreachable", { name, url: client.baseUrl }), [
				...(ollama && !stopped ? [{ label: t("setup.getOllama"), cta: true, run: () => window.open("https://ollama.com/download") }] : []),
				{ label: t("setup.retry"), run: () => this.checkChat() },
			]);
			this.set("chatModel", "missing", t("setup.chatFirst"));
			return;
		}
		this.set("chat", "ok", t("setup.chatReachable", { name, url: client.baseUrl }));
		const model = this.plugin.chatModel();
		const models = await client.listModels().catch(() => []);
		const { hw, rec } = await machineRecommendation();
		const useRec = ollama && rec.chatModel !== model ? [{ label: t("setup.use", { model: rec.chatModel }), run: async () => {
			s.ollamaModel = rec.chatModel;
			await this.plugin.saveSettings();
			await this.checkChat();
		} }] : [];
		if (!model) return this.set("chatModel", "missing", t("setup.chatModelNone"), [{ label: t("setup.openSettings"), run: () => this.plugin.openSettings() }]);
		if (models.some((m) => m.name === model || m.name === `${model}:latest`)) {
			const quicker = ollama && isThisComputer(client.baseUrl) && suggestedIsQuicker(hw, model);
			return this.set("chatModel", "ok", t(quicker ? "setup.chatModelSlow" : "setup.chatModelOk", { model, better: rec.chatModel }), useRec);
		}
		this.set("chatModel", "missing", t("setup.chatModelMissing", { model }), [
			...(ollama
				? [{
						label: t("setup.pull", { model }),
						cta: true,
						run: async (btn: HTMLButtonElement) => {
							btn.disabled = true;
							const status = this.rows.get("chatModel")?.status;
							try {
								await this.plugin.ollama.pull(model, (st, f) => status?.setText(t("setup.pulling", { model, status: f >= 0 ? `${Math.round(f * 100)}%` : st })), this.abort.signal);
								new Notice(t("setup.downloaded", { model }));
								await this.checkChat();
							} catch (err) {
								if (!(err instanceof Error && err.name === "AbortError")) status?.setText(t("setup.downloadFailed", { reason: reasonOf(err) }));
								btn.disabled = false;
							}
						},
					}]
				: []),
			...useRec,
		]);
	}

	private checkLms(): void {
		const lms = this.plugin.lms();
		if (lms.configured) this.set("lms", "ok", t("setup.lmsOk", { lms: LMS_LABELS[lms.kind] }));
		else this.set("lms", "optional", t("setup.lmsNone"), [{ label: t("setup.openSettings"), run: () => { this.close(); this.plugin.openSettings(); } }]);
	}
}
