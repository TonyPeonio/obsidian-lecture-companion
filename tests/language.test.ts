import { describe, expect, it } from "vitest";
import { LECTURE_SCRIPTS } from "../src/core/bench/scripts";
import { languageOf, lectureLanguage, NOT_RECOGNIZED } from "../src/core/language";
import { SPEECH_LANGUAGES } from "../src/core/whisper/languages";
import { LECTURES, type Lecture } from "../scripts/lectures";
import { SHORT_LECTURES } from "../scripts/lectures-short";

/** What someone says in a lecture, about fifty words of it: the shortest transcript that is summarized. */
const SAID: Record<string, string> = {
	Catalan:
		"Bon dia a tothom. Avui parlarem de la fotosíntesi, que és el procés amb què les plantes fan servir la llum per fabricar sucres. Els cloroplasts són molt petits, però són la part més important, perquè és allà on passa tot això. Hi ha dues fases, i la primera necessita llum. També veurem què passa quan no hi ha aigua, i com ho fan els cactus.",
	Romanian:
		"Bună ziua tuturor. Astăzi vorbim despre fotosinteză, procesul prin care plantele folosesc lumina pentru a produce zaharuri. Cloroplastele sunt foarte mici, dar sunt cele mai importante, pentru că acolo se întâmplă totul. Există două faze, iar prima are nevoie de lumină. Dacă nu este apă, planta își închide porii și nu mai poate să primească dioxid de carbon.",
	Dutch:
		"Goedemorgen allemaal. Vandaag hebben we het over fotosynthese, dat is het proces waarmee planten licht gebruiken om suikers te maken. De bladgroenkorrels zijn heel klein, maar ze zijn wel het belangrijkste deel, want daar gebeurt het allemaal. Er zijn twee fasen, en voor de eerste is licht nodig. Wat gebeurt er dan als er geen water is? Dan sluit de plant zijn huidmondjes.",
	Swedish:
		"God morgon allihop. I dag ska vi prata om fotosyntesen, alltså hur växter använder ljus för att bygga socker. Kloroplasterna är mycket små, men det är där allt händer, och därför är de så viktiga. Det finns två faser, och den första behöver ljus. Vad händer när det inte finns vatten? Då stänger växten sina klyvöppningar, och det kommer inte in någon koldioxid från luften.",
	Danish:
		"Godmorgen alle sammen. I dag skal vi tale om fotosyntesen, altså hvordan planter bruger lys til at bygge sukker. Grønkornene er meget små, men det er der, det hele sker, og derfor er de så vigtige. Der er to faser, og den første har brug for lys. Hvad sker der, når der ikke er noget vand? Så lukker planten sine spalteåbninger, og der kommer ikke mere kuldioxid ind.",
	Norwegian:
		"God morgen alle sammen. I dag skal vi snakke om fotosyntesen, altså hvordan planter bruker lys til å bygge sukker. Kloroplastene er veldig små, men det er der alt skjer, og derfor er de så viktige. Det er to faser, og den første trenger lys. Hva skjer når det ikke er noe vann? Da lukker planten spalteåpningene sine, og det kommer ikke mer karbondioksid inn etter det.",
	Finnish:
		"Hyvää huomenta kaikille. Tänään puhumme fotosynteesistä, eli siitä miten kasvit käyttävät valoa sokerin tekemiseen. Viherhiukkaset ovat hyvin pieniä, mutta ne ovat tärkein osa, koska kaikki tapahtuu siellä. Vaiheita on kaksi, ja ensimmäinen tarvitsee valoa. Mitä tapahtuu, kun vettä ei ole? Silloin kasvi sulkee ilmarakonsa, eikä se voi enää ottaa hiilidioksidia ilmasta, joten se ei myös kasva niin nopeasti kuin ennen.",
	Czech:
		"Dobrý den všem. Dnes budeme mluvit o fotosyntéze, tedy o tom, jak rostliny využívají světlo k výrobě cukrů. Chloroplasty jsou velmi malé, ale jsou nejdůležitější, protože se tam všechno děje. Jsou dvě fáze a ta první potřebuje světlo. Co se stane, když není voda? Rostlina zavře průduchy a pak už se do ní nedostane oxid uhličitý, který je pro ten druhý krok potřeba.",
	Slovak:
		"Dobrý deň všetkým. Dnes budeme hovoriť o fotosyntéze, teda o tom, ako rastliny využívajú svetlo na výrobu cukrov. Chloroplasty sú veľmi malé, ale sú najdôležitejšie, pretože sa tam všetko deje. Sú dve fázy a tá prvá potrebuje svetlo. Čo sa stane, keď nie je voda? Rastlina zatvorí prieduchy a potom sa už do nej nedostane oxid uhličitý, ktorý je pre ten druhý krok potrebný.",
	Hungarian:
		"Jó reggelt mindenkinek. Ma a fotoszintézisről lesz szó, vagyis arról, hogy a növények hogyan használják a fényt a cukor előállítására. A színtestek nagyon kicsik, de ezek a legfontosabbak, mert minden ott történik. Két szakasz van, és az elsőhöz fény kell. Mi történik, ha nincs víz? Akkor a növény bezárja a gázcserenyílásokat, és már nem jut be a szén-dioxid, ami a második lépéshez kell.",
	Turkish:
		"Herkese günaydın. Bugün fotosentezden söz edeceğiz, yani bitkilerin ışığı kullanarak nasıl şeker ürettiğinden. Kloroplastlar çok küçük ama en önemli kısım onlar, çünkü her şey orada oluyor. İki aşama var ve birinci aşama için ışık gerekiyor. Su yoksa ne olur? O zaman bitki gözeneklerini kapatır ve bu yüzden karbondioksit içeri giremez. Bu da ikinci aşama için gerekli olan şey, daha sonra göreceğiz.",
	Indonesian:
		"Selamat pagi semuanya. Hari ini kita akan membahas fotosintesis, yaitu proses yang digunakan tumbuhan untuk membuat gula dengan cahaya. Kloroplas itu sangat kecil, tetapi bagian ini yang paling penting karena semuanya terjadi di sana. Ada dua tahap, dan tahap pertama membutuhkan cahaya. Apa yang terjadi kalau tidak ada air? Tumbuhan akan menutup stomatanya, jadi karbon dioksida tidak bisa masuk ke dalam daun.",
	Vietnamese:
		"Chào các em. Hôm nay chúng ta sẽ nói về quang hợp, đó là quá trình mà cây dùng ánh sáng để tạo ra đường. Lục lạp rất nhỏ nhưng là phần quan trọng nhất, vì mọi thứ xảy ra ở đó. Có hai pha, và pha đầu tiên cần ánh sáng. Điều gì xảy ra khi không có nước? Khi đó cây đóng khí khổng lại và khí cacbonic không vào được trong lá nữa.",
	Russian:
		"Доброе утро. Сегодня мы поговорим о фотосинтезе, то есть о том, как растения используют свет, чтобы получать сахар. Хлоропласты очень маленькие, но это самая важная часть, потому что всё происходит именно там. Есть две стадии, и для первой нужен свет. Что будет, если нет воды? Тогда растение закрывает устьица, и углекислый газ уже не попадает в лист, а он нужен на второй стадии.",
	Ukrainian:
		"Доброго ранку. Сьогодні ми поговоримо про фотосинтез, тобто про те, як рослини використовують світло, щоб отримувати цукор. Хлоропласти дуже маленькі, але це найважливіша частина, бо все відбувається саме там. Є дві стадії, і для першої потрібне світло. Що буде, якщо немає води? Тоді рослина закриває продихи, і вуглекислий газ вже не потрапляє в листок, а він потрібен на другій стадії.",
	Bulgarian:
		"Добро утро на всички. Днес ще говорим за фотосинтезата, тоест за това как растенията използват светлината, за да произвеждат захар. Хлоропластите са много малки, но те са най-важната част, защото всичко се случва там. Има две фази и за първата е нужна светлина. Какво става, когато няма вода? Тогава растението затваря устицата си и въглеродният диоксид не може да влезе в листата.",
	Greek:
		"Καλημέρα σε όλους. Σήμερα θα μιλήσουμε για τη φωτοσύνθεση, δηλαδή για το πώς τα φυτά χρησιμοποιούν το φως για να φτιάξουν σάκχαρα. Οι χλωροπλάστες είναι πολύ μικροί, αλλά είναι το πιο σημαντικό μέρος, επειδή όλα γίνονται εκεί. Υπάρχουν δύο φάσεις και η πρώτη χρειάζεται φως. Τι γίνεται όταν δεν υπάρχει νερό; Τότε το φυτό κλείνει τα στόματα και το διοξείδιο του άνθρακα δεν μπαίνει.",
	Hebrew:
		"בוקר טוב לכולם. היום אנחנו נדבר על פוטוסינתזה, כלומר על הדרך שבה צמחים משתמשים באור כדי לייצר סוכר. הכלורופלסטים הם מאוד קטנים, אבל הם החלק הכי חשוב, כי הכול קורה שם. יש שני שלבים, והשלב הראשון צריך אור. מה קורה אם אין מים? אז הצמח סוגר את הפיוניות, ופחמן דו חמצני לא נכנס יותר אל העלה, וגם הצמיחה של הצמח נעצרת.",
	Arabic:
		"صباح الخير جميعا. اليوم سنتحدث عن التمثيل الضوئي، وهو العملية التي تستخدم فيها النباتات الضوء من أجل صنع السكر. البلاستيدات الخضراء صغيرة جدا لكن هذا الجزء هو الأهم لأن كل شيء يحدث في داخلها. هناك مرحلتان، والمرحلة الأولى تحتاج إلى الضوء. ما الذي يحدث إذا لم يكن هناك ماء؟ عندها يغلق النبات الثغور، ثم لا يدخل ثاني أكسيد الكربون إلى الورقة.",
	Persian:
		"صبح همه به خیر. امروز درباره فتوسنتز صحبت می‌کنیم، یعنی فرایندی که در آن گیاهان از نور برای ساختن قند استفاده می‌کنند. کلروپلاست‌ها خیلی کوچک هستند، اما این مهم‌ترین بخش است، چون همه چیز در آنجا اتفاق می‌افتد. دو مرحله وجود دارد و مرحله اول به نور نیاز دارد. اگر آب نباشد چه می‌شود؟ گیاه روزنه‌ها را می‌بندد و دیگر کربن دی‌اکسید وارد برگ نمی‌شود.",
	Urdu:
		"سب کو صبح بخیر۔ آج ہم ضیائی تالیف کے بارے میں بات کریں گے، یعنی وہ عمل جس میں پودے روشنی کی مدد سے شکر بناتے ہیں۔ کلوروپلاسٹ بہت چھوٹے ہوتے ہیں لیکن یہ سب سے اہم حصہ ہے کیونکہ سب کچھ وہاں ہوتا ہے۔ اس کے دو مرحلے ہیں اور پہلے مرحلے کو روشنی کی ضرورت ہے۔ اگر پانی نہ ہو تو کیا ہوتا ہے؟",
	Hindi:
		"सुप्रभात। आज हम प्रकाश संश्लेषण के बारे में बात करेंगे, यानी वह प्रक्रिया जिसमें पौधे प्रकाश की मदद से शर्करा बनाते हैं। क्लोरोप्लास्ट बहुत छोटे होते हैं, लेकिन यह सबसे महत्वपूर्ण भाग है क्योंकि सब कुछ वहीं होता है। इसके दो चरण हैं और पहले चरण को प्रकाश की ज़रूरत है। अगर पानी नहीं हो तो क्या होता है? तब पौधा अपने रंध्र बंद कर देता है।",
	Korean:
		"안녕하세요 여러분. 오늘은 광합성에 대해 이야기하겠습니다. 식물이 빛을 이용해서 당을 만드는 과정이죠. 엽록체는 아주 작지만 모든 일이 거기에서 일어나기 때문에 가장 중요한 부분입니다. 두 단계가 있고 첫 번째 단계에는 빛이 필요합니다. 물이 없으면 어떻게 될까요? 그러면 식물이 기공을 닫습니다.",
	Thai:
		"สวัสดีครับทุกคน วันนี้เราจะพูดถึงการสังเคราะห์ด้วยแสง คือกระบวนการที่พืชใช้แสงเพื่อสร้างน้ำตาล คลอโรพลาสต์มีขนาดเล็กมาก แต่เป็นส่วนที่สำคัญที่สุดเพราะทุกอย่างเกิดขึ้นที่นั่น มีสองขั้นตอน และขั้นตอนแรกต้องการแสง ถ้าไม่มีน้ำจะเกิดอะไรขึ้น พืชจะปิดปากใบ",
	"Traditional Chinese":
		"各位同學早安,今天我們要講光合作用,也就是植物怎麼利用光來製造糖。葉綠體非常小,但是它最重要,因為所有的反應都在這個地方發生。光合作用分成兩個階段,第一個階段需要光。如果沒有水會怎麼樣呢?植物會把氣孔關起來,這樣二氧化碳就進不去了。",
};

