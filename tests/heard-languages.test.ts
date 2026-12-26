// What other languages do differently: loops in scripts without spaces, YouTube's time labels, captions with one name.
import { describe, expect, it } from "vitest";
import { parseCaptions } from "../src/core/captions";
import { TranscriptionPipeline } from "../src/core/audio/pipeline";
import { collapseLoops, splitWords } from "../src/core/audio/loops";
import { renderTranscript } from "../src/core/transcript";

const pcm = (s: number): Float32Array => new Float32Array(s * 16000).fill(0.1);
/** One answer (its segments) for each piece; asked again without a prompt it says PLAIN. */
const run = async (answers: string[][], sec = 15): Promise<{ text: string; calls: number }> => {
	let calls = 0;
	const n = answers.length;
	const p = new TranscriptionPipeline(async (_w, o) => {
		calls++;
		const segs = o.plain ? ["PLAIN"] : (answers.shift() ?? []);
		return { text: segs.join(""), segments: segs.map((text, i) => ({ start: (i * sec) / segs.length, end: ((i + 1) * sec) / segs.length, text })) };
	});
	for (let i = 0; i < n; i++) p.enqueue({ pcm: pcm(sec), startSec: i * sec, endSec: (i + 1) * sec, silent: false });
	await p.drain();
	return { text: renderTranscript(p.segments), calls };
};
const texts = (s: string): string[] | undefined => parseCaptions(s)?.segments.map((x) => x.text);

describe("loops in scripts written without spaces", () => {
	const zh = "我们来看下一个节点。";
	it("six copies in Chinese, Japanese and Thai are asked for again", async () => {
		for (const s of [zh, "次のノードを見てみましょう。", "วันนี้เราจะมาดูโหนดถัดไป "]) {
			expect((await run([Array<string>(6).fill(s)])).text, s).toBe("**[0:00]** PLAIN");
			expect((await run([[s.repeat(6)]])).text, s).toBe("**[0:00]** PLAIN");
		}
	});
	it("the sentence before, said back", async () => {
		const s = "今天我们来看带有负权边的图中的最短路径问题。";
		expect((await run([[s], [s]])).text).toBe(`**[0:00]** ${s} PLAIN`);
	});
	it("ordinary Chinese costs one request a piece, and is written as it came", async () => {
		const lecture = ["今天我们来看最短路径。迪杰斯特拉算法是贪心算法，它每次选择距离最小的节点。", "如果图里有负权边，这个算法就不对了。那么我们应该怎么办呢？", "这个时候我们可以用贝尔曼福特算法，它对每条边松弛 V-1 次。", "好，我们来看一个例子。这里有五个节点，边的权重写在旁边。"];
		const r = await run(lecture.map((l) => [l]));
		expect(r.calls).toBe(4);
		expect(r.text.replace(/\s/g, "")).toContain(lecture.join("").replace(/\s/g, ""));
	});
	it("a cut loop is joined without spaces", () => {
		const s = "用BFS算法遍历这张图，然后输出结果。";
		expect(collapseLoops([{ start: 0, end: 9, text: s.repeat(4) }]).segments).toEqual([{ start: 0, end: 9, text: s }]);
		expect(splitWords("we look at the node.")).toEqual(["we", "look", "at", "the", "node."]);
	});
});

describe("YouTube's label beside each time, in the language of the page", () => {
	const page = (label: (m: number, s: number) => string): string => ["0:00", "a", "0:04", label(0, 4), "b", "1:00", label(1, 0), "c", "1:05", label(1, 5), "d", "1:02:03", "x", "e"].join("\n");
	it("is not speech", () => {
		const langs: Record<string, (m: number, s: number) => string> = {
			en: (m, s) => [m && `${m} minute`, s && `${s} seconds`].filter(Boolean).join(", "),
			de: (m, s) => [m && `${m} Minute`, s && `${s} Sekunden`].filter(Boolean).join(", "),
			fr: (m, s) => [m && `${m} minute`, s && `${s} secondes`].filter(Boolean).join(" et "),
			es: (m, s) => [m && `${m} minuto`, s && `${s} segundos`].filter(Boolean).join(" y "),
			pt: (m, s) => [m && `${m} minuto`, s && `${s} segundos`].filter(Boolean).join(" e "),
			zh: (m, s) => [m && `${m}分钟`, s && `${s}秒钟`].filter(Boolean).join(""),
			ja: (m, s) => [m && `${m} 分`, s && `${s} 秒`].filter(Boolean).join(" "),
		};
		for (const [k, label] of Object.entries(langs)) expect(texts(page(label)), k).toEqual(["a", "b", "c", "d", "x e"]);
	});
	it("what is said stays", () => {
		expect(texts("0:00\nhello\n0:04\n4 steps\n0:09\n9 lives\n0:15\nthe 15 puzzle")).toEqual(["hello", "4 steps", "9 lives", "the 15 puzzle"]);
		expect(texts("0:04\nthere are 4 of them\nand more\n0:09\nend")).toEqual(["there are 4 of them and more", "end"]);
	});
});

describe("captions in which only some lines have a name", () => {
	const vtt = (lines: string[]): string => `WEBVTT\n\n${lines.map((l, i) => `00:0${i}:00.000 --> 00:0${i}:05.000\n${l}\n\n`).join("")}`;
	it("stays where the others have none", () => {
		const lines = ["Welcome to sorting.", "Student: Is it stable?", "Yes it is.", "Student: Why?", "Because of the merge.", "Student: And in place?", "No."];
		expect(texts(vtt(lines))).toEqual(lines);
		const words = ["Welcome.", "Example: a tree.", "Then.", "Example: a list.", "Then.", "Example: a graph.", "End."];
		expect(texts(vtt(words))).toEqual(words);
	});
	it("goes where one person speaks throughout", () => {
		expect(texts(vtt(["Ada: One.", "Ada: Two.", "[Music]", "Ada: Three."]))).toEqual(["One.", "Two.", "Three."]);
		expect(texts(vtt(["Ada: One.", "Sam: Two.", "Ada: Three.", "Sam: Four.", "Ada: Five.", "Sam: Six."]))).toEqual(["Ada: One.", "Sam: Two.", "Ada: Three.", "Sam: Four.", "Ada: Five.", "Sam: Six."]);
	});
});
