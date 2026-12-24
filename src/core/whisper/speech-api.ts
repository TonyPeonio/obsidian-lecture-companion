// Transcription through an OpenAI-compatible speech API (`POST /v1/audio/transcriptions`): a hosted
// service the student has a key for (Groq, OpenAI) or a server of their own (Speaches, LocalAI,
// vLLM). Opt-in: nothing here is used unless "Where speech is transcribed" is set to it.

import { buildMultipart, header, type HttpRequest, type HttpResponse } from "../http";
import { openAiBase } from "../openai";
import type { TranscribeResult } from "../audio/pipeline";
import { parseWhisperResponse, WhisperError, type WhisperRequestOptions } from "./client";

export interface SpeechApiConfig {
	/** With or without `/v1`, like the chat server's URL. */
	url: string;
	model: string;
	apiKey: string;
}

/**
 * The service cannot take audio right now: no connection, an hourly or daily limit, or a fault on
 * its side. The recording is not at fault, so what was not transcribed can be transcribed later.
 */
export class SpeechUnavailableError extends WhisperError {
	constructor(message: string, status?: number) {
		super(message, status);
		this.name = "SpeechUnavailableError";
	}
}

/** Services refuse a longer prompt (Groq) or read only its end (OpenAI): 224 tokens, about 4 characters each. */
export const MAX_PROMPT_CHARS = 890;
/** "Too many requests" is waited out this many times, and only when the wait is short; a longer one is a used-up quota. */
const MAX_WAITS = 4;
const MAX_WAIT_SEC = 30;

/** OpenAI's newer transcription models answer with plain text only; the Whisper models give times for each segment. */
export function givesSegments(model: string): boolean {
	return !/^gpt-/i.test(model.trim());
}

/** The end of the prompt that fits, begun at a word: the end is what the audio continues from. */
export function fitPrompt(prompt: string | undefined): string | undefined {
	const text = prompt?.trim();
	if (!text) return undefined;
	if (text.length <= MAX_PROMPT_CHARS) return text;
	const tail = text.slice(-MAX_PROMPT_CHARS);
	const space = tail.search(/\s/);
	return (space >= 0 ? tail.slice(space) : tail).trim();
}

/** Seconds the service asks to wait; null when it does not say. */
export function retryAfterSec(res: Pick<HttpResponse, "headers">): number | null {
	const raw = header(res.headers, "retry-after")?.trim();
	if (!raw) return null;
	const n = Number(raw);
	if (Number.isFinite(n)) return Math.max(0, n);
	const at = Date.parse(raw);
	return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : null;
}

function apiMessage(text: string): string {
	try {
		const err = (JSON.parse(text) as { error?: unknown }).error;
		if (typeof err === "string") return err;
		if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") return (err as { message: string }).message;
	} catch {
		// not JSON
	}
	return text.trim().slice(0, 200);
}

/** The service's host, for messages: never the whole URL, which can hold a key. */
export function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

/** One chunk of 16 kHz mono WAV. `sleep` is injected so tests do not wait. */
export async function transcribeWavApi(
	http: HttpRequest,
	cfg: SpeechApiConfig,
	wav: ArrayBuffer,
	opts: WhisperRequestOptions = {},
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
): Promise<TranscribeResult> {
	const host = hostOf(cfg.url);
	const model = cfg.model.trim();
	if (!model) throw new WhisperError("No speech model is set. Choose one under Settings → Transcription.");
	const fields: Record<string, string> = {
		model,
		temperature: String(opts.temperature ?? 0),
		response_format: givesSegments(model) ? "verbose_json" : "json",
	};
	const prompt = fitPrompt(opts.prompt);
	if (prompt) fields.prompt = prompt;
	if (opts.language) fields.language = opts.language;
	const { body, contentType } = buildMultipart(fields, { name: "file", filename: "audio.wav", type: "audio/wav", data: wav });
	const key = cfg.apiKey.trim();
	const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
	for (let waits = 0; ; waits++) {
		let res: HttpResponse;
		try {
			res = await http({ url: `${openAiBase(cfg.url)}/audio/transcriptions`, method: "POST", headers, body, contentType });
		} catch (err) {
			throw new SpeechUnavailableError(`Cannot reach ${host}: ${(err as Error).message}`);
		}
		if (res.status === 200) return parseWhisperResponse(res.text);
		if (res.status === 429) {
			const wait = retryAfterSec(res) ?? 2 ** (waits + 1);
			if (waits < MAX_WAITS && wait <= MAX_WAIT_SEC) {
				await sleep(Math.ceil(wait * 1000) + 250);
				continue;
			}
			throw new SpeechUnavailableError(`${host} has reached the limit of your account: ${apiMessage(res.text)}`, 429);
		}
		if (res.status === 401 || res.status === 403) throw new WhisperError(`${host} did not accept the API key (HTTP ${res.status}). Check it under Settings → Transcription.`, res.status);
		if (res.status >= 500) throw new SpeechUnavailableError(`${host} answered with an error (HTTP ${res.status}): ${apiMessage(res.text)}`, res.status);
		throw new WhisperError(`${host} refused the audio (HTTP ${res.status}): ${apiMessage(res.text)}`, res.status);
	}
}