describe("the language a lecture was given in", () => {
	it("is found in about fifty words of each language it knows", () => {
		expect(Object.fromEntries(Object.entries(SAID).map(([language, text]) => [language, languageOf(text)]))).toEqual(Object.fromEntries(Object.keys(SAID).map((l) => [l, l])));
	});

	it("is found in every stretch of a lecture, and never another one", () => {
		const lectures: [string, string][] = [
			...Object.values(LECTURES as Record<string, Lecture>).map((l): [string, string] => [l.language === "Chinese" ? "Simplified Chinese" : l.language, l.paragraphs.flat().join(" ")]),
			...Object.values(LECTURE_SCRIPTS).map((s): [string, string] => ["English", s.paragraphs.flatMap((p) => p.say).join(" ")]),
		];
		for (const [language, text] of lectures) {
			expect(languageOf(text)).toBe(language);
			const pieces = /[\u3040-\u9fff]/.test(text) ? [...text] : text.split(/(?<=\s)/);
			for (let i = 0; i + 60 <= pieces.length; i += 20) expect([language, ""]).toContain(languageOf(pieces.slice(i, i + 60).join("")));
		}
	});

	it("is that of the speech, whatever language its terms are in", () => {
		const terms = "Convolutional Neural Network, Backpropagation, Stochastic Gradient Descent, Overfitting, Dropout, Batch Normalization. ";
		expect(languageOf(`**[0:00]** ${terms.repeat(2)}\n\n**[1:20]** ${LECTURES.de.paragraphs.flat().join(" ")}`)).toBe("German");
		expect(languageOf(`**[0:00]** ${terms.repeat(2)}\n\n**[1:20]** ${LECTURES.ja.paragraphs.flat().join(" ")}`)).toBe("Japanese");
	});

	it("is left open where the words do not say it", () => {
		expect(languageOf("")).toBe("");
		expect(languageOf("**[0:00]** Hello and welcome.")).toBe("");
		expect(languageOf("Dijkstra, heap, O(E log V), Fibonacci, relax edge, negative cycle. ".repeat(12))).toBe("");
		const half = `${LECTURES.fr.paragraphs[0]?.join(" ")} ${LECTURES.de.paragraphs[0]?.join(" ")}`;
		expect(["", "French", "German"]).toContain(languageOf(half));
	});
});

