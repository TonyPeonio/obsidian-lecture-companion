// Result format of the transcription benchmark (bench/<version>-<tag>.json), the sums over
// items, and the markdown tables printed from a result file. Pure.

import { type BoundaryReport, type BrokenWords, type LagReport, sumBoundaryReports } from "./boundaries";

export const BENCH_SCHEMA = 1;

/** One way of running the transcription path. Everything that can change the transcript or the speed is in here. */
export interface BenchConfig {
	/** Readable and unique within a file, e.g. `large-v3-turbo gpu 4-20s pause700 glossary`. */
	id: string;
	/** Model file name, e.g. `ggml-large-v3-turbo.bin`. */
	model: string;
	device: "gpu" | "cpu";
	threads: number;
	language: string;
	minChunkSec: number;
	maxChunkSec: number;
	silenceCutMs: number;
	/** How far back from the maximum length a forced cut may be moved to reach a gap between words; absent in results from before that existed (the cut was at the maximum). */
	seekBackSec?: number;
	/** Send the course glossary in Whisper's prompt (the "Course vocabulary" setting). */
	glossary: boolean;
	/** With --glossary-words: only the first terms of the glossary, up to this many words. Absent: all of it. */
	glossaryWords?: number;
	/** Characters of the previous transcript sent as prompt. */
	promptChars: number;
	/** Up to how many seconds waiting chunks were sent as one request (0: never); absent in results from before that existed. */
	joinUpToSec?: number;
	/** Start whisper-server with the Silero voice-activity model. */
	vad: boolean;
	/** Extra whisper-server arguments (the "Extra arguments" setting, plus `-ng` for cpu). */
	extraArgs: string[];
	/** With --repeat: which run of the same settings this is (1-based). The id then ends in ` #<run>`. */
	run?: number;
}

export interface WerCounts {
	refWords: number;
	hypWords: number;
	substitutions: number;
	deletions: number;
	insertions: number;
	wer: number;
}

export interface ChunkCounts {
	total: number;
	/** Cut at a pause. */
	pauseCuts: number;
	/** Cut by force: the maximum length was reached with no pause (the cut itself may have been moved back to a gap between words). */
	forcedCuts: number;
	/** Not sent because the chunker judged them silent. */
	silentSkipped: number;
	silentSkippedSec: number;
	/** Sent, answered, but no text came back. */
	empty: number;
	emptySec: number;
	/** Gave an error twice and were dropped. */
	failed: number;
	failedSec: number;
	meanSec: number;
	maxSec: number;
}

export interface MissedTerm {
	term: string;
	total: number;
	hit: number;
	/** What the transcript had instead, one entry per miss ("" = nothing). */
	heard: string[];
}

export interface ItemResult {
	id: string;
	category: string;
	audioSec: number;
	/** Absent for recordings without a reference transcript (timing only). */
	wer?: WerCounts;
	terms?: { total: number; hit: number; recall: number | null; missed: MissedTerm[] };
	boundaries?: BoundaryReport;
	/** Words the transcript has in two pieces ("euk aryotes"); each also counts as two errors in the WER. */
	brokenWords?: BrokenWords;
	/** Wall-clock seconds from the first chunk queued to the last one answered, audio fed as fast as possible. */
	wallSec: number;
	/** Real-time factor: audio seconds / wall seconds. Above 1 is faster than real time. */
	rtf: number;
	/** Requests sent to whisper-server, retries included. */
	requests: number;
	retries: number;
	chunks: ChunkCounts;
	/** Milliseconds per request. */
	requestMs: { p50: number; p95: number; max: number };
	/** Lag the transcript would have had live, from the measured time per chunk. */
	lag: LagReport;
	memory?: { nodeRssPeakMb: number; serverRssPeakMb: number | null; gpuUsedPeakMb: number | null };
}

