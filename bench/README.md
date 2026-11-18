# Transcription benchmark

`npm run bench:transcribe` measures the plugin's transcription path: how many words it gets
wrong, whether technical terms survive, how fast it is, and what happens to the words at chunk
boundaries. It runs under Node, without Obsidian, and drives the same code the plugin runs when
you record: the chunker (`src/core/audio/chunker.ts`), the pipeline
(`src/core/audio/pipeline.ts`), the glossary prompt (`src/core/vocab.ts`), the whisper-server
manager and the request client (`src/core/whisper/`), wired the way `src/session.ts` wires them.

**Synthetic speech is cleaner than a lecture hall.** The corpus is spoken by Windows' built-in
speech synthesiser: two voices, no accent, no hesitation, no reverberation, no coughing, no
laptop fan, no second person talking. Whisper finds it easy. The absolute word error rates are
therefore optimistic and must not be quoted as "accuracy on real lectures". The benchmark is for
**comparing configurations** against each other on identical audio: chunk lengths, the glossary
prompt, models, GPU against CPU, a code change before and after.

## Running it

```bash
npm run bench:transcribe -- --tag=baseline            # shipped settings, glossary on and off, on the GPU
npm run bench:transcribe -- --tag=cpu --device=cpu --items=natural,no-pause
npm run bench:transcribe -- --tag=chunks --max-chunk=20,30 --pause=500,700 --glossary=on
npm run bench:transcribe -- --list                    # the corpus: recordings, lengths, glossaries (no whisper)
npm run bench:transcribe -- --print bench/0.3.3-baseline-gpu.json   # the tables again from a result file
npm run bench:transcribe -- --render bench/0.3.3-baseline-gpu.json  # rewrite the .md next to it (after a change to the tables)
```

A run needs a `whisper-server` binary and at least one `ggml-*.bin` model on disk. Nothing is
downloaded. The binary is found the way the plugin finds it (`--server=<path>` or
`WHISPER_SERVER` to override); models are taken from the test vault's plugin folder and from
`models/` in this repository, and **every model found is benchmarked** (`--models=<file or
folder>,…` to choose). The run uses the GPU (or every CPU core) for minutes: start it when the
machine is free.

| Option | Default | Meaning |
| --- | --- | --- |
| `--tag=<name>` | `run` | Results go to `bench/<plugin version>-<tag>.json` and `.md`. An existing file is not replaced unless `--overwrite` is given. |
| `--device=gpu,cpu` | `gpu` | `cpu` adds `-ng` (no GPU) to the server's arguments, so a GPU build also gives the CPU numbers. |
| `--glossary=on,off` | `on,off` | Send the course glossary in Whisper's prompt (the *Course vocabulary* setting). |
| `--max-chunk=<s>,…` | `20` | *Maximum chunk length*: the forced cut. |
| `--pause=<ms>,…` | `700` | *Pause length that ends a chunk*. |
| `--seek-back=<s>,…` | as the plugin (5) | How far back from the maximum length a forced cut may be moved to reach a gap between words (not a setting in the plugin). `0` cuts at the maximum itself, as the plugin did up to 0.3.3. When given, the configuration's name carries it (`seek5`). |
| `--min-chunk=<s>` | `4` | Never cut before this (not a setting in the plugin). |
| `--vad=on,off` | `off` | Start the server with the Silero voice-activity model (the *Voice activity detection* setting). |
| `--extra-args="…"` | none | *Extra whisper-server arguments*, for example `"-bs 5"`. |
| `--prompt-chars=<n>` | `200` | Characters of the previous transcript sent as prompt (from the first whole word); `0` sends none. |
| `--glossary-words=<n>` | all (up to 80) | Send only the first terms of each glossary, up to n words, to see what a shorter glossary costs or gains. |
| `--threads=<n>` | as the plugin | CPU threads. |
| `--language=<code>` | `en` | |
| `--repeat=<n>` | `1` | Run every configuration n times and add a table of how much the results differ between identical runs. |
| `--items=<pattern>,…` | all | Only recordings whose id or kind matches one of the patterns (regular expressions; separate them with commas, `npm run` on Windows mangles the vertical bar). Totals of a partial run are not comparable with a full one; the result file says so. |
| `--recordings=<folder>`, `--no-recordings` | the test vault | Your own recordings, see below. |
| `--write-wavs` | off | Also write the assembled recordings to `.bench-cache/items/` to listen to them. |
| `--server=<path>`, `--models=<file or folder>,…`, `--models-dir=<folder>,…` | found automatically | The whisper-server binary, the models to run, the folders searched for models. |
| `--out=<folder>`, `--cache=<folder>` | `bench/`, `.bench-cache/` | Where results and the cached audio go. |

