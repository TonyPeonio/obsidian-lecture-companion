# What was measured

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

## Speed on a processor (0.10.0)

`.github/workflows/setup.yml` installs whisper.cpp with the plugin's own setup on five clean GitHub
machines and times one request: 17 seconds of speech, sent as 0.9.1 sent it and as 0.10.0 does. The
words and their times were the same both ways in all fifteen comparisons. One run each. The machines
are virtual, small and not always the same: in a second run the first model took 12.6 s on Windows
and 7.5 s on Linux, again half of what it took as 0.9.1 sent it.

| Machine | `large-v3-turbo-q8_0`: 0.9.1 / 0.10.0 | `small-q8_0`: 0.9.1 / 0.10.0 |
|---|---|---|
| Windows, AMD EPYC 7763, 4 logical CPUs | 48.9 s / 24.9 s | 9.4 s / 5.2 s |
| Linux, Intel Xeon 8573C, 4 logical CPUs | 44.6 s / 22.7 s | 9.2 s / 5.1 s |
| Windows, ARM (Cobalt 100), 4 CPUs | 16.4 s / 8.4 s | 3.8 s / 2.1 s |
| Linux, ARM, 4 CPUs | 65.3 s / 33.1 s | 11.5 s / 6.2 s |
| macOS, virtual M1, 3 CPUs | 47.2 s / 24.9 s | 18.3 s / 12.3 s |

A request takes about as long for 5 seconds of sound as for 17, because Whisper always reads a window
of 30 seconds. That is why waiting pieces are joined on a slow computer, and why the setup can time a
model with five seconds of noise.

The same workflow checks the probability that nobody speaks, which decides about faint sound
(0.6 is the limit). As 0.9.1 asked, the same quiet voice got 0.05 or less at the start and 0.76 after
a stretch with only a fan (`base`; `small-q8_0`: 0.01 and 0.83): it got the fan's number. As 0.10.0
asks, the voice gets 0.05 and the fan 0.76 whatever came before.

## Joined audio and accuracy (0.11.0)

On a computer that is behind, 0.10.0 and later send the pieces of sound that wait as one request of up
to 28 seconds. `.github/workflows/accuracy.yml` transcribes the benchmark's lectures twice on the same
machine, with every piece on its own and joined as far as possible, with the course vocabulary on. One
run each, Linux, 4 logical CPUs.

| 18 recordings, about 9,900 words | `large-v3-turbo-q8_0` | `small-q8_0` |
|---|---|---|
| Requests: single / joined | 330 / 208 | 330 / 208 |
| Wrong, missing or added words | 160 / 127 | 136 / 140 |
| Word error rate | 1.61% / 1.28% | 1.37% / 1.42% |
| Technical terms written correctly, of 967 | 947 / 947 | 936 / 934 |

So joining does not cost accuracy here. Where a lecture has no pauses, or noise covers them, the pieces
are close to 20 seconds long already and are not joined; the difference comes from the other
recordings, where joining takes a third to a half of the requests. Half of the gain of the large model
is one quiet recording to which it had added 15 words, so do not expect that much elsewhere.

**Small or large?** Sent piece by piece, the small model made 136 errors and the large one 160: on
clean, synthetic English the larger model is no better. In loud noise (5 dB) it is: 30 errors against
49. OpenAI's own figures on real recordings ([paper](https://arxiv.org/abs/2212.04356), full-precision
`small` and `large-v2`) are clearer: 22.3% against 19.6% on interviews with speakers of African
American English, 11.1% against 9.7% on earnings calls, and 10.2% against 4.5% on German sentences
read aloud. That is why the checklist offers the large model where it keeps up, and says what it is
better at.

## Summaries on a computer without a graphics card (0.11.0)

`.github/workflows/summary.yml` installs Ollama on five clean GitHub machines, downloads the chat model
the setup suggests there and summarizes the benchmark's lecture scripts as a transcript of 10 and of 50
minutes. One run for each figure; the machines are virtual and small.