export interface Totals {
	items: number;
	audioSec: number;
	wallSec: number;
	rtf: number;
	refWords: number;
	substitutions: number;
	deletions: number;
	insertions: number;
	/** Pooled: all errors / all reference words. Null when no item has a reference. */
	wer: number | null;
	/**
	 * The same without the words in missing and added stretches. One repetition loop or one
	 * skipped chunk is a single event worth dozens of words; this is the rate of ordinary errors.
	 */
	werOutsideStretches: number | null;
	termsTotal: number;
	termsHit: number;
	termRecall: number | null;
	requests: number;
	retries: number;
	chunks: number;
	pauseCuts: number;
	forcedCuts: number;
	silentSkipped: number;
	empty: number;
	failed: number;
	boundaries: BoundaryReport | null;
	/** Words in two pieces: where two segments of one chunk were joined, and where a chunk boundary fell. */
	brokenAtSegment: number;
	brokenAtChunk: number;
	brokenExamples: string[];
}

export interface ConfigResult {
	config: BenchConfig;
	/** Seconds from starting whisper-server to it answering (model load). */
	serverStartSec: number;
	/** Seconds for the first, uncounted request. */
	warmupSec: number;
	/** Set when that first request (two seconds of a tone, no speech) failed. */
	warmupError?: string;
	/** Times whisper-server exited during the configuration and was started again by the next request. */
	serverRestarts?: number;
	/** Lines of the server's start-up log that say which backend it runs on. */
	serverLog: string[];
	/** GPU utilisation in percent just before the server was started (NVIDIA only). High means another program was using the GPU. */
	gpuBusyBeforePct?: number | null;
	/** CPU utilisation in percent over the two seconds before the server was started. High means other programs were competing for the CPU. */
	cpuBusyBeforePct?: number;
	items: ItemResult[];
	/** Items with a reference transcript. */
	totals: Totals;
	byCategory: Record<string, Totals>;
}

export interface CorpusEntry {
	id: string;
	category: string;
	audioSec: number;
	refWords: number;
	/** SHA-256 of the 16-bit samples, to tell whether two runs heard the same audio. */
	audioSha256: string;
}

export interface BenchFile {
	schema: number;
	plugin: { id: string; version: string };
	tag: string;
	startedAt: string;
	finishedAt: string;
	machine: { os: string; cpu: string; logicalCpus: number; ramGb: number; gpu: string; node: string };
	whisper: { server: string; serverSha256: string; models: { file: string; bytes: number }[] };
	corpus: { version: number; normalization: number; voices: string[]; items: CorpusEntry[] };
	configs: ConfigResult[];
	notes: string[];
}

/** Sums item results. Accuracy fields only count items that have a reference. */
export function sumItems(items: readonly ItemResult[]): Totals {
	const t: Totals = {
		items: items.length, audioSec: 0, wallSec: 0, rtf: 0, refWords: 0, substitutions: 0, deletions: 0, insertions: 0, wer: null, werOutsideStretches: null,
		termsTotal: 0, termsHit: 0, termRecall: null, requests: 0, retries: 0, chunks: 0, pauseCuts: 0, forcedCuts: 0,
		silentSkipped: 0, empty: 0, failed: 0, boundaries: null, brokenAtSegment: 0, brokenAtChunk: 0, brokenExamples: [],
	};
	const reports: BoundaryReport[] = [];
	for (const it of items) {
		t.audioSec += it.audioSec;
		t.wallSec += it.wallSec;
		t.requests += it.requests;
		t.retries += it.retries;
		t.chunks += it.chunks.total;
		t.pauseCuts += it.chunks.pauseCuts;
		t.forcedCuts += it.chunks.forcedCuts;
		t.silentSkipped += it.chunks.silentSkipped;
		t.empty += it.chunks.empty;
		t.failed += it.chunks.failed;
		if (it.wer) {
			t.refWords += it.wer.refWords;
			t.substitutions += it.wer.substitutions;
			t.deletions += it.wer.deletions;
			t.insertions += it.wer.insertions;
		}
		if (it.terms) {
			t.termsTotal += it.terms.total;
			t.termsHit += it.terms.hit;
		}
		if (it.boundaries) reports.push(it.boundaries);
		if (it.brokenWords) {
			t.brokenAtSegment += it.brokenWords.atSegment;
			t.brokenAtChunk += it.brokenWords.atChunk;
			for (const e of it.brokenWords.examples) if (t.brokenExamples.length < 8) t.brokenExamples.push(e);
		}
	}
	t.rtf = t.wallSec > 0 ? t.audioSec / t.wallSec : 0;
	t.wer = t.refWords > 0 ? (t.substitutions + t.deletions + t.insertions) / t.refWords : null;
	t.termRecall = t.termsTotal > 0 ? t.termsHit / t.termsTotal : null;
	t.boundaries = reports.length ? sumBoundaryReports(reports) : null;
	const inStretches = t.boundaries ? t.boundaries.stretches.droppedWords + t.boundaries.stretches.addedWords : 0;
	t.werOutsideStretches = t.refWords > 0 ? (t.substitutions + t.deletions + t.insertions - inStretches) / t.refWords : null;
	return t;
}

