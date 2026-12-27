// Where the audio comes from: the microphone, what the computer is playing (a Zoom, Teams or
// YouTube lecture), or both mixed. Pure helpers; the renderer-only capture lives in recorder.ts.

import { EN, english, type Translate } from "../../i18n-en";

export type AudioSource = "microphone" | "system" | "both";

export const AUDIO_SOURCES: AudioSource[] = ["microphone", "system", "both"];

export const AUDIO_SOURCE_LABELS: Record<AudioSource, string> = {
	microphone: EN["sourceLong.microphone"],
	system: EN["sourceLong.system"],
	both: EN["sourceLong.both"],
};

/** The same three, short enough for the panel's toolbar. */
export const AUDIO_SOURCE_SHORT_LABELS: Record<AudioSource, string> = {
	microphone: EN["source.microphone"],
	system: EN["source.system"],
	both: EN["source.both"],
};

export function parseAudioSource(value: unknown): AudioSource {
	return typeof value === "string" && (AUDIO_SOURCES as string[]).includes(value) ? (value as AudioSource) : "microphone";
}

export type DesktopPlatform = "windows" | "macos" | "linux" | "other";

/** A screen or window the desktop capturer offers; only `id` and `name` are used. */
export interface DesktopSource {
	id: string;
	name: string;
}

/** getUserMedia constraints for the microphone (system default when `deviceId` is empty). */
export function microphoneConstraints(deviceId: string): MediaStreamConstraints {
	return {
		audio: {
			deviceId: deviceId ? { exact: deviceId } : undefined,
			channelCount: 1,
			echoCancellation: false,
			noiseSuppression: true,
			autoGainControl: true,
		},
	};
}

/**
 * Chromium's desktop-capture constraints: the audio track is the computer's output ("what you
 * hear"), which Chromium only hands out together with a screen video track, so a 1×1 pixel,
 * one-frame-per-second video is requested and ignored.
 */
export function systemAudioConstraints(sourceId: string): MediaStreamConstraints {
	return {
		audio: { mandatory: { chromeMediaSource: "desktop" } },
		video: {
			mandatory: {
				chromeMediaSource: "desktop",
				chromeMediaSourceId: sourceId,
				maxWidth: 1,
				maxHeight: 1,
				maxFrameRate: 1,
			},
		},
	} as unknown as MediaStreamConstraints;
}

/** The whole-screen source (its audio is the whole system's), the first one when several screens. */
export function pickScreenSource(sources: DesktopSource[]): DesktopSource | undefined {
	return sources.find((s) => s.id.startsWith("screen:")) ?? sources.find((s) => /entire screen|^screen\b/i.test(s.name)) ?? sources[0];
}

/**
 * Why "this computer's audio" cannot be captured here, or undefined when it can be attempted.
 * macOS never exposes system audio to Chromium; Obsidian builds without the remote module have
 * no desktop capturer.
 */
export function systemAudioUnavailable(platform: DesktopPlatform, hasDesktopCapturer: boolean, tr: Translate = english): string | undefined {
	if (platform === "macos") {
		return tr("err.systemAudioMac");
	}
	if (!hasDesktopCapturer) {
		return tr("err.systemAudioMissing");
	}
	return undefined;
}

/** A sentence for "Could not start: …" when capture fails, naming the source that failed and the usual fix. */
export function explainCaptureError(err: unknown, source: AudioSource, platform: DesktopPlatform, tr: Translate = english): string {
	const msg = err instanceof Error ? err.message : String(err);
	const name = err instanceof Error ? err.name : "";
	if (name === "NoAnswerError") return tr("err.microphoneNoAnswer");
	if (/NotAllowed|Permission denied|permission/i.test(name + " " + msg)) {
		return tr(source === "system" ? "err.screenRefused" : "err.microphoneRefused", { why: msg });
	}
	if (/NotFound|Requested device not found|OverconstrainedError/i.test(name + " " + msg)) {
		return tr("err.microphoneMissing", { why: msg });
	}
	if (/NotReadable|TrackStart|Could not start audio source/i.test(name + " " + msg)) {
		return tr("err.microphoneBusy", { why: msg });
	}
	if (source !== "microphone" && /no audio track/i.test(msg)) {
		return tr(platform === "linux" ? "err.noAudioTrackLinux" : "err.noAudioTrack", { why: msg });
	}
	return msg;
}

/** The microphone that was asked for is not connected. */
export function isDeviceMissing(err: unknown): boolean {
	return err instanceof Error && /NotFound|OverconstrainedError|DevicesNotFound/i.test(err.name);
}
