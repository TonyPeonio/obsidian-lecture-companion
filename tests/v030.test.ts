import { describe, expect, it } from "vitest";
import { chatMemoryGb, recommendModels, suggestedIsQuicker, type HardwareInfo } from "../src/core/hardware";
import { SAMPLE_COURSE, sampleLectureNote, samplePages, samplePdf, SAMPLE_DECK } from "../src/core/sample";
import { backupPlan, backupStamp, backupsToPrune } from "../src/core/backup";
import { buildTranslateMessages, cleanTranslation, translatedHeading, translationChunks } from "../src/core/translate";
import { isHttpUrl, isMediaResponse, mediaFileName } from "../src/core/media";
import { translate } from "../src/i18n";
import { EN } from "../src/i18n-en";
import { alignTranscriptToSlides } from "../src/core/align";
import { sectionBody } from "../src/core/notes";
import { parseTranscript } from "../src/core/transcript";
import { buildMergeMessages, buildPartMessages, buildSummaryMessages, languageInstruction, type SummaryInput } from "../src/core/summarize";
import { WHISPER_MODELS } from "../src/core/whisper/models";

const base: HardwareInfo = { platform: "win32", arch: "x64", cpuCores: 8, ramGb: 16, gpu: { vendor: "none" } };

describe("model recommendations", () => {
	it("uses the GPU when there is one", () => {
		const r = recommendModels({ ...base, gpu: { vendor: "nvidia", name: "RTX 4070", vramGb: 12 } });
		expect(r.whisperModel).toBe("large-v3-turbo");
		expect(r.build).toMatch(/CUDA/);
		expect(r.chatModel).toBe("qwen3.5:9b");
	});

	it("steers Apple silicon to Metal and counts unified memory", () => {
		const r = recommendModels({ platform: "darwin", arch: "arm64", cpuCores: 8, ramGb: 8, gpu: { vendor: "apple" } });
		expect(r.build).toMatch(/Homebrew.*Metal/);
		expect(r.whisperModel).toBe("large-v3-turbo-q8_0");
		expect(chatMemoryGb({ platform: "darwin", arch: "arm64", cpuCores: 8, ramGb: 8, gpu: { vendor: "apple" } })).toBeCloseTo(4.8);
		expect(r.chatModel).toBe("qwen3.5:2b");
		expect(recommendModels({ platform: "darwin", arch: "arm64", cpuCores: 10, ramGb: 64, gpu: { vendor: "apple" } }).chatModel).toBe("qwen3.5:27b");
	});

	it("scales with CPU cores without a GPU", () => {
		expect(recommendModels(base).whisperModel).toBe("large-v3-turbo");
		expect(recommendModels({ ...base, cpuCores: 6 }).whisperModel).toBe("large-v3-turbo-q8_0");
		expect(recommendModels({ ...base, cpuCores: 4 }).whisperModel).toBe("large-v3-turbo-q8_0");
		expect(recommendModels({ ...base, cpuCores: 2, ramGb: 8 }).whisperModel).toBe("small-q8_0");
		// On ARM the full model takes many times as long as the 8-bit one (measured).
		expect(recommendModels({ ...base, arch: "arm64", cpuCores: 12, logicalCpus: 12 }).whisperModel).toBe("large-v3-turbo-q8_0");
		expect(recommendModels({ ...base, cpuCores: 12, logicalCpus: 24 }).whisperModel).toBe("large-v3-turbo");
		// Four logical CPUs are two cores: measured, the large models take longer than the speech. Eight are four cores.
		expect(recommendModels({ ...base, cpuCores: 4, logicalCpus: 4 }).whisperModel).toBe("small-q8_0");
		expect(recommendModels({ ...base, cpuCores: 4, logicalCpus: 8 }).whisperModel).toBe("large-v3-turbo-q8_0");
		expect(recommendModels({ ...base, cpuCores: 4, logicalCpus: 4, gpu: { vendor: "nvidia", vramGb: 6 } }).whisperModel).toBe("large-v3-turbo");
		expect(recommendModels({ ...base, ramGb: 12 }).chatModel).toBe("qwen3.5:4b");
	});

	it("suggests, without a graphics card, a chat model the processor can run in a few minutes, whatever the memory", () => {
		for (const arch of ["x64", "arm64"]) for (const gb of [15, 16, 32, 64, 128]) expect(recommendModels({ ...base, arch, ramGb: gb }).chatModel).toBe("gemma4:e4b-it-qat");
		expect(recommendModels({ ...base, ramGb: 32 }).chatWhy).toContain("AMD");
		// Too little memory for them.
		expect(recommendModels({ ...base, ramGb: 8 }).chatModel).toBe("qwen3.5:2b");
		expect(recommendModels({ ...base, arch: "arm64", ramGb: 8 }).chatModel).toBe("qwen3.5:2b");
		// With a graphics card, or on Apple silicon, what fits is quick.
		expect(recommendModels({ ...base, ramGb: 32, gpu: { vendor: "nvidia", vramGb: 8 } }).chatModel).toBe("qwen3.5:4b");
		expect(recommendModels({ platform: "darwin", arch: "arm64", cpuCores: 10, ramGb: 32, gpu: { vendor: "apple" } }).chatModel).toBe("qwen3.5:9b");
	});

	it("says that the suggested chat model is quicker only where that was measured", () => {
		const big = { ...base, ramGb: 32 };
		expect(suggestedIsQuicker(big, "qwen3.5:9b")).toBe(true);
		expect(suggestedIsQuicker(big, "qwen3.5:4b")).toBe(false);
		expect(suggestedIsQuicker({ ...big, arch: "arm64" }, "qwen3.5:4b")).toBe(true);
		expect(suggestedIsQuicker({ ...base, ramGb: 12, arch: "arm64" }, "qwen3.5:4b")).toBe(false);
		expect(suggestedIsQuicker(big, "llama3.2:3b")).toBe(false);
		expect(suggestedIsQuicker({ ...big, gpu: { vendor: "nvidia", vramGb: 8 } }, "qwen3.5:9b")).toBe(false);
	});

	it("only recommends Whisper models the plugin can download", () => {
		const ids = new Set(WHISPER_MODELS.map((m) => m.id));
		for (const cores of [1, 4, 6, 8]) expect(ids.has(recommendModels({ ...base, cpuCores: cores }).whisperModel)).toBe(true);
		expect(ids.has(recommendModels({ platform: "darwin", arch: "arm64", cpuCores: 8, ramGb: 8, gpu: { vendor: "apple" } }).whisperModel)).toBe(true);
	});
});

