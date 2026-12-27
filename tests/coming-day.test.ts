// A recording made today whose name has a coming day in it is today's.
import { describe, expect, it, vi } from "vitest";
import { startPlugin, tick, until } from "./plugin-app";
import { haveWhisper, machine } from "./fake-machine";
import { FakeEvent } from "./fake-dom";
import { recordingTime } from "../src/core/inbox";
import { toISODate } from "../src/core/notes";

const day = (name: string, now: string, modified = now): string => toISODate(recordingTime(name, new Date(`${modified}T10:52:00`).getTime(), new Date(`${now}T12:00:00`)).at);

describe("a recording named after a coming day", () => {
	it("is of the day it was made", () => {
		expect.soft(day("Midterm review Nov 20.m4a", "2026-10-15")).toBe("2026-10-15");
		expect.soft(day("Dec 4 presentation practice.m4a", "2026-10-15")).toBe("2026-10-15");
		expect.soft(day("Final Dec 14 what to learn.m4a", "2026-09-01")).toBe("2026-09-01");
	});
	it("a day gone by is still believed", () => {
		expect.soft(day("Dec 4 Bio.m4a", "2027-01-02")).toBe("2026-12-04");
		expect.soft(day("Nov 2 at 10-02 AM.m4a", "2027-01-02")).toBe("2026-11-02");
		expect.soft(day("Oct 14 Bio.m4a", "2027-03-20")).toBe("2026-10-14");
		expect.soft(day("Oct 14 Bio.m4a", "2027-05-20", "2026-10-14")).toBe("2026-10-14");
		expect.soft(day("Sep 30 Bio.m4a", "2026-10-15")).toBe("2026-09-30");
	});
	it("whole plugin: the panel files it under today", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-15T12:00:00") });
		haveWhisper((n) => `Words of part ${n}.`);
		machine.audio = 20;
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const panel = await app.panel();
		await panel.type("Bio");
		const input = panel.get("input.lc-file-input");
		Object.assign(input, { files: [new File([new Uint8Array([1, 2, 3])], "Midterm review Nov 20.m4a", { lastModified: new Date("2026-10-15T10:52:00").getTime() })] });
		input.dispatchEvent(new FakeEvent("change"));
		await until("the note", () => app.notices().includes("Note written"));
		await tick(50);
		expect(app.paths().filter((p) => /^Courses\/Bio\/\d.*\.md$/.test(p))).toEqual(["Courses/Bio/2026-10-15.md"]);
	});
});
