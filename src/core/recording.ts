// Keeping a recording through a crash, a quit or a failed write. The audio copy is appended to its
// file slice by slice while the lecture runs, a small journal entry says "this recording is open"
// until it has been closed properly, and at start-up an entry that is still there is a recording
// that was cut off. Pure: the file, the journal and the note are injected.

import { formatTimestamp, SECTION_TRANSCRIPT } from "./notes";
import { cleanTypedNote, gapLine, gapOfLine, isRecordingName, markLine, parseTimestamp, parseTranscript, typedNoteOfLine, type TypedNote } from "./transcript";

/** The audio file on disk: bytes can only be added at its end. */
export interface AudioSink {
	append(bytes: ArrayBuffer): Promise<void>;
	/** Bytes in the file right now; null when that cannot be told (the file is missing, no stat). */
	size(): Promise<number | null>;
}

export interface AudioCopyResult {
	/** Bytes that reached the file. */
	written: number;
	/** Slices that never reached it, in order (empty when everything was written). */
	unwritten: ArrayBuffer[];
	/** The last write error, when there was one. */
	error?: Error;
}

/**
 * Appends the recorder's slices to the audio file in the order they were recorded. A slice arrives
 * as a promise (a Blob is read asynchronously) and the next one may resolve first, so they are
 * written from a queue, one at a time. A write that fails keeps its slice and every later one in
 * memory and is tried again with the next slice and at `close()`: nothing is skipped, because a
 * WebM file with a hole in it does not play past the hole. A write that stopped half-way is
 * continued from the byte the file really ends at, not repeated from the start of the slice.
 */
export class AudioCopyWriter {
	private queue: Promise<ArrayBuffer>[] = [];
	/** The slice a failed write left behind (what of it is not in the file yet). */
	private carry: ArrayBuffer | null = null;
	private pumping: Promise<void> | null = null;
	private bytes = 0;
	private lastError: Error | undefined;
	private closed = false;

	constructor(
		private sink: AudioSink,
		private onError?: (error: Error) => void,
	) {}

	/** Bytes that reached the file so far. */
	get written(): number {
		return this.bytes;
	}

	/** True while a failed write is waiting for another try. */
	get failing(): boolean {
		return this.carry !== null;
	}

	push(slice: ArrayBuffer | Promise<ArrayBuffer>): void {
		if (this.closed) return;
		const p = Promise.resolve(slice);
		// A slice that cannot be read is dropped at its turn; the rejection must not go unhandled before that.
		p.catch(() => undefined);
		this.queue.push(p);
		void this.pump();
	}

	/**
	 * Writes whatever is still waiting (`attempts` tries for a failing file) and reports what happened.
	 * With `pause`, a failed try is followed by a wait before the next one: a file that a sync client
	 * or a virus scanner holds for a moment just as the recording is stopped would otherwise cost the
	 * end of the recording, because tries one right after the other all meet the same lock. A file
	 * that never took a byte is not waited for: all of its recording is still in memory.
	 */
	async close(attempts = 3, pause?: () => Promise<void>): Promise<AudioCopyResult> {
		this.closed = true;
		for (let tries = 0; tries < attempts; ) {
			await this.pump();
			if (this.pumping) continue; // a slice that arrived as the last run ended is being written
			if (this.carry === null && this.queue.length === 0) break;
			tries++;
			if (pause && tries < attempts && this.bytes > 0) await pause();
		}
		const unwritten: ArrayBuffer[] = [];
		if (this.carry) unwritten.push(this.carry);
		for (const p of this.queue) {
			const data = await p.catch(() => null);
			if (data && data.byteLength > 0) unwritten.push(data);
		}
		return { written: this.bytes, unwritten, ...(unwritten.length > 0 && this.lastError ? { error: this.lastError } : {}) };
	}

	private pump(): Promise<void> {
		this.pumping ??= this.run().finally(() => {
			this.pumping = null;
			// A slice pushed just as the run ended would otherwise wait for the next one.
			if (this.carry === null && this.queue.length > 0) void this.pump();
		});
		return this.pumping;
	}

