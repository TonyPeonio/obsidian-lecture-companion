// One lecture: microphone → chunker → whisper pipeline → note, then an optional summary.
// Owned by the plugin so the sidebar view can close and reopen without losing the session.

import { LcNotice as Notice, logError } from "./report-modal";
import { Chunker } from "./core/audio/chunker";
import { TranscriptionPipeline, type PipelineProgress, type TranscriptSegment } from "./core/audio/pipeline";
import { generateFlashcards, renderFlashcards, SECTION_FLASHCARDS, type FlashcardInput } from "./core/flashcards";
import { extractTodos, safeFileName, sectionBody, SECTION_MY_NOTES, SECTION_SLIDES, SECTION_SUMMARY, SECTION_TRANSCRIPT, toISODate, transcriptToMarkdown } from "./core/notes";
import { buildCatchUpMessages } from "./core/catchup";
import { AudioCopyWriter } from "./core/recording";
import { gapOfLine, recentText, renderTranscript, SLIDE_LINK_TAIL, type MarkKind, type TranscriptGap, type TranscriptMark } from "./core/transcript";
import { requestPrompt } from "./core/vocab";
import { progressLabel, summarizeLectureDetailed, tooShortToSummarize } from "./core/summarize";
import { transcribeWav } from "./core/whisper/client";
import type LectureCompanionPlugin from "./main";
import { explainCaptureError, parseAudioSource } from "./core/audio/sources";
import { desktopPlatform, MicRecorder, TARGET_RATE, type LectureRecorder } from "./recorder";
import type { NoteTarget } from "./vault";

export type SessionStatus = "idle" | "starting" | "recording" | "paused" | "transcribing" | "finishing" | "matching" | "summarizing" | "done" | "error";

const EMPTY_PROGRESS: PipelineProgress = { recordedSec: 0, transcribedSec: 0, queued: 0, busy: false };

/**
 * At Stop, a file that cannot be appended to is tried this often, this far apart (2.25 s in all):
 * long enough for a sync client or a virus scanner to let go of it, short enough not to be felt.
 */
const AUDIO_CLOSE_TRIES = 10;
const AUDIO_CLOSE_PAUSE_MS = 250;

export class LectureSession {
	status: SessionStatus = "idle";
	course = "";
	date = "";
	target?: NoteTarget;
	level = 0;
	error?: string;
	summary = "";
	/** While a long lecture is summarized in parts: "Reading part 2 of 3 (48:12 to 1:36:02)"; "" otherwise. */
	summaryProgress = "";
	audioPath?: string;
	readonly segments: TranscriptSegment[] = [];
	/** ⭐/❓ marks set during this recording (seconds on the recording timeline). */
	readonly marks: TranscriptMark[] = [];
	/** Stretches with speech that were not transcribed (a request failed, or the plugin was unloaded first). */
	readonly gaps: TranscriptGap[] = [];
	/** Course vocabulary put in front of every whisper prompt (see core/vocab). */
	vocab: string[] = [];

	/** Why the last recording stopped on its own, if it did. */
	autoStopReason?: string;

	/** Appends the audio copy to its file while the recording runs. */
	private writer?: AudioCopyWriter;
	/** The journal's entry is this session's own: written at Start and not cleared yet. */
	private journalOpen = false;
	private chunker?: Chunker;
	private pipeline?: TranscriptionPipeline;
	private flushTimer?: number;
	private levelTimer?: number;
	private watchdogTimer?: number;
	private levelDirty = false;
	/** Transcript already in the note from an earlier recording of the same lecture. */
	private priorTranscript = "";
	private lastTick = 0;
	private lastSpeechAt = 0;
	private stopping = false;
	/** The plugin has been unloaded: what is running is brought to an end, and nothing new is started. */
	private disposed = false;
	private summaryAbort?: AbortController;
	private listeners = new Set<() => void>();
	private segmentListeners = new Set<(segments: TranscriptSegment[]) => void>();
	private summaryListeners = new Set<(delta: string) => void>();

