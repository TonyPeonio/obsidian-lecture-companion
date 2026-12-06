// What the panel's note buttons (Summarize, Open note, Ask) may do right now, decided here without
// Obsidian so that it can be tested. The panel only draws the answer.

/** Why a button that works on the lecture note cannot be used; "none" when it can. */
export type NoteBlock = "none" | "no-course" | "no-note";

export interface NoteButtonsInput {
	/** The session has a note of its own (a recording that runs, or one that has just ended). */
	sessionHasNote: boolean;
	/** What is typed in the course box. */
	course: string;
	/** The note the buttons would work on is in the vault. */
	noteExists: boolean;
	/** A summary is being written: Summarize is then the button that cancels it. */
	summarizing: boolean;
	/** Local Vault Agent is installed, enabled and offers its chat. */
	agentAvailable: boolean;
}

export interface NoteButtonsState {
	summarize: NoteBlock;
	openNote: NoteBlock;
	ask: NoteBlock;
	/** Ask is shown at all: only with Local Vault Agent. */
	askVisible: boolean;
}

/**
 * Summarize, Open note and Ask need a lecture note. Without one they stay where they are (the
 * toolbar must not jump) and are greyed out, with the reason: no course typed, or no note for the
 * course and date yet.
 */
export function noteButtons(input: NoteButtonsInput): NoteButtonsState {
	const block: NoteBlock = !input.sessionHasNote && !input.course.trim() ? "no-course" : input.noteExists ? "none" : "no-note";
	return {
		summarize: input.summarizing ? "none" : block,
		openNote: block,
		ask: block,
		askVisible: input.agentAvailable,
	};
}
