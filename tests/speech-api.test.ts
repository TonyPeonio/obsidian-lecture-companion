import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpRequestOptions, HttpResponse } from "../src/core/http";
import { OpenAiClient } from "../src/core/openai";
import { chatModels, HOSTED_SERVICES, isOwnNetwork, isThisComputer, speechModels, suggestChatModel, suggestSpeechModel } from "../src/core/providers";
import { redact } from "../src/core/report";
import { SpeechUnavailableError } from "../src/core/whisper/client";
import { fitPrompt, hostOf, MAX_PROMPT_CHARS, transcribeWavApi } from "../src/core/whisper/speech-api";
import { chunkLengths, sendWav, speechUrl } from "../src/speech";
import { DEFAULT_SETTINGS } from "../src/settings";

const CFG = { url: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo", apiKey: " gsk_abc " };
const WAV = new ArrayBuffer(44);
const res = (status: number, text: string, headers: Record<string, string> = {}): HttpResponse => ({ status, headers, text, arrayBuffer: new ArrayBuffer(0) });
const OK = JSON.stringify({ text: "Hello there.", segments: [{ start: 0, end: 1.5, text: " Hello there." }] });
const sent = (o: HttpRequestOptions): string => new TextDecoder().decode(o.body as ArrayBuffer);

describe("speech through an API key", () => {
	it("sends the chunk with the key in the header only, and reads the segments", async () => {
		const calls: HttpRequestOptions[] = [];
		const out = await transcribeWavApi(async (o) => (calls.push(o), res(200, OK)), CFG, WAV, { prompt: "eigenvalues", language: "en" });
		expect(out.segments).toMatchObject([{ start: 0, end: 1.5 }]);
		expect(calls[0]?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
		expect(calls[0]?.headers).toEqual({ Authorization: "Bearer gsk_abc" });
		const body = sent(calls[0] as HttpRequestOptions);
		for (const part of ["whisper-large-v3-turbo", "verbose_json", "eigenvalues", 'name="language"']) expect(body).toContain(part);
		expect(body).not.toContain("gsk_abc");
	});

	it("asks OpenAI's text-only models for json, and a server without a key gets no header", async () => {
		const calls: HttpRequestOptions[] = [];
		await transcribeWavApi(async (o) => (calls.push(o), res(200, '{"text":"Hi"}')), { url: "http://box:8000", model: "gpt-4o-mini-transcribe", apiKey: "" }, WAV);
		expect(sent(calls[0] as HttpRequestOptions)).not.toContain("verbose_json");
		expect(calls[0]?.headers).toEqual({});
		expect(calls[0]?.url).toBe("http://box:8000/v1/audio/transcriptions");
	});

	it("waits out a short 'too many requests', and gives up on a used-up limit without waiting", async () => {
		const waits: number[] = [];
		const sleep = async (ms: number): Promise<void> => void waits.push(ms);
		let n = 0;
		await transcribeWavApi(async () => (++n === 1 ? res(429, "", { "Retry-After": "2" }) : res(200, OK)), CFG, WAV, {}, sleep);
		expect(waits).toEqual([2250]);
		waits.length = 0;
		const used = transcribeWavApi(async () => res(429, '{"error":{"message":"hourly audio limit"}}', { "retry-after": "1200" }), CFG, WAV, {}, sleep);
		await expect(used).rejects.toBeInstanceOf(SpeechUnavailableError);
		await expect(used).rejects.toThrow("api.groq.com has reached the limit of your account: hourly audio limit");
		expect(waits).toEqual([]);
	});

	it("makes the lecture wait for a service that is down or refuses the key, and says which", async () => {
		const down = transcribeWavApi(async () => { throw new Error("net::ERR_INTERNET_DISCONNECTED"); }, CFG, WAV);
		await expect(down).rejects.toBeInstanceOf(SpeechUnavailableError);
		await expect(transcribeWavApi(async () => res(503, "busy"), CFG, WAV)).rejects.toBeInstanceOf(SpeechUnavailableError);
		const key = transcribeWavApi(async () => res(401, "{}"), CFG, WAV);
		await expect(key).rejects.toThrow("did not accept the API key");
		await expect(key).rejects.toBeInstanceOf(SpeechUnavailableError);
	});

	it("keeps the end of a long prompt, from a word on", () => {
		const long = "word ".repeat(400).trim();
		const fitted = fitPrompt(long) ?? "";
		expect(fitted.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
		expect(fitted.startsWith("word")).toBe(true);
		expect(fitPrompt("  ")).toBeUndefined();
		expect(hostOf("https://user:secret@api.test/v1?key=1")).toBe("api.test");
	});

	it("is used only when it was chosen", async () => {
		const urls: string[] = [];
		const http = async (o: HttpRequestOptions): Promise<HttpResponse> => (urls.push(o.url), res(200, OK));
		await sendWav({ http, settings: { ...DEFAULT_SETTINGS } }, "http://127.0.0.1:9000", WAV, {});
		await sendWav({ http, settings: { ...DEFAULT_SETTINGS, speechProvider: "api" } }, DEFAULT_SETTINGS.speechApiUrl, WAV, {});
		expect(urls).toEqual(["http://127.0.0.1:9000/inference", "https://api.groq.com/openai/v1/audio/transcriptions"]);
		expect(speechUrl(DEFAULT_SETTINGS)).toBe("");
		// Requests are billed for ten seconds at least; local chunks are cut as before.
		expect(chunkLengths(DEFAULT_SETTINGS).minChunkSec).toBeUndefined();
		expect(chunkLengths({ ...DEFAULT_SETTINGS, speechProvider: "api" }).minChunkSec).toBe(10);
	});

	it("keys never reach a problem report", () => {
		expect(redact("Bearer gsk_abcdefghijklmnop1234567890 and sk-proj-abcdefghijklmnop1234567890")).not.toMatch(/abcdefghijklmnop/);
	});
});

describe("where the work is done", () => {
	it("tells this computer, the own network and the internet apart", () => {
		for (const u of ["http://localhost:1", "127.0.0.1:8080", "http://[::1]:8080"]) expect(isThisComputer(u), u).toBe(true);
		for (const u of ["http://192.168.1.5", "http://100.100.1.2:8080", "http://nas:8000", "http://pc.tail1.ts.net", "http://10.0.0.2"]) {
			expect(isThisComputer(u), u).toBe(false);
			expect(isOwnNetwork(u), u).toBe(true);
		}
		for (const u of ["https://api.groq.com/openai/v1", "http://172.32.0.1", "http://100.128.0.1", "http://8.8.8.8"]) expect(isOwnNetwork(u), u).toBe(false);
	});

	it("suggests models out of what a service lists", () => {
		const groq = ["whisper-large-v3", "whisper-large-v3-turbo", "llama-3.3-70b-versatile", "openai/gpt-oss-120b", "openai/gpt-oss-20b", "meta-llama/llama-guard-4-12b"];
		expect(speechModels(groq)).toEqual(["whisper-large-v3", "whisper-large-v3-turbo"]);
		expect(chatModels(groq)).not.toContain("meta-llama/llama-guard-4-12b");
		expect(suggestChatModel(groq)).toBe("openai/gpt-oss-120b");
		expect(suggestSpeechModel(groq, "whisper-large-v3-turbo")).toBe("whisper-large-v3-turbo");
		const openai = ["gpt-4.1-mini", "gpt-5.2-mini", "gpt-5.2", "whisper-1", "gpt-4o-transcribe", "tts-1", "text-embedding-3-small", "gpt-4o-realtime-preview"];
		expect(suggestChatModel(openai)).toBe("gpt-5.2-mini");
		expect(chatModels(openai)).toEqual(["gpt-4.1-mini", "gpt-5.2", "gpt-5.2-mini"]);
		expect(suggestChatModel([])).toBe("");
	});

	it("names no service without the address its key is made at", () => {
		for (const s of HOSTED_SERVICES) if (s.id !== "custom") expect([s.url, s.keyUrl].every((u) => u.startsWith("https://")), s.id).toBe(true);
	});
});

describe("chat with a hosted service", () => {
	beforeEach(() => void vi.stubGlobal("window", { setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id) }));
	afterEach(() => void vi.unstubAllGlobals());
	const answer = (): Response => new Response('data: {"choices":[{"delta":{"content":"Done"}}]}\n\ndata: [DONE]\n\n', { status: 200 });

	it("asks again without a temperature when the model takes none", async () => {
		const bodies: Record<string, unknown>[] = [];
		const client = new OpenAiClient(() => "https://api.openai.com/v1", () => "k", (async (_u: string, init: RequestInit) => {
			bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
			return bodies.length === 1 ? new Response('{"error":{"message":"Unsupported value: \'temperature\'"}}', { status: 400 }) : answer();
		}) as unknown as typeof fetch);
		expect(await client.chat({ model: "m", messages: [], options: { temperature: 0.2 } })).toBe("Done");
		expect(bodies.map((b) => "temperature" in b)).toEqual([true, false]);
	});

	it("waits out a short limit, and says so when it is a long one", async () => {
		let n = 0;
		const client = (retry: string, times: number): OpenAiClient => new OpenAiClient(() => "https://x.test/v1", () => "k", (async () => (++n <= times ? new Response('{"error":{"message":"tokens per minute"}}', { status: 429, headers: { "retry-after": retry } }) : answer())) as unknown as typeof fetch);
		expect(await client("3", 2).chat({ model: "m", messages: [] })).toBe("Done");
		expect(n).toBe(3);
		n = 0;
		await expect(client("4000", 9).chat({ model: "m", messages: [] })).rejects.toThrow("tokens per minute");
		expect(n).toBe(1);
	});
});
