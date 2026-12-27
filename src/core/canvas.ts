// Canvas LMS REST client (https://canvas.instructure.com/doc/api/). Only what the plugin needs:
// who am I, my courses, recent files (from the Files area and from Modules), and downloads.

import { said } from "../i18n-en";
import { header, type HttpRequest } from "./http";
import { siteAddress, type CourseFilesProvider } from "./lms";

export interface CanvasCourse {
	id: number;
	name: string;
	courseCode: string;
	term?: string;
	/** The day it began (YYYY-MM-DD), when the site says so. */
	began?: string;
	/** Teacher display names, when Canvas lists them (used for the whisper vocabulary). */
	teachers?: string[];
}

export interface CanvasFile {
	id: number;
	displayName: string;
	filename: string;
	contentType: string;
	size: number;
	updatedAt: string;
	createdAt: string;
	/** Download URL; carries a `verifier` token so no auth header is needed (or allowed). */
	url: string;
	locked: boolean;
	/** Where it was found. Module items carry the module name for context; page links the page title too. */
	source: "files" | "modules" | "pages";
	moduleName?: string;
	/** Text of the link on a Canvas page that points at this file (e.g. "slides"). */
	linkText?: string;
}

/** A Canvas file referenced from a page body: `/courses/12/files/345`, `/files/345/download`, API endpoints. */
export interface PageFileLink {
	fileId: number;
	/** Course id in the link, when it names one (cross-listed courses can point at another course's files). */
	courseId?: number;
	text: string;
}

/** Finds links to Canvas files in a page's HTML (anchors and embeds), one per file id, with the link text. */
export function fileLinksInHtml(html: string): PageFileLink[] {
	const out = new Map<number, PageFileLink>();
	const ref = /(?:\/courses\/(\d+))?\/files\/(\d+)(?![\d])/;
	// Anchors first, so a file gets its visible link text ("slides") rather than an empty one.
	for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
		const attrs = m[1] ?? "";
		const r = ref.exec(attrs);
		if (!r) continue;
		const fileId = Number(r[2]);
		if (out.has(fileId)) continue;
		const text = (m[2] ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
		out.set(fileId, { fileId, courseId: r[1] ? Number(r[1]) : undefined, text });
	}
	for (const m of html.matchAll(/(?:href|src|data-api-endpoint)\s*=\s*"([^"]*)"/gi)) {
		const r = ref.exec(m[1] ?? "");
		if (!r) continue;
		const fileId = Number(r[2]);
		if (!out.has(fileId)) out.set(fileId, { fileId, courseId: r[1] ? Number(r[1]) : undefined, text: "" });
	}
	return [...out.values()];
}

export class CanvasError extends Error {
	constructor(
		message: string,
		public readonly status?: number,
	) {
		super(message);
		this.name = "CanvasError";
	}
}

export const SLIDE_CONTENT_TYPES = [
	"application/pdf",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"application/vnd.ms-powerpoint",
];

export interface ListFilesOptions {
	/** Inclusive lower bound on the file's last change. */
	since?: Date;
	/** Exclusive upper bound. */
	until?: Date;
	search?: string;
	contentTypes?: string[];
	includeModules?: boolean;
	/** Also collect files linked from the course's Pages (e.g. a "slides" link on a weekly page). Default true. */
	includePages?: boolean;
}

/** Most pages read one by one when the Pages list is hidden from students. */
const MAX_PAGE_FETCHES = 100;

type Json = Record<string, unknown>;

/** A Page item inside a module. */
export interface ModulePage {
	pageUrl: string;
	moduleName: string;
	title: string;
}

export class CanvasClient implements CourseFilesProvider {
	readonly kind = "canvas" as const;

	constructor(
		private getBaseUrl: () => string,
		private getToken: () => string,
		private http: HttpRequest,
	) {}

	/** Canvas is never in a folder of a site, so what follows the host (`/?login_success=1`, `/courses/123`) is a page of it. */
	get baseUrl(): string {
		return siteAddress(this.getBaseUrl()).replace(/^([a-z]+:\/\/[^/]+).*$/i, "$1");
	}

	get configured(): boolean {
		return this.baseUrl.length > 0 && this.getToken().trim().length > 0;
	}

	async self(): Promise<{ id: number; name: string }> {
		const me = await this.getOne("/api/v1/users/self");
		return { id: Number(me.id), name: str(me.name) || str(me.short_name) };
	}

