// Canvas and Moodle when they answer oddly: large courses, hidden areas, errors, a login page in place
// of an answer. A student sees the message; the token must never be in it.

import { describe, expect, it } from "vitest";
import { CanvasClient } from "../src/core/canvas";
import { MoodleClient, moodleFiles } from "../src/core/moodle";
import type { HttpRequest } from "../src/core/lms";

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | Error;
const PDF = "application/pdf";

/** Answers by the first matching part of the address; keeps what was asked. */
function site(routes: [RegExp, Reply | ((url: string) => Reply)][]) {
	const asked: { url: string; headers?: Record<string, string> }[] = [];
	const http = (async (o: { url: string; headers?: Record<string, string> }) => {
		asked.push(o);
		const url = decodeURIComponent(o.url);
		const found = routes.find(([re]) => re.test(url))?.[1] ?? { status: 404, json: {} };
		const r = typeof found === "function" ? found(url) : found;
		if (r instanceof Error) throw r;
		const text = r.text ?? JSON.stringify(r.json ?? {});
		return { status: r.status ?? 200, headers: r.headers ?? {}, text, arrayBuffer: new TextEncoder().encode(text).buffer };
	}) as unknown as HttpRequest;
	return { http, asked };
}
const file = (id: number, o: object = {}) => ({ id, display_name: `Week ${id}.pdf`, filename: `Week_${id}.pdf`, "content-type": PDF, size: 10, updated_at: `2026-03-0${id}T10:00:00Z`, created_at: `2026-03-0${id}T10:00:00Z`, url: `https://school.example/dl/${id}`, ...o });
const canvas = (routes: Parameters<typeof site>[0], token = "secret-token") => {
	const s = site(routes);
	return { ...s, client: new CanvasClient(() => "https://school.example/ ", () => token, s.http) };
};
const moodle = (routes: Parameters<typeof site>[0], token = "secret-token") => {
	const s = site(routes);
	return { ...s, client: new MoodleClient(() => "https://moodle.example/", () => token, s.http) };
};
const reason = async (p: Promise<unknown>): Promise<string> => p.then(() => "no error", (e: Error) => e.message);

describe("Canvas", () => {
	it("reads the items of a large module, which Canvas leaves out, from their own address", async () => {
		const { client } = canvas([
			[/\/files\?/, { json: [] }],
			[/\/modules\?/, { json: [{ name: "Week 3", items_url: "https://school.example/api/v1/courses/1/modules/9/items" }] }],
			[/\/modules\/9\/items/, { json: [{ type: "File", content_id: 3, title: "Deck" }, { type: "Quiz", id: 4 }, { type: "Page", page_url: "week-3" }] }],
			[/\/files\/3/, { json: file(3) }],
		]);
		expect(await client.listFiles(1)).toMatchObject([{ id: 3, moduleName: "Week 3", source: "modules" }]);
		expect(await client.listModuleFileItems(1)).toEqual([{ fileId: 3, moduleName: "Week 3", title: "Deck" }]);
	});

	it("skips a file a student may not see, and keeps the others", async () => {
		const { client } = canvas([
			[/\/files\?/, { status: 403, json: {} }],
			[/\/modules\?/, { json: [{ name: "W", items: [{ type: "File", content_id: 3 }, { type: "File", content_id: 4 }] }] }],
			[/\/files\/3/, { status: 403, json: {} }],
			[/\/files\/4/, { json: file(4) }],
		]);
		expect((await client.listFiles(1)).map((f) => f.id)).toEqual([4]);
	});

	it("says so when neither files nor modules can be seen, and when the site is down", async () => {
		const hidden = canvas([[/\/(?:files|modules)\?/, { status: 403, json: {} }]]);
		expect(await reason(hidden.client.listFiles(1))).toMatch(/Neither the Files area nor Modules/);
		const down = canvas([[/./, { status: 503, text: "Service Unavailable" }]]);
		expect(await reason(down.client.listFiles(1))).toMatch(/503/);
	});

	it("takes only files between two times, newest first", async () => {
		const { client } = canvas([[/\/files\?/, { json: [file(1), file(2), file(3), file(4)] }], [/\/modules\?/, { json: [] }]]);
		const files = await client.listFiles(1, { since: new Date("2026-03-02T00:00:00Z"), until: new Date("2026-03-04T10:00:00Z") });
		expect(files.map((f) => f.id)).toEqual([3, 2]);
	});

	it("gets calendar events for more than ten courses in several requests, the timed ones only", async () => {
		const { client, asked } = canvas([[/calendar_events/, { json: [{ title: "Bio", start_at: "2026-03-02T10:00:00Z", end_at: "2026-03-02T11:00:00Z", context_code: "course_1" }, { title: "undated" }] }]]);
		const events = await client.calendarEvents(Array.from({ length: 12 }, (_, i) => i + 1), "2026-03-02", "2026-03-02");
		expect(asked).toHaveLength(2);
		expect(decodeURIComponent(asked[1]?.url ?? "")).toContain("course_12");
		expect(events).toHaveLength(2);
		expect(events[0]).toEqual({ title: "Bio", startAt: "2026-03-02T10:00:00Z", endAt: "2026-03-02T11:00:00Z", allDay: false, contextCode: "course_1" });
		expect(await client.calendarEvents([], "a", "b")).toEqual([]);
	});

	it("explains a wrong token, a login page and a site that cannot be reached, without the token", async () => {
		const cases: [Reply, RegExp][] = [
			[{ status: 401, json: { errors: [{ message: "Invalid access token." }] } }, /401|token/i],
			[{ text: "<!DOCTYPE html><html>Log in</html>" }, /./],
			[new Error("net::ERR_NAME_NOT_RESOLVED"), /ERR_NAME_NOT_RESOLVED/],
		];
		for (const [answer, says] of cases) {
			const said = await reason(canvas([[/./, answer]]).client.self());
			expect(said).toMatch(says);
			expect(said).not.toBe("no error");
			expect(said).not.toContain("secret-token");
		}
	});

	it("is not set up without an address or a token, and a file without an address cannot be downloaded", async () => {
		expect(canvas([], "").client.configured).toBe(false);
		expect(canvas([]).client.configured).toBe(true);
		const { client } = canvas([[/\/files\/3/, { json: file(3, { url: "" }) }]]);
		expect(await reason(client.getFile(3).then((f) => client.download(f)))).toMatch(/no download URL/);
	});

	it("never sends the token to the storage a file is in", async () => {
		const { client, asked } = canvas([[/\/files\/3/, { json: file(3) }], [/\/dl\/3/, { text: "%PDF", headers: { "Content-Type": "application/pdf; x=1" } }]]);
		await client.download(await client.getFile(3));
		expect(asked[0]?.headers?.Authorization).toBe("Bearer secret-token");
		expect(JSON.stringify(asked[1])).not.toContain("secret-token");
	});
});

