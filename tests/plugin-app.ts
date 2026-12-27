// Starts the real plugin, all of it, in the Obsidian of obsidian-mock.ts, on the page of fake-dom.ts
// and the computer of fake-machine.ts, and does what a person does: runs commands, types, presses
// buttons, reads notices. Import this file before anything from ../src: it puts the stand-ins in place.
//
//	const app = await startPlugin({ files: { "Courses/Bio/2026-03-02.md": "…" }, settings: { flashcards: true } });
//	await app.command("make-flashcards");
//	expect(app.notices()).toContain("…");
//	expect(app.read("Courses/Bio/2026-03-02.md")).toContain("## Flashcards");

import { afterEach, beforeAll, beforeEach, expect, vi } from "vitest";

vi.mock("../src/node/deps", () => import("./fake-machine"));
vi.mock("../src/node/convert", () => import("./fake-machine"));
vi.mock("../src/recorder", async (original) => {
	const fake = await import("./fake-machine");
	return { ...(await original<typeof import("../src/recorder")>()), MicRecorder: fake.FakeRecorder, decodeAudioFile: fake.decodeAudioFile };
});

import { App, environment, Platform, requireApiVersion, resetEnvironment, type Modal, type Notice, type PluginSettingTab } from "./obsidian-mock";
import { type FakeElement, fakeDocument, freshPage, pageGlobals, type } from "./fake-dom";
import { ask, machine, resetMachine, toResponse, type Request, type System } from "./fake-machine";
import type LectureCompanionPlugin from "../src/main";
import type { LectureCompanionSettings } from "../src/settings";

export const MANIFEST = { id: "lecture-companion", name: "Lecture Companion", version: "9.9.9", dir: ".obsidian/plugins/lecture-companion" };

/** What the window was asked to do. */
export const page = {
	/** Addresses opened in the browser. */
	opened: [] as string[],
	/** What was copied; `clipboardError` has copying refused. */
	copied: [] as string[],
	clipboardError: "",
	/** Folders and files shown in the file manager. */
	revealed: [] as string[],
	/** The battery, as Chromium reports it; null: this computer says nothing about one. */
	battery: null as FakeBattery | null,
	/** False: no Electron (nothing can be shown in the file manager). */
	electron: true,
	listeners: new Map<string, Set<() => void>>(),
};

export class FakeBattery {
	private listeners = new Set<() => void>();
	constructor(
		public level: number,
		public charging = false,
	) {}
	addEventListener(_type: string, fn: () => void): void {
		this.listeners.add(fn);
	}
	removeEventListener(_type: string, fn: () => void): void {
		this.listeners.delete(fn);
	}
	set(level: number, charging = this.charging): void {
		Object.assign(this, { level, charging });
		for (const fn of [...this.listeners]) fn();
	}
	get listening(): number {
		return this.listeners.size;
	}
}

const realPlatform = { platform: process.platform, arch: process.arch };

/** The operating system the plugin believes it runs on. */
export function onSystem(platform: System, arch = "x64"): void {
	Object.assign(machine, { platform, arch, home: platform === "win32" ? "C:\\Users\\user" : platform === "darwin" ? "/Users/user" : "/home/user" });
	Object.defineProperty(process, "platform", { value: platform, configurable: true, enumerable: true });
	Object.defineProperty(process, "arch", { value: arch, configurable: true, enumerable: true });
	Object.assign(Platform, { isWin: platform === "win32", isMacOS: platform === "darwin", isLinux: platform === "linux" });
}

function installWindow(): void {
	freshPage();
	Object.assign(page, { opened: [], copied: [], clipboardError: "", revealed: [], battery: null, electron: true, listeners: new Map() });
	const navigator = {
		clipboard: {
			writeText: async (text: string) => {
				if (page.clipboardError) throw new Error(page.clipboardError);
				page.copied.push(text);
			},
		},
		getBattery: async () => page.battery,
		mediaDevices: {},
	};
	const window = {
		setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
		clearTimeout: (id?: number) => globalThis.clearTimeout(id),
		setInterval: (fn: () => void, ms?: number) => globalThis.setInterval(fn, ms),
		clearInterval: (id?: number) => globalThis.clearInterval(id),
		fetch: async (url: string, init?: RequestInit) => {
			const request: Request = { url, method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body: (init?.body as string) ?? "", signal: init?.signal };
			if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
			const gone = new Promise<never>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
			gone.catch(() => undefined);
			return toResponse(await Promise.race([ask(request), gone]), init?.signal);
		},
		open: (url: string) => void page.opened.push(url),
		require: (id: string) => {
			if (id === "os") return { homedir: () => machine.home };
			if (id !== "electron" || !page.electron) return undefined;
			return { shell: { openPath: async (p: string) => (page.revealed.push(p), ""), showItemInFolder: (p: string) => void page.revealed.push(p) } };
		},
		addEventListener: (type: string, fn: () => void) => void (page.listeners.get(type) ?? page.listeners.set(type, new Set()).get(type))?.add(fn),
		removeEventListener: (type: string, fn: () => void) => void page.listeners.get(type)?.delete(fn),
		navigator,
	};
	vi.stubGlobal("window", window);
	vi.stubGlobal("navigator", navigator);
	for (const [name, value] of Object.entries(pageGlobals())) vi.stubGlobal(name, value);
	// `requestUrl` does not throw on an error status when it is told not to; a dead server throws.
	environment.requestUrl = async (r) => {
		const body = r.body instanceof ArrayBuffer ? new TextDecoder("latin1").decode(r.body) : (r.body ?? "");
		const a = await ask({ url: r.url, method: r.method ?? "GET", headers: r.headers ?? {}, body });
		const text = a.text ?? (a.json === undefined ? "" : JSON.stringify(a.json));
		return { status: a.status ?? 200, headers: a.headers ?? {}, text, json: a.json, arrayBuffer: a.bytes ?? new TextEncoder().encode(text).buffer };
	};
}

