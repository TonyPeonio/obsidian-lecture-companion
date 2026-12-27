// What the student wrote stays: titles of notes, answers in a review note, words beside a link, properties, tasks.
import { describe, expect, it } from "vitest";
import { onSystem, startPlugin, tick, until } from "./plugin-app";
import { haveOllama, haveWhisper } from "./fake-machine";
import { CANVAS, haveCanvas, SORTING } from "./fake-campus";
import { normalizePath, TFile } from "./obsidian-mock";
import { lectureOnDisk, LONG_TRANSCRIPT, section } from "./notes-on-disk";
import { t } from "../src/i18n";
import { addTodos, setLectureLinkSummary, toISODate } from "../src/core/notes";

const TODAY = toISODate();
const SAID = "### In one sentence\n\nSorting lists.\n";
type Any = any;

/** A disk that does not tell letter case apart, as Obsidian 1.16.2 meets it on Windows and macOS. */
function oneCaseDisk(app: Any): void {
	const v = app.vault;
	const real = (path: string): string => {
		const all: string[] = [...v.adapter.folders, ...v.adapter.files.keys()];
		let cur = "";
		for (const part of normalizePath(path).split("/")) {
			const next = cur ? `${cur}/${part}` : part;
			cur = all.find((p) => p.toLowerCase() === next.toLowerCase()) ?? next;
		}
		return cur;
	};
	v.create = async (path: string, data: string) => {
		const p = normalizePath(path);
		const r = real(p);
		if (v.adapter.files.has(r)) throw new Error("File already exists.");
		v.adapter.put(r, data);
		if (r === p) return v.index.get(p);
		const name = p.split("/").pop()!;
		const f = Object.assign(new TFile(), { path: p, name, basename: name.replace(/\.md$/, ""), extension: "md", stat: { ctime: 0, mtime: 0, size: 0 }, parent: null });
		v.index.set(p, f);
		return f;
	};
	for (const name of ["read", "readBinary", "stat", "exists"]) {
		const own = v.adapter[name].bind(v.adapter);
		v.adapter[name] = async (path: string) => own(real(path));
	}
	const put = v.adapter.put.bind(v.adapter);
	v.adapter.put = (path: string, data: unknown) => put(real(path), data);
}
const twoCaseDisk = (app: Any): void => void (app.vault.taken = (p: string) => app.vault.adapter.files.has(p) || app.vault.adapter.folders.has(p));

describe("a course typed in other letter case", () => {
	const files = { "Courses/Biology/Biology.md": "## Lectures\n\n## TODO\n", "Courses/Biology/2026-03-02.md": lectureOnDisk({ course: "Biology" }) };
	for (const system of ["win32", "darwin", "linux"] as const) {
		it(`Record on ${system} records into the course that is there`, async () => {
			onSystem(system);
			haveWhisper();
			const app = await startPlugin({ files, before: (a: Any) => (system === "linux" ? twoCaseDisk(a) : oneCaseDisk(a)) });
			const panel = await app.panel();
			await panel.type("biology");
			await panel.press(/^Record/);
			await tick(100);
			expect(app.plugin.session.status).toBe("recording");
			expect(app.plugin.session.course).toBe("Biology");
			expect(app.paths().filter((p: string) => p.startsWith("Courses/biology"))).toEqual([]);
			expect(app.has(`Courses/Biology/${TODAY}.md`)).toBe(true);
			expect(app.read("Courses/Biology/Biology.md")).toContain(TODAY);
		});
	}

	it("two folders that differ in case only (Linux) stay two courses", async () => {
		onSystem("linux");
		const app = await startPlugin({ files: { ...files, "Courses/biology/2026-03-03.md": lectureOnDisk({ course: "biology" }) }, before: (a: Any) => twoCaseDisk(a) });
		expect(app.plugin.courseNamed("biology")).toBe("biology");
		expect(app.plugin.courseNamed("Biology")).toBe("Biology");
		expect(app.plugin.courseNamed("New course")).toBe("New course");
		expect(app.plugin.courseNamed(" ")).toBe("");
	});

	it("an import goes to the course that is there", async () => {
		onSystem("win32");
		const app = await startPlugin({ files: { ...files, "Old/Enzymes.md": "# Enzymes\nThey lower the activation energy.\n" }, before: (a: Any) => oneCaseDisk(a) });
		app.open("Old/Enzymes.md");
		await app.command("import-note");
		await app.type("input", "biology");
		await app.press(t("import.go"));
		await tick(100);
		expect(app.notices()).not.toContain("already exists");
		expect(app.read(`Courses/Biology/${TODAY}.md`)).toContain("activation energy");
	});
});