Every listed value is combined with every other, and each combination is one configuration: the
server is started fresh for it, one uncounted request warms it up, then every recording is run.
As in the plugin, every request first asks the server manager for the server, so a whisper-server
that exits in the middle of a run is started again by the next request; the report says how often
that happened. Results are written after every configuration, so an interrupted run keeps what it
measured, and a configuration that cannot be run at all is noted and skipped.

A speed measured while something else uses the processor is too low. The runner measures how busy
the CPU and (on NVIDIA) the GPU are for two seconds before each configuration starts, stores both,
and the report warns when they are high. Close other heavy programs, or read the speed columns
with that in mind.

## The corpus

Three lecture scripts (`src/core/bench/scripts.ts`): shortest paths (computer science), gene
expression and CRISPR (biology), and the start of quantum mechanics (physics). Each is about
four minutes of lecture-style speech with real vocabulary, names, years, quantities, homework
announcements, and questions from a student spoken by the other voice. The recordings built from
them (`src/core/bench/corpus.ts`):

| Kind | Recordings | What it tests |
| --- | --- | --- |
| natural | 3 | Normal pace; 0.35 to 1.25 s between sentences and 1 to 2.5 s between paragraphs, so some pauses are long enough to cut at and some are not. |
| rate | 3 | About 0.8, 1.25 and 1.55 times the normal pace. |
| no-pause | 4 | No pause longer than 0.3 s anywhere: every chunk ends in a forced cut, mid-sentence (and mid-word with `--seek-back=0`). |
| noise-15dB, noise-5dB | 3 + 3 | The natural recordings with steady room noise (pink noise and a faint hum) 15 dB and 5 dB below the speech. |
| quiet | 2 | A natural recording at a tenth and a thirtieth of the level, like a distant lecturer. |
| long | 1 | 36 minutes in one piece: ten script readings back to back, for lag and memory. |

That is 19 recordings, about 100 minutes and 15,400 words.

The generator is deterministic. Each sentence is synthesised once (16 kHz mono, by
`scripts/bench-synth.ps1` through `System.Speech`), trimmed, and joined with pauses drawn from a
seeded generator; noise comes from a seeded generator too. The noisy and quiet versions are made
from exactly the samples of the clean one. Synthesised sentences are cached in `.bench-cache/`,
which is not in git; delete the folder to regenerate (about ten seconds). Every result file
records a SHA-256 of each recording's samples, so two runs can be checked to have heard the same
audio. On another Windows version the voices may differ slightly, which changes the hashes; then
compare configurations within one machine's results only. On macOS and Linux the corpus cannot be
generated; copy `.bench-cache/` from a Windows machine.

A few words are respelled for the synthesiser so that it says them properly (`{Dijkstra|Dike-struh}`
in the script: the reference transcript has the first form, the synthesiser gets the second).
The glossary sent to Whisper is not hand-picked: it is what the plugin's own `buildVocabulary`
makes of the course name and a slide deck written for each script, as for a real course.

**Your own recordings.** Audio files in the test vault (read-only; decoded with `ffmpeg` if it
is on PATH) are run as well, without a reference transcript: they appear in the per-recording
tables with speed and chunk counts only. They are listed by number, not by name, and their
transcripts stay in `.bench-cache/`.

## What is reported

**Word error rate (WER).** (substituted + missing + extra words) / words in the reference, from
a word-level alignment. Totals pool the errors of all recordings rather than averaging rates.
Both texts are normalised first (`src/core/bench/normalize.ts`, version 1):

1. Lower case; accents dropped (`Schrödinger` = `schrodinger`); curly quotes straightened.
2. Bracketed annotations such as `[BLANK_AUDIO]` removed.
3. `&` → and, `%` → percent, `+` → plus, `=` → equals, `°` → degrees.
4. Apostrophes removed without splitting the word: `Dijkstra's` → `dijkstras`, `it's` → `its`.
   Contractions are **not** expanded: "it is" against "it's" is an error.
5. Every other punctuation mark and every hyphen separates words: `decrease-key` → `decrease key`.
6. Hesitation sounds (`um`, `uh`, `erm`, `hmm`, `mhm`) dropped.
7. Numbers spoken as words become digits: cardinals (`one hundred and five` → `105`), scales
   (`3.2 billion`, `three point two billion` → `3200000000`), decimals read digit by digit
   (`zero point one two` → `0.12`), years read as two pairs (`nineteen fifty-nine` → `1959`),
   ordinals (`twenty-second` → `22nd`), `a hundred` → `100`, `1,000` → `1000`, `10:30` → `1030`.
   A number phrase never continues across punctuation (`twenty, thirty` stays two numbers).
8. `ok` = `okay`, `alright` = `all right`, `vs` = `versus`, `dr` = `doctor`, `mr` = `mister`, `etc` = `et cetera`.
9. In the alignment, a compound written together on one side and apart on the other
   (`quicksort` / `quick sort`, `dataset` / `data set`) is a match, not two errors. The
   exception is a word the transcript has in two pieces from two different Whisper segments or
   chunks (`euk aryotes`): that is a defect of how the pieces were joined, and it counts.

