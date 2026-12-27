// A lecture from the microphone to the finished note with nothing pretended but the voice: the real
// Obsidian, the real whisper.cpp and the panel's own buttons. The microphone is Chromium's test
// device, which plays tests/fixtures/lecture.wav over and over. Then Obsidian is closed, reloaded and
// killed while it records: Whisper must not stay behind, and the recording must still be there.
// Needs what scripts/setup-check.ts installs, so it runs in .github/workflows/real.yml only.

import { execFileSync } from "child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "fs";
import { createServer } from "http";
import type { AddressInfo } from "net";
import * as path from "path";
import { setTimeout as after } from "timers/promises";
import { browser, expect } from "@wdio/globals";

type State = { status: string; pid?: number; message?: string };
type Plugin = {
	settings: Record<string, unknown>;
	saveSettings(): Promise<void>;
	server: { state: State };
	session: { status: string; error?: string; recordedSec: number; audioPath?: string };
};
type WithPlugins = { plugins: { plugins: Record<string, Plugin> } };

const COURSE = "Algorithms";
const WHISPER = process.env.WHISPER_SERVER ?? "";
const MODEL = process.env.WHISPER_MODEL ?? "";

/** Whether a process is still there. One that ended and was not yet asked for its result keeps its number on Linux and macOS (state Z). */
function runs(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return process.platform === "win32" || !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
	} catch {
		return false;
	}
}

async function gone(pid: number, seconds: number): Promise<boolean> {
	for (let i = 0; i < seconds * 2; i++) {
		if (!runs(pid)) return true;
		await after(500);
	}
	return !runs(pid);
}

const session = (): Promise<{ status: string; error: string; sec: number; server: State }> =>
	browser.executeObsidian(({ app }) => {
		const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"];
		return { status: plugin.session.status, error: plugin.session.error ?? "", sec: plugin.session.recordedSec, server: { ...plugin.server.state } };
	});

/** Every note of the course's folder, by its path. */
const notes = async (): Promise<Record<string, string>> =>
	await browser.executeObsidian(async ({ app }, course) => {
		const out: Record<string, string> = {};
		for (const file of app.vault.getMarkdownFiles()) if (file.path.includes(`/${course}/`)) out[file.path] = await app.vault.read(file);
		return out;
	}, COURSE);

async function lectureNote(): Promise<{ path: string; text: string }> {
	const found = Object.entries(await notes()).find(([p]) => /\d{4}-\d{2}-\d{2}/.test(p));
	return { path: found?.[0] ?? "", text: found?.[1] ?? "" };
}

const vaultPath = (): Promise<string> => browser.executeObsidian(({ app }) => (app.vault.adapter as unknown as { getBasePath(): string }).getBasePath());

const said = (): Promise<string> => browser.execute(() => Array.from(document.querySelectorAll(".notice")).map((n) => n.textContent ?? "").join(" | "));

async function clearScreen(): Promise<void> {
	await browser.execute(() => document.querySelectorAll<HTMLElement>(".modal-close-button, .modal-container .modal-header-button").forEach((b) => b.click()));
	await browser.execute(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));
}

/** Whisper and its model where the setup puts them, and the settings a student has afterwards. */
async function setUp(more: Record<string, unknown> = {}): Promise<void> {
	const models = path.join(await vaultPath(), ".obsidian", "plugins", "lecture-companion", "models");
	mkdirSync(models, { recursive: true });
	if (!existsSync(path.join(models, path.basename(MODEL)))) copyFileSync(MODEL, path.join(models, path.basename(MODEL)));
	await browser.executeObsidian(
		async ({ app }, settings) => {
			const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"];
			Object.assign(plugin.settings, settings);
			await plugin.saveSettings();
		},
		{ setupShown: true, whisperBinaryPath: WHISPER, whisperModel: "base", language: "en", summarizeOnStop: false, batterySaver: false, slideMatching: "off", ...more },
	);
	await clearScreen();
}