describe("a lecture note that was given a title", () => {
	const A = "Courses/Bio/2026-03-02 Enzymes.md";
	const B = "Courses/Bio/2026-03-09.md";
	const files = { [A]: lectureOnDisk({ transcript: LONG_TRANSCRIPT }), [B]: lectureOnDisk({ date: "2026-03-09", transcript: LONG_TRANSCRIPT, summary: "### In one sentence\n\nTrees.\n" }) };

	it("is summarized, and the course note says what it was about", async () => {
		haveOllama(SAID);
		const app = await startPlugin({ files });
		app.open(A);
		await app.command("summarize-lecture-note");
		await tick(200);
		expect(section(app.read(A), "Summary")).toContain("Sorting lists.");
		expect(app.read(A)).not.toContain(`## ${TODAY}`);
		expect(app.read("Courses/Bio/Bio.md")).toMatch(/2026-03-02 Enzymes[^\n]* — Sorting lists\./);
	});

	it("is in the review note and in the rebuilt list", async () => {
		const app = await startPlugin({ files: { ...files, [A]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: SAID }), "Courses/Bio/2026-03-02 shopping.md": "Milk.\n" } });
		const r = await app.plugin.makeReviewNote("Bio", "", "2026-12-26", false);
		expect(app.read(r.path)).toContain("Sorting lists.");
		await app.command("rebuild-course-index");
		await tick(50);
		expect(app.read("Courses/Bio/Bio.md")).toContain("2026-03-02 Enzymes");
		expect(app.read("Courses/Bio/Bio.md")).not.toContain("shopping");
	});

	it("gets its slides in its Slides section", async () => {
		haveCanvas([{ id: 1, name: "Bio", decks: [SORTING] }]);
		const app = await startPlugin({ settings: { ...CANVAS }, files: { [A]: files[A]! } });
		app.open(A);
		await app.command("choose-slides");
		await until("the picker", () => app.modals.length === 1);
		const box = app.modal.contentEl.querySelectorAll("input[type=checkbox]")[0] as Any;
		if (!box?.checked) box?.click();
		(app.buttons().find((x: Any) => x.hasClass("mod-cta")) as Any)?.click();
		await tick(200);
		expect(app.read(A)).not.toContain(`## ${TODAY}`);
		expect(section(app.read(A), "Slides")).toMatch(/pdf/);
	});

	it("one note per course: the lecture of an earlier day is summarized under its own date", async () => {
		haveOllama(SAID);
		const N = "Courses/Bio/Bio.md";
		const app = await startPlugin({ settings: { noteMode: "per-course-section" }, files: { [N]: `## 2026-12-18\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n### Summary\n\nOld one.\n\n## 2026-12-20\n\n### Transcript\n\n${LONG_TRANSCRIPT}\n\n## TODO\n` } });
		app.open(N);
		await app.command("summarize-lecture-note");
		await tick(200);
		const note = app.read(N);
		expect(note).toContain("Old one.");
		expect(note).not.toContain(`## ${TODAY}`);
		expect(note.indexOf("Sorting lists.")).toBeGreaterThan(note.indexOf("## 2026-12-20"));
		expect(note.indexOf("Sorting lists.")).toBeLessThan(note.indexOf("## TODO"));
	});
});