describe("sample lecture", () => {
	it("is a complete lecture note with transcript, slides and summary", () => {
		const md = sampleLectureNote("2026-11-17");
		expect(md).toContain(`course: "${SAMPLE_COURSE}"`);
		expect(md).toContain(`![[${SAMPLE_DECK}]]`);
		const transcript = sectionBody(md, "Transcript") ?? "";
		const paras = parseTranscript(transcript);
		expect(paras.filter((p) => p.mark)).toHaveLength(2);
		expect(paras.filter((p) => p.question)).toHaveLength(1);
		expect(sectionBody(md, "In one sentence")).toMatch(/Binary search/);
		const { links } = alignTranscriptToSlides(transcript, sectionBody(md, "Slides") ?? "");
		expect(links).toBeGreaterThanOrEqual(4);
	});

	it("builds a structurally valid PDF with one page per slide", () => {
		const pdf = samplePdf();
		expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
		expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
		expect(pdf).toContain(`/Count ${samplePages().length}`);
		// every xref offset points at its object
		const xrefAt = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
		expect(pdf.slice(xrefAt, xrefAt + 4)).toBe("xref");
		const offsets = [...pdf.slice(xrefAt).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
		offsets.forEach((off, i) => expect(pdf.slice(off).startsWith(`${i + 1} 0 obj`)).toBe(true));
		// stream lengths are right
		for (const m of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
			const start = (m.index ?? 0) + m[0].length;
			expect(pdf.slice(start + Number(m[1]), start + Number(m[1]) + 10)).toBe("\nendstream");
		}
		expect(/[^\x09\x0a\x0d\x20-\x7e]/.test(pdf)).toBe(false);
	});
});

describe("backups", () => {
	it("plans copies under a stamped folder and prunes old ones", () => {
		const stamp = backupStamp(new Date(2026, 10, 17, 9, 5, 3));
		expect(stamp).toBe("2026-11-17 090503");
		const plan = backupPlan(["Courses/ML/ML.md", "Courses/ML/2026-10-01.md", "Courses/ML/ML.md"], ".obsidian/plugins/lecture-companion/backups/", stamp, "rename ML: old?");
		expect(plan.folder).toBe(".obsidian/plugins/lecture-companion/backups/2026-11-17 090503 rename ML- old-");
		expect(plan.copies).toEqual([
			{ from: "Courses/ML/ML.md", to: `${plan.folder}/Courses/ML/ML.md` },
			{ from: "Courses/ML/2026-10-01.md", to: `${plan.folder}/Courses/ML/2026-10-01.md` },
		]);
		const names = Array.from({ length: 13 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")} 100000 x`);
		expect(backupsToPrune([...names, "notes"], 10)).toEqual(names.slice(0, 3));
		expect(backupsToPrune(names.slice(0, 4), 10)).toEqual([]);
	});
});

describe("transcript translation", () => {
	const section = "**[0:00]** Hello there.\n\n**[0:30]** ⭐ Important\n\n**[1:00]** **Q:** Why?\n\n**[1:05]** Because.";
	it("chunks paragraphs without marks and keeps timestamps", () => {
		const chunks = translationChunks(parseTranscript(section));
		expect(chunks).toEqual(["**[0:00]** Hello there.\n\n**[1:00]** **Q:** Why?\n\n**[1:05]** Because."]);
		expect(translationChunks(parseTranscript(section), 40)).toHaveLength(3);
		expect(buildTranslateMessages("Deutsch", chunks[0] ?? "")[0]?.content).toContain("into Deutsch");
		expect(translatedHeading("Español")).toBe("Transcript (Español)");
	});

	it("cleans the model's output", () => {
		expect(cleanTranslation("Here you go:\n\n**[0:00]** Hallo.\n\nfortgesetzt\n\n**[1:00]** **Q:** Warum?")).toBe("**[0:00]** Hallo. fortgesetzt\n\n**[1:00]** **Q:** Warum?");
	});
});

describe("media links", () => {
	it("accepts http(s) links to audio and video", () => {
		expect(isHttpUrl("https://x.edu/a.mp4")).toBe(true);
		expect(isHttpUrl("file:///c/a.mp4")).toBe(false);
		expect(isHttpUrl("not a url")).toBe(false);
		expect(isMediaResponse("audio/mpeg", "https://x/a")).toBe(true);
		expect(isMediaResponse("video/mp4; charset=binary", "https://x/a")).toBe(true);
		expect(isMediaResponse("application/octet-stream", "https://x/lecture%201.m4a?sig=1")).toBe(true);
		expect(isMediaResponse("application/octet-stream", "https://x/download?id=1")).toBe(false);
		expect(isMediaResponse("text/html", "https://x/a.mp4")).toBe(false);
	});

	it("names the file from the URL and type", () => {
		expect(mediaFileName("https://x.edu/media/Lecture%205.mp4?token=abc")).toBe("Lecture 5.mp4");
		expect(mediaFileName("https://x.edu/download", "audio/mpeg")).toBe("download.mp3");
		expect(mediaFileName("https://x.edu/", "")).toBe("recording.mp4");
	});
});

describe("i18n", () => {
	it("falls back to English and fills placeholders", () => {
		expect(translate("en", "setup.pull", { model: "qwen3.5:9b" })).toBe("Download qwen3.5:9b");
		expect(translate("xx", "panel.record")).toBe(EN["panel.record"]);
		expect(translate("en", "setup.use", {})).toBe("Use {model}");
	});
});

describe("summary language", () => {
	it("adds the instruction only when a language is set", () => {
		expect(languageInstruction("")).toBe("");
		expect(languageInstruction("Deutsch")).toMatch(/^Write your whole answer in Deutsch/);
		const [sys] = buildSummaryMessages({ course: "C", date: "d", transcript: "**[0:00]** hi", language: "Español" }, 8192);
		expect(sys?.content).toContain("Write your whole answer in Español");
	});

	const german = "**[0:00]** Guten Morgen. Heute geht es darum, wie eine Zelle ihr Genom abliest, und danach darum, wie wir es verändern können. Die Translation findet am Ribosom statt, und das ist ein Schritt, der nicht im Zellkern abläuft. Wenn der Code redundant ist, dann spielt eine Mutation oft keine Rolle.";
	const base: SummaryInput = { course: "Biology", date: "d", transcript: german };
	const system = (input: SummaryInput): string => buildSummaryMessages(input, 8192)[0]?.content ?? "";
	const user = (input: SummaryInput): string => buildSummaryMessages(input, 8192)[1]?.content ?? "";

	it("names the language of a lecture that is not in English, and keeps the section headings", () => {
		expect(system(base)).toContain("Write your whole answer in German");
		expect(system(base)).toMatch(/Copy the section headings \(###\) exactly/);
		expect(system(base)).toContain("Write in markdown, in German,");
		expect(user(base)).toMatch(/keine Rolle\.\n\n## Language\n\nWrite your answer in German, from the first line on\. [^\n]+$/);
		expect(system({ ...base, kind: "meeting" })).toContain("Write your whole answer in German");
		// What is on the slides is not what was spoken.
		expect(system({ ...base, slideText: "The cell and the genome. This is what we have to know. ".repeat(20) })).toContain("Write your whole answer in German");
	});

	it("says so in every request about a lecture read in parts, also where the part itself does not tell", () => {
		const part = { text: "**[9:00]** ATP, NADH, FADH2.", fromSec: 540, toSec: 540, slideText: "" };
		expect(buildPartMessages(base, part, 1, 2)[0]?.content).toContain("Write your whole answer in German");
		expect(buildMergeMessages(base, [part, part], ["- a", "- b"])[0]?.content).toContain("Write your whole answer in German");
	});

	it("leaves the request alone for a lecture in English, and where the language is not clear", () => {
		const english = "**[0:00]** Good morning. Today we look at how a cell reads its genome, and then at how we can change it. Translation happens at the ribosome, and that is a step which is not in the nucleus. If the code is redundant, then a mutation often does not matter.";
		for (const transcript of [english, "**[0:00]** ATP, NADH, FADH2."]) expect(system({ ...base, transcript })).not.toMatch(/Write your whole answer|Copy the section headings/);
		expect(system({ ...base, transcript: english })).toContain("Write in markdown, in the language of the lecture,");
		expect(user({ ...base, transcript: english })).toBe(`Course: Biology\nDate: d\n\n## Transcript\n\n${english}`);
	});

	it("names the language chosen in the setup where the words do not tell, in every request", () => {
		const said = "**[0:00]** Добро утро на сите. Денес ќе зборуваме за фотосинтезата, односно за процесот со кој растенијата ја користат светлината за да произведат шеќер. Хлоропластите се многу мали, но тие се најважниот дел, бидејќи сѐ се случува таму. Што се случува кога нема вода?";
		const input: SummaryInput = { ...base, transcript: said, spoken: "Macedonian" };
		const part = { text: "**[9:00]** ATP.", fromSec: 540, toSec: 540, slideText: "" };
		for (const text of [system(input), buildPartMessages(input, part, 1, 2)[0]?.content ?? "", buildMergeMessages(input, [part, part], ["- a", "- b"])[0]?.content ?? ""]) {
			expect(text).toContain("Write your whole answer in Macedonian");
			expect(text).not.toContain("Bulgarian");
		}
		expect(user(input)).toContain("Write your answer in Macedonian (македонски), from the first line on.");
		// Not for what is recognized, and the Summary language still wins.
		expect(system({ ...base, spoken: "Macedonian" })).toContain("Write your whole answer in German");
		expect(system({ ...input, language: "English" })).not.toContain("Macedonian");
	});

	it("lets the setting win, and the student's own instructions", () => {
		expect(system({ ...base, language: "English" })).toContain("Write your whole answer in English");
		expect(system({ ...base, language: "English" })).not.toContain("German");
		expect(system({ ...base, extraInstructions: "Write in English." })).toContain("Only if the additional instructions ask for another language");
		expect(system(base)).not.toContain("additional instructions ask");
		// They come last.
		expect(user({ ...base, extraInstructions: "Write in English." })).toMatch(/## Language[\s\S]+## Additional instructions from the student\n\nWrite in English\.$/);
	});
});
