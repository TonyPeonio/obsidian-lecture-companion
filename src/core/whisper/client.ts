import type { TranscribeResult, TranscriptSegment } from "../audio/pipeline";
import { buildMultipart, type HttpRequest } from "../http";

export class WhisperError extends Error {
	constructor(
		message: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = "WhisperError";
	}
}

/**
 * The speech service cannot take audio right now: no connection, no model or key it accepts, an
 * hourly or daily limit, or a fault on its side. The recording is not at fault, so what was not
 * transcribed can be transcribed later.
 */
export class SpeechUnavailableError extends WhisperError {
	constructor(message: string, status?: number) {
		super(message, status);
		this.name = "SpeechUnavailableError";
	}
}

export interface WhisperRequestOptions {
	prompt?: string;
	language?: string;
	temperature?: number;
	/** The sound is so faint that Whisper's own doubt decides what is kept (`noSpeech`): it has to be right. */
	quiet?: boolean;
}

/**
 * One request to whisper.cpp's `whisper-server` (`POST /inference`). The server accepts WAV
 * only unless built with ffmpeg, so callers always send 16 kHz mono PCM WAV. `remote`: the server
 * is on another computer, and not reaching it says nothing about the audio (a server started here
 * that stops answering may have been stopped by the audio it was given).
 */
export async function transcribeWav(
	http: HttpRequest,
	baseUrl: string,
	wav: ArrayBuffer,
	opts: WhisperRequestOptions = {},
	remote = false,
): Promise<TranscribeResult> {
	const fields: Record<string, string> = {
		temperature: String(opts.temperature ?? 0),
		temperature_inc: "0.2",
		response_format: "verbose_json",
		// Without this, whisper-server reads the sound in a second time after every request, only to
		// list how likely each language is: twice the time on a processor. Older servers ignore it.
		no_language_probabilities: "true",
	};
	const post = (more: Record<string, string>): ReturnType<HttpRequest> => {
		const { body, contentType } = buildMultipart({ ...fields, ...more }, { name: "file", filename: "audio.wav", type: "audio/wav", data: wav });
		return http({ url: `${baseUrl.replace(/\/+$/, "")}/inference`, method: "POST", body, contentType });
	};
	// whisper.cpp (b5454) reads the probability that nobody speaks from the first token's place, which it
	// fills only when it detects the language. With a language set, the number is left over from an
	// earlier request, about other sound. Asked for the language of this sound first, it is this sound's.
	// The answer is of no use, and neither is a failure: the request that counts follows.
	if (opts.quiet && opts.language) await post({ detect_language: "true" }).catch(() => undefined);
	if (opts.prompt) fields.prompt = opts.prompt;
	if (opts.language) fields.language = opts.language;
	let res;
	try {
		res = await post({});
	} catch (err) {
		const message = `Cannot reach whisper-server at ${baseUrl}: ${(err as Error).message}`;
		throw remote ? new SpeechUnavailableError(message) : new WhisperError(message);
	}
	if (res.status !== 200) {
		throw new WhisperError(`whisper-server returned HTTP ${res.status}: ${res.text.slice(0, 300)}`, res.status);
	}
	return parseWhisperResponse(res.text);
}

/** Parses `json` or `verbose_json` output. Tolerates missing segments (plain `json` format). */
export function parseWhisperResponse(text: string): TranscribeResult {
	let json: Record<string, unknown>;
	try {
		json = JSON.parse(text) as Record<string, unknown>;
	} catch {
		throw new WhisperError(`whisper-server returned a non-JSON response: ${text.slice(0, 200)}`);
	}
	if (typeof json.error === "string" && json.error) throw new WhisperError(json.error);
	const segments: TranscriptSegment[] = [];
	if (Array.isArray(json.segments)) {
		for (const raw of json.segments as Record<string, unknown>[]) {
			const segText = typeof raw.text === "string" ? raw.text : "";
			if (!segText.trim()) continue;
			const seg: TranscriptSegment = { start: toNumber(raw.start), end: toNumber(raw.end), text: segText };
			if (typeof raw.no_speech_prob === "number") seg.noSpeech = raw.no_speech_prob;
			segments.push(seg);
		}
	}
	const full = typeof json.text === "string" ? json.text : segments.map((s) => s.text).join("");
	return { text: full, segments };
}

function toNumber(v: unknown): number {
	if (typeof v === "number") return v;
	if (typeof v === "string") {
		const n = Number(v);
		if (Number.isFinite(n)) return n;
		// whisper.cpp can emit "00:00:01,500" style timestamps in some formats.
		const m = /^(\d+):(\d+):(\d+)[,.](\d+)$/.exec(v);
		if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
	}
	return 0;
}