	private async run(): Promise<void> {
		for (;;) {
			let data = this.carry;
			if (data === null) {
				const next = this.queue.shift();
				if (next === undefined) return;
				data = await next.catch(() => null);
				if (data === null || data.byteLength === 0) continue;
			}
			try {
				await this.sink.append(data);
				this.bytes += data.byteLength;
				this.carry = null;
			} catch (err) {
				const error = err instanceof Error ? err : new Error(String(err));
				// How much of the slice is in the file after all? The file's real length says.
				const size = await this.sink.size().catch(() => null);
				const landed = size === null ? 0 : Math.min(data.byteLength, Math.max(0, size - this.bytes));
				this.bytes += landed;
				if (landed >= data.byteLength) {
					this.carry = null;
					continue;
				}
				this.carry = landed > 0 ? data.slice(landed) : data;
				if (!this.lastError) this.onError?.(error);
				this.lastError = error;
				return;
			}
		}
	}
}

// --------------------------------------------------------------------- journal

/** A recording that has been started and not yet closed properly. */
export interface OpenRecording {
	/** Vault path of the audio file; "" when no audio copy is kept. */
	audioPath: string;
	notePath: string;
	parentHeading?: string;
	course: string;
	date: string;
	/** Seconds of the recording whose transcript is in the note (as of the last write). */
	transcribedSec: number;
	/** Set (to the clock) when the plugin began to stop and save the recording on unload. */
	closingAt?: number;
	/** The transcript is being written for the last time, with all that there will be of it. */
	lastWrite?: boolean;
	/** Tells this recording from the next one. After an update, two instances of the plugin know the journal for a while. */
	run?: string;
	/**
	 * Part of this recording was left untranscribed on purpose (the battery saver, or Whisper could
	 * not be started): after a crash the lecture goes on the waiting list and is finished by itself.
	 */
	heldForLater?: boolean;
	/**
	 * The notes the student typed during this recording, in the order they were typed. Their words
	 * are on no recording, so each is written here the moment it is typed, before the note is: after
	 * a crash those that did not reach the note are put into it (see `recoverInterrupted`).
	 */
	typed?: TypedNote[];
}

/**
 * How long a recording that is being saved on unload is left alone. Updating the plugin unloads
 * and loads it within a second, and the old instance is still writing when the new one looks.
 */
export const CLOSING_GRACE_MS = 30_000;

/** One slot that survives a crash (the vault's local storage in the plugin). */
export interface RecordingJournal {
	read(): OpenRecording | null;
	write(entry: OpenRecording | null): void;
}

/** A journal entry read back from storage, or null when it is not one. */
export function parseOpenRecording(raw: unknown): OpenRecording | null {
	if (typeof raw !== "object" || raw === null) return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.notePath !== "string" || !r.notePath || typeof r.audioPath !== "string") return null;
	const typed = parseTypedNotes(r.typed);
	return {
		audioPath: r.audioPath,
		notePath: r.notePath,
		...(typeof r.parentHeading === "string" && r.parentHeading ? { parentHeading: r.parentHeading } : {}),
		course: typeof r.course === "string" ? r.course : "",
		date: typeof r.date === "string" ? r.date : "",
		transcribedSec: typeof r.transcribedSec === "number" && Number.isFinite(r.transcribedSec) && r.transcribedSec > 0 ? r.transcribedSec : 0,
		...(typeof r.closingAt === "number" && Number.isFinite(r.closingAt) ? { closingAt: r.closingAt } : {}),
		...(r.lastWrite === true ? { lastWrite: true } : {}),
		...(typeof r.run === "string" && r.run ? { run: r.run } : {}),
		...(r.heldForLater === true ? { heldForLater: true } : {}),
		...(typed.length > 0 ? { typed } : {}),
	};
}

/** The typed notes of a stored journal entry: only those with a time and words, the words as `cleanTypedNote` leaves them. */
function parseTypedNotes(raw: unknown): TypedNote[] {
	if (!Array.isArray(raw)) return [];
	const out: TypedNote[] = [];
	for (const item of raw as unknown[]) {
		if (typeof item !== "object" || item === null) continue;
		const n = item as Record<string, unknown>;
		const text = typeof n.text === "string" ? cleanTypedNote(n.text) : "";
		if (text && typeof n.at === "number" && Number.isFinite(n.at) && n.at >= 0) out.push({ at: n.at, text });
	}
	return out;
}

/** Whether both are the entry of one recording. */
export function sameRecording(a: OpenRecording, b: OpenRecording): boolean {
	return a.run === b.run && (a.run !== undefined || (a.audioPath === b.audioPath && a.notePath === b.notePath));
}

// -------------------------------------------------------------------- recovery

