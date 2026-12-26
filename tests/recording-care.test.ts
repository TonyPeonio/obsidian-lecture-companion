// A recording from Record to its note, by the clock: what may go wrong around a lecture. (vi's clock stands for the real one.)
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, silence, speech } from "./fake-machine";
import { environment } from "./obsidian-mock";
import { t } from "../src/i18n";

const clock = (now: string): void => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date(now) });
const advance = async (s: number): Promise<void> => {
	await vi.advanceTimersByTimeAsync(s * 1000);
	await tick();
};
async function record(app: AppUnderTest, panel: Panel, course = "Bio"): Promise<void> {
	await panel.type(course);
	await panel.press(t("panel.record"));
	for (let i = 0; i < 20 && app.plugin.session.status !== "recording"; i++) await advance(1);
	expect(app.plugin.session.status).toBe("recording");
}
async function hear(sec: number): Promise<void> {
	for (let i = 0; i < sec; i += 15) {
		machine.recorder?.hear(speech(15));
		await advance(15);
	}
}
const notices = () => environment.notices.map((n) => ({ text: n.text, ms: n.duration, hidden: n.hidden }));
const sentence = (n: number): string => `Sentence number ${n} about cells and membranes and what they are made of in detail.`;
/** Ollama takes ten minutes for its first `slow` answers. */
function slowOllama(slow = 1): { asked: number } {
	const seen = { asked: 0 };
	haveOllama(async () => {
		if (seen.asked++ < slow) await new Promise((r) => setTimeout(r, 600_000));
		return "## Overview\nA summary.";
	});
	return seen;
}

describe("the next class during the summary", () => {
	it("is asked about, can be recorded, and the summary comes later", async () => {
		clock("2026-03-02T10:50:00");
		haveWhisper(sentence);
		slowOllama();
		const app = await startPlugin({ settings: { classSchedule: "Chem = Mon 11:00-12:00" } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(450);
		await panel.press(t("panel.stop"));
		await advance(10);
		const s = app.plugin.session;
		for (let i = 0; i < 24 && app.modals.length === 0; i++) await advance(15);
		await app.press("Record");
		await advance(3);
		expect(s.status).toBe("recording");
		expect(s.course).toBe("Chem");
		await hear(120);
		await panel.press(t("panel.stop"));
		for (let i = 0; i < 30; i++) await advance(20);
		for (const c of ["Bio", "Chem"]) expect(app.read(`Courses/${c}/2026-03-02.md`)).toContain("A summary.");
	});
});

describe("Record during a summary that was asked for by hand", () => {
	it("records, and the summary is written beside it", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper(sentence);
		slowOllama();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(180);
		await panel.press(t("panel.stop"));
		await advance(5);
		await panel.press(t("panel.summarize"));
		await advance(30);
		expect(app.plugin.session.status).toBe("summarizing");
		expect(app.offers("start-recording")).toBe(true);
		await record(app, panel, "Chem");
		// No word of an error: nothing was lost.
		expect(app.notices()).not.toContain(t("notice.summaryFailed", { reason: "" }).trim());
		await hear(60);
		for (let i = 0; i < 6; i++) await advance(30);
		expect(app.plugin.session.status).toBe("recording");
		expect(app.read("Courses/Bio/2026-03-02.md")).toContain("A summary.");
		expect(app.plugin.waiting?.count).toBe(0);
	});
});

describe("the next class while Whisper is behind", () => {
	it("can be recorded, and the rest of the transcript comes later", async () => {
		clock("2026-03-02T10:30:00");
		haveWhisper();
		answer(/\/inference$/, async () => {
			await new Promise((r) => setTimeout(r, 32_000));
			return { json: { text: "Said.", segments: [{ start: 0, end: 5, text: "Said.", no_speech_prob: 0.01 }] } };
		});
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(20 * 60);
		await panel.press(t("panel.stop"));
		await advance(5);
		const s = app.plugin.session;
		await app.plugin.recordNow("Chem");
		await advance(40);
		expect(s.course).toBe("Chem");
		expect(s.status).toBe("recording");
	});
});

describe("a recording that stops by itself", () => {
	it("stays visible until the student has seen it", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(30);
		environment.notices.length = 0;
		machine.recorder?.lose("microphone");
		await advance(60);
		expect(notices().some((n) => n.ms === 0 && n.text.includes("microphone stopped"))).toBe(true);
		expect(panel.el.textContent).toContain("microphone stopped");
		await record(app, panel);
		expect(panel.el.textContent).not.toContain("microphone stopped");
	});
});

