// The small things of the panel that can be decided without Obsidian: the status bar's text for
// each state of a session, when its text is written, whether Summarize, Open note and Ask may be
// used, and the wording of the strings that moved into the dictionary.

import { describe, expect, it } from "vitest";
import { noteButtons, type NoteButtonsInput } from "../src/core/panel-state";
import { EN } from "../src/i18n-en";
import { translate } from "../src/i18n";
import { recordingStatusText, registerRecordingStatus, type StatusBarHost } from "../src/status-bar";

describe("status bar text", () => {
	const base = { course: "Machine Learning", recordedSec: 23 * 60 + 10, audioOnly: false };

	it("shows the time and the course while recording", () => {
		expect(recordingStatusText({ ...base, status: "recording" })).toBe("● 23:10 Machine Learning");
	});

	it("shows the pause sign while paused", () => {
		expect(recordingStatusText({ ...base, status: "paused" })).toBe("⏸ 23:10 Machine Learning");
	});

	it("says audio only while the transcript is held back, also when paused", () => {
		expect(recordingStatusText({ ...base, status: "recording", audioOnly: true })).toBe("● 23:10 audio only Machine Learning");
		expect(recordingStatusText({ ...base, status: "paused", audioOnly: true })).toBe("⏸ 23:10 audio only Machine Learning");
	});

	it("counts hours past the first", () => {
		expect(recordingStatusText({ ...base, status: "recording", recordedSec: 3600 + 5 * 60 + 9 })).toBe("● 1:05:09 Machine Learning");
		expect(recordingStatusText({ ...base, status: "recording", recordedSec: 0.4 })).toBe("● 0:00 Machine Learning");
	});

	it("names the step while a session is live without recording", () => {
		expect(recordingStatusText({ ...base, status: "starting" })).toBe("Starting · Machine Learning");
		expect(recordingStatusText({ ...base, status: "transcribing" })).toBe("Transcribing file · Machine Learning");
		expect(recordingStatusText({ ...base, status: "finishing" })).toBe("Finishing transcript · Machine Learning");
		expect(recordingStatusText({ ...base, status: "matching" })).toBe("Matching slides · Machine Learning");
	});

	it("shows nothing when no session is live", () => {
		for (const status of ["idle", "summarizing", "done", "error", "something else"]) expect(recordingStatusText({ ...base, status })).toBe("");
	});

	it("leaves no stray space without a course", () => {
		expect(recordingStatusText({ ...base, status: "recording", course: "  " })).toBe("● 23:10");
		expect(recordingStatusText({ ...base, status: "finishing", course: "" })).toBe("Finishing transcript");
	});
});

