// A real recording in a real Obsidian: Chromium's fake microphone (a steady beep, see the
// arguments in wdio.conf.mts) through getUserMedia, the AudioWorklet and a real MediaRecorder,
// the audio copy appended to a real file in the vault, and a scripted whisper-server on localhost.
// The unit tests cover the same code against fakes; this is the only place it meets Chromium.
import { browser, expect } from "@wdio/globals";
import { obsidianPage } from "wdio-obsidian-service";
import * as http from "http";
import type { AddressInfo } from "net";

type Session = {
	start(course: string, date: string): Promise<void>;
	stop(): Promise<unknown>;
	status: string;
	error?: string;
	audioPath?: string;
	target?: { path: string };
	recordedSec: number;
	level: number;
	segments: unknown[];
	gaps: unknown[];
	ownsJournal: boolean;
};
type Lc = { settings: Record<string, unknown>; saveSettings(): Promise<void>; session: Session };

const PLUGIN_ID = "lecture-companion";
const JOURNAL_KEY = "lecture-companion-open-recording";
const COURSE = "E2E Recording";
const DATE = "2026-11-30";

/** Sentences no two of which look alike, so the loop and echo checks have nothing to object to. */
const SENTENCES = [
	"Binary search halves the interval on every comparison.",
	"A hash table trades memory for constant time lookups.",
	"Dijkstra keeps the closest unvisited vertex in a priority queue.",
	"Merge sort splits the list and joins the sorted halves.",
	"A red black tree stays balanced through rotations and recoloring.",
	"Dynamic programming stores the answers to overlapping subproblems.",
	"Breadth first search visits a graph one layer at a time.",
	"Amortized analysis spreads a rare expensive step over many cheap ones.",
];

interface FakeWhisper {
	url: string;
	requests(): number;
	close(): Promise<void>;
}

