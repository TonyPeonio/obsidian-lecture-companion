// Stands in for the `obsidian` module under vitest: a working Obsidian in memory. A vault with
// files, folders and events, a metadata cache read from the notes, settings rows, dialogs and
// notices on a small page (fake-dom.ts). `tests/plugin-app.ts` starts the real plugin in it.
//
// It behaves like Obsidian where that has mattered: creating a file that exists or in a folder that
// does not throws, `rename` refuses a name that is taken (also one that differs only in case),
// files under `.obsidian` are not in the vault, and `fileManager.renameFile` stops for a dialog
// unless "Automatically update internal links" is on. Need something that is missing here? Add it
// as Obsidian does it (obsidian.d.ts, its documentation), not as the code under test uses it.

import { StateField } from "@codemirror/state";
import { FakeElement, fakeDocument, FakeEvent, FakeFragment, makeEl } from "./fake-dom";

/** What a test sets about the Obsidian it runs in; `resetEnvironment` puts it back. */
export const environment = {
	language: "en",
	apiVersion: "1.13.0",
	/** Every notice that was shown, in order. */
	notices: [] as Notice[],
	/** The dialogs that are open, the last one on top. */
	modals: [] as Modal[],
	menus: [] as Menu[],
	/** Answers `requestUrl`; without it a request fails the test. */
	requestUrl: null as null | ((request: RequestUrlParam) => Promise<unknown>),
	/** What `loadPdfJs` gives. */
	pdfJs: null as unknown,
	/** Markdown that was rendered, by element. */
	rendered: [] as { markdown: string; sourcePath: string }[],
};

export function resetEnvironment(): void {
	Object.assign(environment, { language: "en", apiVersion: "1.13.0", notices: [], modals: [], menus: [], requestUrl: null, pdfJs: null, rendered: [] });
	Object.assign(Platform, { isDesktopApp: true, isWin: false, isMacOS: false, isLinux: true });
}

let clock = 0;
/** The time a file is written: never the same twice, as on a disk. A test that sets the date back starts from there. */
function tick(): number {
	const now = Date.now();
	clock = now > clock || clock - now > 1000 ? now : clock + 1;
	return clock;
}

// ------------------------------------------------------------------ events

export interface EventRef {
	off(): void;
}

export class Events {
	private handlers = new Map<string, Set<(...args: never[]) => unknown>>();
	on(name: string, callback: (...args: never[]) => unknown): EventRef {
		const set = this.handlers.get(name) ?? new Set();
		set.add(callback);
		this.handlers.set(name, set);
		return { off: () => void set.delete(callback) };
	}
	offref(ref: EventRef): void {
		ref.off();
	}
	trigger(name: string, ...args: unknown[]): void {
		for (const handler of [...(this.handlers.get(name) ?? [])]) (handler as (...a: unknown[]) => unknown)(...args);
	}
	/** How many handlers listen: to see that an unloaded plugin leaves none. */
	listening(): number {
		return [...this.handlers.values()].reduce((n, set) => n + set.size, 0);
	}
}

export class Component {
	private cleanups: (() => unknown)[] = [];
	register(cb: () => unknown): void {
		this.cleanups.push(cb);
	}
	registerEvent(ref: EventRef): void {
		this.register(() => ref.off());
	}
	registerInterval(id: number): number {
		this.register(() => clearInterval(id));
		return id;
	}
	registerDomEvent(el: FakeElement, type: string, fn: (e: FakeEvent) => unknown): void {
		el.addEventListener(type, fn);
		this.register(() => el.removeEventListener(type, fn));
	}
	addChild<T extends Component>(child: T): T {
		this.register(() => child.unload());
		return child;
	}
	unload(): void {
		this.onunload();
		while (this.cleanups.length) this.cleanups.pop()?.();
	}
	onunload(): void {}
}

// ------------------------------------------------------------------- files

export interface FileStats {
	ctime: number;
	mtime: number;
	size: number;
}

export class TAbstractFile {
	path = "";
	name = "";
	parent: TFolder | null = null;
}
export class TFile extends TAbstractFile {
	basename = "";
	extension = "";
	stat: FileStats = { ctime: 0, mtime: 0, size: 0 };
}
export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
	isRoot(): boolean {
		return this.path === "/";
	}
}

type Data = string | Uint8Array;
const bytesOf = (data: Data): Uint8Array => (typeof data === "string" ? new TextEncoder().encode(data) : data);
const parentOf = (path: string): string => path.split("/").slice(0, -1).join("/");
const nameOf = (path: string): string => path.split("/").pop() ?? path;
const hidden = (path: string): boolean => path.split("/").some((part) => part.startsWith("."));
/** Files of other kinds are not in the vault's list (Obsidian's "Detect all file extensions" is off). */
const KNOWN = /\.(?:md|canvas|base|pdf|png|jpe?g|gif|svg|webp|avif|bmp|webm|ogg|oga|opus|m4a|mp3|wav|flac|3gp|aac|mp4|mov|mkv|ogv|pptx?|docx?)$/i;

/** The files on the disk, the ones Obsidian hides included. */
export class FileSystemAdapter {
	readonly files = new Map<string, { data: Data; ctime: number; mtime: number }>();
	readonly folders = new Set<string>();
	/** Paths that cannot be read or written, by a part of the path: a file a sync tool holds, a full disk. */
	readonly broken = { read: new Set<string>(), write: new Set<string>() };
	changed: (path: string) => void = () => undefined;

	constructor(private base = "/vault") {}