/** What the microphone and the audio system of this computer answer, step by step. */
const microphone = async (): Promise<string> =>
	await browser.execute(async () => {
		const out: string[] = [];
		const ask = async (name: string, what: () => Promise<unknown>): Promise<void> => {
			const none = new Promise((resolve) => window.setTimeout(() => resolve("NO ANSWER"), 5000));
			out.push(`${name}: ${String(await Promise.race([what(), none]).catch((err: Error) => `${err.name} ${err.message}`))}`);
		};
		type Electron = { remote: { systemPreferences: { getMediaAccessStatus?(kind: string): string } } };
		const electron = (window as unknown as { require(name: string): Electron }).require("electron");
		await ask("allowed by the system", async () => Promise.resolve(electron.remote.systemPreferences.getMediaAccessStatus?.("microphone") ?? "it is not asked here"));
		await ask("devices", async () => (await navigator.mediaDevices.enumerateDevices()).map((d) => `${d.kind} ${d.label}`).join(", "));
		await ask("microphone", async () => (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks().map((track) => track.label).join(", "));
		const ctx = new AudioContext({ sampleRate: 16000 });
		await ask("audio", async () => `${ctx.state}, ${await ctx.resume().then(() => ctx.state)}`);
		return out.join("; ");
	});

/**
 * On GitHub's Macs the browser leaves even its pretended microphone unanswered (allowed by the system,
 * with and without the sandbox). There the page gets one that plays the same file.
 */
async function microphoneForMac(): Promise<void> {
	if (process.platform !== "darwin") return;
	await browser.execute(async (file) => {
		const fs = (window as unknown as { require(name: string): { readFileSync(file: string): Uint8Array } }).require("fs");
		const ctx = new AudioContext();
		const lecture = await ctx.decodeAudioData(new Uint8Array(fs.readFileSync(file)).buffer);
		navigator.mediaDevices.getUserMedia = () => {
			const source = ctx.createBufferSource();
			const out = ctx.createMediaStreamDestination();
			source.buffer = lecture;
			source.loop = true;
			source.connect(out);
			source.start();
			return Promise.resolve(out.stream);
		};
	}, path.resolve("tests/fixtures/lecture.wav"));
}

/** Types the course and presses Record in the panel. */
async function record(): Promise<void> {
	await microphoneForMac();
	await browser.executeObsidianCommand("lecture-companion:open-panel");
	const course = browser.$(".lc-root input.lc-course");
	await course.waitForDisplayed({ timeout: 10_000 });
	await course.setValue(COURSE);
	await browser.keys("Tab");
	await browser.$('.lc-root button[aria-label="Start recording"]').click();
	await browser
		.waitUntil(async () => (await session()).status === "recording", { timeout: 60_000, timeoutMsg: "the recording did not start" })
		.catch(async (err: Error) => {
			throw new Error(`${err.message}: ${JSON.stringify(await session())} ${await said()}\n${await microphone()}`);
		});
}

async function recorded(seconds: number): Promise<void> {
	await browser.waitUntil(async () => (await session()).sec >= seconds, { timeout: (seconds + 60) * 1000, interval: 500, timeoutMsg: `${seconds} s were not recorded` }).catch(async (err: Error) => {
		throw new Error(`${err.message}: ${JSON.stringify(await session())} ${await said()}`);
	});
}

async function whisperReady(): Promise<number> {
	await browser.waitUntil(async () => (await session()).server.status === "ready", { timeout: 120_000, interval: 500, timeoutMsg: "Whisper did not start" }).catch(async (err: Error) => {
		throw new Error(`${err.message}: ${JSON.stringify(await session())}`);
	});
	const pid = (await session()).server.pid ?? 0;
	expect(runs(pid)).toBe(true);
	return pid;
}

/** After Obsidian was closed or killed: started again with the same vault and its own stored data. */
async function openAgain(): Promise<void> {
	await browser.reloadObsidian();
	await browser.waitUntil(() => browser.executeObsidian(({ app }) => (app as unknown as WithPlugins).plugins.plugins["lecture-companion"] !== undefined), { timeout: 30_000 });
}

/** How many lectures are on the waiting list. */
const waiting = (): Promise<number> => browser.executeObsidian(({ app }) => ((app.loadLocalStorage("lecture-companion-waiting-lectures") as unknown[] | null) ?? []).length);

/** The copies of notes that were being written when the window ended: each is used or thrown away at the next start. */
const copies = async (): Promise<string[]> =>
	await browser.executeObsidian(async ({ app }) => (await app.vault.adapter.list(`${app.vault.configDir}/plugins/lecture-companion/this-computer`)).files.filter((f) => f.includes("unfinished-note-")));

/** A note that Obsidian was still writing has its text again. (Seen on Windows: the window had ended in that moment, and the note was empty.) */
async function noteIsWhole(): Promise<void> {
	await browser.waitUntil(async () => (await lectureNote()).text.includes("## My notes") && (await copies()).length === 0, { timeout: 20_000, timeoutMsg: "the note is not whole" }).catch(async (err: Error) => {
		throw new Error(`${err.message}: ${JSON.stringify(await copies())} ${await known()}`);
	});
}

/** What the plugin knows of the recording after a start: the journal, the waiting list, the notices, and how long the window is there. */
const known = async (): Promise<string> => {
	const stored = await browser.executeObsidian(({ app }) => ({
		"age of the window": Math.round(performance.now() / 1000),
		journal: app.loadLocalStorage("lecture-companion-open-recording") as unknown,
		waiting: app.loadLocalStorage("lecture-companion-waiting-lectures") as unknown,
	}));
	return `${JSON.stringify({ ...stored, session: await session(), notices: await said() })}\n${JSON.stringify(await notes())}`;
};

const inSeconds = (time: string): number => time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

/** A stretch that is still to be written from the audio begins where the note ends: else it would stand there twice. */
function nothingTwice(note: string): void {
	const open = /\*\*\[[\d:]+\]\*\* ⚠ Not transcribed \(([\d:]+)–end\)/.exec(note);
	if (!open) return;
	const before = note.slice(0, open.index);
	const written = [...before.matchAll(/^\*\*\[([\d:]+)\]\*\*/gm), ...before.matchAll(/–([\d:]+)\)/g)].map((m) => inSeconds(m[1] ?? "0"));
	const said = [...before.matchAll(/^\*\*\[[\d:]+\]\*\* [^⚠✏⭐❓]/gm)].length;
	if (Math.max(0, ...written) > inSeconds(open[1] ?? "0") || (said > 0 && open[1] === "0:00")) throw new Error(`a stretch would be written twice:\n${note}`);
}

