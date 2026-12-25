// Installing whisper.cpp and downloading models, shared by the settings tab and the setup checklist.

import { type App, Modal } from "obsidian";
import { forEveryLanguage, knowsLanguage, SEVERAL_LANGUAGES, speechCode } from "./core/whisper/languages";
import { downloadModel, findModel, formatBytes, isModelInstalled, modelUrl, type ModelEntry } from "./core/whisper/models";
import { installHint, locateWhisperServer } from "./core/whisper/locate";
import { hasOllama, LocalSetup } from "./core/local-setup";
import { INSTALL_SCRIPT_WINDOWS, installerArgs, type WhisperBuild } from "./core/whisper/installer";
import { runProblem, type RunProblem } from "./core/whisper/run-check";
import { nodeDownloadDeps, nodeLocateDeps, runWindowsInstaller, tryRun } from "./node/deps";
import { recommendModels, type HardwareInfo, type Recommendation } from "./core/hardware";
import { cpuCount, defaultThreads, detectGpu, ramGb } from "./node/deps";
import { fasterModel, keepsUp, offeredModel, processorOf, suggestedModel, testClip } from "./core/whisper/speed";
import { sendWav } from "./speech";
import { LcNotice as Notice, logError } from "./report-modal";
import { DEFAULT_SETTINGS } from "./settings";
import { t } from "./i18n";
import type LectureCompanionPlugin from "./main";

const CPU_BUILD = "whisper-bin-x64.zip (9 MB; on an ARM computer whisper-bin-win-cpu-arm64.zip, 4 MB)";
const GPU_BUILD = "whisper-bin-win-cuda-12.4.0-x64.zip (650 MB; needs an NVIDIA driver from 2024 or later)";

/**
 * Runs the bundled installer script in a visible PowerShell window. The plugin itself never
 * downloads or writes an executable: the user starts the script, watches it, and can close it;
 * it fetches the official whisper.cpp release and verifies its checksum. Returns true when started.
 */
export async function installWhisperWindows(plugin: LectureCompanionPlugin, build: WhisperBuild): Promise<boolean> {
	const ok = await new ConfirmModal(
		plugin.app,
		build === "cuda" ? "Install whisper.cpp (GPU build)" : "Install whisper.cpp (CPU build)",
		[
			"A PowerShell window will open and run the installer script that ships with this plugin.",
			`It downloads ${build === "cuda" ? GPU_BUILD : CPU_BUILD} from github.com/ggml-org/whisper.cpp (release b5454), verifies its SHA-256, and unpacks it to %LOCALAPPDATA%\\whisper.cpp.`,
			"Nothing is installed system-wide and no administrator rights are needed. Close the window when it prints \"Installed\". The setup checklist sees it by itself; in the settings, click Detect.",
		].join("\n"),
		"Open installer",
	).ask();
	if (!ok) return false;
	try {
		await openWindowsInstaller(plugin, build);
		new Notice("The installer is running in a PowerShell window.", 10_000);
		return true;
	} catch (err) {
		new Notice(`Could not start the installer: ${(err as Error).message}`, 10_000);
		return false;
	}
}

async function openWindowsInstaller(plugin: LectureCompanionPlugin, build: WhisperBuild): Promise<void> {
	const dir = plugin.vault.pluginDir(plugin.manifest.id, plugin.manifest.dir);
	await runWindowsInstaller(dir, INSTALL_SCRIPT_WINDOWS, (p) => installerArgs(p, build));
	if (build === "cuda" && !plugin.settings.extraServerArgs.includes("-fa")) plugin.settings.extraServerArgs = `${plugin.settings.extraServerArgs} -fa`.trim();
	plugin.settings.whisperBinaryPath = "";
	// Another build has another speed (the one for the GPU, for ARM).
	plugin.vault.speeds().write({});
	await plugin.saveSettings();
	plugin.server.stop();
}