/** whisper-server's `POST /inference` with `verbose_json` answers; every request gets the next sentence. */
async function startFakeWhisper(): Promise<FakeWhisper> {
	let count = 0;
	const server = http.createServer((req, res) => {
		req.on("data", () => undefined);
		req.on("end", () => {
			if (req.method !== "POST" || !req.url?.startsWith("/inference")) {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("ok");
				return;
			}
			const text = ` ${SENTENCES[count % SENTENCES.length]} Request ${count + 1}.`;
			count++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ text, segments: [{ start: 0, end: 1.5, text }] }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}`,
		requests: () => count,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

async function read(path: string): Promise<string> {
	return browser.executeObsidian(({ app }, p) => app.vault.adapter.read(p), path);
}

/** Size of a vault file on disk; -1 when it is not there. */
async function size(path: string): Promise<number> {
	return browser.executeObsidian(async ({ app }, p) => (await app.vault.adapter.stat(p))?.size ?? -1, path);
}

/** What the session says about itself (null once the plugin is unloaded), for a failure message. */
async function sessionState(): Promise<Record<string, unknown> | null> {
	return browser.executeObsidian(({ plugins }) => {
		const lc = (plugins as unknown as { lectureCompanion?: Lc }).lectureCompanion;
		if (!lc) return null;
		const s = lc.session;
		return { status: s.status, error: s.error ?? null, recordedSec: s.recordedSec, level: s.level, segments: s.segments.length, gaps: s.gaps.length, audioPath: s.audioPath ?? null };
	});
}

/** `waitUntil` whose failure says what the session was doing. */
async function waitFor(condition: () => Promise<boolean>, timeout: number, what: string): Promise<void> {
	try {
		await browser.waitUntil(condition, { timeout, interval: 500 });
	} catch {
		throw new Error(`${what} (after ${timeout / 1000} s). Session: ${JSON.stringify(await sessionState())}`);
	}
}

/** Points the plugin at the scripted server and starts a recording from the (fake) microphone. */
async function startRecording(whisperUrl: string): Promise<{ audioPath: string; notePath: string }> {
	const started = await browser.executeObsidian(
		async ({ plugins }, url, course, date) => {
			const lc = (plugins as unknown as { lectureCompanion: Lc }).lectureCompanion;
			Object.assign(lc.settings, {
				remoteWhisperUrl: url,
				keepAudio: true,
				audioSource: "microphone",
				inputDeviceId: "",
				// Short chunks, so text arrives while the recording still runs.
				chunkSeconds: 5,
				summarizeOnStop: false,
				slideMatching: "off",
			});
			await lc.saveSettings();
			try {
				await lc.session.start(course, date);
			} catch (err) {
				return { error: (err as Error).message, audioPath: "", notePath: "" };
			}
			return { error: "", audioPath: lc.session.audioPath ?? "", notePath: lc.session.target?.path ?? "" };
		},
		whisperUrl,
		COURSE,
		DATE,
	);
	if (started.error) throw new Error(`The recording did not start: ${started.error}`);
	expect(started.audioPath).toMatch(/\.(webm|ogg)$/);
	expect(started.notePath).toBe(`Courses/${COURSE}/${DATE}.md`);
	return started;
}

/** Length in seconds of an audio file in the vault, decoded whole by Chromium (throws when it cannot be decoded). */
async function decodedSeconds(path: string): Promise<number> {
	return browser.executeObsidian(async ({ app }, p) => {
		const data = await app.vault.adapter.readBinary(p);
		const ctx = new AudioContext();
		try {
			return (await ctx.decodeAudioData(data.slice(0))).duration;
		} finally {
			await ctx.close().catch(() => undefined);
		}
	}, path);
}

function baseName(path: string): string {
	return path.split("/").pop() ?? path;
}

describe("Recording in Obsidian", function () {
	let whisper: FakeWhisper;

	beforeEach(async function () {
		whisper = await startFakeWhisper();
		await browser.reloadObsidian({ vault: "./e2e/vault" });
		await browser.execute(() => document.querySelectorAll<HTMLElement>(".modal-close-button").forEach((b) => b.click()));
	});

	afterEach(async function () {
		// A test that failed half way must not leave the microphone open for the next one.
		await browser
			.executeObsidian(async ({ plugins }) => {
				const lc = (plugins as unknown as { lectureCompanion?: Lc }).lectureCompanion;
				if (lc && (lc.session.status === "recording" || lc.session.status === "paused")) await lc.session.stop().catch(() => undefined);
			})
			.catch(() => undefined);
		await whisper.close();
	});

	it("writes the audio file while it records, then the player and the transcript into the note", async function () {
		this.timeout(180_000);
		const { audioPath, notePath } = await startRecording(whisper.url);

		// The file is there from the start, and the first slice reaches it while the recording runs.
		expect(await size(audioPath)).toBeGreaterThanOrEqual(0);
		await waitFor(async () => (await size(audioPath)) > 0, 25_000, "no audio reached the file while recording");
		const early = await size(audioPath);
		expect(await read(notePath)).toContain(baseName(audioPath));

		// It grows with the next slice, and the transcript is being asked for meanwhile.
		await waitFor(async () => (await size(audioPath)) > early, 20_000, `the audio file stayed at ${early} bytes`);
		await waitFor(async () => ((await sessionState())?.recordedSec as number) >= 13, 30_000, "the recording did not reach 13 seconds");
		await waitFor(async () => whisper.requests() > 0, 20_000, "no chunk was sent to whisper-server while recording");

		const beforeStop = await size(audioPath);
		const stopped = await browser.executeObsidian(async ({ plugins }) => {
			const s = (plugins as unknown as { lectureCompanion: Lc }).lectureCompanion.session;
			const recordedSec = s.recordedSec;
			try {
				await s.stop();
			} catch (err) {
				return { failed: (err as Error).message, status: s.status, recordedSec, segments: s.segments.length, gaps: s.gaps.length, ownsJournal: s.ownsJournal };
			}
			return { failed: "", status: s.status, recordedSec, segments: s.segments.length, gaps: s.gaps.length, ownsJournal: s.ownsJournal };
		});
		expect(stopped.failed).toBe("");
		expect(stopped.status).toBe("done");
		expect(stopped.segments).toBeGreaterThan(0);
		expect(stopped.gaps).toBe(0);

		// The note: the player, and timestamped lines with what the server answered.
		const note = await read(notePath);
		expect(note).toContain(`![[${baseName(audioPath)}`);
		expect(note).toMatch(/\*\*\[\d+:\d\d\]\*\*/);
		expect(note).toContain("Binary search halves the interval");
		expect(note).not.toContain("Not transcribed");

		// The slices appended one after the other are one file Chromium decodes, as long as the recording.
		expect(await size(audioPath)).toBeGreaterThanOrEqual(beforeStop);
		const seconds = await decodedSeconds(audioPath);
		expect(seconds).toBeGreaterThan(stopped.recordedSec * 0.8);
		expect(seconds).toBeLessThan(stopped.recordedSec + 3);

		// The recording is closed: nothing for the next start to "recover".
		expect(stopped.ownsJournal).toBe(false);
		expect(await browser.executeObsidian(({ app }, key) => app.loadLocalStorage(key) as unknown, JOURNAL_KEY)).toBeNull();
	});

	it("saves a running recording when the plugin is disabled, and finds nothing to recover when it is enabled again", async function () {
		this.timeout(180_000);
		const { audioPath, notePath } = await startRecording(whisper.url);
		await waitFor(async () => (await size(audioPath)) > 0, 25_000, "no audio reached the file while recording");
		await waitFor(async () => ((await sessionState())?.recordedSec as number) >= 8, 30_000, "the recording did not reach 8 seconds");

		await obsidianPage.disablePlugin(PLUGIN_ID);

		// The plugin is gone; what it saves on the way out arrives a moment later.
		await browser.waitUntil(async () => (await browser.executeObsidian(({ app }, key) => app.loadLocalStorage(key) as unknown, JOURNAL_KEY)) === null, {
			timeout: 20_000,
			interval: 500,
			timeoutMsg: "the recording was still marked as open 20 s after the plugin was disabled",
		});
		const note = await read(notePath);
		expect(note).toContain(`![[${baseName(audioPath)}`);
		// Every second of it is in the note as text or as a line that says it is missing.
		expect(/Binary search halves the interval|Not transcribed/.test(note)).toBe(true);
		const seconds = await decodedSeconds(audioPath);
		expect(seconds).toBeGreaterThan(6);

		// Enabled again: the recording was closed, so the note is left as it is.
		await obsidianPage.enablePlugin(PLUGIN_ID);
		await browser.pause(5_000);
		expect(await read(notePath)).toBe(note);
		expect(await browser.executeObsidian(({ app }, key) => app.loadLocalStorage(key) as unknown, JOURNAL_KEY)).toBeNull();
	});
});