	async listCourses(): Promise<CanvasCourse[]> {
		const rows = await this.getAll("/api/v1/courses", { enrollment_state: "active", "include[]": ["term", "teachers"], per_page: "50" });
		return rows
			.filter((c) => typeof c.name === "string" && !c.access_restricted_by_date)
			.map((c) => ({
				id: Number(c.id),
				name: String(c.name),
				courseCode: typeof c.course_code === "string" ? c.course_code : "",
				term: typeof (c.term as Json | undefined)?.name === "string" ? String((c.term as Json).name) : undefined,
				...beganOn(c),
				...(Array.isArray(c.teachers) ? { teachers: (c.teachers as Json[]).map((t) => str(t.display_name)).filter(Boolean) } : {}),
			}));
	}

	/** Timed calendar events (`type=event`) of the given courses between two dates (YYYY-MM-DD, end inclusive). */
	async calendarEvents(courseIds: number[], startDate: string, endDate: string): Promise<{ title: string; startAt: string; endAt?: string; allDay: boolean; contextCode: string }[]> {
		if (courseIds.length === 0) return [];
		const out: { title: string; startAt: string; endAt?: string; allDay: boolean; contextCode: string }[] = [];
		// Canvas accepts at most 10 context codes per request.
		for (let i = 0; i < courseIds.length; i += 10) {
			const codes = courseIds.slice(i, i + 10).map((id) => `course_${id}`);
			const rows = await this.getAll("/api/v1/calendar_events", { "context_codes[]": codes, type: "event", start_date: startDate, end_date: endDate, per_page: "100" }, 5);
			for (const e of rows) {
				if (typeof e.start_at !== "string") continue;
				out.push({ title: str(e.title), startAt: e.start_at, endAt: typeof e.end_at === "string" ? e.end_at : undefined, allDay: e.all_day === true, contextCode: str(e.context_code) });
			}
		}
		return out;
	}

	/** Files in the course's Files area, newest first, optionally merged with files attached to Modules. */
	async listFiles(courseId: number, opts: ListFilesOptions = {}): Promise<CanvasFile[]> {
		const params: Record<string, string | string[]> = { sort: "updated_at", order: "desc", per_page: "50" };
		const types = opts.contentTypes ?? SLIDE_CONTENT_TYPES;
		if (types.length) params["content_types[]"] = types;
		if (opts.search) params.search_term = opts.search;
		const byId = new Map<number, CanvasFile>();
		let filesError: CanvasError | undefined;
		try {
			for (const row of await this.getAll(`/api/v1/courses/${courseId}/files`, params)) {
				const f = toFile(row, "files");
				if (f) byId.set(f.id, f);
			}
		} catch (err) {
			// Many courses hide the Files tab from students (401/403). Files attached to Modules
			// are still reachable individually, so fall through to those.
			if (err instanceof CanvasError && (err.status === 401 || err.status === 403 || err.status === 404) && (opts.includeModules ?? true)) {
				filesError = err;
			} else {
				throw err;
			}
		}
		let modulePages: ModulePage[] = [];
		if (opts.includeModules ?? true) {
			let items: { fileId: number; moduleName: string; title: string }[];
			try {
				({ files: items, pages: modulePages } = await this.listModuleItems(courseId));
			} catch (err) {
				if (filesError) throw new CanvasError(`Neither the Files area nor Modules are accessible for this course (${filesError.message}; ${(err as Error).message})`, filesError.status);
				throw err;
			}
			for (const item of items) {
				const existing = byId.get(item.fileId);
				if (existing) {
					existing.moduleName = existing.moduleName ?? item.moduleName;
					continue;
				}
				try {
					const row = await this.getOne(`/api/v1/courses/${courseId}/files/${item.fileId}`);
					const f = toFile(row, "modules");
					if (f && (types.length === 0 || types.includes(f.contentType))) {
						f.moduleName = item.moduleName;
						byId.set(f.id, f);
					}
				} catch (err) {
					if (!(err instanceof CanvasError) || (err.status !== 401 && err.status !== 403 && err.status !== 404)) throw err;
				}
			}
		}
		if (opts.includePages ?? true) {
			// Courses often post the deck as a link on a weekly page ("Lecture: … - slides") rather
			// than as a module item. Page problems never fail the listing; those files are a bonus.
			for (const link of await this.listPageFileLinks(courseId, modulePages)) {
				const existing = byId.get(link.fileId);
				if (existing) {
					existing.linkText = existing.linkText || link.text || undefined;
					existing.moduleName = existing.moduleName ?? link.where;
					continue;
				}
				const f = await this.linkedFile(courseId, link);
				if (f && (types.length === 0 || types.includes(f.contentType))) {
					f.source = "pages";
					f.moduleName = link.where;
					f.linkText = link.text || undefined;
					byId.set(f.id, f);
				}
			}
		}
		let files = [...byId.values()];
		if (opts.since || opts.until) {
			files = files.filter((f) => {
				const t = lastChange(f);
				if (opts.since && t < opts.since.getTime()) return false;
				if (opts.until && t >= opts.until.getTime()) return false;
				return true;
			});
		}
		return files.sort((a, b) => lastChange(b) - lastChange(a));
	}

