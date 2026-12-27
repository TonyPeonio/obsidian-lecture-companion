// Which slides are ticked: a lecture in another language than its slides, a deck of a whole week, and none that fits.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startPlugin, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine, speech } from "./fake-machine";
import { CANVAS, haveCanvas, SORTING, type Deck } from "./fake-campus";
import { lectureOnDisk, LONG_TRANSCRIPT } from "./notes-on-disk";
import { ENGLISH, GERMAN } from "./spoken-lectures";
import { t } from "../src/i18n";

const deck = (id: number, name: string, ...pages: string[]): Deck => ({ id, name, updated: "2026-02-01T08:00:00Z", pages });
const DECKS = [
	deck(2, "02 Big O.pdf", "Running Time\nCS 201 Data Structures\nProf. Miller", "Outline\nRAM model\nAsymptotic notation\nExamples", "Asymptotic Notation\nBig O, Omega, Theta\nUpper bound, lower bound", "Example: linear search\nWorst case n comparisons", "Example: binary search\nO(log n)", "Nested loops\nQuadratic running time", "Summary\nQuestions?"),
	deck(3, "03 Lists.pdf", "Lists and Arrays\nCS 201 Data Structures\nProf. Miller", "Outline", "Arrays\nConstant time access\nFixed size", "Linked Lists\nNodes and pointers\nInsert in constant time", "Stacks and Queues\npush, pop\nenqueue, dequeue", "Amortized analysis\nDynamic arrays double their size", "Summary\nQuestions?"),
	deck(4, "04 Sorting.pdf", "Sorting Algorithms\nCS 201 Data Structures\nProf. Miller", "Outline\nBubble sort\nInsertion sort\nMerge sort\nQuicksort\nLower bound", "Bubble Sort\nCompare adjacent elements\nSwap if out of order\nRepeat until no swaps", "Bubble Sort: Analysis\nWorst case: n(n-1)/2 comparisons\nO(n^2)", "Insertion Sort\nBuild sorted prefix\nInsert next element at the right position\nBest case O(n), worst case O(n^2)", "Divide and Conquer\nDivide the problem into subproblems\nConquer recursively\nCombine the solutions", "Merge Sort\nSplit array in half\nSort each half recursively\nMerge two sorted halves in linear time", "Merge Sort: Analysis\nT(n) = 2T(n/2) + O(n)\nO(n log n)\nExtra memory O(n)", "Quicksort\nChoose a pivot\nPartition: smaller left, larger right\nRecurse", "Quicksort: Analysis\nAverage case O(n log n)\nWorst case O(n^2)\nRandom pivot, median of three", "Stability\nEqual elements keep their order\nMerge sort is stable, quicksort is not", "Lower Bound\nComparison sorts need n log n comparisons\nDecision tree", "Summary\nQuestions?"),
	deck(5, "05 Trees.pdf", "Binary Search Trees\nCS 201 Data Structures\nProf. Miller", "Outline", "Trees\nRoot, leaves, height", "Search\nCompare with the root, go left or right", "Insert and delete\nSuccessor", "Balanced trees\nAVL rotations", "Summary\nQuestions?"),
	deck(6, "06 Hashing.pdf", "Hash Tables\nCS 201 Data Structures\nProf. Miller", "Outline", "Hash functions\nUniform hashing", "Collisions\nChaining\nOpen addressing", "Load factor\nResize", "Summary\nQuestions?"),
];

/** The names of the ticked files and the hint above them, after a recording in which this was said. */
async function ticked(said: string, options: { decks?: Deck[]; files?: Record<string, string> } = {}): Promise<{ names: string[]; hint: string }> {
	haveCanvas([{ id: 5, name: "CS201", decks: options.decks ?? DECKS }]);
	haveWhisper(said);
	const app: AppUnderTest = await startPlugin({ files: options.files ?? {}, settings: { ...CANVAS, slideMatching: "ask", summarizeOnStop: false } });
	const panel = await app.panel();
	await panel.type("CS201", "2026-03-04");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(20));
	await panel.press(t("panel.stop"));
	await until("the picker", () => app.modals.length === 1);
	const rows = app.modal.contentEl.querySelectorAll(".lc-picker-row").filter((r) => r.querySelector("input")?.checked);
	const out = { names: rows.map((r) => /\d\d [\w ]+\.pdf/.exec(r.textContent)?.[0] ?? r.textContent), hint: app.modal.contentEl.querySelector(".lc-picker-hint")?.textContent ?? "" };
	await app.press(t("pick.skip"));
	await until("the end", () => app.plugin.session.status === "done");
	return out;
}

// More words, as a lecture of fifty minutes has: from this repository, on nothing the slides are about.
const words = (text: string): string => text.replace(/[`*#[\]()|]/g, " ").split(/\s+/).slice(500, 4500).join(" ");
const german = [...readFileSync("src/i18n-de.ts", "utf8").matchAll(/": "([^"]{40,})"/g)].map((m) => m[1]).join(" ").split(/\s+/).slice(0, 4000).join(" ");
const english = words(readFileSync("docs/guide.md", "utf8"));

describe("the deck of the lecture is ticked", () => {
	it("for a lecture in German with slides in English", async () => {
		const { names, hint } = await ticked(GERMAN);
		expect(names).toEqual(["04 Sorting.pdf"]);
		expect(hint).not.toContain(t("pick.hintNone", { command: t("cmd.chooseSlides") }));
	});
	it("also for a long one", async () => {
		expect((await ticked(`${GERMAN} ${german}`)).names).toEqual(["04 Sorting.pdf"]);
	});
	it("for the second lecture of a week that has one deck", async () => {
		const monday = { "Courses/CS201/2026-03-02.md": lectureOnDisk({ course: "CS201", date: "2026-03-02", slides: "![[04 Sorting.pdf]]" }) };
		expect((await ticked(`${ENGLISH} ${english}`, { files: monday })).names).toEqual(["04 Sorting.pdf"]);
	});
});

it("none is ticked when the lecture's deck is not on the site", async () => {
	const { names, hint } = await ticked(`${GERMAN} ${german}`, { decks: DECKS.filter((d) => !d.name.includes("Sorting")) });
	expect(names).toEqual([]);
	expect(hint).toContain(t("pick.hintNone", { command: t("cmd.chooseSlides") }));
});

it("files that can never be downloaded are named once in each match, not one after the other", async () => {
	haveCanvas([{ id: 5, name: "Bio", decks: [SORTING, ...Array.from({ length: 8 }, (_, i) => ({ ...SORTING, id: 100 + i, name: `Hidden ${i}.pdf`, broken: true }))] }]);
	const NOTE = "Courses/Bio/2026-03-02.md";
	const app = await startPlugin({ settings: CANVAS, files: { [NOTE]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }) } });
	for (let i = 0; i < 2; i++) {
		app.clearNotices();
		app.open(NOTE);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		expect(app.notices().match(/Could not read/g)).toHaveLength(1);
		await app.press(t("pick.skip"));
	}
});
