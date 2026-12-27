// Obsidian is closed: whisper-server, the summary that was being written, and the settings on the disk.
import { describe, expect, it, vi } from "vitest";
import { MANIFEST, page, startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { environment, Plugin } from "./obsidian-mock";
import { section } from "./notes-on-disk";
import { toISODate } from "../src/core/notes";

const TODAY = toISODate();
const NOTE = `Courses/Bio/${TODAY}.md`;
const SAID = "### In one sentence\n\nSorting lists.\n";
type Any = any;

const servers = (): Any[] => machine.started.filter((s: Any) => /whisper-server/.test(s.command) && s.running);

async function recordAndStop(): Promise<{ app: AppUnderTest; panel: Panel }> {
	haveWhisper((n) => `Sentence ${n} of the lecture, with enough words in it to be summarized.`);
	const app = await startPlugin({ files: {} });
	const panel = await app.panel();
	await panel.type("Bio");
	await panel.press(/^Record/);
	await until("recording", () => app.plugin.session.status === "recording");
	for (let i = 0; i < 12; i++) {
		machine.recorder?.hear(speech(25));
		await tick(30);
	}
	await panel.press(/^Stop/);
	return { app, panel };
}

describe("Obsidian quits", () => {
	it("whisper-server is stopped, and closing the window waits for nothing", async () => {
		haveOllama(SAID);
		const { app } = await recordAndStop();
		await until("done", () => !app.plugin.session.isBusy);
		expect(servers()).toHaveLength(1);
		const tasks: unknown[] = [];
		(app.app.workspace as Any).trigger("quit", { addPromise: (p: unknown) => tasks.push(p), add: (p: unknown) => tasks.push(p), isEmpty: () => tasks.length === 0 });
		await tick(50);
		expect(servers()).toEqual([]);
		expect(tasks).toEqual([]);
	});
});

const RUNNING = "lecture-companion-whisper-running";
const remembered = (app: AppUnderTest): Any => JSON.parse((app.app as Any).localStorage.get(RUNNING) ?? "null");

describe("the window is reloaded, or Obsidian crashes", () => {
	it("a reload stops whisper-server, and nothing is remembered of it", async () => {
		haveOllama(SAID);
		const { app } = await recordAndStop();
		await until("done", () => !app.plugin.session.isBusy);
		expect(servers()).toHaveLength(1);
		expect(remembered(app)).toEqual({ pid: 4001, url: "http://127.0.0.1:50000" });
		for (const fn of page.listeners.get("pagehide") ?? []) fn();
		await tick(20);
		expect(servers()).toEqual([]);
		expect(remembered(app)).toBeNull();
	});

	const left = { pid: 777, url: "http://127.0.0.1:50123" };
	it("the next start ends the one that a crash left behind", async () => {
		machine.processes.add(777);
		machine.whispers.add(left.url);
		const app = await startPlugin({ files: {}, local: { [RUNNING]: left } });
		await until("its end", () => !machine.processes.has(777));
		await tick(5);
		expect(remembered(app)).toBeNull();
	});

	it("one that is still loading its model is waited for", async () => {
		machine.processes.add(777);
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
		try {
			await startPlugin({ files: {}, local: { [RUNNING]: left } });
			await vi.advanceTimersByTimeAsync(20_000);
			expect(machine.processes.has(777)).toBe(true);
			machine.whispers.add(left.url);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(machine.processes.has(777)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("another program that has its number by now is left alone", async () => {
		machine.processes.add(777);
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
		try {
			const app = await startPlugin({ files: {}, local: { [RUNNING]: left } });
			await vi.advanceTimersByTimeAsync(120_000);
			expect(machine.processes.has(777)).toBe(true);
			expect(remembered(app)).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([["nothing", null], ["no number", { pid: "777", url: left.url }], ["every process", { pid: -1, url: left.url }], ["another computer", { pid: 777, url: "http://example.org:80" }]])("%s in the storage ends nothing", async (_what, stored) => {
		machine.processes.add(777);
		machine.whispers.add(left.url);
		await startPlugin({ files: {}, local: { [RUNNING]: stored } });
		await tick(50);
		expect(machine.processes.has(777)).toBe(true);
	});
});

describe("the summary after Stop", () => {
	it("Obsidian closed while it is being written: it is written after the next start", async () => {
		haveOllama(() => new Promise<string>(() => undefined));
		const { app, panel } = await recordAndStop();
		await until("summarizing", () => app.plugin.session.status === "summarizing", 20_000);
		await tick(20);
		// Nothing about a waiting lecture is said meanwhile.
		expect(panel.sees(".lc-queue")).toBe(false);
		const files: Record<string, string> = {};
		for (const [p, f] of (app.app.vault.adapter as Any).files) files[p] = typeof f.data === "string" ? f.data : "x";
		const local = Object.fromEntries([...(app.app as Any).localStorage].map(([k, v]: [string, string]) => [k, JSON.parse(v)]));
		environment.notices.length = 0;
		haveOllama(SAID);
		const saved = JSON.parse(files[`${MANIFEST.dir}/data.json`]!);
		delete files[`${MANIFEST.dir}/data.json`];
		vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
		try {
			const again = await startPlugin({ files, settings: saved, local });
			for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(15_000);
			expect(section(again.read(NOTE), "Summary")).toContain("Sorting lists.");
			expect(again.plugin.waiting?.list()).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("written: nothing is left on the list, and the model was asked once", async () => {
		let asked = 0;
		haveOllama(() => (asked++, SAID));
		const { app } = await recordAndStop();
		await until("done", () => app.plugin.session.status === "done", 20_000);
		await tick(200);
		expect(section(app.read(NOTE), "Summary")).toContain("Sorting lists.");
		expect(app.plugin.waiting?.list()).toEqual([]);
		expect(asked).toBe(1);
	});

	it("cancelled by the student: nothing is left on the list, and the model was asked once", async () => {
		let asked = 0;
		haveOllama(() => (asked++, new Promise<string>(() => undefined)));
		const { app } = await recordAndStop();
		await until("summarizing", () => app.plugin.session.status === "summarizing" && asked > 0, 20_000);
		app.plugin.session.cancelSummary();
		await until("done", () => !app.plugin.session.isBusy);
		await tick(200);
		expect(app.plugin.waiting?.list()).toEqual([]);
		expect(asked).toBe(1);
	});
});

describe("settings", () => {
	it("a data.json that cannot be read is kept beside the new one, and the student is told", async () => {
		const own = Plugin.prototype.loadData;
		// As Obsidian 1.16.2: undefined for a file it cannot read, null when there is none.
		Plugin.prototype.loadData = async function (this: Any) {
			try {
				return await own.call(this);
			} catch {
				return undefined;
			}
		};
		try {
			const bad = '{"canvasToken":"tok","manualCourses":"Bio\\nChem",\n<<<<<<< HEAD\n';
			const app = await startPlugin({ settings: null, before: (a: Any) => a.vault.adapter.put(`${MANIFEST.dir}/data.json`, bad) });
			await tick(100);
			const kept = [...(app.app.vault.adapter as Any).files.keys()].filter((p: string) => p.includes("data damaged"));
			expect(kept).toHaveLength(1);
			expect(app.read(kept[0])).toBe(bad);
			expect(app.notices()).toContain("could not read its settings");
		} finally {
			Plugin.prototype.loadData = own;
		}
	});

	it("the first start says nothing about damaged settings", async () => {
		const app = await startPlugin({ settings: null });
		await tick(100);
		expect(app.notices()).not.toContain("could not read its settings");
	});

	it("what another computer saved is taken over, not overwritten; during a lecture, after it", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: { manualCourses: "Bio", summarizeOnStop: false } });
		const sync = async (change: object): Promise<void> => {
			(app.app.vault.adapter as Any).put(`${MANIFEST.dir}/data.json`, JSON.stringify({ ...app.saved(), ...change }));
			await (app.plugin as Any).onExternalSettingsChange?.();
		};
		const held = app.plugin.settings;
		await sync({ manualCourses: "Bio\nChem", speechApiKey: "new-key" });
		await app.plugin.markMeeting("Chess club");
		expect(app.saved()).toMatchObject({ manualCourses: "Bio\nChem", speechApiKey: "new-key" });
		expect(app.plugin.settings).toBe(held);
		const panel = await app.panel();
		await panel.type("Bio");
		await panel.press(/^Record/);
		await until("recording", () => app.plugin.session.status === "recording");
		await sync({ whisperModel: "medium.en" });
		expect(app.plugin.settings.whisperModel).not.toBe("medium.en");
		await panel.press(/^Stop/);
		await until("done", () => !app.plugin.session.isBusy);
		await tick(50);
		expect(app.plugin.settings.whisperModel).toBe("medium.en");
	});
});
