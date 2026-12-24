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