export interface RecoveryIO {
	/** Size of a vault file in bytes; null when it does not exist. */
	fileSize(path: string): Promise<number | null>;
	/** The note's section body; null when the note (or the section) is missing. */
	readSection(target: { path: string; parentHeading?: string }, heading: string): Promise<string | null>;
	writeSection(target: { path: string; parentHeading?: string }, heading: string, body: string): Promise<void>;
	/** Whether the note is there, also when it has no such section (or nothing at all) any more. */
	noteExists?(path: string): boolean;
	/** Removes an audio file that holds nothing. */
	removeFile(path: string): Promise<void>;
	/**
	 * True while the journal entry is that of a recording this plugin is making right now: it is
	 * open, not cut off, and must not be touched (a look that was put off for `CLOSING_GRACE_MS`
	 * can come after the next recording has been started).
	 */
	recordingNow?(): boolean;
}

export interface RecoveryResult {
	entry: OpenRecording;
	/** The audio file is there and holds something. */
	audioKept: boolean;
	audioBytes: number;
	/** The note was found. */
	noteFound: boolean;
	/** The note had transcript paragraphs of this or an earlier recording. */
	hasTranscript: boolean;
	/** The embed of the audio file was missing from the transcript and has been added. */
	embedAdded: boolean;
	/** A "not transcribed from here" line was added for the audio after the last written transcript. */
	gapAdded: boolean;
	/** How many typed notes were in the journal but not in the note, and have been put into it (left out: none). */
	typedRestored?: number;
	/** The typed notes of the journal when the note was not found: they could be put nowhere, and the notice says them. */
	typedLost?: TypedNote[];
	/** The note is there and could not be written (see `recoveryNotice`). */
	noteHeld?: boolean;
}

/**
 * What a transcript ends with while it is written, and nothing else in italics: a line of the student's
 * may begin with the same word. Also with stars, as a plugin that tidies notes writes `_so_`.
 */
const RECORDING_PLACEHOLDER = /^([_*])(?:Recording|Transcribing)(?:…|\.\.\.)(?: \(written up to ([\d:]+)\))?\1\s*/;

/**
 * The last line of a transcript that is still being written. The note says itself how far it goes, and
 * that counts after a crash: the journal can be older than the note, or newer (another computer's
 * version of the note came back).
 */
export function untilLine(sec: number, live: boolean): string {
	return `_${live ? "Recording" : "Transcribing"}… (written up to ${formatTimestamp(sec)})_`;
}

/** The file that a line shows, and nothing else, whatever folder or width its link has. */
function embeddedFile(line: string): string | null {
	const link = /^!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(line.trim())?.[1];
	return link?.trim().split("/").pop() ?? null;
}

/** Where a recording begins in the transcript. A picture or a PDF that the student put there is part of what stands above it. */
function isRecordingLine(line: string): boolean {
	return isRecordingName(embeddedFile(line) ?? "");
}

/** Up to where the note says that it is written; null when no line says it. */
function saidUntil(lines: readonly string[]): number | null {
	for (const line of [...lines].reverse()) {
		const until = parseTimestamp(RECORDING_PLACEHOLDER.exec(line.trim())?.[2] ?? "");
		if (until !== null) return until;
	}
	return null;
}

/**
 * The same without such a line (the student deleted it), from what stands below the recording's embed:
 * what the journal says, or the last thing written when that is later. A paragraph may stand there
 * twice then, but nothing is missing.
 */
function writtenUpTo(part: readonly string[], journalSec: number): number {
	const heard = parseTranscript(part.join("\n")).filter((p) => p.mark === undefined);
	return Math.max(journalSec, ...heard.map((p) => (p.gap && Number.isFinite(p.gap.end) ? p.gap.end : p.start)));
}

const isPlaceholder = (line: string): boolean => RECORDING_PLACEHOLDER.test(line.trim());

/** Without the line that says that it is being written; what the student typed behind it stays. */
function withoutPlaceholder(lines: readonly string[]): string[] {
	return lines.flatMap((l) => (isPlaceholder(l) ? [l.trim().replace(RECORDING_PLACEHOLDER, "")].filter(Boolean) : [l]));
}

/**
 * Of recordings that will not be written on: their ends are on their own files, and marked as missing.
 * `noAudio`: of the last one no audio is kept. A line for its end would be filled from the recording above it.
 */