	constructor(
		private plugin: LectureCompanionPlugin,
		private recorder: LectureRecorder = new MicRecorder(),
	) {}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	onSegments(fn: (segments: TranscriptSegment[]) => void): () => void {
		this.segmentListeners.add(fn);
		return () => this.segmentListeners.delete(fn);
	}

	onSummaryDelta(fn: (delta: string) => void): () => void {
		this.summaryListeners.add(fn);
		return () => this.summaryListeners.delete(fn);
	}

	get progress(): PipelineProgress {
		return this.pipeline?.progress ?? EMPTY_PROGRESS;
	}

	get lagSec(): number {
		return this.pipeline?.lagSec ?? 0;
	}

	get recordedSec(): number {
		return this.chunker?.recordedSec ?? 0;
	}

	get isLive(): boolean {
		return this.status === "recording" || this.status === "paused" || this.status === "starting" || this.status === "transcribing" || this.status === "finishing" || this.status === "matching";
	}

	get isBusy(): boolean {
		return this.isLive || this.status === "summarizing";
	}

	/**
	 * True from Start until this recording has been closed (audio closed, transcript written): the
	 * journal entry is then this recording's, which is open, and not that of one that was cut off.
	 */
	get ownsJournal(): boolean {
		return this.journalOpen;
	}

	/** Clears a finished or failed session so a new one can start. */
	reset(): void {
		if (this.isBusy) return;
		this.status = "idle";
		this.course = "";
		this.date = "";
		this.target = undefined;
		this.error = undefined;
		this.summary = "";
		this.audioPath = undefined;
		this.autoStopReason = undefined;
		this.priorTranscript = "";
		this.segments.length = 0;
		this.marks.length = 0;
		this.gaps.length = 0;
		this.writer = undefined;
		this.vocab = [];
		this.chunker = undefined;
		this.pipeline = undefined;
		this.emit();
	}

