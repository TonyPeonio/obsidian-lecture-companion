import { describe, expect, it } from "vitest";
import {
	addLectureLink,
	courseNotePath,
	legacyCourseNotePath,
	planCourseLinkRepairs,
	retargetLinks,
	detectDate,
	migrateCourseIndex,
	oneLineSummary,
	setLectureLinkSummary,
	addTodos,
	ensureTodoSection,
	extractTodos,
	replaceAttachmentRefs,
	renameAttachmentRefs,
	refersToAttachment,
	codeRanges,
	isLectureNote,
	stripFrontmatter,
	dateHeading,
	findSection,
	formatTimestamp,
	lectureNotePath,
	nestedSectionBody,
	renderLectureNote,
	safeFileName,
	sectionBody,
	slidesToMarkdown,
	startOfDay,
	toISODate,
	transcriptToMarkdown,
	upsertNestedSection,
	upsertSection,
} from "../src/core/notes";
import { buildSummaryMessages, capSlideText, fitToContext, MIN_TRANSCRIPT_CHARS, MIN_TRANSCRIPT_SEC, SLIDE_TEXT_FLOOR_CHARS, SLIDE_TEXT_RATIO, stripThinkTags, tooShortToSummarize, transcriptLength } from "../src/core/summarize";
import { addCourseAlias, addMeeting, courseListsInSettings, courseNoteOverride, DEFAULT_SETTINGS, hiddenCourseIds, meetingList, parseCourseNotes, parseKeyValueLines, renameCourseInSettings, setCourseAlias, setCourseHidden, vaultCourseName, visibleCourses, withCourseNotesAt } from "../src/settings";
import { parseWeeklySchedule } from "../src/core/schedule";
import { extraVocabulary } from "../src/core/vocab";

describe("one-sentence summaries in the course note", () => {
	it("takes the In one sentence section, else the first key point or overview sentence", () => {
		expect(oneLineSummary("### In one sentence\nClustering, density estimation and PCA as ways to find structure without labels.\n\n### Key points\n- k-means [12:03]")).toBe(
			"Clustering, density estimation and PCA as ways to find structure without labels.",
		);
		expect(oneLineSummary("### Key points\n- **Unsupervised learning** finds patterns in [[Unlabeled data|unlabeled data]] [03:15]\n- second")).toBe("Unsupervised learning finds patterns in unlabeled data");
		expect(oneLineSummary("### Overview\nWe planned the robot. Budget is open.\n\n### Discussion\n- x")).toBe("We planned the robot.");
		expect(oneLineSummary("_No summary yet._")).toBeNull();
	});

	it("writes the sentence after the day's link and replaces an older one", () => {
		const link = "[[Courses/ML/2026-08-24|2026-08-24 lecture]]";
		let md = addLectureLink("", "2026-08-24", link);
		md = addLectureLink(md, "2026-08-26", "[[Courses/ML/2026-08-26|2026-08-26 lecture]]");
		md = setLectureLinkSummary(md, link, "Course logistics and what machine learning is.");
		expect(md).toContain(`- ${link} — Course logistics and what machine learning is.`);
		md = setLectureLinkSummary(md, link, "Updated.");
		expect(md).toContain(`- ${link} — Updated.`);
		expect(md).not.toContain("Course logistics");
		expect(md).toContain("- [[Courses/ML/2026-08-26|2026-08-26 lecture]]\n");
		expect(addLectureLink(md, "2026-08-24", link)).toBe(md);
	});
});

describe("meetings", () => {
	it("renders a meeting note with the meeting tag and no Slides section", () => {
		const md = renderLectureNote({ course: "Robotics Club", date: "2026-11-06", kind: "meeting" });
		expect(md).toContain("  - meeting");
		expect(md).not.toContain("  - lecture");
		expect(md).not.toContain("## Slides");
		expect(md).toContain("## Summary");
		expect(md).toContain("## Transcript");
		expect(isLectureNote(md)).toBe(true);
		expect(renderLectureNote({ course: "c", date: "2026-11-06" })).toContain("## Slides");
	});

	it("lists meetings under a Meetings heading in the series note", () => {
		const md = addLectureLink("", "2026-11-06", "[[Meetings/Club/2026-11-06|2026-11-06 meeting]]", "## Meetings");
		expect(md).toContain("## Meetings");
		expect(md).not.toContain("## Lectures");
		expect(md).toContain("### 2026-11-06");
	});

	it("uses the meeting prompt with an Action items checklist", () => {
		const msgs = buildSummaryMessages({ course: "Robotics Club", date: "2026-11-06", transcript: "t", kind: "meeting" }, 8192);
		expect(msgs[0]?.content).toContain("### Action items");
		expect(msgs[0]?.content).toContain("### Decisions");
		expect(msgs[0]?.content).not.toContain("### Questions to review");
		expect(msgs[1]?.content).toContain("Meeting: Robotics Club");
		const lecture = buildSummaryMessages({ course: "CS101", date: "d", transcript: "t" }, 8192);
		expect(lecture[0]?.content).toContain("### Questions to review");
		expect(lecture[0]?.content).not.toContain("### Action items");
	});

	it("pulls action items out of a meeting summary as todos", () => {
		const summary = "### Overview\nWe met.\n\n### Decisions\n- Use Rust\n\n### Action items\n- [ ] **Sam** — order parts (Friday)\n- [ ] book the room\n\n### Open questions\n- budget?";
		expect(extractTodos(sectionBody(summary, "Action items") ?? "").todos).toEqual(["- [ ] **Sam** — order parts (Friday)", "- [ ] book the room"]);
	});

	it("keeps a case-insensitive meeting list", () => {
		const s = { ...DEFAULT_SETTINGS };
		expect(addMeeting(s, " Robotics Club ")).toBe(true);
		expect(addMeeting(s, "robotics club")).toBe(false);
		expect(addMeeting(s, "1:1 with Sam")).toBe(true);
		expect(meetingList(s)).toEqual(["Robotics Club", "1:1 with Sam"]);
	});
});

