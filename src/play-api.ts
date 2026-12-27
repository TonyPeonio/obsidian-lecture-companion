// The API's `hasRecording(path)` and `play(path, seconds)`: find a lecture note's recording and
// start it at a time, in the same floating player the clickable timestamps use. Nothing here
// shows a notice or throws: the caller (Local Vault Agent) says what it wants when play fails.

import { normalizePath, TFile, type App } from "obsidian";
import { sectionBody, SECTION_TRANSCRIPT, plainLines } from "./core/notes";
import { audioLinkOfFrontmatter, choosePart, recordingParts } from "./core/play-target";

const AUDIO_EXT = /^(?:webm|ogg|oga|opus|m4a|mp3|wav|flac|aac|mp4|m4v|mov|mkv|3gp)$/i;
/** How long `startPlayback` waits for the recording to load, and for `play()` to start. */
export const PLAY_WAIT_MS = 5000;

/** What the plugin plays audio with (`TimestampLinks`). */
export interface AudioPlayer {
	/** The recording a note refers to: frontmatter `audio`, else the first embedded audio file. */
	audioFileOf(path: string): TFile | null;
	/** Starts `file` at `seconds`; true once it plays. */
	playFile(file: TFile, seconds: number): Promise<boolean>;
	/** Pauses what it plays (a recording began while the file was loading). */
	pause?(): void;
}

function noteFile(app: App, path: string): TFile | null {
	if (typeof path !== "string" || !path.trim()) return null;
	const file = app.vault.getAbstractFileByPath(normalizePath(path));
	return file instanceof TFile && file.extension === "md" ? file : null;
}

function audioDest(app: App, link: string, from: string): TFile | null {
	const dest = app.metadataCache.getFirstLinkpathDest(link, from);
	return dest instanceof TFile && AUDIO_EXT.test(dest.extension) ? dest : null;
}

/**
 * The note's recording, from the metadata cache only (no file is read): the one the clickable
 * timestamps play (frontmatter `audio`, else the first audio embed), else the first audio file
 * the note links to. Null for no note, no recording, or a recording whose file is gone.
 */