	async start(course: string, date = toISODate()): Promise<void> {
		if (this.isBusy) throw new Error("A session is already running");
		const name = course.trim();
		if (!name) throw new Error("Choose a course first");
		this.reset();
		this.course = name;
		this.date = date;
		this.status = "starting";
		this.error = undefined;
		this.emit();
		try {
			await this.plugin.startServer();
			await this.plugin.learnCourseAlias(name);
			this.target = await this.plugin.ensureLectureNote(name, date);
			// The journal has one slot. An entry that is still in it is a recording whose saving on
			// unload never finished (Obsidian was quit and started again within the grace period):
			// it is finished now, because this recording's entry is about to take its place. Before
			// the note is read: the cut-off recording is often in this very note.
			this.journalOpen = false;
			await this.plugin.recoverInterruptedRecording(true);
			// A second recording of the same lecture appends instead of wiping the first.
			this.priorTranscript = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_TRANSCRIPT)) ?? "", true);
			const settings = this.plugin.settings;
			this.vocab = await this.plugin.courseVocabulary(name, this.target).catch(() => []);
			this.pipeline = this.makePipeline();
			this.chunker = new Chunker({
				sampleRate: TARGET_RATE,
				maxChunkSec: Math.max(5, settings.chunkSeconds),
				silenceCutMs: Math.max(200, settings.silenceCutMs),
			});
			// The audio copy goes to its file while the lecture runs, under its final name, and the
			// journal says a recording is open: a crash leaves the file and the note as they are.
			const format = settings.keepAudio ? this.recorder.audioFormat() : null;
			if (format) await this.openAudioCopy(format.extension);
			this.writeJournal();
			await this.recorder.start({ source: parseAudioSource(settings.audioSource), deviceId: settings.inputDeviceId, keepAudio: format !== null, platform: desktopPlatform() }, {
				onAudio: (slice) => this.writer?.push(slice.arrayBuffer()),
				onFrame: (pcm) => {
					const chunker = this.chunker;
					const pipeline = this.pipeline;
					if (!chunker || !pipeline) return;
					for (const chunk of chunker.push(pcm)) {
						// A quiet voice never reaches the level below, and the recording must not be stopped for silence over it.
						if (!chunk.silent && this.status === "recording") this.lastSpeechAt = Date.now();
						pipeline.enqueue(chunk);
					}
					pipeline.setRecorded(chunker.recordedSec);
				},
				onLevel: (level) => {
					this.level = level;
					this.levelDirty = true;
					if (level >= 0.01 && this.status === "recording") this.lastSpeechAt = Date.now();
				},
				onLost: (reason) => void this.autoStop(reason),
			});
			this.status = "recording";
			this.emit();
			this.levelTimer = window.setInterval(() => {
				if (this.levelDirty) {
					this.levelDirty = false;
					this.emit();
				}
			}, 100);
			this.flushTimer = window.setInterval(() => void this.flushPartial(), 60_000);
			this.lastTick = Date.now();
			this.lastSpeechAt = Date.now();
			this.watchdogTimer = window.setInterval(() => this.watchdog(), 5_000);
			// The recording is embedded in the note from the first second, not from the first transcript.
			if (this.audioPath) await this.writeTranscript().catch(() => undefined);
		} catch (err) {
			await this.recorder.stop().catch(() => undefined);
			await this.discardAudioCopy();
			this.clearTimers();
			this.status = "error";
			this.error = explainCaptureError(err, parseAudioSource(this.plugin.settings.audioSource), desktopPlatform());
			this.emit();
			throw new Error(this.error);
		}
	}

	pause(): void {
		if (this.status !== "recording") return;
		this.recorder.pause();
		this.status = "paused";
		this.emit();
	}

	resume(): void {
		if (this.status !== "paused") return;
		this.recorder.resume();
		this.status = "recording";
		this.emit();
	}

	/** Puts a ⭐ Important / ❓ Confusing mark in the transcript at the current recording time. */
	mark(kind: MarkKind): TranscriptMark | null {
		if (this.status !== "recording" && this.status !== "paused") return null;
		const mark: TranscriptMark = { at: this.recordedSec, kind };
		this.marks.push(mark);
		this.emit();
		return mark;
	}

	/** "Catch me up": the last `minutes` of the live transcript, summarized by the model. Not written to the note. */
	async catchUp(minutes: number, onDelta?: (delta: string) => void, signal?: AbortSignal): Promise<string> {
		const text = recentText(this.segments, Math.max(this.recordedSec, this.progress.transcribedSec), minutes);
		if (text.length < 40) throw new Error(`Not enough has been transcribed in the last ${minutes} min yet.`);
		const settings = this.plugin.settings;
		const out = await this.plugin.llm().chat({
			model: this.plugin.chatModel(),
			messages: buildCatchUpMessages(this.course, minutes, text),
			options: { num_ctx: Math.min(settings.numCtx, 8192), temperature: 0.2 },
			keep_alive: "10m",
			think: false,
			signal,
			onDelta,
		});
		return out.replace(/<think>[\s\S]*?<\/think>\s*/g, "").trim();
	}

	/**
	 * Safety net for forgotten recordings: the laptop went to sleep (wall clock jumped), the
	 * recording hit the maximum length, or nobody has spoken for a long time.
	 */
	private watchdog(): void {
		const now = Date.now();
		const gap = now - this.lastTick;
		this.lastTick = now;
		if (this.status !== "recording" && this.status !== "paused") return;
		if (gap > 30_000) {
			void this.autoStop(`the computer was asleep for ${Math.round(gap / 60_000)} min`);
			return;
		}
		const s = this.plugin.settings;
		if (s.maxRecordingMinutes > 0 && this.recordedSec >= s.maxRecordingMinutes * 60) {
			void this.autoStop(`the ${s.maxRecordingMinutes}-minute maximum was reached`);
			return;
		}
		if (s.autoStopSilenceMinutes > 0 && this.status === "recording" && now - this.lastSpeechAt > s.autoStopSilenceMinutes * 60_000) {
			void this.autoStop(`no speech for ${s.autoStopSilenceMinutes} min`);
		}
	}

	private async autoStop(reason: string): Promise<void> {
		if (this.stopping || (this.status !== "recording" && this.status !== "paused")) return;
		this.autoStopReason = reason;
		new Notice(`Lecture Companion stopped recording: ${reason}. Writing the note…`, 10_000);
		try {
			const target = await this.stop();
			if (target) new Notice(`Lecture note written: ${target.path}`);
		} catch (err) {
			new Notice(`Auto-stop failed: ${(err as Error).message}`, 10_000);
		}
	}

	/** Stops recording, waits for the transcript to catch up, writes the note, optionally summarizes. */
	async stop(): Promise<NoteTarget | undefined> {
		if (this.status !== "recording" && this.status !== "paused") return this.target;
		this.stopping = true;
		this.status = "finishing";
		this.clearTimers();
		this.emit();
		try {
			await this.recorder.stop();
			// The audio first: it cannot be made again, the transcript can. There is time here to wait
			// for a file that is held for a moment (on unload there is not).
			await this.closeAudioCopy(true);
			const last = this.chunker?.flush();
			if (last && this.pipeline) this.pipeline.enqueue(last);
			await this.pipeline?.drain();
			await this.finish();
		} catch (err) {
			this.status = "error";
			this.error = (err as Error).message;
			this.emit();
			throw err;
		} finally {
			this.stopping = false;
		}
		return this.target;
	}

	/** Transcription pipeline shared by live recording and file transcription. */
	private makePipeline(): TranscriptionPipeline {
	const settings = this.plugin.settings;
	return new TranscriptionPipeline(
			async (wav, request) => {
				const baseUrl = await this.plugin.server.ensureRunning();
				const result = await transcribeWav(this.plugin.http, baseUrl, wav, {
					// `plain`: the first answer looped or repeated the prompt, so this request carries none.
					prompt: requestPrompt(settings.whisperVocabulary ? this.vocab : [], request),
					language: settings.language === "auto" ? undefined : settings.language,
				});
				this.plugin.server.touch();
				return result;
			},
			{
				onSegments: (segs) => {
					this.segments.push(...segs);
					for (const l of this.segmentListeners) l(segs);
				},
				onProgress: () => this.emit(),
				onError: (err) => {
					this.error = `A chunk could not be transcribed: ${err.message}`;
					logError(this.error);
					this.emit();
				},
				// The transcript says where text is missing; the saved audio can be transcribed again there.
				onGap: (gap) => {
					this.gaps.push(gap);
				},
			},
			{ sampleRate: TARGET_RATE },
		);
	}

	/** Writes the transcript, matches slides and (optionally) summarizes; ends in "done". */
	private async finish(): Promise<void> {
		await this.writeTranscript();
		// Audio closed, transcript written: the recording is no longer open.
		this.closeJournal();
		this.level = 0;
		// Unloaded while the last chunks were being transcribed: the note is saved, and that is the
		// end. Slide matching and the summary would be requests to a model made by a plugin that is
		// no longer there (and would write into the note after the user turned the plugin off).
		if (this.disposed) {
			this.status = "done";
			this.emit();
			return;
		}
		if (this.segments.length > 0 && this.target) {
			this.status = "matching";
			this.emit();
			try {
				await this.plugin.matchSlidesForSession(this.course, this.date, this.target, transcriptToMarkdown(this.segments));
			} catch (err) {
				new Notice(`Slide matching failed: ${(err as Error).message}`, 8000);
			}
			// Unloaded while the slides were being matched: the transcript is not linked to them either,
			// because that writes into the note again.
			if (this.plugin.settings.alignSlides && !this.disposed) {
				await this.plugin.alignSlidesInNote(this.target, false).catch((err: Error) => new Notice(`Linking transcript to slides failed: ${err.message}`, 8000));
			}
		}
		// Not when the plugin was unloaded while the slides were being matched.
		if (this.plugin.settings.summarizeOnStop && this.segments.length > 0 && !this.disposed) {
			await this.summarize();
		}
		this.status = "done";
		this.emit();
	}

	/**
	 * Transcribes an existing recording (already decoded to 16 kHz mono PCM) through the same
	 * chunker and pipeline as the microphone, then finishes the note like a live session.
	 */
	async transcribeAudio(course: string, date: string, pcm: Float32Array, original?: { name: string; bytes: ArrayBuffer }): Promise<NoteTarget | undefined> {
		if (this.isBusy) throw new Error("A session is already running");
		const name = course.trim();
		if (!name) throw new Error("Choose a course first");
		this.reset();
		this.course = name;
		this.date = date;
		this.status = "starting";
		this.emit();
		try {
			await this.plugin.startServer();
			await this.plugin.learnCourseAlias(name);
			this.target = await this.plugin.ensureLectureNote(name, date);
			this.priorTranscript = cleanTranscript((await this.plugin.vault.readSection(this.target, SECTION_TRANSCRIPT)) ?? "", true);
			const settings = this.plugin.settings;
			this.vocab = await this.plugin.courseVocabulary(name, this.target).catch(() => []);
			this.pipeline = this.makePipeline();
			this.chunker = new Chunker({ sampleRate: TARGET_RATE, maxChunkSec: Math.max(5, settings.chunkSeconds), silenceCutMs: Math.max(200, settings.silenceCutMs) });
			this.status = "transcribing";
			this.emit();
			// Feed in 100 ms frames so chunk boundaries fall at pauses, exactly like the mic path.
			const frame = TARGET_RATE / 10;
			for (let i = 0; i < pcm.length; i += frame) {
				for (const chunk of this.chunker.push(pcm.subarray(i, Math.min(pcm.length, i + frame)))) this.pipeline.enqueue(chunk);
			}
			const last = this.chunker.flush();
			if (last) this.pipeline.enqueue(last);
			this.pipeline.setRecorded(this.chunker.recordedSec);
			this.flushTimer = window.setInterval(() => void this.flushPartial(), 60_000);
			await this.pipeline.drain();
			this.clearTimers();
			if (original && this.target) {
				const ext = original.name.split(".").pop()?.toLowerCase() || "audio";
				const stem = original.name.replace(/\.[^.]+$/, "");
				const path = await this.plugin.vault.attachmentPath(`${safeFileName(stem)}.${ext}`, this.target.path);
				await this.plugin.vault.createBinary(path, original.bytes);
				this.audioPath = path;
			}
			await this.finish();
		} catch (err) {
			this.clearTimers();
			this.status = "error";
			this.error = (err as Error).message;
			this.emit();
			throw err;
		}
		return this.target;
	}

	/** Summarizes the current session's transcript (or the target note's sections) into the Summary section. */
	async summarize(target: NoteTarget | undefined = this.target, meta?: { course: string; date: string }): Promise<string> {
		if (!target) throw new Error("No lecture note to summarize");
		if (this.disposed) throw new Error("Lecture Companion was unloaded; no summary is started.");
		// `stop()` calls this while "finishing"; only an active capture must be stopped first.
		if (this.status === "recording" || this.status === "paused" || this.status === "starting") throw new Error("Stop the recording first");
		this.status = "summarizing";
		this.summary = "";
		this.error = undefined;
		this.emit();
		this.summaryAbort = new AbortController();
		try {
			// Prefer the note (it holds earlier recordings too); fall back to the live segments,
			// then to the student's own notes (imported lectures that were never recorded).
			const fromNote = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_TRANSCRIPT)) ?? "", false);
			let transcript = fromNote || (this.segments.length > 0 ? transcriptToMarkdown(this.segments) : "");
			let source: "transcript" | "notes" = "transcript";
			if (!transcript.trim()) {
				transcript = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_MY_NOTES)) ?? "", false);
				source = "notes";
			}
			const slideText = cleanTranscript((await this.plugin.vault.readSection(target, SECTION_SLIDES)) ?? "", false);
			if (!transcript.trim()) {
				throw new Error("Nothing to summarize: the Transcript and My notes sections are empty. Record the lecture or paste your notes under My notes first.");
			}
			// A few seconds of speech next to pages of slide text would become a summary of the slides.
			const tooShort = source === "transcript" ? tooShortToSummarize(transcript) : null;
			if (tooShort) {
				new Notice(tooShort, 8000);
				this.status = "done";
				this.emit();
				return "";
			}
			const settings = this.plugin.settings;
			// The live session's course, else whatever the note itself says (the command runs on any open note).
			const series = meta?.course ?? (target === this.target && this.course ? this.course : await this.plugin.seriesOfNote(target.path));
			const kind = this.plugin.noteKind(series);
			const date = meta?.date ?? (target === this.target && this.date ? this.date : (/(\d{4}-\d{2}-\d{2})/.exec(target.parentHeading ?? target.path)?.[1] ?? toISODate()));
			const result = await summarizeLectureDetailed(
				this.plugin.llm(),
				{
					model: this.plugin.chatModel(),
					numCtx: settings.numCtx,
					temperature: 0.2,
					think: settings.thinking === "auto" ? undefined : settings.thinking === "on",
				},
				{
					course: series,
					date,
					transcript,
					source,
					kind,
					slideText: slideText || undefined,
					extraInstructions: settings.summaryInstructions,
					language: settings.summaryLanguage,
				},
				(delta) => {
					this.summary += delta;
					for (const l of this.summaryListeners) l(delta);
				},
				this.summaryAbort.signal,
				// A lecture too long for one call is read in parts; the panel says which one.
				(progress) => {
					this.summaryProgress = progressLabel(progress);
					this.emit();
				},
			);
			const text = result.text;
			this.summaryProgress = "";
			this.summary = text;
			if (text && result.omissions.length > 0) new Notice("Part of the material, or the timestamps of a stretch, are not in the summary; the end of the summary says what is missing and why.", 10000);
			await this.plugin.vault.writeSection(target, SECTION_SUMMARY, text || "_The model returned an empty summary._", "replace");
			// The course note lists each day with a one-sentence summary next to its link.
			const noteDate = /(\d{4}-\d{2}-\d{2})\.md$/.exec(target.path)?.[1];
			if (text && !target.parentHeading && noteDate) {
				await this.plugin.ensureCourseLink(series, noteDate, target.path, text).catch((err: Error) => new Notice(`Could not update the course note: ${err.message}`, 6000));
			}
			// A meeting's action items also go to the series note's TODO list (already-listed ones are skipped).
			if (kind === "meeting" && text) {
				const items = extractTodos(sectionBody(text, "Action items") ?? "").todos;
				const added = await this.plugin.addCourseTodos(series, items);
				if (added > 0) new Notice(`${added} action item${added === 1 ? "" : "s"} added to the ${series} TODO list.`, 6000);
			}
			// Opt-in: answer the review questions from the transcript and write them as Spaced Repetition cards.
			if (settings.flashcards && kind === "lecture" && text) {
				await this.writeFlashcards(target, { course: series, date, summary: text, transcript, slideText: slideText || undefined }, this.plugin.chatModel(), settings.numCtx, this.summaryAbort.signal);
			}
			this.status = "done";
			this.emit();
			return text;
		} catch (err) {
			const aborted = err instanceof Error && err.name === "AbortError";
			this.status = aborted ? "done" : "error";
			if (!aborted) {
				this.error = `Summary failed: ${(err as Error).message}`;
				logError(this.error);
			}
			this.emit();
			throw err;
		} finally {
			this.summaryAbort = undefined;
			this.summaryProgress = "";
		}
	}

	cancelSummary(): void {
		this.summaryAbort?.abort();
	}

	/**
	 * Answers the summary's review questions from the transcript and replaces the `## Flashcards`
	 * section (never duplicated on a re-run). A failure here is reported but does not fail the summary.
	 */
	private async writeFlashcards(target: NoteTarget, input: FlashcardInput, model: string, numCtx: number, signal: AbortSignal): Promise<void> {
		try {
			const cards = await generateFlashcards(this.plugin.llm(), { model, numCtx, temperature: 0.2, think: false }, input, signal);
			if (cards.length === 0) {
				new Notice("No flashcards: the model could not answer the review questions from the transcript.", 6000);
				return;
			}
			await this.plugin.vault.writeSection(target, SECTION_FLASHCARDS, renderFlashcards(cards), "replace");
			new Notice(`${cards.length} flashcard${cards.length === 1 ? "" : "s"} written.`, 4000);
		} catch (err) {
			if (err instanceof Error && err.name === "AbortError") return;
			new Notice(`Flashcards failed: ${(err as Error).message}`, 8000);
		}
	}

	/**
	 * Called by the plugin on unload. A recording that is running is stopped and saved, not thrown
	 * away: the last slice of audio goes to the file, and the transcript is written with a line for
	 * every chunk that was still waiting for Whisper (there is no time to wait for it; the server is
	 * being stopped too). Disabling the plugin lets all of this finish. When Obsidian itself quits
	 * it may not, and then the next start finds the journal entry and finishes the job.
	 */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.clearTimers();
		this.cancelSummary();
		// Said before the first await: a plugin update loads the new version while this one still
		// saves. That holds for a recording that was stopped and is still being transcribed too.
		const open = this.journalOpen ? this.plugin.vault.journal().read() : null;
		if (open) this.plugin.vault.journal().write({ ...open, closingAt: Date.now() });
		if (this.status === "recording" || this.status === "paused") {
			this.stopping = true;
			this.status = "finishing";
			try {
				await this.recorder.stop().catch(() => undefined);
				await this.closeAudioCopy().catch(() => undefined);
				this.pipeline?.abandon();
				const last = this.chunker?.flush();
				if (last) this.pipeline?.enqueue(last);
				await this.writeTranscript();
				this.closeJournal();
				this.status = "done";
			} catch (err) {
				this.status = "error";
				this.error = (err as Error).message;
				logError(`The recording could not be saved on unload: ${this.error}`);
			} finally {
				this.stopping = false;
			}
			return;
		}
		// Stopping already, or transcribing a file: what is still waiting is marked as missing, and
		// the run that is in progress writes the note.
		this.pipeline?.abandon();
		if (this.recorder.active) await this.recorder.stop().catch(() => undefined);
	}

	/** Creates the audio file under its final name and the writer that appends to it. */
	private async openAudioCopy(extension: string): Promise<void> {
		if (!this.target) return;
		const stamp = new Date().toTimeString().slice(0, 5).replace(":", "");
		const name = `${safeFileName(this.course)} ${this.date} ${stamp}.${extension}`;
		const path = await this.plugin.vault.attachmentPath(name, this.target.path);
		// Created through the vault, so the embed in the note resolves at once. If this fails, the
		// first append creates the file, and if that fails too the writer keeps the audio in memory.
		await this.plugin.vault.createBinary(path, new ArrayBuffer(0)).catch((err: Error) => logError(`The audio file could not be created: ${err.message}`));
		this.audioPath = path;
		this.writer = new AudioCopyWriter(this.plugin.vault.audioSink(path), (err) => {
			new Notice(`The audio copy could not be written to ${path}: ${err.message}. It is kept in memory and written as soon as the file can be reached again.`, 10_000);
		});
	}

	/** Writes what is still waiting to the audio file. Says so when some of it could not be written. */
	private async closeAudioCopy(patient = false): Promise<void> {
		const writer = this.writer;
		const path = this.audioPath;
		this.writer = undefined;
		if (!writer || !path) return;
		const result = patient
			? await writer.close(AUDIO_CLOSE_TRIES, () => new Promise((resolve) => window.setTimeout(resolve, AUDIO_CLOSE_PAUSE_MS)))
			: await writer.close();
		if (result.unwritten.length === 0) {
			if (result.written === 0) await this.dropEmptyAudio(path);
			return;
		}
		const missing = result.unwritten.reduce((n, b) => n + b.byteLength, 0);
		if (result.written === 0) {
			// Nothing reached the file, so the whole recording is still in memory: one write, as up to 0.3.3.
			const all = new Uint8Array(missing);
			let at = 0;
			for (const part of result.unwritten) {
				all.set(new Uint8Array(part), at);
				at += part.byteLength;
			}
			try {
				await this.plugin.vault.createBinary(path, all.buffer);
				return;
			} catch (err) {
				new Notice(`The audio copy could not be saved: ${(err as Error).message}`, 10_000);
				await this.dropEmptyAudio(path);
				return;
			}
		}
		new Notice(`The end of the audio copy could not be written (${Math.ceil(missing / 1024)} KB are missing): ${result.error?.message ?? "the file could not be reached"}. The file holds the recording up to there.`, 10_000);
	}

	/** A recording that never started leaves no file, no embed and no journal entry. */
	private async discardAudioCopy(): Promise<void> {
		const writer = this.writer;
		const path = this.audioPath;
		this.writer = undefined;
		const written = writer ? (await writer.close(1)).written : 0;
		if (path && written === 0) await this.dropEmptyAudio(path);
		this.closeJournal();
	}

	/** Clears the journal entry, if it is this session's: another recording's entry is not this one's to clear. */
	private closeJournal(): void {
		if (!this.journalOpen) return;
		this.journalOpen = false;
		this.plugin.vault.journal().write(null);
	}

	private async dropEmptyAudio(path: string): Promise<void> {
		await this.plugin.vault.removeFile(path).catch(() => undefined);
		if (this.audioPath === path) this.audioPath = undefined;
	}

	/** The journal entry of the recording that is running (see core/recording). */
	private writeJournal(): void {
		if (!this.target) return;
		this.plugin.vault.journal().write({
			audioPath: this.audioPath ?? "",
			notePath: this.target.path,
			...(this.target.parentHeading ? { parentHeading: this.target.parentHeading } : {}),
			course: this.course,
			date: this.date,
			transcribedSec: this.pipeline?.progress.transcribedSec ?? 0,
		});
		this.journalOpen = true;
	}

	private async flushPartial(): Promise<void> {
		if ((this.segments.length === 0 && this.gaps.length === 0) || !this.target) return;
		await this.writeTranscript().catch(() => undefined);
	}

	private async writeTranscript(): Promise<void> {
		if (!this.target) return;
		const live = this.status === "recording" || this.status === "paused";
		// What the note is about to hold: after a crash, everything from here on is "not transcribed".
		const transcribedSec = this.pipeline?.progress.transcribedSec ?? 0;
		const lines: string[] = [];
		if (this.priorTranscript) lines.push(this.priorTranscript, "");
		if (this.audioPath) lines.push(`![[${this.audioPath.split("/").pop() ?? this.audioPath}]]`, "");
		if (this.segments.length > 0 || this.marks.length > 0 || this.gaps.length > 0) {
			lines.push(renderTranscript(this.segments, { marks: this.marks, gaps: this.gaps, markQuestions: this.plugin.settings.detectQuestions }));
		} else if (live && this.audioPath) lines.push("_Recording…_");
		else if (!this.priorTranscript) lines.push("_Nothing was transcribed._");
		await this.plugin.vault.writeSection(this.target, SECTION_TRANSCRIPT, lines.join("\n"), "replace");
		if (live && this.journalOpen) {
			const entry = this.plugin.vault.journal().read();
			if (entry) this.plugin.vault.journal().write({ ...entry, transcribedSec });
		}
	}

	private clearTimers(): void {
		if (this.flushTimer !== undefined) window.clearInterval(this.flushTimer);
		if (this.levelTimer !== undefined) window.clearInterval(this.levelTimer);
		if (this.watchdogTimer !== undefined) window.clearInterval(this.watchdogTimer);
		this.flushTimer = undefined;
		this.levelTimer = undefined;
		this.watchdogTimer = undefined;
	}

	private emit(): void {
		for (const l of this.listeners) l();
	}
}

/**
 * Strips placeholders (`_No transcript yet._`) and, for model input, audio embeds, so an empty
 * section reads as empty and a summary never sees "![[recording.webm]]" as the lecture.
 */
export function cleanTranscript(section: string, keepEmbeds: boolean): string {
	return section
		.split("\n")
		.filter((line) => {
			const t = line.trim();
			if (/^_[^_]*_$/.test(t)) return false;
			if (!keepEmbeds && /^!\[\[[^\]]*\]\]$/.test(t)) return false;
			// "Not transcribed" lines are for the reader; a model would summarize them as lecture content.
			if (!keepEmbeds && gapOfLine(t)) return false;
			return true;
		})
		// Slide links added by alignment are navigation, not lecture content.
		.map((line) => (keepEmbeds ? line : line.replace(SLIDE_LINK_TAIL, "")))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