describe("paths and formatting", () => {
	it("sanitizes names and builds paths", () => {
		expect(safeFileName('CS 101: Intro/Advanced? "Yes" [x] #1')).toBe("CS 101- Intro-Advanced- -Yes- -x- -1");
		expect(lectureNotePath("/Courses/", "CS101", "2026-11-05")).toBe("Courses/CS101/2026-11-05.md");
		expect(courseNotePath("Courses", "Math: 2")).toBe("Courses/Math- 2/Math- 2.md");
		expect(legacyCourseNotePath("Courses", "Math: 2")).toBe("Courses/Math- 2.md");
		expect(dateHeading("## {{date}}", "2026-11-05")).toBe("## 2026-11-05");
		expect(dateHeading("## Lecture", "2026-11-05")).toBe("## Lecture 2026-11-05");
	});

	it("retargets links to a moved or renamed note", () => {
		const md = "See [[School/ASE]] and [[School/ASE|the course]], ![[School/ASE#TODO]], [[ASE]], [[School/ASE-old]] and [[ASE.md]].";
		expect(retargetLinks(md, "School/ASE", "School/ASE/ASE")).toBe(
			"See [[School/ASE/ASE]] and [[School/ASE/ASE|the course]], ![[School/ASE/ASE#TODO]], [[ASE]], [[School/ASE-old]] and [[ASE.md]].",
		);
		const renamed = retargetLinks("[[School/ASE/2026-08-24|Mon]] [[ASE]] [[ASE|x]]", "School/ASE/ASE", "School/Advanced Software Engineering/Advanced Software Engineering");
		expect(renamed).toBe("[[School/ASE/2026-08-24|Mon]] [[Advanced Software Engineering]] [[Advanced Software Engineering|x]]");
		expect(retargetLinks("[[School/ASE/2026-08-24|Mon]]", "School/ASE/2026-08-24", "School/Advanced Software Engineering/2026-08-24")).toBe(
			"[[School/Advanced Software Engineering/2026-08-24|Mon]]",
		);
	});

	it("plans repairs only for broken links inside a course folder whose target exists there", () => {
		const old = "School/Fall 2026 ALGORITHMS (CSCI-406-A, CSCI-598F-A, ORWE-506-A)";
		const files = new Set([
			"School/Algorithms/Algorithms.md",
			"School/Algorithms/2026-08-25.md",
			"School/Advanced Software Engineering/2026-08-24.md",
			"School/Machine Learning/2026-08-25.md",
			"Daily Notes/2026-08-24.md",
		]);
		const plans = planCourseLinkRepairs(
			[
				{ path: "School/Algorithms/Algorithms.md", unresolved: [`${old}/2026-08-25`, `${old}/2026-12-01`, "Willett Lab"] },
				{ path: "School/Advanced Software Engineering/2026-08-24.md", unresolved: ["School/Lectures - CSCI 370/2026-08-24"] },
				// Outside a course folder: left alone (the date exists in more than one course).
				{ path: "Daily Notes/2026-08-24.md", unresolved: ["School/Lectures - CSCI 370/2026-08-24"] },
				// Not under the course root, and a deeper path: left alone.
				{ path: "School/Machine Learning/2026-08-25.md", unresolved: ["Work/Old/2026-08-25", "School/A/B/2026-08-25"] },
			],
			["School", "Meetings"],
			files,
		);
		expect(plans).toEqual([
			{ path: "School/Algorithms/Algorithms.md", swaps: [[`${old}/2026-08-25`, "School/Algorithms/2026-08-25"]] },
			{ path: "School/Advanced Software Engineering/2026-08-24.md", swaps: [["School/Lectures - CSCI 370/2026-08-24", "School/Advanced Software Engineering/2026-08-24"]] },
		]);
		const fixed = retargetLinks(`- [[${old}/2026-08-25|2026-08-25 lecture]] — Dynamic programming.`, `${old}/2026-08-25`, "School/Algorithms/2026-08-25");
		expect(fixed).toBe("- [[School/Algorithms/2026-08-25|2026-08-25 lecture]] — Dynamic programming.");
	});

	it("retargets markdown links by vault path, encoded or not", () => {
		const md = "[c](Courses/Bio.md) [h](Courses/Bio.md#TODO) [a](<Courses/Bio.md>) [n](Courses/Bio) [x](Courses/Biology.md) [e](https://x.org/Courses/Bio.md)";
		expect(retargetLinks(md, "Courses/Bio", "Courses/Bio/Bio")).toBe(
			"[c](Courses/Bio/Bio.md) [h](Courses/Bio/Bio.md#TODO) [a](<Courses/Bio/Bio.md>) [n](Courses/Bio/Bio) [x](Courses/Biology.md) [e](https://x.org/Courses/Bio.md)",
		);
		expect(retargetLinks("[l](Courses/ML%20Old/2026-10-01.md)", "Courses/ML Old/2026-10-01", "Courses/Machine Learning/2026-10-01")).toBe(
			"[l](Courses/Machine%20Learning/2026-10-01.md)",
		);
	});

	it("renames a course in the settings that name it", () => {
		const s = {
			...DEFAULT_SETTINGS,
			courseAliases: "123 = ADVANCED SOFTWARE ENGINEERING\n456 = Bioinformatics",
			meetings: "Robotics Club",
			manualCourses: "advanced software engineering\nHASS 465",
			courseNotes: "ADVANCED SOFTWARE ENGINEERING = Notes/ase.md",
		};
		expect(renameCourseInSettings(s, "Advanced Software Engineering", "Advanced Software Engineering (ASE)")).toBe(true);
		expect(s.courseAliases).toBe("123 = Advanced Software Engineering (ASE)\n456 = Bioinformatics");
		expect(s.manualCourses).toBe("Advanced Software Engineering (ASE)\nHASS 465");
		expect(s.courseNotes).toBe("Advanced Software Engineering (ASE) = Notes/ase.md");
		expect(s.meetings).toBe("Robotics Club");
		expect(renameCourseInSettings(s, "Nope", "Other")).toBe(false);
	});

	it("renames a course in the class schedule and the extra vocabulary, and leaves every other line as it is", () => {
		const s = {
			...DEFAULT_SETTINGS,
			classSchedule: "# Bio = the old times\nBIO = Mon Wed 10:00-10:50\n  bio=TTh 2pm-3:15pm\nBio Lab = Fri 10:00-12:00\nBio = lunes 10:00\nE = mc2 = Tue 9:00-9:50\n",
			vocabularyExtra: "Bio = Krebs, E = mc2\nBio, TA Priya\nChem = Bio, mol\nbio lab = pipette",
		};
		renameCourseInSettings(s, " bio ", "Biology 2");
		expect(s.classSchedule).toBe("# Bio = the old times\nBiology 2 = Mon Wed 10:00-10:50\nBiology 2 = TTh 2pm-3:15pm\nBio Lab = Fri 10:00-12:00\nBiology 2 = lunes 10:00\nE = mc2 = Tue 9:00-9:50\n");
		expect(s.vocabularyExtra).toBe("Biology 2 = Krebs, E = mc2\nBio, TA Priya\nChem = Bio, mol\nbio lab = pipette");
		// What reads them finds the course under its new name, and nothing under the old one.
		expect(parseWeeklySchedule(s.classSchedule).classes.map((c) => c.course)).toEqual(["Biology 2", "Biology 2", "Bio Lab", "E = mc2"]);
		expect(extraVocabulary(s.vocabularyExtra, "Biology 2")).toEqual(["Krebs", "E = mc2", "Bio", "TA Priya"]);
		expect(extraVocabulary(s.vocabularyExtra, "Bio")).toEqual(["Bio", "TA Priya"]);
		// The schedule's course ends at the last "=", so one with a "=" in its name is found, too.
		renameCourseInSettings(s, "E = mc2", "Physics");
		expect(parseWeeklySchedule(s.classSchedule).classes.at(-1)).toMatchObject({ course: "Physics", days: [2], start: 540, end: 590 });
	});

	it("lists every course the settings name, and a rename finds each of them", () => {
		const s = {
			...DEFAULT_SETTINGS,
			courseAliases: "# 1 = Old\n5 = A: 1",
			manualCourses: "B: 2\n\n",
			meetings: " C: 3 ",
			courseNotes: "D: 4 = Notes/a=b.md\n# X = Notes/x.md",
			vocabularyExtra: "E: 5 = E = mc2\nfor every course\n# Y = z",
			classSchedule: "F = 6 = Mon 10:00-11:00\nG: 7 = Mon\n# Z = Tue 9:00-10:00\n = Wed 9:00-10:00",
		};
		const coursesIn = (settings: typeof s): string[] => Object.values(courseListsInSettings(settings)).flat();
		const names = coursesIn(s);
		expect(names).toEqual(["A: 1", "C: 3", "B: 2", "D: 4", "E: 5", "F = 6", "G: 7"]);
		names.forEach((name, n) => renameCourseInSettings(s, name, `New ${n}`));
		expect(coursesIn(s)).toEqual(names.map((_, n) => `New ${n}`));
		expect(coursesIn(DEFAULT_SETTINGS)).toEqual([]);
	});

	it("renames a course with two old names; lines that are the same then are kept once, all others stay as they are", () => {
		const s = {
			...DEFAULT_SETTINGS,
			courseAliases: "5 = A: 1\n6 = a- 1",
			manualCourses: "Bio\nA- 1\n\nBio\nA: 1",
			classSchedule: "A: 1 = Mon 10:00-11:00\nA- 1 = Mon 10:00-11:00\nA- 1 = Tue 10:00-11:00",
		};
		expect(renameCourseInSettings(s, ["A: 1", "A- 1"], "New")).toBe(true);
		expect(s).toMatchObject({ courseAliases: "5 = New\n6 = New", manualCourses: "Bio\nNew\n\nBio", classSchedule: "New = Mon 10:00-11:00\nNew = Tue 10:00-11:00" });
		// Also when the new name is one of the old ones.
		const back = { ...DEFAULT_SETTINGS, manualCourses: "A: 1\nA- 1" };
		renameCourseInSettings(back, ["A: 1", "A- 1"], "A- 1");
		expect(back.manualCourses).toBe("A- 1");
	});

	it("takes neither a line for all courses nor a comment nor a course of the same folder for the renamed course", () => {
		// "Intro to C" and "Intro to C#" are one folder, but two courses with their own times and words.
		const s = {
			...DEFAULT_SETTINGS,
			classSchedule: "Intro to C = Mon 10:00-11:00\nIntro to C# = Tue 10:00-11:00\n = Wed 9:00-10:00",
			vocabularyExtra: "Intro to C = malloc\nIntro to C# = LINQ\nIntro to C#s\n = Turing",
		};
		renameCourseInSettings(s, "Intro to C#", "C Sharp");
		expect(s.classSchedule).toBe("Intro to C = Mon 10:00-11:00\nC Sharp = Tue 10:00-11:00\n = Wed 9:00-10:00");
		expect(s.vocabularyExtra).toBe("Intro to C = malloc\nC Sharp = LINQ\nIntro to C#s\n = Turing");
		// The name of a course can begin with "#"; in these settings such a line is a comment and stays one.
		const comments = { ...DEFAULT_SETTINGS, classSchedule: "#Bio = Mon 10:00-11:00", vocabularyExtra: "#Bio = Krebs" };
		renameCourseInSettings(comments, "#Bio", "Biology");
		expect(comments).toMatchObject({ classSchedule: "#Bio = Mon 10:00-11:00", vocabularyExtra: "#Bio = Krebs" });
	});

	it("a new name with a \"=\" does not give a course's extra words to another one", () => {
		const s = { ...DEFAULT_SETTINGS, classSchedule: "Physics = Mon 10:00-11:00", vocabularyExtra: "Physics = Lorentz\nE = Euler" };
		renameCourseInSettings(s, "Physics", "E = mc2");
		expect(parseWeeklySchedule(s.classSchedule).classes[0]?.course).toBe("E = mc2");
		expect(extraVocabulary(s.vocabularyExtra, "E")).toEqual(["Euler"]);
		expect(extraVocabulary(s.vocabularyExtra, "Chem")).toEqual([]);
	});

	it("timestamps and dates", () => {
		expect(formatTimestamp(0)).toBe("0:00");
		expect(formatTimestamp(754.9)).toBe("12:34");
		expect(formatTimestamp(3661)).toBe("1:01:01");
		expect(toISODate(new Date(2026, 10, 5, 23, 59))).toBe("2026-11-05");
		expect(startOfDay("2026-11-05").getHours()).toBe(0);
		expect(toISODate(startOfDay("2026-11-05"))).toBe("2026-11-05");
	});
});

