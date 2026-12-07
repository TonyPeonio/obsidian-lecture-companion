# Lecture Companion

<!--
TODO (Tony): add a short demo here — a 20–40 s GIF or video of: pick a course → record →
transcript appears live → stop → summary with clickable [mm:ss] → click one, the recording plays.
Record with ScreenToGif (Windows) or Kap (macOS), keep it under ~8 MB, save it as
docs/demo.gif, and replace this comment with:
![Recording a lecture with Lecture Companion](docs/demo.gif)
-->

An [Obsidian](https://obsidian.md) plugin for students: **record a lecture and watch the
transcript appear as it is spoken**, pull the day's **slides from Canvas LMS** into the same
note, and get a **summary from a local model** when the lecture ends. Everything runs on your
own machine: transcription through [whisper.cpp](https://github.com/ggml-org/whisper.cpp),
summaries through [Ollama](https://ollama.com).

- **Live transcription with progress.** Audio is sent to Whisper in short chunks at natural
  pauses, so text shows up seconds after it is said. A progress bar shows how far the
  transcript is behind the recording, and the mic level, so you know it is working.
- **Multithreaded, no Docker.** The plugin starts `whisper-server` from whisper.cpp itself,
  using every CPU core, and stops it again when idle. Or point it at a whisper server you
  already run elsewhere.
- **Slides from Canvas.** One command fetches today's new PDF/PPTX files from every active
  course, saves them next to the note, embeds them, and extracts their text so the summary
  can use it.
- **One note per lecture.** `Courses/<course>/<date>.md` with Slides, Summary, Transcript and
  My notes sections; the course note `Courses/<course>/<course>.md`, in the same folder, lists them under *Lectures* with a
  heading per date, each link followed by a one-sentence summary of that day, and keeps a
  *TODO* list. Or keep everything under date headings inside one note per course. For lectures
  summarized before 0.1.12, run **Rebuild course note links** to add the sentences (taken from
  each note's first key point; re-summarize a note for a proper one-sentence summary).
  Course notes made before 0.1.19 sat next to the course folder (`Courses/<course>.md`); they
  are moved into it once, on the first start of 0.1.19, and links to them keep working, so the
  course folder holds one folder per course and nothing else.
- **Rename a course** without touching files yourself: the command renames the course folder and
  its course note (`ADVANCED SOFTWARE ENGINEERING-…` → `Advanced Software Engineering`), sets
  `course:` in its notes, keeps links working, and remembers the new name for the Canvas course,
  so new lectures and slide pulls use it. Recordings named after the course are renamed too, and
  every note in the vault that embeds or links one follows it: `![[name]]`, `[[folder/name|label]]`,
  `[[name#t=90]]`, `[[name\|label]]` in a table, and markdown links (`![](name%20x.webm)`,
  `[text](<name x.webm>)`), in any letter case. A name inside a code block or inline code is left
  as it is. A note that cannot be read or changed is skipped and named in the notice.
- **Summaries that cite timestamps.** Key points, definitions, formulas, announcements and
  review questions, each pointing back to `[mm:ss]` in the transcript. A lecture too long for
  one call to the model is read in parts and nothing is cut without a word (see
  [Long lectures](#long-lectures)).
- **Deadlines go to the course TODO list.** After a lecture is summarized, each line under the
  summary's *Announcements and deadlines* is also added as an unchecked checkbox under `## TODO`
  in the course note, in the summary's own words, with its `[mm:ss]` and a link back to the
  lecture: `- [ ] Homework 3 is due Friday at noon [02:15] ([[Courses/ML/2026-10-12|2026-10-12]])`.
  Open the lecture and click that time in its summary to hear what was said. No date is worked
  out or rewritten ("next Friday" stays "next Friday"), and a section that is empty or says
  "None" adds nothing. Summarizing the lecture again adds only what is new, and an item you
  ticked or deleted does not come back. Summaries written later by themselves (a lecture that
  waited for the battery) add theirs too. Turn it off with **Add deadlines to the course TODO
  list** under Settings → Summaries. The rule, and what it cannot do, is under
  [Limits of the deadline list](#limits-of-the-deadline-list).
- **Flashcards (opt-in).** Turn on **Flashcards for Spaced Repetition** under Settings →
  Summaries and each summary is followed by one more model call that answers its review
  questions from the transcript. The answers are written to a `## Flashcards` section as
  `Question::Answer` lines under a `#flashcards` tag, the single-line format of the
  [Spaced Repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition) plugin, so the
  note reviews itself. Re-summarizing replaces the section; questions the transcript does not
  answer get no card. What the call reads after a lecture too long for one call is under
  [Long lectures](#long-lectures).
- **Course vocabulary for Whisper.** Before each chunk, Whisper is told the words of the course:
  the course name and code, its teachers (from Canvas), distinctive terms from this lecture's
  slides (or the last lecture's), terms defined in recent summaries, and any words you add in
  settings, meant to get names and jargon ("Kullback-Leibler", your professor's name) spelled
  right. On the benchmark's synthetic lectures the measured difference is small: 97.4% of the
  technical terms are written correctly with it and 96.8% without, 9 of 1,498 occurrences, and
  in one earlier result file it was 2 occurrences the other way (see [Measured](#measured)).
- **Clickable timestamps.** In a lecture note, click a transcript marker `**[12:34]**` or a
  summary citation `[12:34]` and the recording plays from that moment (reading view and live
  preview; Alt-click to put the cursor there instead). The embedded player is used when it is on
  screen, otherwise a small player opens in the corner. The note text is not changed.
- **Mark moments while recording.** ⭐ *Important* and ❓ *Confusing* buttons in the panel (and
  commands you can give hotkeys) drop a line like `**[23:10]** ⭐ Important` into the transcript.
  The summary gives important parts priority and explains confusing parts more thoroughly, with
  a review question about them.
- **Type a note while recording.** While a recording runs (or is paused), the panel has a one-line
  box, *Type a note…*. Type and press Enter, and the line goes into the transcript at that moment
  of the recording, like `**[23:10]** ✏ this proof is on the exam`; click its time later and the
  recording plays from there. The time is the moment you began typing, not the moment you pressed
  Enter (see [Notes typed while recording](#notes-typed-while-recording)). A typed note is your
  words, not the lecturer's: the summary is told you flagged that moment and why, and nothing else
  takes it for something that was said. To write straight into *My notes* instead, the command
  *Insert the current recording time* puts a clickable `**[23:10]**` at the cursor.
- **Catch me up.** Drifted off for a moment? The panel's *Catch me up* button summarizes the
  last 5 minutes (configurable) of the live transcript in a few bullets and says what the
  lecturer is on right now. It stays in the panel unless you click *Add to My notes*.
- **Transcript linked to slides.** After a deck is matched, each transcript paragraph is compared
  with every slide page, and where the slide changes the paragraph gets a link such as
  `[[Lecture 5.pdf#page=12|slide 12]]`, so you can jump from what was said to what was shown.
- **Questions from class.** Short turns that end in a question mark after a pause are marked
  `**Q:**` in the transcript, and the summary lists them under *Questions from class* with the
  answer. This is a heuristic, not speaker recognition (see [Limits](#limits-of-the-question-detection)).
- **Exam review notes.** *Make a review note* gathers a course's lectures in a date range into
  `Courses/<course>/Review <from>–<to>.md`: each lecture's one-sentence summary and key points,
  every term and definition, the review questions and the questions from class, each linked back
  to its lecture, with an overview from the model on top if you want one. The moments you marked
  while recording come last, under *Marked confusing* and *Marked important*: the lecture's date
  (a link to its note), the time of the mark, and the paragraph spoken right after it (for a mark
  at the very end of a recording, or one followed by a stretch that was not transcribed, the
  paragraph before it). A section with nothing in it is left out.
- **Reminders at class time.** Type your weekly schedule (`Machine Learning = Mon Wed Fri
  10:00-10:50`) or let the plugin read the Canvas calendar, and two minutes before class it asks
  "Machine Learning starts in 2 min. Record?". Record fills in the course and date and starts;
  nothing is recorded without that click.
- **Works with Local Vault Agent.** *Ask about this lecture* (panel button and command) opens
  Local Vault Agent's chat about the lecture note, and Lecture Companion exposes an
  [API](#api-for-other-plugins) that Local Vault Agent uses to list lectures, read transcripts and
  transcribe voice input with the same whisper-server. Since 0.8.0 Local Vault Agent (0.13.0 or
  later) also plays a lecture's recording from a time in its chat answers, searches what was
  said with `/said`, and the two take turns with the chat model: the waiting list begins no
  summary while you chat there, and its scheduled jobs wait while you record or summarize here. Settings → Summaries can copy Local Vault
  Agent's Ollama URL and model. When `AGENT.md` exists in the vault root, a short block
  describing the lecture note shape (folders, sections, `[mm:ss]` citations, `**[m:ss]**`
  transcript paragraphs) is appended once, between markers, so the agent can answer "what did
  the professor say about isolation forests, and when?" by quoting the transcript paragraph
  with its timestamp and linking the note. That is on by default, and nothing happens without
  an `AGENT.md`.
- **Canvas or Moodle, or neither.** Slides come from Canvas (personal access token) or Moodle
  (web service token); without a course site everything else works and nothing asks for one.
  Brightspace (D2L), Blackboard Learn and Google Classroom are not supported: their APIs only accept
  apps registered by the school (or Google), not personal tokens, and a plugin cannot ship those.
- **Ollama or any OpenAI-compatible server.** Summaries, flashcards, catch-ups, review notes and
  translations run on Ollama (default) or on LM Studio, llama.cpp's `llama-server`, Jan, vLLM or
  LocalAI through `/v1/chat/completions`, streamed.
- **Languages.** Summaries in the lecture's language or one you choose (*Summary language*), and
  **Translate the transcript of this note** adds a translated copy with the same timestamps
  under its own heading, to read side by side. The interface follows Obsidian's language; only
  English is translated so far (see `src/i18n-en.ts` to contribute one).
- **Transcribe from a link.** Paste a direct link to an audio or video file (a lecture-capture
  download, an `.mp4` on a course page) and it is downloaded and transcribed like a file. Streaming
  sites (YouTube, most lecture-capture players) do not give such a link; download the recording
  there, or record the computer's audio while it plays.
- **Battery saver.** On a laptop that is running low, Record still records the audio, but
  Whisper and the chat model wait: live transcription runs only above 50% battery, and the
  summary after Stop is written only at 80% or more. The lecture goes on a waiting list and is
  finished by itself (transcript from the recording, slides, summary) once the battery is high
  enough again, also while you record the next lecture: one lecture is transcribed and another
  summarized at the same time, and the live recording goes first. A computer without a battery
  is never held back. See [Battery](#battery).
- **Report a problem.** Command, button in Settings → Help, and a *Report* link on every error
  notice. It opens a report you read and edit first (versions, platform, status of whisper.cpp and
  the chat model, settings with tokens removed, the last 50 log lines, with your vault and home
  paths replaced by `<vault>` and `~`), then **Copy** or **Open on GitHub**. Nothing is sent
  automatically.
- **Backups before bulk changes.** Moving course notes into their folders and renaming a course
  first copy every affected note (for a rename: the course's notes, the notes that link to them,
  and the notes that embed or link its recordings) to `.obsidian/plugins/lecture-companion/backups/<date time>
  <what>/` (the newest 10 are kept); the command **Open the backups folder** shows them.

### First run

Open the panel (microphone in the ribbon). The **setup checklist** opens once and shows, live,
what is installed and what is missing, each with a button that fixes it: whisper.cpp (Install /
Detect), the Whisper model (Download), the chat model server (Ollama or an OpenAI-compatible one)
and the chat model (Download through Ollama, with progress), and the optional course site. It
recommends models for your computer (NVIDIA GPU and its memory, Apple silicon, CPU cores, RAM).
Want to see what you get before installing anything? **Try a sample** writes a sample lecture
(transcript with marks and a question from class, a small slide deck, links from the transcript
to the slides, and a summary) under `Courses/Sample course`. Reopen the checklist any time with
the command **Setup checklist** or from Settings → Help.

### What makes it different

- **Fully local.** Audio is transcribed on your computer by whisper.cpp, which the plugin starts
  and stops itself; summaries come from a model on your computer or your own network (Ollama, LM
  Studio, llama.cpp, Jan, vLLM). No account, no cloud service, no telemetry. The only network
  requests are the ones listed under [Privacy](#privacy-and-network-use).
- **Built around how lectures work.** Live transcript while you listen, the day's slides from
  Canvas or Moodle matched to what was said, transcript paragraphs linked to the slide on screen,
  timestamps that play the recording, marks for important and confusing moments, review notes
  for exams.
- **You stay in control of your vault.** The plugin writes only the lecture notes, course notes
  and attachments it creates. Bulk changes (moving course notes, renaming a course) copy the
  affected notes into a backup folder first; nothing is ever sent anywhere without a click
  (problem reports, the survey and the issue page are all opened by you).
- **Published numbers.** `npm run bench:transcribe` measures word error rate, technical-term
  recall and what happens at chunk boundaries on a synthetic lecture corpus; the result files
  are in `bench/` and the figures are under [Measured](#measured). `npm run check-summaries`
  measures how faithful summaries are (does every `[mm:ss]` a summary cites point at a
  transcript paragraph that says it?) and fails below 90%. The unit tests gate every release,
  and end-to-end tests in a real Obsidian run in GitHub Actions on every push to main and on
  pull requests (course rename, course-note migration, clickable timestamps, the sample lecture
  and importing a note; recording is not among them).

**Compared with other transcription plugins** (as far as their own documentation describes them;
check their pages for the current state): plugins such as *Whisper*, *Scribe* and *Obsidian
Transcription* record or take an audio file and send it to a speech-to-text service (OpenAI,
AssemblyAI, Swiftink) or a self-hosted server, then insert the text, sometimes with an AI summary.
They are simpler to set up when you are fine with a cloud API. Lecture Companion is the choice when
the audio must not leave your computer, when you want the text *during* the lecture rather than
after it, and when you want the lecture structure around it (slides, course notes, review notes).
It needs more setup (whisper.cpp and a model, which the setup checklist walks through) and a
desktop computer.

Lecture Companion is part of the Companion suite of local-first Obsidian plugins by Tony Peonio for
students and researchers: your machine does the work, every change is a diff you approve, and the
numbers are published. The others are Local Vault Agent (local Ollama agent that searches, compiles,
edits notes), Canvas Companion (Canvas LMS assignments, grades and announcements as notes), Exam
Companion (day-by-day study plan, daily quizzes and flashcards), Paper Companion (Zotero search by
meaning, page-cited reading notes), Research Log Companion (append-only lab notebook with git,
parameters, data hashes), Job Hunt Companion (job applications as notes, resume tailoring, interview
questions), Fellowship Companion (grants and fellowships: deadlines, materials, letters,
eligibility), Code Companion (commits in the daily note, weekly report, TODOs), Teaching Companion
(local-model rubric grading with verbatim evidence) and Branching Table of Contents (parent/child
properties as a rooted family tree). All at [github.com/TonyPeonio](https://github.com/TonyPeonio).

## Requirements

Desktop Obsidian (Windows, macOS or Linux). The plugin uses the microphone (or the computer's own
audio output, see *Remote and recorded lectures*), starts a local process and reads files, which
mobile Obsidian does not allow.

1. **whisper.cpp** — the `whisper-server` binary. The plugin does not download it (Obsidian's
   developer policy forbids plugins installing their own dependencies); it finds it on your
   PATH or in the usual places once you install it. See [Installing whisper.cpp](#installing-whispercpp)
   below.
2. **A Whisper model** — downloaded with one click in settings from the official
   `ggerganov/whisper.cpp` repository on Hugging Face and verified by SHA-256. The default,
   `large-v3-turbo` (1.5 GB), keeps up with live speech on a modern 8-core laptop CPU and is
   the most accurate option; `large-v3-turbo-q8_0` (830 MB) is noticeably faster with almost
   the same accuracy; `small` is for older machines.
3. **Ollama** with a chat model, for summaries (optional). `ollama pull qwen3.5:9b` is the
   default. Ollama can run on another machine: set its URL in settings.
4. **A Canvas access token**, for slides (optional). In Canvas: Account → Settings → Approved
   Integrations → *New Access Token*. Paste it into the plugin settings.

## Installing whisper.cpp

The plugin looks for `whisper-server` (`whisper-server.exe` on Windows) on your PATH and in
these folders: `%LOCALAPPDATA%\whisper.cpp`, `~\whisper.cpp`, `C:\whisper.cpp` and the Scoop
app folder on Windows; `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and
`~/whisper.cpp/build/bin` elsewhere. Put it anywhere else and paste the full path into
*Settings → Lecture Companion → whisper-server binary*.

### Windows

**Option A — from inside Obsidian.** Settings → Lecture Companion → *Install whisper.cpp*.
The plugin checks for an NVIDIA GPU and offers **Install GPU build** (CUDA, 10× faster) or
**Install CPU build**. Clicking one opens a PowerShell window that runs the same script as
option B, where you can watch it download the official release, verify the checksum and
unpack it to `%LOCALAPPDATA%\whisper.cpp`. When it prints *Installed*, click **Detect**. The
GPU option also adds `-fa` (flash attention) to the server arguments for you.

**Option B — the install script by hand (no package manager needed).** Download
[`scripts/install-whisper-windows.ps1`](scripts/install-whisper-windows.ps1) from this
repository, then run it from a **PowerShell** window (the default when you open Terminal or
press Win+X):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Downloads\install-whisper-windows.ps1"
```

In a **Command Prompt** (`cmd.exe`) window, write the path as
`"%USERPROFILE%\Downloads\install-whisper-windows.ps1"` instead. The two shells expand
variables differently; if you see *"The argument … does not exist"*, you used the other shell's
form. The script downloads the official `whisper-bin-x64.zip` from the whisper.cpp releases page,
checks its SHA-256, and unpacks it to `%LOCALAPPDATA%\whisper.cpp`. The last lines print
`Installed: …\whisper-server.exe` and the program's usage text. Read the script first if you
like: it is 30 lines.

**Option C — by hand.** Download `whisper-bin-x64.zip` from the
[whisper.cpp releases page](https://github.com/ggml-org/whisper.cpp/releases) (pick a release
that lists Windows zip files; the plain `vX.Y.Z` tags have no files, the `bNNNN` build tags do).
Unzip it, and either move the contents of its `Release` folder to
`C:\Users\<you>\AppData\Local\whisper.cpp`, or paste the full path of `whisper-server.exe` into
the plugin's *whisper-server binary* setting.

**Option D — Scoop.** If you already use [Scoop](https://scoop.sh): `scoop install whisper-cpp`.
If Windows says *"'scoop' is not recognized"*, Scoop is not installed; use option A instead.

**Have an NVIDIA card?** Use the CUDA build; it transcribes 10× faster than the CPU build and
`large-v3-turbo` runs many times faster than real time. Option A offers it automatically when
it detects the GPU; with the script, pass `-Cuda` (it downloads the 650 MB
`whisper-bin-win-cuda-12.4.0-x64.zip`, which bundles the CUDA runtime; any NVIDIA driver from
2024 or later works):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Downloads\install-whisper-windows.ps1" -Cuda
```

(`"%USERPROFILE%\Downloads\install-whisper-windows.ps1"` in a Command Prompt window.)

Then add `-fa` under *Extra whisper-server arguments* in the plugin settings (flash attention,
faster on GPUs). If you had the CPU build installed through Scoop, also clear the *whisper-server
binary* path or set it to `%LOCALAPPDATA%\whisper.cpp\whisper-server.exe`, because the Scoop
copy is found first.

Things that trip people up:

- **Command Prompt vs PowerShell.** Commands starting with `$` or `Set-ExecutionPolicy` are
  PowerShell; they fail in Command Prompt with *"is not recognized as an internal or external
  command"*. The `powershell -File …` line above works in both.
- **No NVIDIA GPU needed.** The CPU build is the right one for laptops; it uses every core.
  The `cuda` zips are only for machines with an NVIDIA card and the matching CUDA runtime.
- **SmartScreen / antivirus** may ask about `whisper-server.exe` the first time it runs. It is
  the unmodified official build; the script verified its checksum.

### macOS

```
brew install whisper-cpp
```

### Linux

Download `whisper-bin-ubuntu-x64.tar.gz` from the releases page, extract it, and copy
`whisper-server` to `~/.local/bin`; or build from source
(`cmake -B build && cmake --build build -j`, then the binary is `build/bin/whisper-server`).

### After installing

Settings → Lecture Companion → **Detect** should say `Found: <path>`. Then **Download model**
(wait for *Installed*) and **Start**; the status line should read `ready · http://127.0.0.1:<port>`.

## Usage

Click the microphone in the ribbon or run **Lecture Companion: Open panel**.

1. Type or pick the course, check the date, press **record**. The first start loads the model
   (10–30 s for large models); the status pill turns green when Whisper is ready.
2. Watch the transcript grow. The bar underneath shows *transcribed 12:34 of 12:50* and how
   many seconds behind it is. Pause and resume as needed. With the panel hidden, the recording
   still shows in Obsidian's status bar at the bottom of the window: *● 23:10 Machine Learning*,
   *⏸* instead of *●* while paused, and *audio only* in it while the transcript is held back (see
   [Battery](#battery)). It is there only while a session runs (a recording, or a file being
   transcribed); the waiting list's own work shows in the panel's line, not there. Click it to
   open the panel.
3. Press **stop**. The plugin finishes the last chunk, closes the audio file (Opus, about 20 MB
   per hour, written while you record), writes the transcript into the lecture note, then
   streams a summary from Ollama into the Summary section. For the next class, press **new recording** (or just type the other
   course and press record): the panel clears and the previous lecture stays in its note.
   **Summarize** and **Open lecture note** work on the note for the course and date in the
   panel. While there is no such note (nothing recorded or imported for that day yet, or no
   course typed) they are greyed out, and their tooltip says what is missing.
4. Before the summary, the plugin **matches slides to the lecture**: it ranks every deck in the
   Canvas course (from the Files area, Modules, and links on the course's Pages, such as a
   "slides" link on a weekly overview page) by how much its text overlaps the transcript and by
   whether it looks like a deck rather than a worksheet, syllabus or paper (file type, words in
   the name or in the page link, page structure); upload dates are ignored. It shows a picker with the best match
   checked. Confirm, and the deck is embedded under *Slides* with its text in a folded
   callout, so the summary can use them. Press **Attach and stop asking** in the picker (or set
   *Match slides to the lecture* to *Automatic*) to skip the picker from then on whenever one
   deck clearly wins; it still appears when the match is unclear. **Always take the best match**
   (setting *Always*) never asks and attaches the top-ranked deck even when the ranking is close,
   which is handy when splitting an old note into many lectures. *Off* never matches.
   - **Choose slides for this lecture note** re-runs the picker on any lecture note and
     replaces its Slides section (then run *Summarize this lecture note*).
   - **Pull today's course slides** / the **download** button fetch files changed in the
     look-back window without a transcript; the picker then ranks by deck-likeness only.
     *Pull slides automatically once a day* does this at startup.
   - **PowerPoint decks become PDFs** when PowerPoint (Windows) or LibreOffice is installed,
     because Obsidian renders PDFs inline but only links a `.pptx`. Text is still extracted from
     the original. Turn it off, or keep the `.pptx` too, under *Canvas* settings; **Convert
     PowerPoint decks in this note to PDF** converts decks attached earlier.
   - Decks are downloaded once for matching and their text is cached in the plugin folder
     (`slide-cache.json`), so later matches are instant.

### Remote and recorded lectures

A lecture that plays on the computer (Zoom, Teams, a YouTube video, a recording in the browser)
needs no microphone: pick *Computer audio* in the panel's toolbar, next to the Meeting box (the
same setting as **Settings → Recording → Audio source** → *This computer's audio*). The
plugin records what the computer plays through Chromium's desktop capture, so headphones are fine
and nothing in the room is picked up. *Both* mixes the microphone in for a hybrid class. Mute
notification sounds while recording, since everything the computer plays is transcribed.

This works on Windows and Linux. macOS does not let an app record its own output, so there you
install a free virtual audio device such as [BlackHole](https://existential.audio/blackhole/),
route the output through it (a Multi-Output Device keeps your speakers working) and pick it under
*Microphone*. The same trick (Windows *Stereo Mix* or VB-Cable, a PulseAudio monitor on Linux)
works anywhere the desktop capture is not available, and the plugin names the fix when it is not.

### Already have a recording?

Type or pick the course first (the panel asks for it before the file picker opens, and before
the box for a link). Press the **audio file** button in the panel (or run **Transcribe an audio file**), pick the
recording, and it is transcribed in chunks with the same progress bar, then matched to slides and
summarized exactly like a live session. The file is copied into the attachment folder and embedded
in the transcript. Anything Chromium can decode works: webm, m4a, mp3, wav, ogg, flac, mp4.

### Recordings from a phone

Recorded the class on your phone? Choose a vault folder under **Settings → Recording →
Recording inbox folder** (for example `Phone recordings`; empty = off) and let the recordings
arrive there: copy them in, or point a sync tool (Syncthing, iCloud Drive, Dropbox, OneDrive…) at
it. When an audio file appears, the plugin asks. It never transcribes one by itself:

> Recording from Mon 10:02, 51 min. Machine Learning? **Transcribe** · **Other course…** · **Not now**

- **The course is a guess from the *Weekly class schedule*** (Settings → Class reminders) and the
  time of the recording. The time is read from the file name where the recorder writes it there
  (`2026-11-02 10.02.12`, `Recording_20261102_100212`, `Voice 261102_100212`,
  `Nov 2 at 10-02 AM`…), otherwise it is the file's modified time, taken as the moment the
  recording ended. Most sync tools keep that time; a file that came through a browser download or
  a chat app usually carries the time it was saved instead, and then the guess is wrong or
  missing. When no class fits, or two fit about equally, the notice asks *Which course is it?*
  instead of guessing. **Other course…** lets you set the course and the lecture date yourself.
  The length is read from the file's header; when the header does not say, the notice leaves it
  out.
- **Transcribe** does what the audio file button does (transcript, slides, summary), into that
  course's lecture note for the day of the recording, with the panel showing the progress. The
  file is then moved, not copied, out of the inbox into the course's attachment folder as
  `<course> <date> <time>.<ext>` and embedded in the transcript, so timestamps play it. The
  course and date typed in the panel are left as they are: Record, pressed while the file is read
  or the next day, goes where the panel says, not into the phone recording's lecture.
- **One at a time, and only when nothing of yours is running.** While something you started runs
  (a recording, also while it starts or is paused, a transcription, a summary, *Transcribe the
  missing parts*, a translation or another request of yours to the chat model, importing notes
  with *Paste notes* or *Import this note*, or a cut-off recording that has not been dealt with
  yet), nothing is offered. If you click *Transcribe* in
  such a moment, or start one of those while the file is being read, nothing is transcribed: the
  plugin says so and asks again when that has ended. There is no queue: several recordings are
  transcribed one after the other, each on your click. The [waiting list](#battery) is not
  waited for: a transcription from the inbox is one of yours, and the list gives way to it as it
  does to the audio file button (its summaries go on, its transcripts wait until the file is done).
- **A file that is still being copied waits.** It is offered once its size has not changed for
  six seconds. Files with the temporary names sync tools and browsers use (`~…`, `.…`, `….tmp`,
  `….partial`, `….part`, `….crdownload`) are ignored until they get their real name. A notice or
  the list can be old by the time you click *Transcribe*: if the file has grown since it was
  offered (a sync tool that went on after a pause), it is not read, the plugin says it is still
  arriving and asks again once its size has stayed the same. A file the plugin has not watched
  arrive (one listed in the first seconds after start-up) is read only when it was last written
  at least six seconds ago, by its modified time on disk. If it grows while it is read, nothing
  is transcribed; if it grows while it is transcribed, it is left in the inbox (not moved while it
  may still be written) and offered again, and that run writes its transcript in place of the
  part. A file deleted or moved out of the inbox meanwhile is not read, or, during the
  transcription, the note is written without an embed of it, and the plugin says so.
- **A transcription cut off by a crash is not added twice.** The note gets the part that is
  transcribed every minute, and the file stays in the inbox until the end, so after a crash (or
  closing Obsidian) the file is offered again at the next start; its offer, and its row under
  *Look*, say that an earlier transcription was cut off. *Transcribe* then writes the transcript in place of the part the
  cut-off run wrote. That is remembered on this computer, outside `data.json`, until the file has
  been moved to its place. When something was recorded or transcribed into that note since, only
  the cut-off part (the text before that recording's embed) is replaced, and the later recording's
  transcript is kept. It is not done when the transcript before the part was edited; then the
  whole transcript is added after what is there, as before.
- **Turning the plugin off** (or updating it) while a file is being read, or while Whisper is
  being started, starts nothing afterwards: no transcript, no note, no move, and no whisper-server
  is left running.
- **Not now** is remembered for that file (its path and size, on this computer), so it is not
  asked about again at every start. **Look at the recording inbox** in the command palette lists
  everything that is there, those files included, and offers each again.
- **At start-up** the recordings already in the inbox are not asked about one by one: one notice
  says how many are waiting, with *Look* and *Not now*.
- **Long recordings.** Like every audio file, a recording is decoded whole in memory before it
  is transcribed: about 230 MB per hour as 16 kHz samples (0.7 GB for three hours), plus the file
  itself and what Chromium needs while it decodes. On a computer with little free memory, cut a
  very long recording into parts first.
- Picked up: webm, m4a, mp3, wav, ogg, opus, flac, aac, mp4 (the types the audio file button
  lists). Other phone formats (`.amr`, `.3gp`, `.caf`) are left alone; set the phone's recorder to
  m4a or mp3. Use a folder that holds nothing else. If it holds your course folders anyway, the
  lectures' own recordings are never offered: a live recording's audio, the copy the audio file
  button made, and any audio file a note embeds under its *Transcript* heading.

### Already have notes from class?

You don't need to re-record anything. In the panel, the **paste** button takes text from
anywhere (another app, a chat export) and the **import note** button takes the note that is open;
the same two actions exist as commands. **Import this note as a lecture** takes the open note
(or just the selected text), asks for the course and date (pre-filled from the file name when it
contains one), and creates `Courses/<course>/<date>.md` in the lecture layout with your text
under *My notes*. It then matches the deck against your notes instead of a transcript and
writes the summary from notes + slide text. If the open note already sits at the lecture path,
it is upgraded in place; otherwise your original is left untouched.

**Tasks move to the course TODO list.** Lines like `- [ ] read chapter 3` or bullets with
Tasks-plugin markers (`* Homework 2 📅 2026-09-06 ✅ 2026-09-04`) are taken out of the imported
notes and appended, as checkboxes, under `## TODO` in the course note (done ones checked, dates
kept), so one list tracks the whole course. **Move tasks from this note to the course TODO list**
does the same for a lecture note later.

**One file with the whole semester in it?** If the note holds several dated entries (headers
like `Lecture 2 - 8.26.26`, `Meeting with Caleb - 9/11/2026`, `## Week 3: trees`), *Import this
note* opens a split preview instead: one row per entry with its detected date, an include box
and an editable date. Entries on the same day merge into one lecture note; headers without a
date assume the previous entry's date (marked, so you can correct them); text before the first
header is skipped unless you give it a date. *Split this note into lectures* opens the same
preview on demand.

**Import all notes in this folder as lectures** does the same for every note in the active
note's folder: one course, dates from the file names (`2026-11-05`, `11-05-2026`, `Nov 5 2026`
all work; otherwise the file's creation date), slide matching set to automatic. Notes that are
already lectures are skipped, so it is safe to run twice.

### Meetings (work, clubs, 1:1s)

Not everything you record is a class. Type any name in the course box (`Robotics Club`,
`1:1 with Sam`), tick **Meeting** next to it, and record as usual. A meeting:

- is filed under its own folder: `Meetings/<name>/<date>.md`, with a series note
  `Meetings/<name>/<name>.md` that lists them under *Meetings* and keeps the *TODO* list;
- is **never looked up in Canvas**: no slide matching, no "No Canvas course matches" notice, and
  the name is never saved as an alias for a course;
- has no Slides section, and its summary is written for meetings: *Overview*, *Discussion*,
  *Decisions*, *Action items* (as checkboxes, with owners when the transcript makes them clear)
  and *Open questions*. The action items are also added to the series TODO list.

Ticking the box adds the name to *Settings → Meetings → Meeting series*; after that the box ticks
itself whenever you type that name. You can also list names there by hand, and any folder already
inside the meeting folder counts as a meeting series. The import dialogs (*paste*, *import note*,
*split*, *import folder*) have the same checkbox.

### Commands

| Command | What it does |
|---|---|
| Open panel | Opens the sidebar panel |
| Start recording | Opens the panel with the course picker focused |
| Transcribe an audio file | Pick a recording you already have (webm, m4a, mp3, wav, ogg, mp4…); it goes through the same transcript → slides → summary steps |
| Look at the recording inbox | Lists the recordings in the *Recording inbox folder* with the course guessed for each, and offers to transcribe them (see [Recordings from a phone](#recordings-from-a-phone)) |
| Pause or resume recording | |
| Stop recording and write the note | |
| Pull today's course slides | Fetches today's new PDF/PPTX files from every active course |
| Pull course slides for a date… | Same, for a date you choose |
| Rename a course | Renames the course folder and course note, updates `course:` in its notes, renames recordings named after the course (`<course> <date> <time>.webm`) and repoints their embeds, keeps links working, and saves the new name for the Canvas course |
| Repair links that still point at a course's old folder name | In notes inside course and meeting folders, points broken links to `<old folder>/<name>` at the note's own course folder when `<name>` exists there (backed up first). Runs once by itself after updating to 0.3.2 |
| Mark this moment as important / as confusing | While recording: adds `**[m:ss]** ⭐ Important` or `❓ Confusing` to the transcript (give them hotkeys in Settings → Hotkeys) |
| Insert the current recording time | While recording (or paused), in a note you are editing: writes `**[23:10]** ` at the cursor, a timestamp you can click later to play the recording from there. Give it a hotkey in Settings → Hotkeys. Without a recording it says so and writes nothing |
| Catch me up | While recording: summarizes the last few minutes in the panel |
| Transcribe the missing parts of this note's transcript again | Replaces each `⚠ Not transcribed (…)` line with the transcript of that stretch of the recording embedded above it (see [If something goes wrong while recording](#if-something-goes-wrong-while-recording)) |
| Link transcript paragraphs to slides in this note | Adds `[[deck.pdf#page=N\|slide N]]` links to the open note's transcript where the slide changes (replaces earlier links) |
| Make a review note | Pick a course and a date range; writes `Review <from>–<to>.md` in the course folder, with the moments you marked confusing or important at the end |
| Ask about this lecture (Local Vault Agent) | Opens Local Vault Agent's chat about the open lecture note (needs that plugin) |
| Setup checklist | What is installed and what is missing, with fixes and model recommendations |
| Try a sample lecture | Writes a sample lecture note (no setup needed) |
| Report a problem | A report you review, then copy or open as a GitHub issue |
| Transcribe audio from a link (URL) | Downloads a direct link to an audio/video file and transcribes it |
| Translate the transcript of this note | Adds `## Transcript (<language>)` with the same timestamps |
| Open the backups folder | Shows the copies made before moves and renames |
| Summarize this lecture note | Re-runs the summary on the open note (Transcript, or My notes when there is no transcript, plus Slides) |
| Catch up waiting lectures now | Finishes the lectures that wait for the battery (transcript from the recording, slides, summary) right away, whatever the battery level (see [Battery](#battery)) |
| Show lectures waiting for battery | Opens the panel with its list of waiting lectures unfolded: for each lecture what is still to do, and what is being done or what it waits for. With nothing waiting, one notice says so and names the battery level as the plugin sees it |
| Start / Stop whisper-server | Manual control of the local transcription server |
| Add lecture conventions to AGENT.md | Writes the Local Vault Agent block now (it also happens on startup when the setting is on) |

### How transcription works

The audio source (microphone, the computer's output through Chromium's desktop capture, or the
two mixed in a GainNode) is captured at 16 kHz mono by an AudioWorklet. A chunker cuts the stream
into chunks of 4 to 20 seconds and each chunk is sent as a WAV file to `whisper-server`'s
`/inference` endpoint. Segments come back with timestamps and are stitched onto the recording's
timeline; Whisper's non-speech markers (`[BLANK_AUDIO]`, `(music)`) are dropped.

- **Where a chunk ends.** At a pause of 0.7 s (Settings → Recording → *Pause length that ends a
  chunk (ms)*, default 700). When the lecturer does not pause before the chunk is 20 s long
  (*Maximum chunk length (seconds)*, default 20), the cut goes to the longest gap between two
  words in the last 5 seconds, and the audio after the gap starts the next chunk. A steady sound
  has no such gap and is cut at the maximum itself.
- **Quiet voices.** A voice that stays under the fixed silence level (a distant lecturer, system
  audio turned down) is judged against the last 20 seconds of the recording itself and is
  transcribed; a steady hum is still skipped as silence.
- **The prompt.** Each request carries the course vocabulary (`Glossary: …`, at most 80 words;
  *Course vocabulary*, on by default) followed by the last 200 characters of the transcript so
  far, from a whole word on. Whisper reads at most 224 prompt tokens and drops the start of a
  longer prompt, which is why the vocabulary is capped and comes first.
- **Answers that loop.** When an answer repeats eight or more words in a row, or starts with
  five words of the prompt instead of the audio, the chunk is sent a second time with no prompt
  at all, and the second answer is used unless it loops more or starts with the same words. A
  sentence that both answers repeat alike was said twice and is kept twice.
- **Words split by Whisper.** A segment that begins inside a word ("hemoglo", then "bin") is
  glued to the one before it instead of being joined with a space.

What these do on the benchmark is under [Measured](#measured).

`whisper-server` is started as `whisper-server -m <model> -t <threads> --host 127.0.0.1
--port <free port> -l <language>` and stopped after ten idle minutes (configurable). If you set
a **remote whisper-server URL**, no process is started and that server is used instead.

### If something goes wrong while recording

- **The transcript** is written to the note every minute while recording.
- **The audio copy** (Settings → Recording → *Keep the audio*, on by default) is appended to its
  file every 5 seconds, under its final name in the attachment folder, and is embedded in the
  note from the first second. It is not held in memory until Stop.
- **Obsidian crashes or quits during a lecture.** At the next start the plugin finds the
  recording that was never closed, adds a line to the transcript that says from where on
  nothing was transcribed (`**[52:10]** ⚠ Not transcribed (52:10–end)`) and says so in one
  notice. Disabling or updating the plugin during a recording stops and saves it; after that
  nothing more is started, no summary either.
- **A request to Whisper fails twice.** The chunk is not dropped silently: the transcript gets
  `**[12:30]** ⚠ Not transcribed (12:30–12:50)`, one line for several chunks in a row.
  Summaries, translations and slide links ignore these lines.
- **Transcribe the missing parts of this note's transcript again** (command) replaces every
  such line with the transcript of that stretch of the recording embedded above it. It needs the
  saved audio: with *Keep the audio* off the lines are still written, but there is nothing to
  transcribe from. A stretch is sent in whole seconds, widened outwards, so up to a second of
  audio on either side is sent again and a word at an edge can appear twice. A stretch that
  fails again stays marked, and so do one that is too quiet to be sent and one the audio file
  does not reach (when the file ends inside a stretch, what it holds is written and the rest
  keeps a line): a line is removed without text only when Whisper heard the audio and found
  nothing said in it. A second recording in the same note made without *Keep the audio* has no
  audio to fill its lines from; they are recognised by their times starting again and left as
  they are (`release-notes/0.4.0.md` says under Limits when that cannot be seen).

None of this has been tried in a real Obsidian yet; it is covered by unit tests against a fake
recorder, file and vault. `release-notes/0.4.0.md` lists what to try by hand.

### Battery

Whisper and the chat model are what drains a laptop in a lecture, not the microphone. With the
battery saver on (Settings → Battery, on by default) the plugin looks at the battery level and
holds them back when it is low. Pressing Record always records.

- **At or below 50%: audio only.** The recording goes to its file as always, and nothing is sent
  to Whisper; whisper-server is not even started. The panel says *Recording audio only: battery
  at 42%. The transcript will be written when it is above 50%.* and the transcript gets the usual
  line for the stretch, `**[0:00]** ⚠ Not transcribed (0:00–52:10)`. The audio is kept for this
  even when *Keep the audio* is off (whenever the computer reports a real battery), because it
  is the only way back to the words.
- **The battery changes during a lecture.** Falling to 50% puts live transcription on hold from
  the next chunk on; rising to 52% takes the hold off again (two points above the threshold, so
  that a battery hovering at 50% does not switch the transcript on and off; at 51% and still
  held, the panel says *Live transcription comes back at 52%*). Stop does not transcribe what
  was held.
- **Below 80% at Stop: no summary yet.** The Summary section says *The summary will be written
  when the battery is at 80% or more.* A summary is never written from a transcript that still
  has stretches waiting, at any level: transcript first, then the summary.
- **The waiting list.** A lecture that owes its transcript, its slides or its summary is put on
  a list kept on this device (it survives restarts and plugin updates). One notice says so when
  the recording ends, and the panel shows one line for the list (below).
- **Catching up by itself.** When Obsidian starts, when the battery level changes, when a
  recording ends, and every five minutes, the plugin looks at the list: above 50% it fills in
  the transcript from the recording (the same work as *Transcribe the missing parts*), then
  matches and links slides, and from 80% it writes the summary with everything a summary after
  Stop has (the sentence in the course note, a meeting's action items, flashcards). One notice
  when a lecture is finished. Between 50% and 80% the transcript is written and the summary
  goes on waiting.
- **Two things at once.** Whisper and the chat model are two programs, so the list uses both:
  one lecture's transcript is filled in (then its slides) while another lecture's summary is
  written, the lecture that has waited longest first in each. A lecture is never in both at
  once (its summary waits for its own transcript), and two lectures in one note are never
  worked on at the same time. It stays at one of each: whisper-server holds one model and
  transcribes one thing at a time, so a second transcription would not be faster and a second
  server would take the memory twice; and the list sends the chat model one request at a time,
  and none while a request of yours is running, so one Ollama is enough.
- **While you record.** With *Catch up while recording* on (the default), the list keeps moving
  while you record into another note. The live recording goes first: a chunk of a waiting
  lecture is sent to Whisper only when no live chunk is waiting or being transcribed and the
  live transcript is at most 10 seconds behind. A live chunk that is cut while a background
  chunk is with Whisper waits for that one request. That happens often, not only on a slow
  computer (live chunks are cut at pauses, every 4 to 20 seconds), and the panel's *N s behind*
  shows it. So the wait is bounded by what a background request takes: one that took more than
  10 seconds while you record is the last one sent beside that recording, for any lecture on
  the list. A lecture that had more to send is put down until the recording has ended (what was
  transcribed is kept in the note, with a line for the rest), and no other transcript is begun
  until then. The same happens when the gate stays closed for a minute. No waiting lecture is begun while the
  live transcript is more than a minute behind or while a file is being transcribed. And a
  waiting lecture whose recording is larger than 16 MB (about 45 minutes) is not begun while
  you record at all: a recording is read and decoded in one piece, which for a whole lecture
  takes a lot of memory, and a window that dies of it would take the recording in progress
  with it. Such a lecture is begun when the recording has ended (one whose transcript was
  already being written when you pressed Record goes on). Summaries go on beside a recording
  and beside a file. A recording that is audio only (low battery, or no Whisper) holds the
  list's transcripts too. Turn the setting off and the whole list waits for the recording to
  end, as it did before 0.6.0.
- **What you start goes first.** Summarize, *Catch me up*, translating, importing notes with a
  summary and the summary after Stop take the chat model at once: a summary the list was
  writing is cancelled (that is not a failed run) and written again when yours is done. If the
  list's summary was in the note already and its flashcards were being made, only the
  flashcards are made again; the summary is not written a second time. Cancelling is closing
  the connection: Ollama stops when it notices. A known limit, accepted as it is: where the
  plugin has to reach Ollama through Obsidian's own request (the rare case that `fetch` is
  blocked), a request cannot be cancelled, so the list's summary goes on inside Ollama while
  yours is sent. For that time the model has two requests from the plugin and yours is answered
  later for it; the list's late answer is thrown away, and its summary is written again
  afterwards.
  *Transcribe the missing parts* run by hand takes Whisper in the same way. A note you record
  into, summarize or fill by hand is left alone by the list for that time, and only that note:
  the rest of the list goes on. Of a stretch the list was transcribing in that note, nothing is
  written; it starts again from its beginning afterwards. The work also stops when the battery
  falls to the threshold again, and what was transcribed up to there is kept in the note, with
  a line for the rest.
- **The list in the panel.** While lectures wait, the panel has one small line under the
  status: *2 lectures waiting · transcribing Algorithms 2026-12-03 (34%) · summarizing
  Bioinformatics 2026-12-02*, or, with nothing in progress, *2 lectures waiting for battery
  (transcript above 50%, summary from 80%)*. Click it (or press Enter on it) to unfold one row
  per lecture: what is still to do, and what is being done or what it waits for in plain words
  (*being transcribed, 12:15 of 36:00 (34%)*, *waiting for the battery to be at 80% or more*,
  *waiting for your recording or transcription to end*, *will be tried again in 10 min*). On
  the one line, a reason that holds only the lecture that has waited longest is named with that
  lecture; when all of them wait to be tried again, the minutes are those of the next attempt. The lecture's name opens its note. With an empty list there is nothing there at all.
  **Show lectures waiting for battery** opens the panel with the list unfolded.
- **Finished by hand.** *Transcribe the missing parts* and Summarize run by hand on a waiting
  lecture count: once the note has no `⚠ Not transcribed` line left, the transcript is not owed
  any more, and a summary you then write is not written a second time later.
- **Plugged in.** By default the level decides, plugged in or not: a laptop at 40% on its
  charger still records audio only until it is above 50%. Turn on *No limits while charging* if
  a charging battery should never be held back.
- **What you start yourself always runs**, whatever the level: Summarize (button and command),
  *Transcribe the missing parts*, *Transcribe an audio file* or a link (with its summary), a
  recording from the [recording inbox](#recordings-from-a-phone) on your click, *Catch me up*,
  translating, importing notes with a summary, and the API for other plugins. **Catch up
  waiting lectures now** runs the whole list at once. What of it has to wait for something you
  are doing (a recording, a summary or a question of yours to the chat model, *Transcribe the
  missing parts*) is done when that has ended, still whatever the level; that is remembered
  until Obsidian is closed, and only for the lectures that were on the list while the command
  was at work (one recorded afterwards keeps to the battery).
- **Slides in the background never ask.** With slide matching set to *Ask*, a lecture finished
  from the list gets no deck (choose one with *Choose slides for this lecture note*); with
  *Automatic* a deck is attached only when the match is clear; *Always* attaches the best match.
- **If the note is gone.** A lecture whose note was moved out, renamed outside Obsidian or
  deleted is taken off the list with one notice when its turn comes; the note is never created
  again. Until then (the battery may keep its turn away) its row in the panel says that the
  note is no longer there, and its name shows a notice saying so. A note renamed or moved
  inside Obsidian, and *Rename a course*, take the entry along.
- **If it does not get done.** A stretch the recording does not hold, or that fails again, is
  tried in at most three runs, at least ten minutes apart; then the lecture is taken off the
  list with one notice that names the note and the command to run by hand. A run in which
  Obsidian dies while the recording is being read and decoded (a very long recording may need
  more memory than there is) is counted too, so the same recording is not decoded again at
  every start. Closing Obsidian while the transcript is being written is not counted.
- **Whisper is missing or does not start.** That used to stop Record. Now the audio is recorded
  all the same (when an audio copy can be made), the panel says so, and the lecture waits on the
  same list for its transcript. On a computer without a battery the note and the panel then name
  no battery (*The summary will be written after the transcript.*, *1 lecture waiting to be
  finished*).
- **No battery, or none reported.** A desktop computer, or an Obsidian in which the battery
  cannot be read, is not restricted in any way: everything runs as before 0.5.0.

None of this has been tried in a real Obsidian, and none of it on a real battery; it is covered
by unit tests against a fake battery, recorder, vault, Whisper and chat model. In particular,
transcribing a waiting lecture while another is recorded has not been run on any computer: the
10 seconds (behind, and per background request), the 16 MB, and the minute after which a
lecture is put down, are reasoned, not measured.
`release-notes/0.5.0.md` and `release-notes/0.6.0.md` say what is assumed about real hardware
and what to try by hand.

### Long lectures

One call to the chat model carries about 102,000 characters of slide text and transcript at the
default *Context window (num_ctx)* of 32768 tokens; in the benchmark transcript that is the
first 1 h 55 min of speech. A lecture that fits is summarized in one call. A longer one is split
at paragraph boundaries into parts of at most 45,000 characters (about 50 minutes of speech).
Each part is asked for notes that cite `[mm:ss]`, and the notes are checked as they come back.
A timestamp written in another form (several in one pair of brackets, a range, round brackets,
a bare time at the end of a bullet) is rewritten to `[mm:ss]`. When fewer than three quarters
of a part's bullets cite a time, the model is shown its answer, told how many bullets lack a
timestamp and asked for that part once more, and the better of the two answers is kept. A part
is asked for at most twice, so a summary in N parts makes at most 2N + 1 calls; if the second
request fails, the first answer is kept. The lines indented under a bullet (the rest of a
wrapped bullet, bullets nested under it) count with that bullet and stay with it. The
bullets of all parts are then joined under the usual sections exactly as they were written; a
bullet that repeats an earlier one word for word is written once, and so is a term that several
parts define (the first definition is kept, unless it has no timestamp and a later one has).
One last call writes only the one-sentence summary and the review questions. The panel says
which part is being read, and when one is being read again. Whatever could not be given to the
model (slides no part had room for, a part the model returned nothing for) is listed with its
size under *Left out of this summary*, and so is a part whose notes still lack timestamps
after the second request.

Such a summary is longer than one of a short lecture: each part is asked for 5 to 10 key
points. Because the notes are joined as written, what the model gets wrong in a part stays;
only a missing timestamp is looked for and asked for again, at the cost of one more call for
that part (see [Measured](#measured)).

Flashcards after such a lecture: the call that answers the review questions gets the
transcript cut to what fits, as before, and answers "Not covered" for a question about the
rest. Those questions, and only those, are asked once more in a second call that reads the
notes of the summary, which cover the whole lecture. A card from the second call rests on the
notes, so it repeats what a note got wrong. In the benchmark transcript whose last half hour is
a topic of its own, the single call made 3 of 5 cards, none of the 2 about that half hour, and
the two calls made 5 of 5 (`bench/0.4.0-flashcards-lc-summary-tail-joined.md`, one run); where
the cut transcript still holds every topic, both make 5 of 5 cards in one call
(`bench/0.4.0-flashcards-sum2-a.md`). Whether an answer is right was read by eye, not checked.

### Measured

`npm run bench:transcribe` runs the plugin's own chunker, prompt and request code against a real
whisper-server on 19 synthetic recordings (100.6 minutes, 15,420 words: three lecture scripts
spoken by Windows' speech synthesiser at several rates, without pauses, with room noise, and
quiet). Synthetic speech is cleaner than a lecture hall, so these error rates are for comparing
versions and are not accuracy on real lectures. Model `large-v3-turbo`, NVIDIA RTX 5070, default
settings; each pair is course vocabulary on / off.

| | 0.3.3 (`bench/0.3.3-baseline-gpu.md`) | 0.4.0 (`bench/0.3.3-final.md`) |
|---|---|---|
| Word error rate | 11.36% / 8.32% | 1.26% / 1.43% |
| Technical terms written correctly | 89.7% / 88.7% | 97.4% / 96.8% |
| Error rate of the words around a cut at the maximum chunk length | 21.8% / 21.6% | 2.1% / 3.4% |
| Words Whisper added in runs of 8 or more (loops) | 452 in 20 runs / 140 in 4 | 8 in 1 / 8 in 1 |
| Words written in two pieces ("euk aryotes") | 63 / 64 | 3 / 3 |
| The lecture recorded 30 dB down, 552 words | all skipped as silence | 0.54% word error rate |

The result files carry 0.3.3 in their names because that was the version in the manifest when
they were measured. The 552 skipped words of the quiet lecture are 3.58 points of both 0.3.3
word error rates. The 3 words in two pieces that remain are the number 20,000, which Whisper
split after "20" between two segments; the note joins it without a space, so it reads
"20,000". The difference in technical terms between vocabulary on and off (97.4% against 96.8%)
is 9 of 1,498 occurrences; in `bench/0.3.3-cuts.md` it is 2 occurrences the other way. The same
transcription code run twice, an hour apart (`bench/0.3.3-merged.md`
and `bench/0.3.3-final.md`), wrote the same transcript for every recording, so every accuracy
figure is the same in both; the speed of a single recording differed by up to 3.8% and the
speed over the whole corpus by less than 0.1% (33.2 / 34.1 times real time). There are one or
two runs per version, and the eight real recordings in the test vault have no reference text,
so nothing here measures real speech. `bench/README.md` has the method, what each change did on
its own, and the limits.

Long lectures (`npm run bench:summary`, qwen3.5:9b): a 2 h 30 min transcript built from the
benchmark's transcripts, summarized in parts three times with this code
(`bench/0.4.0-sum2-a.md`, `-b`, `-c`). The ranges over the three runs: 6 to 7 calls and 71 to
91.9 s; 126 to 137 bullets (review questions aside), of which 0 to 1 have no timestamp; 121 of
126 to 133 of 137 citations supported by the transcript at the cited time (96.0% to 97.1%);
49 to 57 citations in the first third of the lecture, 27 to 28 in the second and 48 to 53 in
the last (47 to 57, 24 to 26 and 45 to 52 of them supported); 21 to 24 citations (18 to 23
supported) past 1:55:27, where the single call of 0.3.3 stopped reading; no term defined twice
among 30 to 35 by the comparison the join itself makes (in `-b`, "eigenfunctions" and
"eigenfunction" are still two bullets, and so are "wave function" and "wave function (psi)").
In every run the notes on the second part first came back with too few
timestamps and were asked for again (in one run those on the first part too), and the second
answer had them. That single call took 23.1 s in an earlier run and cited 40 places, all
supported, none past 1:55:27 (`bench/0.3.3-merged-summary.md`).

Before the notes were checked, two runs of the same summary on the same transcript differed
like this: `bench/0.3.3-lc-summary-thirds-joined.md` had a timestamp on all 121 bullets (117
supported) and no term twice among 28, in 5 calls and 69.2 s; `bench/0.3.3-merged-summary.md`
had 141 bullets of which 47 had no timestamp, nothing cited between 3:10 and 1:19:57, 87 of 94
citations supported and 11 of 34 terms defined twice, in 5 calls and 64.5 s. Three runs are a
small sample of a model that varies from run to run, on one synthetic transcript; in all eight
runs of this transcript with joined notes nothing in the first part is cited after 3:10 of its
37 minutes (`bench/README.md` says why that says little about a real lecture).

### Notes typed while recording

The box *Type a note…* is in the panel only while a recording runs or is paused. Enter adds the
line; the box is hidden again when the recording ends. What is still in the box then, typed and
not entered, is added first, however the recording ends: the panel's Stop button, the *Stop
recording* command or its hotkey, a stop on its own (silence, the maximum length, the computer's
sleep, a lost microphone), closing the panel, or turning the plugin off.

- **The time** is the recording time when you began to type the note, not when you pressed Enter:
  the lecturer says something, you start typing, and Enter comes ten or twenty seconds later. If
  you empty the box and start again, the time starts again; if you leave a few words in the box
  for more than a minute and then go on, the time is when you went on. In the transcript the line
  stands after the paragraph that was being spoken, like a ⭐ mark. During a pause it gets the time
  the recording stands at.
- **It works without a transcript.** While the battery saver records audio only (or Whisper did
  not start), the note is written all the same, between the `⚠ Not transcribed` lines, and it
  stays where it is, as you typed it, when the transcript is written from the recording later
  (by the waiting list or by *Transcribe the missing parts*); nothing of it is sent to Whisper or
  taken for speech. After that it can stand up to one chunk (20 seconds by default) later than
  the paragraph it belongs to. In the panel the box sits below the line of waiting lectures, whose
  rows scroll in a box of their own when unfolded, so neither hides the other.
- **What is written.** One line: line breaks and tabs become spaces, and the text is cut at 500
  characters. `**`, `[`, `]` and times like `[12:30]` stay as you typed them. `%%` and `$$` are
  written `% %` and `$ $`, because in Obsidian they would hide or garble everything below them.
- **It is yours, not the lecture's.** The summary gets the line and is told that you flagged the
  moment and that the words are yours, so "this is on the exam" can be said with the material it
  is about and is never given as something the lecturer said. Flashcard answers, the translated
  copy, slide matching, slide links, question detection and `api.transcript()` leave typed notes
  out; *Transcribe the missing parts again* writes around them; a note does not count as speech
  when the plugin decides whether a transcript is long enough to summarize. The block that *Add
  lecture conventions to AGENT.md* writes for Local Vault Agent now says that `✏`, `⭐` and `❓`
  lines are yours and not the professor's (an existing block is replaced the next time the plugin
  writes it, or when you run the command).
- **It is saved at once.** The note is written into the lecture note when you press Enter, not at
  the next minute, and it is also kept in the plugin's small record of the open recording. If
  Obsidian crashes, the next start puts back any typed note that had not reached the lecture
  note, in front of the `⚠ Not transcribed` line for the rest of the recording.

*Insert the current recording time* is for writing in the note itself: it puts `**[23:10]** ` at
the cursor of the note you are editing. The time is clickable when that note holds the recording
(the lecture note does, from the first second, whenever the audio is kept). Type under *My notes*:
the *Transcript* section is rewritten while the recording runs, and what you type there is lost.

### Limits of the question detection

There is no speaker recognition. A paragraph is marked `**Q:**` when it is short (3 to 45 words),
ends with "?", starts after a pause of more than 2.5 s, is not a stock check-in ("Any
questions?", "Does that make sense?", "Is that clear?") and is followed by another paragraph.
So a question the lecturer puts to the room can be marked too, a student's question that Whisper
merges with the answer (no pause between them) is missed, and so is a question the microphone
barely picked up. The summary is told the marks are a guess and keeps only real questions under
*Questions from class*. Turn it off under Settings → Recording → *Mark questions from class*.

### Limits of the deadline list

The lines added to a course note's *TODO* list are the bullets the model wrote under
*Announcements and deadlines*, copied as they are. The plugin does not read dates, set due dates
or reminders, and a deadline the summary missed or got wrong is missed or wrong in the list too:
the `[mm:ss]` on each line is there so you can check it against the recording.

A bullet is not added when one of these holds:

1. the *TODO* list already has a line with the same words (the time, the link back, capitals,
   punctuation and spacing are not compared; a link in the text counts by the words it shows, so
   "chapter [[Ch5]]" and "chapter [[Ch6]]" differ), unless that line is ticked and links back to
   another lecture: that deadline is done, and the same words in a later lecture ("Quiz on
   Friday" in week 1 and again in week 2) are a new one;
2. the *TODO* list has a line that links to this lecture (also in the shorter form Obsidian
   writes after a rename) and carries the same time (the same announcement, worded differently by
   a second summary);
3. an earlier summary of this lecture already listed it, by the same two tests: the summary that
   is being replaced, and every summary of the lecture whose deadlines were offered since 0.7.0
   (the plugin keeps their words and times on this computer, outside `data.json`, for the last
   400 lectures, and follows a renamed note). It was offered then, so if it is not in the list
   now, you removed it, even when a summary in between left it out.

What follows from that:

- A summary that words an announcement differently **and** cites another paragraph for it adds
  it a second time.
- An announcement found only by a second summary, in a paragraph an earlier line of this lecture
  already cites, is not added. It is in the summary.
- While a line of an earlier lecture is not ticked yet, a later lecture's line in the same words
  is not added beside it ("Quiz on Friday" while last week's quiz is still open). The later one
  counts as offered for its lecture, so tick or delete the old line and add the new one by hand.
- The record behind rule 3 is on this computer: on another device that syncs the vault, an item
  you deleted can come back with a summary whose predecessor left it out.
- A lecture summarized before this version, or while the setting was off, gets no deadlines for
  the bullets its old summary already had when you summarize it again (rule 3 cannot tell that
  they were never added). Clear its *Announcements and deadlines* section first, or copy the
  lines by hand.
- A summary from the [waiting list](#battery) asks before it writes the course note, like every
  write of the list: if its work is stopped after the summary is in the lecture note and before
  the deadlines are added (you start recording into that lecture, the battery falls, or the note
  is gone), the
  course note is not touched. The next summary of that lecture, the list's or yours, then adds
  them, because the plugin remembers that they were never offered. That is remembered until
  Obsidian is closed (it follows the note when you rename it); after a restart rule 3 takes
  them for offered, as above.
- A note with two recordings has two sets of times that both start at 0:00, so rule 2 can take
  an announcement of the second for one of the first.
- The section is found by its English heading. If the model writes the heading in another
  language, nothing is added. "None" is recognized in English and as a single word in a few
  other languages.
- In the "Sections in the course note" layout the list is the *TODO* section of the note that
  holds the lecture's date section, and the link back points at that date heading.
- Meetings are not affected: their *Action items* go to the list as before.

### API for other plugins

`app.plugins.plugins["lecture-companion"].api` (Local Vault Agent uses it):

```ts
interface LectureCompanionApi {
  version: 1;
  /** Course and meeting-series names (Canvas courses under their vault names, typed courses, folders). */
  courses(): string[];
  /** Per-lecture notes `<folder>/<course>/YYYY-MM-DD.md`, oldest first. `sentence` is the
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

The waiting list (see [Battery](#battery)) does not see what goes through this API. A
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

## Settings worth knowing

- **Course files (optional)** — choose *None*, *Canvas LMS* or *Moodle*. Moodle needs your site
  address and a token: Moodle → your profile → Preferences → **Security keys** → the key of
  *Moodle mobile web service* (present when your school allows the Moodle app); otherwise ask
  the Moodle administrator for a web service token. Only read-only functions are used (site info,
  your courses, course contents), and the token is added to file downloads, never written to a note.
- **Chat model server** — *Ollama* (default) or *OpenAI-compatible*. For the latter set the server
  URL (LM Studio `http://localhost:1234`, llama-server `http://localhost:8080`, Jan
  `http://localhost:1337`, vLLM `http://localhost:8000`), the model name as the server lists it
  (**Test** shows them) and, only if the server needs one, an API key. Set the context length when
  you load the model in that server; *Context window* applies to Ollama only.
- **Summary language / Translate transcripts to** — empty summary language keeps the lecture's.
- **Add deadlines to the course TODO list** (Summaries) — on by default. After a lecture's
  summary, also one written later by the waiting list, its *Announcements and deadlines* go to
  the course note's TODO list; see [Limits of the deadline list](#limits-of-the-deadline-list).
- **Context window (num_ctx)** (Summaries and chat model) — tokens the model may read, default
  32768. A lecture that does not fit one call is summarized in parts, see
  [Long lectures](#long-lectures).
- **Threads** — 0 uses one thread per physical core, which is what whisper.cpp runs fastest
  with; adding hyper-threads makes it slower. If the transcript keeps falling behind on a CPU
  build, switch to `large-v3-turbo-q8_0` (about 1.5× faster, nearly the same accuracy) or
  `large-v3-turbo-q5_0`, or use the CUDA build on a PC with an NVIDIA card.
- **Stop automatically** — two safety nets for forgotten recordings. *Stop after* (default
  180 min) is a hard limit; *Stop after silence* (default 15 min) stops when nobody has
  spoken for that long, so set it longer than the quiet stretches in your classes. Closing the
  laptop lid also ends the recording: when the machine wakes, the plugin notices the clock
  jump, stops, finishes the transcript and writes the note. A microphone being unplugged does
  the same.
- **Battery** — *Battery saver* (on by default), *Transcribe live above (%)* (default 50; live
  transcription only while the battery is above this, 0 = always), *Summarize from (%)*
  (default 80; the summary after Stop only at this level or above, 0 = always) and *No limits
  while charging* (off by default: the level decides also on the charger). The first row shows
  the battery as the plugin reads it. With the saver on and a battery in the computer, the audio
  is kept even when *Keep the audio* is off. *Catch up while recording* (on by default): waiting
  lectures are still finished while you record. A chunk of theirs is sent to Whisper only while
  no live chunk is waiting, so a live chunk can be later by one background request; off, the
  list waits until the recording has ended. See [Battery](#battery).
- **Recording the same lecture twice** appends to the Transcript section rather than
  replacing it, so a quick test recording before class does not wipe the real one.
- **Attachment folder** — recordings and downloaded decks go to `Courses/<course>/attachments`
  by default (`{{notefolder}}/attachments`). Set any vault path, or leave it empty to follow
  Obsidian's "Default location for new attachments". Obsidian cannot embed files from hidden
  (dot) folders, so the folder is a normal one; collapse it in the file explorer.
- **Recording inbox folder** (Recording section) — empty by default, which is off. A vault folder
  where recordings from a phone arrive; each new audio file is offered for transcription into the
  course the weekly schedule has at that time, and moved to the course's attachment folder
  afterwards. See [Recordings from a phone](#recordings-from-a-phone).
- **Course names** — notes are filed under `Courses/<name>/…`. By default `<name>` is the
  course's full Canvas title ("Fall 2026 BIOINFORMATICS (CSCI-578-A, …)"). To use a short name
  instead, either:
  1. type it in the panel's course box when you record or import (if it matches a Canvas course,
     the pairing is saved for you, also when what you typed is the course code), or
  2. go to Settings → Lecture Companion → *Course names in the vault* → **Load courses**, and type
     the name you want next to each Canvas course (leave blank to keep the Canvas title).

  The course box then lists each Canvas course under its vault name, so a renamed course appears
  once, not as both the Canvas title and the short name.
- **Hiding courses** — enrolled in something you will never record (a department shell, a
  section you were added to by mistake)? Under *Course names in the vault*, press the eye
  button next to it. The course leaves the course list, is never matched to a typed name, and
  is skipped by the daily pull; press the eye again to bring it back.

  Change a name later and new notes follow it; existing folders are not renamed (rename them in
  Obsidian's file explorer, which updates the links). The raw list underneath holds the same
  mapping as `canvas id = name` lines, for copying between machines.
- **Course vocabulary** (Whisper section) — on by default. *Extra vocabulary* takes lines like
  `Machine Learning = Prof. Nguyen, Kullback-Leibler`; a line without `=` applies to every course.
- **Class reminders** — *Weekly class schedule* takes one class per line, `Course = days
  start-end`: `Machine Learning = Mon Wed Fri 10:00-10:50`, `Algorithms = TTh 2pm-3:15pm`
  (`MWF`, `TR`, `Tue/Thu` work too). *Use the Canvas calendar* adds timed events of 20 minutes to
  4 hours from your courses' Canvas calendars (many courses do not put class meetings there).
  The prompt shows a couple of minutes before the start (*Ask this many minutes before*), once per
  class, and not while something is recording.
- **Link the transcript to the slides** (Canvas section) — on by default; runs after slides are
  matched or chosen. A paragraph too unlike every slide gets no link, and going back to an
  earlier slide is allowed but costs more than moving on, so one passing mention does not
  produce a link to an old slide.
- **Tell Local Vault Agent about lecture notes** — on by default; only does anything when
  `AGENT.md` exists in the vault root, and never writes outside its
  `<!-- lecture-companion:start -->` … `<!-- lecture-companion:end -->` markers. The block
  follows the *Course folder*, *Layout*, *Date heading* and *Meeting folder* settings; press
  **Update now** (or run *Add lecture conventions to AGENT.md*) after changing them.

## Troubleshooting

| Symptom | What to check |
|---|---|
| **Detect** says *Not found* | whisper.cpp is not installed, or is somewhere the plugin does not look. Paste the full path of `whisper-server.exe` (or `whisper-server`) into *whisper-server binary*. |
| **Start** fails with *"The Whisper model is not downloaded yet"* | Click **Download model** and wait until the status says *Installed*. Each model id has its own file; switching the dropdown to a model you have not downloaded needs another download. |
| **Start** fails with *"whisper-server exited (code …)"* | Settings → Server → **Show log**. Common causes: a corrupt model file (delete it from `.obsidian/plugins/lecture-companion/models` and download again), or antivirus blocking the executable. |
| Server stays on *Loading model…* for a long time | Large models take 10–60 s to load from a slow disk the first time; the plugin waits up to two minutes. A smaller model (`large-v3-turbo-q8_0`, `small`) loads faster. |
| Record button does nothing / *"Could not start: Permission denied"* | Obsidian was refused microphone access. Windows: Settings → Privacy & security → Microphone → allow desktop apps. macOS: System Settings → Privacy & Security → Microphone → Obsidian. |
| Transcript falls further and further behind | The CPU cannot keep up with the model. Use `large-v3-turbo-q8_0` or `small`, make sure *Threads* is 0 (one thread per physical core), and close other heavy programs. The bar turns orange when the lag passes a minute. |
| The live transcript is some seconds behind while the panel says a waiting lecture is being transcribed | Whisper does one thing at a time, so a live chunk waits for the one chunk of a waiting lecture that is already with it. That happens often, on any computer; a background request that took more than 10 seconds is the last one sent during that recording. If that is more than you want, or the live transcript keeps falling behind, turn off Settings → Battery → *Catch up while recording*: the list then waits until the recording has ended. |
| Transcript is empty while the audio level moves | Wrong microphone selected (Settings → Recording → Microphone), or the language setting does not match the lecture (`auto` detects it). |
| A line `⚠ Not transcribed (12:30–12:50)` in the transcript | Whisper did not answer for that stretch, or the recording was cut off. Open the note and run **Transcribe the missing parts of this note's transcript again** (needs *Keep the audio*). |
| No live transcript; the panel says *Recording audio only: battery at …%* | The battery saver: at or below 50% only the audio is recorded, and the transcript is written from it once the battery is above 50% (see [Battery](#battery)). To have it now, run **Catch up waiting lectures now** after Stop; to change the levels or turn it off, Settings → Battery. |
| No summary after Stop; the Summary section says it *will be written when the battery is at 80% or more* | The battery saver again. Click **Summarize** to write it now, or wait: it is written by itself at 80%. |
| An audio file was saved although *Keep the audio* is off | With the battery saver on and a battery in the computer, the recording is always kept: transcription may be held back at any point of a lecture, and the audio is the only way back. Turn the battery saver off to record without audio. |
| Notice *"The audio copy could not be written to …"* | Something else holds the recording's file (a sync client, a virus scanner). The audio waits in memory and is written when the file can be reached again; if it still cannot at Stop, the plugin tries for about two seconds more and then says how much is missing. |
| *"This computer's audio"* fails with *"macOS does not let apps record…"* | Chromium cannot capture system audio on macOS. Install [BlackHole](https://existential.audio/blackhole/) (free), make a Multi-Output Device with it and your speakers, pick BlackHole under *Microphone* and set the source back to *Microphone*. |
| *"This computer's audio"* fails with *"…does not expose the desktop capturer"* or *"no audio track"* | Pick a loopback device under *Microphone* instead: Windows *Stereo Mix* (enable it under Sound → Recording devices) or VB-Cable; Linux the PulseAudio/PipeWire *Monitor of …* device. |
| Zoom or Teams audio is transcribed but your own voice is not | The source is *This computer's audio*, which hears only what the computer plays. Choose *Both* to add the microphone. |
| Summary fails with *"Cannot reach Ollama"* | Ollama is not running (`ollama serve`), or the URL points to another machine that is not reachable. Click **Test** next to the Ollama URL. |
| Summary fails with *"Model … is not installed"* | The model in Settings → Summaries is not pulled on that Ollama. Run the command in the message, e.g. `ollama pull qwen3.5:9b`, or pick one of the models **Test** lists. |
| Pull says *unauthorized* / *no permission* for a course | The course hides its Files tab from students. The plugin then falls back to files attached to Modules and files linked from the course's Pages (e.g. a "slides" link on a weekly page), which are readable when published. Slides posted only in Announcements are not collected yet. |
| Pull finds nothing although slides were posted | The file was uploaded on another day than you pulled for. Raise *Look back (days)* in the Canvas settings, or use *Pull course slides for a date…*. |
| Summary says the transcript is empty | The Transcript section holds only placeholders or an audio embed. Record first; a very short test recording with no speech produces no transcript. |
| Canvas **Test** says *rejected the access token (401)* | The token was pasted incompletely or has expired. Generate a new one in Canvas and paste it again. |
| Canvas **Test** says *not found (404)* | The Canvas URL is wrong. It must be the address you log in at, e.g. `https://school.instructure.com`, with no path after it. |

## Privacy and network use

This plugin makes network requests only to:

- the **Canvas URL** you configure, with your access token, to list courses (with their
  teachers' names, for the Whisper vocabulary) and files, download the files you asked for, and,
  when class reminders use the Canvas calendar, read today's calendar events;
- **huggingface.co**, only when you click *Download model*, to fetch the Whisper model you chose;
- the **Ollama URL** or **OpenAI-compatible server URL** you configure, sending the transcript and
  slide text for summarizing (and the last few minutes of the live transcript when you press
  *Catch me up*, and the transcript when you translate it); *Download* in the setup checklist asks
  Ollama to pull the model;
- the **Moodle URL** you configure (instead of Canvas), with your token, to list your courses and
  their files and download the ones you asked for;
- a **link you paste** into *Transcribe audio from a link*, to download that file;
- **`127.0.0.1`** (the local `whisper-server` it started) or the **remote whisper-server URL**
  you configure, sending recorded audio for transcription.

It never contacts any other host and collects no telemetry. Audio is captured only while you
record and is stored only in your vault (if *Keep the audio* is on). The Canvas token is saved
in this plugin's `data.json` inside your vault's configuration folder, like other plugin
settings; do not sync that folder to places you do not trust.

The plugin **runs local programs**: `whisper-server` from whisper.cpp, at a path you install
or choose, and, to turn PowerPoint decks into PDFs, PowerPoint (through PowerShell COM
automation, hidden) or LibreOffice (`soffice --headless`) when either is installed. It is started with the arguments above and nothing else; it listens on localhost
only. The plugin never downloads or updates executables itself. On Windows it can open a
PowerShell window running the bundled installer script (`scripts/install-whisper-windows.ps1`)
when you click *Install*; the script fetches the pinned official whisper.cpp release from
GitHub, checks its SHA-256 and unpacks it under your user profile. You start it, you can read
it, and you can close it.

Releases are built by GitHub Actions from the committed lockfile and carry
[artifact attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds).

## Mac (Apple silicon)

Install whisper.cpp with Homebrew (`brew install whisper-cpp`): on M1 and later its build uses the
GPU through Metal, so even `large-v3-turbo` runs several times faster than real time and keeps up
live. The plugin finds it in `/opt/homebrew/bin` on its own. The setup checklist counts unified
memory when it suggests a chat model (about 60% of it is usable by the model). On an Intel Mac the
Homebrew build runs on the CPU; choose a quantized model (`large-v3-turbo-q5_0`) if it falls behind.

## Mobile

Lecture Companion is desktop-only (`isDesktopOnly`). It starts a local program (whisper-server),
reads models and runs converters through Node.js, none of which exists in Obsidian mobile, and the
plugin's code imports those Node modules when it loads. Notes it wrote work on mobile like any
other notes; clicking a timestamp to play the recording needs the desktop app.

## Beta versions (BRAT)

Betas are GitHub pre-releases tagged like `0.3.1-beta.1`, built by the same workflow as releases.
To test one, install [BRAT](https://github.com/TfTHacker/obsidian42-brat), choose *Add beta plugin*
and enter `TonyPeonio/obsidian-lecture-companion`. To publish one (maintainer): set the version in
`manifest-beta.json` (create it as a copy of `manifest.json`; `manifest.json` keeps the stable
version, so the community store never offers a beta), commit, then
`git tag -a 0.3.1-beta.1 -m "Lecture Companion 0.3.1-beta.1"` and push the tag. The workflow checks
the tag against `manifest-beta.json`, marks the release as a pre-release and attaches
`manifest-beta.json` as its `manifest.json`.

## Development

```bash
npm install
npm run dev     # watch build → main.js
npm test        # unit tests (vitest): chunker, pipeline, whisper client/server manager, Canvas, extractors, notes
npm run build   # type-check + Obsidian review lint + production bundle
npm run e2e:obsidian   # end-to-end tests in a real Obsidian (downloaded into .obsidian-cache): course rename, course-note migration, clickable timestamps, sample, import
npm run check-summaries -- <vault folder>   # faithfulness: does every [mm:ss] a summary cites point at a transcript paragraph within 20 s that shares a content word? Prints precision per note; fails below 90%
npm run bench:transcribe -- --tag=<name>    # transcription benchmark against a real whisper-server: word error rate, term recall, speed, chunk boundaries (uses the GPU or every core for minutes; see bench/README.md)
npm run bench:summary                       # long-lecture summary check against Ollama, in parts and by the old single call (needs a transcription benchmark run in .bench-cache; see bench/README.md)
```

`src/core/` has no Obsidian or Node imports; process control, HTTP, file system and pdf.js are
injected (`src/node/deps.ts`, `src/main.ts`) and faked in tests. `src/recorder.ts`,
`src/session.ts`, `src/view.ts`, `src/settings-tab.ts` and `src/main.ts` are the Obsidian layer.

To release: bump `version` in `manifest.json` and `package.json`, add the version to
`versions.json`, write `release-notes/<version>.md`, commit, then push a tag named exactly
`<version>`.

## Acknowledgements

- [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT) by Georgi Gerganov and contributors.
- [fflate](https://github.com/101arrowz/fflate) (MIT) for reading .pptx files.

## License

MIT
