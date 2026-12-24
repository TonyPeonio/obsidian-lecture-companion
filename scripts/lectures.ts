// Short lectures that are not in English, as someone teaching in that language would give them. Each has a
// question from class and, at the end, announcements. Read by scripts/summary-language.ts and summary-speed.ts.

export interface Lecture {
	/** The language's name in English, as the prompt says it. */
	language: string;
	/** Technical terms said in it. */
	terms: string[];
	/** Words of the language that nearly every sentence has one of, and that English does not have. */
	common: RegExp;
	/** Numbers said in the announcements: a summary that has them has the announcement. */
	announced: string[];
	paragraphs: string[][];
}

const words = (list: string): RegExp => new RegExp(`(?<![\\p{L}])(?:${list.split(" ").join("|")})(?![\\p{L}])`, "giu");

export const LECTURES = {
	de: {
		language: "German",
		terms: ["Dogma", "Boten-RNA", "Transkription", "Translation", "Promotor", "Spleißosom", "Introns", "Exons", "Ribosom", "Codon", "Transfer-RNA", "Anticodon", "Methionin", "stille Mutation", "Missense-Mutation", "Nonsense-Mutation", "Sichelzellanämie", "Hämoglobin", "CRISPR", "Cas9", "PAM", "Off-Target", "Polymerase-Kettenreaktion", "Agarosegel"],
		common: words("der die das und ist ein eine von zu mit den im dem des wird werden nicht für auf sich durch"),
		announced: ["58", "17", "5", "12"],
		paragraphs: [
			["Guten Morgen, schön, dass Sie da sind.", "Heute geht es darum, wie eine Zelle ihr Genom abliest, und danach darum, wie wir es verändern können.", "Erinnern Sie sich an das zentrale Dogma.", "DNA wird in Boten-RNA umgeschrieben, und die Boten-RNA wird in Protein übersetzt.", "Francis Crick hat das 1958 formuliert, und bis auf wenige Ausnahmen gilt es noch heute."],
			["Fangen wir mit der Transkription an.", "Die RNA-Polymerase bindet an einen Promotor vor dem Gen, öffnet die Doppelhelix und baut einen RNA-Strang auf, der zum Matrizenstrang komplementär ist.", "Bei Eukaryoten entsteht zuerst eine Vorstufe, die noch bearbeitet werden muss.", "Das Spleißosom entfernt die Introns und verbindet die Exons, an das eine Ende kommt eine Kappe und an das andere ein Poly-A-Schwanz.", "Das menschliche Genom hat ungefähr 3,2 Milliarden Basenpaare, aber nur etwa 1,5 Prozent davon codieren für Proteine, in rund 20.000 Genen."],
			["Die Translation findet am Ribosom statt.", "Das Ribosom liest die Boten-RNA in Dreierschritten.", "Jedes Triplett ist ein Codon, und es gibt 64 Codons für nur 20 Aminosäuren, der genetische Code ist also redundant.", "Transfer-RNA-Moleküle bringen die Aminosäuren, und jedes hat ein Anticodon, das zu seinem Codon passt.", "Die Translation beginnt am Startcodon, das für Methionin steht, und endet an einem von drei Stoppcodons."],
			["Wenn der Code redundant ist, spielt dann eine Mutation an der dritten Stelle eines Codons überhaupt eine Rolle?"],
			["Gute Frage, oft nicht.", "Das nennt man eine stille Mutation, weil die Aminosäure gleich bleibt.", "Eine Missense-Mutation tauscht eine Aminosäure aus, und eine Nonsense-Mutation erzeugt ein vorzeitiges Stoppcodon, was das Protein meistens zerstört.", "Das klassische Beispiel für eine Missense-Mutation ist die Sichelzellanämie.", "Eine einzige Änderung im Beta-Globin-Gen ersetzt Glutaminsäure durch Valin an Position 6, und das Hämoglobin verklumpt, wenn wenig Sauerstoff da ist."],
			["Jetzt zum Bearbeiten.", "CRISPR wurde zuerst als Immunsystem von Bakterien beschrieben.", "2012 haben Jennifer Doudna und Emmanuelle Charpentier gezeigt, dass man die Nuklease Cas9 mit einer Leit-RNA von etwa 20 Nukleotiden programmieren kann.", "Die Leit-RNA findet ihre passende Sequenz im Genom neben einem kurzen Motiv, dem PAM, und Cas9 schneidet beide Stränge.", "Danach repariert die Zelle den Bruch, entweder schnell und ungenau oder genau, dann aber nur mit einer Vorlage und viel seltener.", "Off-Target-Schnitte kommen vor, wenn sich eine andere Stelle nur in ein oder zwei Nukleotiden unterscheidet, deshalb prüfen wir das Ergebnis durch Sequenzieren."],
			["Noch zwei Dinge zum Schluss.", "Im Praktikum am Mittwoch machen Sie eine Polymerase-Kettenreaktion mit 30 Zyklen und einer Annealing-Temperatur von 58 Grad und prüfen das Produkt auf einem Agarosegel.", "Lesen Sie vorher Kapitel 17 und bringen Sie Ihr Laborbuch mit.", "Das Übungsblatt 5 geben Sie bitte bis Freitag um 12 Uhr ab."],
		],
	},
	es: {
		language: "Spanish",
		terms: ["inflación", "índice de precios", "demanda agregada", "oferta agregada", "banco central", "tipo de interés", "deflación", "curva de Phillips", "expectativas", "estanflación", "masa monetaria"],
		common: words("el los las una del que por para con se es más cuando como sus al y en lo"),
		announced: ["14", "7", "3"],
		paragraphs: [
			["Buenos días a todos.", "Hoy vamos a hablar de la inflación, qué es, cómo se mide y qué puede hacer un banco central para controlarla.", "La inflación es el aumento sostenido y generalizado del nivel de precios de una economía.", "Que suba el precio del aceite no es inflación, tienen que subir los precios en conjunto y durante un tiempo."],
			["Para medirla usamos el índice de precios al consumo.", "Se toma una cesta de bienes y servicios que representa lo que compra un hogar medio, y se compara su coste con el del año base.", "Si la cesta costaba 100 euros y ahora cuesta 104, la inflación ha sido del 4 por ciento.", "El problema es que la cesta cambia despacio, y cuando la gente sustituye un producto caro por otro barato, el índice exagera la subida."],
			["¿De dónde viene la inflación?", "Puede venir de la demanda agregada, cuando se gasta más de lo que la economía puede producir, o de la oferta agregada, cuando suben los costes, por ejemplo el petróleo.", "En los años setenta la subida del petróleo produjo inflación y paro al mismo tiempo, y a eso lo llamamos estanflación.", "Milton Friedman decía que la inflación es siempre un fenómeno monetario, es decir, que a largo plazo depende de la masa monetaria."],
			["Entonces, ¿por qué no es buena la deflación, si las cosas cuestan menos?"],
			["Muy buena pregunta.", "Porque si la gente espera que los precios bajen, retrasa sus compras, las empresas venden menos y despiden trabajadores, y las deudas pesan más.", "Por eso el Banco Central Europeo busca una inflación del 2 por ciento y no del cero."],
			["El instrumento principal es el tipo de interés.", "Cuando el banco central lo sube, los créditos son más caros, se consume y se invierte menos, y la demanda se enfría.", "La curva de Phillips dice que a corto plazo hay que elegir entre menos inflación y menos paro, pero a largo plazo ese intercambio desaparece porque las expectativas se ajustan."],
			["Antes de terminar, dos avisos.", "El examen parcial es el martes 14 de marzo y entra todo hasta el tema 7.", "Y para el jueves entreguen los ejercicios de la hoja 3, por favor, en papel."],
		],
	},
	fr: {
		language: "French",
		terms: ["entropie", "deuxième principe", "premier principe", "énergie interne", "machine thermique", "cycle de Carnot", "rendement", "Clausius", "irréversible", "source froide", "Boltzmann", "microétats"],
		common: words("le les des une est du que qui dans pour par sur avec pas ce cette sont au aux ne on et"),
		announced: ["21", "5", "4"],
		paragraphs: [
			["Bonjour à tous, on reprend la thermodynamique.", "La semaine dernière, nous avons vu le premier principe, qui dit que la variation de l'énergie interne est égale à la chaleur reçue plus le travail reçu.", "Aujourd'hui, on passe au deuxième principe et à l'entropie."],
			["Le premier principe dit que l'énergie se conserve, mais il ne dit rien du sens des transformations.", "Une tasse de café refroidit toute seule, elle ne se réchauffe jamais toute seule en prenant de la chaleur à la pièce, et pourtant l'énergie serait conservée.", "Clausius a formulé cela en 1850, la chaleur ne passe pas spontanément d'un corps froid à un corps chaud."],
			["Prenons une machine thermique.", "Elle prend de la chaleur à une source chaude, en transforme une partie en travail et rejette le reste à une source froide.", "Le rendement est le travail fourni divisé par la chaleur reçue de la source chaude.", "Carnot a montré que le rendement maximal vaut un moins la température froide divisée par la température chaude, en kelvins.", "Avec une source chaude à 600 kelvins et une source froide à 300 kelvins, on ne peut pas dépasser 50 pour cent."],
			["Est-ce qu'on ne pourrait pas atteindre 100 pour cent avec une machine sans frottement ?"],
			["Non, et c'est justement le point important.", "Même sans aucun frottement, le cycle de Carnot est limité par les deux températures.", "Il faudrait une source froide au zéro absolu, ce qui est impossible."],
			["L'entropie mesure cela.", "Pour une transformation réversible, sa variation est la chaleur échangée divisée par la température, en joules par kelvin.", "Dans un système isolé, l'entropie ne peut qu'augmenter, et elle reste constante seulement si la transformation est réversible.", "Toutes les transformations réelles sont irréversibles.", "Boltzmann lui a donné un sens microscopique, l'entropie est proportionnelle au logarithme du nombre de microétats."],
			["Pour finir, les annonces.", "Le contrôle continu aura lieu le jeudi 21 novembre et portera sur les chapitres 1 à 5.", "Le compte rendu du TP 4 est à rendre lundi avant minuit sur la plateforme."],
		],
	},
	pt: {
		language: "Portuguese",
		terms: ["sistema imunológico", "imunidade inata", "imunidade adaptativa", "macrófagos", "neutrófilos", "linfócitos B", "linfócitos T", "anticorpos", "antígeno", "células de memória", "vacina", "fagocitose"],
		common: words("os uma um que não para com por mais como são do da dos das na no ao ou é"),
		announced: ["9", "12", "20"],
		paragraphs: [
			["Bom dia, pessoal.", "Hoje a gente vai falar sobre o sistema imunológico, como ele reconhece um invasor e por que as vacinas funcionam.", "Ele tem duas partes, a imunidade inata, que é rápida e não é específica, e a imunidade adaptativa, que demora mais, mas reconhece exatamente o invasor."],
			["A imunidade inata começa com as barreiras, a pele e as mucosas.", "Se uma bactéria passa por elas, chegam os neutrófilos e os macrófagos, que engolem a bactéria.", "Esse processo se chama fagocitose.", "Eles também liberam sinais que aumentam o fluxo de sangue, e é isso que causa a inflamação, com calor, inchaço e dor."],
			["A imunidade adaptativa leva de quatro a sete dias para agir na primeira vez.", "Um antígeno é qualquer molécula que o sistema imunológico consegue reconhecer.", "Os linfócitos B produzem anticorpos, que se ligam ao antígeno e marcam o invasor para ser destruído.", "Os linfócitos T auxiliares coordenam a resposta, e os linfócitos T citotóxicos matam as células que já foram infectadas."],
			["Professora, por que a gente pega gripe todo ano, então?"],
			["Ótima pergunta.", "Porque o vírus da gripe muda muito rápido, as proteínas da superfície dele sofrem mutações, e os anticorpos do ano passado já não encaixam bem.", "Por isso a vacina da gripe é atualizada todo ano."],
			["Depois da infecção ficam as células de memória.", "Elas vivem por anos, às vezes pela vida inteira, e na segunda vez a resposta vem em um ou dois dias.", "A vacina aproveita isso, ela mostra o antígeno sem causar a doença.", "Edward Jenner fez isso em 1796 com a varíola bovina, e a varíola foi declarada erradicada em 1980."],
			["Antes de vocês saírem.", "A prova é na sexta-feira, dia 9 de maio, e cai tudo até o capítulo 12.", "O relatório do laboratório tem que ser entregue até o dia 20, em dupla."],
		],
	},
	it: {
		language: "Italian",
		terms: ["contratto", "accordo", "causa", "oggetto", "forma", "nullità", "annullabilità", "vizi del consenso", "errore", "violenza", "dolo", "codice civile", "proposta", "accettazione"],
		common: words("il gli una che di è per con non sono della del nel alla dei delle più come anche si ma"),
		announced: ["18", "6", "2"],
		paragraphs: [
			["Buongiorno a tutti, cominciamo.", "Oggi parliamo del contratto, dei suoi requisiti e di che cosa succede quando ne manca uno.", "L'articolo 1321 del codice civile dice che il contratto è l'accordo di due o più parti per costituire, regolare o estinguere tra loro un rapporto giuridico patrimoniale."],
			["I requisiti sono quattro e li trovate nell'articolo 1325.", "L'accordo delle parti, la causa, l'oggetto e la forma, quando la legge la richiede sotto pena di nullità.", "La causa è la funzione economica e sociale del contratto, per esempio nella vendita lo scambio di una cosa contro un prezzo.", "L'oggetto deve essere possibile, lecito, determinato o determinabile."],
			["Quando si conclude il contratto?", "Nel momento in cui chi ha fatto la proposta ha conoscenza dell'accettazione dell'altra parte.", "Se l'accettazione non è conforme alla proposta, non è un'accettazione, è una nuova proposta.", "La vendita di una casa richiede la forma scritta, quella di un giornale no."],
			["Ma se compro una casa con una stretta di mano, il contratto è annullabile o è nullo?"],
			["È nullo, perché manca la forma richiesta dalla legge.", "La nullità è il vizio più grave, il contratto non produce effetti fin dall'inizio, chiunque vi abbia interesse può farla valere e l'azione non si prescrive.", "L'annullabilità invece protegge una sola parte, il contratto produce effetti finché un giudice non lo annulla, e l'azione si prescrive in cinque anni."],
			["I casi tipici di annullabilità sono i vizi del consenso, cioè errore, violenza e dolo.", "L'errore deve essere essenziale e riconoscibile dall'altra parte.", "Il dolo è l'inganno, se uno mi vende un quadro falso dicendo che è autentico, il mio consenso è viziato."],
			["Due avvisi prima di chiudere.", "L'esonero è lunedì 18 novembre e comprende i capitoli da 1 a 6 del manuale.", "Per mercoledì leggete la sentenza numero 2 della dispensa, la discutiamo insieme."],
		],
	},
	pl: {
		language: "Polish",
		terms: ["rozkład normalny", "średnia", "odchylenie standardowe", "wariancja", "przedział ufności", "próba", "populacja", "błąd standardowy", "centralne twierdzenie graniczne", "hipoteza zerowa", "wartość p"],
		common: words("jest się nie na że do to jak dla który która przez od są czy ale tylko oraz jeśli w z i"),
		announced: ["12", "8", "4"],
		paragraphs: [
			["Dzień dobry państwu.", "Dzisiaj zajmiemy się przedziałami ufności, czyli tym, co możemy powiedzieć o całej populacji, kiedy znamy tylko próbę.", "Populacja to wszyscy, których badamy, a próba to ci, których naprawdę zapytaliśmy."],
			["Zacznijmy od przypomnienia.", "Średnia mówi, gdzie leżą dane, a odchylenie standardowe mówi, jak bardzo są rozproszone.", "Wariancja to kwadrat odchylenia standardowego.", "W rozkładzie normalnym około 68 procent wartości leży w odległości jednego odchylenia od średniej, a około 95 procent w odległości dwóch."],
			["Najważniejsze jest centralne twierdzenie graniczne.", "Mówi ono, że średnia z dużej próby ma w przybliżeniu rozkład normalny, nawet jeśli same dane go nie mają.", "Odchylenie tej średniej nazywamy błędem standardowym, i jest ono równe odchyleniu standardowemu podzielonemu przez pierwiastek z liczebności próby.", "Żeby zmniejszyć błąd o połowę, trzeba więc cztery razy większej próby."],
			["Czy to znaczy, że prawdziwa średnia leży w tym przedziale z prawdopodobieństwem 95 procent?"],
			["Bardzo dobre pytanie, i nie, to częsty błąd.", "Prawdziwa średnia jest jedną ustaloną liczbą, ona się nie losuje.", "Losowy jest przedział.", "Gdybyśmy powtarzali badanie sto razy, około 95 takich przedziałów zawierałoby prawdziwą średnią."],
			["Przykład.", "Mamy próbę 100 studentów, średnia to 170 centymetrów, a odchylenie standardowe 10 centymetrów.", "Błąd standardowy to 1 centymetr, więc przedział ufności to w przybliżeniu od 168 do 172 centymetrów.", "Z tym wiąże się testowanie hipotez, wartość p mówi, jak nietypowe byłyby nasze dane, gdyby hipoteza zerowa była prawdziwa."],
			["Na koniec ogłoszenia.", "Kolokwium odbędzie się w środę 12 grudnia i obejmuje rozdziały od 1 do 8.", "Listę zadań numer 4 proszę oddać do piątku."],
		],
	},
	zh: {
		language: "Chinese",
		terms: ["二叉搜索树", "左子树", "右子树", "中序遍历", "平衡", "红黑树", "旋转", "哈希表", "时间复杂度", "后继"],
		common: /[\u4e00-\u9fff]/gu,
		announced: ["15", "6", "3"],
		paragraphs: [
			["同学们好,我们开始上课。", "今天讲二叉搜索树,它的定义、基本操作,还有为什么要让它保持平衡。", "二叉搜索树是一棵二叉树,对每个节点来说,左子树里所有的键都比它小,右子树里所有的键都比它大。"],
			["查找很简单,从根节点开始,要找的键比当前节点小就往左走,比当前节点大就往右走,相等就找到了。", "每一步下降一层,所以查找的时间复杂度取决于树的高度。", "插入也一样,先查找,走到空的位置就把新节点放在那里。"],
			["删除稍微复杂一点,有三种情况。", "如果节点没有孩子,直接删掉。", "如果只有一个孩子,就用这个孩子代替它。", "如果有两个孩子,就用它的后继来代替,也就是右子树里最小的那个节点。"],
			["老师,如果插入的数据本来就是排好序的,会怎么样?"],
			["问得很好。", "那样每个新节点都会放在最右边,树就变成了一条链表,高度是 n,查找就变成了线性时间。", "这就是我们需要平衡的原因。"],
			["红黑树就是一种自平衡的二叉搜索树,它给每个节点涂上红色或者黑色,插入和删除以后通过旋转和重新着色来恢复平衡。", "这样树的高度不会超过 2 倍的 log n,所以查找、插入和删除都是对数时间。", "和哈希表相比,哈希表平均更快,但是二叉搜索树可以按顺序输出所有的键,用中序遍历就行了。"],
			["最后说两件事。", "期中考试在 11 月 15 号,范围是第一章到第 6 章。", "第 3 次作业这个星期五晚上十二点之前交到网站上。"],
		],
	},
	ja: {
		language: "Japanese",
		terms: ["プレート", "マントル", "対流", "大陸プレート", "海嶺", "トランスフォーム断層", "マグニチュード", "震度", "大陸移動説", "ウェゲナー", "日本海溝"],
		common: /[\u3040-\u30ff]/gu,
		announced: ["10", "5", "2"],
		paragraphs: [
			["皆さん、おはようございます。", "今日はプレートテクトニクスについてお話しします。", "なぜ日本に地震が多いのか、それもこれで説明できます。", "地球の表面は十数枚の硬い岩盤に分かれていて、これをプレートと呼びます。"],
			["最初に大陸が動くと考えたのはウェゲナーです。", "1912年に大陸移動説を発表しました。", "南アメリカとアフリカの海岸線の形が合うこと、同じ化石が両方の大陸で見つかることが根拠でした。", "ただ、何が大陸を動かすのかを説明できなかったので、当時は受け入れられませんでした。"],
			["今では、マントルの対流がプレートの動きに関係していると考えられています。", "プレートの境界には三つの種類があります。", "一つ目は広がる境界で、海嶺では新しい海洋プレートが作られます。", "二つ目は狭まる境界で、重い海洋プレートが軽い大陸プレートの下に沈み込みます。", "三つ目はすれ違う境界で、トランスフォーム断層と呼びます。"],
			["先生、マグニチュードと震度は何が違うんですか?"],
			["いい質問ですね。", "マグニチュードは地震そのものの大きさで、一つの地震に一つだけです。", "震度はその場所の揺れの強さなので、場所によって違います。", "マグニチュードが1大きくなると、エネルギーは約32倍になります。"],
			["日本の周りでは四つのプレートがぶつかっています。", "太平洋プレートは日本海溝で年に約8センチの速さで沈み込んでいます。", "このとき大陸側のプレートが引きずり込まれて、ひずみがたまります。", "限界に達すると跳ね返って、大きな地震と津波が起こります。", "2011年の東北地方太平洋沖地震はこの種類で、マグニチュードは9.0でした。"],
			["最後にお知らせです。", "中間テストは6月10日で、範囲は第1章から第5章までです。", "レポート2は来週の月曜日までに提出してください。"],
		],
	},
} satisfies Record<string, Lecture>;