	async listModuleFileItems(courseId: number): Promise<{ fileId: number; moduleName: string; title: string }[]> {
		return (await this.listModuleItems(courseId)).files;
	}

	/** File items and Page items of every module. */
	async listModuleItems(courseId: number): Promise<{ files: { fileId: number; moduleName: string; title: string }[]; pages: ModulePage[] }> {
		const modules = await this.getAll(`/api/v1/courses/${courseId}/modules`, { "include[]": "items", per_page: "50" });
		const out: { fileId: number; moduleName: string; title: string }[] = [];
		const pages: ModulePage[] = [];
		for (const mod of modules) {
			const moduleName = typeof mod.name === "string" ? mod.name : "";
			let items = Array.isArray(mod.items) ? (mod.items as Json[]) : null;
			if (items === null && typeof mod.items_url === "string") {
				// Canvas omits `items` for large modules; fetch them explicitly.
				items = await this.getAll(mod.items_url, { per_page: "50" });
			}
			for (const item of items ?? []) {
				if (item.type === "File" && item.content_id !== undefined) {
					out.push({ fileId: Number(item.content_id), moduleName, title: typeof item.title === "string" ? item.title : "" });
				} else if (item.type === "Page" && typeof item.page_url === "string") {
					pages.push({ pageUrl: item.page_url, moduleName, title: typeof item.title === "string" ? item.title : item.page_url });
				}
			}
		}
		return { files: out, pages };
	}

	/**
	 * Files linked from the course's pages. Reads every page body through the Pages list in one
	 * paginated call; when that list is hidden from students, reads the pages that Modules link to
	 * one by one. `where` is "Module › Page title" (or just the page title) for the picker label.
	 */
	async listPageFileLinks(courseId: number, modulePages: ModulePage[]): Promise<(PageFileLink & { where: string })[]> {
		const moduleOf = new Map(modulePages.map((p) => [p.pageUrl, p.moduleName]));
		const bodies = new Map<string, { title: string; body: string }>();
		try {
			for (const row of await this.getAll(`/api/v1/courses/${courseId}/pages`, { "include[]": "body", per_page: "50" })) {
				if (typeof row.url === "string" && typeof row.body === "string") bodies.set(row.url, { title: str(row.title) || row.url, body: row.body });
			}
		} catch (err) {
			if (!(err instanceof CanvasError)) throw err;
		}
		let fetched = 0;
		for (const page of modulePages) {
			if (bodies.has(page.pageUrl) || fetched >= MAX_PAGE_FETCHES) continue;
			fetched++;
			try {
				const row = await this.getOne(`/api/v1/courses/${courseId}/pages/${encodeURIComponent(page.pageUrl)}`);
				if (typeof row.body === "string") bodies.set(page.pageUrl, { title: str(row.title) || page.title, body: row.body });
			} catch (err) {
				if (!(err instanceof CanvasError)) throw err;
			}
		}
		const out: (PageFileLink & { where: string })[] = [];
		const seen = new Set<number>();
		for (const [url, { title, body }] of bodies) {
			const mod = moduleOf.get(url);
			const where = mod ? `${mod} › ${title}` : title;
			for (const link of fileLinksInHtml(body)) {
				if (seen.has(link.fileId)) continue;
				seen.add(link.fileId);
				out.push({ ...link, where });
			}
		}
		return out;
	}