/** Totals over the items that have a reference, overall and per category (in first-seen order). */
export function summarize(items: readonly ItemResult[]): { totals: Totals; byCategory: Record<string, Totals> } {
	const scored = items.filter((it) => it.wer !== undefined);
	const byCategory: Record<string, Totals> = {};
	const groups = new Map<string, ItemResult[]>();
	for (const it of items) {
		const list = groups.get(it.category) ?? [];
		list.push(it);
		groups.set(it.category, list);
	}
	for (const [category, list] of groups) byCategory[category] = sumItems(list);
	return { totals: sumItems(scored), byCategory };
}

/** Runs of the same settings (ids that differ only in the ` #<run>` suffix), in first-seen order. */
export function runGroups(configs: readonly ConfigResult[]): { id: string; runs: ConfigResult[] }[] {
	const groups = new Map<string, ConfigResult[]>();
	for (const c of configs) {
		const id = c.config.id.replace(/ #\d+$/, "");
		const list = groups.get(id) ?? [];
		list.push(c);
		groups.set(id, list);
	}
	return [...groups.entries()].map(([id, runs]) => ({ id, runs }));
}

const pct = (v: number | null | undefined, digits = 1): string => (v === null || v === undefined ? "–" : `${(v * 100).toFixed(digits)}%`);
const num = (v: number | null | undefined, digits = 1): string => (v === null || v === undefined ? "–" : v.toFixed(digits));

/** A GitHub-flavoured markdown table. Cells are escaped for `|`. */
export function markdownTable(header: readonly string[], rows: readonly (readonly string[])[]): string {
	const esc = (c: string): string => c.replace(/\|/g, "\\|").replace(/\n/g, " ");
	const lines = [`| ${header.map(esc).join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
	for (const r of rows) lines.push(`| ${r.map(esc).join(" | ")} |`);
	return lines.join("\n");
}

function boundaryCells(b: BoundaryReport | null | undefined): string[] {
	if (!b) return ["–", "–", "–", "–", "–", "–", "–", "–"];
	return [
		String(b.forced.boundaries),
		pct(b.forced.errorRate),
		`${b.forced.lost} / ${b.forced.substituted} / ${b.forced.inserted} (${b.forced.duplicated})`,
		String(b.pause.boundaries),
		pct(b.pause.errorRate),
		pct(b.interior.errorRate),
		`${b.stretches.droppedWords} in ${b.stretches.droppedRuns}`,
		`${b.stretches.addedWords} in ${b.stretches.addedRuns}`,
	];
}

/** The whole result file as markdown: one summary table, then accuracy by category, boundaries, and every item. */
export function renderMarkdown(file: BenchFile): string {
	const out: string[] = [];
	out.push(`# Transcription benchmark: ${file.plugin.version} ${file.tag}`);
	out.push("");
	out.push(`Run ${file.startedAt} to ${file.finishedAt} on ${file.machine.cpu} (${file.machine.logicalCpus} logical CPUs, ${num(file.machine.ramGb, 0)} GB RAM), GPU: ${file.machine.gpu}, ${file.machine.os}, Node ${file.machine.node}.`);
	out.push(`whisper-server: ${file.whisper.server}. Models: ${file.whisper.models.map((m) => `${m.file} (${(m.bytes / 1e6).toFixed(0)} MB)`).join(", ") || "none"}.`);
	const scoredItems = file.corpus.items.filter((i) => i.refWords > 0);
	out.push(`Corpus v${file.corpus.version}: ${scoredItems.length} synthetic recordings, ${num(scoredItems.reduce((n, i) => n + i.audioSec, 0) / 60, 1)} minutes, ${scoredItems.reduce((n, i) => n + i.refWords, 0)} reference words. Text normalisation v${file.corpus.normalization}.`);
	out.push("");
	out.push("Synthetic speech is cleaner than a lecture hall: the word error rates below are optimistic and are for comparing configurations, not for quoting as accuracy on real lectures.");
	for (const n of file.notes) out.push(`- ${n}`);
	out.push("");

	out.push("## Summary (recordings with a reference transcript)");
	out.push("");
	out.push('"WER outside stretches" leaves out runs of 8 or more words in a row that are missing (a chunk skipped or dropped) or added (Whisper repeating itself); see the chunk boundaries table for those.');
	out.push("");
	out.push(markdownTable(
		["Configuration", "WER", "WER outside stretches", "sub / del / ins", "Term recall", "Speed (x real time)", "Requests", "Retries", "Chunks (pause / forced)", "Skipped as silent", "Empty", "Failed"],
		file.configs.map((c) => [
			c.config.id,
			pct(c.totals.wer, 2),
			pct(c.totals.werOutsideStretches, 2),
			`${c.totals.substitutions} / ${c.totals.deletions} / ${c.totals.insertions}`,
			`${pct(c.totals.termRecall)} (${c.totals.termsHit}/${c.totals.termsTotal})`,
			num(c.totals.rtf),
			String(c.totals.requests),
			String(c.totals.retries),
			`${c.totals.chunks} (${c.totals.pauseCuts} / ${c.totals.forcedCuts})`,
			String(c.totals.silentSkipped),
			String(c.totals.empty),
			String(c.totals.failed),
		]),
	));
	out.push("");

	const categories: string[] = [];
	for (const c of file.configs) for (const k of Object.keys(c.byCategory)) if (!categories.includes(k)) categories.push(k);
	const scoredCategories = categories.filter((k) => file.configs.some((c) => (c.byCategory[k]?.refWords ?? 0) > 0));
	if (scoredCategories.length) {
		out.push("## Word error rate by kind of recording");
		out.push("");
		out.push(markdownTable(["Configuration", ...scoredCategories], file.configs.map((c) => [c.config.id, ...scoredCategories.map((k) => pct(c.byCategory[k]?.wer, 2))])));
		out.push("");
		out.push("## Technical-term recall by kind of recording");
		out.push("");
		out.push(markdownTable(["Configuration", ...scoredCategories], file.configs.map((c) => [c.config.id, ...scoredCategories.map((k) => pct(c.byCategory[k]?.termRecall))])));
		out.push("");
		out.push("## Speed by kind of recording (x real time)");
		out.push("");
		out.push(markdownTable(["Configuration", ...categories], file.configs.map((c) => [c.config.id, ...categories.map((k) => num(c.byCategory[k]?.rtf))])));
		out.push("");
	}

	const repeated = runGroups(file.configs).filter((g) => g.runs.length > 1);
	if (repeated.length) {
		out.push("## Run-to-run variation");
		out.push("");
		out.push("The same settings on the same audio, run again. A difference between two configurations means something only when it is larger than the spread here. A range of 0.00 points says the transcripts were identical, so nothing is run-to-run noise; even then one repetition loop or one skipped chunk is worth whole points, so look at the stretches before crediting a setting.");
		out.push("");
		out.push(markdownTable(
			["Settings", "Runs", "WER per run", "WER range", "Term recall per run", "Words added in stretches per run", "Words missing in stretches per run", "Speed per run (x real time)"],
			repeated.map((g) => {
				const wers = g.runs.map((r) => r.totals.wer ?? 0);
				return [
					g.id,
					String(g.runs.length),
					g.runs.map((r) => pct(r.totals.wer, 2)).join(", "),
					`${((Math.max(...wers) - Math.min(...wers)) * 100).toFixed(2)} points`,
					g.runs.map((r) => pct(r.totals.termRecall)).join(", "),
					g.runs.map((r) => String(r.totals.boundaries?.stretches.addedWords ?? 0)).join(", "),
					g.runs.map((r) => String(r.totals.boundaries?.stretches.droppedWords ?? 0)).join(", "),
					g.runs.map((r) => num(r.totals.rtf)).join(", "),
				];
			}),
		));
		out.push("");
	}

	out.push("## Chunk boundaries");
	out.push("");
	out.push(`Errors within ${file.configs[0]?.totals.boundaries?.window ?? 4} words of a chunk boundary, against the error rate everywhere else. "lost / changed / added (repeated)" counts reference words missing, replaced, and transcript words added at forced cuts; "repeated" are added words that repeat a word across the cut.`);
	out.push("");
	out.push(markdownTable(
		["Configuration", "Forced cuts", "Error rate at forced cuts", "lost / changed / added (repeated)", "Pause cuts", "Error rate at pause cuts", "Error rate elsewhere", "Words missing in stretches", "Words added in stretches", "Words broken in two: between segments / by a chunk cut"],
		file.configs.map((c) => [c.config.id, ...boundaryCells(c.totals.boundaries), `${c.totals.brokenAtSegment} / ${c.totals.brokenAtChunk}`]),
	));
	out.push("");
	out.push('A stretch is 8 or more words in a row missing (a chunk skipped as silent, dropped or cut off) or added (Whisper repeating itself or inventing a passage); stretches are counted on their own, not at boundaries or elsewhere. "Words broken in two" are written as two pieces in the note ("euk aryotes"); each one also counts as two errors in the WER.');
	out.push("");
	const firstRuns = file.configs.filter((c) => (c.config.run ?? 1) === 1);
	for (const c of firstRuns) {
		if (c.totals.brokenExamples.length) out.push(`Broken words, ${c.config.id}: ${c.totals.brokenExamples.map((e) => `"${e}"`).join(", ")}`);
	}
	out.push("");
	for (const c of firstRuns) {
		const ex = c.totals.boundaries?.examples ?? [];
		if (!ex.length) continue;
		out.push(`Examples at forced cuts, ${c.config.id} (reference => transcript before | after the cut):`);
		for (const e of ex) out.push(`- \`${e}\``);
		out.push("");
	}

	for (const c of file.configs) {
		out.push(`## ${c.config.id}`);
		out.push("");
		out.push(`Model ${c.config.model}, ${c.config.device}, ${c.config.threads} threads, chunks ${c.config.minChunkSec}-${c.config.maxChunkSec} s, pause ${c.config.silenceCutMs} ms,${c.config.seekBackSec !== undefined ? ` forced cuts moved back up to ${c.config.seekBackSec} s,` : ""} glossary ${c.config.glossary ? (c.config.glossaryWords ? `on (first ${c.config.glossaryWords} words)` : "on") : "off"}, VAD ${c.config.vad ? "on" : "off"}, extra arguments: ${c.config.extraArgs.join(" ") || "none"}. Server ready in ${num(c.serverStartSec)} s, first request ${num(c.warmupSec)} s.`);
		if (c.warmupError) out.push(`**The first request (two seconds of a tone, no speech) failed: ${c.warmupError}**`);
		if ((c.serverRestarts ?? 0) > 0) out.push(`**whisper-server exited and had to be started again ${String(c.serverRestarts)} times during this configuration.**`);
		if (c.cpuBusyBeforePct !== undefined) out.push(`Just before the start the CPU was ${num(c.cpuBusyBeforePct, 0)}% busy${c.gpuBusyBeforePct === null || c.gpuBusyBeforePct === undefined ? "" : ` and the GPU ${num(c.gpuBusyBeforePct, 0)}% busy`} with other programs.`);
		if (c.config.device === "cpu" && (c.cpuBusyBeforePct ?? 0) >= 25) out.push("**Other programs were using the CPU when this configuration started: its speed numbers are too low.**");
		if ((c.gpuBusyBeforePct ?? 0) >= 20) out.push(`**The GPU was already ${num(c.gpuBusyBeforePct, 0)}% busy with another program when this configuration started: its speed numbers are too low.**`);
		const log = c.serverLog.filter((l) => !l.includes("system_info"));
		if (log.length) out.push(`Server log: ${log.map((l) => `\`${l}\``).join("; ")}`);
		out.push("");
		out.push(markdownTable(
			["Recording", "Audio (s)", "WER", "sub / del / ins", "Term recall", "x real time", "Requests", "Chunks (pause / forced)", "Skipped / empty / failed", "Broken words", "Request ms p50 / p95 / max", "Live lag max (s)"],
			c.items.map((it) => [
				it.id,
				num(it.audioSec, 0),
				it.wer ? pct(it.wer.wer, 2) : "–",
				it.wer ? `${it.wer.substitutions} / ${it.wer.deletions} / ${it.wer.insertions}` : "–",
				it.terms ? `${pct(it.terms.recall)} (${it.terms.hit}/${it.terms.total})` : "–",
				it.requests > 0 ? num(it.rtf) : "–",
				String(it.requests),
				`${it.chunks.total} (${it.chunks.pauseCuts} / ${it.chunks.forcedCuts})`,
				`${it.chunks.silentSkipped} / ${it.chunks.empty} / ${it.chunks.failed}`,
				it.brokenWords ? String(it.brokenWords.atSegment + it.brokenWords.atChunk) : "–",
				`${num(it.requestMs.p50, 0)} / ${num(it.requestMs.p95, 0)} / ${num(it.requestMs.max, 0)}`,
				num(it.lag.maxLagSec),
			]),
		));
		out.push("");
		const withMemory = c.items.filter((it) => it.memory && it.category === "long");
		for (const it of withMemory) {
			const m = it.memory;
			if (!m) continue;
			out.push(`${it.id}: ${num(it.audioSec / 60)} minutes of audio in ${num(it.wallSec)} s; live lag mean ${num(it.lag.meanLagSec)} s, max ${num(it.lag.maxLagSec)} s, after stop ${num(it.lag.finalLagSec)} s; peak memory: benchmark process ${num(m.nodeRssPeakMb, 0)} MB, whisper-server ${num(m.serverRssPeakMb, 0)} MB, GPU in use (whole card) ${num(m.gpuUsedPeakMb, 0)} MB.`);
			out.push("");
		}
		const missed = new Map<string, { total: number; hit: number; heard: string[] }>();
		for (const it of c.items) {
			for (const m of it.terms?.missed ?? []) {
				const e = missed.get(m.term) ?? { total: 0, hit: 0, heard: [] };
				e.total += m.total;
				e.hit += m.hit;
				e.heard.push(...m.heard);
				missed.set(m.term, e);
			}
		}
		const worst = [...missed.entries()].sort((a, b) => b[1].total - b[1].hit - (a[1].total - a[1].hit) || a[0].localeCompare(b[0])).slice(0, 15);
		if (worst.length) {
			out.push("Terms missed most often (heard instead):");
			for (const [term, e] of worst) {
				const counts = new Map<string, number>();
				for (const h of e.heard) counts.set(h || "(nothing)", (counts.get(h || "(nothing)") ?? 0) + 1);
				const heard = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4).map(([h, n]) => `${h} x${n}`).join(", ");
				out.push(`- ${term}: missed ${e.total - e.hit} of ${e.total} (${heard})`);
			}
			out.push("");
		}
	}
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
