// Rename a course: the recordings are renamed and every note that embeds them follows, also when
// Obsidian's link index has not caught up yet. Obsidian re-resolves links in the background after
// each rename, so when the plugin looks, a note elsewhere can still be listed under the path from
// before the course folder moved, or already under the old name as an unresolved link (0.8.0's
// e2e run on GitHub, with Inbox/links.md). The plugin is the real class with a small vault.

import { describe, expect, it } from "vitest";
import { TFile, TFolder } from "obsidian";
import LectureCompanionPlugin from "../src/main";
import { DEFAULT_SETTINGS } from "../src/settings";
import { refersToAttachment, replaceAttachmentRefs } from "../src/core/notes";

const COURSE = "Courses/Machine Learning";
const OLD = "ML Old 2026-10-01 1000.wav";
const NEW = "Machine Learning 2026-10-01 1000.wav";

type Result = { renamed: number; skipped: string[] };

class Vault {
	files = new Map<string, TFile | TFolder>();
	text = new Map<string, string>();
	resolvedLinks: Record<string, Record<string, number>> = {};
	unresolvedLinks: Record<string, Record<string, number>> = {};
	/** What happened, in order: `read <path>`, `rename <path>`, `write <path>`, `backup <reason>`. */
	log: string[] = [];
	backups: { paths: string[]; reason: string }[] = [];
	unreadable = new Set<string>();
	unwritable = new Set<string>();

	folder(path: string): TFolder {
		const known = this.files.get(path);
		if (known instanceof TFolder) return known;
		const f = Object.assign(new TFolder(), { path, name: path.split("/").pop() ?? "", children: [] as (TFile | TFolder)[], parent: null as TFolder | null });
		if (path.includes("/")) {
			f.parent = this.folder(path.slice(0, path.lastIndexOf("/")));
			f.parent.children.push(f);
		}
		this.files.set(path, f);
		return f;
	}

	add(path: string, text = ""): TFile {
		const name = path.split("/").pop() ?? "";
		const parent = this.folder(path.slice(0, path.lastIndexOf("/")));
		const f = Object.assign(new TFile(), { path, name, extension: name.split(".").pop() ?? "", parent });
		parent.children.push(f);
		this.files.set(path, f);
		if (path.endsWith(".md")) this.text.set(path, text);
		return f;
	}

	/** Moves a file or folder (and everything in it) to `dest` in the same parent folder. */
	move(from: string, dest: string): void {
		for (const [path, f] of [...this.files]) {
			if (path !== from && !path.startsWith(`${from}/`)) continue;
			const to = dest + path.slice(from.length);
			this.files.delete(path);
			Object.assign(f, { path: to, name: to.split("/").pop() ?? "" });
			this.files.set(to, f);
			const text = this.text.get(path);
			if (text !== undefined) {
				this.text.delete(path);
				this.text.set(to, text);
			}
		}
	}

	/** As Obsidian's getFirstLinkpathDest: a full path, or else a file of that name, without regard to case. */
	dest(linkpath: string): TFile | null {
		const want = linkpath.toLowerCase();
		for (const f of this.files.values()) if (f instanceof TFile && f.path.toLowerCase() === want) return f;
		const name = want.split("/").pop();
		for (const f of this.files.values()) if (f instanceof TFile && `/${f.path.toLowerCase()}`.endsWith(`/${want}`) && f.name.toLowerCase() === name) return f;
		return null;
	}

