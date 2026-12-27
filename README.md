# Lecture Companion

**Record a lecture in [Obsidian](https://obsidian.md) and get the transcript while the lecturer is
still talking, then a summary whose times you can click to hear the moment again.** Slides,
deadlines and flashcards end up in the same note.

It can run entirely on your own computer, free and offline, or through an API key if you would
rather install nothing. The setup and the panel are in English, Deutsch, Español, Français,
Português (Brasil) and 简体中文, whichever Obsidian is in.

<!-- Pictures come from the E2E workflow ("screenshots" artifact) and are kept in docs/images/. -->
<img src="https://raw.githubusercontent.com/TonyPeonio/obsidian-lecture-companion/main/docs/images/panel.png" alt="A lecture note with a summary whose points have clickable times, beside the panel with the live transcript" width="800">

*The built-in sample lecture, with the panel as it looks while you record.*

## What a lecture note looks like

> ### Summary
> **In one sentence:** Binary search finds an element in sorted data in O(log n) steps by repeatedly
> halving the search range.
>
> - Correctness rests on the invariant that the target, if present, lies between low and high `[3:25]`
> - Compute the middle as low + (high − low) / 2 to avoid overflow `[7:30]`
>
> **Announcements and deadlines**
> - Read chapter three and do the exercises on the invariant for next week `[9:31]`
>
> ### Transcript
> **[3:10]** ⭐ Important
>
> **[3:25]** The thing that makes this correct is the invariant: if the target is present, it lies
> between low and high. *(slide 4)*
>
> **[4:47]** **Q:** What happens if the array has duplicates?

Click `[3:25]` and the recording plays from there. To see a whole note in your own vault before you
set anything up, run the command **Try a sample lecture**.

## Get started

1. In Obsidian: Settings → Community plugins → Browse → **Lecture Companion** → Install → Enable.
2. Click the microphone in the ribbon. The setup checklist opens the first time. Choose the language
   your lectures are in, and press **Set it up for me** (this computer) or **Set up with a key** (a service):

| | On this computer | With an API key |
|---|---|---|
| You install | whisper.cpp, a speech model (250 MB to 1.5 GB, whichever suits the computer), and Ollama with a chat model for summaries | Nothing |
| Cost | Free | The service charges your account |
| Audio and transcripts | Never leave your computer | Go to the service you choose |
| Offline | Works | Does not |

<img src="https://raw.githubusercontent.com/TonyPeonio/obsidian-lecture-companion/main/docs/images/setup.png" alt="The setup checklist: a sample lecture to try, and two ways to set it up, on this computer or with an API key" width="560">

3. Type the course, press **Record**, and press **Stop** at the end. You can do this before the
   downloads are finished: the lecture is recorded, and written as soon as the rest is there. The
   setup ends with a short test that says whether your computer keeps up with speech.

[Installing, step by step](docs/install.md), for both ways, on Windows, macOS and Linux.

**Already have captions?** Then you need no speech recognition at all. **Import → Captions or
transcript** takes the `.vtt` or `.srt` file of a Zoom, Teams or Panopto recording, or the text
YouTube shows under *Show transcript*, and makes the same lecture note from it.

## What it does

**In class**
- Live transcript, a few seconds behind the lecturer, from the microphone or from what the computer
  plays (Zoom, Teams, a video).
- Mark a moment as ⭐ important or ❓ confusing, or type a line: it goes into the transcript at that time.
- **Catch me up**: the last five minutes in a few bullets, for when you drifted off.
- A reminder at class time that starts the recording with one click.

**After class**
- A summary with key points, definitions, deadlines and review questions, each with its time.
- Slides from Canvas or Moodle, matched to what was said, with links from the transcript to the slide.
- Deadlines that were announced, added to the course's TODO list.
- Flashcards for [Spaced Repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition), or
  exported as a file Anki imports.
- A review note before the exam, from every lecture in a date range.

**From what you already have**
- Audio and video files, recordings from your phone, a link to a recording, captions, your own typed
  notes, or one long note with the whole semester in it.

**Built to not lose a lecture**
- The recording is written to disk while you record, so it survives a crash.
- On a low battery only the audio is recorded, and the transcript and summary are written later by
  themselves.
- What could not be transcribed is marked in the note and can be transcribed again from the audio.

The [guide](docs/guide.md) describes all of it, with every command and setting.

## Privacy

- There is no telemetry and no account with us. The plugin contacts only the servers you set up, plus
  huggingface.co when you click to download a speech model.
- With whisper.cpp and Ollama on your computer, audio and transcripts do not leave it.
- With an API key, the audio is sent to the service you chose while you record, and the transcript,
  slide text and your notes on that lecture when a summary is written. The setup says so before you
  switch it on. It is off unless you do.
- Outside your vault, the plugin runs the programs you installed: `whisper-server`, and PowerPoint or
  LibreOffice to turn slides into PDFs, through a temporary folder. On Windows, the setup can open an
  installer script, after you confirm, that downloads whisper.cpp from github.com into your user profile.
- Recordings and notes are ordinary files in your vault. Keys and tokens are stored in the plugin's
  `data.json` there.

The full list of what is contacted and when: [Privacy and network use](docs/privacy.md).

Ask before you record other people, and check your school's rules on recording lectures.

## Good to know

- Desktop only (Windows, macOS, Linux). The notes it writes open on mobile like any others, and a
  recording made on a phone can be transcribed on the computer.
- Speech recognition makes mistakes, most of all with names, accents and a distant microphone, and a
  chat model can misread a lecture. The times are there so that you can check. How it was measured, on
  synthetic speech: [What was measured](docs/measured.md).
- Transcribing on the computer works well with Apple silicon or an NVIDIA card, and with a smaller
  model on most recent laptops. On an old one, use an API key or transcribe after class.
- It does not tell speakers apart.
- macOS cannot record what the computer plays without a free virtual audio device such as BlackHole.
- Brightspace, Blackboard and Google Classroom are not supported for slides: they do not give students
  access tokens. Everything else works without a course site.

## Documentation

| | |
|---|---|
| [Installing](docs/install.md) | Both ways to set it up, per system |
| [Guide](docs/guide.md) | Every feature, command and setting |
| [Troubleshooting](docs/troubleshooting.md) | Symptoms and what to check |
| [Privacy and network use](docs/privacy.md) | What is sent where |
| [What was measured](docs/measured.md) | Accuracy and speed, with the method |
| [API for other plugins](docs/api.md) | Transcripts, playback and search for plugin authors |
| [Development](docs/development.md) | Building, testing, beta versions |

### Installing whisper.cpp

Moved to [docs/install.md](docs/install.md#installing-whispercpp).

## Something missing or broken?

Run **Suggest an improvement** or **Report a problem** from the command palette, or
[open an issue](https://github.com/TonyPeonio/obsidian-lecture-companion/issues). A problem report
is shown to you first, without your keys and paths, and nothing is sent by itself.

## Related plugins

Lecture Companion works with Local Vault Agent, which answers questions about your notes with a model
on your computer: ask about a lecture, search what was said, play it from the answer. The other
Companion plugins (Canvas, Exam, Paper, Research Log and more) are at
[github.com/TonyPeonio](https://github.com/TonyPeonio).

## Acknowledgements

[whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT) by Georgi Gerganov and contributors, and
[fflate](https://github.com/101arrowz/fflate) (MIT) for reading .pptx files.

## License

MIT
