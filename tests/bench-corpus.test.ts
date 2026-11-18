import { describe, expect, it } from "vitest";
import { encodeWav, rms } from "../src/core/audio/wav";
import { addNoise, applyGainDb, hashString, joinWithGaps, parseWav, roomNoise, seededRandom, speechLevel, squeezePauses, trimSilence } from "../src/core/bench/audio";
import { buildItem, CORPUS, type CorpusItem, SAMPLE_RATE, type SynthJob, synthJobs } from "../src/core/bench/corpus";
import { normalizeForWer } from "../src/core/bench/normalize";
import { type BenchFile, type ItemResult, markdownTable, renderMarkdown, runGroups, summarize, sumItems } from "../src/core/bench/report";
import { LECTURE_SCRIPTS, scriptReference, spokenForm, writtenForm } from "../src/core/bench/scripts";
import { alignWords, termRecall } from "../src/core/bench/wer";

function tone(sec: number, level = 0.3, hz = 220): Float32Array {
	const out = new Float32Array(Math.round(sec * SAMPLE_RATE));
	for (let i = 0; i < out.length; i++) out[i] = level * Math.SQRT2 * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE);
	return out;
}

const silence = (sec: number): Float32Array => new Float32Array(Math.round(sec * SAMPLE_RATE));

function concat(...parts: Float32Array[]): Float32Array {
	const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

describe("WAV reading", () => {
	it("round-trips the plugin's own WAV encoding", () => {
		const pcm = tone(0.1);
		const back = parseWav(new Uint8Array(encodeWav(pcm, SAMPLE_RATE)));
		expect(back.sampleRate).toBe(SAMPLE_RATE);
		expect(back.pcm.length).toBe(pcm.length);
		for (let i = 0; i < pcm.length; i += 97) expect(back.pcm[i]).toBeCloseTo(pcm[i] ?? 0, 3);
	});

	it("reads an 18-byte fmt chunk, skips unknown chunks, and mixes stereo to mono", () => {
		// RIFF, fmt (18 bytes), LIST (3 bytes + pad), data: two stereo frames.
		const bytes = new Uint8Array(12 + 8 + 18 + 8 + 4 + 8 + 8);
		const view = new DataView(bytes.buffer);
		const ascii = (o: number, t: string): void => { for (let i = 0; i < t.length; i++) bytes[o + i] = t.charCodeAt(i); };
		ascii(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); ascii(8, "WAVE");
		ascii(12, "fmt "); view.setUint32(16, 18, true);
		view.setUint16(20, 1, true); view.setUint16(22, 2, true); view.setUint32(24, 16000, true); view.setUint32(28, 64000, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
		ascii(38, "LIST"); view.setUint32(42, 3, true);
		ascii(50, "data"); view.setUint32(54, 8, true);
		view.setInt16(58, 16384, true); view.setInt16(60, 0, true); view.setInt16(62, -16384, true); view.setInt16(64, -16384, true);
		const wav = parseWav(bytes);
		expect(wav.sampleRate).toBe(16000);
		expect([...wav.pcm]).toEqual([0.25, -0.5]);
	});

	it("rejects files that are not 16-bit PCM WAV", () => {
		expect(() => parseWav(new Uint8Array(20))).toThrow("Not a WAV file");
		const bytes = new Uint8Array(encodeWav(tone(0.01), SAMPLE_RATE));
		new DataView(bytes.buffer).setUint16(34, 24, true);
		expect(() => parseWav(bytes)).toThrow("Unsupported WAV");
		expect(() => parseWav(new Uint8Array(encodeWav(tone(0.01), SAMPLE_RATE)).slice(0, 36))).toThrow("no data chunk");
	});
});

describe("deterministic audio building blocks", () => {
	it("generates the same numbers for the same seed", () => {
		const a = seededRandom(42);
		const b = seededRandom(42);
		const c = seededRandom(43);
		const seqA = [a(), a(), a()];
		expect([b(), b(), b()]).toEqual(seqA);
		expect([c(), c(), c()]).not.toEqual(seqA);
		expect(seqA.every((v) => v >= 0 && v < 1)).toBe(true);
		expect(hashString("cs-natural")).toBe(hashString("cs-natural"));
		expect(hashString("cs-natural")).not.toBe(hashString("cs-natural2"));
	});

	it("trims silence at both ends but not inside", () => {
		const pcm = concat(silence(0.5), tone(0.2), silence(0.3), tone(0.2), silence(0.7));
		const trimmed = trimSilence(pcm, SAMPLE_RATE);
		expect(trimmed.length / SAMPLE_RATE).toBeCloseTo(0.7 + 0.04, 2);
		expect(trimSilence(silence(1), SAMPLE_RATE).length).toBe(0);
	});

	it("squeezes long pauses and leaves short ones", () => {
		const pcm = concat(tone(1), silence(1), tone(1), silence(0.2), tone(1));
		const squeezed = squeezePauses(pcm, SAMPLE_RATE, 0.3);
		expect(squeezed.length / SAMPLE_RATE).toBeCloseTo(1 + 0.3 + 1 + 0.2 + 1, 1);
		expect(squeezePauses(tone(1), SAMPLE_RATE, 0.3).length).toBe(tone(1).length);
	});

	it("joins utterances with the requested gaps and says where each landed", () => {
		const { pcm, placed } = joinWithGaps([tone(1), tone(0.5), tone(0.25)], [0.5, 1, 0], SAMPLE_RATE);
		expect(pcm.length / SAMPLE_RATE).toBeCloseTo(3.25);
		expect(placed).toEqual([{ startSec: 0, endSec: 1 }, { startSec: 1.5, endSec: 2 }, { startSec: 3, endSec: 3.25 }]);
		expect(rms(pcm.subarray(1.1 * SAMPLE_RATE, 1.4 * SAMPLE_RATE))).toBe(0);
	});

	it("measures the speech level without the pauses", () => {
		const pcm = concat(tone(1, 0.2), silence(3), tone(1, 0.2));
		expect(speechLevel(pcm, SAMPLE_RATE)).toBeCloseTo(0.2, 2);
		expect(rms(pcm)).toBeLessThan(0.15);
		expect(speechLevel(silence(1), SAMPLE_RATE)).toBe(0);
	});

	it("makes repeatable room noise of unit level", () => {
		const a = roomNoise(SAMPLE_RATE, SAMPLE_RATE, 7);
		expect(rms(a)).toBeCloseTo(1, 5);
		expect([...roomNoise(SAMPLE_RATE, SAMPLE_RATE, 7).subarray(0, 50)]).toEqual([...a.subarray(0, 50)]);
		expect([...roomNoise(SAMPLE_RATE, SAMPLE_RATE, 8).subarray(0, 50)]).not.toEqual([...a.subarray(0, 50)]);
	});

	it("adds noise at the requested signal-to-noise ratio", () => {
		const speech = concat(tone(2, 0.1), silence(1), tone(2, 0.1));
		for (const snr of [15, 5]) {
			const noisy = addNoise(speech, SAMPLE_RATE, snr, 1);
			const noise = new Float32Array(speech.length);
			for (let i = 0; i < noise.length; i++) noise[i] = (noisy[i] ?? 0) - (speech[i] ?? 0);
			expect(20 * Math.log10(0.1 / rms(noise))).toBeCloseTo(snr, 1);
			// The pause is no longer silent: with noise this loud the chunker's 0.01 threshold never sees a pause.
			expect(rms(noisy.subarray(2.2 * SAMPLE_RATE, 2.8 * SAMPLE_RATE))).toBeGreaterThan(0.01);
		}
	});

	it("turns the mix down instead of clipping, keeping the ratio", () => {
		const loud = tone(2, 0.6);
		const noisy = addNoise(loud, SAMPLE_RATE, 0, 3);
		let peak = 0;
		for (const v of noisy) peak = Math.max(peak, Math.abs(v));
		expect(peak).toBeLessThanOrEqual(0.9801);
	});

	it("applies gain in decibels", () => {
		const quiet = applyGainDb(tone(0.5, 0.2), -20);
		expect(rms(quiet)).toBeCloseTo(0.02, 3);
		expect(rms(applyGainDb(tone(0.5, 0.2), -30))).toBeLessThan(0.01);
	});
});

describe("lecture scripts", () => {
	it("splits {written|spoken} markup both ways", () => {
		const s = "Jennifer {Doudna|Dowdna} used {Cas9|Cass nine} in 2012.";
		expect(writtenForm(s)).toBe("Jennifer Doudna used Cas9 in 2012.");
		expect(spokenForm(s)).toBe("Jennifer Dowdna used Cass nine in 2012.");
	});

	it("has three subjects with questions from a student, numbers and names", () => {
		for (const script of Object.values(LECTURE_SCRIPTS)) {
			const reference = scriptReference(script);
			expect(reference).not.toMatch(/[{}|]/);
			expect(normalizeForWer(reference).length).toBeGreaterThan(450);
			expect(script.paragraphs.filter((p) => p.who === "S").length).toBeGreaterThanOrEqual(2);
			expect(script.paragraphs.filter((p) => p.who === "S").every((p) => p.say.join(" ").trim().endsWith("?"))).toBe(true);
			expect(reference).toMatch(/\d{4}/);
			for (const p of script.paragraphs) for (const s of p.say) expect(spokenForm(s)).not.toMatch(/[{}|<>&]/);
		}
		expect(Object.keys(LECTURE_SCRIPTS).sort()).toEqual(["bio", "cs", "phys"]);
	});

	it("only scores terms that the script actually says", () => {
		for (const script of Object.values(LECTURE_SCRIPTS)) {
			const ref = normalizeForWer(scriptReference(script));
			const recall = termRecall(ref, ref, alignWords(ref, ref), script.terms);
			const found = recall.terms.map((t) => t.term);
			expect(script.terms.filter((t) => !found.includes(t))).toEqual([]);
			expect(recall.recall).toBe(1);
			expect(script.terms.length).toBeGreaterThanOrEqual(30);
		}
	});
});

/** A stand-in synthesiser: a tone whose length depends on the text, with silence around it like the real one. */
function fakeSynth(job: SynthJob): Float32Array {
	const sec = (job.text.length * 0.05) / Math.pow(3, job.rate / 10);
	return concat(silence(0.1), tone(sec, 0.1, job.voice === "david" ? 120 : 210), silence(0.4));
}

const item = (id: string): CorpusItem => {
	const found = CORPUS.find((c) => c.id === id);
	if (!found) throw new Error(`no corpus item ${id}`);
	return found;
};

describe("corpus", () => {
	it("covers rates, missing pauses, two noise levels, quiet speech and a long piece", () => {
		expect(new Set(CORPUS.map((c) => c.id)).size).toBe(CORPUS.length);
		const categories = new Set(CORPUS.map((c) => c.category));
		expect([...categories].sort()).toEqual(["long", "natural", "no-pause", "noise-15dB", "noise-5dB", "quiet", "rate"]);
		expect(new Set(CORPUS.flatMap((c) => c.parts.map((p) => p.rate))).size).toBeGreaterThanOrEqual(4);
		expect(new Set(CORPUS.filter((c) => c.noiseSnrDb !== undefined).map((c) => c.noiseSnrDb)).size).toBe(2);
		expect(CORPUS.some((c) => (c.gainDb ?? 0) < 0)).toBe(true);
		for (const s of ["cs", "bio", "phys"] as const) {
			expect(CORPUS.some((c) => c.category === "natural" && c.parts[0]?.script === s)).toBe(true);
			expect(CORPUS.some((c) => c.category === "no-pause" && c.parts[0]?.script === s)).toBe(true);
		}
		expect(item("long-lecture").parts.length).toBeGreaterThanOrEqual(9);
	});

	it("gives the student's questions to the other voice", () => {
		const jobs = synthJobs(item("cs-natural"));
		expect(new Set(jobs.map((j) => j.voice))).toEqual(new Set(["david", "zira"]));
		expect(jobs.find((j) => j.text.startsWith("Professor, what happens"))?.voice).toBe("zira");
		expect(jobs.find((j) => j.text.startsWith("Okay"))?.voice).toBe("david");
		expect(jobs.every((j) => j.rate === 0)).toBe(true);
		// The synthesiser gets the respelling, never the markup.
		expect(jobs.some((j) => j.text.includes("Dike-struh"))).toBe(true);
		expect(jobs.some((j) => /[{}|]/.test(j.text))).toBe(false);
	});

	it("builds the same audio every time", () => {
		const a = buildItem(item("cs-noise-15dB"), fakeSynth);
		const b = buildItem(item("cs-noise-15dB"), fakeSynth);
		expect(a.pcm.length).toBe(b.pcm.length);
		let same = true;
		for (let i = 0; i < a.pcm.length; i += 101) if (a.pcm[i] !== b.pcm[i]) same = false;
		expect(same).toBe(true);
	});

	it("derives the noisy and quiet versions from exactly the clean recording", () => {
		const clean = buildItem(item("phys-natural"), fakeSynth);
		const noisy = buildItem(item("phys-noise-5dB"), fakeSynth);
		const quiet = buildItem(item("phys-quiet-20dB"), fakeSynth);
		expect(noisy.pcm.length).toBe(clean.pcm.length);
		expect(quiet.pcm.length).toBe(clean.pcm.length);
		expect(noisy.reference).toBe(clean.reference);
		expect(speechLevel(quiet.pcm, SAMPLE_RATE, 0.001)).toBeCloseTo(speechLevel(clean.pcm, SAMPLE_RATE) / 10, 3);
		// Clean pauses are digital silence; noisy ones are not.
		expect(rms(clean.pcm.subarray(0, 0.4 * SAMPLE_RATE))).toBe(0);
		expect(rms(noisy.pcm.subarray(0, 0.4 * SAMPLE_RATE))).toBeGreaterThan(0.01);
	});

	it("leaves no pause long enough to cut at in the no-pause recordings", () => {
		const natural = buildItem(item("cs-natural"), fakeSynth);
		const none = buildItem(item("cs-no-pause"), fakeSynth);
		expect(none.durationSec).toBeLessThan(natural.durationSec);
		const longestPause = (pcm: Float32Array): number => {
			const frame = SAMPLE_RATE / 100;
			let run = 0;
			let longest = 0;
			for (let i = 0; i + frame <= pcm.length; i += frame) {
				run = rms(pcm.subarray(i, i + frame)) < 0.004 ? run + 1 : 0;
				longest = Math.max(longest, run);
			}
			return longest / 100;
		};
		expect(longestPause(none.pcm)).toBeLessThanOrEqual(0.31);
		expect(longestPause(natural.pcm)).toBeGreaterThan(1);
	});

	it("carries the reference, the scored terms and the glossary the plugin would build", () => {
		const built = buildItem(item("bio-natural"), fakeSynth);
		expect(built.reference.startsWith("All right, welcome back.")).toBe(true);
		expect(built.reference).toContain("CRISPR was first described");
		expect(built.terms).toContain("spliceosome");
		expect(built.vocabulary.slice(0, 2)).toEqual(["Molecular Biology", "BIOL 510"]);
		expect(built.vocabulary).toEqual(expect.arrayContaining(["CRISPR", "Cas9", "Charpentier", "Doudna"]));
		const long = buildItem({ ...item("long-lecture"), parts: item("long-lecture").parts.slice(0, 3) }, fakeSynth);
		expect(long.terms).toEqual(expect.arrayContaining(["Dijkstra", "spliceosome", "Hamiltonian"]));
		expect(long.vocabulary.join(" ").split(" ").length).toBeLessThanOrEqual(80);
	});
});

function result(id: string, category: string, over: Partial<ItemResult> = {}): ItemResult {
	return {
		id, category, audioSec: 100, wallSec: 4, rtf: 25, requests: 6, retries: 0,
		wer: { refWords: 200, hypWords: 198, substitutions: 4, deletions: 3, insertions: 1, wer: 0.04 },
		terms: { total: 20, hit: 18, recall: 0.9, missed: [{ term: "Dijkstra", total: 4, hit: 2, heard: ["dexter", ""] }] },
		chunks: { total: 6, pauseCuts: 3, forcedCuts: 2, silentSkipped: 0, silentSkippedSec: 0, empty: 0, emptySec: 0, failed: 0, failedSec: 0, meanSec: 16.7, maxSec: 20 },
		brokenWords: { atSegment: 1, atChunk: 0, examples: ["euk aryotes"] },
		requestMs: { p50: 600, p95: 900, max: 950 },
		lag: { maxLagSec: 0.9, meanLagSec: 0.6, finalLagSec: 0.5 },
		memory: { nodeRssPeakMb: 150, serverRssPeakMb: 900, gpuUsedPeakMb: 9000 },
		...over,
	};
}

describe("benchmark report", () => {
	it("pools errors over items instead of averaging rates", () => {
		const t = sumItems([
			result("a", "natural"),
			result("b", "natural", { wer: { refWords: 600, hypWords: 600, substitutions: 0, deletions: 0, insertions: 0, wer: 0 }, audioSec: 300, wallSec: 6 }),
		]);
		expect(t.refWords).toBe(800);
		expect(t.wer).toBeCloseTo(8 / 800);
		expect(t.termRecall).toBeCloseTo(36 / 40);
		expect(t.rtf).toBeCloseTo(400 / 10);
		expect(t.requests).toBe(12);
		expect(t.forcedCuts).toBe(4);
		expect([t.brokenAtSegment, t.brokenAtChunk, t.brokenExamples]).toEqual([2, 0, ["euk aryotes", "euk aryotes"]]);
		expect(sumItems([]).wer).toBeNull();
	});

	it("gives a second error rate without the words in missing and added stretches", () => {
		const boundaries = {
			window: 4,
			forced: { boundaries: 2, refWords: 16, lost: 1, inserted: 0, duplicated: 0, substituted: 1, errorRate: 0.125 },
			pause: { boundaries: 3, refWords: 24, lost: 0, inserted: 0, duplicated: 0, substituted: 0, errorRate: 0 },
			stretches: { droppedRuns: 1, droppedWords: 20, addedRuns: 1, addedWords: 30 },
			interior: { refWords: 140, errors: 4, errorRate: 4 / 140 },
			examples: [],
		};
		const t = sumItems([result("a", "no-pause", { boundaries, wer: { refWords: 200, hypWords: 210, substitutions: 3, deletions: 22, insertions: 31, wer: 0.28 } })]);
		expect(t.wer).toBeCloseTo(56 / 200);
		expect(t.werOutsideStretches).toBeCloseTo(6 / 200);
		expect(sumItems([]).werOutsideStretches).toBeNull();
	});

	it("keeps recordings without a reference out of the accuracy totals but in their own category", () => {
		const timingOnly = result("own-recording-01", "own recordings", { wer: undefined, terms: undefined, brokenWords: undefined, audioSec: 30, wallSec: 1 });
		const s = summarize([result("a", "natural"), result("b", "quiet"), timingOnly]);
		expect(s.totals.items).toBe(2);
		expect(s.totals.audioSec).toBe(200);
		expect(Object.keys(s.byCategory)).toEqual(["natural", "quiet", "own recordings"]);
		expect(s.byCategory["own recordings"]?.wer).toBeNull();
		expect(s.byCategory["own recordings"]?.rtf).toBe(30);
	});

	it("escapes table cells", () => {
		expect(markdownTable(["a", "b"], [["x|y", "line\nbreak"]])).toBe("| a | b |\n| --- | --- |\n| x\\|y | line break |");
	});

	it("renders a result file as markdown tables", () => {
		const items = [result("cs-natural", "natural"), result("long-lecture", "long", { audioSec: 2189, wallSec: 80 }), result("own-recording-01", "own recordings", { wer: undefined, terms: undefined, brokenWords: undefined })];
		const file: BenchFile = {
			schema: 1,
			plugin: { id: "lecture-companion", version: "0.3.3" },
			tag: "baseline",
			startedAt: "2026-11-17T18:00:00.000Z",
			finishedAt: "2026-11-17T18:10:00.000Z",
			machine: { os: "Windows_NT 10.0 x64", cpu: "Some CPU", logicalCpus: 6, ramGb: 32, gpu: "Some GPU (12 GB)", node: "v24.0.0" },
			whisper: { server: "~/whisper-server.exe", serverSha256: "00", models: [{ file: "ggml-large-v3-turbo.bin", bytes: 1624555275 }] },
			corpus: { version: 1, normalization: 1, voices: ["Microsoft David Desktop"], items: [{ id: "cs-natural", category: "natural", audioSec: 100, refWords: 200, audioSha256: "ab" }, { id: "own-recording-01", category: "own recordings", audioSec: 100, refWords: 0, audioSha256: "cd" }] },
			configs: [{
				config: { id: "large-v3-turbo gpu 4-20s pause700 glossary", model: "ggml-large-v3-turbo.bin", device: "gpu", threads: 6, language: "en", minChunkSec: 4, maxChunkSec: 20, silenceCutMs: 700, glossary: true, promptChars: 200, vad: false, extraArgs: [] },
				serverStartSec: 2.5, warmupSec: 0.4, serverLog: ["whisper_backend_init_gpu: using CUDA0 backend"], items, ...summarize(items),
			}],
			notes: ["A note."],
		};
		const md = renderMarkdown(file);
		expect(md).not.toContain("Run-to-run variation");
		// The same settings run twice: grouped, with the spread shown.
		const first = file.configs[0];
		if (!first) throw new Error("no config");
		const worse = [result("cs-natural", "natural", { wer: { refWords: 200, hypWords: 230, substitutions: 4, deletions: 3, insertions: 31, wer: 0.19 } })];
		const twice: BenchFile = {
			...file,
			configs: [
				{ ...first, config: { ...first.config, id: `${first.config.id} #1`, run: 1 } },
				{ ...first, config: { ...first.config, id: `${first.config.id} #2`, run: 2 }, items: worse, ...summarize(worse) },
			],
		};
		expect(runGroups(twice.configs).map((g) => [g.id, g.runs.length])).toEqual([[first.config.id, 2]]);
		const md2 = renderMarkdown(twice);
		expect(md2).toContain("## Run-to-run variation");
		expect(md2).toContain("| large-v3-turbo gpu 4-20s pause700 glossary | 2 | 4.00%, 19.00% | 15.00 points |");
		expect(md).toContain("# Transcription benchmark: 0.3.3 baseline");
		expect(md).toContain("optimistic");
		expect(md).toContain("- A note.");
		expect(md).toContain("| large-v3-turbo gpu 4-20s pause700 glossary | 4.00% | 4.00% | 8 / 6 / 2 | 90.0% (36/40) |");
		expect(md).not.toContain("busy with another program");
		expect(md).not.toContain("Just before the start");
		expect(md).not.toContain("started again");
		const crashed = renderMarkdown({ ...file, configs: file.configs.map((c) => ({ ...c, serverRestarts: 3, warmupError: "read ECONNRESET" })) });
		expect(crashed).toContain("whisper-server exited and had to be started again 3 times");
		expect(crashed).toContain("The first request (two seconds of a tone, no speech) failed: read ECONNRESET");
		const busy = renderMarkdown({ ...file, configs: file.configs.map((c) => ({ ...c, config: { ...c.config, device: "cpu" as const }, cpuBusyBeforePct: 61, gpuBusyBeforePct: 3 })) });
		expect(busy).toContain("Just before the start the CPU was 61% busy and the GPU 3% busy with other programs.");
		expect(busy).toContain("Other programs were using the CPU");
		expect(renderMarkdown({ ...file, configs: file.configs.map((c) => ({ ...c, gpuBusyBeforePct: 97 })) })).toContain("already 97% busy with another program");
		expect(md).toContain("## Word error rate by kind of recording");
		expect(md).toContain("| own-recording-01 | 100 | – | – | – |");
		expect(md).toContain("long-lecture: 36.5 minutes of audio in 80.0 s");
		expect(md).toContain("- Dijkstra: missed 4 of 8 (");
		expect(md).toContain("using CUDA0 backend");
		expect(md).toContain('Broken words, large-v3-turbo gpu 4-20s pause700 glossary: "euk aryotes"');
		expect(md.endsWith("\n")).toBe(true);
		expect(md).not.toMatch(/\n{3,}/);
		expect(md).not.toMatch(/undefined|NaN/);
	});
});