	plugin(): LectureCompanionPlugin {
		const fake = Object.create(LectureCompanionPlugin.prototype) as LectureCompanionPlugin;
		const files = (): TFile[] => [...this.files.values()].filter((f): f is TFile => f instanceof TFile);
		Object.assign(fake, {
			app: {
				vault: {
					getAbstractFileByPath: (p: string) => this.files.get(p) ?? null,
					getMarkdownFiles: () => files().filter((f) => f.extension === "md"),
					cachedRead: async (f: TFile) => {
						this.log.push(`read ${f.path}`);
						if (this.unreadable.has(f.path)) throw new Error("ENOENT");
						return this.text.get(f.path) ?? "";
					},
					process: async (f: TFile, fn: (md: string) => string) => {
						if (this.unwritable.has(f.path)) throw new Error("EBUSY");
						this.log.push(`write ${f.path}`);
						this.text.set(f.path, fn(this.text.get(f.path) ?? ""));
					},
					rename: async (f: TFile, dest: string) => {
						this.log.push(`rename ${f.path}`);
						this.move(f.path, dest);
					},
				},
				metadataCache: {
					resolvedLinks: this.resolvedLinks,
					unresolvedLinks: this.unresolvedLinks,
					getFileCache: () => null,
					getFirstLinkpathDest: (linkpath: string) => this.dest(linkpath),
				},
				fileManager: {},
				workspace: { getLeavesOfType: () => [] },
			},
			vault: {
				file: (p: string) => (this.files.get(p) instanceof TFile ? this.files.get(p) : null),
				coursesInFolder: () => [],
				cached: (f: TFile) => fake.app.vault.cachedRead(f),
				process: (f: TFile, change: (md: string) => string) => fake.app.vault.process(f, change),
				changeProperties: async () => undefined,
			},
			backupNotes: async (paths: string[], reason: string) => {
				this.log.push(`backup ${reason}`);
				this.backups.push({ paths: [...new Set(paths)].sort(), reason });
				return "backup";
			},
			// What renameCourse needs around the recordings: no Canvas, no recording, no waiting list, no class asked about.
			reminders: { courseRenamed: () => undefined },
			settings: { ...DEFAULT_SETTINGS },
			courses: [],
			allCourses: [],
			session: { isBusy: false, course: "" },
			waitForLinkIndex: async () => undefined,
			moveCourseNotesIntoFolders: async () => 0,
			saveSettings: async () => undefined,
			folderFor: () => "Courses",
			lms: () => ({ configured: false }),
			canvasCourseFor: () => null,
			moveWithLinks: async (item: TFile | TFolder, dest: string) => this.move(item.path, dest),
		});
		return fake;
	}
}

/** The vault right after the course folder moved: a lecture and its recording, and a note elsewhere that embeds it. */
function moved(): Vault {
	const v = new Vault();
	v.add(`${COURSE}/2026-10-01.md`, `## Transcript\n\n![[${OLD}]]\n`);
	v.add(`${COURSE}/attachments/${OLD}`);
	v.add("Inbox/links.md", `See [[${COURSE}/2026-10-01]] and ![[${OLD}]].\n`);
	return v;
}

function renameAttachments(v: Vault, dir = COURSE, from = "ML Old", to = "Machine Learning"): Promise<Result> {
	const p = v.plugin() as unknown as { renameCourseAttachments(from: string, to: string, dir: string): Promise<Result> };
	return p.renameCourseAttachments(from, to, dir);
}

