// The sentence that the course note says of a lecture whose summary has no headings and no times.
import { expect, it } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { lectureOnDisk, LONG_TRANSCRIPT } from "./notes-on-disk";
const NOTE = "Courses/Bio/2026-03-02.md";
const TYPED = "bubble sort swaps neighbours, merge sort splits the list ".repeat(10);
const BOLD = "**In one sentence**\nThe lecture compares two ways of sorting.\n\n**Key points**\n- Bubble sort swaps neighbours";
const cases: [string, string, "typed" | "said", string][] = [
	["bold lines, typed notes", BOLD, "typed", "The lecture compares two ways of sorting."],
	["bold lines with a colon, typed notes", BOLD.replace(/\*\*$/gm, ":**"), "typed", "The lecture compares two ways of sorting."],
	["bold lines, recorded", `${BOLD} [00:20]`, "said", ""],
	["bold lines, recorded, model gives no times", BOLD, "said", "The lecture compares two ways of sorting."],
	["announced", "Here is a summary of the lecture:\n\n- Bubble sort swaps neighbours\n- Merge sort splits the list", "typed", "Bubble sort swaps neighbours"],
	["announced in Chinese", "以下是本次讲座的摘要：\n\n- 冒泡排序交换相邻元素", "typed", "冒泡排序交换相邻元素"],
	["a bold sentence", "**The lecture compares two ways of sorting.**\n\n- Bubble sort swaps neighbours", "typed", "The lecture compares two ways of sorting."],
	["plain", "The lecture compares two ways of sorting. Then it counts the steps.", "typed", "The lecture compares two ways of sorting."],
	["as asked", "### In one sentence\nThe lecture compares two ways of sorting.\n\n### Key points\n- Bubble sort", "typed", "The lecture compares two ways of sorting."],
];
it.each(cases)("%s", async (name, answer, from, line) => {
	haveOllama(answer);
	const app = await startPlugin({ files: { [NOTE]: lectureOnDisk(from === "typed" ? { myNotes: TYPED } : { transcript: LONG_TRANSCRIPT }) } });
	app.open(NOTE);
	await app.command("summarize-lecture-note");
	await until("end", () => !app.plugin.session.isBusy);
	await tick(30);
	const said = /lecture\]\](.*)$/m.exec(app.read("Courses/Bio/Bio.md"))?.[1] ?? "";
	expect(["", ` — ${line}`]).toContain(said);
});
