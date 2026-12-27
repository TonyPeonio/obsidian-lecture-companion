// Cards for Anki with code or a formula in them, and an answer that the server cut off.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { answer, haveOllama } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { toAnkiMath } from "../src/core/maths";
import { summarizeLectureDetailed } from "../src/core/summarize";

const NOTE = "Courses/Bio/2026-03-02.md";
const TXT = "Courses/Bio/Bio flashcards for Anki.txt";
/** The last card of the file, after the note was summarized, made into cards and exported with the commands. */
async function exported(question: string, reply: string): Promise<string> {
	haveOllama((r) => (/numbered|flashcard/i.test(JSON.stringify(r.messages)) && /## Questions|flashcard/i.test(JSON.stringify(r.messages)) ? `1. ${reply}` : `### In one sentence\nX.\n\n### Questions to review\n1. ${question}`));
	const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: `### In one sentence\nX.\n\n### Questions to review\n1. ${question}` }) } });
	app.open(NOTE);
	await app.command("make-flashcards");
	await until("the cards", () => app.read(NOTE).includes("::"));
	await until("the end", () => !app.plugin.session.isBusy);
	await tick(30);
	await app.command("export-anki");
	await until("the file", () => app.has(TXT));
	return app.read(TXT).trim().split("\n").at(-1) ?? "";
}

describe("dollar signs of code", () => {
	it("R columns through the commands", async () => {
		const card = await exported("How do you plot `mtcars$mpg` against `mtcars$cyl` in R?", "With `plot(mtcars$cyl, mtcars$mpg)`.");
		expect(card).toContain("mtcars$mpg against mtcars$cyl");
		expect(card).toContain("plot(mtcars$cyl, mtcars$mpg)");
	});
	it.each(["mtcars$mpg and mtcars$cyl", "summary(fit)$r.squared and anova(fit)$F", "df[1,]$x or df[2,]$y", "x1$a and x2$b"])("%s", (s) => expect(toAnkiMath(s)).toBe(s));
	it.each([
		["the $n$th term", "the \\(n\\)th term"],
		["What is $x^2$?", "What is \\(x^2\\)?"],
		["($a$, $b$)", "(\\(a\\), \\(b\\))"],
		["**$k$**-means and $k$-NN", "**\\(k\\)**-means and \\(k\\)-NN"],
		["求$x$的值", "求\\(x\\)的值"],
		["f=$x$", "f=\\(x\\)"],
		["CO$_2$ and H$_2$O", "CO\\(_2\\) and H\\(_2\\)O"],
		["2$\\pi$ and 10$^{-3}$", "2\\(\\pi\\) and 10\\(^{-3}\\)"],
		["f$(x)$", "f\\((x)\\)"],
	])("formulas are still formulas: %s", (a, b) => expect(toAnkiMath(a)).toBe(b));
});

describe("a formula in the question", () => {
	it("is written the way Anki shows it", async () => {
		const card = await exported("What does $E=mc^2$ say?", "Energy is mass.");
		expect(card.split("\t")[0]).toBe("What does \\(E=mc^2\\) say?");
	});
});

describe("cut off", () => {
	const T = Array.from({ length: 700 }, (_, i) => `**[${Math.floor(i / 6)}:${String((i % 6) * 10).padStart(2, "0")}]** Sentence number ${i} says that a for loop repeats its body for every item of the sequence in order, which is what we need for the exam in this course.`).join("\n\n");
	const cfg = { model: "m", numCtx: 32768, temperature: 0.2 };
	const input = { course: "CS", date: "2026-03-02", transcript: T };
	const PART = "### Key points\n- Loops repeat [1:10]";
	it("the last call", async () => {
		const c = { chat: async (r: any) => (r.onDelta ? (r.onCutOff?.(), "### In one sentence\nLoops.\n\n### Questions to review\n- What is a lo") : PART) } as any;
		const a = await summarizeLectureDetailed(c, cfg, input, () => undefined);
		expect(a.parts).toBeGreaterThan(1);
		expect(a.omissions.join()).toContain("cut off");
		expect(a.text).toContain("its end is missing");
	});
	it("a last call that ends well says nothing", async () => {
		const c = { chat: async (r: any) => (r.onDelta ? "### In one sentence\nLoops.\n\n### Questions to review\n- What is a loop?" : PART) } as any;
		expect((await summarizeLectureDetailed(c, cfg, input, () => undefined)).omissions).toEqual([]);
	});
	const first = "### Key points\n- zzqx one\n- zzqy two\n- Loops repeat [1:10]\n- Loops go [1:20]";
	const retry = (second: (r: any) => string, cutFirst = false) => {
		let n = 0;
		return { chat: async (r: any) => {
			if (r.onDelta) return "### In one sentence\nLoops.";
			n++;
			if (n === 1) { if (cutFirst) r.onCutOff?.(); return first; }
			return n === 2 ? second(r) : "### Key points\n- Loops repeat [50:10]";
		} } as any;
	};
	it("the second request is cut off and the first answer is kept", async () => {
		const a = await summarizeLectureDetailed(retry((r) => (r.onCutOff?.(), "### Key points\n- Loops repeat [1:10]")), cfg, input, () => undefined);
		expect(a.partNotes[0]).toContain("Loops go");
		expect(a.omissions.join()).not.toContain("cut off");
	});
	it("the first is cut off and kept, the second fails or is no better", async () => {
		const worse = await summarizeLectureDetailed(retry(() => "### Key points\n- Loops repeat [1:10]", true), cfg, input, () => undefined);
		expect(worse.partNotes[0]).toContain("Loops go");
		expect(worse.omissions.join()).toContain("cut off");
		const failed = await summarizeLectureDetailed(retry(() => { throw new Error("gone"); }, true), cfg, input, () => undefined);
		expect(failed.omissions.join()).toContain("cut off");
	});
	it("whole plugin: the line about the cut is no deadline", async () => {
		haveOllama();
		answer(/:11434\/api\/chat$/, () => ({ lines: [{ message: { content: "## In one sentence\nSorting.\n\n## Key points\n- a [1:10]\n\n## Announcements and deadlines\n- Homework 3 is due on Fri" } }, { done: true, done_reason: "length" }] }));
		const app = await startPlugin({ files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, myNotes: "MINE" }) } });
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await until("end", () => !app.plugin.session.isBusy);
		await tick(50);
		expect(app.read(NOTE)).toContain("its end is missing");
		expect(app.read("Courses/Bio/Bio.md")).toContain("Homework 3 is due");
		expect(app.read("Courses/Bio/Bio.md")).not.toContain("cut off by the chat server");
	});
});