describe("Moodle", () => {
	const sections = [
		{ name: "Week 1", modules: [{ id: 5, name: "Slides", contents: [{ type: "file", filename: "w1.pdf", mimetype: PDF, timemodified: 1772445600, filesize: 9, fileurl: "https://moodle.example/pluginfile.php/1/w1.pdf?forcedownload=1" }, { type: "url", filename: "x" }, { type: "file", filename: "essay.docx", mimetype: "application/msword" }] }] },
		{ name: "Week 2", modules: [{ id: 6, contents: [{ type: "file", filename: "w2.pptx", mimetype: "application/vnd.openxmlformats-officedocument.presentationml.presentation", timecreated: 1772532000, fileurl: "https://moodle.example/pluginfile.php/2/w2.pptx" }] }, { id: 7 }] },
		{ name: "Empty" },
	];

	it("finds the decks of every section, newest first", () => {
		expect(moodleFiles(sections).map((f) => [f.displayName, f.moduleName, f.linkText, f.id])).toEqual([["w2.pptx", "Week 2", undefined, 6000], ["w1.pdf", "Week 1", "Slides", 5000]]);
		expect(moodleFiles(sections, { since: new Date("2026-03-03T00:00:00Z") }).map((f) => f.displayName)).toEqual(["w2.pptx"]);
		expect(moodleFiles(sections, { until: new Date("2026-03-03T00:00:00Z") }).map((f) => f.displayName)).toEqual(["w1.pdf"]);
	});

	it("lists the courses of the student, not hidden ones and not those that ended long ago", async () => {
		const { client, asked } = moodle([
			[/get_site_info/, { json: { userid: 42, fullname: "Sam" } }],
			[/get_users_courses/, { json: [{ id: 1, fullname: "Biology", shortname: "BIO" }, { id: 2, fullname: "Old", enddate: 1000 }, { id: 3, fullname: "Hidden", visible: 0 }, { id: 4, shortname: "CS" }] }],
		]);
		expect(await client.listCourses()).toEqual([{ id: 1, name: "Biology", courseCode: "BIO" }, { id: 4, name: "CS", courseCode: "CS" }]);
		expect(asked[1]?.url).toContain("userid=42");
	});

	it("adds the token to a download, also where the address has a question mark already", async () => {
		const { client, asked } = moodle([[/pluginfile/, { text: "%PDF", headers: { "content-type": "application/pdf; charset=x" } }]]);
		const [second, first] = moodleFiles(sections);
		if (!first || !second) throw new Error("no files");
		expect((await client.download(first)).contentType).toBe(PDF);
		await client.download(second);
		expect(asked.map((a) => a.url)).toEqual(["https://moodle.example/pluginfile.php/1/w1.pdf?forcedownload=1&token=secret-token", "https://moodle.example/pluginfile.php/2/w2.pptx?token=secret-token"]);
	});

	it("explains what is wrong, and never shows the token", async () => {
		const cases: [Reply, RegExp][] = [
			[{ json: { exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" } }, /Invalid token/],
			[{ json: { exception: "x", errorcode: "accessexception", message: "Access control exception" } }, /Access control/],
			[{ json: { exception: "x", errorcode: "other", message: "Something" } }, /Something/],
			[{ text: "<html>Log in</html>" }, /Log in/],
			[{ status: 500, text: "" }, /500/],
			[new Error("net::ERR_CONNECTION_REFUSED"), /ERR_CONNECTION_REFUSED/],
		];
		for (const [answer, says] of cases) {
			const said = await reason(moodle([[/./, answer]]).client.self());
			expect(said).toMatch(says);
			expect(said).not.toContain("secret-token");
		}
		expect(await reason(moodle([], "").client.self())).not.toBe("no error");
		expect(moodle([], "").client.configured).toBe(false);
	});

	it("a download that is refused is an error, not a file", async () => {
		const [deck] = moodleFiles(sections);
		if (!deck) throw new Error("no file");
		expect(await reason(moodle([[/pluginfile/, { json: { error: "no access" }, headers: { "Content-Type": "application/json" } }]]).client.download(deck))).toMatch(/refused/);
		expect(await reason(moodle([[/pluginfile/, { status: 404 }]]).client.download(deck))).toMatch(/404/);
	});
});
