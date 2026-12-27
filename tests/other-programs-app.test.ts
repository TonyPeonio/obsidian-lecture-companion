// Files of other programs through the whole plugin, with the student's own clicks (see other-programs.test.ts).
import { expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, answerSpeech, haveOllama, haveWhisper, machine, speech, type FakeRecorder } from "./fake-machine";
import { FakeEvent } from "./fake-dom";
import { section } from "./notes-on-disk";
import { environment } from "./obsidian-mock";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const said = (text: string) => ({ json: { text, segments: [{ start: 0, end: 15, text, no_speech_prob: 0 }] } });
const transcript = (app: AppUnderTest): string => section(app.read(NOTE), "Transcript");
async function choose(panel: Panel, name: string, bytes: BlobPart = new Uint8Array([1, 2, 3])): Promise<void> {
	const input = panel.get("input.lc-file-input");
	Object.assign(input, { files: [new File([bytes], name)] });
	input.dispatchEvent(new FakeEvent("change"));
	await tick();
}
async function ready(app: AppUnderTest): Promise<Panel> {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	return panel;
}

it("a Zoom transcript chosen in the panel", async () => {
	const app = await startPlugin({ settings: { summarizeOnStop: false } });
	const panel = await ready(app);
	const at = (s: number): string => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;
	const cues = Array.from({ length: 40 }, (_, i) => `${i + 1}\n${at(i * 5)} --> ${at(i * 5 + 4)}\n${i === 20 ? "Sam Lee (he/him)" : "Ada Lovelace"}: sentence number ${i}.`);
	await choose(panel, "GMT.transcript.vtt", "WEBVTT\n\n" + cues.join("\n\n"));
	await until("the note", () => app.has(NOTE) && !app.plugin.session.isBusy);
	await tick(50);
	expect(transcript(app)).toContain("Sam Lee (he/him): sentence number 20.");
	expect(transcript(app).match(/Ada Lovelace:/g)?.length ?? 0).toBeLessThan(3);
});

for (const [name, how] of [["lecture.m4a", "record"], ["lecture.mov", "record"], ["lecture.mkv", "record"], ["lecture.mov", "background"]] as const) {
	it(`${name} gives way (${how}) and is finished later`, async () => {
		haveWhisper();
		haveOllama("**In one sentence:** x");
		let n = 0;
		const pending: (() => void)[] = [];
		answer(/\/inference$/, () => (++n <= 3 ? said(`Sentence ${n} of the lecture, with enough words in it.`) : new Promise((resolve) => pending.push(() => resolve(said("late words that nobody uses"))))));
		machine.audio = 600;
		const app = await startPlugin();
		const panel = await ready(app);
		const s = app.plugin.session;
		await choose(panel, name);
		await until("the fourth chunk", () => pending.length > 0);
		if (how === "background") {
			expect(panel.buttons()).toContain(t("panel.background"));
			await panel.press(t("panel.background"));
		} else {
			await panel.type("Chem", "2026-03-02");
			await panel.press(t("panel.record"));
			await until("the next recording", () => s.status === "recording" && s.course === "Chem", 5_000);
			(machine.recorder as unknown as FakeRecorder).hear(speech(20));
		}
		answerSpeech((i) => `Later sentence ${i} of the lecture, with enough words in it.`);
		pending.splice(0).forEach((f) => f());
		if (how === "record") await panel.press(t("panel.stop"));
		await until("the end", () => !s.isBusy, 15_000);
		for (let i = 0; i < 5; i++) await app.plugin.waiting?.run(true);
		await tick(50);
		expect.soft(transcript(app)).not.toContain("⚠");
		expect.soft(section(app.read(NOTE), "Summary")).toContain("In one sentence");
	}, 60_000);
}

it("a .mov that is in the note already is asked about", async () => {
	haveWhisper((n) => `New words number ${n} that were said here in the class.`);
	const app = await startPlugin({ files: { [NOTE]: `---\ncourse: "Bio"\ndate: 2026-03-02\ntags:\n  - lecture\n---\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\n![[lec.mov]]\n\n**[0:00]** Old one two three.\n\n## My notes\n\nmine\n`, "Courses/Bio/attachments/lec.mov": new Uint8Array([1, 2, 3]) }, settings: { summarizeOnStop: false } });
	machine.audio = 60;
	await choose(await ready(app), "lec.mov");
	await app.press(t("again.replace"));
	await until("the end", () => !app.plugin.session.isBusy && app.read(NOTE).includes("New words"), 15_000);
	expect(transcript(app)).not.toContain("Old one");
}, 60_000);