describe("transcript and slides markdown", () => {
	it("groups segments into timestamped paragraphs at pauses", () => {
		const md = transcriptToMarkdown([
			{ start: 0, end: 2, text: "Hello," },
			{ start: 2.1, end: 4, text: "welcome." },
			{ start: 9, end: 12, text: "New topic." },
		]);
		expect(md).toBe("**[0:00]** Hello, welcome.\n\n**[0:09]** New topic.");
	});

	it("renders embeds, links and folded slide text", () => {
		const md = slidesToMarkdown([{ vaultPath: "Courses/CS101/attachments/Week 3.pdf", title: "Week 3", text: "--- Page 1 ---\nIntro", source: "Canvas · Module 4" }]);
		expect(md).toBe("![[Week 3.pdf]]\n[[Week 3.pdf|Week 3]] — Canvas · Module 4\n\n> [!note]- Slide text: Week 3\n> --- Page 1 ---\n> Intro");
	});

	it("renders a full lecture note skeleton", () => {
		const md = renderLectureNote({ course: "CS101", date: "2026-11-05", audioPath: "a/b/rec.webm" });
		expect(md.startsWith('---\ncourse: "CS101"\ndate: 2026-11-05\ntags:\n  - lecture\naudio: "[[rec.webm]]"\n---\n\n## Slides\n\n_No slides yet._\n\n## Summary')).toBe(true);
		expect(md).not.toContain("\n# ");
		expect(sectionBody(md, "Transcript")).toBe("_No transcript yet._");
		expect(sectionBody(md, "My notes")).toBe("");
	});
});

