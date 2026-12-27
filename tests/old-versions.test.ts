// A student updates from an old version. fixtures/old-versions holds what the plugin of that version
// wrote itself (each was run in this harness: a lecture recorded and summarized, one left for the
// battery, one cut off in the middle, one file of the recording inbox half transcribed): the settings,
// the notes, the recordings (their size) and what the computer keeps for the vault.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FakeBattery, MANIFEST, page, startPlugin, tick, until, type AppUnderTest } from "./plugin-app";
import { haveOllama, haveWhisper, machine } from "./fake-machine";
import { section } from "./notes-on-disk";

interface Left {
	settings: Record<string, unknown>;
	files: Record<string, string>;
	binary: Record<string, number>;
	local: Record<string, string>;
}
const DIR = new URL("./fixtures/old-versions/", import.meta.url);
const VERSIONS = readdirSync(DIR).map((name) => [name.replace(".json", ""), JSON.parse(readFileSync(new URL(name, DIR), "utf8")) as Record<string, Left>] as const);
/** Every version and kind of vault there is. */
const cases = (...kinds: string[]): [string, Left][] => VERSIONS.flatMap(([v, all]) => kinds.flatMap((k): [string, Left][] => (all[k] ? [[`${v} ${k}`, all[k]]] : [])));

const NEW = "### In one sentence\nNEW SENTENCE.\n\n### Key points\n- A loop repeats its body [00:20]\n\n### Announcements and deadlines\n- Homework 3 is due on Friday, 13 March [01:10]\n\n### Questions to review\n1. What is a loop?";
const BIO = "Uni/Bio/2026-03-02.md";
const LATER = "Uni/Bio/2026-03-04.md";
const MATHS = "Uni/Maths/2026-03-05.md";

async function update(left: Left): Promise<AppUnderTest> {
	haveWhisper((n) => `Heard again ${n + 1}: a while loop checks its condition before the body runs, and stops when it is no longer true.`);
	haveOllama(NEW, ["gemma3:12b"]);
	machine.audio = 100;
	const files: Record<string, string | Uint8Array> = { ...left.files };
	for (const [path, size] of Object.entries(left.binary)) files[path] = new Uint8Array(size);
	return startPlugin({
		settings: null,
		files,
		local: Object.fromEntries(Object.entries(left.local).map(([key, value]) => [key, JSON.parse(value) as unknown])),
		before: (app) => {
			app.vault.adapter.put(`${MANIFEST.dir}/data.json`, JSON.stringify(left.settings));
			for (const [path, file] of app.vault.adapter.files) if (path.startsWith("Phone/")) file.mtime = file.ctime = Date.UTC(2026, 11, 20);
		},
	});
}
async function finishWaiting(app: AppUnderTest): Promise<void> {
	await app.command("catch-up-waiting");
	await until("the waiting list", () => app.plugin.waiting?.count === 0);
	await tick(100);
}

describe("an update from an old version", () => {
	it.each(cases("plain", "low", "sections"))("%s: every setting stays, and so does every note that is finished", async (_name, left) => {
		const app = await update(left);
		await tick(100);
		const now = app.plugin.settings as unknown as Record<string, unknown>;
		expect(Object.fromEntries(Object.keys(left.settings).map((key) => [key, now[key]]))).toEqual(left.settings);
		const open = left.local["lecture-companion-open-recording"];
		const cutOff = open ? (JSON.parse(open) as { notePath: string }).notePath : "";
		for (const [path, text] of Object.entries(left.files)) if (path !== cutOff) expect(app.read(path), path).toBe(text);
		for (const path of Object.keys(left.binary)) expect(app.has(path), path).toBe(true);
	});

	it.each(cases("plain", "low", "typed").filter(([, left]) => left.local["lecture-companion-open-recording"]))("%s: the recording that was cut off is finished, and what waited, too", async (name, left) => {
		if (!name.endsWith("plain")) page.battery = new FakeBattery(0.95);
		const app = await update(left);
		await tick(100);
		await finishWaiting(app);
		for (const path of left.files[LATER] ? [LATER, MATHS] : [MATHS]) {
			const md = app.read(path);
			expect(md).not.toContain("⚠ Not transcribed");
			expect(md).not.toMatch(/_(?:Recording|The summary will)/);
			expect(section(md, "Transcript")).toMatch(/^!\[\[[^\]]+\.webm\]\]/);
			expect(section(md, "Transcript")).toContain(name.endsWith("plain") ? "Heard again" : "**[1:30]** Heard again");
			expect(section(md, "Summary")).toContain("NEW SENTENCE.");
		}
		expect(section(app.read(MATHS), "My notes")).toBe("TYPED IN CLASS");
		if (left.local["lecture-companion-open-recording"]?.includes("TYPED ON PANEL")) expect(app.read(MATHS).split("TYPED ON PANEL")).toHaveLength(2);
		expect(app.read(BIO)).toBe(left.files[BIO]);
	});

	it.each(cases("plain"))("%s: an old lecture can be found and summarized again", async (_name, left) => {
		const app = await update(left);
		await tick(200);
		expect(app.plugin.api.lectures("Bio")).toEqual([{ path: BIO, course: "Bio", date: "2026-03-02", kind: "lecture", sentence: "Loops repeat." }]);
		expect((await app.plugin.api.transcript(BIO)).map((p) => p.start)).toEqual([0, 9, 19, 29, 39, 49, 59, 69, 79, 89]);
		app.open(BIO);
		await app.command("summarize-lecture-note");
		await until("the summary", () => !app.plugin.session.isBusy);
		await tick(100);
		const md = app.read(BIO);
		expect(section(md, "Summary")).toBe(NEW);
		expect(section(md, "Transcript")).toBe(section(left.files[BIO] ?? "", "Transcript"));
		expect(section(md, "My notes")).toBe("");
		// A deadline the old version put on the list is not there twice; one it only had in the summary (before 0.7.0) is not added.
		expect(app.read("Uni/Bio/Bio.md").split("Homework 3")).toHaveLength((left.files["Uni/Bio/Bio.md"] ?? "").split("Homework 3").length);
		expect(app.read("Uni/Bio/Bio.md")).toContain("lecture]] — NEW SENTENCE.");
	});

	it.each(cases("inbox"))("%s: the file that was half transcribed is offered, not the declined one, and is not in the note twice", async (_name, left) => {
		const app = await update(left);
		interface Inbox {
			files(): { path: string }[];
			tracker: { unanswered(): { path: string }[] };
			describe(file: { path: string }, withLength: boolean): Promise<unknown>;
			transcribe(offer: unknown, course: string, date: string): Promise<void>;
		}
		const inbox = (app.plugin as unknown as { inbox: Inbox }).inbox;
		expect(inbox.tracker.unanswered().map((f) => f.path)).toEqual(["Phone/Recording 12.m4a", "Phone/Voice 002.m4a"]);
		const file = inbox.files().find((f) => f.path.includes("Recording 12"));
		if (!file) throw new Error("the file is gone");
		await inbox.transcribe(await inbox.describe(file, false), "Maths", "2026-03-05");
		await tick(100);
		const heard = section(app.read(MATHS), "Transcript");
		expect(heard).not.toContain("File sentence");
		expect(heard.match(/!\[\[/g)).toHaveLength(2);
		expect(heard.match(/Heard again/g)).toHaveLength(4);
	});
});
