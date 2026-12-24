// The one place that sends a chunk of audio to be transcribed: whisper-server (local or remote), or
// the speech API when the student chose one.

import type { TranscribeResult } from "./core/audio/pipeline";
import type { HttpRequest } from "./core/http";
import { transcribeWav, type WhisperRequestOptions } from "./core/whisper/client";
import { transcribeWavApi } from "./core/whisper/speech-api";
import type { LectureCompanionSettings } from "./settings";

/** `baseUrl` is what `startServer()` answered. */
export function sendWav(plugin: { http: HttpRequest; settings: LectureCompanionSettings }, baseUrl: string, wav: ArrayBuffer, opts: WhisperRequestOptions): Promise<TranscribeResult> {
	const s = plugin.settings;
	if (s.speechProvider !== "api") return transcribeWav(plugin.http, baseUrl, wav, opts, s.remoteWhisperUrl.trim() !== "");
	return transcribeWavApi(plugin.http, { url: baseUrl, model: s.speechApiModel, apiKey: s.speechApiKey }, wav, opts);
}

/** The address speech is sent to when it is not a whisper-server started here; "" when it is. */
export function speechUrl(s: LectureCompanionSettings): string {
	return s.speechProvider === "api" ? s.speechApiUrl.trim() : s.remoteWhisperUrl.trim();
}

/** A paid service bills at least ten seconds per request and counts requests, so chunks for it are longer. */
export const API_MIN_CHUNK_SEC = 10;

/** The chunker's lengths, from the settings. */
export function chunkLengths(s: LectureCompanionSettings): { minChunkSec?: number; maxChunkSec: number; silenceCutMs: number } {
	const maxChunkSec = Math.max(5, s.chunkSeconds);
	return {
		...(s.speechProvider === "api" ? { minChunkSec: Math.min(API_MIN_CHUNK_SEC, maxChunkSec) } : {}),
		maxChunkSec,
		silenceCutMs: Math.max(200, s.silenceCutMs),
	};
}