describe("sections", () => {
	const note = ["# Title", "", "## Slides", "", "old slide", "", "## Transcript", "", "```", "## not a heading", "```", "words", "", "### Sub", "", "deep", "", "## My notes", "", "mine"].join("\n");

	it("finds sections, skipping fences and including sub-sections", () => {
		const lines = note.split("\n");
		expect(findSection(lines, "slides")).toEqual({ headingLine: 2, level: 2, bodyStart: 3, bodyEnd: 6 });
		expect(findSection(lines, "## Transcript")?.bodyEnd).toBe(17);
		expect(findSection(lines, "Nope")).toBeNull();
		expect(sectionBody(note, "Transcript")).toBe("```\n## not a heading\n```\nwords\n\n### Sub\n\ndeep");
	});

	it("appends, replaces placeholders and creates missing sections", () => {
		const appended = upsertSection(note, "Slides", "new slide");
		expect(sectionBody(appended, "Slides")).toBe("old slide\n\nnew slide");
		expect(sectionBody(appended, "My notes")).toBe("mine");
		const replaced = upsertSection(note, "Transcript", "fresh", "replace");
		expect(sectionBody(replaced, "Transcript")).toBe("fresh");
		expect(replaced).toContain("## My notes\n\nmine");
		const created = upsertSection("# T\n\ntext\n", "Summary", "sum");
		expect(created).toBe("# T\n\ntext\n\n## Summary\n\nsum\n");
		const placeholder = upsertSection("## Slides\n\n_No slides yet._\n", "Slides", "![[a.pdf]]");
		expect(sectionBody(placeholder, "Slides")).toBe("![[a.pdf]]");
		expect(upsertSection("", "A", "b")).toBe("## A\n\nb\n");
	});

	it("upserts nested sections under a date heading", () => {
		let md = "# CS101\n";
		md = upsertNestedSection(md, "## 2026-11-04", "Transcript", "yesterday", "replace");
		md = upsertNestedSection(md, "## 2026-11-05", "Transcript", "today", "replace");
		md = upsertNestedSection(md, "## 2026-11-05", "Transcript", "more", "append");
		md = upsertNestedSection(md, "## 2026-11-05", "Slides", "![[x.pdf]]");
		expect(nestedSectionBody(md, "## 2026-11-04", "Transcript")).toBe("yesterday");
		expect(nestedSectionBody(md, "## 2026-11-05", "Transcript")).toBe("today\n\nmore");
		expect(nestedSectionBody(md, "## 2026-11-05", "Slides")).toBe("![[x.pdf]]");
		expect(md).toContain("### Transcript");
		expect(md.indexOf("## 2026-11-04")).toBeLessThan(md.indexOf("## 2026-11-05"));
		expect(nestedSectionBody(md, "## 2026-11-06", "Transcript")).toBeNull();
	});
});

