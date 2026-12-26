// Which Whisper and chat models to suggest for this computer. Live transcription has to keep up
// with speech, and the chat model plus a 32k context has to fit in (video) memory; both depend on
// the GPU (NVIDIA through CUDA, Apple silicon through Metal) or, without one, the CPU cores and RAM.

import { english, type Translate } from "../i18n-en";

export interface HardwareInfo {
	/** Node's process.platform */
	platform: string;
	/** Node's process.arch */
	arch: string;
	/** Physical CPU cores (or a good guess). */
	cpuCores: number;
	/** What the system calls processors: two per core on most Intel and AMD laptops. */
	logicalCpus?: number;
	ramGb: number;
	gpu: { vendor: "nvidia" | "apple" | "none"; name?: string; vramGb?: number };
}

export interface Recommendation {
	whisperModel: string;
	whisperWhy: string;
	/** Ollama tag. */
	chatModel: string;
	chatWhy: string;
	/** One line about the whisper.cpp build to use. */
	build: string;
}

/** An NVIDIA card that is of use here. One with less memory holds neither the large Whisper model nor a chat model. */
export function usesNvidia(gpu: HardwareInfo["gpu"]): boolean {
	return gpu.vendor === "nvidia" && (gpu.vramGb ?? 0) >= 4;
}

/** Memory a chat model may use: VRAM on NVIDIA, part of unified memory on Apple silicon, part of RAM otherwise. */
export function chatMemoryGb(hw: HardwareInfo): number {
	if (usesNvidia(hw.gpu)) return hw.gpu.vramGb ?? 0;
	if (hw.gpu.vendor === "apple") return hw.ramGb * 0.6;
	return hw.ramGb * 0.5;
}

/** No graphics card the setup knows of: the chat model runs on the processor (or on an AMD or Intel card, if Ollama can use it). */
function onProcessor(hw: HardwareInfo): boolean {
	return hw.gpu.vendor !== "apple" && !usesNvidia(hw.gpu);
}

/**
 * On the processor alone what counts is the time, not only whether the model fits. Measured in CI on
 * four processors (docs/measured.md), fifty minutes of lecture: qwen3.5:9b, suggested from 20 GB up until
 * 0.11.0, takes about 15 minutes, gemma4:e4b 6 to 10. Against qwen3.5:4b, suggested for 16 GB until then,
 * it saves 10 to 24% on x64 and 43% on Windows on ARM, where reading takes most of the time, and it left
 * out none of the deadlines. It takes 5.6 GB, a gigabyte more. gemma4:e2b is quicker still, but got definitions wrong.
 */
function processorModel(mem: number): string {
	return mem >= PROCESSOR_MODEL_GB ? "gemma4:e4b-it-qat" : mem >= 6 ? "qwen3.5:4b" : "qwen3.5:2b";
}

/** Half the memory of a computer sold with 16 GB, of which the system reports a little less. */
const PROCESSOR_MODEL_GB = 7;

/** Whether the suggested chat model is done much sooner than the one that is set. */
export function suggestedIsQuicker(hw: HardwareInfo, current: string): boolean {
	if (!onProcessor(hw)) return false;
	const suggested = recommendModels(hw).chatModel;
	return ["qwen3.5:9b", "qwen3.5:27b", ...(hw.arch === "arm64" ? ["qwen3.5:4b"] : [])].includes(current) && suggested !== current;
}

export function recommendModels(hw: HardwareInfo, tr: Translate = english): Recommendation {
	const appleSilicon = hw.platform === "darwin" && hw.arch === "arm64";
	const nvidia = usesNvidia(hw.gpu);
	let whisperModel: string;
	let whisperWhy: string;
	let build: string;
	if (nvidia) {
		whisperModel = "large-v3-turbo";
		whisperWhy = tr("rec.gpu", { gpu: hw.gpu.name ?? "NVIDIA GPU" });
		build = tr("setup.buildGpu");
	} else if (appleSilicon) {
		whisperModel = hw.ramGb >= 16 ? "large-v3-turbo" : "large-v3-turbo-q8_0";
		whisperWhy = tr("rec.metal");
		build = tr("setup.buildMetal");
	} else {
		build = tr(hw.platform === "darwin" ? "setup.buildIntelMac" : "setup.buildCpu");
		if (hw.logicalCpus !== undefined && hw.logicalCpus <= 4) {
			// Measured in CI on 4 logical CPUs (2 cores): 36 s for 17 s of speech with the 5-bit turbo model, 6 s with this one.
			whisperModel = "small-q8_0";
			whisperWhy = tr("rec.fewCpus", { cpus: hw.logicalCpus });
		} else if (hw.cpuCores >= 8 && hw.arch !== "arm64") {
			whisperModel = "large-v3-turbo";
			whisperWhy = tr("rec.manyCores", { cores: hw.cpuCores });
		} else if (hw.cpuCores >= 4) {
			// Measured in CI on four processors: the 5-bit one (suggested for 4 cores until 0.9.1) takes 1.1 to
			// 3 times as long as the 8-bit one, and on ARM the full one 2.5 to 9 times as long.
			whisperModel = "large-v3-turbo-q8_0";
			whisperWhy = tr("rec.someCores", { cores: hw.cpuCores });
		} else {
			whisperModel = "small-q8_0";
			whisperWhy = tr("rec.fewCores", { cores: hw.cpuCores });
		}
	}
	const mem = chatMemoryGb(hw);
	const chatModel = onProcessor(hw) ? processorModel(mem) : mem >= 28 ? "qwen3.5:27b" : mem >= 10 ? "qwen3.5:9b" : mem >= 6 ? "qwen3.5:4b" : "qwen3.5:2b";
	const memory = nvidia ? tr("rec.vram", { gb: Math.round(hw.gpu.vramGb ?? 0) }) : tr(hw.gpu.vendor === "apple" ? "rec.unifiedMemory" : "rec.ram", { gb: Math.round(hw.ramGb) });
	const chatWhy =
		onProcessor(hw) && mem >= PROCESSOR_MODEL_GB
			? tr("rec.chatOnProcessor", { memory, larger: "qwen3.5:9b" })
			: tr(mem < 10 ? "rec.chatSmall" : "rec.chatFits", { memory, model: chatModel });
	return { whisperModel, whisperWhy, chatModel, chatWhy, build };
}
