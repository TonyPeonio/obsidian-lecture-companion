# API for other plugins

`app.plugins.plugins["lecture-companion"].api` (Local Vault Agent uses it):

```ts
interface LectureCompanionApi {
  version: 1;
  /** Course and meeting-series names (Canvas courses under their vault names, typed courses, folders). */
  courses(): string[];
  /** Per-lecture notes `<folder>/<course>/YYYY-MM-DD.md`, and those the student gave another name
   *  (their `date` property says the day), oldest first. `sentence` is the
   *  one-line summary from the Summary section (null until summarized, or while the index is
   *  still reading the note right after startup). */
  lectures(course?: string): { path: string; course: string; date: string; kind: "lecture" | "meeting"; sentence: string | null }[];
  /** Transcript paragraphs, `start` in seconds (from `**[m:ss]**`); marks and the notes the
   *  student typed (`✏`) are left out, `**Q:**` prefixes and slide links are stripped from `text`. */
  transcript(path: string): Promise<{ start: number; text: string }[]>;
  /** Transcribes a 16 kHz mono WAV file with the plugin's whisper-server (started if needed). */
  transcribe(wav16kMono: ArrayBuffer): Promise<string>;
  /** The Ollama URL and model from this plugin's settings. */
  ollama(): { url: string; model: string };
  /** Since 0.8.0 (feature-detect: `typeof api.hasRecording === "function"`). True when the note
   *  has a recording that play() can open. Synchronous, from the metadata cache, never throws. */
  hasRecording?(path: string): boolean;
  /** Since 0.8.0. Opens the note's recording in the floating player at `seconds`. True when it
   *  plays; false (never a rejection) with no recording, a file that is gone, a time of a
   *  recording that was not kept or is gone, autoplay refused, or while a recording runs (see
   *  below). `opts.part`: a search hit's `part`, which recording of a note recorded in parts. */
  play?(path: string, seconds: number, opts?: { part?: number }): Promise<boolean>;
  /** Since 0.8.0. Words-only search of the lecture and meeting transcripts: no model, no network.
   *  Best score first, the newest lecture first among equal scores; `start` is seconds from the
   *  start of the recording. `limit`: 20 by default, at most 100. `part` only in a note with
   *  several recordings: which one the paragraph is in (0 for the first), to hand to play(). */
  search?(query: string, opts?: { course?: string; limit?: number }): Promise<{ path: string; course: string; date: string; start: number; text: string; score: number; part?: number }[]>;
  /** 0.8.0, optional (feature-detect it): what the plugin is doing with the machine right now.
   *  `recording`: a live recording runs (also while it starts, is paused, a file is being
   *  transcribed, a link or a file is being downloaded, read or decoded for that from the panel
   *  or the recording inbox, or Stop is finishing the transcript). `summarizing`: a chat-model request the
   *  user started here runs (summary, flashcards, review...). `background`: the waiting list
   *  has a chat-model request in flight. */
  activity?(): { recording: boolean; summarizing: boolean; background: boolean };
  /** 0.8.0, optional: calls back whenever activity() would return something different (never
   *  for a change that leaves all three as they were). Returns the unsubscribe function. A
   *  callback that throws is ignored; every subscription is dropped when the plugin unloads. */
  onActivity?(cb: () => void): () => void;
}
```

`search()` looks at the Transcript section only (not the summary or your notes), and in it at
the paragraphs `transcript()` returns. Every word of the query must be in one paragraph, as a
whole word, with case and accents ignored (`cafe` finds *Café*, `cell` does not find *cells*);
`"cell membrane"` in quotes must appear as those words in that order, and a word with punctuation
in it (`don't`, `x-ray`) is read the same way. A paragraph scores by how often the words occur
(each at most 5 times) plus up to 2 for how close they stand. Notes are read once and kept until
they change. A note recorded in parts holds one recording per part, each with timestamps from
0:00, so a time alone can be in two parts. A search hit in such a note has a `part` (0 for the
first recording in the note), and `play(path, start, { part })` plays that recording. Without a
`part` (a time quoted from `transcript()`, or a caller that does not pass it), `play()` takes the
part that has a paragraph at exactly that second, the first one when two have one, else the
first part whose transcript reaches that time, else the longest one. A time that belongs to a
part whose recording was not kept, or whose file was deleted, plays nothing (`false`) rather
than another part at that second. Local Vault Agent 0.13.0 as written passes no `part`: for a
paragraph of a later part at a second where an earlier part also has one (0:00 nearly always),
its `/said` card plays the earlier part.

Typed notes (`✏`) are the student's own words, not what was said: `search()` leaves them out,
as `transcript()` does, so a hit is always a paragraph of the lecture. `play()` resolves `false`
while a recording runs or is paused: the floating player's sound would go into the recording
(straight in when the recording is of the computer's audio, through the speakers and the
microphone otherwise). A file being transcribed (also one from the recording inbox) does not
stop it. The floating player is also paused when a recording begins (Record, or Resume after a
pause); a timestamp you click yourself during a recording still plays. A recording from the inbox is moved next to its note and embedded there like any other,
so `hasRecording()` and `play()` find it; when it could not be moved, the embed names it where it
is, in the inbox folder.

`activity()` and `onActivity()` let Local Vault Agent hold its own unattended model work back
while you record or wait for a summary here. The other way round, the waiting list does not
begin a summary while Local Vault Agent (0.13.0 or later) reports a chat you started there
(its `api.activity().chat`); the panel's list then says *waiting for Local Vault Agent*. The
summary goes ahead when that chat ends, when Local Vault Agent is disabled or reloaded, or
after 10 minutes of it reporting busy, whichever comes first. A summary that is already being
written is not stopped, the transcripts of the list do not wait, and nothing you start in
Lecture Companion waits for Local Vault Agent. With an older Local Vault Agent, or without it,
nothing waits.

The waiting list (see [Battery](guide.md#battery)) does not see what goes through this API. A
`transcribe()` call is sent to whisper-server whatever the list is doing there, and waits inside
the server if a chunk of the list is being transcribed; the list does not hold its chunks back
for it. `ollama()` hands out the URL and the model only: a request another plugin sends to that
Ollama does not cancel a summary the list is writing, and the list does not wait for it (other
than for Local Vault Agent's chat, as above, which that plugin reports itself).

The "Sections in the course note" layout is not listed by `lectures()`. In the other
direction, *Ask about this lecture* calls Local Vault Agent's `api.openChatAbout(path)`, and
*Use Local Vault Agent's Ollama settings* reads its `api.ollama()`; without Local Vault Agent
the panel's button is hidden (it shows once that plugin is enabled, and is greyed out like
Summarize while there is no lecture note) and the command says the plugin is needed.