function placeholdersAsGaps(lines: readonly string[], noAudio = false): string[] {
	const bare = noAudio ? lines.map(isPlaceholder).lastIndexOf(true) : -1;
	return lines.flatMap((l, i) => {
		if (!isPlaceholder(l) || i === bare) return withoutPlaceholder([l]);
		return [...withoutPlaceholder([l]).flatMap((own) => [own, ""]), gapLine({ start: saidUntil([l]) ?? 0, end: Infinity })];
	});
}

/**
 * The transcript that the next recording is put below. When a recording in it was cut off, and its note
 * could not be written until now, the line that says how far it goes is all that is known of its end.
 * `noAudio`: no audio of it was kept.
 */
export function endsMarked(section: string, noAudio = false): string {
	const lines = section.split("\n");
	const first = lines.findIndex(isRecordingLine);
	return first < 0 ? section : [...lines.slice(0, first), ...placeholdersAsGaps(lines.slice(first), noAudio)].join("\n");
}

/**
 * Finishes a recording that was cut off (Obsidian quit or crashed, the power went): the audio file
 * was written as it was recorded, so it is simply there; the note gets its embed if it does not
 * have it, and a line that says from where on nothing was transcribed. Returns null when no
 * recording was open, and "closing" when one is being saved by an unload right now (look again
 * after `CLOSING_GRACE_MS`). Otherwise the journal entry is cleared, so this runs once. When the note
 * cannot be read or written now (another program holds it, the disk is full) this throws, and the
 * entry stays for the next look.
 * An entry that belongs to a recording running right now (`io.recordingNow`) is left alone.
 * `force` is for the moment a new recording is about to take the journal's one slot: whatever is
 * in it is finished now, grace period or not, because afterwards nothing would know of it.
 */
export async function recoverInterrupted(journal: RecordingJournal, io: RecoveryIO, now = Date.now(), opts: { force?: boolean } = {}): Promise<RecoveryResult | "closing" | null> {
	const entry = journal.read();
	if (!entry) return null;
	if (!opts.force) {
		if (io.recordingNow?.()) return null;
		if (entry.closingAt !== undefined && now >= entry.closingAt && now - entry.closingAt < CLOSING_GRACE_MS) return "closing";
	}
	/** Not the entry of a recording that was begun while the note was written. */
	const forget = (): void => {
		const there = journal.read();
		if (there && sameRecording(there, entry)) journal.write(null);
	};
	const target = { path: entry.notePath, ...(entry.parentHeading ? { parentHeading: entry.parentHeading } : {}) };
	const result: RecoveryResult = { entry, audioKept: false, audioBytes: 0, noteFound: false, hasTranscript: false, embedAdded: false, gapAdded: false };
	const size = entry.audioPath ? await io.fileSize(entry.audioPath) : null;
	result.audioKept = size !== null && size > 0;
	result.audioBytes = size ?? 0;
	if (entry.audioPath && size === 0) await io.removeFile(entry.audioPath).catch(() => undefined);

	// A note without the section, or one that a write that was cut off has emptied, gets it again: the audio is there.
	const section = (await io.readSection(target, SECTION_TRANSCRIPT)) ?? (result.audioKept && io.noteExists?.(entry.notePath) ? "" : null);
	if (section === null) {
		if (entry.typed?.length) result.typedLost = entry.typed;
		forget();
		return result;
	}
	result.noteFound = true;
	const name = entry.audioPath.split("/").pop() ?? entry.audioPath;
	const embed = `![[${name}]]`;
	const written = section.split("\n");
	const embedAt = name ? written.findIndex((l) => embeddedFile(l) === name) : -1;
	// This recording's part: up to the next one, which another computer may have added since. A note that
	// lost the embed lost what stood below it: an older version of the note came back.
	const next = embedAt < 0 ? -1 : written.findIndex((l, i) => i > embedAt && isRecordingLine(l));
	const end = next < 0 ? written.length : next;
	// Another recording can be cut off, too: a second one was begun right after this one, and only this one was
	// remembered; or a version of the note came back from when the first one was running.
	const above = written.slice(0, embedAt < 0 ? end : embedAt);
	const afterAnother = above.some(isRecordingLine);
	const head = afterAnother ? placeholdersAsGaps(above, !entry.audioPath) : withoutPlaceholder(above);
	const part = embedAt < 0 ? [] : withoutPlaceholder(written.slice(embedAt, end));
	const later = placeholdersAsGaps(written.slice(end));
	const placeholders = written.slice(Math.max(0, embedAt), end);
	// The last write was made, so what the journal knows of the one before it does not count.
	const complete = entry.lastWrite === true && embedAt >= 0 && !placeholders.some(isPlaceholder) && part.slice(1).some((l) => l.trim());
	// A note the student typed is not transcript: "with the transcript written so far" is said of what was heard.
	result.hasTranscript = parseTranscript([...head, ...part, ...later].join("\n")).some((p) => !p.gap && p.mark !== "note");
	/**
	 * Typed notes the journal holds and the note does not (typed after the note was last written,
	 * or the write failed) go at the end of what is written, in front of the "not transcribed"
	 * line: they are the last things that happened. Looked for from this recording's embed on,
	 * because an earlier recording in the same note can hold the same words at the same time.
	 */
	const putBackTyped = (): void => {
		const have = new Map<string, number>();
		for (const l of part.length > 0 ? part : head) {
			const t = l.trim();
			if (typedNoteOfLine(t)) have.set(t, (have.get(t) ?? 0) + 1);
		}
		for (const note of [...(entry.typed ?? [])].sort((a, b) => a.at - b.at)) {
			const line = markLine({ at: note.at, kind: "note", text: note.text });
			const left = have.get(line) ?? 0;
			if (left > 0) {
				have.set(line, left - 1);
				continue;
			}
			part.push("", line);
			result.typedRestored = (result.typedRestored ?? 0) + 1;
		}
	};
	if (result.audioKept) {
		const from = (embedAt < 0 && afterAnother ? 0 : saidUntil(placeholders)) ?? (embedAt < 0 ? 0 : writtenUpTo(part, entry.transcribedSec));
		if (embedAt < 0) {
			part.push("", embed);
			result.embedAdded = true;
		}
		putBackTyped();
		// Everything after the last written transcript is on the recording but not in the note.
		if (!complete && !part.some((l) => gapOfLine(l)?.end === Infinity)) {
			part.push("", gapLine({ start: from, end: Infinity }));
			result.gapAdded = true;
		}
	} else {
		// The embed of a file that holds nothing (or is gone) would only show a broken player.
		if (embedAt >= 0) part.shift();
		putBackTyped();
	}
	const body = [...head, ...part, ...(later.length > 0 ? ["", ...later] : [])].join("\n").replace(/\n{3,}/g, "\n\n").trim();
	if (body !== section.trim()) await io.writeSection(target, SECTION_TRANSCRIPT, body || "_Nothing was transcribed._");
	forget();
	return result;
}