describe("Rename a course: notes elsewhere that embed a recording", () => {
	it("follow the recording while the link index still lists it at its path from before the folder moved", async () => {
		const v = moved();
		v.resolvedLinks["Inbox/links.md"] = { "Courses/ML Old/2026-10-01.md": 1, [`Courses/ML Old/attachments/${OLD}`]: 1 };
		expect(await renameAttachments(v)).toEqual({ renamed: 1, skipped: [] });
		expect(v.files.has(`${COURSE}/attachments/${NEW}`)).toBe(true);
		expect(v.text.get("Inbox/links.md")).toBe(`See [[${COURSE}/2026-10-01]] and ![[${NEW}]].\n`);
		expect(v.text.get(`${COURSE}/2026-10-01.md`)).toContain(`![[${NEW}]]`);
	});

	it("follow the recording when the link index already lists the old name as unresolved", async () => {
		const v = moved();
		v.resolvedLinks["Inbox/links.md"] = { [`${COURSE}/2026-10-01.md`]: 1 };
		v.unresolvedLinks["Inbox/links.md"] = { [OLD]: 1 };
		await renameAttachments(v);
		expect(v.text.get("Inbox/links.md")).toBe(`See [[${COURSE}/2026-10-01]] and ![[${NEW}]].\n`);
	});

	it("follow it by its old path when the link index knows nothing of the note yet, and an embed of another file of the old name stays", async () => {
		const v = moved();
		v.text.set("Inbox/links.md", `![[Courses/ML Old/attachments/${OLD}]]\n`);
		v.add(`Archive/${OLD}`);
		v.add("Inbox/archive.md", `![[Archive/${OLD}]]\n`);
		await renameAttachments(v);
		expect(v.text.get("Inbox/links.md")).toBe(`![[${NEW}]]\n`);
		expect(v.text.get("Inbox/archive.md")).toBe(`![[Archive/${OLD}]]\n`);
	});

	it("follow it in other letter case, with a timestamp, a table-escaped label, or as a markdown link", async () => {
		const v = moved();
		const enc = encodeURI(OLD);
		v.text.set(
			"Inbox/links.md",
			`![[ml old 2026-10-01 1000.WAV]]\n[[${OLD}#t=90]]\n| [[${OLD}\\|rec]] |\n![](${enc})\n[at 1:30](<attachments/${OLD}#t=90> "title")\n`,
		);
		await renameAttachments(v);
		expect(v.text.get("Inbox/links.md")).toBe(`![[${NEW}]]\n[[${NEW}#t=90]]\n| [[${NEW}\\|rec]] |\n![](${encodeURI(NEW)})\n[at 1:30](<${NEW}#t=90> "title")\n`);
	});

	it("leave a name written in code alone, in a note found only by its text", async () => {
		const v = moved();
		const howto = `Embed it like this:\n\n\`\`\`\n![[${OLD}]]\n\`\`\`\n\n~~~md\n[[${OLD}]]\n~~~\n\nor \`![[${OLD}]]\` inline.\n`;
		v.add("Notes/how-to.md", howto);
		await renameAttachments(v);
		expect(v.text.get("Notes/how-to.md")).toBe(howto);
		expect(v.log).not.toContain("write Notes/how-to.md");
	});
});

describe("Rename a course: a note that cannot be read or written", () => {
	it("finds every note before any recording is renamed", async () => {
		const v = moved();
		await renameAttachments(v);
		const firstRename = v.log.findIndex((l) => l.startsWith("rename "));
		const lastRead = v.log.map((l) => l.startsWith("read ")).lastIndexOf(true);
		expect(firstRename).toBeGreaterThan(lastRead);
	});

	it("is skipped and named, and the course's own notes and the other notes are still fixed", async () => {
		const v = moved();
		v.add("Inbox/broken.md", `![[${OLD}]]\n`);
		v.unreadable.add("Inbox/broken.md");
		expect(await renameAttachments(v)).toEqual({ renamed: 1, skipped: ["Inbox/broken.md"] });
		expect(v.text.get(`${COURSE}/2026-10-01.md`)).toContain(`![[${NEW}]]`);
		expect(v.text.get("Inbox/links.md")).toContain(`![[${NEW}]]`);
	});

	it("that fails to be written does not stop the notes after it", async () => {
		const v = moved();
		v.unwritable.add(`${COURSE}/2026-10-01.md`);
		expect(await renameAttachments(v)).toEqual({ renamed: 1, skipped: [`${COURSE}/2026-10-01.md`] });
		expect(v.text.get("Inbox/links.md")).toContain(`![[${NEW}]]`);
	});
});

