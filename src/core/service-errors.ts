// Whether a failure says something about the lecture (its recording, its transcript) or only that
// the service was not there: nothing installed yet, no connection, a used-up quota, a refused key.
// The waiting list counts the first against the lecture and gives it up after a few runs; for the
// second it waits, however long that takes, because the recording is as good as it was.

import { OllamaError } from "./ollama";
import { OpenAiError } from "./openai";
import { SpeechUnavailableError } from "./whisper/client";
import { WhisperServerError } from "./whisper/server";

export type Service = "speech" | "chat";

/** A refused key, no credit, a model or address that is not there, a limit, a fault in front of the server. */
const CHAT_NOT_READY = new Set([401, 402, 403, 404, 429, 502, 503, 504]);

/** The service that was not there, or null when the failure is about the work itself. */
export function serviceNotReady(err: unknown): Service | null {
	if (err instanceof SpeechUnavailableError || err instanceof WhisperServerError) return "speech";
	if (err instanceof OllamaError || err instanceof OpenAiError) return err.unreachable || (err.status !== undefined && CHAT_NOT_READY.has(err.status)) ? "chat" : null;
	return null;
}