describe("the date in a panel that stays open", () => {
	it("a date nobody typed is today's", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper(sentence);
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(30);
		await panel.press(t("panel.stop"));
		await advance(5);
		vi.setSystemTime(new Date("2026-03-04T10:00:00"));
		await advance(60);
		await record(app, panel);
		await hear(30);
		await panel.press(t("panel.stop"));
		await advance(5);
		expect(app.paths()).toContain("Courses/Bio/2026-03-04.md");
	});
	it("a date that was typed today is kept", async () => {
		clock("2026-03-04T10:00:00");
		haveWhisper(sentence);
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio", "2026-03-01");
		await record(app, panel);
		expect(app.plugin.session.date).toBe("2026-03-01");
	});
});

describe("Record before Whisper is ready", () => {
	it("the audio runs from the click", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper(sentence);
		machine.serverAnswers = false;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await panel.press(t("panel.record"));
		await advance(2);
		machine.recorder?.hear(speech(15));
		await advance(20);
		machine.serverAnswers = true;
		await advance(5);
		machine.recorder?.hear(speech(15));
		await advance(15);
		await panel.press(t("panel.stop"));
		await advance(5);
		expect(app.plugin.session.recordedSec).toBeGreaterThan(29);
		expect(app.read("Courses/Bio/2026-03-02.md")).toContain("Sentence number 1");
		expect(app.read("Courses/Bio/2026-03-02.md")).not.toContain("Not transcribed");
	});
	it("Whisper that never answers: the audio is kept and the lecture waits", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper(sentence);
		machine.serverAnswers = false;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		await panel.press(t("panel.record"));
		let sec = 0;
		for (; sec < 200 && !machine.recorder?.active; sec++) await advance(1);
		await hear(300);
		await panel.press(t("panel.stop"));
		await advance(10);
		expect(app.plugin.waiting?.count).toBe(1);
		expect(sec).toBeLessThan(5);
	});
});

describe("a muted microphone", () => {
	it("is said while something can be done about it", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		environment.notices.length = 0;
		for (let i = 0; i < 40; i++) {
			machine.recorder?.hear(silence(1));
			await advance(1);
		}
		expect(notices().filter((n) => !n.hidden).length).toBe(1);
		machine.recorder?.hear(speech(5));
		await advance(6);
		expect(notices().filter((n) => !n.hidden).length).toBe(0);
	});
});

describe("the computer's sound", () => {
	it("is silent until something plays: nothing is said", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false, audioSource: "system" } });
		const panel = await app.panel();
		await record(app, panel);
		environment.notices.length = 0;
		for (let i = 0; i < 40; i++) {
			machine.recorder?.hear(silence(1));
			await advance(1);
		}
		expect(notices()).toEqual([]);
	});
});

describe("Resume after a long break", () => {
	it("the break does not count as silence", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper();
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await record(app, panel);
		await hear(60);
		machine.recorder?.hear(silence(3));
		await advance(3);
		await panel.press(t("panel.pause"));
		await advance(18 * 60);
		await panel.press(t("panel.resume"));
		for (let i = 0; i < 10; i++) {
			machine.recorder?.hear(silence(1));
			await advance(1);
		}
		expect(app.plugin.session.status).toBe("recording");
		// And the silence stop still works, counted from Resume.
		for (let i = 0; i < 200; i++) {
			machine.recorder?.hear(silence(5));
			await advance(5);
		}
		expect(app.plugin.session.status).toBe("done");
	});
});