	/** Metadata of a file linked from a page; null when it is not readable. Tries the linking course, then the file id alone. */
	private async linkedFile(courseId: number, link: PageFileLink): Promise<CanvasFile | null> {
		for (const path of [`/api/v1/courses/${link.courseId ?? courseId}/files/${link.fileId}`, `/api/v1/files/${link.fileId}`]) {
			try {
				return toFile(await this.getOne(path), "pages");
			} catch (err) {
				if (!(err instanceof CanvasError)) throw err;
			}
		}
		return null;
	}

	async getFile(fileId: number): Promise<CanvasFile> {
		const f = toFile(await this.getOne(`/api/v1/files/${fileId}`), "files");
		if (!f) throw new CanvasError(`File ${fileId} has an unexpected shape`);
		return f;
	}

	/**
	 * Downloads a file. Canvas's `url` carries a `verifier` query token and redirects to signed
	 * storage, which rejects requests that also carry a bearer header, so none is sent.
	 */
	async download(file: CanvasFile): Promise<{ bytes: ArrayBuffer; contentType: string }> {
		if (!file.url) throw new CanvasError(`"${file.displayName}" has no download URL (it may be locked).`);
		if (file.locked) throw new CanvasError(`"${file.displayName}" is locked for students.`);
		const res = await this.http({ url: file.url, method: "GET" });
		if (res.status < 200 || res.status >= 300) {
			throw new CanvasError(`Download of "${file.displayName}" failed with HTTP ${res.status}`, res.status);
		}
		const ct = header(res.headers, "content-type") ?? file.contentType;
		return { bytes: res.arrayBuffer, contentType: ct.split(";")[0]?.trim() ?? file.contentType };
	}

	private async getOne(path: string, params: Record<string, string | string[]> = {}): Promise<Json> {
		const res = await this.request(this.url(path, params));
		return parseJson(res.text, res.status) as Json;
	}

	/** Follows `Link: rel="next"` pagination (capped to stay polite). */
	private async getAll(path: string, params: Record<string, string | string[]> = {}, maxPages = 20): Promise<Json[]> {
		let url: string | undefined = this.url(path, params);
		const out: Json[] = [];
		for (let page = 0; url && page < maxPages; page++) {
			const res = await this.request(url);
			const body = parseJson(res.text, res.status);
			if (!Array.isArray(body)) throw new CanvasError(`Expected a list from ${path}`);
			out.push(...(body as Json[]));
			url = nextLink(header(res.headers, "link"));
		}
		return out;
	}