/** A status bar element and a session that only record what is done to them. */
function fakeHost() {
	const listeners = new Set<() => void>();
	const cleanups: (() => void)[] = [];
	const el = {
		text: "",
		writes: 0,
		classes: new Set<string>(),
		attrs: {} as Record<string, string>,
		removed: false,
		click: (): void => undefined,
		addClass(...names: string[]): void {
			for (const n of names) this.classes.add(n);
		},
		toggleClass(name: string, on: boolean): void {
			if (on) this.classes.add(name);
			else this.classes.delete(name);
		},
		setAttribute(name: string, value: string): void {
			this.attrs[name] = value;
		},
		addEventListener(type: string, fn: () => void): void {
			if (type === "click") this.click = fn;
		},
		setText(text: string): void {
			this.text = text;
			this.writes++;
		},
		remove(): void {
			this.removed = true;
		},
	};
	const session = {
		status: "idle",
		course: "",
		recordedSec: 0,
		audioOnly: null as unknown,
		subscribe(fn: () => void): () => void {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
	};
	let items = 0;
	let opened = 0;
	const host: StatusBarHost = {
		addStatusBarItem: () => {
			items++;
			return el as unknown as HTMLElement;
		},
		register: (cb) => void cleanups.push(cb),
		activateView: () => {
			opened++;
			return Promise.resolve(null);
		},
		session,
	};
	return {
		host,
		el,
		session,
		emit: (): void => listeners.forEach((l) => l()),
		unload: (): void => cleanups.splice(0).forEach((c) => c()),
		listening: (): number => listeners.size,
		items: (): number => items,
		opened: (): number => opened,
	};
}

describe("status bar item", () => {
	it("is hidden and empty while idle", () => {
		const f = fakeHost();
		registerRecordingStatus(f.host);
		expect(f.items()).toBe(1);
		expect(f.el.classes.has("is-hidden")).toBe(true);
		expect(f.el.text).toBe("");
		expect(f.el.writes).toBe(0);
		expect(f.el.attrs["aria-label"]).toBe(EN["statusBar.open"]);
	});

	it("follows the session and is written once a second at most", () => {
		const f = fakeHost();
		registerRecordingStatus(f.host);
		f.session.status = "recording";
		f.session.course = "Bio";
		f.emit();
		expect(f.el.text).toBe("● 0:00 Bio");
		expect(f.el.classes.has("is-hidden")).toBe(false);
		expect(f.el.writes).toBe(1);
		// The session speaks ten times a second (the level meter): the text has whole seconds.
		for (let i = 1; i <= 30; i++) {
			f.session.recordedSec = i / 10;
			f.emit();
		}
		expect(f.el.text).toBe("● 0:03 Bio");
		expect(f.el.writes).toBe(4);
		f.session.status = "paused";
		f.emit();
		expect(f.el.text).toBe("⏸ 0:03 Bio");
		f.session.status = "recording";
		f.session.audioOnly = { reason: "battery", percent: 40, above: 50 };
		f.emit();
		expect(f.el.text).toBe("● 0:03 audio only Bio");
		f.session.audioOnly = null;
		f.session.status = "finishing";
		f.emit();
		expect(f.el.text).toBe("Finishing transcript · Bio");
		expect(f.el.classes.has("is-hidden")).toBe(false);
	});

	it("goes away when the session ends, whatever the end", () => {
		for (const end of ["done", "error", "idle", "summarizing"]) {
			const f = fakeHost();
			registerRecordingStatus(f.host);
			f.session.status = "recording";
			f.session.course = "Bio";
			f.emit();
			f.session.status = end;
			f.emit();
			expect(f.el.text).toBe("");
			expect(f.el.classes.has("is-hidden")).toBe(true);
		}
	});

	it("shows a session that is already running when the plugin loads", () => {
		const f = fakeHost();
		f.session.status = "paused";
		f.session.course = "Bio";
		f.session.recordedSec = 61;
		registerRecordingStatus(f.host);
		expect(f.el.text).toBe("⏸ 1:01 Bio");
		expect(f.el.classes.has("is-hidden")).toBe(false);
	});

	it("opens the panel on a click", () => {
		const f = fakeHost();
		registerRecordingStatus(f.host);
		f.el.click();
		expect(f.opened()).toBe(1);
	});

	it("is removed on unload and no longer listens", () => {
		const f = fakeHost();
		registerRecordingStatus(f.host);
		expect(f.listening()).toBe(1);
		f.unload();
		expect(f.listening()).toBe(0);
		expect(f.el.removed).toBe(true);
		const writes = f.el.writes;
		f.session.status = "recording";
		f.emit();
		expect(f.el.writes).toBe(writes);
	});
});

describe("Summarize, Open note and Ask", () => {
	const ready: NoteButtonsInput = { sessionHasNote: false, course: "Bio", noteExists: true, summarizing: false, agentAvailable: true };

	it("all work when the note is there", () => {
		expect(noteButtons(ready)).toEqual({ summarize: "none", openNote: "none", ask: "none", askVisible: true });
	});

	it("ask for a course when none is typed, and do not look for a note", () => {
		for (const course of ["", "   "]) {
			expect(noteButtons({ ...ready, course, noteExists: false })).toEqual({ summarize: "no-course", openNote: "no-course", ask: "no-course", askVisible: true });
			// Even if something were at the path an empty course gives: there is no course to speak of.
			expect(noteButtons({ ...ready, course, noteExists: true }).openNote).toBe("no-course");
		}
	});

	it("say that the note is missing when the course has none for the date", () => {
		expect(noteButtons({ ...ready, noteExists: false })).toEqual({ summarize: "no-note", openNote: "no-note", ask: "no-note", askVisible: true });
	});

	it("work on the session's own note without a course typed", () => {
		expect(noteButtons({ ...ready, sessionHasNote: true, course: "" })).toEqual({ summarize: "none", openNote: "none", ask: "none", askVisible: true });
		// The note was deleted under the session: it is missing, and no course is asked for.
		expect(noteButtons({ ...ready, sessionHasNote: true, course: "", noteExists: false }).summarize).toBe("no-note");
	});

	it("keep Summarize usable while a summary is written: it is the button that cancels", () => {
		const state = noteButtons({ ...ready, summarizing: true, noteExists: false });
		expect(state.summarize).toBe("none");
		expect(state.openNote).toBe("no-note");
	});

	it("hide Ask without Local Vault Agent, whatever else", () => {
		expect(noteButtons({ ...ready, agentAvailable: false }).askVisible).toBe(false);
		expect(noteButtons({ ...ready, agentAvailable: false, noteExists: false }).askVisible).toBe(false);
		expect(noteButtons({ ...ready, agentAvailable: false, course: "" }).askVisible).toBe(false);
		// Summarize and Open note do not depend on it.
		expect(noteButtons({ ...ready, agentAvailable: false }).summarize).toBe("none");
	});

	it("has a reason for the tooltip that names the button", () => {
		expect(translate("en", "panel.needsCourse", { action: EN["panel.summarize"] })).toBe("Summarize: type or choose a course first");
		expect(translate("en", "panel.needsNote", { action: EN["panel.openNote"] })).toBe("Open lecture note: there is no lecture note for this course and date yet");
	});
});

describe("strings moved into the dictionary keep their wording", () => {
	it("notices", () => {
		expect(EN["notice.needCourse"]).toBe("Type or choose a course first.");
		expect(EN["notice.sessionBusy"]).toBe("Wait for the current session to finish.");
		expect(EN["notice.stopFirst"]).toBe("Stop the recording first.");
		expect(translate("en", "notice.noLectureNote", { path: "Courses/Bio/2026-11-18.md" })).toBe("No lecture note at Courses/Bio/2026-11-18.md yet.");
	});

	it("the progress line", () => {
		const bits = [translate("en", "panel.transcribed", { done: "12:34", total: "12:50" }), translate("en", "panel.behind", { seconds: 16 }), translate("en", "panel.queued", { count: 2 })];
		expect(bits.join(" · ")).toBe("transcribed 12:34 of 12:50 · 16 s behind · 2 queued");
	});

	it("the paste box and the link box", () => {
		expect(EN["paste.title"]).toBe("Paste your notes");
		expect(EN["paste.hint"]).toBe(
			'Paste the notes for one lecture, or a whole run of dated entries ("Lecture 2 - 8.26.26 …"): several dates open the split preview. Next you choose the course and date, then the deck is matched and a summary written from the notes.',
		);
		expect(EN["paste.placeholder"]).toBe("Paste here…");
		expect(EN["paste.continue"]).toBe("Continue");
		expect(EN["paste.cancel"]).toBe("Cancel");
		expect(EN["paste.empty"]).toBe("Nothing pasted yet.");
		expect(EN["url.hint"]).toBe(
			"Paste a direct link to an audio or video file: a lecture-capture download link, a podcast episode, an .mp4 or .mp3 on a course page. Pages that only play video in the browser (YouTube, most lecture-capture players) do not give such a link; download the recording there and use Transcribe an audio file, or record the computer's audio while it plays. Uses the course and date in the panel.",
		);
		expect(EN["url.placeholder"]).toBe("https://…/lecture.mp4");
		expect(EN["url.label"]).toBe("Link to an audio or video file");
		expect(EN["url.go"]).toBe("Download and transcribe");
		expect(EN["url.cancel"]).toBe("Cancel");
	});
});
