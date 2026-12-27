// A course typed in other capitals than its folder: Windows and macOS see one folder in the two, Obsidian does not.
import { describe, expect, it } from "vitest";
import { startPlugin, tick, until, type AppUnderTest, type Panel } from "./plugin-app";
import { haveWhisper, machine, speech } from "./fake-machine";
import { lectureOnDisk, section } from "./notes-on-disk";
import { t } from "../src/i18n";

const quiet = { summarizeOnStop: false, batterySaver: false };
async function record(app: AppUnderTest, panel: Panel, seconds = 30): Promise<void> {
	await panel.press(t("panel.record"));
	await until("the recording", () => ["recording", "error"].includes(app.plugin.session.status));
	if (app.plugin.session.status === "error") return;
	machine.recorder?.hear(speech(seconds));
	await tick();
	await panel.press(t("panel.stop"));
	await until("the end", () => ["done", "error"].includes(app.plugin.session.status));
	await tick(50);
}
/** Linux: names that differ in case are two. */
const apart = (app: AppUnderTest): void => void ((app.app.vault as unknown as { taken(p: string): boolean }).taken = (p) => app.app.vault.getAbstractFileByPath(p) !== null);
/** The kindest an Obsidian on Windows could be: the folder is taken as typed, only a file that exists is refused. */
const kind = (app: AppUnderTest): void => {
	const vault = app.app.vault as unknown as { createFolder(p: string): Promise<unknown>; adapter: { mkdir(p: string): Promise<void> } };
	vault.createFolder = async (p) => {
		await vault.adapter.mkdir(p);
		return app.app.vault.getAbstractFileByPath(p);
	};
};
const BIO = { "Courses/Biology/2026-09-01.md": lectureOnDisk({ course: "Biology", date: "2026-09-01" }), "Courses/Biology/Biology.md": "" };

describe("a course typed in other capitals", () => {
	it("is recorded into the folder that is there", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel);
		await panel.press(t("panel.new"));
		await panel.type("biology", "2026-09-03");
		await record(app, panel);
		expect(app.plugin.session.status).toBe("done");
		expect(app.has("Courses/Biology/2026-09-03.md")).toBe(true);
		expect(section(app.read("Courses/Biology/Biology.md"), "Lectures")).toContain("[[Courses/Biology/2026-09-03|");
		expect(app.read("Courses/Biology/2026-09-03.md")).toContain('course: "Biology"');
	});
	it("fails also where the lecture note itself can be made: the course note exists", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: quiet, files: BIO });
		kind(app);
		const panel = await app.panel();
		await panel.type("biology", "2026-09-03");
		await record(app, panel);
		expect(app.plugin.session.status).toBe("done");
	});
	it("does not become a second course on Linux", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: quiet, files: BIO });
		apart(app);
		const panel = await app.panel();
		await panel.type("biology", "2026-09-03");
		await record(app, panel);
		expect(app.paths().filter((p) => p.startsWith("Courses/biology"))).toEqual([]);
		expect(app.has("Courses/Biology/2026-09-03.md")).toBe(true);
	});
	it("two folders that differ in case stay two", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: quiet });
		apart(app);
		await app.write("Courses/Biology/2026-09-01.md", lectureOnDisk({ course: "Biology", date: "2026-09-01" }));
		await app.write("Courses/biology/2026-09-01.md", lectureOnDisk({ course: "biology", date: "2026-09-01" }));
		const panel = await app.panel();
		await panel.type("biology", "2026-09-03");
		await record(app, panel);
		expect(app.has("Courses/biology/2026-09-03.md")).toBe(true);
		expect(app.has("Courses/Biology/2026-09-03.md")).toBe(false);
	});
	it("the class reminder's Record", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: quiet, files: { "Courses/BIO 101/2026-09-01.md": lectureOnDisk({ course: "BIO 101", date: "2026-09-01" }), "Courses/BIO 101/BIO 101.md": "" } });
		await app.panel();
		await app.plugin.recordNow("Bio 101").catch(() => undefined);
		await until("the recording", () => ["recording", "error"].includes(app.plugin.session.status));
		expect(app.plugin.session.status).toBe("recording");
	});
	it("a note of an existing lecture is found", async () => {
		const app = await startPlugin({ settings: quiet, files: BIO });
		const panel = await app.panel();
		await panel.type("biology", "2026-09-01");
		await panel.press(/^Open lecture note/);
		expect(app.app.workspace.activeFile?.path).toBe("Courses/Biology/2026-09-01.md");
	});
	it("the list of courses has the course that was just recorded", async () => {
		haveWhisper();
		const app = await startPlugin({ settings: quiet });
		const panel = await app.panel();
		await panel.type("Biology", "2026-09-01");
		await record(app, panel);
		await new Promise((r) => setTimeout(r, 300));
		expect(panel.get("datalist").children.map((o) => o.getAttribute("value"))).toEqual(["Biology"]);
	});
	it("a file and a meeting go into the folder that is there; a name with a colon keeps it", async () => {
		haveWhisper();
		const app = await startPlugin({
			settings: { ...quiet, meetings: "Robotics Club" },
			files: { "Courses/CS 101- Intro/2026-09-01.md": lectureOnDisk({ course: "CS 101: Intro", date: "2026-09-01" }), "Courses/CS 101- Intro/CS 101- Intro.md": "", "Meetings/Robotics Club/Robotics Club.md": "" },
		});
		await app.panel();
		await app.plugin.session.transcribeAudio("cs 101: intro", "2026-09-03", speech(20), { name: "x.m4a", bytes: new ArrayBuffer(4) }).catch((e: Error) => console.log("E failed:", e.message));
		await app.plugin.session.transcribeAudio("robotics club", "2026-09-03", speech(20), { name: "y.m4a", bytes: new ArrayBuffer(4) }).catch((e: Error) => console.log("E failed:", e.message));
		expect(app.has("Courses/CS 101- Intro/2026-09-03.md")).toBe(true);
		expect(app.has("Meetings/Robotics Club/2026-09-03.md")).toBe(true);
	});
});