describe("Rename a course: a new name that is another recording's old name", () => {
	for (const autoUpdate of [false, true]) {
		it(`does not carry an embed on to the other recording's new name (Automatically update internal links ${autoUpdate ? "on" : "off"})`, async () => {
			// Course Calc becomes Calc II. Its recording Calc 01 would become Calc II 01, which is the old
			// name of a recording it embeds from another folder (that one becomes Calc II II 01).
			const v = new Vault();
			const own = v.add("Courses/Calc II/Calc 01.webm");
			const other = v.add("Attachments/Calc II 01.webm");
			v.add("Courses/Calc II/2026-01-05.md", "![[Calc 01.webm]] ![[Calc II 01.webm]]\n");
			const p = v.plugin();
			Object.assign(p.app.metadataCache, {
				getFileCache: (f: TFile) => (f.path.endsWith("2026-01-05.md") ? { embeds: [{ link: "Calc 01.webm" }, { link: "Calc II 01.webm" }] } : null),
			});
			// With the setting on, Obsidian renames the file and points the links that found it at the new name.
			Object.assign(p.app.vault, { getConfig: (key: string) => key === "alwaysUpdateLinks" && autoUpdate });
			Object.assign(p.app.fileManager, {
				renameFile: async (f: TFile, dest: string) => {
					const name = dest.split("/").pop() ?? "";
					for (const [path, md] of v.text) v.text.set(path, md.replace(/\[\[([^\]|#]+)/g, (m, link: string) => (v.dest(link) === f ? `[[${name}` : m)));
					v.move(f.path, dest);
				},
			});
			await (p as unknown as { renameCourseAttachments(a: string, b: string, c: string): Promise<Result> }).renameCourseAttachments("Calc", "Calc II", "Courses/Calc II");
			const [first, second] = [...(v.text.get("Courses/Calc II/2026-01-05.md") ?? "").matchAll(/!\[\[([^\]]+)\]\]/g)].map((m) => v.dest(m[1] ?? ""));
			expect(first).toBe(own);
			expect(second).toBe(other);
			expect(other.name).toBe("Calc II II 01.webm");
		});
	}
});

describe("Rename a course: the backup", () => {
	it("holds every note the recordings' rename rewrites, taken once before anything moves", async () => {
		const v = new Vault();
		v.add("Courses/ML Old/ML Old.md", "# ML Old\n");
		v.add("Courses/ML Old/2026-10-01.md", `![[${OLD}]]\n`);
		v.add(`Courses/ML Old/attachments/${OLD}`);
		v.add("Inbox/recordings.md", `![[${OLD}]]\n`);
		v.add("Inbox/other.md", "nothing here\n");
		const r = await v.plugin().renameCourse("ML Old", "Machine Learning");
		expect(r.attachments).toBe(1);
		expect(r.skipped).toEqual([]);
		expect(v.text.get("Inbox/recordings.md")).toBe(`![[${NEW}]]\n`);
		expect(v.backups).toEqual([{ paths: ["Courses/ML Old/2026-10-01.md", "Courses/ML Old/ML Old.md", "Inbox/recordings.md"], reason: "rename ML Old" }]);
		expect(v.log.indexOf("backup rename ML Old")).toBeLessThan(v.log.findIndex((l) => l.startsWith("rename ")));
	});

	it("copies a note found only after the folder moved before the recordings are renamed", async () => {
		const v = moved();
		await renameAttachments(v);
		expect(v.backups).toEqual([{ paths: [`${COURSE}/2026-10-01.md`, "Inbox/links.md"], reason: "rename ML Old recordings" }]);
		expect(v.log.indexOf("backup rename ML Old recordings")).toBeLessThan(v.log.findIndex((l) => l.startsWith("rename ")));
	});
});

describe("attachment references", () => {
	it("are found by file name, with or without a folder and a label", () => {
		expect(refersToAttachment(`![[${OLD}]]`, OLD)).toBe(true);
		expect(refersToAttachment(`[[Courses/ML Old/attachments/${OLD}|recording]]`, OLD)).toBe(true);
		expect(refersToAttachment(`![[Other ${OLD}]]`, OLD)).toBe(false);
		expect(refersToAttachment(`${OLD} in plain text`, OLD)).toBe(false);
	});

	it("that still find a file are left alone when asked", () => {
		const md = `![[${OLD}]] ![[Archive/${OLD}]]`;
		expect(replaceAttachmentRefs(md, OLD, NEW, (linkpath) => linkpath.startsWith("Archive/"))).toBe(`![[${NEW}]] ![[Archive/${OLD}]]`);
		expect(replaceAttachmentRefs(md, OLD, NEW)).toBe(`![[${NEW}]] ![[${NEW}]]`);
	});
});
