import { describe, expect, it } from "vitest";
import { OllamaClient, OllamaError } from "../src/core/ollama";
import { OpenAiClient, OpenAiError } from "../src/core/openai";
import { serviceNotReady } from "../src/core/service-errors";
import { SpeechUnavailableError, transcribeWav, WhisperError } from "../src/core/whisper/client";
import { WhisperServerError } from "../src/core/whisper/server";

const failure = (work: Promise<unknown>): Promise<unknown> => work.then(() => null, (err: unknown) => err);
const WAV = new ArrayBuffer(44);

describe("whether a failure is the lecture's or the service's", () => {
	it("a program that is not there, a refused key and a used-up limit are the service's", () => {
		expect(serviceNotReady(new WhisperServerError("whisper-server was not found"))).toBe("speech");
		expect(serviceNotReady(new SpeechUnavailableError("limit", 429))).toBe("speech");
		expect(serviceNotReady(new OllamaError("not installed", 404))).toBe("chat");
		expect(serviceNotReady(new OpenAiError("no credit", 402))).toBe("chat");
	});

	it("anything else counts against the lecture", () => {
		expect(serviceNotReady(new WhisperError("whisper-server returned HTTP 500", 500))).toBeNull();
		expect(serviceNotReady(new OllamaError("model runner has unexpectedly stopped", 500))).toBeNull();
		expect(serviceNotReady(new OllamaError("Ollama returned an empty response body"))).toBeNull();
		expect(serviceNotReady(new Error("Nothing to summarize"))).toBeNull();
		expect(serviceNotReady(undefined)).toBeNull();
	});

	it("the clients say when nobody answered", async () => {
		const refused = async (): Promise<never> => {
			throw new TypeError("Failed to fetch");
		};
		const request = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };
		expect(serviceNotReady(await failure(new OllamaClient(() => "http://127.0.0.1:1", refused).chat(request)))).toBe("chat");
		expect(serviceNotReady(await failure(new OpenAiClient(() => "http://127.0.0.1:1", () => "", refused).chat(request)))).toBe("chat");
		// As the plugin asks: when fetch fails, once more through Obsidian's requestUrl, which throws as well.
		const again = async (): Promise<never> => {
			throw new Error("net::ERR_CONNECTION_REFUSED");
		};
		for (const client of [new OllamaClient(() => "http://127.0.0.1:1", refused, again), new OpenAiClient(() => "http://127.0.0.1:1", () => "", refused, again)]) {
			for (const err of [await failure(client.chat(request)), await failure(client.listModels()), await failure(client.version())]) {
				expect(serviceNotReady(err)).toBe("chat");
				expect((err as Error).message).toMatch(/Cannot reach .*127\.0\.0\.1:1.*ERR_CONNECTION_REFUSED/);
			}
		}
		// A whisper-server of one's own that is off is not there; one started here may have died of the audio.
		expect(serviceNotReady(await failure(transcribeWav(refused, "http://desk:8080", WAV, {}, true)))).toBe("speech");
		expect(serviceNotReady(await failure(transcribeWav(refused, "http://127.0.0.1:1", WAV)))).toBeNull();
	});
});