	private guard(what: "read" | "write", path: string): void {
		for (const part of this.broken[what]) if (path.includes(part)) throw new Error(`EBUSY: resource busy or locked, ${what === "read" ? "open" : "write"} '${path}'`);
	}
	getBasePath(): string {
		return this.base;
	}
	getName(): string {
		return nameOf(this.base);
	}
	getFullPath(path: string): string {
		return `${this.base}/${path}`;
	}
	async exists(path: string): Promise<boolean> {
		return this.files.has(normalizePath(path)) || this.folders.has(normalizePath(path));
	}
	async stat(path: string): Promise<({ type: "file" | "folder" } & FileStats) | null> {
		const file = this.files.get(normalizePath(path));
		if (file) return { type: "file", ctime: file.ctime, mtime: file.mtime, size: bytesOf(file.data).byteLength };
		return this.folders.has(normalizePath(path)) ? { type: "folder", ctime: 0, mtime: 0, size: 0 } : null;
	}
	private get(path: string): Data {
		const p = normalizePath(path);
		this.guard("read", p);
		const file = this.files.get(p);
		if (!file) throw new Error(`ENOENT: no such file or directory, open '${p}'`);
		return file.data;
	}
	async read(path: string): Promise<string> {
		const data = this.get(path);
		return typeof data === "string" ? data : new TextDecoder().decode(data);
	}
	async readBinary(path: string): Promise<ArrayBuffer> {
		return new Uint8Array(bytesOf(this.get(path))).buffer;
	}
	put(path: string, data: Data): void {
		const p = normalizePath(path);
		this.guard("write", p);
		if (parentOf(p) && !this.folders.has(parentOf(p))) throw new Error(`ENOENT: no such file or directory, open '${p}'`);
		const now = tick();
		this.files.set(p, { data, ctime: this.files.get(p)?.ctime ?? now, mtime: now });
		this.changed(p);
	}
	async write(path: string, data: string): Promise<void> {
		this.put(path, data);
	}
	async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
		this.put(path, new Uint8Array(data.slice(0)));
	}
	async append(path: string, data: string): Promise<void> {
		this.put(path, (this.files.has(normalizePath(path)) ? await this.read(path) : "") + data);
	}
	async appendBinary(path: string, data: ArrayBuffer): Promise<void> {
		const before = bytesOf(this.files.get(normalizePath(path))?.data ?? "");
		const all = new Uint8Array(before.byteLength + data.byteLength);
		all.set(before);
		all.set(new Uint8Array(data), before.byteLength);
		this.put(path, all);
	}
	async mkdir(path: string): Promise<void> {
		const parts = normalizePath(path).split("/");
		parts.forEach((_, i) => {
			const dir = parts.slice(0, i + 1).join("/");
			if (dir && !this.folders.has(dir)) {
				this.folders.add(dir);
				this.changed(dir);
			}
		});
	}
	async list(path: string): Promise<{ files: string[]; folders: string[] }> {
		const p = normalizePath(path);
		if (p && !this.folders.has(p)) throw new Error(`ENOENT: no such file or directory, scandir '${p}'`);
		return { files: [...this.files.keys()].filter((f) => parentOf(f) === p), folders: [...this.folders].filter((f) => parentOf(f) === p) };
	}
	drop(path: string): void {
		const p = normalizePath(path);
		for (const f of [...this.files.keys()]) if (f === p || f.startsWith(`${p}/`)) this.files.delete(f);
		for (const f of [...this.folders]) if (f === p || f.startsWith(`${p}/`)) this.folders.delete(f);
	}
	async remove(path: string): Promise<void> {
		if (!this.files.has(normalizePath(path))) throw new Error(`ENOENT: no such file or directory, unlink '${path}'`);
		this.drop(path);
		this.changed(normalizePath(path));
	}
	async rmdir(path: string, recursive: boolean): Promise<void> {
		const inside = await this.list(path);
		if (!recursive && inside.files.length + inside.folders.length > 0) throw new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`);
		this.drop(path);
		this.changed(normalizePath(path));
	}
	move(from: string, to: string): void {
		this.guard("write", from);
		const rename = (p: string): string => (p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
		for (const [p, file] of [...this.files]) {
			if (rename(p) === p) continue;
			this.files.delete(p);
			this.files.set(rename(p), file);
		}
		for (const p of [...this.folders]) {
			if (rename(p) === p) continue;
			this.folders.delete(p);
			this.folders.add(rename(p));
		}
	}
}

export class Vault extends Events {
	readonly configDir = ".obsidian";
	readonly adapter: FileSystemAdapter;
	/** Obsidian's own settings, as `getConfig` reads them. */
	readonly config: Record<string, unknown> = { alwaysUpdateLinks: false };
	private readonly root = Object.assign(new TFolder(), { path: "/", name: "" });
	private readonly index = new Map<string, TAbstractFile>([["/", this.root]]);

	constructor(base?: string) {
		super();
		this.adapter = new FileSystemAdapter(base);
		// What is written beside the vault's own methods (the adapter, another program) shows up, too.
		this.adapter.changed = (path) => this.notice(path);
	}

	getConfig(key: string): unknown {
		return this.config[key];
	}

	/** The disk changed at `path`: the vault's list follows, and says so. */
	private notice(path: string): void {
		if (hidden(path)) return;
		const known = this.index.get(path);
		const file = this.adapter.files.get(path);
		if (file && known instanceof TFile) {
			known.stat = this.stats(path);
			this.trigger("modify", known);
		} else if (file) {
			if (!KNOWN.test(path)) return;
			this.add(Object.assign(new TFile(), { path, name: nameOf(path), basename: nameOf(path).replace(/\.[^.]*$/, ""), extension: path.split(".").pop() ?? "", stat: this.stats(path) }));
		} else if (this.adapter.folders.has(path)) {
			if (!known) this.add(Object.assign(new TFolder(), { path, name: nameOf(path) }));
		} else if (known) this.forget(known);
	}
	private stats(path: string): FileStats {
		const f = this.adapter.files.get(path);
		return { ctime: f?.ctime ?? 0, mtime: f?.mtime ?? 0, size: bytesOf(f?.data ?? "").byteLength };
	}
	private add(item: TAbstractFile): void {
		const parent = this.index.get(parentOf(item.path) || "/");
		if (!(parent instanceof TFolder)) throw new Error(`no folder for ${item.path}`);
		item.parent = parent;
		parent.children.push(item);
		this.index.set(item.path, item);
		this.trigger("create", item);
	}
	private forget(item: TAbstractFile): void {
		if (item instanceof TFolder) for (const child of [...item.children]) this.forget(child);
		this.index.delete(item.path);
		if (item.parent) item.parent.children = item.parent.children.filter((c) => c !== item);
		this.trigger("delete", item);
	}

	getRoot(): TFolder {
		return this.root;
	}
	getAbstractFileByPath(path: string): TAbstractFile | null {
		return this.index.get(path) ?? null;
	}
	getFileByPath(path: string): TFile | null {
		const f = this.index.get(path);
		return f instanceof TFile ? f : null;
	}
	getFolderByPath(path: string): TFolder | null {
		const f = this.index.get(path);
		return f instanceof TFolder ? f : null;
	}
	getAllLoadedFiles(): TAbstractFile[] {
		return [...this.index.values()];
	}
	getFiles(): TFile[] {
		return this.getAllLoadedFiles().filter((f): f is TFile => f instanceof TFile);
	}
	getMarkdownFiles(): TFile[] {
		return this.getFiles().filter((f) => f.extension === "md");
	}
	getResourcePath(file: TFile): string {
		return `app://local${this.adapter.getFullPath(file.path)}?${file.stat.mtime}`;
	}

	private free(path: string): string {
		const p = normalizePath(path);
		if (/[\\:*?"<>|]/.test(p)) throw new Error(`File name cannot contain any of the following characters: \\ / : * ? " < > |`);
		if (this.taken(p)) throw new Error("File already exists.");
		return p;
	}
	/** Windows and macOS see names that differ only in case as one. */
	private taken(path: string): boolean {
		const want = path.toLowerCase();
		return [...this.adapter.files.keys(), ...this.adapter.folders].some((p) => p.toLowerCase() === want);
	}
	async create(path: string, data: string): Promise<TFile> {
		const p = this.free(path);
		this.adapter.put(p, data);
		return this.index.get(p) as TFile;
	}
	async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
		const p = this.free(path);
		this.adapter.put(p, new Uint8Array(data.slice(0)));
		return this.index.get(p) as TFile;
	}
	async createFolder(path: string): Promise<TFolder> {
		const p = normalizePath(path);
		if (this.taken(p)) throw new Error("Folder already exists.");
		await this.adapter.mkdir(p);
		return this.index.get(p) as TFolder;
	}
	private here(file: TFile): string {
		if (this.index.get(file.path) !== file) throw new Error(`ENOENT: no such file or directory, open '${file.path}'`);
		return file.path;
	}
	async read(file: TFile): Promise<string> {
		return this.adapter.read(this.here(file));
	}
	async cachedRead(file: TFile): Promise<string> {
		return this.adapter.read(this.here(file));
	}
	async readBinary(file: TFile): Promise<ArrayBuffer> {
		return this.adapter.readBinary(this.here(file));
	}
	async modify(file: TFile, data: string): Promise<void> {
		this.adapter.put(this.here(file), data);
	}
	async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
		this.adapter.put(this.here(file), new Uint8Array(data.slice(0)));
	}
	/** Reads, changes and writes in one step: nothing comes between. */
	async process(file: TFile, change: (data: string) => string): Promise<string> {
		await this.adapter.read(this.here(file));
		// As it is now: Obsidian does one thing after the other with a file, so nothing written meanwhile is lost.
		const { data } = this.adapter.files.get(this.here(file)) as { data: Data };
		const before = typeof data === "string" ? data : new TextDecoder().decode(data);
		const after = change(before);
		if (typeof after !== "string") throw new Error("Vault.process: the function has to return the text, and not a promise");
		if (after !== before) this.adapter.put(this.here(file), after);
		return after;
	}
	async rename(file: TAbstractFile, to: string): Promise<void> {
		const from = file.path;
		const dest = normalizePath(to);
		if (this.index.get(from) !== file) throw new Error(`ENOENT: no such file or directory, rename '${from}'`);
		if (this.taken(dest)) throw new Error("Destination file already exists!");
		const parent = this.index.get(parentOf(dest) || "/");
		if (!(parent instanceof TFolder)) throw new Error(`ENOENT: no such file or directory, rename '${from}' -> '${dest}'`);
		this.adapter.move(from, dest);
		const moved: [TAbstractFile, string][] = [];
		const walk = (item: TAbstractFile, path: string): void => {
			moved.push([item, item.path]);
			this.index.delete(item.path);
			item.path = path;
			item.name = nameOf(path);
			if (item instanceof TFile) Object.assign(item, { basename: item.name.replace(/\.[^.]*$/, ""), extension: item.name.split(".").pop() ?? "" });
			this.index.set(path, item);
			if (item instanceof TFolder) for (const child of item.children) walk(child, `${path}/${child.name}`);
		};
		if (file.parent) file.parent.children = file.parent.children.filter((c) => c !== file);
		file.parent = parent;
		parent.children.push(file);
		walk(file, dest);
		for (const [item, old] of moved) this.trigger("rename", item, old);
	}
	async delete(file: TAbstractFile): Promise<void> {
		if (this.index.get(file.path) !== file) throw new Error(`ENOENT: no such file or directory, unlink '${file.path}'`);
		this.adapter.drop(file.path);
		this.forget(file);
	}
	async trash(file: TAbstractFile): Promise<void> {
		await this.delete(file);
	}
}

// ---------------------------------------------------------------- metadata

interface Position {
	start: { line: number };
	end: { line: number };
}
export interface CachedMetadata {
	frontmatter?: Record<string, unknown>;
	sections?: { type: string; position: Position }[];
	headings?: { heading: string; level: number; position: Position }[];
	links?: { link: string; original: string; position: Position }[];
	embeds?: { link: string; original: string; position: Position }[];
}

/** The properties of a note: `key: value`, lists as `- item` or `[a, b]`. Enough for what the plugin writes. */
export function parseProperties(md: string): { properties: Record<string, unknown> | null; body: string } {
	const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(md);
	if (!m) return { properties: null, body: md };
	const scalar = (raw: string): unknown => {
		const v = raw.trim();
		if (v === "" || v === "null") return null;
		if (v === "true" || v === "false") return v === "true";
		if (/^"(?:[^"\\]|\\.)*"$/.test(v)) return JSON.parse(v) as string;
		if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
		if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
		if (/^\[.*\]$/.test(v) && !v.startsWith("[[")) return v.slice(1, -1).split(",").map(scalar);
		return v;
	};
	const properties: Record<string, unknown> = {};
	let key = "";
	for (const line of (m[1] ?? "").split("\n")) {
		const item = /^\s*-\s+(.*)$/.exec(line);
		const pair = /^([^\s:][^:]*):(?:\s+(.*))?$/.exec(line);
		if (item && key) properties[key] = [...(Array.isArray(properties[key]) ? (properties[key] as unknown[]) : []), scalar(item[1] ?? "")];
		else if (pair) properties[(key = pair[1] ?? "")] = scalar(pair[2] ?? "");
	}
	return { properties, body: md.slice(m[0].length) };
}

function writeProperties(properties: Record<string, unknown>): string {
	const scalar = (v: unknown): string => {
		if (typeof v !== "string") return String(v);
		return v === "" || /^[\s[\]{}"'#&*!|>%@`-]|: |:$| #|^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(v) ? JSON.stringify(v) : v;
	};
	const lines = Object.entries(properties).flatMap(([k, v]) => (Array.isArray(v) ? [`${k}:`, ...v.map((i) => `  - ${scalar(i)}`)] : [`${k}: ${scalar(v)}`]));
	return lines.length ? `---\n${lines.join("\n")}\n---\n` : "";
}

