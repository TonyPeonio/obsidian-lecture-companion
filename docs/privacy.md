# Privacy and network use

With whisper.cpp and Ollama on your computer, audio and transcripts stay on it. With a service you set
up yourself (an API key), they are sent to that service.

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
- the **speech service URL** you configure, only when *Where speech is transcribed* is set to a speech
  service (it is not by default): the audio, while you record or transcribe a file, with your API key,
  the language and a short prompt (words of the course and the end of the transcript so far). The
  *Set up with a key* dialog asks the service for its list of models when you press *Check the key*, and
  sends a few seconds of a made-up test sound once when you press *Use this service*;
- a **link you paste** into *Transcribe audio from a link*, to download that file;
- **`127.0.0.1`** (the local `whisper-server` it started) or the **remote whisper-server URL**
  you configure, sending recorded audio for transcription.

It opens pages in your browser only when you click (a guide, a key page, the pages of Ollama and Homebrew during the setup, a GitHub issue, the video of
a lecture). It never contacts any other host by itself (the Windows installer script below is run by you) and
collects no telemetry. Audio is captured only while you
record and is stored only in your vault (if *Keep the audio* is on). Canvas and Moodle tokens and API keys are saved
in this plugin's `data.json` inside your vault's configuration folder, like other plugin
settings; do not sync that folder to places you do not trust. The folder `this-computer` in the plugin's folder holds
what it remembers there: the recording that is open with the notes you typed into it, the lectures that wait, and, for
the moment in which a note is written, a copy of that note. To tell this computer from one that was set up as a copy of
it, Obsidian's local storage and those copies hold a short code made from the kind of processor and the memory; it goes nowhere.

The plugin **runs local programs**: `whisper-server` from whisper.cpp, at a path you install
or choose, and, to turn PowerPoint decks into PDFs, PowerPoint (through PowerShell COM
automation, hidden) or LibreOffice (`soffice --headless`) when either is installed. `whisper-server` is started with the model, a port and the options from the settings (and with
`--help` when the setup checks whether it can start); it listens on localhost only. The plugin never downloads or updates executables itself. On Windows it can open a
PowerShell window running the bundled installer script (`scripts/install-whisper-windows.ps1`)
when you click *Install*, or *Set it up for me* and then confirm the list of downloads; the script fetches the pinned official whisper.cpp release from
GitHub, checks its SHA-256 and unpacks it under your user profile. You start it, you can read
it, and you can close it.

Releases are built by GitHub Actions from the committed lockfile and carry
[artifact attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds).