describe("import helpers", () => {
	it("detects dates in file names and text", () => {
		expect(detectDate("2026-11-05")).toBe("2026-11-05");
		expect(detectDate("Lecture notes 2026_11_05 bio")).toBe("2026-11-05");
		expect(detectDate("20261105 algorithms")).toBe("2026-11-05");
		expect(detectDate("11-05-2026 class")).toBe("2026-11-05");
		expect(detectDate("11/5/26")).toBe("2026-11-05");
		expect(detectDate("Nov 5 2026")).toBe("2026-11-05");
		expect(detectDate("November 5th, 2026")).toBe("2026-11-05");
		expect(detectDate("5 Nov 2026")).toBe("2026-11-05");
		expect(detectDate("Oct 14", new Date(2026, 9, 1))).toBe("2026-10-14");
		// Notes are of days gone by: in January, last autumn's.
		expect(detectDate("Oct 14", new Date(2026, 0, 1))).toBe("2025-10-14");
		expect(detectDate("10月14日", new Date(2026, 0, 1))).toBe("2025-10-14");
		expect(detectDate("Jan 14", new Date(2026, 0, 1))).toBe("2026-01-14");
		expect(detectDate("2026-9-5 Intro")).toBe("2026-09-05");
		expect(detectDate("2026.9.12")).toBe("2026-09-12");
		expect(detectDate("Sorting algorithms")).toBeNull();
		expect(detectDate("CSCI578 week 3")).toBeNull();
	});

	it("recognises lecture notes and strips frontmatter", () => {
		expect(isLectureNote(renderLectureNote({ course: "c", date: "2026-11-05" }))).toBe(true);
		expect(isLectureNote("---\ntags:\n  - lecture\n---\nx")).toBe(true);
		expect(isLectureNote("# Just notes\n\n- a\n- b")).toBe(false);
		expect(stripFrontmatter("---\na: 1\n---\nbody\n")).toBe("body\n");
		expect(stripFrontmatter("no frontmatter")).toBe("no frontmatter");
		const md = renderLectureNote({ course: "c", date: "2026-11-05", myNotes: "- my bullet" });
		expect(sectionBody(md, "My notes")).toBe("- my bullet");
	});
});

describe("course index", () => {
	it("adds links under ## Lectures / ### date, once", () => {
		let md = addLectureLink("", "2026-08-24", "[[Courses/X/2026-08-24|2026-08-24 lecture]]");
		md = addLectureLink(md, "2026-08-26", "[[Courses/X/2026-08-26|2026-08-26 lecture]]");
		md = addLectureLink(md, "2026-08-26", "[[Courses/X/2026-08-26|2026-08-26 lecture]]");
		expect(md).toBe("## Lectures\n\n### 2026-08-24\n\n- [[Courses/X/2026-08-24|2026-08-24 lecture]]\n\n### 2026-08-26\n\n- [[Courses/X/2026-08-26|2026-08-26 lecture]]\n");
	});

	it("migrates the old per-date layout but keeps date sections with other content", () => {
		const old = "## 2026-08-26\n### Lectures\n\n- [[Courses/X/2026-08-26|2026-08-26 lecture]]\n\n## 2026-08-24\n### Lectures\n\n- [[Courses/X/2026-08-24|2026-08-24 lecture]]\n\n## 2026-09-01\n### Lectures\n\n- [[Courses/X/2026-09-01|2026-09-01 lecture]]\n\nMy own remark about this day.\n";
		const md = migrateCourseIndex(old);
		expect(md).toBe("## 2026-09-01\n### Lectures\n\n- [[Courses/X/2026-09-01|2026-09-01 lecture]]\n\nMy own remark about this day.\n\n## Lectures\n\n### 2026-08-24\n\n- [[Courses/X/2026-08-24|2026-08-24 lecture]]\n\n### 2026-08-26\n\n- [[Courses/X/2026-08-26|2026-08-26 lecture]]\n");
		expect(migrateCourseIndex(md)).toBe(md);
		expect(migrateCourseIndex("")).toBe("");
	});
});

