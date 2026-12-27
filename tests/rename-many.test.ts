// A folder of pictures gets another name: nothing that is remembered about lectures is written for it, a thousand times over.
import { expect, it } from "vitest";
import { startPlugin } from "./plugin-app";
type Any = any;

const KEYS = ["lecture-companion-cards-made", "lecture-companion-summary-ends"] as const;
const LECTURE = "Courses/Bio/2026-03-02.md";
const remembered = { [KEYS[0]]: [`${LECTURE}\n\nWhy is merge sort fast?`], [KEYS[1]]: [`${LECTURE}\n\n0\n- Why is merge sort fast?`] };

it.each([["Photos", "Pictures", 0], ["Courses/Bio", "Courses/Biology", 2]])("%s becomes %s", async (from, to, writes) => {
	const files: Record<string, string> = { [LECTURE]: "# Bio" };
	for (let i = 0; i < 50; i++) files[`${from}/${i}.png`] = "x";
	const app = await startPlugin({ files, local: structuredClone(remembered) as Any });
	const written: string[] = [];
	const save = (app.app as Any).saveLocalStorage.bind(app.app);
	(app.app as Any).saveLocalStorage = (key: string, value: unknown) => (written.push(key), save(key, value));
	await (app.app as Any).vault.rename(app.app.vault.getAbstractFileByPath(from), to);
	expect(app.has(`${to}/7.png`)).toBe(true);
	expect(written.filter((key) => (KEYS as readonly string[]).includes(key))).toHaveLength(writes);
	expect((app.app as Any).loadLocalStorage(KEYS[1])[0]).toContain(writes ? "Courses/Biology/2026-03-02.md\n" : `${LECTURE}\n`);
});