/** The one notice shown after `recoverInterrupted`; "" when there is nothing worth saying. */
export function recoveryNotice(r: RecoveryResult, retryCommand: string, finishedLater = false, batteryWaits = true): string {
	const what = r.entry.course ? `The recording of ${r.entry.course}${r.entry.date ? ` (${r.entry.date})` : ""}` : "A recording";
	// `finishedLater`: the lecture was put on the waiting list, so there is nothing to run by hand.
	// `batteryWaits` false: no battery rule applies here (Whisper had not started), so none is named.
	if (r.audioKept && r.noteFound && finishedLater) {
		return `${what} was cut off before it was stopped. Its audio was saved as it was recorded and is in the note${r.hasTranscript ? " with the transcript written so far" : ""}. The rest of the transcript will be written from it by itself${batteryWaits ? " when the battery allows it" : ""}.`;
	}
	if (r.audioKept && r.noteFound) {
		return `${what} was cut off before it was stopped. Its audio was saved as it was recorded and is in the note${r.hasTranscript ? " with the transcript written so far" : ""}. To transcribe the rest, open the note and run “${retryCommand}”.`;
	}
	// The note is gone, and with it the place for what the student typed: said here, because the words are nowhere else.
	const lost = r.typedLost?.length ? ` The notes you typed during it: ${r.typedLost.map((n) => `[${formatTimestamp(n.at)}] ${n.text}`).join("; ")}.` : "";
	const note = `the note ${r.entry.notePath} ${r.noteHeld ? "could not be written" : "was not found"}`;
	if (r.audioKept) return `${what} was cut off before it was stopped. Its audio is in ${r.entry.audioPath}; ${note}.${lost}`;
	if (r.noteFound && r.hasTranscript) return `${what} was cut off before it was stopped. The transcript written so far is in the note; no audio was saved.`;
	if (lost || r.noteHeld) return `${what} was cut off before it was stopped; ${note}.${lost}`;
	return "";
}
