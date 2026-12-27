// What an answer or the slides hold must not break the note: code blocks, </think>, and the student's own words.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, FakeBattery, page, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";
import { stripThinkTags, summarizeLectureDetailed } from "../src/core/summarize";
import { closeFence, findSection, upsertSection } from "../src/core/notes";

const NOTE = "Courses/Bio/2026-03-02.md";
const F = "```";
/** Markdown's rule for fences at the start of a line (no quotes or lists): is the end of the text inside an open block? */
function endsInCode(md: string): boolean {
	let open = "";
	for (const l of md.split("\n")) {
		const m = /^ {0,3}(`{3,})(.*)$/.exec(l);
		if (!m) continue;
		if (!open) open = (m[2] ?? "").includes("`") ? "" : (m[1] ?? "");
		else if ((m[1] ?? "").length >= open.length && !(m[2] ?? "").trim()) open = "";
	}
	return open !== "";
}
async function summarize(app: AppUnderTest): Promise<void> {
	app.open(NOTE);
	await app.command("summarize-lecture-note");
	await until("end", () => !app.plugin.session.isBusy);
	await tick(30);
}
const WRAPPED = `${F}markdown\n### In one sentence\nLoops.\n\n### Worked examples and formulas\n- A loop [1:10]\n\n${F}python\nfor i in x:\n    print(i)\n${F}\n\n### Questions to review\n1. What does a loop do? [2:31]\n${F}`;
const input = { course: "CS", date: "2026-03-02", transcript: LONG_TRANSCRIPT };
const cfg = { model: "m", numCtx: 32768, temperature: 0.2 };
const says = (a: string, cut = false) => ({ chat: async (r: any) => (cut && r.onCutOff?.(), a) }) as any;

describe("an answer wrapped in a markdown fence", () => {
	it("whole plugin: the note goes on as text after the summary", async () => {
		haveOllama(WRAPPED);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(app);
		const md = app.read(NOTE);
		expect(section(md, "Summary")).toContain("What does a loop do?");
		expect(endsInCode(md)).toBe(false);
		expect(section(md, "Summary").split(F)).toHaveLength(3);
	});
	it.each([
		["two blocks", `${F}markdown\n### Key points\n- A [1:10]\n\n${F}python\nx\n${F}\n- B [2:31]\n\n${F}python\ny\n${F}\n- C [2:31]\n${F}`],
		["no inner block", `${F}markdown\n### Key points\n- A [1:10]\n${F}`],
		["md, block last", `${F}md\n### Key points\n- A [1:10]\n${F}python\nx = 1\n${F}\n${F}`],
		["no wrapper", `### Key points\n- A [1:10]\n${F}python\nx = 1\n${F}`],
	])("function: %s", async (_n, a) => {
		const n = (await summarizeLectureDetailed(says(a), cfg, input)).text;
		expect(endsInCode(n)).toBe(false);
		// The wrapper is gone, and nothing else.
		expect(n).toBe(a.replace(/^```(?:markdown|md)\n([\s\S]*)\n```$/, "$1"));
	});
	it.each([
		["not wrapped, cut in a block", `### Key points\n- A [1:10]\n\n${F}python\nfor i`],
		["wrapped, cut after a point", `${F}markdown\n### Key points\n- A [1:10]\n- B`],
	])("cut off: %s", async (_n, a) => {
		expect(endsInCode((await summarizeLectureDetailed(says(a, true), cfg, input)).text)).toBe(false);
	});
});

describe("a mention of </think>", () => {
	const MENTION = "### In one sentence\nReasoning models.\n\n### Key points\n- The model writes its reasoning first and closes it with `</think>` [1:10]\n- Then comes the answer [2:31]\n\n### Questions to review\n1. What comes after the reasoning?";
	it("whole plugin", async () => {
		haveOllama(MENTION);
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(app);
		const s = section(app.read(NOTE), "Summary");
		expect(s).toContain("Reasoning models.");
		expect(s).toContain("closes it with");
		expect(app.read("Courses/Bio/Bio.md")).toContain("Reasoning models.");
	});
	it("reasoning that leaks is still cut", () => {
		expect(stripThinkTags("Okay.\n</think>\n\n### A\nx")).toBe("### A\nx");
		expect(stripThinkTags("Okay, I write it.</think>### A\nx")).toBe("### A\nx");
		expect(stripThinkTags("The heading is `### A`</think>\n### A\nx")).toBe("### A\nx");
	});
	it("both: the leak goes, the mention stays", () => {
		expect(stripThinkTags("Okay.\n</think>\n\n### A\ncloses with `</think>` [1:10]")).toBe("### A\ncloses with `</think>` [1:10]");
	});
});

describe("a fence in the slide text that never closes", () => {
	const deck = `[[deck.pdf]]\n\n> [!note]- Slide text: R Markdown\n> --- Page 1 ---\n> A chunk\n> ${F}{r}\n> mean(x) ${F}\n> --- Page 2 ---\n> Knit it`;
	const sum = (n: number): string => `### In one sentence\nSUMMARY ${n}.\n\n### Worked examples and formulas\n- A chunk [1:10]\n\n${F}r\nmean(x)\n${F}\n\n### Questions to review\n1. What is a chunk?`;
	it("whole plugin: summarized twice, one Summary section", async () => {
		let n = 0;
		haveOllama(() => sum(++n));
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ slides: deck, transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		await summarize(app);
		await summarize(app);
		const md = app.read(NOTE);
		expect(md.match(/^## .*/gm)).toEqual(["## Slides", "## Summary", "## Transcript", "## My notes"]);
		expect(md).toContain("SUMMARY 2");
		expect(md).not.toContain("SUMMARY 1");
	});
	it("a quote that is cut off in its block is still closed, and a whole one hides no heading", () => {
		expect(closeFence(`> ${F}js\n> let a`)).toBe(`> ${F}js\n> let a\n> ${F}`);
		expect(findSection([`> ${F}`, "> # A", `> ${F}`, "# A"], "A")?.headingLine).toBe(3);
	});
	it("a block ends with its quote", () => {
		expect(closeFence(`> ${F}js\n> let a\n\ntext`)).toBe(`> ${F}js\n> let a\n\ntext`);
		const md = lectureOnDisk({ slides: deck, transcript: LONG_TRANSCRIPT, summary: sum(1), myNotes: "MINE" });
		expect(upsertSection(md, "Summary", "NEW", "replace").match(/^## .*/gm)).toHaveLength(4);
	});
});

describe("own words typed under Summary during class", () => {
	async function lecture(place: (md: string) => string, battery?: FakeBattery): Promise<AppUnderTest> {
		haveWhisper((n: number) => `Sentence number ${n} says that a for loop repeats its body for every item of the sequence, in order.`);
		haveOllama("### In one sentence\nLoops.");
		if (battery) page.battery = battery;
		const app = await startPlugin(battery ? { settings: { batteryTranscribeAbove: 0 } as never } : {});
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-02");
		await panel.press(t("panel.record"));
		await until("the recording", () => app.plugin.session.status === "recording");
		machine.recorder?.hear(speech(100));
		await tick(50);
		const typed = place(app.read(NOTE));
		expect(typed).toContain("TYPED IN CLASS");
		await app.write(NOTE, typed);
		await panel.press(t("panel.stop"));
		await until("done", () => !app.plugin.session.isBusy);
		await tick(50);
		return app;
	}
	it("above the line, summary at Stop", async () => {
		const app = await lecture((md) => md.replace("## Summary\n", "## Summary\n\nTYPED IN CLASS\n"));
		expect(section(app.read(NOTE), "Summary")).toBe("### In one sentence\nLoops.");
		expect(section(app.read(NOTE), "My notes")).toContain("TYPED IN CLASS");
		// Again by hand: nothing more to keep.
		await summarize(app);
		expect(app.read(NOTE).split("TYPED IN CLASS")).toHaveLength(2);
		expect(section(app.read(NOTE), "My notes")).not.toContain("Loops.");
	});
	it("in place of the line", async () => {
		const app = await lecture((md) => md.replace("_No summary yet._", "TYPED IN CLASS\n\n- a point of my own"));
		expect(section(app.read(NOTE), "Summary")).toBe("### In one sentence\nLoops.");
		expect(section(app.read(NOTE), "My notes")).toContain("TYPED IN CLASS\n\n- a point of my own");
		await summarize(app);
		expect(app.read(NOTE).split("TYPED IN CLASS")).toHaveLength(2);
		expect(section(app.read(NOTE), "My notes")).not.toContain("Loops.");
	});
	it("below the line, summary by the waiting list", async () => {
		const battery = new FakeBattery(0.3);
		const app = await lecture((md) => md.replace("_No summary yet._", "_No summary yet._\n\nTYPED IN CLASS"), battery);
		battery.set(0.9);
		await app.command("catch-up-waiting");
		await until("the list", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(section(app.read(NOTE), "Summary")).toBe("### In one sentence\nLoops.");
		expect(section(app.read(NOTE), "My notes")).toContain("TYPED IN CLASS");
	});
});
