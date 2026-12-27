// Links to slides in Chinese, accents, PDF letter forms.
import { describe, expect, it } from "vitest";
import { alignTranscriptToSlides } from "../src/core/align";
import { rankSlides, tokenize } from "../src/core/match";

describe("the transcript and its slides in other scripts", () => {
	it("links a Chinese transcript to its slides", () => {
		const slides = ["![[a.pdf]]", "[[a.pdf|a.pdf]]", "", "> [!note]- Slide text: a.pdf", "> --- Page 1 ---", "> 光合作用", "> ", "> --- Page 2 ---", "> 叶绿素吸收光", "> ", "> --- Page 3 ---", "> 卡尔文循环固定二氧化碳"].join("\n");
		const transcript = ["**[0:00]** 今天我们讲光合作用，这是植物最重要的过程。", "**[1:00]** 叶绿素在叶绿体中吸收光，主要是红光和蓝光。", "**[2:00]** 接着卡尔文循环固定二氧化碳，生成糖。", "**[3:00]** 下周三有考试，请大家带好学生证。"].join("\n\n");
		const out = alignTranscriptToSlides(transcript, slides);
		expect(out.text).toMatch(/主要是红光和蓝光。 · \[\[a\.pdf#page=2/);
		expect(out.text).toMatch(/生成糖。 · \[\[a\.pdf#page=3/);
		expect(out.text).toMatch(/带好学生证。$/);
	});
	it("reads the letters that PDFs hold in other forms", () => {
		expect(tokenize("classi\ufb01cation e\u0301quation")).toEqual(["classification", "\u00e9quation"]);
		expect(tokenize("\u2f42\u5b57")).toEqual(tokenize("\u6587\u5b57"));
	});
});