describe("summaries", () => {
	it("fits transcript and slides to the context window", () => {
		const long = "x".repeat(100_000);
		const fitted = fitToContext({ course: "c", date: "d", transcript: long, slideText: long }, 8192);
		expect(fitted.truncated).toBe(true);
		expect(fitted.transcript.length + fitted.slideText.length).toBeLessThan(8192 * 3.2);
		expect(fitted.transcript.endsWith("(… transcript truncated here)")).toBe(true);
		const small = fitToContext({ course: "c", date: "d", transcript: "short" }, 8192);
		expect(small).toEqual({ transcript: "short", slideText: "", truncated: false });
	});

	it("builds system + user messages", () => {
		const msgs = buildSummaryMessages({ course: "CS101", date: "2026-11-05", transcript: "t", slideText: "s", extraInstructions: "German" }, 32768);
		expect(msgs[0]?.role).toBe("system");
		expect(msgs[1]?.content).toBe("Course: CS101\nDate: 2026-11-05\n\n## Slide text\n\ns\n\n## Transcript\n\nt\n\n## Additional instructions from the student\n\nGerman");
		expect(stripThinkTags("<think>hmm</think>\n### Key points")).toBe("### Key points");
	});

	it("adapts the prompt to notes instead of a transcript", () => {
		const notes = buildSummaryMessages({ course: "c", date: "d", transcript: "- terse bullet", source: "notes" }, 8192);
		expect(notes[0]?.content).toContain("notes a student typed");
		expect(notes[0]?.content).not.toContain("[mm:ss]");
		expect(notes[1]?.content).toContain("## Student's notes");
		const transcript = buildSummaryMessages({ course: "c", date: "d", transcript: "t" }, 8192);
		expect(transcript[0]?.content).toContain("[mm:ss]");
		expect(transcript[1]?.content).toContain("## Transcript");
	});

	const page = (n: number, text: string): string => `--- Page ${n} ---\n${text}`;
	const deck = [
		page(1, "NP completeness. Reporting to the boss."),
		page(2, "Polynomial versus exponential time. Table of running times."),
		page(3, "Clause gadget: three vertices per clause connected in a triangle; two per triangle in the cover."),
		page(4, "Satisfiability. Clauses and literals. Truth assignment."),
		page(5, "Input encodings: adjacency matrices, edge lists."),
	].join("\n");
	const speech = "**[0:00]** For each clause we create three new vertices, one per literal, connected in a triangle. At least two vertices per triangle must be in the cover.";

	it("measures speech from the paragraph markers and decides when a transcript is too short", () => {
		expect(transcriptLength("![[rec.webm]]\n\n_Nothing was transcribed._")).toEqual({ seconds: 0, chars: 0 });
		const twenty = transcriptLength(speech);
		expect(twenty.chars).toBe(speech.length - "**[0:00]** ".length);
		expect(twenty.seconds).toBeLessThan(MIN_TRANSCRIPT_SEC);
		expect(tooShortToSummarize(speech)).toBe(`Transcript too short to summarize (${Math.round(twenty.seconds)} s); slides alone would be summarized instead.`);
		// Long enough in seconds but not in characters, and the other way round, are both too short.
		expect(tooShortToSummarize("**[0:00]** a\n\n**[1:00]** b")).toMatch(/^Transcript too short to summarize \(60 s\)/);
		expect(tooShortToSummarize(`**[0:00]** ${"word ".repeat(80)}`)).toMatch(/too short/);
		expect(MIN_TRANSCRIPT_CHARS).toBe(300);
		const long = Array.from({ length: 6 }, (_, i) => `**[${i}:00]** ${"spoken words here ".repeat(5)}`).join("\n\n");
		expect(tooShortToSummarize(long)).toBeNull();
	});

	it("caps slide text at max(3000, 3 × transcript), keeping the overlapping slides in document order", () => {
		expect(SLIDE_TEXT_FLOOR_CHARS).toBe(3000);
		expect(SLIDE_TEXT_RATIO).toBe(3);
		expect(capSlideText(deck, speech, 10_000)).toBe(deck);
		const capped = capSlideText(deck, speech, 200);
		expect(capped).toContain("--- Page 3 ---");
		expect(capped).not.toContain("--- Page 5 ---");
		expect(capped).toMatch(/slides without overlap with the transcript left out\)$/);
		// Whatever survives stays in deck order.
		const kept = [...capped.matchAll(/--- Page (\d) ---/g)].map((m) => Number(m[1]));
		expect(kept).toEqual([...kept].sort((a, b) => a - b));
		expect(kept).toContain(3);
		// No markers: paragraphs are the unit, and with nothing to match the first ones are kept.
		expect(capSlideText("alpha\n\nbeta\n\ngamma", "", 11)).toBe("alpha\nbeta\n(… 1 slides without overlap with the transcript left out)");
	});

	it("applies the cap in fitToContext for transcripts, not for the student's notes", () => {
		const bigDeck = Array.from({ length: 60 }, (_, i) => page(i + 1, `Slide ${i + 1} about ${i === 10 ? "triangle vertices in the cover" : "something else entirely"} ${"filler ".repeat(20)}`)).join("\n");
		expect(bigDeck.length).toBeGreaterThan(SLIDE_TEXT_FLOOR_CHARS);
		const fitted = fitToContext({ course: "c", date: "d", transcript: speech, slideText: bigDeck }, 32768);
		expect(fitted.truncated).toBe(true);
		expect(fitted.slideText.length).toBeLessThanOrEqual(Math.max(SLIDE_TEXT_FLOOR_CHARS, SLIDE_TEXT_RATIO * speech.length) + 80);
		expect(fitted.slideText).toContain("--- Page 11 ---");
		expect(fitted.transcript).toBe(speech);
		// A transcript three times longer than the deck: nothing is cut.
		const smallDeck = page(1, "triangle vertices");
		expect(fitToContext({ course: "c", date: "d", transcript: speech, slideText: smallDeck }, 32768)).toEqual({ transcript: speech, slideText: smallDeck, truncated: false });
		// Student notes keep the whole deck (the slides are the fuller source there).
		const notes = fitToContext({ course: "c", date: "d", transcript: "- terse", slideText: bigDeck, source: "notes" }, 32768);
		expect(notes.slideText.startsWith(page(1, "Slide 1"))).toBe(true);
		expect(notes.slideText).toContain("--- Page 60 ---");
	});

	it("demands exact timestamps on every claim, transcript-only content and sentence case", () => {
		for (const kind of ["lecture", "meeting"] as const) {
			const system = buildSummaryMessages({ course: "c", date: "d", transcript: "t", kind }, 8192)[0]?.content ?? "";
			expect(system).toMatch(/Every .* ends with the timestamp of the transcript paragraph it comes from, in the form \[mm:ss\], copied exactly/);
			expect(system).toContain("Never invent, round or interpolate a timestamp");
			expect(system).toContain("in sentence case");
			expect(system).toMatch(/include nothing that was not said in it|Include nothing that is not in the transcript/);
		}
		const lecture = buildSummaryMessages({ course: "c", date: "d", transcript: "t" }, 8192)[0]?.content ?? "";
		expect(lecture).toContain("do not summarize slides the lecturer did not discuss");
		expect(lecture).toContain("never cite slides");
		const notes = buildSummaryMessages({ course: "c", date: "d", transcript: "n", source: "notes" }, 8192)[0]?.content ?? "";
		expect(notes).toContain("in sentence case");
		expect(notes).toContain("Do not invent content that is not in the notes or the slides.");
		expect(notes).not.toContain("timestamp of the transcript");
	});
});