describe("words of the student", () => {
	it("a review note with answers stays when the same review note is made again", async () => {
		const app = await startPlugin({ files: { "Courses/Bio/2026-12-20.md": lectureOnDisk({ date: "2026-12-20", summary: "### In one sentence\n\nSorting lists.\n\n### Questions to review\n\n- Why n log n?\n" }) } });
		const first = await app.plugin.makeReviewNote("Bio", "2026-12-01", "2026-12-26", false);
		const again = await app.plugin.makeReviewNote("Bio", "2026-12-01", "2026-12-26", false);
		expect(again.path).toBe(first.path);
		await app.write(first.path, app.read(first.path).replace("- Why n log n?", "- Why n log n?\n\t- MY ANSWER"));
		const second = await app.plugin.makeReviewNote("Bio", "2026-12-01", "2026-12-26", false);
		expect(app.read(first.path)).toContain("MY ANSWER");
		expect(second.path).toBe(first.path.replace(".md", " 2.md"));
		expect(app.read(second.path)).toContain("Why n log n?");
	});

	it("words beside a lecture link stay when the sentence is written, replaced and the list rebuilt", async () => {
		haveOllama("### In one sentence\n\nSorting is n log n.\n");
		const A = "Courses/Bio/2026-03-02.md";
		const link = "- [[Courses/Bio/2026-03-02|2026-03-02 lecture]]";
		const app = await startPlugin({ files: { [A]: lectureOnDisk({ transcript: LONG_TRANSCRIPT, summary: SAID }), "Courses/Bio/Bio.md": `## Lectures\n\n### 2026-03-02\n\n${link} — Sorting lists. EXAM: slide 14!\n\n## TODO\n` } });
		await app.command("rebuild-course-index");
		await tick(50);
		expect(app.read("Courses/Bio/Bio.md")).toContain(`${link} — Sorting lists. EXAM: slide 14!\n`);
		app.open(A);
		await app.command("summarize-lecture-note");
		await until("summary", () => app.read(A).includes("n log n"));
		await tick(100);
		expect(app.read("Courses/Bio/Bio.md")).toContain(`${link} — Sorting is n log n. EXAM: slide 14!\n`);
	});

	it("words right after a link without a sentence stay", () => {
		const link = "[[a|b]]";
		expect(setLectureLinkSummary(`- ${link} exam: slide 14`, link, "One.")).toBe(`- ${link} — One. exam: slide 14`);
		expect(setLectureLinkSummary(`- ${link} — Old one.`, link, "One.")).toBe(`- ${link} — One.`);
	});
});

describe("Import this note, at the lecture path", () => {
	const own = "---\nprofessor: Dr. Lee\ntags:\n  - exam1\naliases:\n  - Enzymes\nstatus: read before the exam\n---\n# Enzymes\nThey lower the activation energy.\n- [ ] read chapter 3\n- [ ] email the TA\n";
	const go = async (text: string): Promise<{ note: string; course: string }> => {
		const app = await startPlugin({ files: { "Courses/Bio/2026-03-02.md": text } });
		app.open("Courses/Bio/2026-03-02.md");
		await app.command("import-note");
		(app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1) as Any)?.click();
		await app.press(t("import.go"));
		await tick(50);
		return { note: app.read("Courses/Bio/2026-03-02.md"), course: app.read("Courses/Bio/Bio.md") };
	};
	it("keeps its properties and enters each task once", async () => {
		const { note, course } = await go(own);
		for (const kept of ["professor: Dr. Lee", "exam1", "Enzymes", "status: read before the exam", "course: Bio", "lecture"]) expect(note.split("\n---\n")[0]).toContain(kept);
		expect(note.match(/^---$/gm)).toHaveLength(2);
		expect(section(note, "My notes")).toContain("activation energy");
		expect(course.match(/read chapter 3/g)).toHaveLength(1);
		expect(course.match(/email the TA/g)).toHaveLength(1);
	});
	it("without properties: as before, and each task once", async () => {
		const { note, course } = await go("They lower the activation energy.\n- [ ] read chapter 3\n");
		expect(note).toMatch(/^---\n[\s\S]*course: "?Bio[\s\S]*\n---\n/);
		expect(section(note, "My notes")).toContain("activation energy");
		expect(course.match(/read chapter 3/g)).toHaveLength(1);
	});
});

describe("a task that was ticked before", () => {
	it("Move tasks keeps this week's one", async () => {
		const app = await startPlugin({
			files: {
				"Courses/Bio/Bio.md": "## Lectures\n\n## TODO\n\n- [x] Do the reading\n- [ ] Finish lab 2\n",
				"Courses/Bio/2026-03-09.md": lectureOnDisk({ date: "2026-03-09", myNotes: "Some words.\n\n- [ ] Do the reading\n- [ ] Finish lab 2" }),
			},
		});
		app.open("Courses/Bio/2026-03-09.md");
		await app.command("move-todos");
		await tick(50);
		const course = app.read("Courses/Bio/Bio.md");
		expect(course).toContain("- [x] Do the reading");
		expect(course).toContain("- [ ] Do the reading");
		expect(course.match(/Finish lab 2/g)).toHaveLength(1);
	});
	it("a meeting's action item that was ticked does not come back with a new summary", () => {
		expect(addTodos("## TODO\n\n- [x] Mail Ann\n", ["- [ ] Mail Ann"])).toBe("## TODO\n\n- [x] Mail Ann\n");
	});
});