	private async request(url: string): Promise<{ status: number; headers: Record<string, string>; text: string }> {
		const token = this.getToken().trim();
		if (!this.baseUrl) throw said((m) => new CanvasError(m), "err.siteUrl", { site: "Canvas" });
		if (!token) throw said((m) => new CanvasError(m), "err.canvasToken");
		let res;
		try {
			res = await this.http({ url, method: "GET", headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
		} catch (err) {
			throw said((m) => new CanvasError(m), "err.siteUnreachable", { site: "Canvas", url: this.baseUrl, why: (err as Error).message });
		}
		if (res.status >= 400) throw httpError(res.status, res.text);
		return res;
	}

	private url(pathOrUrl: string, params: Record<string, string | string[]>): string {
		const base = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`;
		const qs: string[] = [];
		for (const [k, v] of Object.entries(params)) {
			for (const value of Array.isArray(v) ? v : [v]) qs.push(`${encodeURIComponent(k)}=${encodeURIComponent(value)}`);
		}
		if (qs.length === 0) return base;
		return base + (base.includes("?") ? "&" : "?") + qs.join("&");
	}
}

/** Letters and digits only, so "CSCI578" matches "CSCI-578-A". */
function squash(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The day a course began: its start, else its term's, but never before it was made. */
function beganOn(c: Json): { began?: string } {
	const days = [c.created_at, c.start_at ?? (c.term as Json | undefined)?.start_at].flatMap((at) => (typeof at === "string" && !Number.isNaN(Date.parse(at)) ? [at.slice(0, 10)] : []));
	return days.length > 0 ? { began: days.reduce((a, b) => (b > a ? b : a)) } : {};
}

/** Words that say nothing about which course is meant: terms, years and filler. */
const WEAK_TOKENS = new Set(["fall", "spring", "summer", "winter", "term", "semester", "section", "sec", "the", "and", "for", "with", "class", "course", "lecture", "meeting", "intro", "lab"]);

/**
 * Fuzzy course lookup: numeric id, exact name/code, then a unique substring (ignoring punctuation),
 * then word overlap. Overlap counts only distinctive words (not years, terms or filler), matched
 * at word starts, and needs at least half of them and a single best course; otherwise there is
 * no match, so a name like "Club meeting 2026" is never tied to "Fall 2026 BIOINFORMATICS".
 */
export function resolveCourse(courses: CanvasCourse[], query: string): CanvasCourse | null {
	const q = query.trim().toLowerCase();
	if (!q) return null;
	if (/^\d+$/.test(q)) return courses.find((c) => String(c.id) === q) ?? null;
	const exact = courses.find((c) => c.name.toLowerCase() === q || c.courseCode.toLowerCase() === q);
	if (exact) return exact;
	const sq = squash(q);
	// Plain substrings must start at a word ("algebra" in "Linear Algebra", not "art" in "Partial").
	const atWord = new RegExp(`(?:^|[^a-z0-9])${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
	const sub = courses.filter(
		(c) => (q.length >= 3 && (atWord.test(c.name.toLowerCase()) || atWord.test(c.courseCode.toLowerCase()))) || (sq.length >= 4 && (squash(c.name).includes(sq) || squash(c.courseCode).includes(sq))),
	);
	if (sub.length === 1) return sub[0] ?? null;
	const tokens = [...new Set(q.split(/[^a-z0-9]+/))].filter((t) => t.length >= 3 && !/^\d+$/.test(t) && !WEAK_TOKENS.has(t));
	if (tokens.length === 0) return null;
	const needed = Math.ceil(tokens.length / 2);
	let best: { course: CanvasCourse; score: number } | null = null;
	let tied = false;
	for (const c of courses) {
		const words = `${c.name} ${c.courseCode}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
		const score = tokens.filter((t) => words.some((w) => w.startsWith(t))).length;
		if (score < needed) continue;
		if (!best || score > best.score) {
			best = { course: c, score };
			tied = false;
		} else if (score === best.score) {
			tied = true;
		}
	}
	return best && !tied ? best.course : null;
}

export function nextLink(linkHeader: string | undefined): string | undefined {
	if (!linkHeader) return undefined;
	for (const part of linkHeader.split(",")) {
		const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part.trim());
		if (m) return m[1];
	}
	return undefined;
}

function toFile(row: Json, source: CanvasFile["source"]): CanvasFile | null {
	if (row.id === undefined) return null;
	const id = Number(row.id);
	return {
		id,
		displayName: str(row.display_name) || str(row.filename) || String(id),
		filename: str(row.filename) || str(row.display_name) || String(id),
		contentType: str(row["content-type"]) || str(row.content_type),
		size: Number(row.size ?? 0),
		updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
		createdAt: typeof row.created_at === "string" ? row.created_at : "",
		url: typeof row.url === "string" ? row.url : "",
		locked: row.locked_for_user === true,
		source,
	};
}

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function lastChange(f: CanvasFile): number {
	const u = Date.parse(f.updatedAt);
	const c = Date.parse(f.createdAt);
	return Math.max(Number.isFinite(u) ? u : 0, Number.isFinite(c) ? c : 0);
}

function parseJson(text: string, status: number): unknown {
	try {
		return JSON.parse(text.replace(/^while\(1\);/, ""));
	} catch {
		throw new CanvasError(`Canvas returned a non-JSON response (HTTP ${status}): ${text.slice(0, 200)}`, status);
	}
}

/** What Canvas answered, with its own words where it gave some. */
function httpError(status: number, text: string): CanvasError {
	let detail = "";
	try {
		const json = JSON.parse(text.replace(/^while\(1\);/, "")) as Json;
		const errors = json.errors;
		if (Array.isArray(errors) && typeof (errors[0] as Json | undefined)?.message === "string") detail = String((errors[0] as Json).message);
		else if (typeof json.message === "string") detail = json.message;
	} catch {
		detail = text.slice(0, 200);
	}
	const make = (message: string): CanvasError => new CanvasError(message, status);
	const after = detail ? ` ${detail}` : "";
	if (status === 401) return said(make, "err.canvasRejected", { detail: after });
	if (status === 403) return detail ? said(make, "err.canvasRefused", { detail }) : said(make, "err.canvasNoPermission");
	if (status === 404) return said(make, "err.canvasNotFound", { detail: after });
	return said(make, "err.siteHttp", { site: "Canvas", status, detail: detail ? `: ${detail}` : "" });
}