/** Why the whisper-server that is found on this computer does not start; null when it does, or none is found. */
export async function whisperProblem(plugin: LectureCompanionPlugin): Promise<RunProblem | null> {
	const found = await locateWhisperServer(plugin.settings.whisperBinaryPath, nodeLocateDeps());
	return found ? runProblem(process.platform, await tryRun(found)) : null;
}

/**
 * Starts Whisper with the chosen model and times a request, in seconds; null while the computer is
 * busy with a lecture, which must not share the processor with a test. Rejects when Whisper
 * does not start or does not answer: better here than at the beginning of a lecture.
 */
export async function testWhisper(plugin: LectureCompanionPlugin): Promise<number | null> {
	const busy = (): boolean => plugin.session.isBusy || plugin.userWorkRunning() || plugin.whisperShared;
	if (busy()) return null;
	const model = plugin.settings.whisperModel;
	const url = await plugin.startServer();
	const clip = testClip();
	let best = Infinity;
	// Twice, because the first request also warms the model up; not when that would take a minute.
	for (let i = 0; i < 2 && (i === 0 || best < 30); i++) {
		const began = performance.now();
		// As in a lecture: with a language to recognize, a request takes 1.5 to 1.9 times as long (docs/measured.md).
		await sendWav(plugin, url, clip, { language: speechCode(plugin.settings.language) === SEVERAL_LANGUAGES ? undefined : "en" });
		best = Math.min(best, (performance.now() - began) / 1000);
	}
	plugin.server.touch();
	if (busy()) return null;
	plugin.recordSpeed(model, best);
	return best;
}

/** Speech goes to a service or to a server of the student's own: nothing is set up for it here. */
function speechElsewhere(plugin: LectureCompanionPlugin): boolean {
	return plugin.settings.speechProvider === "api" || plugin.settings.remoteWhisperUrl.trim() !== "";
}

