// A sign of the recording outside the panel: "● 23:10 Machine Learning" in Obsidian's status bar
// while a session is live, and nothing when idle. A click opens the panel. The text follows the
// session's own events (there is no timer here) and is written only when it changed, which is
// once a second at most: it carries whole seconds.

import { Platform } from "obsidian";
import { formatTimestamp } from "./core/notes";
import { t, type MessageKey } from "./i18n";

export interface RecordingStatusInput {
	status: string;
	course: string;
	/** Seconds of audio recorded so far. */
	recordedSec: number;
	/** The audio is kept but not transcribed for now (battery saver, or Whisper did not start). */
	audioOnly: boolean;
}

/** Live without a running clock: the status is named as in the panel. */
const WORKING: Partial<Record<string, MessageKey>> = {
	starting: "status.starting",
	transcribing: "status.transcribing",
	finishing: "status.finishing",
	matching: "status.matching",
};

/** The status bar's text for a session; "" when there is nothing to show (idle, summarizing, done, error). */
export function recordingStatusText(s: RecordingStatusInput): string {
	const course = s.course.trim();
	if (s.status === "recording" || s.status === "paused") {
		const paused = s.status === "paused";
		const key: MessageKey = s.audioOnly ? (paused ? "statusBar.pausedAudioOnly" : "statusBar.audioOnly") : paused ? "statusBar.paused" : "statusBar.recording";
		return t(key, { time: formatTimestamp(s.recordedSec), course }).trim();
	}
	const working = WORKING[s.status];
	if (!working) return "";
	return course ? t("statusBar.working", { status: t(working), course }) : t(working);
}

/** What the status bar item needs of the plugin (the plugin itself, or a stand-in in tests). */
export interface StatusBarHost {
	addStatusBarItem(): HTMLElement;
	register(cb: () => void): void;
	activateView(): Promise<unknown>;
	session: {
		subscribe(fn: () => void): () => void;
		status: string;
		course: string;
		recordedSec: number;
		audioOnly: unknown;
	};
}

/** Adds the item (desktop only), keeps it in step with the session, and takes it away on unload. */
export function registerRecordingStatus(plugin: StatusBarHost): void {
	if (!Platform.isDesktopApp) return;
	const el = plugin.addStatusBarItem();
	el.addClass("lc-statusbar", "mod-clickable", "is-hidden");
	el.setAttribute("aria-label", t("statusBar.open"));
	el.setAttribute("data-tooltip-position", "top");
	el.addEventListener("click", () => void plugin.activateView());
	let shown = "";
	const update = (): void => {
		const session = plugin.session;
		const text = recordingStatusText({ status: session.status, course: session.course, recordedSec: session.recordedSec, audioOnly: !!session.audioOnly });
		if (text === shown) return;
		shown = text;
		el.setText(text);
		el.toggleClass("is-hidden", !text);
	};
	plugin.register(plugin.session.subscribe(update));
	plugin.register(() => el.remove());
	update();
}