describe("settings helpers", () => {
	it("parses course note overrides", () => {
		expect(parseCourseNotes("# comment\n12345 = Courses/CS101\nLinear Algebra=Math/LA.md\nbad line\n")).toEqual([
			{ key: "12345", path: "Courses/CS101.md" },
			{ key: "linear algebra", path: "Math/LA.md" },
		]);
		const s = { ...DEFAULT_SETTINGS, courseNotes: "12345 = A.md\ncs101 = B.md" };
		expect(courseNoteOverride(s, { id: 12345, name: "X" })).toBe("A.md");
		expect(courseNoteOverride(s, { name: "Intro", courseCode: "CS101" })).toBe("B.md");
		expect(courseNoteOverride(s, { name: "Other" })).toBeUndefined();
	});

	it("gives the course notes the settings name their new places, and leaves every other line as it is", () => {
		const text = "# 1 = A.md\n  Bio=A\n\nChem = /B.md\nbad line\nLA = x=A.md\n= A.md\nArt = \n";
		expect(withCourseNotesAt(text, (path) => (path === "A.md" ? "New/A.md" : path))).toBe("# 1 = A.md\nBio = New/A.md\n\nChem = /B.md\nbad line\nLA = x=A.md\n= A.md\nArt = \n");
		expect(withCourseNotesAt(text, (path) => path)).toBe(text);
		expect(withCourseNotesAt("", () => "New.md")).toBe("");
	});

	it("maps Canvas courses to the names used in the vault", () => {
		const canvas = { id: 777, name: "Fall 2026 BIOINFORMATICS (CSCI-578-A, CSCI-478-A, BIOL-510-A)", courseCode: "CSCI-578-A" };
		const s = { ...DEFAULT_SETTINGS };
		expect(vaultCourseName(s, canvas)).toBe(canvas.name);
		expect(vaultCourseName(s, { id: 1, name: "No Code" })).toBe("No Code");
		expect(addCourseAlias(s, canvas, canvas.name)).toBe(false);
		expect(addCourseAlias(s, canvas, canvas.name.toLowerCase())).toBe(false);
		expect(addCourseAlias(s, canvas, "CSCI578")).toBe(true);
		expect(s.courseAliases).toBe("777 = CSCI578");
		expect(addCourseAlias(s, canvas, "Other")).toBe(false);
		expect(vaultCourseName(s, canvas)).toBe("CSCI578");
		// The course code is a real preference: notes typed as "CSCI-578-A" must keep filing there.
		const byCode = { ...DEFAULT_SETTINGS, courseAliases: "" };
		expect(addCourseAlias(byCode, canvas, "csci-578-a")).toBe(true);
		expect(vaultCourseName(byCode, canvas)).toBe("csci-578-a");
		expect(parseKeyValueLines("# c\nA = b\nbad\n = x\n")).toEqual([{ key: "a", value: "b" }]);
	});
});

describe("setCourseAlias", () => {
	it("adds, replaces and clears a course's alias without touching others", () => {
		const s = { ...DEFAULT_SETTINGS, courseAliases: "111 = Algo\n777 = Old" };
		const bio = { id: 777, name: "Fall 2026 BIOINFORMATICS", courseCode: "CSCI-578-A" };
		setCourseAlias(s, bio, "CSCI578");
		expect(s.courseAliases).toBe("111 = Algo\n777 = CSCI578");
		expect(vaultCourseName(s, bio)).toBe("CSCI578");
		setCourseAlias(s, bio, "");
		expect(s.courseAliases).toBe("111 = Algo");
		expect(vaultCourseName(s, bio)).toBe(bio.name);
		setCourseAlias(s, bio, "csci-578-a");
		expect(s.courseAliases).toBe("111 = Algo\n777 = csci-578-a");
		setCourseAlias(s, bio, "fall 2026 bioinformatics");
		expect(s.courseAliases).toBe("111 = Algo");
	});
});

describe("hidden courses", () => {
	it("hides and shows courses by Canvas id and filters a course list", () => {
		const s = { ...DEFAULT_SETTINGS, hiddenCourses: "" };
		const courses = [
			{ id: 1, name: "Intro CS", courseCode: "CS101" },
			{ id: 2, name: "Department shell", courseCode: "DEPT" },
		];
		expect(setCourseHidden(s, 2, true)).toBe(true);
		expect(setCourseHidden(s, 2, true)).toBe(false);
		expect([...hiddenCourseIds(s)]).toEqual([2]);
		expect(visibleCourses(s, courses).map((c) => c.id)).toEqual([1]);
		expect(setCourseHidden(s, 1, true)).toBe(true);
		expect(s.hiddenCourses).toBe("1\n2");
		expect(setCourseHidden(s, 2, false)).toBe(true);
		expect(visibleCourses(s, courses).map((c) => c.id)).toEqual([2]);
		expect(hiddenCourseIds({ ...s, hiddenCourses: " 7 \nabc\n\n8" }).size).toBe(2);
	});
});