/** What "Set it up for me" works on: the parts that are here, and how the missing ones are got. */
export function makeLocalSetup(plugin: LectureCompanionPlugin): LocalSetup {
	const s = plugin.settings;
	const elsewhere = (): boolean => speechElsewhere(plugin);
	const ollama = (): boolean => s.llmProvider === "ollama";
	const model = (): ModelEntry => {
		const entry = findModel(s.whisperModel);
		if (!entry) throw new Error(`Unknown model "${s.whisperModel}"`);
		return entry;
	};
	/** Calls on only when the text is another one: a download reports every few kilobytes. */
	const changes = (fn: (text: string) => void): ((text: string) => void) => {
		let last = "";
		return (text) => {
			if (text !== last) fn((last = text));
		};
	};
	return new LocalSetup({
		ready: async (step) => {
			if (step === "whisper") return elsewhere() || (await locateWhisperServer(s.whisperBinaryPath, nodeLocateDeps())) !== null;
			if (step === "model") return elsewhere() || (await isModelInstalled(plugin.modelsDir, model(), nodeDownloadDeps()));
			if (!ollama()) return true;
			if (step === "chat") return Promise.race([plugin.ollama.version().then(() => true), new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 4000))]);
			return (await plugin.ollama.listModels()).some((m) => m.name === s.ollamaModel || m.name === `${s.ollamaModel}:latest`);
		},
		problem: async (step) => (step === "whisper" && !elsewhere() ? ((await whisperProblem(plugin))?.text ?? null) : null),
		installWhisper: async () => {
			if (process.platform === "win32") {
				await openWindowsInstaller(plugin, (await machineRecommendation()).hw.gpu.vendor === "nvidia" ? "cuda" : "cpu");
				return t("setup.doInstaller");
			}
			const hint = installHint(process.platform, process.arch);
			if (!hint.command) return hint.text;
			const copied = await navigator.clipboard.writeText(hint.command).then(
				() => true,
				() => false,
			);
			return t(copied ? "setup.doPaste" : "setup.doRun", { command: copied ? (hint.commandLabel ?? hint.command) : hint.command });
		},
		getChatServer: async () => {
			if (await hasOllama(nodeLocateDeps())) return t("setup.doStartOllama");
			window.open("https://ollama.com/download");
			return t("setup.doOllama");
		},
		downloadModel: async (onProgress, signal) => {
			const entry = model();
			const say = changes(onProgress);
			await downloadModel(plugin.modelsDir, entry, nodeDownloadDeps(), (received, total) => say(t("setup.percentOf", { percent: total > 0 ? Math.floor((received / total) * 100) : 0, size: formatBytes(total || entry.bytes) })), signal);
		},
		downloadChatModel: async (onProgress, signal) => {
			const name = s.ollamaModel;
			const say = changes(onProgress);
			await plugin.ollama.pull(name, (status, fraction) => say(t("setup.pulling", { model: name, status: fraction >= 0 ? `${Math.floor(fraction * 100)}%` : status })), signal);
		},
		testText: t("setup.testing"),
		test: async () => {
			if (!elsewhere()) await testWhisper(plugin);
		},
		sleep: (ms, signal) =>
			new Promise((resolve) => {
				const timer = window.setTimeout(resolve, ms);
				signal.addEventListener("abort", () => {
					window.clearTimeout(timer);
					resolve();
				}, { once: true });
			}),
		partReady: () => {
			plugin.servicesChanged();
		},
		ended: ({ speech, chat }) => {
			const sec = elsewhere() ? undefined : plugin.whisperSpeeds[s.whisperModel];
			const slow = speech && sec !== undefined && !keepsUp(sec) && fasterModel(s.whisperModel) !== null;
			const better = speech && sec !== undefined && keepsUp(sec) ? offeredModel(s.whisperModel, s.whisperModel, plugin.whisperSpeeds, processorOf(process.platform, process.arch)) : null;
			const done = t(speech && chat ? "notice.setupDone" : speech ? "notice.setupSpeech" : "notice.setupUnfinished");
			new Notice(slow ? `${done} ${t("notice.setupSlow", { model: s.whisperModel })}` : better ? `${done} ${t("notice.setupRoom", { model: better })}` : done, 15_000);
		},
		log: (message) => logError(message),
	});
}

/** "Set it up for me": names everything that is fetched, once, and then runs. False: the student said no. */
export async function setUpHere(plugin: LectureCompanionPlugin): Promise<boolean> {
	const setup = plugin.localSetup;
	if (setup.running) return true;
	const s = plugin.settings;
	const { hw, rec } = await machineRecommendation();
	const deps = nodeDownloadDeps();
	// The models suggested for this computer, unless the student chose others or has the set ones already.
	const has = async (id: string): Promise<boolean> => {
		const entry = findModel(id);
		return entry !== undefined && (await isModelInstalled(plugin.modelsDir, entry, deps));
	};
	const elsewhere = speechElsewhere(plugin);
	const wanted = !elsewhere && s.whisperModel === DEFAULT_SETTINGS.whisperModel && !(await has(s.whisperModel)) ? suggestedModel(rec.whisperModel, plugin.whisperSpeeds) : s.whisperModel;
	// One that knows English only is of no use for lectures in another language.
	const whisperModel = elsewhere || knowsLanguage(wanted, s.language) ? wanted : forEveryLanguage(wanted);
	const installed = s.llmProvider === "ollama" ? await plugin.ollama.listModels().catch(() => []) : [];
	const hasChat = installed.some((m) => m.name === s.ollamaModel || m.name === `${s.ollamaModel}:latest`);
	const chatModel = s.ollamaModel === DEFAULT_SETTINGS.ollamaModel && !hasChat ? rec.chatModel : s.ollamaModel;
	const lines: string[] = [];
	if (!elsewhere && (await locateWhisperServer(s.whisperBinaryPath, nodeLocateDeps())) === null) {
		const hint = installHint(process.platform, process.arch);
		if (process.platform === "win32") lines.push(t("setup.planWindows", { file: hw.gpu.vendor === "nvidia" ? GPU_BUILD : CPU_BUILD }));
		else if (process.platform === "linux" && hint.command) lines.push(t("setup.planLinux", { text: hint.text }));
		else lines.push(hint.command ? t("setup.planCommand", { command: hint.command }) : t("setup.planManual"));
	}
	const entry = findModel(whisperModel);
	if (!elsewhere && entry && !(await has(whisperModel))) lines.push(t("setup.planModel", { model: entry.id, size: formatBytes(entry.bytes) }));
	if (s.llmProvider === "ollama" && !hasChat) lines.push(t("setup.planChat", { model: chatModel }));
	if (lines.length > 0 && !(await new ConfirmModal(plugin.app, t("setup.planTitle"), [...lines, t("setup.planEnd")].join("\n"), t("setup.planStart")).ask())) return false;
	if (s.whisperModel !== whisperModel || s.ollamaModel !== chatModel) {
		s.whisperModel = whisperModel;
		s.ollamaModel = chatModel;
		await plugin.saveSettings();
		plugin.server.stop();
	}
	void setup.run();
	return true;
}