/** The blocks of a note, by their lines. As in Obsidian, a line right under a callout, a quote or a list still belongs to it. */
function sectionsOf(md: string): NonNullable<CachedMetadata["sections"]> {
	const out: NonNullable<CachedMetadata["sections"]> = [];
	let open: { type: string; position: Position } | undefined;
	md.split("\n").forEach((line, number) => {
		const begin = (type: string): void => {
			out.push((open = { type, position: { start: { line: number }, end: { line: number } } }));
		};
		const isFence = /^\s*(```|~~~)/.test(line);
		if (open?.type === "yaml" || open?.type === "code") {
			open.position.end.line = number;
			if (open.type === "yaml" ? line === "---" : isFence) open = undefined;
		} else if (number === 0 && line === "---") begin("yaml");
		else if (isFence) begin("code");
		else if (!line.trim()) open = undefined;
		else if (/^#{1,6}\s/.test(line)) {
			begin("heading");
			open = undefined;
		} else if (/^\s*>/.test(line) && !/^(callout|blockquote)$/.test(open?.type ?? "")) begin(/^\s*>\s*\[!/.test(line) ? "callout" : "blockquote");
		else if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line) && open?.type !== "list") begin("list");
		else if (open) open.position.end.line = number;
		else begin("paragraph");
	});
	return out;
}

export class MetadataCache extends Events {
	/** Notes Obsidian has not got round to yet: `getFileCache` gives null and no link of theirs is known. */
	readonly unindexed = new Set<string>();
	constructor(private vault: Vault) {
		super();
	}
	private text(path: string): string {
		const data = this.vault.adapter.files.get(path)?.data;
		return typeof data === "string" ? data : "";
	}
	getCache(path: string): CachedMetadata | null {
		const file = this.vault.getFileByPath(path);
		return file ? this.getFileCache(file) : null;
	}
	getFileCache(file: TFile): CachedMetadata | null {
		if (this.unindexed.has(file.path) || !this.vault.adapter.files.has(file.path)) return null;
		if (file.extension !== "md") return {};
		const md = this.text(file.path);
		const { properties } = parseProperties(md);
		const headings: CachedMetadata["headings"] = [];
		const links: NonNullable<CachedMetadata["links"]> = [];
		const embeds: NonNullable<CachedMetadata["embeds"]> = [];
		md.split("\n").forEach((line, number) => {
			const position = { start: { line: number }, end: { line: number } };
			const h = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
			if (h) headings.push({ heading: h[2] ?? "", level: h[1]?.length ?? 1, position });
			for (const m of line.matchAll(/(!?)\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|(!?)\[[^\]]*\]\(<?([^)>\s]+)>?\)/g)) {
				const link = m[2] ?? decodeURI(m[4] ?? "");
				if (/^[a-z]+:\/\//i.test(link)) continue;
				(m[1] || m[3] ? embeds : links).push({ link, original: m[0], position });
			}
		});
		return { ...(properties ? { frontmatter: properties } : {}), ...(headings.length ? { headings } : {}), ...(links.length ? { links } : {}), ...(embeds.length ? { embeds } : {}), sections: sectionsOf(md) };
	}
	/** The file a link means: its full path, else a file of that name, the nearest to the note first. */
	getFirstLinkpathDest(linkpath: string, sourcePath: string): TFile | null {
		const want = linkpath.toLowerCase();
		if (!want) return this.vault.getFileByPath(sourcePath);
		const files = this.vault.getFiles();
		const is = (f: TFile, w: string): boolean => f.path.toLowerCase() === w || f.path.toLowerCase() === `${w}.md`;
		const exact = files.find((f) => is(f, want));
		if (exact) return exact;
		const near = parentOf(sourcePath);
		const byName = files.filter((f) => `/${f.path.toLowerCase()}`.endsWith(`/${want}`) || `/${f.path.toLowerCase()}`.endsWith(`/${want}.md`));
		return byName.sort((a, b) => Number(!a.path.startsWith(near)) - Number(!b.path.startsWith(near)) || a.path.length - b.path.length)[0] ?? null;
	}
	private links(resolved: boolean): Record<string, Record<string, number>> {
		const out: Record<string, Record<string, number>> = {};
		for (const file of this.vault.getMarkdownFiles()) {
			const cache = this.getFileCache(file);
			if (!cache) continue;
			const here: Record<string, number> = (out[file.path] = {});
			for (const { link } of [...(cache.links ?? []), ...(cache.embeds ?? [])]) {
				const target = getLinkpath(link);
				const dest = this.getFirstLinkpathDest(target, file.path);
				if (dest && resolved) here[dest.path] = (here[dest.path] ?? 0) + 1;
				if (!dest && !resolved) here[target] = (here[target] ?? 0) + 1;
			}
		}
		return out;
	}
	get resolvedLinks(): Record<string, Record<string, number>> {
		return this.links(true);
	}
	get unresolvedLinks(): Record<string, Record<string, number>> {
		return this.links(false);
	}
}

export class FileManager {
	/** What went to the trash. */
	readonly trashed: string[] = [];
	constructor(private app: App) {}

	async processFrontMatter(file: TFile, change: (fm: Record<string, unknown>) => void): Promise<void> {
		await this.app.vault.process(file, (md) => {
			const { properties, body } = parseProperties(md);
			const fm = properties ?? {};
			change(fm);
			return writeProperties(fm) + body;
		});
	}
	/** Rewrites the links to it, as Obsidian does with "Automatically update internal links" on. Off, it asks. */
	async renameFile(file: TAbstractFile, to: string): Promise<void> {
		const { vault, metadataCache } = this.app;
		if (vault.config.alwaysUpdateLinks !== true) throw new Error(`Obsidian would stop here and ask "Update links?" (${file.path})`);
		const from = file.path;
		const linkers = Object.entries(metadataCache.resolvedLinks)
			.map(([source, targets]) => ({ source: vault.getFileByPath(source), targets: Object.keys(targets).filter((t) => t === from || t.startsWith(`${from}/`)) }))
			.filter((l) => l.targets.length > 0);
		const before = new Map(linkers.map(({ source }) => [source, source ? metadataCache.getFileCache(source) : null]));
		const dests = new Map(linkers.flatMap(({ source }) => [...(before.get(source)?.links ?? []), ...(before.get(source)?.embeds ?? [])].map((l) => [`${source?.path}\n${l.link}`, metadataCache.getFirstLinkpathDest(getLinkpath(l.link), source?.path ?? "")] as const)));
		const keys = new Map(linkers.map(({ source }) => [source, source?.path]));
		await vault.rename(file, to);
		for (const { source, targets } of linkers) {
			if (!source) continue;
			for (const l of [...(before.get(source)?.links ?? []), ...(before.get(source)?.embeds ?? [])]) {
				const dest = dests.get(`${keys.get(source)}\n${l.link}`);
				if (!dest || !targets.some((t) => (to + t.slice(from.length)) === dest.path)) continue;
				const target = getLinkpath(l.link);
				const full = dest.path.replace(/\.md$/, "");
				const fresh = target.includes("/") ? full : full.split("/").pop();
				await vault.process(source, (md) => md.split(l.original).join(l.original.replace(target, fresh ?? "")));
			}
		}
	}
	async trashFile(file: TAbstractFile): Promise<void> {
		this.trashed.push(file.path);
		await this.app.vault.delete(file);
	}
	/** Obsidian's default: the vault's top folder, with a number when the name is taken. */
	async getAvailablePathForAttachment(filename: string): Promise<string> {
		const dot = filename.lastIndexOf(".");
		for (let n = 0; ; n++) {
			const path = n ? `${filename.slice(0, dot)} ${n}${filename.slice(dot)}` : filename;
			if (!this.app.vault.getAbstractFileByPath(path)) return path;
		}
	}
}

// --------------------------------------------------------------- workspace

export class WorkspaceLeaf {
	view: ItemView | { getViewType(): string } = { getViewType: () => "empty" };
	constructor(readonly app: App) {}
	async setViewState(state: { type: string; active?: boolean }): Promise<void> {
		const create = this.app.viewCreators.get(state.type);
		if (!create) throw new Error(`no view of the type ${state.type} is registered`);
		const view = create(this);
		this.view = view;
		if (view instanceof ItemView) await view.onOpen();
	}
	async openFile(file: TFile): Promise<void> {
		this.app.workspace.activeFile = file;
	}
	async detach(): Promise<void> {
		if (this.view instanceof ItemView) {
			await this.view.onClose();
			this.view.unload();
			this.view.containerEl.remove();
		}
		this.app.workspace.leaves = this.app.workspace.leaves.filter((l) => l !== this);
	}
}

export class Workspace extends Events {
	leaves: WorkspaceLeaf[] = [];
	activeFile: TFile | null = null;
	activeEditor: { editor?: unknown; file?: TFile | null } | null = null;
	layoutReady = false;
	revealed: WorkspaceLeaf | null = null;
	private waiting: (() => unknown)[] = [];
	constructor(private app: App) {
		super();
	}
	getActiveFile(): TFile | null {
		return this.activeFile;
	}
	getLeavesOfType(type: string): WorkspaceLeaf[] {
		return this.leaves.filter((l) => l.view.getViewType() === type);
	}
	getRightLeaf(): WorkspaceLeaf | null {
		const leaf = new WorkspaceLeaf(this.app);
		this.leaves.push(leaf);
		return leaf;
	}
	getLeaf(): WorkspaceLeaf {
		return this.leaves.find((l) => !(l.view instanceof ItemView)) ?? (this.getRightLeaf() as WorkspaceLeaf);
	}
	async revealLeaf(leaf: WorkspaceLeaf): Promise<void> {
		this.revealed = leaf;
	}
	onLayoutReady(callback: () => unknown): void {
		if (this.layoutReady) callback();
		else this.waiting.push(callback);
	}
	/** Obsidian has loaded the vault. */
	finishLoading(): void {
		this.layoutReady = true;
		for (const callback of this.waiting.splice(0)) callback();
	}
}

export class App {
	readonly vault: Vault;
	readonly metadataCache: MetadataCache;
	readonly fileManager = new FileManager(this);
	readonly workspace = new Workspace(this);
	readonly viewCreators = new Map<string, (leaf: WorkspaceLeaf) => ItemView>();
	readonly commands = { commands: {} as Record<string, Command> };
	readonly plugins = { plugins: {} as Record<string, { api?: unknown } | undefined> };
	/** What `app.setting` was asked to show. */
	readonly setting = { shown: [] as string[], open: (): void => undefined, openTabById: (id: string): void => void this.setting.shown.push(id) };
	readonly localStorage = new Map<string, string>();
	constructor(base?: string) {
		this.vault = new Vault(base);
		this.metadataCache = new MetadataCache(this.vault);
	}
	/** Only what survives as JSON comes back, as from the real one. */
	loadLocalStorage(key: string): unknown {
		const raw = this.localStorage.get(key);
		return raw === undefined ? null : (JSON.parse(raw) as unknown);
	}
	saveLocalStorage(key: string, value: unknown): void {
		if (value === null || value === undefined) this.localStorage.delete(key);
		else this.localStorage.set(key, JSON.stringify(value));
	}
}

// ------------------------------------------------------------------ plugin

export interface Command {
	id: string;
	name: string;
	callback?: () => unknown;
	checkCallback?: (checking: boolean) => boolean | void;
	editorCallback?: (editor: unknown, view?: unknown) => unknown;
}

export class Plugin extends Component {
	readonly settingTabs: PluginSettingTab[] = [];
	readonly ribbon: { icon: string; title: string; el: FakeElement }[] = [];
	readonly statusBar: FakeElement[] = [];
	readonly postProcessors: ((el: FakeElement, ctx: { sourcePath: string }) => unknown)[] = [];
	readonly editorExtensions: unknown[] = [];
	constructor(
		readonly app: App,
		readonly manifest: { id: string; name: string; version: string; dir?: string },
	) {
		super();
	}
	private dataPath(): string {
		return `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/data.json`;
	}
	async loadData(): Promise<unknown> {
		// As Obsidian 1.16.2: null when there is no file, undefined when it cannot be read (the error goes to the console).
		if (!(await this.app.vault.adapter.exists(this.dataPath()))) return null;
		try {
			return JSON.parse(await this.app.vault.adapter.read(this.dataPath())) as unknown;
		} catch {
			return undefined;
		}
	}
	async saveData(data: unknown): Promise<void> {
		await this.app.vault.adapter.mkdir(parentOf(this.dataPath()));
		await this.app.vault.adapter.write(this.dataPath(), JSON.stringify(data, null, 2));
	}
	addCommand(command: Command): Command {
		const id = `${this.manifest.id}:${command.id}`;
		if (this.app.commands.commands[id]) throw new Error(`the command ${id} is there already`);
		this.app.commands.commands[id] = command;
		this.register(() => delete this.app.commands.commands[id]);
		return command;
	}
	addRibbonIcon(icon: string, title: string, callback: () => unknown): FakeElement {
		const el = makeEl("div");
		el.addEventListener("click", callback);
		this.ribbon.push({ icon, title, el });
		return el;
	}
	registerView(type: string, create: (leaf: WorkspaceLeaf) => ItemView): void {
		this.app.viewCreators.set(type, create);
		// Switched off: Obsidian closes the plugin's panels with it.
		this.register(() => {
			this.app.viewCreators.delete(type);
			for (const leaf of this.app.workspace.getLeavesOfType(type)) void leaf.detach();
		});
	}
	addSettingTab(tab: PluginSettingTab): void {
		this.settingTabs.push(tab);
	}
	addStatusBarItem(): FakeElement {
		const el = fakeDocument.body.createDiv({ cls: "status-bar-item" });
		this.statusBar.push(el);
		return el;
	}
	registerMarkdownPostProcessor(fn: (el: FakeElement, ctx: { sourcePath: string }) => unknown): void {
		this.postProcessors.push(fn);
	}
	registerEditorExtension(extension: unknown): void {
		this.editorExtensions.push(extension);
	}
}

export class ItemView extends Component {
	readonly app: App;
	readonly containerEl: FakeElement;
	readonly contentEl: FakeElement;
	constructor(readonly leaf: WorkspaceLeaf) {
		super();
		this.app = leaf?.app;
		this.containerEl = fakeDocument.body.createDiv({ cls: "workspace-leaf-content" });
		this.containerEl.createDiv({ cls: "view-header" });
		this.contentEl = this.containerEl.createDiv({ cls: "view-content" });
	}
	getViewType(): string {
		return "";
	}
	async onOpen(): Promise<void> {}
	async onClose(): Promise<void> {}
}

export class MarkdownView {}

// ------------------------------------------------------- dialogs, messages

export class Modal {
	readonly containerEl: FakeElement;
	readonly modalEl: FakeElement;
	readonly titleEl: FakeElement;
	readonly contentEl: FakeElement;
	constructor(readonly app: App) {
		this.containerEl = makeEl("div", { cls: "modal-container" });
		this.modalEl = this.containerEl.createDiv({ cls: "modal" });
		this.titleEl = this.modalEl.createDiv({ cls: "modal-title" });
		this.contentEl = this.modalEl.createDiv({ cls: "modal-content" });
	}
	open(): void {
		if (environment.modals.includes(this)) return;
		environment.modals.push(this);
		fakeDocument.body.appendChild(this.containerEl);
		void this.onOpen();
	}
	close(): void {
		if (!environment.modals.includes(this)) return;
		environment.modals.splice(environment.modals.indexOf(this), 1);
		this.containerEl.remove();
		this.onClose();
	}
	onOpen(): void | Promise<void> {}
	onClose(): void {}
}

/** The file an editor shows; a test puts it into the editor's state with `init`. */
export const editorInfoField = StateField.define<{ file: TFile | null } | null>({ create: () => null, update: (value) => value });

export class Notice {
	readonly messageEl: FakeElement;
	readonly containerEl: FakeElement;
	hidden = false;
	/** Everything it said, one after the other. */
	readonly said: string[] = [];
	constructor(
		message: string | FakeFragment,
		readonly duration?: number,
	) {
		this.containerEl = makeEl("div", { cls: "notice" });
		this.messageEl = this.containerEl.createDiv({ cls: "notice-message" });
		this.setMessage(message);
		environment.notices.push(this);
	}
	get text(): string {
		return this.messageEl.textContent;
	}
	hide(): void {
		this.hidden = true;
	}
	setMessage(message: string | FakeFragment): this {
		this.messageEl.setText(message);
		this.said.push(this.text);
		return this;
	}
}

class MenuItem {
	icon = "";
	title = "";
	run: () => unknown = () => undefined;
	setIcon(icon: string): this {
		this.icon = icon;
		return this;
	}
	setTitle(title: string): this {
		this.title = title;
		return this;
	}
	onClick(run: () => unknown): this {
		this.run = run;
		return this;
	}
}

export class Menu {
	readonly items: MenuItem[] = [];
	shown = false;
	addItem(build: (item: MenuItem) => unknown): this {
		const item = new MenuItem();
		build(item);
		this.items.push(item);
		return this;
	}
	addSeparator(): this {
		return this;
	}
	showAtPosition(): this {
		this.shown = true;
		environment.menus.push(this);
		return this;
	}
	showAtMouseEvent(): this {
		return this.showAtPosition();
	}
}

// ---------------------------------------------------------------- settings

class ValueComponent<T> {
	disabled = false;
	protected changed: (value: T) => unknown = () => undefined;
	onChange(fn: (value: T) => unknown): this {
		this.changed = fn;
		return this;
	}
}

export class TextComponent extends ValueComponent<string> {
	readonly inputEl: FakeElement;
	constructor(parent: FakeElement, tag = "input") {
		super();
		this.inputEl = parent.createEl(tag, { type: tag === "input" ? "text" : undefined });
		this.inputEl.addEventListener("input", () => void this.changed(this.inputEl.value));
	}
	setValue(value: string): this {
		if (typeof value !== "string") throw new Error(`a text box was given ${typeof value}, not text`);
		this.inputEl.value = value;
		return this;
	}
	getValue(): string {
		return this.inputEl.value;
	}
	setPlaceholder(text: string): this {
		this.inputEl.placeholder = text;
		return this;
	}
	setDisabled(on: boolean): this {
		this.inputEl.disabled = this.disabled = on;
		return this;
	}
}

export class ToggleComponent extends ValueComponent<boolean> {
	readonly toggleEl: FakeElement;
	private on = false;
	constructor(parent: FakeElement) {
		super();
		this.toggleEl = parent.createDiv({ cls: "checkbox-container" });
		this.toggleEl.addEventListener("click", () => {
			if (!this.disabled) this.setValue(!this.on);
		});
	}
	setValue(on: boolean): this {
		if (typeof on !== "boolean") throw new Error(`a switch was given ${typeof on}, not true or false`);
		if (on === this.on) return this;
		this.on = on;
		this.toggleEl.toggleClass("is-enabled", on);
		void this.changed(on);
		return this;
	}
	getValue(): boolean {
		return this.on;
	}
	setDisabled(on: boolean): this {
		this.disabled = on;
		return this;
	}
}

export class DropdownComponent extends ValueComponent<string> {
	readonly selectEl: FakeElement;
	constructor(parent: FakeElement) {
		super();
		this.selectEl = parent.createEl("select", { cls: "dropdown" });
		this.selectEl.addEventListener("change", () => void this.changed(this.selectEl.value));
	}
	addOption(value: string, text: string): this {
		this.selectEl.createEl("option", { value, text });
		return this;
	}
	addOptions(options: Record<string, string>): this {
		for (const [value, text] of Object.entries(options)) this.addOption(value, text);
		return this;
	}
	setValue(value: string): this {
		this.selectEl.value = value;
		return this;
	}
	getValue(): string {
		return this.selectEl.value;
	}
	setDisabled(on: boolean): this {
		this.selectEl.disabled = this.disabled = on;
		return this;
	}
}

export class SliderComponent extends ValueComponent<number> {
	readonly sliderEl: FakeElement;
	limits = { min: 0, max: 100, step: 1 };
	constructor(parent: FakeElement) {
		super();
		this.sliderEl = parent.createEl("input", { type: "range" });
		this.sliderEl.addEventListener("input", () => void this.changed(Number(this.sliderEl.value)));
	}
	setLimits(min: number, max: number, step: number): this {
		this.limits = { min, max, step };
		return this;
	}
	/** As in a browser: a value outside the limits is moved to the nearest one. */
	setValue(value: number): this {
		this.sliderEl.value = String(Math.min(this.limits.max, Math.max(this.limits.min, value)));
		return this;
	}
	getValue(): number {
		return Number(this.sliderEl.value);
	}
	setDynamicTooltip(): this {
		return this;
	}
}

export class ButtonComponent {
	readonly buttonEl: FakeElement;
	constructor(parent: FakeElement) {
		this.buttonEl = parent.createEl("button");
	}
	setButtonText(text: string): this {
		this.buttonEl.setText(text);
		return this;
	}
	setCta(): this {
		this.buttonEl.addClass("mod-cta");
		return this;
	}
	setWarning(): this {
		this.buttonEl.addClass("mod-warning");
		return this;
	}
	setIcon(icon: string): this {
		setIcon(this.buttonEl, icon);
		return this;
	}
	setTooltip(text: string): this {
		this.buttonEl.setAttribute("aria-label", text);
		return this;
	}
	setDisabled(on: boolean): this {
		this.buttonEl.disabled = on;
		return this;
	}
	onClick(fn: () => unknown): this {
		this.buttonEl.addEventListener("click", fn);
		return this;
	}
}

export class Setting {
	readonly settingEl: FakeElement;
	readonly infoEl: FakeElement;
	readonly nameEl: FakeElement;
	readonly descEl: FakeElement;
	readonly controlEl: FakeElement;
	readonly components: unknown[] = [];
	constructor(containerEl: FakeElement) {
		this.settingEl = containerEl.createDiv({ cls: "setting-item" });
		this.infoEl = this.settingEl.createDiv({ cls: "setting-item-info" });
		this.nameEl = this.infoEl.createDiv({ cls: "setting-item-name" });
		this.descEl = this.infoEl.createDiv({ cls: "setting-item-description" });
		this.controlEl = this.settingEl.createDiv({ cls: "setting-item-control" });
	}
	setName(name: string | FakeFragment): this {
		this.nameEl.setText(name);
		return this;
	}
	/** Replaces what is in the description: what a row put under it before is gone. */
	setDesc(desc: string | FakeFragment): this {
		this.descEl.setText(desc);
		return this;
	}
	setHeading(): this {
		this.settingEl.addClass("setting-item-heading");
		return this;
	}
	setClass(name: string): this {
		this.settingEl.addClass(name);
		return this;
	}
	private add<T>(component: T, build: (c: T) => unknown): this {
		this.components.push(component);
		build(component);
		return this;
	}
	addText(build: (c: TextComponent) => unknown): this {
		return this.add(new TextComponent(this.controlEl), build);
	}
	addTextArea(build: (c: TextComponent) => unknown): this {
		return this.add(new TextComponent(this.controlEl, "textarea"), build);
	}
	addToggle(build: (c: ToggleComponent) => unknown): this {
		return this.add(new ToggleComponent(this.controlEl), build);
	}
	addDropdown(build: (c: DropdownComponent) => unknown): this {
		return this.add(new DropdownComponent(this.controlEl), build);
	}
	addSlider(build: (c: SliderComponent) => unknown): this {
		return this.add(new SliderComponent(this.controlEl), build);
	}
	addButton(build: (c: ButtonComponent) => unknown): this {
		return this.add(new ButtonComponent(this.controlEl), build);
	}
	addExtraButton(build: (c: ButtonComponent) => unknown): this {
		const button = new ButtonComponent(this.controlEl);
		button.buttonEl.addClass("extra-setting-button");
		return this.add(button, build);
	}
}

interface SettingDefinition {
	type?: string;
	heading?: string;
	name?: string;
	desc?: string;
	visible?: () => boolean;
	items?: SettingDefinition[];
	render?: (setting: Setting) => (() => void) | undefined;
}

export class PluginSettingTab {
	readonly containerEl: FakeElement;
	private cleanups: (() => void)[] = [];
	constructor(
		readonly app: App,
		readonly plugin: Plugin,
	) {
		this.containerEl = fakeDocument.body.createDiv({ cls: "vertical-tab-content" });
	}
	getSettingDefinitions?(): SettingDefinition[];
	display(): void {
		this.update();
	}
	/** Obsidian 1.13 and later: draws the rows that `getSettingDefinitions` describes. */
	update(): void {
		this.clean();
		this.containerEl.empty();
		for (const group of this.getSettingDefinitions?.() ?? []) {
			if (group.visible && !group.visible()) continue;
			const rows = (group.items ?? []).filter((item) => item.visible?.() ?? true);
			if (rows.length === 0) continue;
			if (group.heading) new Setting(this.containerEl).setName(group.heading).setHeading();
			for (const item of rows) {
				const cleanup = item.render?.(new Setting(this.containerEl));
				if (cleanup) this.cleanups.push(cleanup);
			}
		}
	}
	/** The rows that apply have changed. */
	refreshDomState(): void {
		this.update();
	}
	private clean(): void {
		for (const cleanup of this.cleanups.splice(0)) cleanup();
	}
	hide(): void {
		this.clean();
		this.containerEl.empty();
	}
}

// --------------------------------------------------------------- functions

export const Platform = { isDesktopApp: true, isWin: false, isMacOS: false, isLinux: true };
export const MarkdownRenderer = {
	render: async (_app: unknown, markdown: string, el?: FakeElement, sourcePath = ""): Promise<void> => {
		environment.rendered.push({ markdown, sourcePath });
		el?.setText?.(markdown);
	},
};
export function setIcon(el?: FakeElement, icon?: string): void {
	el?.setAttribute?.("data-icon", icon ?? "");
}
export function normalizePath(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
}
export function getLinkpath(link: string): string {
	return link.replace(/[#|^].*$/, "");
}
export async function loadPdfJs(): Promise<unknown> {
	if (!environment.pdfJs) throw new Error("loadPdfJs is not available in tests");
	return environment.pdfJs;
}

export interface RequestUrlParam {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
	contentType?: string;
	throw?: boolean;
}
export async function requestUrl(request: RequestUrlParam): Promise<unknown> {
	if (!environment.requestUrl) throw new Error("requestUrl is not available in tests");
	return environment.requestUrl(request);
}
export function getLanguage(): string {
	return environment.language;
}
export function requireApiVersion(version: string): boolean {
	const have = environment.apiVersion.split(".").map(Number);
	const want = version.split(".").map(Number);
	for (let i = 0; i < 3; i++) if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
	return true;
}
export const apiVersion = "1.13.0";
