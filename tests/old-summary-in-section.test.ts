// One note per course, a day whose summary was written by 0.13.6 or earlier: what was typed below it at the end of the day.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { haveOllama } from "./fake-machine";
import { LONG_TRANSCRIPT } from "./notes-on-disk";

const P = "Courses/Bio/Bio.md";
const NEW = "### In one sentence\nNEW SENTENCE.\n\n### Key points\n- A loop [1:10]\n\n### Questions to review\n- New one?";
const old = (last: string): string => `### In one sentence\nOLD SENTENCE.\n\n### Key points\n- OLD POINT [00:20]\n- OLD SECOND [01:10]\n\n${last}`;
const BULLETS = "### Questions to review\n- OLD QUESTION?\n- OLD OTHER?\n- OLD THIRD compares x with y.";
async function run(summary: string, typed: string, command = "summarize-lecture-note", after = ""): Promise<string> {
	haveOllama((r: any) => (/^1\. New one/m.test(r.messages.at(-1)?.content ?? "") ? "1. Yes." : NEW));
	const app = await startPlugin({ settings: { noteMode: "per-course-section" } as never, files: { [P]: `## 2026-02-23\n\nOTHER DAY\n\n## 2026-03-02\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n### Slides\n\n_No slides yet._\n\n### Summary\n\n${summary}\n${typed}${after}\n## TODO\n\n- [ ] MY TASK\n` } });
	(app as any).app.workspace.activeEditor = undefined;
	app.open(P);
	await app.command(command);
	await until("the end", () => !app.plugin.session.isBusy && app.read(P).includes("NEW SENTENCE") && app.stuckNotices().length === 0);
	await tick(60);
	expect(app.read(P).split("NEW SENTENCE").length).toBe(2);
	expect(app.read(P)).toContain("OTHER DAY");
	expect(app.read(P)).toContain("- [ ] MY TASK\n");
	return app.read(P);
}
const LASTS: [string, string][] = [
	["bullets, as the models write them", BULLETS],
	["numbers", "### Questions to review\n1. OLD QUESTION?\n2. OLD OTHER?"],
	["numbers with empty lines", "### Questions to review\n\n1. OLD QUESTION?\n\n2. OLD OTHER?"],
	["what was left out", `${BULLETS}\n\n### Left out of this summary\n- OLD OMISSION: 3 of 9 slides.\n- OLD TIMESTAMPS: 4 of 9 lines.`],
	["a meeting's action items", "### Action items\n- [ ] **OLD OWNER** does x [1:10]\n- [ ] OLD TASK [2:30]"],
	["key points and no questions", ""],
];
const TYPED: [string, string][] = [
	["a paragraph", "\nMY WORDS: only chapters 1 to 4.\n"],
	["a paragraph and bullets", "\nMY WORDS: only chapters 1 to 4.\n\n- MY POINT\n- MY OTHER\n"],
	["bullets after an empty line", "\n- MY POINT\n- MY OTHER\n"],
	["a line right below", "MY WORDS: only chapters 1 to 4.\n"],
];
describe("words typed below the old summary", () => {
	for (const [n, last] of LASTS)
		it.each(TYPED)(`${n}: %s`, async (_what, typed) => {
			const md = await run(old(last).trimEnd(), typed);
			const mine = typed.match(/MY [A-Z]+/g) ?? [];
			expect((md.match(/MY (?!TASK)[A-Z]+/g) ?? []).sort()).toEqual(mine.sort());
			expect(md.match(/OLD [A-Z]+/g) ?? []).toEqual([]);
			expect(md.split("### My notes")[1]?.split("\n## ")[0]).toContain(mine[0]);
		});
	it("a task below bullets", async () => {
		const md = await run(old(BULLETS), "- [ ] MY READING ch 3\n");
		expect(md).toContain("### My notes\n\n- [ ] MY READING ch 3");
	});
	it("Make flashcards, which writes a new summary there first", async () => {
		const md = await run(old(BULLETS), "\nMY WORDS: only chapters 1 to 4.\n", "make-flashcards");
		expect(md).toContain("MY WORDS");
	});
	it("goes to the My notes that are there", async () => {
		const md = await run(old(BULLETS), "\nMY WORDS\n\n", "summarize-lecture-note", "### My notes\n\nMINE\n");
		expect(md).toContain("### My notes\n\nMINE\n\nMY WORDS\n");
	});
	it("a model that leaves a line empty between its points: none of them goes to My notes", async () => {
		const md = await run(old("### Questions to review\n\n- OLD QUESTION?\n\n- OLD OTHER?\n\n- OLD THIRD?"), "\nMY WORDS\n");
		expect(md).toContain("### My notes\n\nMY WORDS\n");
		expect(md).not.toContain("OLD");
	});
	it("nothing typed: no My notes", async () => {
		for (const [, last] of LASTS) expect(await run(old(last).trimEnd(), "")).not.toMatch(/My notes|OLD/);
	});
	it.each([["bullets", "- OLD a [1:10]?\n- OLD b [2:31]?", "- MY QUESTION?\n"], ["numbers", "1. OLD a [1:10]?\n2. OLD b [2:31]?", "3. MY QUESTION?\n"], ["tasks", "- [ ] OLD a [1:10]\n- [ ] OLD b [2:31]", "- [ ] MY QUESTION\n"]])("a point of one's own that goes on with the last list, and has no time: %s", async (_kind, points, typed) => {
		const md = await run(old(`### Questions to review\n${points}`), typed);
		expect(md.split("MY QUESTION")).toHaveLength(2);
		expect(md).not.toContain("OLD");
	});
});
