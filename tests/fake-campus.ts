// A course site: Canvas or Moodle with courses and decks, answering the requests the plugin makes.
// A deck is a PDF whose pages are given as text; `readablePdfs` has Obsidian's PDF reader read them.

import { answer } from "./fake-machine";
import { environment } from "./obsidian-mock";

export interface Deck {
	id: number;
	name: string;
	/** The text of each page. */
	pages: string[];
	/** When it was put there (ISO). */
	updated: string;
	/** The module (week) it is in. */
	module?: string;
	type?: string;
	/** Downloading it fails. */
	broken?: boolean;
}
export interface CourseOnSite {
	id: number;
	name: string;
	code?: string;
	decks?: Deck[];
	/** The day it began (YYYY-MM-DD). */
	began?: string;
}

const PDF = "application/pdf";

/** The bytes of a PDF with these pages; only the reader below can read them. */
export function pdf(...pages: string[]): Uint8Array {
	return new TextEncoder().encode(`%PDF-1.4\n${pages.join("\f")}`);
}

/** Obsidian's PDF reader, for files made by `pdf`. */
export function readablePdfs(): void {
	environment.pdfJs = {
		getDocument: ({ data }: { data: Uint8Array }) => ({
			promise: (async () => {
				const text = new TextDecoder().decode(data);
				if (!text.startsWith("%PDF")) throw new Error("Invalid PDF structure.");
				const pages = text.replace(/^.*\n/, "").split("\f");
				return { numPages: pages.length, getPage: async (n: number) => ({ getTextContent: async () => ({ items: (pages[n - 1] ?? "").split("\n").map((str) => ({ str, hasEOL: true })) }) }) };
			})(),
		}),
	};
}

export const CANVAS = { lms: "canvas", canvasUrl: "https://school.example", canvasToken: "test-token" } as const;
export const MOODLE = { lms: "moodle", moodleUrl: "https://moodle.example", moodleToken: "test-token" } as const;

export function haveCanvas(courses: CourseOnSite[]): void {
	readablePdfs();
	const course = (url: string) => courses.find((c) => url.includes(`/courses/${c.id}/`));
	const file = (d: Deck) => ({ id: d.id, display_name: d.name, filename: d.name, "content-type": d.type ?? PDF, size: 1000, updated_at: d.updated, created_at: d.updated, url: `https://school.example/download/${d.id}` });
	answer(/school\.example\/api\//, ({ url, headers }) => {
		if (headers.Authorization !== "Bearer test-token") return { status: 401, json: { errors: [{ message: "Invalid access token." }] } };
		if (/\/users\/self/.test(url)) return { json: { id: 1, name: "Sam" } };
		if (/\/calendar_events/.test(url)) return { json: [] };
		if (/\/courses\?/.test(url)) return { json: courses.map((c) => ({ id: c.id, name: c.name, course_code: c.code ?? c.name, ...(c.began ? { created_at: "2025-01-10T09:00:00Z", start_at: `${c.began}T06:00:00Z` } : {}) })) };
		if (/\/files\?/.test(url)) return { json: (course(url)?.decks ?? []).map(file) };
		if (/\/modules\?/.test(url)) {
			const decks = course(url)?.decks ?? [];
			const names = [...new Set(decks.map((d) => d.module).filter(Boolean))];
			return { json: names.map((name) => ({ name, items: decks.filter((d) => d.module === name).map((d) => ({ type: "File", content_id: d.id, title: d.name })) })) };
		}
		if (/\/pages/.test(url)) return { json: [] };
		return { status: 404, json: { errors: [{ message: "not found" }] } };
	});
	answer(/school\.example\/download\//, ({ url }) => {
		const deck = courses.flatMap((c) => c.decks ?? []).find((d) => url.endsWith(`/${d.id}`));
		if (!deck || deck.broken) return { status: 500, text: "Internal error" };
		return { headers: { "content-type": deck.type ?? PDF }, bytes: pdf(...deck.pages).buffer as ArrayBuffer };
	});
}

export function haveMoodle(courses: CourseOnSite[]): void {
	readablePdfs();
	answer(/moodle\.example\/webservice\/rest/, ({ url }) => {
		const q = new URL(url).searchParams;
		if (q.get("wstoken") !== "test-token") return { json: { exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" } };
		if (q.get("wsfunction") === "core_webservice_get_site_info") return { json: { userid: 7, fullname: "Sam" } };
		if (q.get("wsfunction") === "core_enrol_get_users_courses") return { json: courses.map((c) => ({ id: c.id, fullname: c.name, shortname: c.code ?? c.name, visible: 1, ...(c.began ? { startdate: Date.parse(c.began) / 1000 } : {}) })) };
		const course = courses.find((c) => String(c.id) === q.get("courseid"));
		return {
			json: (course?.decks ?? []).map((d) => ({
				name: d.module ?? "Files",
				modules: [{ id: d.id, name: d.name, contents: [{ type: "file", filename: d.name, mimetype: d.type ?? PDF, timemodified: Date.parse(d.updated) / 1000, filesize: 1000, fileurl: `https://moodle.example/pluginfile.php/${d.id}` }] }],
			})),
		};
	});
	answer(/moodle\.example\/pluginfile/, ({ url }) => {
		const deck = courses.flatMap((c) => c.decks ?? []).find((d) => url.includes(`/pluginfile.php/${d.id}`));
		if (!deck || deck.broken || !url.includes("token=test-token")) return { status: 404, text: "" };
		return { headers: { "content-type": deck.type ?? PDF }, bytes: pdf(...deck.pages).buffer as ArrayBuffer };
	});
}

/** Two decks of a course on sorting; the lecture of 2 March is about the first. */
export const SORTING: Deck = {
	id: 11,
	name: "Week 3 Sorting.pdf",
	module: "Week 3",
	updated: "2026-03-02T08:00:00",
	pages: ["Sorting algorithms", "Bubble sort\nneighbours swaps comparisons out of order", "Merge sort\nsplits halves merges sorted pieces recursion"],
};
export const PHOTOSYNTHESIS: Deck = {
	id: 12,
	name: "Week 7 Photosynthesis.pdf",
	module: "Week 7",
	updated: "2026-02-10T08:00:00",
	pages: ["Photosynthesis", "Chlorophyll absorbs light in the chloroplast", "The Calvin cycle fixes carbon dioxide"],
};