export function recordingOf(app: App, player: AudioPlayer, path: string): TFile | null {
	try {
		const file = noteFile(app, path);
		if (!file) return null;
		const own = player.audioFileOf(file.path);
		if (own) return own;
		for (const l of app.metadataCache.getFileCache(file)?.links ?? []) {
			const dest = audioDest(app, l.link.split("#")[0] ?? "", file.path);
			if (dest) return dest;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * The recording `seconds` (and `part`, a `search()` hit's) in the note refers to, chosen by
 * `choosePart`. Paragraphs above the first embed belong to the frontmatter `audio:`. Without one,
 * they belong to the note's recording as `recordingOf` finds it (one only linked from the note,
 * for example) only when the Transcript section embeds no recording: an embed's recording starts
 * below it, so the paragraphs above it are of a recording that was not kept. Null when there is
 * nothing to play, also when the time is that of a recording that was not kept or whose file is
 * gone: another recording at that second would be another passage.
 */
export async function playTarget(app: App, player: AudioPlayer, path: string, seconds: number, part?: number): Promise<TFile | null> {
	const file = noteFile(app, path);
	if (!file) return null;
	const md = plainLines(await app.vault.cachedRead(file));
	const section = sectionBody(md, SECTION_TRANSCRIPT) ?? "";
	const fm = audioLinkOfFrontmatter(app.metadataCache.getFileCache(file)?.frontmatter?.audio);
	const embedded = recordingParts(section).some((p) => p.audio !== null);
	const initial = fm ?? (embedded ? null : (recordingOf(app, player, file.path)?.path ?? null));
	const parts = recordingParts(section, initial);
	const chosen = choosePart(parts, seconds, (link) => audioDest(app, link, file.path) !== null, part);
	return chosen !== null ? audioDest(app, chosen, file.path) : null;
}

/** The `part` of `play()`'s options: a whole number from 0, else undefined (ignored). */
export function partOption(opts: unknown): number | undefined {
	const part = opts && typeof opts === "object" ? (opts as { part?: unknown }).part : undefined;
	return typeof part === "number" && Number.isInteger(part) && part >= 0 ? part : undefined;
}

/**
 * The API's `play()`: false (never a rejection) for no note, no recording, a file that is gone,
 * a time (or `part`) of a recording that was not kept or is gone, playback that did not start, or
 * while `capturing()` says a recording captures sound (the player's sound would be recorded: see
 * core/play-target `captureRunning`).
 */
export async function playNote(app: App, player: AudioPlayer | undefined, path: string, seconds: number, capturing?: () => boolean, part?: number): Promise<boolean> {
	try {
		if (!player || capturing?.() === true) return false;
		const target = await playTarget(app, player, path, seconds, part);
		if (!target || !(app.vault.getAbstractFileByPath(target.path) instanceof TFile)) return false;
		const started = await player.playFile(target, Number.isFinite(seconds) ? seconds : 0);
		// Loading takes up to a few seconds: a recording that began meanwhile is not played into either.
		if (started && capturing?.() === true) {
			player.pause?.();
			return false;
		}
		return started;
	} catch {
		return false;
	}
}

type Playable = Pick<HTMLAudioElement, "readyState" | "duration" | "currentTime" | "play" | "pause" | "addEventListener" | "removeEventListener">;

/** Resolves true when `event` fires, false on an `error` event or after `ms`. */
function settle(audio: Playable, event: string, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const finish = (ok: boolean): void => {
			window.clearTimeout(timer);
			audio.removeEventListener(event, onEvent);
			audio.removeEventListener("error", onError);
			resolve(ok);
		};
		const onEvent = (): void => finish(true);
		const onError = (): void => finish(false);
		const timer = window.setTimeout(() => finish(false), ms);
		audio.addEventListener(event, onEvent);
		audio.addEventListener("error", onError);
	});
}

/**
 * Seeks `audio` to `seconds` (cut to [0, duration]) and plays it. Waits at most `waitMs` for the
 * recording to load and again for `play()`; false when it did not load, or `play()` was refused
 * (autoplay) or did not start in time. A `play()` that did not start in time is called off
 * (`pause()`, which also cancels a pending `play()`), so the recording does not start a moment
 * after the caller was told it did not play. A WebM file from MediaRecorder has no duration until
 * Chromium has scanned it: jumping far past the end first makes it work it out, as the clickable
 * timestamps do.
 *
 * `audio` can be shared (the floating player): `current` says whether this call still owns it.
 * Once a newer play or timestamp click has taken it over, this call gives up (false) without
 * seeking it, pausing it or calling off that newer `play()`.
 */
export async function startPlayback(audio: Playable, seconds: number, waitMs = PLAY_WAIT_MS, current: () => boolean = () => true): Promise<boolean> {
	try {
		if (audio.readyState < 1 && !(await settle(audio, "loadedmetadata", waitMs))) return false;
		if (!current()) return false;
		if (!Number.isFinite(audio.duration)) {
			const known = settle(audio, "durationchange", Math.min(3000, waitMs));
			audio.currentTime = 1e101;
			await known;
			if (!current()) return false;
		}
		const want = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
		audio.currentTime = Number.isFinite(audio.duration) ? Math.min(want, audio.duration) : want;
		let timer = 0;
		let gaveUp = false;
		const late = new Promise<boolean>((resolve) => {
			timer = window.setTimeout(() => resolve(false), waitMs);
		});
		const started = audio.play().then(
			() => {
				// Started after all, once the caller was told it did not: stopped again.
				if (gaveUp && current()) audio.pause();
				return true;
			},
			() => false,
		);
		const ok = await Promise.race([started, late]);
		window.clearTimeout(timer);
		if (!ok) {
			gaveUp = true;
			if (current()) audio.pause();
		}
		return ok;
	} catch {
		return false;
	}
}

/**
 * `startPlayback` in the floating player, which `putAway` hides again when it did not play: a
 * player that shows a recording that is not loaded, or was refused, does not stay on screen after
 * the caller was told it did not play. Not once `current` says a newer play has taken the player
 * over: that one is on screen now.
 */
export async function startOrPutAway(audio: Playable, seconds: number, putAway: () => void, waitMs = PLAY_WAIT_MS, current: () => boolean = () => true): Promise<boolean> {
	const ok = await startPlayback(audio, seconds, waitMs, current);
	if (!ok && current()) {
		try {
			putAway();
		} catch {
			// Hiding the player must not turn a false into a rejection.
		}
	}
	return ok;
}