let running: AppUnderTest | null = null;
const problems: unknown[] = [];
const onProblem = (err: unknown): void => void problems.push(err);

// Loading the whole plugin takes seconds on a busy computer: not at the expense of the first test.
beforeAll(async () => {
	installWindow();
	await import("../src/main");
}, 120_000);

beforeEach(() => {
	resetEnvironment();
	resetMachine();
	installWindow();
	onSystem("linux");
	problems.length = 0;
	process.on("unhandledRejection", onProblem);
});

afterEach(async () => {
	running?.unload();
	running = null;
	await tick(5);
	process.off("unhandledRejection", onProblem);
	Object.defineProperty(process, "platform", { value: realPlatform.platform, configurable: true, enumerable: true });
	Object.defineProperty(process, "arch", { value: realPlatform.arch, configurable: true, enumerable: true });
	vi.useRealTimers();
	vi.unstubAllGlobals();
	// A promise nobody waits for that fails is a bug the user would never hear of.
	expect(problems).toEqual([]);
});

/** Lets what was started go on. */
export async function tick(times = 20): Promise<void> {
	for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

/** Waits until something is true; says what it waited for when it does not come. */
export async function until(what: string, is: () => unknown, ms = 15_000): Promise<void> {
	const end = performance.now() + ms;
	while (!is()) {
		if (performance.now() > end) throw new Error(`waited ${ms} ms for: ${what}\nnotices: ${JSON.stringify(environment.notices.map((n) => n.said))}`);
		await new Promise((r) => setTimeout(r, 2));
	}
}

export interface StartOptions {
	/** The notes and other files of the vault, by path. */
	files?: Record<string, string | Uint8Array>;
	/** Saved settings on top of those of an install that is set up; null: the plugin was never here. */
	settings?: Partial<LectureCompanionSettings> | null;
	/** What this computer keeps for the vault (`loadLocalStorage`). */
	local?: Record<string, unknown>;
	/** False: Obsidian is still loading the vault. */
	ready?: boolean;
	/** Called with the app before the plugin is loaded. */
	before?: (app: App) => void;
	/**
	 * Obsidian was killed, and its local storage was not on the disk yet: the plugin's own file is newer. Left out: a file
	 * that is newer than `local` is from after the instant that a test starts again from, and is not there.
	 */
	lag?: boolean;
}

/** What an install has saved that is past its first run, so nothing is moved or shown at the start. */
export const SETTLED: Partial<LectureCompanionSettings> = { setupShown: true, courseNotesInFolders: true, courseLinksRepaired: true, lms: "none", showAdvanced: true };

export class AppUnderTest {
	constructor(
		readonly app: App,
		readonly plugin: LectureCompanionPlugin,
	) {}

	// ------------------------------------------------------------------ vault

	read(path: string): string {
		const data = this.app.vault.adapter.files.get(path)?.data;
		if (data === undefined) throw new Error(`there is no ${path}; there are: ${this.paths().join(", ")}`);
		return typeof data === "string" ? data : new TextDecoder().decode(data);
	}
	has(path: string): boolean {
		return this.app.vault.adapter.files.has(path);
	}
	/** The files of the vault, without the ones Obsidian hides. */
	paths(): string[] {
		return this.app.vault.getFiles().map((f) => f.path).sort();
	}
	async write(path: string, text: string): Promise<void> {
		const file = this.app.vault.getFileByPath(path);
		if (file) await this.app.vault.modify(file, text);
		else {
			await this.app.vault.adapter.mkdir(path.split("/").slice(0, -1).join("/"));
			await this.app.vault.create(path, text);
		}
	}
	/** The note is open. */
	open(path: string): void {
		this.app.workspace.activeFile = this.app.vault.getFileByPath(path);
		if (!this.app.workspace.activeFile) throw new Error(`there is no ${path}`);
	}
	/** What data.json holds now. */
	saved(): Partial<LectureCompanionSettings> {
		return JSON.parse(this.read(`${MANIFEST.dir}/data.json`)) as Partial<LectureCompanionSettings>;
	}

	// --------------------------------------------------------------- commands

	/** Whether the command is offered in the command palette now. */
	offers(id: string): boolean {
		const command = this.find(id);
		return command.checkCallback ? command.checkCallback(true) === true : true;
	}
	/** Runs a command as the palette or a hotkey does, and lets it go on. */
	async command(id: string, editor?: unknown): Promise<void> {
		const command = this.find(id);
		if (command.checkCallback) {
			if (command.checkCallback(true) !== true) throw new Error(`"${command.name}" is not offered now`);
			command.checkCallback(false);
		} else if (command.editorCallback) command.editorCallback(editor);
		else command.callback?.();
		await tick();
	}
	private find(id: string) {
		const command = this.app.commands.commands[`${MANIFEST.id}:${id}`];
		if (!command) throw new Error(`there is no command ${id}`);
		return command;
	}
	commandIds(): string[] {
		return Object.keys(this.app.commands.commands).map((id) => id.replace(`${MANIFEST.id}:`, ""));
	}

	// ----------------------------------------------------------------- screen

	/** Everything the notices said, one after the other. */
	notices(): string {
		return environment.notices.map((n) => n.said.join(" → ")).join("\n");
	}
	get lastNotice(): Notice {
		const last = environment.notices.at(-1);
		if (!last) throw new Error("there was no notice");
		return last;
	}
	/** A notice that stays until it is taken away, and was not. */
	stuckNotices(): string[] {
		return environment.notices.filter((n) => n.duration === 0 && !n.hidden).map((n) => n.text);
	}
	clearNotices(): void {
		environment.notices.length = 0;
	}
	/** The dialog on top. */
	get modal(): Modal {
		const top = environment.modals.at(-1);
		if (!top) throw new Error(`no dialog is open; notices: ${this.notices()}`);
		return top;
	}
	get modals(): Modal[] {
		return environment.modals;
	}
	get body(): FakeElement {
		return fakeDocument.body;
	}
	/** Presses the button that says (or, for an icon, is labelled) this, in the dialog on top or in `where`. */
	async press(label: string | RegExp, where: FakeElement = this.modal.modalEl): Promise<void> {
		this.button(label, where).click();
		await tick();
	}
	button(label: string | RegExp, where: FakeElement = this.modal.modalEl): FakeElement {
		const found = this.buttons(where).filter((b) => [b.textContent, b.getAttribute("aria-label") ?? ""].some((s) => (typeof label === "string" ? s === label : label.test(s))));
		if (found.length !== 1 || !found[0]) throw new Error(`${found.length} buttons say ${String(label)}; there are: ${this.buttons(where).map((b) => b.textContent || b.getAttribute("aria-label")).join(" | ")}`);
		if (found[0].disabled) throw new Error(`the button ${String(label)} is disabled`);
		return found[0];
	}
	/** The buttons that can be seen. */
	buttons(where: FakeElement = this.modal.modalEl): FakeElement[] {
		return where.querySelectorAll("button").filter((b) => b.closest(".is-hidden") === null);
	}
	/** Types into the control that matches. */
	async type(selector: string, value: string, where: FakeElement = this.modal.modalEl): Promise<void> {
		const el = where.querySelector(selector);
		if (!el) throw new Error(`nothing matches ${selector}`);
		type(el, value);
		await tick();
	}

	// ------------------------------------------------------- panel, settings

	/** The panel, opened if it is not. */
	async panel(): Promise<Panel> {
		const view = await this.plugin.activateView();
		if (!view) throw new Error("there is no panel");
		await tick();
		return new Panel(this, view.containerEl as unknown as FakeElement);
	}
	/** The plugin's settings tab, drawn. */
	settings(): SettingsPage {
		const tab = (this.plugin as unknown as { settingTabs: PluginSettingTab[] }).settingTabs[0];
		if (!tab) throw new Error("there is no settings tab");
		if (requireApiVersion("1.13.0")) tab.update();
		else tab.display();
		return new SettingsPage(tab);
	}

	/** Obsidian has loaded the vault. */
	async finishLoading(): Promise<void> {
		this.app.workspace.finishLoading();
		await tick();
	}
	unload(): void {
		(this.plugin as unknown as { unload(): void }).unload();
	}
}

/** The panel, by what is on it. */
export class Panel {
	constructor(
		private readonly t: AppUnderTest,
		readonly el: FakeElement,
	) {}
	get course(): FakeElement {
		return this.get("input.lc-course");
	}
	get date(): FakeElement {
		return this.get("input.lc-date");
	}
	get(selector: string): FakeElement {
		const el = this.el.querySelector(selector);
		if (!el) throw new Error(`the panel has no ${selector}`);
		return el;
	}
	text(selector: string): string {
		return this.get(selector).textContent;
	}
	sees(selector: string): boolean {
		return this.get(selector).closest(".is-hidden") === null;
	}
	async type(course: string, date?: string): Promise<void> {
		type(this.course, course);
		if (date) type(this.date, date);
		await tick();
	}
	async press(label: string | RegExp): Promise<void> {
		await this.t.press(label, this.el);
	}
	/** The labels of the buttons that are shown, with (off) behind one that cannot be pressed. */
	buttons(): string[] {
		return this.t.buttons(this.el).map((b) => `${b.getAttribute("aria-label") ?? b.textContent}${b.disabled || b.getAttribute("aria-disabled") === "true" ? " (off)" : ""}`);
	}
	/** Chooses an entry of the Import menu. */
	async import(title: string): Promise<void> {
		this.get("button[aria-haspopup=menu]").click();
		const item = environment.menus.at(-1)?.items.find((i) => i.title === title);
		if (!item) throw new Error(`the menu has no "${title}"`);
		item.run();
		await tick();
	}
}

export class SettingsPage {
	constructor(readonly tab: PluginSettingTab) {}
	get el(): FakeElement {
		return this.tab.containerEl;
	}
	rows(): string[] {
		return this.el.querySelectorAll(".setting-item").filter((r) => !r.hasClass("setting-item-heading")).map((r) => r.querySelector(".setting-item-name")?.textContent ?? "");
	}
	headings(): string[] {
		return this.el.querySelectorAll(".setting-item-heading").map((r) => r.textContent);
	}
	/** A row by its name; two sections have a "Model", so its heading can be given, too. */
	row(name: string, heading?: string): FakeElement {
		let section = "";
		const found = this.el.querySelectorAll(".setting-item").filter((r) => {
			if (r.hasClass("setting-item-heading")) section = r.textContent;
			return r.querySelector(".setting-item-name")?.textContent === name && !r.hasClass("setting-item-heading") && (heading === undefined || heading === section);
		});
		if (found.length !== 1 || !found[0]) throw new Error(`${found.length} settings are called "${name}"; there are: ${this.rows().join(" | ")}`);
		return found[0];
	}
	/** The control of a row: what is typed into, chosen from or switched. */
	control(name: string, heading?: string): FakeElement {
		const el = this.row(name, heading).querySelector("select, textarea, input, .checkbox-container");
		if (!el) throw new Error(`"${name}" has no control`);
		return el;
	}
	async set(name: string, value: string | boolean, heading?: string): Promise<void> {
		const el = this.control(name, heading);
		if (typeof value === "boolean") {
			if (el.hasClass("is-enabled") !== value) el.click();
		} else type(el, value);
		await tick();
	}
	value(name: string, heading?: string): string | boolean {
		const el = this.control(name, heading);
		return el.hasClass("checkbox-container") ? el.hasClass("is-enabled") : el.value;
	}
}

/** Starts the plugin in a vault with these files. */
export async function startPlugin(options: StartOptions = {}): Promise<AppUnderTest> {
	const app = new App();
	for (const [path, data] of Object.entries(options.files ?? {})) {
		await app.vault.adapter.mkdir(path.split("/").slice(0, -1).join("/"));
		app.vault.adapter.put(path, data);
	}
	for (const [key, value] of Object.entries(options.local ?? {})) app.saveLocalStorage(key, value);
	await app.vault.adapter.mkdir(MANIFEST.dir);
	if (options.settings !== null) app.vault.adapter.put(`${MANIFEST.dir}/data.json`, JSON.stringify({ ...SETTLED, ...options.settings }));
	options.before?.(app);
	if (!options.lag)
		for (const [path, text] of machine.copies) {
			const device = app.loadLocalStorage("lecture-companion-device") as { at?: number } | null;
			if (path.includes("/this-computer/remembered-") && (JSON.parse(text) as { at: number }).at > (device?.at ?? 0)) machine.copies.delete(path);
		}
	const { default: Plugin } = await import("../src/main");
	const plugin = new (Plugin as unknown as new (app: App, manifest: typeof MANIFEST) => LectureCompanionPlugin)(app, MANIFEST);
	running = new AppUnderTest(app, plugin);
	await plugin.onload();
	if (options.ready !== false) await running.finishLoading();
	return running;
}