describe("closed during the summary", () => {
	for (const how of ["unloaded", "killed"])
		it(`${how}: the summary is made at the next start`, async () => {
			clock("2026-03-02T10:00:00");
			haveWhisper(sentence);
			slowOllama();
			const app = await startPlugin();
			const panel = await app.panel();
			await record(app, panel);
			await hear(180);
			await panel.press(t("panel.stop"));
			await advance(30);
			expect(panel.sees(".lc-queue") ? panel.text(".lc-queue-line") : "").toBe("");
			const take = () => ({
				files: Object.fromEntries([...app.app.vault.adapter.files].filter(([p]) => !p.startsWith(".obsidian")).map(([p, f]) => [p, f.data])) as Record<string, string | Uint8Array>,
				local: Object.fromEntries([...app.app.localStorage].map(([k, v]) => [k, JSON.parse(v) as unknown])),
			});
			const killed = take();
			app.unload();
			await advance(5);
			const again = await startPlugin(how === "killed" ? killed : take());
			environment.notices.length = 0;
			await again.panel();
			for (let i = 0; i < 20; i++) await advance(30);
			const note = again.read("Courses/Bio/2026-03-02.md");
			expect(note).toContain("A summary.");
		});
	it("cancelled by the student: it is not made later", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper(sentence);
		const chat = slowOllama();
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel);
		await hear(180);
		await panel.press(t("panel.stop"));
		await advance(30);
		await panel.press(t("panel.summarize"));
		for (let i = 0; i < 20; i++) await advance(30);
		expect(app.plugin.waiting?.count).toBe(0);
		expect(chat.asked).toBe(1);
	});
	it("too short to summarize, and written: nothing is left on the list", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper("Hello.");
		slowOllama(0);
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel);
		machine.recorder?.hear(speech(8));
		await panel.press(t("panel.stop"));
		for (let i = 0; i < 10; i++) await advance(30);
		expect(app.plugin.waiting?.count).toBe(0);
	});
});

describe("the note moves during the recording", () => {
	for (const what of ["note", "folder"])
		it(`${what} renamed`, async () => {
			clock("2026-03-02T10:00:00");
			haveWhisper(sentence);
			slowOllama(0);
			const app = await startPlugin();
			const panel = await app.panel();
			await record(app, panel);
			await hear(150);
			const vault = app.app.vault;
			const bytes = (): number => Math.max(0, ...app.paths().filter((p) => p.endsWith(".webm")).map((p) => vault.getFileByPath(p)?.stat.size ?? 0));
			const at = bytes();
			if (what === "note") await vault.rename(vault.getAbstractFileByPath("Courses/Bio/2026-03-02.md")!, "Courses/Bio/Cells.md");
			else await vault.rename(vault.getAbstractFileByPath("Courses/Bio")!, "Courses/Biology 101");
			await tick();
			await hear(150);
			await panel.press(t("panel.stop"));
			await advance(30);
			const note = what === "note" ? "Courses/Bio/Cells.md" : "Courses/Biology 101/2026-03-02.md";
			expect(app.paths().filter((p) => p.endsWith(".md") && app.read(p).includes("## Transcript"))).toEqual([note]);
			expect(app.read(note)).toContain("[4:");
			expect(app.read(note)).toContain("A summary.");
			expect(bytes()).toBeGreaterThan(at + 40);
		});
	it("the note is renamed while its summary is written", async () => {
		clock("2026-03-02T10:00:00");
		haveWhisper(sentence);
		slowOllama();
		const app = await startPlugin();
		const panel = await app.panel();
		await record(app, panel);
		await hear(150);
		await panel.press(t("panel.stop"));
		await advance(30);
		const vault = app.app.vault;
		await vault.rename(vault.getAbstractFileByPath("Courses/Bio/2026-03-02.md")!, "Courses/Bio/Cells.md");
		for (let i = 0; i < 30; i++) await advance(30);
		expect(app.paths().filter((p) => p.endsWith(".md") && app.read(p).includes("## Summary"))).toEqual(["Courses/Bio/Cells.md"]);
		expect(app.read("Courses/Bio/Cells.md")).toContain("A summary.");
	});
});
