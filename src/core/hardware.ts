// Which Whisper and chat models to suggest for this computer. Live transcription has to keep up
// with speech, and the chat model plus a 32k context has to fit in (video) memory; both depend on
// the GPU (NVIDIA through CUDA, Apple silicon through Metal) or, without one, the CPU cores and RAM.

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

/** Memory a chat model may use: VRAM on NVIDIA, part of unified memory on Apple silicon, part of RAM otherwise. */
export function chatMemoryGb(hw: HardwareInfo): number {
	if (hw.gpu.vendor === "nvidia" && hw.gpu.vramGb) return hw.gpu.vramGb;
	if (hw.gpu.vendor === "apple") return hw.ramGb * 0.6;
	return hw.ramGb * 0.5;
}

/** No graphics card the setup knows of: the chat model runs on the processor (or on an AMD or Intel card, if Ollama can use it). */
function onProcessor(hw: HardwareInfo): boolean {
	return hw.gpu.vendor === "none";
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

export function recommendModels(hw: HardwareInfo): Recommendation {
	const appleSilicon = hw.platform === "darwin" && hw.arch === "arm64";
	const nvidia = hw.gpu.vendor === "nvidia" && (hw.gpu.vramGb ?? 0) >= 4;
	let whisperModel: string;
	let whisperWhy: string;
	let build: string;
	if (nvidia) {
		whisperModel = "large-v3-turbo";
		whisperWhy = `${hw.gpu.name ?? "NVIDIA GPU"}: the GPU build runs the best model many times faster than real time.`;
		build = "Use the GPU (CUDA) build of whisper.cpp.";
	} else if (appleSilicon) {
		whisperModel = hw.ramGb >= 16 ? "large-v3-turbo" : "large-v3-turbo-q8_0";
		whisperWhy = "Apple silicon: Homebrew's whisper.cpp uses the GPU (Metal), so the large turbo model keeps up live.";
		build = "Install with Homebrew (brew install whisper-cpp): it is built with Metal.";
	} else {
		build = hw.platform === "darwin" ? "Intel Mac: the Homebrew build runs on the CPU." : "No NVIDIA GPU found: use the CPU build.";
		if (hw.logicalCpus !== undefined && hw.logicalCpus <= 4) {
			// Measured in CI on 4 logical CPUs (2 cores): 36 s for 17 s of speech with the 5-bit turbo model, 6 s with this one.
			whisperModel = "small-q8_0";
			whisperWhy = `${hw.logicalCpus} logical CPUs: a small model keeps up live (more mistakes on technical terms); the large ones often do not.`;
		} else if (hw.cpuCores >= 8 && hw.arch !== "arm64") {
			whisperModel = "large-v3-turbo";
			whisperWhy = `${hw.cpuCores} CPU cores keep up with the large turbo model live.`;
		} else if (hw.cpuCores >= 4) {
			// Measured in CI on four processors: the 5-bit one (suggested for 4 cores until 0.9.1) takes 1.1 to
			// 3 times as long as the 8-bit one, and on ARM the full one 2.5 to 9 times as long.
			whisperModel = "large-v3-turbo-q8_0";
			whisperWhy = `${hw.cpuCores} CPU cores: the 8-bit large turbo model is the quickest large one, with nearly the same accuracy.`;
		} else {
			whisperModel = "small-q8_0";
			whisperWhy = `${hw.cpuCores} CPU cores: a small model keeps up live (more mistakes on technical terms; transcribing a recording afterwards can use a larger one).`;
		}
	}
	const mem = chatMemoryGb(hw);
	const chatModel = onProcessor(hw) ? processorModel(mem) : mem >= 28 ? "qwen3.5:27b" : mem >= 10 ? "qwen3.5:9b" : mem >= 6 ? "qwen3.5:4b" : "qwen3.5:2b";
	const where = hw.gpu.vendor === "nvidia" && hw.gpu.vramGb ? `${Math.round(hw.gpu.vramGb)} GB of VRAM` : hw.gpu.vendor === "apple" ? `${Math.round(hw.ramGb)} GB of unified memory` : `${Math.round(hw.ramGb)} GB of RAM`;
	const chatWhy =
		onProcessor(hw) && mem >= PROCESSOR_MODEL_GB
			? `${where} and no NVIDIA card: on the processor this model is done much sooner than qwen3.5:9b, which gives more detail. If Ollama uses an AMD or Intel graphics card here, qwen3.5:9b is the better choice.`
			: `${where}: ${chatModel} with a 32k context fits${mem < 10 ? "; summaries are shorter and less precise than with a 9b model" : ""}.`;
	return { whisperModel, whisperWhy, chatModel, chatWhy, build };
}
