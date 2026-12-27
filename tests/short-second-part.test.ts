// A second, short recording into the note of a long lecture: the whole transcript is what counts.
import { describe, expect, it } from "vitest";
import { FakeBattery, page, startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine, requestsTo, silence, speech } from "./fake-machine";
import { MIN_TRANSCRIPT_SEC, tooShortToSummarize, transcriptLength } from "../src/core/summarize";
import { t } from "../src/i18n";

const NOTE = "Courses/Bio/2026-03-02.md";
const LONG = "Bubble sort compares neighbours and swaps them whenever they are out of order, again and again, until nothing moves any more and the whole list is sorted from the smallest to the largest.";
const LAST = "One more thing, the midterm is on Friday.";
const section = (md: string, heading: string): string => md.split(`## ${heading}\n`)[1]?.split("\n## ")[0]?.trim() ?? "";

async function record(app: AppUnderTest): Promise<Panel> {
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording" && machine.recorder?.active);
	return panel;
}

describe("a last remark recorded after a long lecture", () => {
	it("does not cost the summary that was being written", async () => {
		let said = LONG;
		haveWhisper(() => said);
		let calls = 0;
		let release: () => void = () => undefined;
		const held = new Promise<void>((r) => (release = r));
		haveOllama(async () => {
			if (++calls === 1) await held;
			return "### In one sentence\nSorting.\n\n### Key points\n- Bubble sort [0:00]";
		});
		const app = await startPlugin();
		let panel = await record(app);
		for (let i = 0; i < 5; i++) {
			machine.recorder?.hear(speech(18));
			machine.recorder?.hear(silence(2));
		}
		await panel.press(t("panel.stop"));
		await until("the summary to be asked for", () => calls === 1);
		said = LAST;
		panel = await record(app);
		release();
		machine.recorder?.hear(speech(10));
		await panel.press(t("panel.stop"));
		await until("the end", () => ["done", "error"].includes(app.plugin.session.status));
		await tick(100);
		await app.command("catch-up-waiting").catch(() => undefined);
		await until("the list to be empty", () => app.plugin.waiting?.count === 0);
		await tick(50);
		const md = app.read(NOTE);
		expect(section(md, "Transcript")).toContain("Bubble sort compares");
		expect(section(md, "Transcript")).toContain("midterm");
		expect.soft(section(md, "Summary"), app.notices()).toContain("Sorting.");
		// By hand.
		app.clearNotices();
		app.open(NOTE);
		await app.command("summarize-lecture-note");
		await until("the summary by hand", () => !app.plugin.session.isBusy);
		await tick(50);
		expect.soft(app.notices()).not.toContain("too short");
		expect(section(app.read(NOTE), "Summary"), app.notices()).toContain("Sorting.");
		expect(JSON.stringify(requestsTo("/api/chat").at(-1)?.body)).toContain("midterm");
	});

	it("nor the one that waits for the battery", async () => {
		const battery = (page.battery = new FakeBattery(0.6));
		let said = LONG;
		haveWhisper(() => said);
		haveOllama("### In one sentence\nSorting.");
		const app = await startPlugin({ settings: { batterySummaryAtLeast: 80 } as never });
		await until("the battery", () => app.plugin.battery?.reading() !== null);
		let panel = await record(app);
		for (let i = 0; i < 5; i++) {
			machine.recorder?.hear(speech(18));
			machine.recorder?.hear(silence(2));
		}
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		said = LAST;
		panel = await record(app);
		machine.recorder?.hear(speech(10));
		await panel.press(t("panel.stop"));
		await until("the end", () => app.plugin.session.status === "done");
		battery.set(0.95, true);
		await app.command("catch-up-waiting");
		await until("the list to be empty", () => app.plugin.waiting?.count === 0);
		await tick(50);
		expect(section(app.read(NOTE), "Summary"), app.notices()).toContain("Sorting.");
	});
});

describe("the length of a transcript", () => {
	const part = (minutes: number): string => Array.from({ length: minutes }, (_, i) => `**[${i}:00]** ${LONG}`).join("\n\n");
	it("is that of all its recordings", () => {
		expect(tooShortToSummarize(part(80))).toBeNull();
		expect(tooShortToSummarize(`${part(80)}\n\n**[0:02]** ${LAST}`)).toBeNull();
		expect(transcriptLength(`${part(3)}\n\n**[0:00]** ${LAST}`).seconds).toBeGreaterThan(transcriptLength(part(3)).seconds);
	});
	it("two single paragraphs at 0:00 are two recordings", () => {
		const one = transcriptLength(`**[0:00]** ${LONG}`).seconds;
		expect(transcriptLength(`**[0:00]** ${LONG}\n\n**[0:00]** ${LONG}`).seconds).toBeCloseTo(2 * one, 5);
	});
	it("a mark written after its paragraph is no new recording", () => {
		// The student pressed the button before the first words: the line comes after them (renderTranscript).
		const said = `**[0:05]** ${LONG}`;
		expect(transcriptLength(`${said}\n\n**[0:03]** ⭐ Important`)).toEqual(transcriptLength(said));
		expect(transcriptLength(said).seconds).toBeLessThan(MIN_TRANSCRIPT_SEC);
	});
});
