// Where the work is done: on this computer, or by a server or service somewhere else. Decides what
// the battery saver applies to and what the setup checklist asks for, and describes the hosted
// services the quick setup offers. Pure.

export type SpeechProvider = "whisper" | "api";

/** Anything that is not "api" is whisper.cpp, the default. */
export function parseSpeechProvider(v: unknown): SpeechProvider {
	return v === "api" ? "api" : "whisper";
}

/** True for an address on this computer. An address that cannot be read counts as here: nothing is claimed about it. */
export function isThisComputer(url: string): boolean {
	let host: string;
	try {
		host = new URL(/^[a-z]+:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`).hostname.toLowerCase();
	} catch {
		return true;
	}
	return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "0.0.0.0" || /^127\./.test(host);
}

/** True for this computer and for a private network (home, campus, Tailscale): the audio does not go out to a company. */
export function isOwnNetwork(url: string): boolean {
	if (isThisComputer(url)) return true;
	const host = new URL(/^[a-z]+:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`).hostname.toLowerCase();
	if (!host.includes(".") && !host.includes(":")) return true;
	if (/\.(local|lan|home|internal|ts\.net)$/.test(host)) return true;
	const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
	if (!ip) return /^\[(fc|fd|fe80)/.test(host);
	const [a, b] = [Number(ip[1]), Number(ip[2])];
	return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

export interface ProviderSettings {
	speechProvider?: SpeechProvider;
	speechApiUrl?: string;
	remoteWhisperUrl?: string;
	llmProvider?: string;
	ollamaUrl?: string;
	openaiUrl?: string;
}

/** Whether speech is transcribed by a program on this computer (and so costs its battery). */
export function speechRunsHere(s: ProviderSettings): boolean {
	if (s.speechProvider === "api") return isThisComputer(s.speechApiUrl ?? "");
	const remote = s.remoteWhisperUrl?.trim();
	return !remote || isThisComputer(remote);
}

/** Whether the chat model runs on this computer. */
export function chatRunsHere(s: ProviderSettings): boolean {
	return isThisComputer((s.llmProvider === "openai" ? s.openaiUrl : s.ollamaUrl) ?? "");
}

export interface HostedService {
	id: "groq" | "openai" | "custom";
	label: string;
	url: string;
	keyUrl: string;
	speechModel: string;
	/** What it costs and what limits it, as its own documentation says (checked December 2026). */
	note: string;
}

export const HOSTED_SERVICES: HostedService[] = [
	{
		id: "groq",
		label: "Groq",
		url: "https://api.groq.com/openai/v1",
		keyUrl: "https://console.groq.com/keys",
		speechModel: "whisper-large-v3-turbo",
		note: "Listed at $0.04 per hour of audio, plus well under a cent for a summary. An account may be limited to 30 minutes of audio per hour, which is too little for a whole lecture: look at Settings → Limits in Groq's console. What goes over a limit is transcribed later from the recording.",
	},
	{
		id: "openai",
		label: "OpenAI",
		url: "https://api.openai.com/v1",
		keyUrl: "https://platform.openai.com/api-keys",
		speechModel: "whisper-1",
		note: "Needs an account with credit. See openai.com/api/pricing for the current price of Whisper and of the chat model you choose.",
	},
	{
		id: "custom",
		label: "Another service or your own server",
		url: "",
		keyUrl: "",
		speechModel: "whisper-1",
		note: "Any server with the OpenAI speech endpoint (/v1/audio/transcriptions), for example Speaches or LocalAI on a computer of yours.",
	},
];

/** Models that turn speech into text, out of everything a service lists. */
export function speechModels(ids: string[]): string[] {
	return ids.filter((id) => /whisper|transcri/i.test(id) && !/diarize|realtime/i.test(id)).sort();
}

/** Models that can write a summary, out of everything a service lists. */
export function chatModels(ids: string[]): string[] {
	return ids.filter((id) => !/whisper|transcri|tts|speech|audio|realtime|embed|moderation|guard|safeguard|image|dall-e|sora|orpheus|rerank|search|codex|instruct-0914|babbage|davinci/i.test(id)).sort();
}

/**
 * The chat model to suggest from a service's list: large enough for a good summary and not the most
 * expensive one. The newest `gpt-N-mini` on OpenAI, gpt-oss-120b on Groq, otherwise the first.
 */
export function suggestChatModel(ids: string[]): string {
	const usable = chatModels(ids);
	const minis = usable
		.map((id) => ({ id, version: Number(/^gpt-(\d+(?:\.\d+)?)-mini$/.exec(id)?.[1] ?? NaN) }))
		.filter((m) => Number.isFinite(m.version))
		.sort((a, b) => b.version - a.version);
	return usable.find((id) => /gpt-oss-120b/.test(id)) ?? minis[0]?.id ?? usable[0] ?? "";
}

/** The speech model to suggest: the service's own default when it lists it, else a turbo Whisper, else any with segment times. */
export function suggestSpeechModel(ids: string[], preferred: string): string {
	const usable = speechModels(ids);
	if (usable.length === 0 || usable.includes(preferred)) return preferred;
	return usable.find((id) => /whisper.*turbo/i.test(id)) ?? usable.find((id) => /whisper/i.test(id)) ?? usable[0] ?? preferred;
}