| Machine | Suggested model | 10 minutes: first word / whole summary | 50 minutes |
|---|---|---|---|
| macOS, virtual M1, 7 GB | `qwen3.5:2b` | 29 s / 100 s | 67 s / 192 s |
| Windows, x64, 4 logical CPUs, 16 GB | `qwen3.5:4b` | 75 s / 243 s | 134 s / 435 s |
| Linux, x64, 4 logical CPUs, 15 GB | `qwen3.5:4b` | 41 s / 292 s | 210 s / 667 s |
| Linux, ARM, 4 CPUs, 16 GB | `qwen3.5:4b` | 78 s / 229 s | 666 s / 921 s |
| Windows, ARM, 4 CPUs, 16 GB | `qwen3.5:4b` | 189 s / 416 s | 826 s / 1097 s |

A test in a real Obsidian waits twelve minutes for the first word and gets the summary from the one request.

**Times.** `qwen3.5:2b` gave none of the 90 points of its first two summaries a time (in a later run it
did so for the key points). From the transcript the plugin finds one for 77 of them. To see whether it
finds the right one, the times `qwen3.5:4b` had written in four ten-minute summaries were taken out and
looked up again: 183 of 184 were found, 147 in the paragraph the model had cited and 36 in the one next
to it. In six summaries by `qwen3.5:4b`, 293 of 316 times pointed at a stretch that shares a
word with the point. The other 23 were replaced, and read one by one: each now names the paragraph the
point is about.

## What makes a summary quicker without a graphics card (0.11.1)

`.github/workflows/speed.yml` (by hand) sends the plugin's own request to one chat model after the other on
the same machine and reads Ollama's timing of each step. All machines have 4 logical CPUs and 16 GB, and
Ollama 0.40.25 on the processor alone. The same kind of runner can have one of several processors, so only
figures from one row compare exactly.

**Where the time goes.** Loading the model takes 2 to 15 seconds. The rest is reading the lecture and writing
the summary. For ten minutes of lecture writing takes longer; for fifty, reading does on ARM and on older
x64 processors.

| 10 minutes of lecture | `qwen3.5:4b` | `qwen3.5:9b` | `gemma4:e2b-it-qat` |
|---|---|---|---|
| Windows, ARM (Cobalt): read / write / whole | 177 / 225 / 405 s | 362 / 408 / 776 s | 21 / 170 / 194 s |
| Windows, x64 (Xeon 8573C) | 64 / 231 / 300 s | 114 / 508 / 637 s | – |
| Linux, x64 (Xeon 6975P-C) | 38 / 275 / 317 s | 69 / 533 / 607 s | – |

| 50 minutes of lecture | `qwen3.5:4b` | `gemma4:e4b-it-qat` | `qwen3.5:9b` |
|---|---|---|---|
| Windows, ARM (Cobalt): read / write / whole | 814 / 226 / 1043 s | 325 / 268 / 598 s | – |
| Linux, x64 (EPYC 9V74) | 304 / 399 / 708 s | 203 / 332 / 539 s | – |
| Windows, x64 (EPYC 9V74) | – | – | 402 / 528 / 939 s |
| Windows, x64 (EPYC 9V45) | 129 / 226 / 385 s | 98 / 243 / 347 s | – |
| Linux, x64 (Xeon 6975P-C) | 206 / 358 / 568 s | – | 324 / 554 / 883 s |

The 9B model, suggested until 0.11.0 from 20 GB of memory up without a graphics card, takes about a quarter of
an hour for fifty minutes of lecture. `gemma4:e4b-it-qat` is suggested there now, and in place of `qwen3.5:4b`
from 16 GB up. It takes 5.6 GB of memory, `qwen3.5:4b` 4.2 to 4.8 GB. With 12 GB the suggestion stays `qwen3.5:4b`,
with 8 GB `qwen3.5:2b`.

Set up by the plugin on clean machines as in the table for 0.11.0 (first word / whole summary, 50 minutes),
Windows on ARM went from 826 / 1097 s to 329 / 584 s and Linux on ARM from 666 / 921 s to 590 / 806 s.
Eighty minutes of lecture on Linux x64, one run each: 775 / 1513 s with `qwen3.5:4b`, 591 / 1120 s with
`gemma4:e4b-it-qat`.

**Are the summaries as good?** Lectures of 4, 10 and 50 minutes (the benchmark's three scripts, alone and one
after the other) and a German one, read against what was said:

