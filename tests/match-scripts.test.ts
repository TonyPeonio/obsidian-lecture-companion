// Choosing the deck for lectures that are not in Latin letters.
import { describe, expect, it } from "vitest";
import { startPlugin, until, type AppUnderTest } from "./plugin-app";
import { haveWhisper, machine, speech } from "./fake-machine";
import { CANVAS, haveCanvas, type Deck } from "./fake-campus";
import { section } from "./notes-on-disk";
import { t } from "../src/i18n";
import { rankSlides, tokenize } from "../src/core/match";

const NOTE = "Courses/Bio/2026-03-02.md";
const deck = (id: number, name: string, ...pages: string[]): Deck => ({ id, name, updated: "2026-02-01T08:00:00Z", pages });
/** What was said, the deck that sorts first (wrong) and the deck that fits (sorts second). */
const LECTURES: Record<string, { said: string; wrong: Deck; right: Deck }> = {
	Chinese: {
		said: "今天我们讲光合作用。叶绿素在叶绿体中吸收光，卡尔文循环固定二氧化碳，生成糖。光合作用的第一阶段需要光，水在这里被分解，释放出氧气。",
		wrong: deck(1, "Lecture 1.pdf", "细胞分裂", "有丝分裂和减数分裂", "染色体在细胞分裂前复制"),
		right: deck(2, "Lecture 2.pdf", "光合作用", "叶绿素吸收光", "卡尔文循环固定二氧化碳"),
	},
	Russian: {
		said: "Сегодня мы говорим о фотосинтезе. Хлорофилл поглощает свет в хлоропласте, а цикл Кальвина связывает углекислый газ и образует сахар в клетках растения. Свет нужен для первой стадии, и вода там расщепляется.",
		wrong: deck(1, "Lecture 1.pdf", "Деление клеток", "Митоз и мейоз", "Хромосомы удваиваются"),
		right: deck(2, "Lecture 2.pdf", "Фотосинтез", "Хлорофилл поглощает свет", "Цикл Кальвина связывает углекислый газ"),
	},
	Greek: {
		said: "Σήμερα μιλάμε για τη φωτοσύνθεση. Η χλωροφύλλη απορροφά το φως στον χλωροπλάστη και ο κύκλος του Κάλβιν δεσμεύει διοξείδιο του άνθρακα και παράγει σάκχαρα στα κύτταρα του φυτού με νερό και φως.",
		wrong: deck(1, "Lecture 1.pdf", "Κυτταρική διαίρεση", "Μίτωση και μείωση"),
		right: deck(2, "Lecture 2.pdf", "Φωτοσύνθεση", "Η χλωροφύλλη απορροφά το φως", "Ο κύκλος του Κάλβιν δεσμεύει διοξείδιο"),
	},
	Arabic: {
		said: "نتحدث اليوم عن البناء الضوئي. يمتص الكلوروفيل الضوء داخل البلاستيدات الخضراء ثم تثبت دورة كالفن ثاني أكسيد الكربون وتنتج السكر في خلايا النبات وتحتاج المرحلة الأولى إلى الضوء والماء.",
		wrong: deck(1, "Lecture 1.pdf", "انقسام الخلية", "الانقسام المتساوي والمنصف"),
		right: deck(2, "Lecture 2.pdf", "البناء الضوئي", "يمتص الكلوروفيل الضوء", "دورة كالفن تثبت ثاني أكسيد الكربون"),
	},
	Korean: {
		said: "오늘은 광합성에 대해 이야기합니다. 엽록소는 엽록체에서 빛을 흡수하고 캘빈 회로는 이산화탄소를 고정하여 식물 세포에서 당을 만듭니다. 첫 번째 단계에는 빛이 필요하고 물이 분해되어 산소가 나옵니다.",
		wrong: deck(1, "Lecture 1.pdf", "세포 분열", "유사 분열과 감수 분열"),
		right: deck(2, "Lecture 2.pdf", "광합성", "엽록소는 빛을 흡수", "캘빈 회로는 이산화탄소를 고정"),
	},
	Japanese: {
		said: "今日は光合成について話します。クロロフィルは葉緑体の中で光を吸収し、カルビン回路は二酸化炭素を固定して糖を作ります。最初の段階では光が必要で、水が分解されて酸素が出ます。",
		wrong: deck(1, "Lecture 1.pdf", "細胞分裂", "有糸分裂と減数分裂"),
		right: deck(2, "Lecture 2.pdf", "光合成", "クロロフィルは光を吸収", "カルビン回路は二酸化炭素を固定"),
	},
	"Vietnamese (accents taken apart, as in many PDFs)": {
		said: "Hôm nay chúng ta nói về quang hợp. Chất diệp lục hấp thụ ánh sáng trong lục lạp và chu trình Calvin cố định khí cacbonic để tạo đường cho cây, giai đoạn đầu cần ánh sáng và nước.",
		wrong: deck(1, "Lecture 1.pdf", "Phân chia tế bào", "Nguyên phân và giảm phân"),
		right: deck(2, "Lecture 2.pdf", "Quang hợp".normalize("NFD"), "Diệp lục hấp thụ ánh sáng".normalize("NFD"), "Cố định khí cacbonic".normalize("NFD")),
	},
};

const record = async (app: AppUnderTest, text: string) => {
	haveWhisper(text);
	const panel = await app.panel();
	await panel.type("Bio", "2026-03-02");
	await panel.press(t("panel.record"));
	await until("the recording", () => app.plugin.session.status === "recording");
	machine.recorder?.hear(speech(90));
	await panel.press(t("panel.stop"));
};

describe("the deck of a lecture in another script", () => {
	for (const [language, l] of Object.entries(LECTURES)) {
		it(`${language}: the deck that fits is on top, with a match, and is ticked`, () => {
			const ranked = rankSlides(l.said, [l.wrong, l.right].map((d) => ({ id: d.id, name: d.name, text: d.pages.map((p, i) => `--- Page ${i + 1} ---\n${p}`).join("\n\n"), updatedAt: d.updated })), { previousNames: [] });
			expect(ranked[0]?.name).toBe("Lecture 2.pdf");
			expect(ranked[0]?.selected).toBe(true);
			expect(ranked[0]?.similarity).toBeGreaterThan(0.1);
		});
	}

	for (const mode of ["always", "ask"] as const) {
		it(`a Chinese lecture from the microphone to the note, "${mode}"`, async () => {
			const l = LECTURES.Chinese!;
			haveCanvas([{ id: 5, name: "Bio", decks: [l.wrong, l.right] }]);
			const app = await startPlugin({ settings: { ...CANVAS, slideMatching: mode, summarizeOnStop: false } });
			await record(app, l.said);
			if (mode === "ask") {
				await until("the picker", () => app.modals.length === 1);
				expect(app.modal.contentEl.querySelector(".lc-picker-hint")?.textContent).toBe(t("pick.hint"));
				await app.press(t("pick.attach"));
			}
			await until("the end", () => app.plugin.session.status === "done");
			expect(section(app.read(NOTE), "Slides")).toContain("Lecture 2.pdf");
			expect(section(app.read(NOTE), "Slides")).not.toContain("Lecture 1.pdf");
		});
	}

	// Guard: English is read as before.
	it("English words stay the same words", () => {
		expect(tokenize("**[1:10]** The C++ map() in Lecture 12 isn't O(n log n): e.g. x_1, F# and co-routines; 2026!")).toEqual(["c++", "map", "lecture", "isn", "log", "routines"]);
	});
});