/** Asks, then downloads and verifies a model; `onProgress` gets 0..1. Resolves true when installed. */
export async function downloadWhisperModel(plugin: LectureCompanionPlugin, entry: ModelEntry, onProgress: (fraction: number, text: string) => void, signal?: AbortSignal, confirm = true): Promise<boolean> {
	if (confirm) {
		const ok = await new ConfirmModal(plugin.app, "Download Whisper model", `This downloads ${entry.file} (${formatBytes(entry.bytes)}) from\n${modelUrl(entry)}\ninto the plugin folder and verifies its SHA-256. Continue?`).ask();
		if (!ok) return false;
	}
	try {
		await downloadModel(plugin.modelsDir, entry, nodeDownloadDeps(), (received, total) => onProgress(total > 0 ? received / total : 0, `Downloading ${entry.file}: ${formatBytes(received)} of ${formatBytes(total || entry.bytes)}`), signal);
		new Notice(`${entry.file} downloaded and verified.`);
		return true;
	} catch (err) {
		if (err instanceof Error && err.name === "AbortError") return false;
		new Notice(`Download failed: ${(err as Error).message}`, 8000);
		return false;
	}
}

let cached: Promise<{ hw: HardwareInfo; rec: Recommendation }> | undefined;

/** This computer's hardware and the models suggested for it (looked up once per session). */
export function machineRecommendation(): Promise<{ hw: HardwareInfo; rec: Recommendation }> {
	cached ??= detectGpu().then((gpu) => {
		const hw: HardwareInfo = { platform: process.platform, arch: process.arch, cpuCores: defaultThreads(), logicalCpus: cpuCount(), ramGb: ramGb(), gpu };
		return { hw, rec: recommendModels(hw) };
	});
	return cached;
}

export class ConfirmModal extends Modal {
	private resolve?: (ok: boolean) => void;

	constructor(
		app: App,
		private heading: string,
		private message: string,
		private okLabel = "Download",
	) {
		super(app);
	}

	ask(): Promise<boolean> {
		this.open();
		return new Promise((resolve) => {
			this.resolve = resolve;
		});
	}

	onOpen(): void {
		this.titleEl.setText(this.heading);
		for (const line of this.message.split("\n")) this.contentEl.createEl("p", { text: line });
		const row = this.contentEl.createDiv({ cls: "modal-button-container" });
		const yes = row.createEl("button", { text: this.okLabel, cls: "mod-cta" });
		yes.addEventListener("click", () => {
			this.resolve?.(true);
			this.resolve = undefined;
			this.close();
		});
		row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
		window.setTimeout(() => yes.focus(), 0);
	}

	onClose(): void {
		this.resolve?.(false);
		this.resolve = undefined;
		this.contentEl.empty();
	}
}