- `gemma4:e2b-it-qat` is the quickest and names the most terms, and it is not suggested: in five of 12
  summaries it said that a synonymous mutation "changes one amino acid but keeps it the same". The 25 by
  `qwen3.5:4b` and the seven by `gemma4:e4b-it-qat` that mention it have it right.
- **50 minutes, five summaries each.** The seven announcements (midterm, homework, readings, lab, problem set,
  quiz) were all in every one by `gemma4:e4b-it-qat`; three of the five by `qwen3.5:4b` lacked one or more. Gemma listed
  3 to 5 of the questions from class, Qwen 2 to 4. In turn Gemma left out examples and asides (sickle cell
  anemia, lazy deletion, base editors) that Qwen usually had.
- **4 minutes, two each.** Here Gemma was the less complete one: it missed the reading for next time once.
- All six summaries of the German lecture came out in English, although the request asks for the language of
  the lecture. Fixed in 0.11.2, see [below](#the-language-of-a-summary-0112).

**Tried and not used.** More threads or a larger batch made no difference beyond that between two runs.
The builds of `qwen3.5:4b` that draft words ahead were slower with drafting than without (267 and 324 s against
245 s on Windows, 351 and 366 s against 303 s on Linux). `granite4:tiny-h` was done in a quarter of the
time and named 24 to 28 of the 96 terms; `lfm2.5:8b-a1b` wrote its thoughts into the summary.

**Flashcards** made right after a summary were a second request that began with other instructions, so the model
read the lecture again. They now go on with the summary's conversation where the lecture is at least three
times as long as its summary. The same five questions, both answered in full:

| | On its own | As the next turn |
|---|---|---|
| `qwen3.5:4b`, Linux x64, 45 minutes | 280 s | 91 s |
| `gemma4:e4b-it-qat`, Linux x64, 50 minutes | 120 s | 26 s |
| `gemma4:e4b-it-qat`, Windows ARM, 50 minutes | 339 s | 37 s |

## The language of a summary (0.11.2)

`.github/workflows/language.yml` (by hand) has short lectures in German, Spanish, French, Portuguese, Italian,
Polish, Chinese and Japanese (`scripts/lectures.ts`, two to four minutes each, written for this test)
summarized with the plugin's own code by the four chat models the setup suggests, on Linux without a graphics card.
A line counts as English when it has more frequent English words than words of the lecture's language.

The first 450 tokens of a summary, one for each model and lecture, 32 for each way to ask:

| What the request says | In the lecture's language | Section headings translated |
|---|---|---|
| "in the language of the lecture" (until 0.11.1) | 0 of 32 | 0 |
| the same once more after the transcript | 6 of 32 | 0 |
| the language by name, after the transcript | 23 of 32 | 0 |
| the language by name, in the instructions (*Summary language* filled in, until 0.11.1) | 31 of 32 | 2 (`gemma4:e4b-it-qat`, Spanish and Portuguese) |

The plugin now names the language in the instructions, says that the headings stay, and repeats the name after the
transcript. Without the repetition `qwen3.5:9b` began one Japanese and one Italian summary of eight in English.

Whole summaries with 0.11.2, two for each model and lecture: 64 of 64 in the lecture's language, 2 of their
1,598 lines read as English, every heading as asked. Also in their language were
the summaries of 50 minutes, of a lecture read in parts and of a meeting, one each in German and Portuguese by
`qwen3.5:4b` and `gemma4:e4b-it-qat`.
With "Write the summary in English." in the student's own instructions, the summary was in English.

Two things went wrong on the way and are repaired by the plugin, not left to the model. Asked for the last two sections
of a German lecture read in parts, `qwen3.5:4b` translated their headings, and both were lost (two runs); they are
now taken in the order they were asked for, and were there in the next run. And some sections came as plain lines
without list marks. In 159 summaries from these runs, 7 had deadlines and 9 had review questions that the plugin
could not read. With the marks put back 0 and 2 are left, the 2 being the lost sections. Of 17
summaries of lectures that announced nothing, one had a deadline that was made up: `qwen3.5:2b` wrote in Japanese
that details would follow.

What this does not say: the lectures are written, not spoken, so nothing about recognizing speech in these
languages. The summaries were counted, and a few in each model's output read; `qwen3.5:2b` wrote some odd
words and one wrong result in Polish. The other 24 languages the plugin recognizes are tested for being recognized
in about fifty words, not with a chat model.

## The language Whisper is told (0.11.3)

`.github/workflows/speech-language.yml` (by hand) has the same eight lectures read aloud by the voices of macOS and
transcribed with the plugin's own code, on Linux without a graphics card: with `small-q8_0` for about two minutes
each, with `large-v3-turbo-q8_0` for 25 to 44 seconds of four of them. Whisper was told the right language, told English
(the setting until 0.11.2, unless it was changed), and left to recognize the language (`auto`, *Several languages*
in the setup).

Words that are wrong, missing or too many, for every 100 said (letters in Chinese and Japanese; more than 100 when
the text is longer than what was said):

| Spoken | Model | Right language | *Several languages* | English | Written in, when told English |
|---|---|---|---|---|---|
| German | `small-q8_0` | 12 | 12 | 91 | English |
| Spanish | `small-q8_0` | 3 | 3 | 97 | English |
| French | `small-q8_0` | 8 | 8 | 96 | English |
| Portuguese | `small-q8_0` | 9 | 9 | 98 | English |
| Italian | `small-q8_0` | 3 | 3 | 6 | Italian |
| Polish | `small-q8_0` | 6 | 6 | 126 | English |
| Chinese | `small-q8_0` | 36 | 36 | 246 | English |
| Japanese | `small-q8_0` | 5 | 5 | 198 | English |
| German | `large-v3-turbo-q8_0` | 3 | 3 | 3 | German |
| Spanish | `large-v3-turbo-q8_0` | 10 | 10 | 93 | English |
| Polish | `large-v3-turbo-q8_0` | 3 | 3 | 58 | English |
| Japanese | `large-v3-turbo-q8_0` | 0 | 0 | 186 | English |

- Told English, Whisper wrote a rough translation in 10 of 12: "Boten-RNA" became "botanical RNA".
- *Several languages* was as good as the right language, and took 1.5 to 2 times as long: Whisper reads the sound in
  once more to recognize the language. **Test** in the setup has taken that into account since 0.11.3.
- `small.en`, which knows English only, was told German: 89 wrong for every 100 words, and what it wrote makes no
  sense ("We are going to the next room, and today we are going to the next room").
- The Chinese was said and compared in simplified characters; the model wrote traditional ones, which count as wrong.

What this does not say: these are clear synthetic voices without noise, one for each language and one language in
each recording. A lecture hall, an accent, or a change of language in the middle of a sentence is harder, for
*Several languages* above all. That whisper.cpp takes the codes of all 57 languages the setup offers was
checked; how well it writes the other 48 (without English) was not.

## Summaries in the languages the plugin does not recognize (0.11.4)

The setup offers 24 languages for speech that the plugin cannot tell by the words of a transcript. A short lecture
in each of them (`scripts/lectures-short.ts`, about a hundred words, Serbian in both scripts) was summarized by the
same four chat models with the same workflow, with and without the language chosen in the setup:

| | Mostly in English | Lines in English |
|---|---|---|
| Without it (until 0.11.3) | 75 of 93 summaries | 1,151 of 1,591 |
| With it (0.11.4) | 0 of 100 summaries | 2 of 1,790 |

- The words of four of the lectures were taken for another language: Macedonian and Cyrillic Serbian for Bulgarian,
  Malay for Indonesian, Galician for Portuguese. For these the setup's answer now counts for more than the words.
- The request has the language's own name too, "Icelandic (íslenska)". With the English name alone, `qwen3.5:4b` wrote
  three of four Icelandic summaries wholly or half in English, and `qwen3.5:2b` two of four each in Latvian and Swahili.
  With both names all twelve were right.
- A lecture in Cyrillic Serbian got a Cyrillic summary from `qwen3.5:2b` and `qwen3.5:4b` (eight of eight), but
  `gemma4:e4b-it-qat` answered in Latin letters every time, whatever it was told.

What this does not say: how good the summaries are. The lectures were written for this test by a language
model and not checked by native speakers, the lines were counted, and only some summaries were read. The small
models make more mistakes here than in the larger languages.