What is not normalised still counts as an error even though a reader would not mind: `5'` for
"five prime", `-13.6` for "minus 13.6", `A*` for "A-star", British against American spelling.
That puts a small floor under the WER, the same for every configuration.

**Term recall.** Each script lists its technical terms and names (30 to 45). Every occurrence in
the reference counts once and is recalled when the alignment matched all of its words in place;
a plural or possessive *s* on the last word is accepted. The per-configuration section lists the
terms missed most often and what was written instead.

**Speed.** *x real time* is audio seconds / wall-clock seconds for the recording, audio fed as
fast as the server takes it (the plugin's file-import path). Above 1 is faster than real time.
Model loading and the warm-up request are reported separately and not included. Audio that the
chunker skips as silent costs no time, so read the speed next to the "skipped as silent" count.

**WER outside stretches.** The same rate without the words in missing and added stretches (see
below). A single repetition loop adds a hundred words at once and a skipped chunk removes fifty;
which chunk Whisper stumbles on changes with every change to the audio or the chunking, so the
plain WER of two configurations can differ by a point for no systematic reason. Compare
configurations on both numbers: the plain WER is what the reader of the note gets, the one
outside stretches says whether ordinary recognition got better or worse.

**Requests, chunks.** Requests sent (retries included; *Retries* also counts the second request
the pipeline sends, without a prompt, for a chunk whose first answer looped or started by
repeating the prompt, see `src/core/audio/loops.ts`); chunks cut at a pause and by force;
chunks *skipped as silent* by the chunker (never sent: the words in them are lost and show up as
missing words in the WER); *empty* chunks (sent, answered, no text); *failed* chunks (an error
twice, dropped by the pipeline).

**Chunk boundaries.** For every boundary with text on both sides, the four alignment steps
before and after it are "at the boundary". Reported separately for forced cuts and cuts at a
pause: reference words *lost*, *changed*, transcript words *added*, and how many of the added
words *repeat* a word from the other side of the cut; and the error rate of those words against
the error rate of all the other words. A forced-cut rate well above the rate elsewhere is the
cost of cutting mid-sentence. A cut is *forced* when the chunk reached the maximum length with no
pause of the configured length, as the chunker itself reports it (`cut: "limit"`); the chunker
then moves the cut back to the longest gap between words in the last seconds, so a chunk that
ended in a forced cut is usually shorter than the maximum.

**Stretches.** Eight or more words in a row missing from the transcript are a *missing stretch*:
a chunk skipped as silent, dropped, or cut off by Whisper. Eight or more extra words in a row
are an *added stretch*: Whisper repeating a passage or inventing one. Both are counted on their
own (words and number of stretches) and are left out of the boundary and "elsewhere" rates, so
one dropped chunk does not hide what happens at ordinary boundaries. They are all in the WER.

**Words broken in two.** Words that the note shows as two pieces (`euk aryotes`, `nucleot ides`),
found by gluing the two words around every seam and finding the result in the reference at that
place. Counted separately for seams between two Whisper segments of one chunk (the plugin joins
segments with a space) and for chunk boundaries (the cut fell inside the word).

**Live lag.** The run is offline, but the time whisper took for each chunk is known, so the lag
a live recording would have had is computed: chunks become available when they are cut and are
transcribed one at a time. Reported per recording (maximum) and for the long recording also
mean and the wait after "stop". The lag counts from the cut, not from the end of the chunk: a
chunk that ended in a forced cut is cut when the maximum length is reached and ends at a gap up
to `--seek-back` seconds earlier, so the text of its last words arrives up to that much later
than the lag says, and the audio after the gap waits for the next chunk. No audio waits longer
than the maximum chunk length plus the lag, as before.

**Memory.** For the long recording: peak resident memory of the benchmark process and of
whisper-server, and the most GPU memory in use on the whole card (other programs included).

## Result files

`bench/<version>-<tag>.json` holds everything above per configuration and per recording, the
machine, the whisper-server binary's hash, the model files, and the corpus hashes;
`bench/<version>-<tag>.md` is the same as tables. Chunk-by-chunk transcripts of a run are kept
outside git in `.bench-cache/runs/<version>-<tag>/` for looking at individual errors: per chunk
the text that went into the note, Whisper's segments as the server sent them, and, when the chunk
was asked for a second time, the first answer (`asked again after:`; `segments:` is then the
second answer, and the text shows which of the two was used).

Only compare results with the same corpus version and normalisation version (both are in the
file and in the first lines of the tables).

## Results so far

All on one machine (Ryzen 5 7600X, RTX 5070, whisper.cpp CUDA build, `large-v3-turbo`), corpus
v1, default settings. The files are named 0.3.3 because that was the version in the manifest
when they were measured; the last two measure the code released as 0.4.0. Whole corpus, glossary
on / off:

| File (`bench/0.3.3-<tag>.md`) | Code | WER | WER outside stretches | Term recall | Error rate at forced cuts | Words added in stretches |
| --- | --- | --- | --- | --- | --- | --- |
| baseline-gpu | 0.3.3 as released, run twice | 11.36% / 8.32% | 4.84% / 3.53% | 89.7% / 88.7% | 21.8% / 21.6% | 452 in 20 / 140 in 4 |
| after-join | + a word split across two segments is joined | 10.42% / 6.67% | 4.05% / 2.28% | 93.1% / 92.3% | 21.8% / 20.5% | 430 in 17 / 80 in 2 |
| cuts | after-join + quiet voices + forced cuts moved to a gap | 3.85% / 1.40% | 2.11% / 1.40% | 96.6% / 96.7% | 2.1% / 2.9% | 268 in 10 / 0 in 0 |
| prompt-guard | after-join + quiet voices + second request without a prompt | 2.55% / 2.74% | 2.09% / 2.17% | 97.5% / 96.0% | 20.6% / 19.7% | 47 in 4 / 42 in 4 |
| merged | all of the above together | 1.26% / 1.43% | 1.21% / 1.37% | 97.4% / 96.8% | 2.1% / 3.4% | 8 in 1 / 8 in 1 |
| final | the same transcription code, run again an hour later | 1.26% / 1.43% | 1.21% / 1.37% | 97.4% / 96.8% | 2.1% / 3.4% | 8 in 1 / 8 in 1 |

- baseline-gpu and after-join skip the lecture recorded 30 dB down as silence: its 552 missing
  words are 3.58 points of their WER. With quiet voices transcribed that recording has a WER of
  0.54% (quiet, glossary on; the same in merged and final, on and off).
- Partial runs, not comparable with the totals above: joinfix (7 recordings, the split-word fix),
  quiet (11 recordings), prompt-e1 and prompt-e3-words40 (11 recordings, the loop guard and a
  40-word glossary), cuts-seek (13 recordings, `--seek-back=5,10`: looking back 10 s was not
  better than 5 s). prompt-review is prompt-guard after its review, with the same figures.
- Speed over the corpus: 33.2 times real time with the glossary and 34.1 without, in merged and
  in final. Before the four configurations of baseline-gpu the CPU was 30%, 81%, 82% and 65%
  busy with other programs (the GPU 0%), so its speeds (29.7 and 30.4 with the glossary, 34.6
  and 34.3 without) are not compared with the later ones here.
- merged and final count 3 words broken in two in each configuration (baseline-gpu: 63 / 64,
  after-join: 0 / 1). All three are the number 20,000, which Whisper split after "20" between
  two segments. The per-chunk transcripts have it as "20,000", and the plugin joins a segment
  that begins with a comma without a space, so the note does not show these as two pieces.

**How far two runs of the same code differ.** merged and final ran the same transcription code
on the same audio (the corpus hashes and the whisper-server binary are the same in both files),
an hour apart, each as a fresh process with a freshly started server:

| | merged | final |
| --- | --- | --- |
| Wrong words (substituted / missing / extra), glossary on | 93 / 65 / 37 | 93 / 65 / 37 |
| Wrong words, glossary off | 103 / 74 / 43 | 103 / 74 / 43 |
| Requests, second requests, chunks, forced cuts, skipped chunks, per recording | | the same in all 27 recordings, on and off |
| Speed over the corpus (x real time), on / off | 33.25 / 34.14 | 33.24 / 34.12 |
| Speed of a single recording, final against merged | | -2.7% to +3.8% on, -1.1% to +0.4% off |
| Speed by kind of recording, final against merged | | within 0.8% |
| Request time, median per recording, final against merged | | -3.7% to +2.5% on, -1.2% to +1.3% off |
| Live lag, maximum per recording | | within 0.03 s |
| Long lecture: seconds, on / off | 78.7 / 75.1 | 78.6 / 75.2 |
| Long lecture: peak memory of the benchmark process, MB | 599 / 607 | 597 / 603 |
| Long lecture: peak memory of whisper-server, MB | 472 / 434 | 470 / 435 |
| Long lecture: GPU memory in use on the whole card, MB | 3204 / 3170 | 3185 / 3151 |

Every figure in the two result files that does not depend on the clock is equal (per recording,
by kind and in the totals), and the chunk-by-chunk transcripts in `.bench-cache/runs/` are the
same text in all 54 files: they differ only in the seconds each chunk took. The baseline's two
repeats inside one run were identical too. So on this machine the run-to-run noise in every
accuracy figure is zero, and in speed it is under 0.1% for the corpus and up to about 4% for one
recording of two to five minutes. Before the glossary configuration of final started, the CPU
was 61% busy with other programs (2.5% in merged); that configuration is the one with the larger
spread in speed.

What a zero does not say: that a small difference between two versions means the better one is
better on other audio. Whisper gives the same answer to the same request here, but a change to
the chunking or the prompt changes the requests, and which chunk Whisper stumbles on then is
chaotic. merged is 4 wrong words worse than cuts with the glossary off (220 against 216 of
15,420) although no second request was sent in the recordings concerned: single words differ in
single chunks. Differences of that size are repeatable on this corpus and mean nothing beyond
it.

## Limits

- Synthetic speech, two voices, American English, one microphone-free signal path. See the top.
- The room noise is steady. Real rooms have speech-like noise (other students), which is harder.
- The user's own recordings (8 files, 7.3 minutes) have no reference transcript: speed and chunk
  counts only.
- Timings vary with what else the machine is doing; a few percent in speed is noise (see above).
  Identical runs gave identical transcripts on this machine; that is not guaranteed on other
  hardware or another whisper.cpp build, and which chunk Whisper stumbles on is chaotic: change
  the audio or the chunking slightly and a repetition loop appears or disappears. That is why the
  error rate is also reported outside stretches.
- One or two runs per configuration, one model, one GPU. There is no result file for the CPU.
- The offline run does not exercise audio capture, the AudioWorklet, or Obsidian.

# Long-lecture summary check

`npm run bench:summary` (`scripts/summary-long.ts`) builds a transcript of about two and a half
hours from the per-chunk transcripts of a transcription benchmark run in `.bench-cache/runs/`,
summarizes it with the plugin's own code against Ollama (qwen3.5:9b, 32768 tokens), and runs the
old single call, which cuts the transcript to the context budget, for comparison. It counts with
the citation checker (`src/core/faithfulness.ts`) how many citations are supported (a transcript
paragraph within 20 s of the cited time shares a content word with the bullet), how many point
into each third of the lecture and how many point past the place where the old call stops
reading. `--layout=cs:2,bio:2,phys:1` puts the phys lecture only in the last 30 minutes, after
that place; the default gives each topic a third. `--dry` prints the transcript and the plan
without calling the model. Results: `bench/<version>-<tag>.md` and `.json`; the transcript, the
notes on each part and both summaries are in `.bench-cache/summary-long/<tag>/`.

Since 0.4.0 the check also counts what the citation counts do not show (`shape` in the `.json`,
one line in the `.md`): the bullets of the summary outside the review questions with and without
a timestamp, the terms under *Terms and definitions* that have more than one bullet (case,
emphasis and punctuation ignored), the longest stretch of the lecture between two cited times,
and the parts whose notes were asked for a second time (`askedAgain`).
`--remeasure=bench/a.json,bench/b.json` prints the same counts for summaries already saved,
without a model; `--no-baseline` leaves the old single call out.

The corpus has three lectures of about four minutes, so every topic's stretch is the same
lecture read again and again in the benchmark's recording conditions. The numbers compare ways of
summarizing; they say nothing about real lectures, and one run per configuration is one sample of
a model that varies from run to run.

| run (tag) | how | calls | seconds | citations supported | citations by third of the lecture | citations past the old cut |
|---|---|---|---|---|---|---|
| lc-summary-thirds | 2 parts of 68,000 characters, model merges the notes | 3 | 55.5 | 51/51 | 18, 14, 19 | 0 |
| lc-summary-tail | same | 3 | 58.9 | 54/54 | 27, 2, 25 | 25 |
| lc-summary-thirds-45k | 4 parts of at most 45,000 characters, model merges the notes | 5 | 91.2 | 41/49 | 28, 2, 19 | 7 |
| lc-summary-tail-45k | same | 5 | 104.9 | 52/53 | 21, 15, 17 | 17 |
| lc-summary-thirds-joined | 4 parts, notes joined in code, model writes the sentence and the questions | 5 | 69.2 | 117/121 | 48, 31, 42 | 22 (18 supported) |
| lc-summary-tail-joined | same (what the plugin does) | 5 | 58.3 | 110/112 | 49, 33, 30 | 30 |
| merged-summary | same, thirds layout, on the merged code | 5 | 64.5 | 87/94 | 20, 23, 51 | 31 (26 supported) |
| sum2-rule-a | same; notes judged, a short part asked again with the rule repeated after the transcript (a form that was not kept) | 6 | 82.1 | 83/87 | 23, 22, 42 | 18 (16 supported) |
| sum2-rule-b | same | 5 | 60.8 | 121/125 | 54, 25, 46 | 26 (25 supported) |
| sum2-rule-c | same | 6 | 74.1 | 100/102 | 36, 22, 44 | 22 |
| sum2-a | same; a short part asked again by showing the model its own answer (what the plugin does) | 6 | 82.6 | 126/131 | 55, 28, 48 | 21 (18 supported) |
| sum2-b | same | 7 | 91.9 | 133/137 | 57, 27, 53 | 24 (23 supported) |
| sum2-c | same | 6 | 71 | 121/126 | 49, 27, 50 | 24 (23 supported) |
| single call, in the seven runs | transcript cut at 1:54:38 or 1:55:27, about 33,000 characters unread | 1 | 15.5 to 24.4 | 34 to 42 citations, all supported except 2 of 41 in one run | thirds layout: 18 to 26, 2 to 10, 9 to 15; tail layout: 23 to 30, 9 to 11, 0 | 0 |

Each file is `bench/0.3.3-<tag>.md`, the sum2 ones `bench/0.4.0-<tag>.md`; the six sum2 runs
were made without the single call (`--no-baseline`). lc-summary-thirds-joined and merged-summary are the same
transcript, layout and way of summarizing (the review between them changed how notes are joined
only for answers these runs do not contain: run through the changed code, the saved notes of
the earlier run give its summary word for word). They gave 117 of 121 citations supported
(96.7%) in 69.2 s and 87 of 94 (92.6%) in 64.5 s. Two runs of the same thing differ by that
much, so 27 citations or 4 points of support between two rows of this table say nothing.

The citation counts leave out bullets that cite nothing. Counted from the `summary` text in the
two result files, review questions aside (`npm run bench:summary --
--remeasure=bench/0.3.3-lc-summary-thirds-joined.json,bench/0.3.3-merged-summary.json`): in
lc-summary-thirds-joined all 121 bullets have a timestamp and none of 28 terms is defined twice;
in merged-summary 94 of 141 bullets have one, 47 have none (nothing is cited between 3:10 and
1:19:57), and 11 of 34 terms are defined twice. The single call of the same run has a timestamp
on all 40 bullets.

## A part whose notes come back without timestamps

What the model did in merged-summary, read from the saved notes
(`.bench-cache/summary-long/merged-summary/part-1.md` to `part-4.md`) against those of
lc-summary-thirds-joined:

- Part 2 (37:47 to 1:17:17, the end of the cs stretch and the start of the bio stretch) came
  back with the sections it was asked for and 39 bullets, none of them with a timestamp in any
  form: no other brackets, no bare times. Its first key point is "The lecture covers two
  distinct topics", a summary of the part instead of notes on its paragraphs. In the earlier run
  the same part had 37 bullets, each with a timestamp.
- Part 1 cited its 20 other bullets and left its 11 definitions without a timestamp.
- Part 3 wrote its 16 definitions without bold ("- photon — a packet of energy [1:40:08]"). The
  join recognised a repeated term only in bold, so the terms part 2 and part 4 also defined
  came out twice: 11 of 34.

That is 39 + 11 uncited bullets in the notes and 47 in the summary (3 of part 2's definitions
were left out as repeats). No timestamp was written in a form the code failed to read.

What the code does since (`src/core/sectioned.ts`, `src/core/summarize.ts`):

- The notes on a part are judged as they come back (`judgeNotes`). When nothing came back or
  fewer than three quarters of the bullets cite a time (`MIN_CITED_SHARE`; merged-summary's
  part 1 has 65% and part 2 has 0%, the six other saved answers of the two runs 100%), the part
  is asked for once more and the better of the two answers is kept (`betterNotes`: more cited
  bullets, then fewer uncited ones, then the first). If the kept answer is still short, a line
  under *Left out of this summary* says how many of its bullets cite no time.
- The second request shows the model the start of its own answer and says how many bullets lack
  a timestamp (`buildPartRetryMessages`). The form was chosen by measuring three on part 2
  (`bench/0.4.0-retry-probe.md`, three answers each): the first request again unchanged gave a
  fully cited answer 2 times of 3, the first request with the rule repeated after the transcript
  0 times of 3, the model's own answer shown back 3 times of 3.
- A timestamp in another form is rewritten to `[m:ss]` or `[h:mm:ss]` before the notes are
  judged (`normalizeCitations`): several times or a range in one pair of square brackets, a word
  before the time, full-width brackets, minutes past 99; and, only when the time is a paragraph
  marker of that part, a time in round brackets or a bare time at the end of a bullet. No saved
  answer of the model contains such a form, so this is covered by unit tests only.
- A term that several parts define comes out once, bold or not (`termKey`). The first
  definition in lecture order is kept; when it cites no time and a later one does, the later one
  takes its place.

Measured on the same transcript and layout, three runs each (`npm run bench:summary --
--tag=sum2-a --no-baseline`, and `-b`, `-c`). The two rows on top are the runs from before the
check, counted from their saved summaries; the sum2-rule rows are the first form of the second
request (the rule repeated after the transcript), which was replaced before the code was
committed; the sum2 rows are the code as committed.

| run | calls | seconds | bullets | with a timestamp | without | citations supported | by third | terms | defined more than once | parts asked again | longest stretch between two cited times |
|---|---|---|---|---|---|---|---|---|---|---|---|
| lc-summary-thirds-joined | 5 | 69.2 | 121 | 121 | 0 | 117/121 | 48, 31, 42 | 28 | 0 | not in the code yet | 3:10 to 37:47 |
| merged-summary | 5 | 64.5 | 141 | 94 | 47 | 87/94 | 20, 23, 51 | 34 | 11 | not in the code yet | 3:10 to 1:19:57 |
| sum2-rule-a | 6 | 82.1 | 126 | 87 | 39 | 83/87 | 23, 22, 42 | 32 | 0 | 2 | 3:10 to 1:20:55 |
| sum2-rule-b | 5 | 60.8 | 125 | 125 | 0 | 121/125 | 54, 25, 46 | 31 | 0 | none | 3:10 to 37:47 |
| sum2-rule-c | 6 | 74.1 | 136 | 102 | 34 | 100/102 | 36, 22, 44 | 39 | 0 | 2 | 3:10 to 1:19:57 |
| sum2-a | 6 | 82.6 | 132 | 131 | 1 | 126/131 | 55, 28, 48 | 34 | 0 | 2 | 3:10 to 37:47 |
| sum2-b | 7 | 91.9 | 137 | 137 | 0 | 133/137 | 57, 27, 53 | 35 | 0 | 1 and 2 | 3:10 to 37:47 |
| sum2-c | 6 | 71 | 126 | 126 | 0 | 121/126 | 49, 27, 50 | 30 | 0 | 2 | 3:10 to 37:47 |

Range of the three runs of the committed code: 6 to 7 calls, 71 to 91.9 s, 126 to 137 bullets
of which 0 to 1 without a timestamp, 96.0% to 97.1% of the citations supported (121/126 to
133/137), every third of the lecture cited (49 to 57, 27 to 28, 48 to 53 citations, of which
47 to 57, 24 to 26 and 45 to 52 supported), no term defined more than once. What this does and
does not show:

- "Defined more than once" is counted with the key the join uses (`termKey`), so it cannot see
  what the join misses. In sum2-b "eigenfunctions" [1:42:08] and "eigenfunction" [2:17:55] are
  two bullets, and so are "wave function" [1:40:39] and "wave function (psi)" [2:05:32]. In the
  same summary the key points of part 4 end with [2:28:37] followed by [2:25:42]: the order
  inside a part is the model's.
- These runs were made on commit 65088ce. The review commit after it (bullets with indented
  lines under them, headings with nothing under them, a second request that fails, a bare range
  at the end of a bullet) was not run against the model: the three saved summaries hold no
  indented line and no empty section, but the first answers that were replaced were not saved.

- The first answer for part 2 fell short in all three runs (and in sum2-rule-a and -c and in
  merged-summary: 6 of the 8 runs of this layout), for part 1 in one. This part of this
  transcript is where the model drops the timestamps; why, and how often it does so on a real
  lecture, is not known.
- The second request got timestamps 4 times of 4 in the committed form and 0 times of 2 in the
  first form, where the summary then kept 39 and 34 uncited bullets and said so under *Left out
  of this summary*. With `bench/0.4.0-retry-probe.md` that is 7 of 7 against 0 of 5.
- A run that asks again takes one more call per part asked: 71 to 91.9 s against 60.8 to 69.2 s
  for the three runs that did not ask.
- The stretch 3:10 to 37:47 is uncited in every run: the first part is cited only in its first
  three minutes, as before (see below). Asking again does not look at where the citations fall.
  Looked at afterwards in the saved files, no model run: the measurement counts correctly. The
  transcript (`.bench-cache/summary-long/sum2-a/transcript.md`) has 56 paragraph markers in
  that stretch, 4:03 to 37:07, and every citation in `part-1.md` of sum2-a, -b and -c (37, 39
  and 30 of them) is one of the first five markers, 0:00, 0:48, 1:34, 2:21 and 3:10; the next
  time any run cites is 37:47, the first paragraph of part 2. The 56 paragraphs are nine more
  readings of the same cs lecture (they begin at 4:03, 6:44, 10:08, 14:11, 18:16, 22:56, 26:59,
  29:40 and 33:04; a tenth begins at 37:07, and each ends with the same homework announcement),
  so every citation of part 1 points into the first reading. `part-2.md` of the same three runs
  cites the bio lecture, which begins twelve minutes into that part, from 50:00 to 54:38 at the
  latest, and nothing in the further readings of it up to the end of the part at 1:17:17. That
  is what notes that cite a repeated lecture once, where it is first heard, look like. What the
  model does with 34 minutes of new material in one part cannot be read from this transcript;
  no prompt was changed for it.
- Three runs are the sample. Citation counts between two rows differ by as much as between two
  runs of the same row.

# Flashcards after a long lecture

`npm run bench:flashcards -- --from=<tag>` (`scripts/flashcards-long.ts`) takes the transcript
and the sectioned summary that a long-summary run saved in `.bench-cache/summary-long/<tag>/`
and makes the cards twice with the plugin's own code: with the one request there was before
0.4.0, which holds the transcript cut to the context budget, and with `generateFlashcards` as
it is now, which sends the same request and then asks the questions it left open ("Not
covered", or no line) once more from the notes of the summary. Each review question is assigned
to the stretch of the lecture whose transcript shares the most terms with it (TF-IDF; thirds of
the lecture, or the minutes given with `--bounds`). A card is a question answered with
something other than "Not covered". Results: `bench/<version>-flashcards-<tag>.md` and `.json`,
with every card.

| summary (tag) | stretches | questions by stretch | cards before, by stretch | cards after, by stretch | calls after |
|---|---|---|---|---|---|
| sum2-a (each topic a third; the cut transcript ends at 1:55:27 of 2:29:11) | thirds | 2, 2, 1 | 5 of 5: 2, 2, 1 | 5 of 5: 2, 2, 1 | 1 (transcript, 5 questions) |
| lc-summary-tail-joined (phys only after 2:00:00; the cut transcript ends at 1:54:38 of 2:29:27; `--bounds=60,120`) | 0:00 to 1:00:00, to 2:00:00, to the end | 2, 1, 2 | 3 of 5: 2, 1, 0 | 5 of 5: 2, 1, 2 | 2 (transcript, 5 questions; notes, 2 questions, 18,135 characters) |

One run each, five questions each. In the thirds layout the cut transcript still holds a
quarter of an hour of the last topic, every question is answered from it and nothing changes.
In the tail layout the two questions about the last half hour got "Not covered" from the cut
transcript and a card from the notes. The request with the transcript took 7.2 to 7.7 s when it
was first sent and 1.4 to 2.1 s when the same text had just been sent (Ollama keeps the
evaluated prompt), so the seconds in the result files compare nothing; the request with the
notes took 0.7 to 0.9 s.

What it does not show: that an answer is right (the ten cards after were read by eye next to
the summaries of the same lectures and none stood out as wrong; that is not a check), how a
model behaves that answers from the cut
transcript something it does not hold instead of "Not covered" (such a card is kept), and
anything about a real lecture. A first version answered every question of a long lecture from
the notes alone: its card for the first question repeated "O(V + E log V)" for the Fibonacci
heap from the notes of one part, where the transcript and the card from the transcript have
E + V log V. That is why the transcript is asked first and the notes only for what it left
open; that version's result file was overwritten.

What the runs showed, and what the code does about it:

- The single call never cites anything past its cut. In the tail layout the last half hour, the
  only place the phys lecture occurs, is absent from its summary.
- The notes on a part cite the first minutes of each topic in it and little after. With two
  parts of 68,000 characters (tail layout) the notes on the second part, 1:15:58 to 2:29:27,
  cite nothing before 2:00:00, where the phys lecture starts: 44 minutes of the bio lecture
  uncited. The middle third of the lecture had 9 citations in the notes and 2 after the model
  merged them. Parts are at most 45,000 characters (`PART_TARGET_CHARS`), about 50 minutes of
  speech, and four parts gave about twice the supported citations of two in the notes (117/121
  and 132/137 against 64/64 and 61/61). This does not show that a shorter part is covered more
  evenly: in both runs with joined notes the first part, 0:00 to 37:07, is cited only up to 3:10,
  and neither cites anything after 2:06:28 of 2:30. Each topic's stretch is one four-minute
  lecture repeated, so a model that notes each topic once per part gives exactly this picture,
  and more parts mean the same lecture is noted more often. Where the citations of a part fall
  can be read from `.bench-cache/summary-long/<tag>/part-<n>.md`. Whether the cap helps on a
  real lecture is not measured.
- Joining in code leaves out a term that an earlier part already defined: 16 of the 137 cited
  bullets of the notes in the thirds layout and 9 of 121 in the tail layout, all of them
  repeated definitions (the difference between the notes and the summary in those two files).
- Asked to rewrite the notes of four parts into one summary, the model invented timestamps
  (thirds layout: 8 of 49 citations unsupported, although 91 of 93 in the notes it was given were
  supported) and dropped most of the middle third. The cited bullets are therefore joined in code
  (`mergePartNotes`), exactly as the parts' notes wrote them, and the last call writes only the
  one-sentence summary and the review questions. The summary of a long lecture is longer for it:
  5 to 10 key points per part.
