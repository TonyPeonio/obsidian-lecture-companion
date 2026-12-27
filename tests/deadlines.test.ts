// Deadlines from a lecture's summary in the course note's TODO list: the pure functions against
// fixture summaries and course notes, then a LectureSession that summarizes with a fake chat
// model and a fake vault (the course note in memory, the real rule on it). No Obsidian, no model.

import { beforeEach, describe, expect, it } from "vitest";
import { addDeadlines, deadlineBullets, deadlineKey, DeadlineRecord, lectureLinkTarget, MAX_OFFERED_LECTURES, newDeadlines, parseOffered, renameOffered, withOffered, type DeadlineSource } from "../src/core/deadlines";
import { addTodos, extractTodos, nestedSectionBody, sectionBody, SECTION_SUMMARY, upsertNestedSection, upsertSection } from "../src/core/notes";
import type LectureCompanionPlugin from "../src/main";
import { pluginLog } from "../src/report-modal";
import { LectureSession } from "../src/session";
import { DEFAULT_SETTINGS, type LectureCompanionSettings } from "../src/settings";

const LECTURE = "Courses/Machine Learning/2026-10-12";
const LINK = `([[${LECTURE}|2026-10-12]])`;

const summary = (deadlines: string): string => `### In one sentence
Kernels let linear methods learn nonlinear boundaries.
### Key points
- A kernel is an inner product in a feature space [01:10]
- The kernel trick avoids computing features [05:20]
${deadlines ? `### Announcements and deadlines\n${deadlines}\n` : ""}### Questions to review
- Why does the kernel trick save computation?`;

const FIRST = summary("- Homework 3 is due Friday at noon [02:15]\n- The midterm is on 14 November in room B12 [48:30]");
/** The same two announcements as a second run of the model words them. */
const REWORDED = summary("- Friday at noon is the deadline for homework 3 [02:15]\n- Midterm: 14 November, room B12 [48:30]");

const COURSE_NOTE = "## Lectures\n\n### 2026-10-12\n\n- [[Courses/Machine Learning/2026-10-12|2026-10-12 lecture]] — Kernels.\n\n## TODO\n";
const source = (text: string, previous = "") => ({ summary: text, previous, lecture: LECTURE, label: "2026-10-12" });
const todo = (md: string): string => sectionBody(md, "## TODO") ?? "";

describe("deadline bullets of a summary", () => {
	it("are the bullets under Announcements and deadlines, with their timestamps", () => {
		expect(deadlineBullets(FIRST)).toEqual(["Homework 3 is due Friday at noon [02:15]", "The midterm is on 14 November in room B12 [48:30]"]);
	});

	it("are none when the section is missing, empty or says there is nothing", () => {
		expect(deadlineBullets(summary(""))).toEqual([]);
		expect(deadlineBullets("")).toEqual([]);
		expect(deadlineBullets("### Announcements and deadlines\n\n### Questions to review\n- Why?")).toEqual([]);
		for (const nothing of ["None.", "- None", "- None.", "* none mentioned", "- _None._", "- **None**", "- N/A", "- Nothing was announced.", "- No announcements or deadlines were mentioned in this lecture.", "- No deadlines.", "_No announcements._", "- Keine"]) {
			expect(deadlineBullets(summary(nothing)), nothing).toEqual([]);
		}
	});

	it("keep an announcement that only starts like 'none'", () => {
		expect(deadlineBullets(summary("- None of the homework is graded before the midterm [03:00]\n- No class next Monday [04:00]"))).toEqual(["None of the homework is graded before the midterm [03:00]", "No class next Monday [04:00]"]);
	});

	it("take numbered items and checkboxes, keep a detail with its bullet and leave prose out", () => {
		const text = summary("The lecturer said:\n1. Reading: chapter 4 [10:00]\n- [ ] Project groups: [11:00]\n  - at most four people [11:20]\n  - sign up by Thursday [11:40]\n- Office hours move\n  to Tuesday [12:00]\n\nThat was all.");
		expect(deadlineBullets(text)).toEqual(["Reading: chapter 4 [10:00]", "Project groups: [11:00] at most four people [11:20]; sign up by Thursday [11:40]", "Office hours move to Tuesday [12:00]"]);
	});

	it("are compared by their words only", () => {
		expect(deadlineKey("- [ ] Homework 3 is due **Friday** at noon [02:15] ([[Courses/ML/2026-10-12|2026-10-12]])")).toBe("homework 3 is due friday at noon");
		expect(deadlineKey("- [x]  homework 3 is due friday, at noon.  ✅ 2026-12-04")).toBe("homework 3 is due friday at noon");
		expect(deadlineKey("Homework 3 is due Friday at noon [1:02:15]")).toBe("homework 3 is due friday at noon");
		expect(deadlineKey("Homework 4 is due Friday at noon [02:15]")).not.toBe(deadlineKey("Homework 3 is due Friday at noon [02:15]"));
	});
});

describe("deadlines in the course TODO list", () => {
	it("adds each bullet as an unchecked checkbox with its timestamp and a link back, words unchanged", () => {
		const out = addDeadlines(COURSE_NOTE, source(FIRST));
		expect(out.added).toBe(2);
		expect(todo(out.markdown)).toBe(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}`);
		// The list of lectures is as it was.
		expect(sectionBody(out.markdown, "## Lectures")).toBe(sectionBody(COURSE_NOTE, "## Lectures"));
	});

	it("never rewrites a date: 'next Friday' stays 'next Friday'", () => {
		const out = addDeadlines(COURSE_NOTE, source(summary("- Problem set 2 is due next Friday, 11/20, before class [03:05]")));
		expect(todo(out.markdown)).toBe(`- [ ] Problem set 2 is due next Friday, 11/20, before class [03:05] ${LINK}`);
	});

	it("creates the TODO section when the course note has none, and keeps the list one block", () => {
		const out = addDeadlines("## Lectures\n\n- a link\n", source(FIRST));
		expect(out.markdown).toContain("## TODO\n\n- [ ] Homework 3");
		const again = addDeadlines(out.markdown, source(summary("- Bring a calculator to the lab [50:00]")));
		expect(todo(again.markdown).split("\n")).toHaveLength(3);
		expect(todo(again.markdown)).not.toContain("\n\n");
	});

	it("adds nothing for an empty section or 'None', and leaves the course note as it is", () => {
		for (const text of [summary(""), summary("- None"), summary("None."), ""]) {
			const out = addDeadlines(COURSE_NOTE, source(text));
			expect(out).toEqual({ markdown: COURSE_NOTE, added: 0 });
		}
	});

	it("re-summarizing the same lecture adds no duplicates: same words, or the same timestamp in other words", () => {
		const once = addDeadlines(COURSE_NOTE, source(FIRST));
		// The same summary again, with other capitals, punctuation and a timestamp written differently.
		const same = summary("- homework 3 is due friday, at noon. [2:15]\n- The midterm is on 14 November in room B12 [48:31]");
		expect(addDeadlines(once.markdown, source(same, FIRST))).toEqual({ markdown: once.markdown, added: 0 });
		// Other words for the same announcements, cited at the same paragraphs.
		expect(addDeadlines(once.markdown, source(REWORDED, FIRST))).toEqual({ markdown: once.markdown, added: 0 });
		// Without the summary before (it was cleared by hand): the list itself is enough.
		expect(addDeadlines(once.markdown, source(REWORDED))).toEqual({ markdown: once.markdown, added: 0 });
		expect(addDeadlines(once.markdown, source(same))).toEqual({ markdown: once.markdown, added: 0 });
	});

	it("re-summarizing adds only what is new", () => {
		const once = addDeadlines(COURSE_NOTE, source(FIRST));
		const more = summary("- Friday at noon is the deadline for homework 3 [02:15]\n- Midterm: 14 November, room B12 [48:30]\n- Bring a calculator to the lab on Wednesday [50:05]");
		const twice = addDeadlines(once.markdown, source(more, FIRST));
		expect(twice.added).toBe(1);
		expect(todo(twice.markdown)).toBe(`${todo(once.markdown)}\n- [ ] Bring a calculator to the lab on Wednesday [50:05] ${LINK}`);
	});

	it("does not add an item the student ticked", () => {
		const once = addDeadlines(COURSE_NOTE, source(FIRST));
		// Ticked in Obsidian; ticked with the Tasks plugin (a done date) after trimming the line to its words.
		const ticked = once.markdown.replace("- [ ] Homework 3 is due Friday at noon [02:15]", "- [x] Homework 3 is due Friday at noon [02:15]").replace(`- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}`, "- [x] The midterm is on 14 November in room B12 ✅ 2026-11-14");
		expect(ticked).not.toBe(once.markdown);
		for (const again of [FIRST, REWORDED]) {
			expect(addDeadlines(ticked, source(again, FIRST)), again).toEqual({ markdown: ticked, added: 0 });
		}
		// Ticked items count without the earlier summary too, as long as the words or the lecture's timestamp are there.
		expect(addDeadlines(ticked, source(FIRST))).toEqual({ markdown: ticked, added: 0 });
	});

	it("does not add an item the student deleted from this lecture, and still adds a new one", () => {
		const once = addDeadlines(COURSE_NOTE, source(FIRST));
		const deleted = once.markdown.replace(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n`, "");
		expect(todo(deleted)).toBe(`- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}`);
		expect(addDeadlines(deleted, source(FIRST, FIRST))).toEqual({ markdown: deleted, added: 0 });
		expect(addDeadlines(deleted, source(REWORDED, FIRST))).toEqual({ markdown: deleted, added: 0 });
		// Everything deleted: nothing comes back either.
		const empty = upsertSection(once.markdown, "## TODO", "", "replace");
		expect(addDeadlines(empty, source(REWORDED, FIRST)).added).toBe(0);
		const more = summary("- Homework 3 is due Friday at noon [02:15]\n- Bring a calculator to the lab on Wednesday [50:05]");
		const out = addDeadlines(deleted, source(more, FIRST));
		expect(out.added).toBe(1);
		expect(todo(out.markdown)).toBe(`- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}\n- [ ] Bring a calculator to the lab on Wednesday [50:05] ${LINK}`);
	});

	it("a first summary over a placeholder adds everything", () => {
		for (const placeholder of ["_No summary yet._", "_The summary will be written after the transcript, when the battery is at 80% or more._", ""]) {
			expect(addDeadlines(COURSE_NOTE, source(FIRST, placeholder)).added).toBe(2);
		}
	});

	it("two announcements made in one paragraph (one timestamp) are both added", () => {
		const out = addDeadlines(COURSE_NOTE, source(summary("- Homework 3 is due Friday [02:15]\n- The midterm is on 14 November [02:15]\n- Homework 3 is due Friday [02:15]")));
		expect(out.added).toBe(2);
	});

	it("the same words from another lecture are not added twice, the same timestamp in another lecture is", () => {
		const once = addDeadlines(COURSE_NOTE, source(FIRST));
		const next = { summary: summary("- Homework 3 is due Friday at noon [00:40]\n- Lab report 2 is due on the 21st [02:15]"), previous: "", lecture: "Courses/Machine Learning/2026-10-14", label: "2026-10-14" };
		const out = addDeadlines(once.markdown, next);
		expect(out.added).toBe(1);
		expect(todo(out.markdown).split("\n")[2]).toBe("- [ ] Lab report 2 is due on the 21st [02:15] ([[Courses/Machine Learning/2026-10-14|2026-10-14]])");
	});

	it("a deadline worded like a ticked one from another lecture is added: week 2's quiz is not week 1's", () => {
		const week1 = addDeadlines(COURSE_NOTE, source(summary("- Quiz on Friday [03:00]")));
		const done = week1.markdown.replace("- [ ] Quiz on Friday", "- [x] Quiz on Friday");
		const week2 = { summary: summary("- Quiz on Friday [02:10]\n- Problem set due Friday [04:00]"), previous: "", lecture: "Courses/Machine Learning/2026-10-19", label: "2026-10-19" };
		const out = addDeadlines(done, week2);
		expect(out.added).toBe(2);
		expect(todo(out.markdown).split("\n")).toEqual([
			`- [x] Quiz on Friday [03:00] ${LINK}`,
			"- [ ] Quiz on Friday [02:10] ([[Courses/Machine Learning/2026-10-19|2026-10-19]])",
			"- [ ] Problem set due Friday [04:00] ([[Courses/Machine Learning/2026-10-19|2026-10-19]])",
		]);
		// Not ticked yet: the same words again are a reminder of it, not a second line.
		expect(addDeadlines(week1.markdown, week2).added).toBe(1);
		// Ticked in this lecture: a re-summarize of it does not bring it back.
		expect(addDeadlines(done, source(summary("- Quiz on Friday [03:00]"))).added).toBe(0);
		// A ticked line without a link back may be the student's own: its words still count.
		expect(addDeadlines(addTodos(COURSE_NOTE, ["- [x] Quiz on Friday"]), week2).added).toBe(1);
	});

	it("counts a wikilink in a deadline by its words: chapter [[Ch5]] and chapter [[Ch6]] are two readings", () => {
		expect(deadlineKey("Reading: chapter [[Ch5]] [10:00]")).not.toBe(deadlineKey("Reading: chapter [[Ch6]] [10:00]"));
		expect(deadlineKey("- [ ] Reading: [[Books/Bishop#Ch5|chapter 5]] [10:00] ([[Courses/ML/2026-10-12|2026-10-12]]) ✅ 2026-12-04")).toBe("reading chapter 5");
		const once = addDeadlines(COURSE_NOTE, source(summary("- Reading for next week: chapter [[Ch5]] [10:00]")));
		expect(addDeadlines(once.markdown, source(summary("- Reading for next week: chapter [[Ch5]] [10:30]"))).added).toBe(0);
		const next = { summary: summary("- Reading for next week: chapter [[Ch6]] [01:00]"), previous: "", lecture: "Courses/Machine Learning/2026-10-19", label: "2026-10-19" };
		expect(addDeadlines(once.markdown, next).added).toBe(1);
	});

	it("knows its link back in the shorter form Obsidian rewrites it to after a rename", () => {
		const once = addDeadlines(COURSE_NOTE, source(FIRST));
		for (const short of ["[[2026-10-12|", "[[Machine Learning/2026-10-12|", "[[Courses/Machine Learning/2026-10-12.md|"]) {
			const rewritten = once.markdown.split(`[[${LECTURE}|`).join(short);
			// Other words at the same timestamps: rule 2 needs the link to be this lecture's.
			expect(addDeadlines(rewritten, source(REWORDED)), short).toEqual({ markdown: rewritten, added: 0 });
		}
	});

	it("leaves the student's own tasks and the lecture list alone", () => {
		const mine = addTodos(COURSE_NOTE, ["- [ ] buy the textbook", "- [x] email the TA"]);
		const out = addDeadlines(mine, source(FIRST));
		expect(todo(out.markdown).split("\n").slice(0, 2)).toEqual(["- [ ] buy the textbook", "- [x] email the TA"]);
		expect(out.markdown).toContain("- [[Courses/Machine Learning/2026-10-12|2026-10-12 lecture]] — Kernels.");
		// The link back is not the lecture list's own link text, which the course note is searched for.
		expect(newDeadlines(mine, source(FIRST)).join("\n")).not.toContain("|2026-10-12 lecture]]");
	});

	it("links to the date section when lectures are kept inside the course note", () => {
		expect(lectureLinkTarget({ path: "Courses/Bio/2026-11-18.md" })).toBe("Courses/Bio/2026-11-18");
		expect(lectureLinkTarget({ path: "Courses/Bio/Bio.md", parentHeading: "## 2026-11-18" })).toBe("Courses/Bio/Bio#2026-11-18");
		const lecture = lectureLinkTarget({ path: "Courses/Bio/Bio.md", parentHeading: "## 2026-11-18" });
		const once = addDeadlines("", { summary: FIRST, lecture, label: "2026-11-18" });
		expect(todo(once.markdown)).toContain("([[Courses/Bio/Bio#2026-11-18|2026-11-18]])");
		expect(addDeadlines(once.markdown, { summary: REWORDED, lecture, label: "2026-11-18" }).added).toBe(0);
	});
});

describe("the record of the deadlines a lecture's summaries offered", () => {
	const HOMEWORK = summary("- Homework 3 due Friday [02:15]");
	const WITHOUT = summary("- The midterm is on 14 November in room B12 [48:30]");

	it("keeps a deleted item deleted when the summary in between left it out", () => {
		let stored: unknown = null;
		const record = new DeadlineRecord({ read: () => stored, write: (list) => (stored = list) });
		const run = (md: string, text: string, previous: string): string => {
			const out = addDeadlines(md, { ...source(text, previous), offered: record.offered(LECTURE) });
			record.remember(LECTURE, text);
			return out.markdown;
		};
		// S1 offers the homework; the student deletes it.
		const s1 = run(COURSE_NOTE, HOMEWORK, "");
		const deleted = upsertSection(s1, "## TODO", "", "replace");
		// S2 does not mention it; S3 does again, in the same words or in others at the same time.
		const s2 = run(deleted, WITHOUT, HOMEWORK);
		expect(todo(s2)).toBe(`- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}`);
		expect(addDeadlines(s2, { ...source(HOMEWORK, WITHOUT), offered: record.offered(LECTURE) }).added).toBe(0);
		expect(addDeadlines(s2, { ...source(summary("- Friday: homework three [02:15]"), WITHOUT), offered: record.offered(LECTURE) }).added).toBe(0);
		// Without the record (as before), it came back.
		expect(addDeadlines(s2, source(HOMEWORK, WITHOUT)).added).toBe(1);
		// Another lecture is not held back by this one's record.
		expect(record.offered("Courses/Machine Learning/2026-10-19")).toBeUndefined();
	});

	it("keeps the words and timestamps of every summary of a lecture, the newest lecture last, at most MAX_OFFERED_LECTURES lectures", () => {
		let list = withOffered([], "A", HOMEWORK);
		list = withOffered(list, "B", WITHOUT);
		list = withOffered(list, "A", WITHOUT);
		expect(list.map((e) => e.lecture)).toEqual(["B", "A"]);
		expect(list[1]).toEqual({ lecture: "A", keys: ["homework 3 due friday", "the midterm is on 14 november in room b12"], times: [135, 2910] });
		// A summary without deadlines changes nothing.
		expect(withOffered(list, "C", summary(""))).toBe(list);
		let many = list;
		for (let i = 0; i < MAX_OFFERED_LECTURES + 5; i++) many = withOffered(many, `L${i}`, HOMEWORK);
		expect(many).toHaveLength(MAX_OFFERED_LECTURES);
		expect(many[many.length - 1]?.lecture).toBe(`L${MAX_OFFERED_LECTURES + 4}`);
	});

	it("follows a lecture note or its folder when it is renamed or moved", () => {
		const list = [
			{ lecture: "Courses/ML/2026-10-12", keys: ["a"], times: [1] },
			{ lecture: "Courses/Bio/Bio#2026-11-18", keys: ["b"], times: [2] },
			{ lecture: "Courses/ML2/2026-10-12", keys: ["c"], times: [3] },
		];
		expect(renameOffered(list, "Courses/ML/2026-10-12.md", "Courses/ML/Kernels.md").map((e) => e.lecture)).toEqual(["Courses/ML/Kernels", "Courses/Bio/Bio#2026-11-18", "Courses/ML2/2026-10-12"]);
		expect(renameOffered(list, "Courses/Bio/Bio.md", "Courses/Bio/Biology.md")[1]?.lecture).toBe("Courses/Bio/Biology#2026-11-18");
		expect(renameOffered(list, "Courses/ML", "Archive/ML").map((e) => e.lecture)).toEqual(["Archive/ML/2026-10-12", "Courses/Bio/Bio#2026-11-18", "Courses/ML2/2026-10-12"]);
		expect(renameOffered(list, "Other.md", "Else.md")).toBe(list);
	});

	it("reads only a well-formed stored record", () => {
		expect(parseOffered(null)).toEqual([]);
		expect(parseOffered("x")).toEqual([]);
		expect(parseOffered([{ lecture: "A", keys: ["k", 3, ""], times: [1, "2", Number.NaN] }, { lecture: "", keys: [], times: [] }, { keys: [], times: [] }, null])).toEqual([{ lecture: "A", keys: ["k"], times: [1] }]);
	});
});

// ------------------------------------------------------------- the session

const NOTE = "Courses/Machine Learning/2026-10-12.md";
/** Long enough to be summarized (more than 45 s and 300 characters of speech). */
const TRANSCRIPT = [
	`**[0:00]** ${Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ")}`,
	"**[2:15]** Homework three is due Friday at noon, on the course site.",
	"**[48:30]** And the midterm is on the fourteenth of November, in room B12.",
].join("\n\n");

class World {
	notes = new Map<string, string>([[NOTE, `## Summary\n\n_No summary yet._\n\n## Transcript\n\n${TRANSCRIPT}\n`]]);
	settings: LectureCompanionSettings = { ...DEFAULT_SETTINGS, flashcards: false };
	courseNote = COURSE_NOTE;
	kind: "lecture" | "meeting" = "lecture";
	/** What the chat model answers. */
	reply = FIRST;
	deadlineCalls = 0;
	deadlinesFail = false;
	actionItems: string[][] = [];
	/** The record of offered deadlines, in memory (main.ts keeps it in the app's local storage). */
	stored: unknown = null;
	record = new DeadlineRecord({ read: () => this.stored, write: (list) => (this.stored = list) });

	plugin(): LectureCompanionPlugin {
		const fake = {
			offerFlashcards: () => undefined,
			settings: this.settings,
			vault: {
				journal: () => ({ read: () => null, write: () => undefined }),
				// As src/vault.ts: a date section of a course note is read and written under its heading.
				readSection: async (target: { path: string; parentHeading?: string }, heading: string) => {
					const md = this.notes.get(target.path);
					if (md === undefined) return null;
					return target.parentHeading ? nestedSectionBody(md, target.parentHeading, heading) : sectionBody(md, heading);
				},
				writeSection: async (target: { path: string; parentHeading?: string }, heading: string, body: string, mode: "append" | "replace") => {
					const md = this.notes.get(target.path) ?? "";
					this.notes.set(target.path, target.parentHeading ? upsertNestedSection(md, target.parentHeading, heading, body, mode) : upsertSection(md, heading, body, mode));
				},
			},
			llm: () => ({ chat: async () => this.reply }),
			// As in main.ts since 0.6.0: the waiting list's summary borrows the chat model (core/chat-owner).
			backgroundLlm: () => ({ chat: async () => this.reply }),
			readOwnDecks: async () => [],
			chatModel: () => "fake-model",
			noteKind: () => this.kind,
			seriesOfNote: async () => "Machine Learning",
			ensureCourseLink: async () => undefined,
			// As in main.ts, on a course note in memory.
			addCourseTodos: async (_course: string, todos: string[]) => {
				this.actionItems.push(todos);
				const before = this.courseNote;
				this.courseNote = addTodos(this.courseNote, todos);
				return (this.courseNote.match(/^- \[[ xX]\]/gm)?.length ?? 0) - (before.match(/^- \[[ xX]\]/gm)?.length ?? 0);
			},
			addLectureDeadlines: async (_course: string, target: { path: string; parentHeading?: string }, src: Omit<DeadlineSource, "lecture">) => {
				this.deadlineCalls++;
				if (this.deadlinesFail) throw new Error("EBUSY: the course note is locked");
				// As in main.ts: nothing announced touches nothing; the record of what was offered is asked and kept.
				if (deadlineBullets(src.summary).length === 0) return 0;
				const lecture = lectureLinkTarget(target);
				const out = addDeadlines(this.courseNote, { ...src, lecture, offered: this.record.offered(lecture) });
				this.courseNote = out.markdown;
				this.record.remember(lecture, src.summary);
				return out.added;
			},
		};
		return fake as unknown as LectureCompanionPlugin;
	}

	summaryInNote(): string {
		return sectionBody(this.notes.get(NOTE) ?? "", SECTION_SUMMARY) ?? "";
	}
}

const META = { course: "Machine Learning", date: "2026-10-12" };
const said = (): string[] => pluginLog.recent(50).map((e) => e.message);

describe("LectureSession: deadlines after a summary", () => {
	beforeEach(() => pluginLog.clear());

	it("a lecture's deadlines go to the course TODO list, with one notice", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.summarize({ path: NOTE }, META);
		expect(world.summaryInNote()).toContain("### Announcements and deadlines\n- Homework 3 is due Friday at noon [02:15]");
		expect(todo(world.courseNote)).toBe(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}`);
		expect(said().filter((m) => /deadline/i.test(m))).toEqual(["2 deadlines added to Machine Learning TODO"]);
		expect(world.actionItems).toEqual([]);
	});

	it("one deadline is 'deadline', not 'deadlines'", async () => {
		const world = new World();
		world.reply = summary("- Homework 3 is due Friday at noon [02:15]");
		await new LectureSession(world.plugin()).summarize({ path: NOTE }, META);
		expect(said().filter((m) => /deadline/i.test(m))).toEqual(["1 deadline added to Machine Learning TODO"]);
	});

	it("summarizing the lecture again adds no near-duplicates and says nothing", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.summarize({ path: NOTE }, META);
		const after = world.courseNote;
		pluginLog.clear();
		world.reply = REWORDED;
		await session.summarize({ path: NOTE }, META);
		expect(world.summaryInNote()).toContain("Friday at noon is the deadline for homework 3 [02:15]");
		expect(world.courseNote).toBe(after);
		expect(said().filter((m) => /deadline/i.test(m))).toEqual([]);
	});

	it("an item the student ticked, and one the student deleted, do not come back; a new one is added", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.summarize({ path: NOTE }, META);
		// The student ticks the midterm and deletes the homework.
		world.courseNote = world.courseNote.replace(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n`, "").replace("- [ ] The midterm", "- [x] The midterm");
		const mine = world.courseNote;
		world.reply = REWORDED;
		await session.summarize({ path: NOTE }, META);
		expect(world.courseNote).toBe(mine);
		// A third summary finds an announcement the first two missed. What it is compared with is the second summary, now in the note.
		pluginLog.clear();
		world.reply = summary("- Homework 3 is due Friday at noon [02:15]\n- Midterm: 14 November, room B12 [48:30]\n- No class on Monday [49:10]");
		await session.summarize({ path: NOTE }, META);
		expect(todo(world.courseNote)).toBe(`- [x] The midterm is on 14 November in room B12 [48:30] ${LINK}\n- [ ] No class on Monday [49:10] ${LINK}`);
		expect(said().filter((m) => /deadline/i.test(m))).toEqual(["1 deadline added to Machine Learning TODO"]);
	});

	it("an item the student deleted does not come back two summaries later when the summary in between left it out", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.summarize({ path: NOTE }, META);
		world.courseNote = world.courseNote.replace(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n`, "");
		const mine = world.courseNote;
		// The model leaves the homework out this time.
		world.reply = summary("- The midterm is on 14 November in room B12 [48:30]");
		await session.summarize({ path: NOTE }, META);
		// And mentions it again, in its first words or in others.
		for (const again of [FIRST, REWORDED]) {
			world.reply = again;
			await session.summarize({ path: NOTE }, META);
			expect(world.courseNote).toBe(mine);
		}
	});

	it("a summary written in the background (a lecture that waited) adds them too", async () => {
		const world = new World();
		world.notes.set(NOTE, (world.notes.get(NOTE) ?? "").replace("_No summary yet._", "_The summary will be written after the transcript, when the battery is at 80% or more._"));
		const session = new LectureSession(world.plugin());
		expect(await session.summarizeInBackground({ path: NOTE }, META, { signal: new AbortController().signal, canWrite: () => true })).toBe("written");
		expect(todo(world.courseNote).split("\n")).toHaveLength(2);
		expect(said()).toContain("2 deadlines added to Machine Learning TODO");
	});

	it("a background summary that may not write any more adds nothing", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await expect(session.summarizeInBackground({ path: NOTE }, META, { signal: new AbortController().signal, canWrite: () => false })).rejects.toMatchObject({ name: "AbortError" });
		expect(world.courseNote).toBe(COURSE_NOTE);
		expect(world.deadlineCalls).toBe(0);
	});

	// The waiting list's chat lane (0.6.0) asks before every write, and its work can be stopped between
	// two of them: the summary is in the note, the course note is not written. What that summary
	// announced must not then count as offered (it was never added), whoever summarizes next.
	/** A background run that is stopped as soon as its summary is in the note, before the deadlines step. */
	const stoppedAfterSummary = (world: World): { signal: AbortSignal; canWrite: () => boolean } => ({
		signal: new AbortController().signal,
		canWrite: () => !world.summaryInNote().includes("### Announcements and deadlines"),
	});

	it("a background summary stopped after its summary was written writes no course note, and the next background run still adds the deadlines", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await expect(session.summarizeInBackground({ path: NOTE }, META, stoppedAfterSummary(world))).rejects.toMatchObject({ name: "AbortError" });
		expect(world.summaryInNote()).toContain("Homework 3 is due Friday at noon [02:15]");
		expect(world.courseNote).toBe(COURSE_NOTE);
		expect(world.deadlineCalls).toBe(0);
		// The list does the whole step again (the summary was not reported as written): the bullets in
		// the note are the stopped run's own, and are added now.
		world.reply = REWORDED;
		expect(await session.summarizeInBackground({ path: NOTE }, META, { signal: new AbortController().signal, canWrite: () => true })).toBe("written");
		expect(todo(world.courseNote)).toBe(`- [ ] Friday at noon is the deadline for homework 3 [02:15] ${LINK}\n- [ ] Midterm: 14 November, room B12 [48:30] ${LINK}`);
		expect(said()).toContain("2 deadlines added to Machine Learning TODO");
		// Offered now: a third summary adds nothing.
		const after = world.courseNote;
		world.reply = FIRST;
		await session.summarize({ path: NOTE }, META);
		expect(world.courseNote).toBe(after);
	});

	it("a summary by hand after such a stopped run adds them too", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await expect(session.summarizeInBackground({ path: NOTE }, META, stoppedAfterSummary(world))).rejects.toMatchObject({ name: "AbortError" });
		expect(world.courseNote).toBe(COURSE_NOTE);
		await session.summarize({ path: NOTE }, META);
		expect(todo(world.courseNote)).toBe(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n- [ ] The midterm is on 14 November in room B12 [48:30] ${LINK}`);
	});

	it("a background run stopped before its summary was written owes nothing: an item the student deleted stays deleted", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await session.summarize({ path: NOTE }, META);
		world.courseNote = world.courseNote.replace(`- [ ] Homework 3 is due Friday at noon [02:15] ${LINK}\n`, "");
		const mine = world.courseNote;
		// Stopped at its first question, before the summary is written.
		await expect(session.summarizeInBackground({ path: NOTE }, META, { signal: new AbortController().signal, canWrite: () => false })).rejects.toMatchObject({ name: "AbortError" });
		world.reply = REWORDED;
		await session.summarizeInBackground({ path: NOTE }, META, { signal: new AbortController().signal, canWrite: () => true });
		expect(world.courseNote).toBe(mine);
	});

	it("what a stopped run owes follows its note when the note is renamed, and is not owed by another lecture", async () => {
		const world = new World();
		const session = new LectureSession(world.plugin());
		await expect(session.summarizeInBackground({ path: NOTE }, META, stoppedAfterSummary(world))).rejects.toMatchObject({ name: "AbortError" });
		// Another lecture's summary (its note holds nothing yet) is not given what this one owes.
		const elsewhere = "Courses/Machine Learning/2026-10-19.md";
		world.notes.set(elsewhere, `## Summary\n\n_No summary yet._\n\n## Transcript\n\n${TRANSCRIPT}\n`);
		world.reply = summary("- No class on Monday [49:10]");
		await session.summarize({ path: elsewhere }, { ...META, date: "2026-10-19" });
		expect(todo(world.courseNote)).toBe("- [ ] No class on Monday [49:10] ([[Courses/Machine Learning/2026-10-19|2026-10-19]])");
		// The folder is renamed; the lecture's next summary, at its new path, adds what was owed.
		const moved = "Courses/ML/2026-10-12.md";
		world.notes.set(moved, world.notes.get(NOTE) ?? "");
		world.notes.delete(NOTE);
		session.notesRenamed("Courses/Machine Learning", "Courses/ML");
		world.reply = FIRST;
		await session.summarize({ path: moved }, META);
		expect(todo(world.courseNote)).toContain("- [ ] Homework 3 is due Friday at noon [02:15] ([[Courses/ML/2026-10-12|2026-10-12]])");
		expect(todo(world.courseNote).split("\n")).toHaveLength(3);
	});

	it("with the setting off nothing is added", async () => {
		const world = new World();
		world.settings.deadlinesToTodo = false;
		await new LectureSession(world.plugin()).summarize({ path: NOTE }, META);
		expect(world.summaryInNote()).toContain("### Announcements and deadlines");
		expect(world.courseNote).toBe(COURSE_NOTE);
		expect(world.deadlineCalls).toBe(0);
		expect(said().filter((m) => /deadline/i.test(m))).toEqual([]);
	});

	it("the setting is on unless it was turned off", () => {
		expect(DEFAULT_SETTINGS.deadlinesToTodo).toBe(true);
	});

	it("a summary without announcements, or with 'None', does not touch the course note", async () => {
		for (const reply of [summary(""), summary("- None")]) {
			const world = new World();
			world.reply = reply;
			await new LectureSession(world.plugin()).summarize({ path: NOTE }, META);
			expect(world.deadlineCalls).toBe(0);
			expect(world.courseNote).toBe(COURSE_NOTE);
		}
		expect(said().filter((m) => /deadline/i.test(m))).toEqual([]);
	});

	it("meetings are as before: action items go to the TODO list, and nothing else does", async () => {
		const world = new World();
		world.kind = "meeting";
		// A meeting summary, with a section a lecture would have (a model that mixes the two up).
		world.reply = "### In one sentence\nWe planned the demo.\n### Action items\n- [ ] **Sam** — order parts (Friday) [02:15]\n### Announcements and deadlines\n- The demo is on 14 November [48:30]";
		await new LectureSession(world.plugin()).summarize({ path: NOTE }, META);
		expect(world.deadlineCalls).toBe(0);
		expect(world.actionItems).toEqual([extractTodos("- [ ] **Sam** — order parts (Friday) [02:15]").todos]);
		expect(todo(world.courseNote)).toBe("- [ ] **Sam** — order parts (Friday) [02:15]");
		expect(said().filter((m) => /added to/.test(m))).toEqual(["1 action item added to the Machine Learning TODO list."]);
	});

	it("lectures kept as date sections of the course note: linked by the heading, and a deleted item stays deleted", async () => {
		const world = new World();
		const path = "Courses/Machine Learning/Machine Learning.md";
		const target = { path, parentHeading: "## 2026-10-12" };
		world.notes.set(path, `## 2026-10-12\n\n### Summary\n\n_No summary yet._\n\n### Transcript\n\n${TRANSCRIPT}\n`);
		const session = new LectureSession(world.plugin());
		await session.summarize(target, META);
		const link = "([[Courses/Machine Learning/Machine Learning#2026-10-12|2026-10-12]])";
		expect(todo(world.courseNote)).toBe(`- [ ] Homework 3 is due Friday at noon [02:15] ${link}\n- [ ] The midterm is on 14 November in room B12 [48:30] ${link}`);
		world.courseNote = world.courseNote.replace(`- [ ] Homework 3 is due Friday at noon [02:15] ${link}\n`, "");
		const mine = world.courseNote;
		world.reply = REWORDED;
		await session.summarize(target, META);
		expect(world.courseNote).toBe(mine);
	});

	it("a course note that cannot be written is reported, and the summary is still there", async () => {
		const world = new World();
		world.deadlinesFail = true;
		const session = new LectureSession(world.plugin());
		await expect(session.summarize({ path: NOTE }, META)).resolves.toContain("### Announcements and deadlines");
		expect(session.status).toBe("done");
		expect(world.summaryInNote()).toContain("Homework 3 is due Friday at noon [02:15]");
		expect(said()).toContain("Could not add the deadlines to the Machine Learning TODO list: EBUSY: the course note is locked");
	});
});
