// The address of the course site as the browser shows it, through the settings and the Test button.
import { describe, expect, it } from "vitest";
import { startPlugin, until } from "./plugin-app";
import { answer, machine } from "./fake-machine";
import { t } from "../src/i18n";
import { CanvasClient } from "../src/core/canvas";
import { MoodleClient } from "../src/core/moodle";

const HTML = "<!DOCTYPE html><html class=\"no-js\"><head><title>Page Not Found</title></head><body>";
/** A site that knows the paths of its API under `base` and shows a web page for everything else, as real ones do. */
function site(base: string): void {
	answer(/school/, ({ url }) => {
		const u = new URL(url);
		const at = `${u.origin}${u.pathname}`;
		if (at === `${base}/api/v1/users/self`) return { json: { id: 1, name: "Sam" } };
		if (at === `${base}/api/v1/courses`) return { json: [{ id: 5, name: "Bio", course_code: "B" }] };
		if (at === `${base}/webservice/rest/server.php`) return { json: u.search.includes("get_site_info") ? { userid: 7, fullname: "Sam" } : [{ id: 5, fullname: "Bio", shortname: "B", visible: 1 }] };
		return u.pathname === "/" ? { text: HTML } : { status: 404, text: HTML };
	});
}
async function test(kind: "canvas" | "moodle", typed: string): Promise<string> {
	const app = await startPlugin({ settings: { lms: kind, canvasToken: "x", moodleToken: "x" } });
	const page = app.settings();
	await page.set(t(kind === "canvas" ? "set.canvasUrl" : "set.moodleUrl"), typed);
	const row = page.row(t(kind === "canvas" ? "set.canvasToken" : "set.moodleToken"));
	await app.press(t("setup.test"), row);
	const said = () => row.querySelector(".lc-setting-result")?.textContent ?? "";
	await until("the answer", () => said() !== "");
	return said();
}

describe("the address from the browser's address bar", () => {
	for (const typed of ["https://school.instructure.com/", "https://school.instructure.com/?login_success=1", "https://school.instructure.com/courses/123", "https://school.instructure.com/courses/123/files#x", "school.instructure.com"]) {
		it(`Canvas ${typed}`, async () => {
			site("https://school.instructure.com");
			expect(await test("canvas", typed)).toContain("Sam");
		});
	}
	for (const typed of ["https://moodle.school.edu/", "https://moodle.school.edu/my/", "https://moodle.school.edu/my/courses.php", "https://moodle.school.edu/course/view.php?id=12", "https://moodle.school.edu/?redirect=0", "https://moodle.school.edu/login/index.php", "moodle.school.edu/my"]) {
		it(`Moodle ${typed}`, async () => {
			site("https://moodle.school.edu");
			expect(await test("moodle", typed)).toContain("Sam");
		});
	}
	it("Moodle in a folder of the school's site", async () => {
		site("https://www.school.edu/moodle");
		expect(await test("moodle", "https://www.school.edu/moodle/my/")).toContain("Sam");
	});

	// Addresses that work today must not be changed by a fix.
	it("addresses that work today stay as they are", () => {
		const http = (async () => ({ status: 200, headers: {}, text: "{}", arrayBuffer: new ArrayBuffer(0) })) as never;
		const canvas = (u: string) => new CanvasClient(() => u, () => "x", http).baseUrl;
		const moodle = (u: string) => new MoodleClient(() => u, () => "x", http).baseUrl;
		for (const u of ["https://school.instructure.com", "http://localhost:3000", "https://canvas.school.edu:8443", ""]) expect(canvas(u)).toBe(u);
		for (const u of ["https://moodle.school.edu", "https://www.school.edu/moodle", "https://www.school.edu/course", "https://school.edu/courses", "https://school.edu/elearning/2026", "http://localhost:8000/moodle", "https://school.edu/mymoodle", "https://school.edu/login", ""]) expect(moodle(u)).toBe(u);
		expect(machine.requests).toEqual([]);
	});
});
