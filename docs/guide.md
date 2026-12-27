# Guide

Everything Lecture Companion does, in detail. For a first look, read the [README](../README.md);
to set it up, [Installing](install.md).

- [Features in detail](#features-in-detail)
- [First run](#first-run)
- [Recording a lecture](#recording-a-lecture)
- [Remote and recorded lectures](#remote-and-recorded-lectures)
- [Already have a recording?](#already-have-a-recording)
- [Captions and transcripts you already have](#captions-and-transcripts-you-already-have)
- [Recordings from a phone](#recordings-from-a-phone)
- [Already have notes from class?](#already-have-notes-from-class)
- [Meetings (work, clubs, 1:1s)](#meetings-work-clubs-11s)
- [Commands](#commands)
- [How transcription works](#how-transcription-works)
- [If something goes wrong while recording](#if-something-goes-wrong-while-recording)
- [Battery](#battery)
- [Long lectures](#long-lectures)
- [Flashcards and Anki](#flashcards-and-anki)
- [Notes typed while recording](#notes-typed-while-recording)
- [Limits of the question detection](#limits-of-the-question-detection)
- [Limits of the deadline list](#limits-of-the-deadline-list)
- [Settings worth knowing](#settings-worth-knowing)

## Features in detail

- **Live transcription with progress.** Audio is sent to Whisper in short chunks at natural
  pauses, so text shows up seconds after it is said. A progress bar shows how far the
  transcript is behind the recording, and the mic level, so you know it is working.
- **Multithreaded, no Docker.** The plugin starts `whisper-server` from whisper.cpp itself,
  using every CPU core, and stops it again when idle. Or point it at a whisper server you
  already run elsewhere.
- **Slides from Canvas.** One command fetches today's new PDF/PPTX files from every active
  course, saves them next to the note, embeds them, and extracts their text so the summary
  can use it.
- **One note per lecture.** `Courses/<course>/<date>.md` (you may give it a title of its own later) with Slides, Summary, Transcript and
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
  so new lectures and slide pulls use it. The weekly class schedule and the extra vocabulary follow
  the new name as well (the vocabulary not to a name with a `=` in it: that setting cannot hold
  one). With a note of the course open, the command starts with the full name that the course has in
  its notes and settings, also when the folder cannot hold it (`CS 101: Intro` is in
  `CS 101- Intro`). Notes and settings that have the folder's name instead are renamed as well. Two
  courses can share a folder, as `Intro to C#` and `Intro to C` do. With names like these, only what
  has the name in the window is renamed when your course site has an `Intro to C`, when one of the
  settings has both, or when the site cannot be reached: check in the window which of the two it is.
  The folder moves with the notes of both. A note you set for a course under *Course note
  overrides* stays the one its lectures go into, also when it moves with the folder. For this, the
  rename can add a line with the number that the course has at your course site. Check the setting
  after the rename if your course site could not be reached, or if the old or the new name is (or
  resembles) that of another course, too. A course cannot be renamed while it is being recorded.

  To make room for this year's course, rename last year's of the same name (`Biology` to
  `Biology 2025`). Do it before this year's first lecture: once it is in last year's notes, all of it
  is renamed as one course. Slides alone do not count as a lecture in the first two months of the
  course, but those that are in last year's notes already stay there. Last year's notes, and the note
  you set for them, go with the new name. This year's course keeps the old name and its slides, and
  starts with a note of its own. The plugin takes a course for this year's when it begins at your
  course site more than two months after the last lecture in your notes; the notice after the rename
  then says that the name stays with it. If the two are one course for you, rename it once more to
  the same new name, before its next lecture or slides.

  When your course site gives no dates, or does not have this year's course yet, a lecture under the
  old name gets a new note if it is more than two months after the last one. But without dates, this
  year's slides can still go to last year's notes: check the name of the course in the settings.

  Class times stay with the old name when that notice comes and the last lecture was more than two
  months ago. Otherwise they go with the new name: put the old name back in the weekly class schedule
  then.
  Recordings named after the course are renamed too, and
  every note in the vault that embeds or links one follows it: `![[name]]`, `[[folder/name|label]]`,
  `[[name#t=90]]`, `[[name\|label]]` in a table, and markdown links (`![](name%20x.webm)`,
  `[text](<name x.webm>)`), in any letter case. A name inside a code block or inline code is left
  as it is. A note that cannot be read or changed is skipped and named in the notice.
- **Summaries that cite timestamps.** Key points, definitions, formulas, announcements and
  questions from class, each pointing back to `[mm:ss]` in the transcript. Small chat models leave
  the times out, and larger ones now and then give a wrong one; the plugin fills in and corrects
  them (see [Where the times come from](#where-the-times-come-from)). A lecture too long for
  one call to the model is read in parts and nothing is cut without a word (see
  [Long lectures](#long-lectures)). Summarized again, the new summary takes the old one's place: what you
  typed below the old one is moved to *My notes* first, changes inside it are replaced.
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
- **Flashcards (opt-in).** Turn on **Flashcards after each lecture** under Settings →
  Summaries and each summary is followed by one more model call that answers its review
  questions from the transcript. The answers are written to a `## Flashcards` section as
  `Question::Answer` lines under a `#flashcards` tag, the single-line format of the
  [Spaced Repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition) plugin, so the
  note reviews itself. Re-summarizing replaces those cards, not the ones you write there yourself;
  questions the transcript does not answer get no card. What the call reads after a lecture too long for one call is under
  [Long lectures](#long-lectures).
- **Course vocabulary for Whisper.** Before each chunk, Whisper is told the words of the course:
  the course name and code, its teachers (from Canvas), distinctive terms from this lecture's
  slides (or the last lecture's), terms defined in recent summaries, and any words you add in
  settings, meant to get names and jargon ("Kullback-Leibler", your professor's name) spelled
  right. On the benchmark's synthetic lectures the measured difference is small: 97.4% of the
  technical terms are written correctly with it and 96.8% without, 9 of 1,498 occurrences, and
  in one earlier result file it was 2 occurrences the other way (see [Measured](measured.md)).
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
  [API](api.md) that Local Vault Agent uses to list lectures, read transcripts and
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
- **Languages.** Summaries [in the lecture's language](#the-language-of-a-summary) or one you choose
  (*Summary language*), and
  **Translate the transcript of this note** adds a translated copy with the same timestamps
  under its own heading, to read side by side.
- **The plugin in your language.** The setup, the panel, the settings, the slide picker, most messages, and
  the names of the commands follow the language Obsidian is in: German, Spanish, French, Portuguese (Brazil),
  Chinese (simplified) or English. The messages of a few commands (renaming a course, review notes,
  translating a transcript), the report and the headings in a note (*My notes*, *Transcript*, *Summary*) are
  English in every language. This guide names settings by their English names. Corrections and further
  languages are welcome: [how to](development.md#translations).
- **Transcribe from a link.** Paste a direct link to an audio or video file (a lecture-capture
  download, an `.mp4` on a course page) and it is downloaded and transcribed like a file. Streaming
  sites (YouTube, most lecture-capture players) do not give such a link; download the recording
  there, or record the computer's audio while it plays.
- **Battery saver.** On a laptop that is running low, Record still records the audio, but
  Whisper and the chat model wait: live transcription runs only above 50% battery, and the
  summary after Stop is written only at 40% or more (80% when you had the plugin before 0.9.0).
  Work that a speech service or another computer does is not held back. The lecture goes on a waiting list and is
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

## First run

Open the panel (microphone in the ribbon). The **setup checklist** opens once. It asks which language
your lectures are in, which is what speech is then written down in, and shows, live,
what is installed and what is missing. **Set it up for me** gets all of it after one question that
names every download: it opens the whisper.cpp installer (Windows) or copies the command for
Terminal (macOS), downloads the Whisper model, and has Ollama download the chat model. It sees by
itself when a program has been installed, and goes on when you close the checklist; **Stop** ends it.
Each part also has a button of its own: whisper.cpp (Install /
Detect), the Whisper model (Download), the chat model server (Ollama or an OpenAI-compatible one)
and the chat model (Download through Ollama, with progress), and the optional course site. It
recommends models for your computer (NVIDIA GPU and its memory, Apple silicon, CPU cores, RAM).
**Test** transcribes a few seconds and says whether the Whisper model keeps up with speech here; a
recording measures it too. Where a small model leaves enough room for a large one, the
checklist offers that one: it is better with noise, accents and languages other than English, and
uses more battery (see [Measured](measured.md)).
Want to see what you get before installing anything? **Try a sample** writes a sample lecture
(transcript with marks and a question from class, a small slide deck, links from the transcript
to the slides, and a summary) under `Courses/Sample course`. Reopen the checklist any time with
the command **Setup checklist** or from Settings → Help.

## Recording a lecture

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
   course and press record): the panel clears and the previous lecture stays in its note. You need not
   wait for the last lecture: **record** works while it is still transcribed, matched with its slides or
   summarized, and the [waiting list](#battery) finishes it beside the new recording. When a lot is still to
   be transcribed after Stop, the panel says about how many minutes it takes, and **In background** hands
   the rest to that list so that the panel is free. The computer is kept from going to sleep while a
   lecture is finished, as long as the Obsidian window can be seen.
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
   - When no file fits the lecture, none is ticked: its slides may not be on the site yet. Press *Skip* and
     choose them later. The first time, every file of the course is read, which can take some minutes; the
     message counts them.
   - **Choose slides for this lecture note** re-runs the picker on any lecture note and
     replaces its Slides section (then run *Summarize this lecture note*).
   - **Pull today's course slides** / the **download** button fetch files changed in the
     look-back window without a transcript; the picker then ranks by deck-likeness only.
     *Pull slides automatically once a day* does this at startup.
   - **PowerPoint decks become PDFs** when PowerPoint (Windows) or LibreOffice is installed,
     because Obsidian renders PDFs inline but only links a `.pptx`. Text is still extracted from
     the original. Turn it off, or keep the `.pptx` too, under Settings → Slides; **Convert
     PowerPoint decks in this note to PDF** converts decks attached earlier.
   - Decks are downloaded once for matching and their text is cached in the plugin folder
     (`slide-cache.json`), so later matches are instant.
   - **Slides you have yourself** work without any course site: drag a PDF or PowerPoint file into the
     *Slides* section of the lecture note, during the lecture or later. Before the summary its text is read
     and put under it, folded up, so that the summary can use it and the transcript is linked to its pages.
     For a note that is finished already, run **Link transcript paragraphs to slides in this note**. A deck
     that is only pictures (a scan) has no text to read, and the command says so. Turn it off with *Read
     slides you add yourself* (Settings → Slides).

## Remote and recorded lectures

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

## Already have a recording?

Type or pick the course first (the panel asks for it before the file picker opens, and before
the box for a link). Press **Import → Audio or video file** in the panel (or run **Transcribe an audio file**), pick the
recording, and it is transcribed in chunks with the same progress bar, then matched to slides and
summarized exactly like a live session. With today's date in the panel, a recording whose name has
another day (`2026-11-02 10.02.12`) goes to that day; for others, set the date first. The file is copied into the attachment folder and embedded
in the transcript. Anything Chromium can decode works: webm, m4a, mp3, wav, ogg, flac, mp4.

If Obsidian is closed or the speech service goes away in the middle, the note says from where on the
transcript is missing, and the rest is written later from the copy in the vault. When you choose a
recording that is in the note already (to transcribe it again with a better model or in the right
language), the plugin asks first and then puts the new transcript in the place of the old one.
The wrong file, course or day? **Stop** ends the transcription and takes what was written of it out of
the note again.

## Captions and transcripts you already have

A Zoom, Teams or Panopto recording usually comes with a caption file, and most YouTube videos have a
transcript. Neither needs Whisper. Choose the course and date, then **Import → Captions or
transcript** (or the command **Import captions or a transcript**), and either choose the `.vtt`,
`.srt` or `.sbv` file or paste the text. On YouTube: open the video's description, press *Show
transcript*, select it all and copy it.

- The text goes under *Transcript* with its times, then slides are matched and the summary is written,
  as after a recording.
- Give the **link to the video** and it is saved as the note's `video` property. A click on a time in
  that note then opens the video there: at the second on YouTube and Panopto, and on other sites when
  they understand `#t=`. The plugin itself does not contact the site.
- Lines that automatic captions repeat from cue to cue are written once. Sounds such as `[Music]` are
  left out. When the file names the speakers, a name is written where the speaker changes.
- A caption file can also be chosen under *Audio or video file*, and a pasted transcript under *Notes
  you paste* is recognized when it has at least five times in order. The transcripts Teams, Zoom, Word and
  Otter show (a name with the time beside or below it, then the words) can be copied and pasted as they are.

## Recordings from a phone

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
  says how many are waiting, with *Look* and *Not now*. When one of several is done, the same notice
  asks about the others.
- **Long recordings.** Like every audio file, a recording is decoded whole in memory before it
  is transcribed: about 230 MB per hour as 16 kHz samples (0.7 GB for three hours), plus the file
  itself and what Chromium needs while it decodes. On a computer with little free memory, cut a
  very long recording into parts first.
- Picked up: webm, m4a, mp3, wav, ogg, opus, flac, aac, mp4 (the types the audio file button
  lists). Other phone formats (`.amr`, `.3gp`, `.caf`) are left alone; set the phone's recorder to
  m4a or mp3. Use a folder that holds nothing else. If it holds your course folders anyway, the
  lectures' own recordings are never offered: a live recording's audio, the copy the audio file
  button made, and any audio file a note embeds under its *Transcript* heading.

## Already have notes from class?

You don't need to re-record anything. In the panel's **Import** menu, *Notes you paste* takes text from
anywhere (another app, a chat export) and *Open note, as a lecture* takes the note that is open;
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
note's folder: one course, dates from the file names (`2026-11-05`, `11-05-2026`, `Nov 5 2026`,
`5. Oktober 2026`, `5 de mayo`, `2026年11月5日` all work; a number over 12 is the day, or in a short date such as `25-09-15` the year, and with Obsidian in a
language that writes the day first `05.10.2026` is the 5th of October; otherwise the date the note gives itself in its `date` property, its first
line, a heading at its top or a line there such as `Created: October 5, 2026`, or the day the file was created or last changed, whichever is earlier; the
dialog says when several notes without a date get the same day; a day without a year, such as `Oct 14`, is the last one there was, so in January
it is that of last autumn, but in a note that is split a coming lecture below this semester's stays in this semester; notes of one day become one lecture), slide matching set to automatic. Notes that are
already lectures are skipped, so it is safe to run twice.

## Meetings (work, clubs, 1:1s)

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

## Commands

| Command | What it does |
|---|---|
| Open panel | Opens the sidebar panel |
| Start recording | Opens the panel with the course picker focused |
| Transcribe an audio file | Pick a recording you already have (webm, m4a, mp3, wav, ogg, mp4…); it goes through the same transcript → slides → summary steps |
| Import captions or a transcript | Makes a lecture note from a `.vtt`, `.srt` or `.sbv` file or a pasted transcript (see [above](#captions-and-transcripts-you-already-have)) |
| Make flashcards from this lecture note | Answers the summary's review questions from the transcript, under *Flashcards* |
| Export this course's flashcards for Anki | Writes the course's cards as a file Anki imports (see [Flashcards and Anki](#flashcards-and-anki)) |
| Look at the recording inbox | Lists the recordings in the *Recording inbox folder* with the course guessed for each, and offers to transcribe them (see [Recordings from a phone](#recordings-from-a-phone)) |
| Pause or resume recording | |
| Stop recording and write the note | |
| Pull today's course slides | Fetches today's new PDF/PPTX files from every active course |
| Pull course slides for a date… | Same, for a date you choose |
| Rename a course | Renames the course folder and course note, updates `course:` in its notes, renames recordings named after the course (`<course> <date> <time>.webm`) and repoints their embeds, keeps links working, and saves the new name for the Canvas course, the weekly class schedule and the extra vocabulary |
| Repair links that still point at a course's old folder name | In notes inside course and meeting folders, points broken links to `<old folder>/<name>` at the note's own course folder when `<name>` exists there (backed up first). Runs once by itself after updating to 0.3.2 |
| Mark this moment as important / as confusing | While recording: adds `**[m:ss]** ⭐ Important` or `❓ Confusing` to the transcript (give them hotkeys in Settings → Hotkeys) |
| Insert the current recording time | While recording (or paused), in a note you are editing: writes `**[23:10]** ` at the cursor, a timestamp you can click later to play the recording from there. Give it a hotkey in Settings → Hotkeys. Without a recording it says so and writes nothing |
| Catch me up | While recording: summarizes the last few minutes in the panel |
| Transcribe the missing parts of this note's transcript again | Replaces each `⚠ Not transcribed (…)` line with the transcript of that stretch of the recording embedded above it; in a note with a section for each lecture, of the lecture the cursor is in, else of the last one that has such a line (see [If something goes wrong while recording](#if-something-goes-wrong-while-recording)) |
| Link transcript paragraphs to slides in this note | Adds `[[deck.pdf#page=N\|slide N]]` links to the open note's transcript where the slide changes (replaces earlier links) |
| Make a review note | Pick a course and a date range; writes `Review <from>–<to>.md` in the course folder, with the moments you marked confusing or important at the end |
| Ask about this lecture (Local Vault Agent) | Opens Local Vault Agent's chat about the open lecture note (needs that plugin) |
| Setup checklist | What is installed and what is missing, with fixes and model recommendations |
| Try a sample lecture | Writes a sample lecture note (no setup needed) |
| Suggest an improvement | Opens a new issue on GitHub; you write and post it |
| Report a problem | A report you review, then copy or open as a GitHub issue |
| Transcribe audio from a link (URL) | Downloads a direct link to an audio/video file and transcribes it. For a page that only plays the video (YouTube, Vimeo, a Panopto or Zoom viewer) it asks for the transcript or captions |
| Translate the transcript of this note | Adds `## Transcript (<language>)` with the same timestamps |
| Open the backups folder | Shows the copies made before moves and renames |
| Summarize this lecture note | Re-runs the summary on the open note (Transcript, or My notes when there is no transcript, plus Slides) |
| Catch up waiting lectures now | Finishes the lectures that wait for the battery (transcript from the recording, slides, summary) right away, whatever the battery level (see [Battery](#battery)) |
| Show lectures waiting for battery | Opens the panel with its list of waiting lectures unfolded: for each lecture what is still to do, and what is being done or what it waits for. With nothing waiting, one notice says so and names the battery level as the plugin sees it |
| Start / Stop whisper-server | Manual control of the local transcription server |
| Add lecture conventions to AGENT.md | Writes the Local Vault Agent block now (it also happens on startup when the setting is on) |

## How transcription works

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

What these do on the benchmark is under [Measured](measured.md).

`whisper-server` is started as `whisper-server -m <model> -t <threads> --host 127.0.0.1
--port <free port> -l <language>` and stopped after ten idle minutes (configurable). If you set
a **remote whisper-server URL**, no process is started and that server is used instead.

## If something goes wrong while recording

- **The transcript** is written to the note every minute while recording.
- **The audio copy** (Settings → Recording → *Keep the audio*, on by default) is appended to its
  file every 5 seconds, under its final name in the attachment folder, and is embedded in the
  note from the first second. It is not held in memory until Stop.
- **Obsidian crashes or quits during a lecture.** At the next start the plugin finds the
  recording that was never closed, adds a line to the transcript that says from where on
  nothing was transcribed (`**[52:10]** ⚠ Not transcribed (52:10–end)`) and says so in one
  notice. When the audio was kept, the lecture goes on the [waiting list](#battery): the missing
  part is transcribed from it and the summary is written, without a click.
- **Obsidian is closed, or the plugin is updated or switched off, during a recording.** The recording
  is stopped and saved; Obsidian waits for that. What is still missing (the end of the transcript, the
  slides, the summary) is made when the plugin runs again. Without the audio (*Keep the audio* is
  off), an end that was not transcribed yet is lost: the transcript has a "Not transcribed" line there.
- **The computer goes off, or Obsidian is ended by force, while a note is being written.** Obsidian empties
  a note's file before it fills it again, so the note can be left empty. The plugin keeps a copy of the
  text for that moment, and the next start puts it back. A note that you changed since is left alone.
  When the power is cut within seconds of a write, the copy can be lost too; Obsidian's core plugin
  *File recovery* then has an earlier version of the note.
- **The note cannot be written**: another program (OneDrive, a virus scanner) has it open, or the disk is
  full. The plugin tries again every two seconds, and after a while every minute and at each start, and
  tells you once. What it could not write is kept until then. If the next recording begins before that,
  a notice says where the audio of the first one is, and what you typed into it.
- **The chosen microphone is not connected.** The recording is made with the system's default one,
  and a notice says which that is.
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
  nothing said in it, or when the recording ends just where the line begins. A second recording in the same note made without *Keep the audio* has no
  audio to fill its lines from; they are recognised by their times starting again and left as
  they are (`release-notes/0.4.0.md` says under Limits when that cannot be seen).

Before a release, Obsidian is closed, reloaded and ended by force during a recording on Windows, macOS
and Linux, with a sound file in place of the microphone. A full disk, a power cut and an unplugged
microphone are covered by unit tests only.

## Battery

Whisper and the chat model are what drains a laptop in a lecture, not the microphone. With the
battery saver on (Settings → Battery, on by default) the plugin looks at the battery level and
holds them back when it is low. Pressing Record always records.

The summary threshold is 40% for a new install since 0.9.0, and 80% when you had the plugin before
that; this section describes it with 80%. A speech service, or a chat server or whisper-server on
another computer, costs this battery next to nothing, so what they do is never held back.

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
  list with one notice that names the note and the command to run by hand. When a recording that was
  cut off holds nothing more to transcribe after its last words, that is no failure: the summary is
  written, and the line about the missing end stays. A run in which
  Obsidian dies while the recording is being read and decoded (a very long recording may need
  more memory than there is) is counted too, so the same recording is not decoded again at
  every start. Closing Obsidian while the transcript is being written is not counted.
- **If Whisper, the speech service or the chat model is not there.** Not set up yet, switched off,
  no connection, a used-up limit: that is not counted, and the lecture stays on the list for as long
  as it takes. It is tried every ten minutes, and at once when the setup finishes a part, when you
  close the checklist or the settings, and when the network comes back. So you can record first and
  set the rest up in the evening. The × next to a lecture in the panel's list takes it off.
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

## Long lectures

One call to the chat model carries about 102,000 characters of slide text and transcript at the
default *Context window (num_ctx)* of 32768 tokens; in the benchmark transcript that is the
first 1 h 55 min of speech. In Chinese, Japanese, Korean, Thai, Cyrillic, Greek, Hebrew, Arabic and the
scripts of India a character takes more of that window, so fewer are sent at once (by an estimate on
the low side, not by measurement). A lecture that fits is summarized in one call. A longer one is split
at paragraph boundaries into parts of at most 45,000 characters (about 50 minutes of speech).
Each part is asked for notes that cite `[mm:ss]`, and the notes are checked as they come back.
A timestamp written in another form (several in one pair of brackets, a range, round brackets,
a bare time at the end of a bullet) is rewritten to `[mm:ss]`, and missing and wrong times are
looked up (see [Where the times come from](#where-the-times-come-from)). When fewer than three
quarters of a part's bullets have a time even then, the model is shown its answer, told how many bullets lack a
timestamp and asked for that part once more, and the better of the two answers is kept. A part
is asked for at most twice, so a summary in N parts makes at most 2N + 1 calls; if the second
request fails, the first answer is kept. The lines indented under a bullet (the rest of a
wrapped bullet, bullets nested under it) count with that bullet and stay with it. The
bullets of all parts are then joined under the usual sections exactly as they were written; a
bullet that repeats an earlier one word for word is written once, and so is a term that several
parts define (the first definition is kept, unless it has no timestamp and a later one has).
One last call writes only the one-sentence summary and the review questions. The panel says
which part is being read, and when one is being read again. Whatever could not be given to the
model (slides no part had room for, a part the model returned nothing for), and an answer the server
cut off because its window was full, is listed with its
size under *Left out of this summary*, and so is a part whose notes still lack timestamps
after the second request.

Such a summary is longer than one of a short lecture: each part is asked for 5 to 10 key
points. Because the notes are joined as written, what the model gets wrong in a part stays;
only the times are checked (see [Measured](measured.md)).

### The language of a summary

With **Summary language** left empty, a summary is in the language the lecture was given in. Chat
models answer in English when they are only told "the language of the lecture", so the plugin
recognizes the language by the frequent words of the transcript and names it in the request. That
happens on your computer. It knows Arabic, Bulgarian, Catalan, Chinese (simplified and traditional),
Czech, Danish, Dutch, English, Finnish, French, German, Greek, Hebrew, Hindi, Hungarian, Indonesian,
Italian, Japanese, Korean, Norwegian, Persian, Polish, Portuguese, Romanian, Russian, Slovak, Spanish,
Swedish, Thai, Turkish, Ukrainian, Urdu and Vietnamese.

It cannot tell the other 24 languages of the [setup's question](install.md#the-language-of-your-lectures) by
their words: Afrikaans, Armenian, Azerbaijani, Belarusian, Bosnian, Croatian, Estonian, Galician, Icelandic,
Kannada, Kazakh, Latvian, Lithuanian, Macedonian, Malay, Maori, Marathi, Nepali, Serbian, Slovenian, Swahili,
Tagalog, Tamil and Welsh. For these, the summary is in the language you chose there (Serbian in the script
of the transcript, except from Gemma), unless the transcript is clearly in another one, such as captions in English.

For any other language, a lecture held in two, or one of the 24 with **Several languages** chosen in the setup,
write the language into **Summary language**. Whether a chat model writes a language well is
another matter; the larger ones do better.

The section headings (*Key points*, *Announcements and deadlines* …) stay in English in every language:
the course TODO list, flashcards and the course note find the parts of a summary by them. The speech
model has to be told the language too, or the transcript itself is wrong. The setup checklist
[asks for it](install.md#the-language-of-your-lectures); it is English until you answer.

### Where the times come from

The chat model is asked to end every point with the time of the paragraph it comes from. Models
small enough for a laptop with 8 GB of memory do not do it, and somewhat larger ones cite the
wrong paragraph now and then. So the plugin compares each point that has no time with the
transcript and gives it the time of the paragraph that holds its words, rare words counting for
more than common ones. A time that the model wrote stays, unless the transcript around it shares no
word with the point and another paragraph does hold its words. This takes a moment, needs no
further call to the model, and works for summaries in the language of the lecture, if that is
written with spaces between the words (not for Chinese, Japanese or Thai). A point no
paragraph stands out for keeps no time, and the plugin adds none to the sentence at the top or to
the review questions. As with everything in a summary: the time is there so that you can check it.

Flashcards after such a lecture: the call that answers the review questions gets the
transcript cut to what fits, as before, and answers "Not covered" for a question about the
rest. Those questions, and only those, are asked once more in a second call that reads the
notes of the summary, which cover the whole lecture. A card from the second call rests on the
notes, so it repeats what a note got wrong. In the benchmark transcript whose last half hour is
a topic of its own, the single call made 3 of 5 cards, none of the 2 about that half hour, and
the two calls made 5 of 5 (`bench/0.4.0-flashcards-lc-summary-tail-joined.md`, one run); where
the cut transcript still holds every topic, both make 5 of 5 cards in one call
(`bench/0.4.0-flashcards-sum2-a.md`). Whether an answer is right was read by eye, not checked.

## Flashcards and Anki

**Make flashcards from this lecture note** answers the review questions of the note's summary from
its transcript, with one or two calls to the chat model, and writes them under *Flashcards*. Run again, it
replaces the cards of the summary's questions; cards of your own in that section stay. A note
without a summary gets one first. To have them after every lecture, turn on **Flashcards after each
lecture** under Settings → Summaries.

- **Spaced Repetition** reads the section as it is (`Question::Answer` lines under `#flashcards`).
- **Anki:** open any note of the course and run **Export this course's flashcards for Anki**. It
  collects the cards of all the course's lectures into `<course> flashcards for Anki.txt` in the
  course folder and shows the file. In Anki choose *File → Import*. The file names the deck (the
  course) and tags each card with the course and the lecture's date. Export and import again after
  the next lecture: Anki updates the cards it has, by their question, and adds the new ones.

The answers are written by a model from the transcript. Read them before you learn them.

Formulas are written between `$` signs, which Obsidian shows as formulas; the file for Anki has them
in the form Anki shows (`\( … \)`). Up to 0.13.6 the file had the `$` signs too. Anki knows a card by its question,
so after an update to 0.14.0 the cards with a formula in the question come in once more beside the old ones.
Delete the old ones, which still show the `$` signs: search in Anki for `tag:lecture-companion $`.
Cards with a price or with code keep their `$` and are found, too: leave those.

## Notes typed while recording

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

## Limits of the question detection

There is no speaker recognition. A paragraph is marked `**Q:**` when it is short (3 to 45 words),
ends with "?", starts after a pause of more than 2.5 s, is not a stock check-in ("Any
questions?", "Does that make sense?", "Is that clear?") and is followed by another paragraph.
So a question the lecturer puts to the room can be marked too, a student's question that Whisper
merges with the answer (no pause between them) is missed, and so is a question the microphone
barely picked up. The summary is told the marks are a guess and keeps only real questions under
*Questions from class*. Turn it off under Settings → Recording → *Mark questions from class*.

## Limits of the deadline list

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
- The section is found by its English heading, which the model is told to keep. If it writes the
  heading in another language all the same, nothing is added. "None" is recognized in English and as a single word in a few
  other languages.
- In the "Sections in the course note" layout the list is the *TODO* section of the note that
  holds the lecture's date section, and the link back points at that date heading.
- Meetings are not affected: their *Action items* go to the list as before.

## Settings worth knowing

A new install shows the settings most people need. **Show all settings** (Settings → Help) shows the
rest: threads, thresholds, chunk lengths, folders and overrides. An install from before 0.9.0 shows
everything, as it did.

- **Where speech is transcribed** (Transcription) — *On this computer*, or *By a speech service*
  with an API key. See [Installing](install.md#with-an-api-key).
- **Course site** — choose *None*, *Canvas* or *Moodle*. Moodle needs your site
  address and a token: Moodle → your profile → Preferences → **Security keys** → the key of
  *Moodle mobile web service* (present when your school allows the Moodle app); otherwise ask
  the Moodle administrator for a web service token. Only read-only functions are used (site info,
  your courses, course contents), and the token is added to file downloads, never written to a note.
- **Chat model server** — *Ollama* (default) or *OpenAI-compatible*. For the latter set the server
  URL (LM Studio `http://localhost:1234`, llama-server `http://localhost:8080`, Jan
  `http://localhost:1337`, vLLM `http://localhost:8000`), the model name as the server lists it
  (**Test** shows them) and, only if the server needs one, an API key. Set the context length when
  you load the model in that server; *Context window* applies to Ollama only.
- **Summary language / Translate transcripts to** — empty summary language keeps the lecture's, see
  [The language of a summary](#the-language-of-a-summary).
- **Add deadlines to the course TODO list** (Summaries) — on by default. After a lecture's
  summary, also one written later by the waiting list, its *Announcements and deadlines* go to
  the course note's TODO list; see [Limits of the deadline list](#limits-of-the-deadline-list).
- **Context window (num_ctx)** (Summaries and chat model) — tokens the model may read, default
  32768. A lecture that does not fit one call is summarized in parts, see
  [Long lectures](#long-lectures).
- **Threads** — 0 uses one thread per physical core, which is what whisper.cpp runs fastest
  with; adding hyper-threads makes it slower. If the transcript keeps falling behind on a CPU
  build, switch to `large-v3-turbo-q8_0` (about 1.5× faster on Intel and AMD, much faster on ARM,
  nearly the same accuracy) or `small-q8_0`, or use the CUDA build on a PC with an NVIDIA card.
- **Stop automatically** — two safety nets for forgotten recordings. *Stop after* (default
  180 min) is a hard limit; *Stop after silence* (default 15 min) stops when nobody has
  spoken for that long, so set it longer than the quiet stretches in your classes. Closing the
  laptop lid also ends the recording: when the machine wakes, the plugin notices the clock
  jump, stops, finishes the transcript and writes the note. A microphone being unplugged does
  the same.
- **Battery** — *Battery saver* (on by default), *Transcribe live above (%)* (default 50; live
  transcription only while the battery is above this, 0 = always), *Summarize from (%)*
  (default 40, or 80 when you had the plugin before 0.9.0; the summary after Stop only at this level
  or above, 0 = always) and *No limits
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
- **Course vocabulary** (Transcription) — on by default. *Extra vocabulary* takes lines like
  `Machine Learning = Prof. Nguyen, Kullback-Leibler`; a line without `=` applies to every course.
- **Class reminders** — *Weekly class schedule* takes one class per line, `Course = days
  start-end`: `Machine Learning = Mon Wed Fri 10:00-10:50`, `Algorithms = TTh 2pm-3:15pm`
  (`MWF`, `TR`, `Tue/Thu` work too). Below the box each class stands as it was understood. *Use the course calendar* adds timed events of 20 minutes to
  4 hours from your courses' Canvas calendars (many courses do not put class meetings there).
  The prompt shows a couple of minutes before the start (*Ask this many minutes before*), once per
  class, and not while something is recording.
- **Match slides to the lecture** (Slides) — the line below the choice says what it means for the next
  recording, also for one that is finished later in the background.
- **Read slides you add yourself** (Slides) — on by default, see [Recording a lecture](#recording-a-lecture).
- **Link the transcript to the slides** (Slides) — on by default; runs after slides are
  matched or chosen. A paragraph too unlike every slide gets no link, and going back to an
  earlier slide is allowed but costs more than moving on, so one passing mention does not
  produce a link to an old slide.
- **Tell Local Vault Agent about lecture notes** — on by default; only does anything when
  `AGENT.md` exists in the vault root, and never writes outside its
  `<!-- lecture-companion:start -->` … `<!-- lecture-companion:end -->` markers. The block
  follows the *Course folder*, *Layout*, *Date heading* and *Meeting folder* settings; press
  **Update now** (or run *Add lecture conventions to AGENT.md*) after changing them.