describe("replaceAttachmentRefs", () => {
	it("repoints embeds, links and aliased links by file name", () => {
		const md = "![[Deck.pptx]]\n[[Deck.pptx|Deck]] — Canvas\n[[Courses/X/attachments/Deck.pptx]]\n![[Other.pptx]]";
		expect(replaceAttachmentRefs(md, "Deck.pptx", "Deck.pdf")).toBe("![[Deck.pdf]]\n[[Deck.pdf|Deck]] — Canvas\n[[Deck.pdf]]\n![[Other.pptx]]");
	});

	it("skips code: fenced blocks (``` and ~~~) and inline code, but not after a fence that never closes", () => {
		const md = ["![[a.webm]]", "```", "![[a.webm]]", "```", "~~~~md", "[[a.webm]]", "```", "~~~~", "`[[a.webm]]` and ``x ` [[a.webm]]``", "```js", "[[a.webm]]"].join("\n");
		const want = ["![[b.webm]]", "```", "![[a.webm]]", "```", "~~~~md", "[[a.webm]]", "```", "~~~~", "`[[a.webm]]` and ``x ` [[a.webm]]``", "```js", "[[b.webm]]"].join("\n");
		expect(replaceAttachmentRefs(md, "a.webm", "b.webm")).toBe(want);
		expect(refersToAttachment("```\n![[a.webm]]\n```\nand `![[a.webm]]`", "a.webm")).toBe(false);
		// A lone backtick is no code span, and a code span ends with its paragraph.
		expect(replaceAttachmentRefs("it`s ![[a.webm]]", "a.webm", "b.webm")).toBe("it`s ![[b.webm]]");
		expect(replaceAttachmentRefs("`x\n\n![[a.webm]] `", "a.webm", "b.webm")).toBe("`x\n\n![[b.webm]] `");
		expect(codeRanges("a `b` c")).toEqual([[2, 5]]);
	});

	it("knows a fence that opens on a list item, so the embeds after its block are still renamed", () => {
		const bullet = "- example:\n- ```js\n  ![[a.webm]]\n  ```\n\n## Lecture\n![[a.webm]]\n";
		expect(replaceAttachmentRefs(bullet, "a.webm", "b.webm")).toBe("- example:\n- ```js\n  ![[a.webm]]\n  ```\n\n## Lecture\n![[b.webm]]\n");
		expect(replaceAttachmentRefs("1. ```py\n   x\n   ```\n\n![[a.webm]]", "a.webm", "b.webm")).toBe("1. ```py\n   x\n   ```\n\n![[b.webm]]");
		expect(replaceAttachmentRefs("> - ```\n> ![[a.webm]]\n> ```\n![[a.webm]]", "a.webm", "b.webm")).toBe("> - ```\n> ![[a.webm]]\n> ```\n![[b.webm]]");
		// Windows line endings do not hide a fence either.
		expect(replaceAttachmentRefs("```\r\n![[a.webm]]\r\n```\r\n![[a.webm]]", "a.webm", "b.webm")).toBe("```\r\n![[a.webm]]\r\n```\r\n![[b.webm]]");
	});

	it("matches the name without regard to case, with a subpath, a table-escaped label, and as a markdown link, keeping the rest as written", () => {
		const md = ["![[deck.PPTX]]", "[[Deck.pptx#page=3|p. 3]]", "| [[Deck.pptx\\|Deck]] |", "![](Deck.pptx)", '[slides](attachments/Deck.pptx#page=2 "t")', "![x](<Deck.pptx>)", "[web](https://x.org/Deck.pptx)"].join("\n");
		const want = ["![[Deck.pdf]]", "[[Deck.pdf#page=3|p. 3]]", "| [[Deck.pdf\\|Deck]] |", "![](Deck.pdf)", '[slides](Deck.pdf#page=2 "t")', "![x](<Deck.pdf>)", "[web](https://x.org/Deck.pptx)"].join("\n");
		expect(replaceAttachmentRefs(md, "Deck.pptx", "Deck.pdf")).toBe(want);
		expect(replaceAttachmentRefs("![](My%20Deck%20(1).pptx) [](<My Deck (1).pptx>)", "my deck (1).pptx", "Our Deck (1).pdf")).toBe("![](Our%20Deck%20%281%29.pdf) [](<Our Deck (1).pdf>)");
		for (const ref of ["[[deck.pptx]]", "[[Deck.pptx#x]]", "[[Deck.pptx\\|x]]", "![](Deck.pptx)", "[a](<Deck.pptx>)"]) expect(refersToAttachment(ref, "Deck.pptx")).toBe(true);
		expect(refersToAttachment("[[Deck.pptx.md]] ![](https://x.org/Deck.pptx)", "Deck.pptx")).toBe(false);
	});

	it("leaves a reference that still finds a file alone, in any form", () => {
		const keep = (linkpath: string) => linkpath.startsWith("Archive/");
		expect(replaceAttachmentRefs("[[Archive/deck.pptx#p]] ![](Archive/Deck.pptx) [[Deck.pptx]]", "Deck.pptx", "Deck.pdf", keep)).toBe("[[Archive/deck.pptx#p]] ![](Archive/Deck.pptx) [[Deck.pdf]]");
	});

	it("renames several files in one pass, never renaming a new name again", () => {
		const renames = [
			{ oldName: "Calc 01.webm", newName: "Calc II 01.webm" },
			{ oldName: "Calc II 01.webm", newName: "Calc II II 01.webm" },
		];
		expect(renameAttachmentRefs("[[Calc 01.webm]] ![[Calc II 01.webm]] ![](Calc%2001.webm)", renames)).toBe("[[Calc II 01.webm]] ![[Calc II II 01.webm]] ![](Calc%20II%2001.webm)");
		const swapped = [
			{ oldName: "b.webm", newName: "c.webm" },
			{ oldName: "a.webm", newName: "b.webm" },
		];
		expect(renameAttachmentRefs("[[b.webm]] [[a.webm]]", swapped)).toBe("[[c.webm]] [[b.webm]]");
	});
});

describe("todos", () => {
	const notes = "Course Goals:\n\n* Practice agile\n* Bookclub reflection 🛫 2026-08-26 📅 2026-08-30 ✅ 2026-08-27\n* Elevator Pitch Slide 🛫 2026-08-26 📅 2026-09-02\n- [ ] read chapter 3\n- [x] set up Trello\n\nMore prose.";

	it("extracts checkbox and Tasks-plugin lines, normalised, and keeps the rest", () => {
		const { remaining, todos } = extractTodos(notes);
		expect(todos).toEqual([
			"- [x] Bookclub reflection 🛫 2026-08-26 📅 2026-08-30 ✅ 2026-08-27",
			"- [ ] Elevator Pitch Slide 🛫 2026-08-26 📅 2026-09-02",
			"- [ ] read chapter 3",
			"- [x] set up Trello",
		]);
		expect(remaining).toBe("Course Goals:\n\n* Practice agile\n\nMore prose.");
		expect(extractTodos("no tasks here").todos).toEqual([]);
	});

	it("appends to the course TODO section without duplicates and ensures the section exists", () => {
		let md = addLectureLink("", "2026-08-24", "[[Courses/X/2026-08-24|2026-08-24 lecture]]");
		md = ensureTodoSection(md);
		expect(md).toBe("## Lectures\n\n### 2026-08-24\n\n- [[Courses/X/2026-08-24|2026-08-24 lecture]]\n\n## TODO\n\n\n");
		md = addTodos(md, ["- [ ] Test1", "- [x] done thing"]);
		expect(sectionBody(md, "TODO")).toBe("- [ ] Test1\n- [x] done thing");
		md = addTodos(md, ["- [ ] Test1", "- [ ] Test2"]);
		expect(sectionBody(md, "TODO")).toBe("- [ ] Test1\n- [x] done thing\n- [ ] Test2");
		expect(ensureTodoSection(md)).toBe(md);
	});
});
