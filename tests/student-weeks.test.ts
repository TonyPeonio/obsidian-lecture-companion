// Weeks of a student at random, each with a fixed seed: no spoken sentence and no typed word may be
// lost or doubled, whatever is pressed, closed or broken in between (student-world.ts plays and judges).
// Then the short stories that such weeks led to.
import { afterEach, describe, expect, it, vi } from "vitest";
import { CANVAS } from "./fake-campus";
import { World } from "./student-world";

afterEach(() => vi.restoreAllMocks());

const NOTE = "Courses/Bio/2026-03-02.md";
const section = (w: World, heading: string): string => new RegExp(`## ${heading}\\n([\\s\\S]*?)(\\n## |$)`).exec(w.app.read(NOTE))?.[1] ?? "";
const missing = (w: World, part: number, text: string, tag: string): number[] => (w.recordings[part]?.said ?? []).filter((id) => !text.includes(`${tag}${id}${tag}`));

describe("weeks of a student at random", () => {
	for (const seed of [1200, 1201, 1202, 1205, 1210]) {
		it(`seed ${seed}`, async () => {
			const strict = seed % 2 === 0;
			const slides = seed % 4 === 1 || seed % 4 === 2;
			const w = new World(seed, { strict, battery: seed % 3 === 0, slides, disk: seed % 6 === 1, settings: { noteMode: ["per-lecture", "per-lecture", "per-course-section"][(seed >> 1) % 3], flashcards: seed % 5 < 2, meetings: "Club", ...(slides ? CANVAS : {}), slideMatching: (["always", "auto", "ask"] as const)[seed % 3] } });
			await w.begin();
			await w.play(20);
			await w.finish();
			if (!strict) {
				await w.byHand();
				await w.summarizeByHand();
			}
			expect(w.verdict(), w.log.join("\n")).toEqual([]);
		}, 60_000);
	}
});

describe("a lecture in two parts", () => {
	it("has a summary also when the second part is only some seconds long", async () => {
		const w = new World(1);
		await w.begin();
		w.chat = "slow";
		await w.startRecording("Bio");
		await w.speak(20);
		await w.stopRecording();
		await w.pass(5);
		await w.startRecording("Bio");
		await w.speak(3);
		await w.stopRecording();
		w.chat = "ok";
		await w.finish();
		expect(w.waiting()).toEqual([]);
		expect(section(w, "Summary")).not.toContain("_No summary yet._");
		expect(missing(w, 0, section(w, "Summary"), "c")).toEqual([]);
	}, 60_000);

	it("keeps the missing parts that were transcribed by hand while the second part was recorded", async () => {
		const w = new World(3);
		await w.begin();
		w.whisper = "http500";
		await w.startRecording("Bio");
		await w.speak(12);
		await w.stopRecording();
		await w.pass(60);
		w.whisper = "slow";
		w.app.open(NOTE);
		void w.app.command("retranscribe-missing");
		await w.pass(10);
		await w.startRecording("Bio");
		await w.speak(30);
		expect(w.app.notices()).toContain("1 part transcribed from the recording");
		w.whisper = "ok";
		await w.stopRecording();
		await w.finish();
		expect(missing(w, 0, section(w, "Transcript"), "x")).toEqual([]);
		expect(missing(w, 1, section(w, "Transcript"), "x")).toEqual([]);
	}, 60_000);
});

describe("a lecture note that a sync client holds for a second when Stop is pressed", () => {
	const story = async (then: (w: World) => Promise<void>): Promise<World> => {
		const w = new World(5);
		await w.begin();
		await w.startRecording("Bio");
		await w.speak(25);
		const locked = (w.app.app.vault.adapter as unknown as { broken: { write: Set<string> } }).broken.write;
		locked.add(NOTE);
		setTimeout(() => locked.delete(NOTE), 1000);
		await w.stopRecording();
		await w.pass(5);
		await then(w);
		await w.finish();
		return w;
	};
	const whole = (w: World): void => {
		expect(missing(w, 0, section(w, "Transcript"), "x"), `${w.app.notices()}\nwaiting ${JSON.stringify(w.waiting())}`).toEqual([]);
		expect(missing(w, 0, section(w, "Summary"), "c")).toEqual([]);
	};

	it("has every word and its summary", async () => {
		whole(await story(async () => undefined));
	}, 60_000);

	it("has them also when the captions of another lecture are imported next", async () => {
		const w = await story((w) => w.importTranscript("Math"));
		await w.restart("quit", 60);
		await w.finish();
		whole(w);
	}, 60_000);
});