it("a folder of names with a short year first", async () => {
	const app = await startPlugin({ files: { "Alt/25-09-15.md": "Limits", "Alt/25-09-22.md": "Derivatives", "Alt/25-10-06.md": "Integrals" } });
	app.open("Alt/25-09-15.md");
	await app.command("import-folder");
	await app.type("input", "Analysis");
	app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
	await app.press(t("import.go"));
	await until("the end", () => /3/.test(app.lastNotice.said.at(-1) ?? "") && app.stuckNotices().length === 0);
	await tick(50);
	expect(app.paths().filter((p) => /^Courses\/Analysis\/\d/.test(p)).sort()).toEqual(["Courses/Analysis/2025-09-15.md", "Courses/Analysis/2025-09-22.md", "Courses/Analysis/2025-10-06.md"]);
});

it("a timetable among pasted notes", async () => {
	const app = await startPlugin({ settings: { summarizeOnStop: false } });
	const panel = await ready(app);
	await panel.import(t("panel.paste"));
	await app.type("textarea", "Field trip on Monday\n\nMeet at the station\t8:15\nTrain leaves\t8:32\nArrival in Bonn\t9:47\nMuseum, group A\t10:30\nMuseum, group B\t11:15\nLunch\t12:30\n\nBring your student card and 12 euro.");
	await app.press(t("paste.continue"));
	await tick(50);
	// Taken for a transcript it is written at once; as notes, course and date are asked for first.
	if (!app.has(NOTE)) {
		app.modal.modalEl.querySelectorAll("input[type=checkbox]").at(-1)?.click();
		await app.press(t("import.go"));
	}
	await until("the note", () => app.has(NOTE) && !app.plugin.session.isBusy && app.stuckNotices().length === 0);
	await tick(50);
	for (const line of ["Field trip on Monday", "Meet at the station", "Train leaves", "Lunch", "Bring your student card"]) expect.soft(app.read(NOTE)).toContain(line);
});

it("the same recording again: a picture and the student's own lines", async () => {
	haveWhisper((n) => `New words number ${n} that were said here in the class.`);
	const old = "![[lec.m4a]]\n\n**[0:00]** Old one two three.\n\nmy own remark\n\n**[0:15]** ⭐ Important: comes in the exam\n\n![[board.png]]\n\n### After the break\n\n- [ ] ask about this\n\n**[0:20]** Old four five six.";
	const app = await startPlugin({ files: { [NOTE]: `---\ncourse: "Bio"\ndate: 2026-03-02\ntags:\n  - lecture\n---\n\n## Summary\n\n_No summary yet._\n\n## Transcript\n\n${old}\n\n## My notes\n\nmine\n`, "Courses/Bio/attachments/lec.m4a": new Uint8Array([1, 2, 3]), "Courses/Bio/attachments/board.png": new Uint8Array([1]) }, settings: { summarizeOnStop: false } });
	machine.audio = 60;
	await choose(await ready(app), "lec.m4a");
	await app.press(t("again.replace"));
	await until("the end", () => !app.plugin.session.isBusy && app.read(NOTE).includes("New words"), 15_000);
	await tick(50);
	expect.soft(app.read(NOTE)).not.toContain("Old ");
	for (const line of ["my own remark", "comes in the exam", "![[board.png]]", "### After the break", "- [ ] ask about this", "New words number 1"]) expect.soft(app.read(NOTE)).toContain(line);
}, 60_000);

it("a semester note in German", async () => {
	environment.language = "de";
	const md = ["05.10.2026", "12.10.2026", "07.12.2026", "02.11.2026"].map((d, i) => `## ${d}\nThema ${i}`).join("\n\n");
	const app = await startPlugin({ files: { "Alt/Analysis Mitschrift.md": md } });
	app.open("Alt/Analysis Mitschrift.md");
	await app.command("import-note");
	await tick();
	expect(app.modal.modalEl.querySelectorAll("input[type=date]").map((e) => e.value)).toEqual(["2026-10-05", "2026-10-12", "2026-12-07", "2026-11-02"]);
});