/** The transcript of a recording that was cut off is written from its audio, by itself. */
async function finishedFromAudio(what: string): Promise<void> {
	await browser
		.waitUntil(async () => {
			const { text } = await lectureNote().catch(() => ({ text: "" }));
			return /\*\*\[0:\d\d\]\*\* .*sort/i.test(text) && !text.includes("⚠ Not transcribed") && (await waiting()) === 0;
		}, { timeout: 240_000, interval: 2000, timeoutMsg: `the lecture was not finished after the ${what}` })
		.catch(async (err: Error) => {
			throw new Error(`${err.message}: ${await known()}`);
		});
	console.debug(`after the ${what}: ${await said()}\n${(await lectureNote()).text}`);
}

describe("a real lecture", function () {
	before(function () {
		if (!WHISPER || !MODEL) throw new Error("set WHISPER_SERVER and WHISPER_MODEL (see scripts/setup-check.ts)");
	});

	beforeEach(async function () {
		await browser.reloadObsidian({ vault: "./e2e/vault" });
		await setUp();
	});

	it("is written down while it is recorded, summarized by a server that lets no browser in, and can be played", async function () {
		// LM Studio and llama.cpp as they come: they answer programs, and say nothing of other origins.
		const asked: string[] = [];
		const chat = createServer((req, res) => {
			asked.push(`${req.method ?? ""} ${req.url ?? ""}`);
			if (req.method === "OPTIONS") return res.writeHead(404).end();
			let body = "";
			req.on("data", (d: Buffer) => (body += d.toString())).on("end", () => {
				res.setHeader("Content-Type", "application/json");
				if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "local-model" }] }));
				if ((JSON.parse(body) as { stream?: boolean }).stream) return res.writeHead(500).end("{}");
				res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "### In one sentence\nMerge sort is stable `[0:05]`." }, finish_reason: "stop" }] }));
			});
		});
		await new Promise<void>((resolve) => chat.listen(0, "127.0.0.1", resolve));
		try {
			await setUp({ summarizeOnStop: true, llmProvider: "openai", openaiUrl: `http://127.0.0.1:${(chat.address() as AddressInfo).port}`, openaiModel: "local-model" });
			await record();
			await whisperReady();
			// Live: the words are in the panel while the lecture still runs.
			await browser
				.waitUntil(async () => /sort/i.test(await browser.execute(() => document.querySelector(".lc-transcript")?.textContent ?? "")), { timeout: 150_000, interval: 1000, timeoutMsg: "no transcript while recording" })
				.catch(async (err: Error) => {
					throw new Error(`${err.message}: ${JSON.stringify(await session())} ${await browser.execute(() => document.querySelector(".lc-root")?.textContent ?? "")}`);
				});
			expect((await session()).status).toBe("recording");
			await browser.$('.lc-root input.lc-note-input').setValue("ask about the worst case");
			await browser.keys("Enter");
			// Long enough for a summary (see MIN_TRANSCRIPT_SEC).
			await recorded(75);
			await browser.$('.lc-root button[aria-label="Stop and write the note"]').click();
			await browser.waitUntil(async () => ["done", "error"].includes((await session()).status), { timeout: 180_000, interval: 1000, timeoutMsg: "the lecture was not finished" });
			const end = await session();
			expect(`${end.status} ${end.error}`.trim()).toBe("done");
		} finally {
			chat.closeAllConnections();
			chat.close();
		}

		const note = await lectureNote();
		expect(note.text).toMatch(/\*\*\[0:\d\d\]\*\* .*sort/i);
		expect(note.text).toContain("ask about the worst case");
		expect(note.text).toContain("Merge sort is stable");
		console.debug(`asked: ${asked.join(", ")}\n${note.text}`);

		// The recording: on disk, as long as the lecture, and it plays from a clicked time.
		const embed = /!\[\[([^\]|]+\.(?:webm|ogg))/.exec(note.text)?.[1] ?? "";
		// The link is as short as Obsidian makes it, so Obsidian says which file it is.
		const audio = await browser.executeObsidian(({ app }, link, from) => app.metadataCache.getFirstLinkpathDest(link, from)?.path ?? "", embed, note.path);
		expect(audio).not.toBe("");
		expect(statSync(path.join(await vaultPath(), ...audio.split("/"))).size).toBeGreaterThan(20_000);
		await browser.executeObsidian(async ({ app, obsidian }, p) => {
			const f = app.vault.getAbstractFileByPath(p);
			if (f instanceof obsidian.TFile) await app.workspace.getLeaf(true).openFile(f, { state: { mode: "preview" } });
		}, note.path);
		const stamp = browser.$(".markdown-preview-view .lc-timestamp");
		await stamp.waitForExist({ timeout: 15_000 });
		const clicked = await browser.execute(() => {
			const all = Array.from(document.querySelectorAll<HTMLElement>(".markdown-preview-view .lc-timestamp"));
			all[all.length - 1]?.click();
			return all[all.length - 1]?.textContent ?? "";
		});
		const [, min, sec] = /\[(\d+):(\d\d)\]/.exec(clicked) ?? [];
		const from = Number(min) * 60 + Number(sec);
		expect(from).toBeGreaterThan(5);
		/** The players of the page: the one in the note, or the plugin's own beside it. */
		const players = (): Promise<{ in: string; at: number; long: number; paused: boolean; error: string }[]> =>
			browser.execute(() =>
				Array.from(document.querySelectorAll<HTMLMediaElement>("audio, video")).map((el) => ({
					in: el.closest(".lc-player") ? "the plugin's player" : `the note's ${el.tagName}`,
					at: el.currentTime,
					long: Number.isFinite(el.duration) ? el.duration : -1,
					paused: el.paused,
					error: el.error?.message ?? "",
				})),
			);
		await browser
			.waitUntil(async () => (await players()).some((p) => !p.paused && p.at > from + 0.5 && p.at < from + 20), { timeout: 20_000, timeoutMsg: `the recording did not play from ${clicked}` })
			.catch(async (err: Error) => {
				throw new Error(`${err.message}: ${JSON.stringify(await players())} ${await said()}`);
			});
		const playing = (await players()).find((p) => !p.paused);
		console.debug(`played from ${clicked}: ${JSON.stringify(playing)}`);
		// Nothing of the lecture is missing in the file.
		expect(playing?.long).toBeGreaterThan(70);
	});

	it("leaves no Whisper behind when Obsidian is closed, and says what became of the recording", async function () {
		await record();
		const pid = await whisperReady();
		await recorded(12);
		// As the window's close button and Cmd+Q do it. The answer must be on its way before the window is gone.
		await browser.execute(() => {
			const electron = (window as unknown as { require(name: string): { remote: { app: { quit(): void } } } }).require("electron");
			window.setTimeout(() => electron.remote.app.quit(), 200);
		});
		expect(await gone(pid, 30)).toBe(true);
		await openAgain();
		console.debug(`at the next start: ${await known()}`);
		await noteIsWhole();
		nothingTwice((await lectureNote()).text);
		await browser.waitUntil(async () => (await lectureNote()).text.length > 0 && (await said()).length > 0, { timeout: 60_000, timeoutMsg: "nothing was said of the recording" }).catch(async (err: Error) => {
			throw new Error(`${err.message}: ${await known()}`);
		});
		console.debug(`after closing: ${await said()}\n${(await lectureNote()).text}`);
		expect((await lectureNote()).text).toMatch(/!\[\[[^\]]+\.(?:webm|ogg)/);
		await finishedFromAudio("end");
	});

	it("leaves no Whisper behind when the window is reloaded", async function () {
		await record();
		const pid = await whisperReady();
		await recorded(8);
		await browser.execute(() => {
			window.setTimeout(() => window.location.reload(), 200);
		});
		expect(await gone(pid, 30)).toBe(true);
		// The recording is finished by the plugin that the reload started, with a Whisper of its own.
		await finishedFromAudio("reload");
	});

	it("keeps the recording when Obsidian is killed, finishes it after the next start, and ends the Whisper that stayed", async function () {
		await record();
		const pid = await whisperReady();
		await recorded(20);
		const main = await browser.execute(() => (window as unknown as { require(name: string): { remote: { process: { pid: number } } } }).require("electron").remote.process.pid);
		process.kill(main, "SIGKILL");
		expect(await gone(main, 10)).toBe(true);
		console.debug(`Whisper after the crash: ${runs(pid) ? "still there" : "gone"}`);
		await openAgain();
		await noteIsWhole();
		nothingTwice((await lectureNote()).text);
		expect(await gone(pid, 60)).toBe(true);
		await finishedFromAudio("crash");
	});
});