describe("a lecture in a language that is not recognized by its words", () => {
	const nameOf = (code: string): string => SPEECH_LANGUAGES[code.split("-")[0] ?? ""] ?? "";
	const short = Object.entries(SHORT_LECTURES).map(([code, paragraphs]): [string, string] => [nameOf(code), paragraphs.flat().join(" ")]);

	it("is every one that the setup offers for speech and that has no list of words", () => {
		const recognized = [...Object.keys(SAID), ...Object.values(LECTURES).map((l) => l.language), "English"];
		const others = Object.values(SPEECH_LANGUAGES).filter((name) => !recognized.includes(name));
		expect(Object.keys(NOT_RECOGNIZED).sort()).toEqual(others.sort());
		expect([...new Set(short.map(([name]) => name))].sort()).toEqual(others);
		for (const { takenFor } of Object.values(NOT_RECOGNIZED)) for (const name of takenFor) expect(recognized).toContain(name);
	});

	it("is in the language chosen in the setup, also where its words look like another one's", () => {
		// What it is for: without the answer these are summarized in the wrong language.
		expect(short.filter(([, text]) => languageOf(text) !== "").map(([name, text]) => `${name}: ${languageOf(text)}`)).toEqual(["Galician: Portuguese", "Macedonian: Bulgarian", "Malay: Indonesian", "Serbian: Bulgarian"]);
		for (const [code, paragraphs] of Object.entries(SHORT_LECTURES)) {
			const text = paragraphs.flat().join(" ");
			// Serbian in the script that the transcript is in.
			const name = code === "sr" ? "Serbian in Cyrillic script (српски, ћирилица)" : `${nameOf(code)} (${NOT_RECOGNIZED[nameOf(code)]?.own ?? "?"})`;
			expect(lectureLanguage(text, nameOf(code))).toBe(name);
			const pieces = text.split(/(?<=\s)/);
			for (let i = 0; i + 45 <= pieces.length; i += 5) expect(lectureLanguage(pieces.slice(i, i + 45).join(""), nameOf(code))).toBe(name);
		}
	});

	it("is not looked for in a transcript that is in another language", () => {
		const english = Object.values(LECTURE_SCRIPTS)[0]?.paragraphs.flatMap((p) => p.say).join(" ") ?? "";
		const german = LECTURES.de.paragraphs.flat().join(" ");
		for (const name of Object.keys(NOT_RECOGNIZED)) {
			expect(lectureLanguage(english, name)).toBe("English");
			expect(lectureLanguage(german, name)).toBe("German");
		}
	});

	it("changes nothing for the languages that are recognized", () => {
		expect(lectureLanguage(SAID.Bulgarian ?? "", "Bulgarian")).toBe("Bulgarian");
		expect(lectureLanguage(SAID.Czech ?? "", "German")).toBe("Czech");
		expect(lectureLanguage(SAID.Czech ?? "")).toBe("Czech");
		expect(lectureLanguage("Dijkstra, heap, Fibonacci. ".repeat(20), "German")).toBe("");
		expect(lectureLanguage("Dijkstra, heap, Fibonacci. ".repeat(20), "English")).toBe("");
	});
});
