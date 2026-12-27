# Installing Lecture Companion

Install the plugin itself from Obsidian: Settings → Community plugins → Browse → *Lecture
Companion*. Then open the panel with the microphone in the ribbon; the setup checklist opens the
first time and does most of what is described here with a click.

Speech can be transcribed in two ways. You can change your mind at any time under Settings →
Lecture Companion → *Where speech is transcribed*.

| | On this computer | With an API key |
|---|---|---|
| Install | whisper.cpp and a Whisper model (1.5 GB for the default one); Ollama and a chat model for summaries | Nothing |
| Cost | Free | The service charges your account |
| Works offline | Yes | No |
| Your audio and transcripts | Stay on your computer | Are sent to the service you choose |
| Speed | Depends on the computer: good on Apple silicon and NVIDIA cards, fine on most recent laptops | Does not depend on the computer |

## The language of your lectures

The first question in the setup checklist is which language your lectures are in. Whisper is told it
with every request, on your computer and at a service, so choose it before the first lecture. It is English
until you change it. For lectures in more than one language there is **Several languages**: Whisper
then recognizes the language of each stretch of speech. You can change the answer at any time, in the
checklist or in the settings (*Language*, where it is a code such as `de`, or `auto` for several).

Summaries follow the language of the transcript. For the languages the plugin
[cannot tell by their words](guide.md#the-language-of-a-summary), such as Croatian, they use your answer here.

The Whisper models whose name ends in `.en` know English only. If you use one and choose another
language, the checklist offers a model that knows it.

## With an API key

1. Run **Setup checklist** (or open Settings → Lecture Companion) and press **Set up with a key**.
2. Choose the service, paste your key and press **Check the key**. Only the list of models is asked
   for at this point; no audio is sent.
3. Keep the suggested models or pick others, read what is sent where, and press **Use this service**.
   Then a few seconds of a made-up test sound are sent once, so that a key without credit is found out
   now and not in class.

You can use the service for speech only and keep summaries on Ollama, or the other way round: untick
the one you do not want.

- **Groq** lists `whisper-large-v3-turbo` at $0.04 per hour of audio
  ([models and prices](https://console.groq.com/docs/models)). An account can be limited to a number
  of audio seconds per hour, and the limit in the published table is 30 minutes of audio per hour
  ([rate limits](https://console.groq.com/docs/rate-limits)), which is too little for a whole
  lecture. Look at *Settings → Limits* in Groq's console before you rely on it in class.
- **OpenAI** needs an account with credit. Choose `whisper-1`: it returns a time for every segment.
  The `gpt-4o-…-transcribe` models return text only, so a paragraph gets the time its chunk began.
- **Another service or your own server**: anything with the OpenAI speech endpoint
  (`/v1/audio/transcriptions`), for example [Speaches](https://github.com/speaches-ai/speaches) or
  [LocalAI](https://localai.io) on a computer at home. An address on your own network keeps the audio
  there.

When the service cannot be reached during a lecture, or its limit is used up, the recording goes on.
The lecture goes on the waiting list and the missing stretches are transcribed from the recording
later (this needs *Keep the audio*, which is on by default).

The key is saved in the plugin's `data.json` inside your vault, like other plugins' settings. Anyone
you share the vault folder with can read it. It is never part of a problem report.

## On this computer: one button

Run **Setup checklist** and press **Set it up for me**. It says what it will download, asks once, and
then gets everything that is missing:

- **whisper.cpp.** On Windows a PowerShell window opens and installs it. On macOS the Homebrew
  command is copied, on Linux one that downloads the official build and checks it; paste it into a
  terminal. Setup sees by itself when the program is there, and says so when it cannot start.
- **The Whisper model**, the one suggested for your computer.
- **Ollama and a chat model**, for summaries. If Ollama is not installed, its download page opens;
  once it runs, the chat model is downloaded.

At the end it transcribes a few seconds as a test. The checklist then says whether the model keeps up
with speech on your computer, and offers a smaller one if it does not, or a larger one if there
is room for it.

When speech works and the chat model is still on its way, a notice says that you can record now. When
the connection is lost for a moment, the download of the Whisper model goes on by itself where it was;
one that Obsidian was closed on goes on there too, once you start it again. One that you cancelled
starts from the beginning.

You can close the checklist meanwhile. A lecture you record before everything is ready is transcribed
and summarized afterwards, by itself. The rest of this page is the same thing step by step.

## On this computer: what you need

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
   the same accuracy, and the one to use on a laptop with an ARM processor (Snapdragon);
   `small-q8_0` (250 MB) is for laptops with four or fewer logical CPUs, where the large models are
   often too slow for text that keeps up. **Test** in the setup checklist measures it.
3. **Ollama** with a chat model, for summaries (optional). `ollama pull qwen3.5:9b` is the
   default; the checklist suggests a smaller one where there is less memory, and a quicker one where
   there is no graphics card (`gemma4:e4b-it-qat` from 16 GB of memory). Ollama can run on
   another machine: set its URL in settings. Without a graphics card a summary takes minutes, and the
   first word comes after the model has read the whole lecture; the panel says so meanwhile.
4. **A Canvas access token**, for slides (optional). In Canvas: Account → Settings → Approved
   Integrations → *New Access Token*. Paste it into the plugin settings.

## Installing whisper.cpp

The plugin looks for `whisper-server` (`whisper-server.exe` on Windows) on your PATH and in
these folders: `%LOCALAPPDATA%\whisper.cpp`, `~\whisper.cpp`, `C:\whisper.cpp` and the Scoop
app folder on Windows; `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`,
`~/.local/share/whisper-bin-ubuntu-x64` and `~/whisper.cpp/build/bin` elsewhere. What the setup
installed (the first folder on Windows, the `~/.local/share` one on Linux) is used before anything else. Put it anywhere else and paste the full path into
*Settings → Lecture Companion → whisper-server binary*.

### Windows

**Option A — from inside Obsidian.** Settings → Lecture Companion → *Install whisper.cpp*.
The plugin checks for an NVIDIA GPU and offers **Install GPU build** (CUDA, 10× faster) or
**Install CPU build**. Clicking one opens a PowerShell window that runs the same script as
option B, where you can watch it download the official release, verify the checksum and
unpack it to `%LOCALAPPDATA%\whisper.cpp`. When it prints *Installed*, click **Detect** (the setup checklist sees it by itself). The
GPU option also adds `-fa` (flash attention) to the server arguments for you.

**Option B — the install script by hand (no package manager needed).** Download
[`scripts/install-whisper-windows.ps1`](../scripts/install-whisper-windows.ps1) from this
repository, then run it from a **PowerShell** window (the default when you open Terminal or
press Win+X):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Downloads\install-whisper-windows.ps1"
```

In a **Command Prompt** (`cmd.exe`) window, write the path as
`"%USERPROFILE%\Downloads\install-whisper-windows.ps1"` instead. The two shells expand
variables differently; if you see *"The argument … does not exist"*, you used the other shell's
form. The script downloads the official `whisper-bin-x64.zip` (`whisper-bin-win-cpu-arm64.zip` on a
computer with an ARM processor, such as a Snapdragon) from the whisper.cpp releases page,
checks its SHA-256, and unpacks it to `%LOCALAPPDATA%\whisper.cpp`. The last lines print
`Installed: …\whisper-server.exe` and the program's usage text. Read the script first if you
like: it is short.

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
faster on GPUs). If you typed a path under *whisper-server binary* before, clear it.

Things that trip people up:

- **The Visual C++ runtime.** whisper.cpp needs it, and Windows does not always have it. The
  installer and the checklist say so when it is missing; get the X64 one (ARM64 on an ARM computer)
  from [Microsoft](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist).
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

This needs [Homebrew](https://brew.sh). On a Mac without it, the setup checklist says so and offers its
page: install Homebrew first, then come back.

### Linux

Press **Copy the install command** in the setup checklist and paste it into a terminal. It downloads the
official `whisper-bin-ubuntu-x64.tar.gz` (or the `arm64` one), checks its SHA-256, and unpacks it to
`~/.local/share`. By hand: extract the archive there and leave the folder as it is. `whisper-server`
does not start without the libraries beside it, so do not copy it out alone (this page said to, before
0.10.0).

Or build from source (`cmake -B build && cmake --build build -j`, then the binary is
`build/bin/whisper-server`).

### After installing

Settings → Lecture Companion → **Detect** should say `Found: <path>`. Then **Download model**
(wait for *Installed*) and **Start**; the status line should read `ready · http://127.0.0.1:<port>`.

### A vault that is synced or kept with Git

The Whisper model lies in the plugin's folder (`.obsidian/plugins/lecture-companion/models`, up to 1.5 GB).
A `.gitignore` in that folder keeps it out of a vault that is kept with Git. With iCloud Drive, OneDrive,
Dropbox or Syncthing, leave that folder out of the sync if the space matters: each computer can download
its own model. The folder `this-computer` beside it holds what the plugin remembers on each computer (a
recording that is open, the lectures that wait); Git leaves it out too, and it does no harm in a sync.

## Mac (Apple silicon)

Install whisper.cpp with Homebrew (`brew install whisper-cpp`): on M1 and later its build uses the
GPU through Metal, so even `large-v3-turbo` runs several times faster than real time and keeps up
live. The plugin finds it in `/opt/homebrew/bin` on its own. The setup checklist counts unified
memory when it suggests a chat model (about 60% of it is usable by the model). On an Intel Mac the
Homebrew build runs on the CPU; choose a quantized model (`large-v3-turbo-q8_0`) if it falls behind.

## Mobile

Lecture Companion is desktop-only (`isDesktopOnly`). It starts a local program (whisper-server),
reads models and runs converters through Node.js, none of which exists in Obsidian mobile, and the
plugin's code imports those Node modules when it loads. Notes it wrote work on mobile like any
other notes; clicking a timestamp to play the recording needs the desktop app.
