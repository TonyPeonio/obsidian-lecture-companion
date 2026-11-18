// The lecture scripts the transcription benchmark is spoken from. Three subjects, written the
// way a lecturer talks: real technical vocabulary, names, numbers, housekeeping at the end, and
// a few questions from a student (spoken by the other voice).
//
// A sentence is what the synthesiser is given in one go. `{written|spoken}` marks a word whose
// spelling makes the synthesiser mispronounce it: the reference transcript uses `written`, the
// synthesiser is given `spoken`. Numbers are written as digits; the benchmark's text
// normalisation turns numbers a transcript spells out into the same digits.
//
// Changing any text here changes the corpus, so results made before and after are not
// comparable: bump CORPUS_VERSION when you do.

export const CORPUS_VERSION = 1;

export type ScriptId = "cs" | "bio" | "phys";

export interface ScriptParagraph {
	/** L = the lecturer, S = a student asking a question. */
	who: "L" | "S";
	say: string[];
}

export interface LectureScript {
	id: ScriptId;
	/** Course name as it would be in the vault; goes into the vocabulary like a real course does. */
	course: string;
	courseCode: string;
	/** Text of the deck that goes with the lecture, as the slide extractor would produce it. The glossary is built from this. */
	slides: string;
	/** Technical terms and names scored for recall. Each must occur in the script. */
	terms: string[];
	paragraphs: ScriptParagraph[];
}

const CS: LectureScript = {
	id: "cs",
	course: "Algorithms",
	courseCode: "CSCI 406",
	slides: [
		"--- Page 1 ---",
		"Shortest paths in weighted graphs",
		"Dijkstra's algorithm (Edsger Dijkstra, 1959)",
		"--- Page 2 ---",
		"Relaxation of an edge (u, v)",
		"Priority queue: extract-min and decrease-key",
		"Binary heap: O(E log V). Fibonacci heap (Fredman and Tarjan): O(E + V log V)",
		"--- Page 3 ---",
		"Negative weights: the Bellman-Ford algorithm, O(VE), detects negative cycles",
		"All pairs: the Floyd-Warshall algorithm, dynamic programming",
		"--- Page 4 ---",
		"Implementation: adjacency list, lazy deletion",
		"Correctness of Dijkstra: the invariant",
		"Next time: the A-star heuristic, topological sort of a DAG",
	].join("\n"),
	terms: [
		"breadth-first search", "weighted graphs", "Dijkstra", "Edsger", "vertices", "priority queue", "relax", "binary heap",
		"extract-min", "decrease-key", "logarithmic", "Fibonacci heap", "Fredman", "Tarjan", "amortized", "greedy",
		"Bellman-Ford", "negative cycle", "relaxation", "dynamic programming", "subproblem", "Floyd-Warshall",
		"adjacency list", "adjacency matrix", "lazy deletion", "asymptotic", "invariant", "contradiction",
		"heuristic", "topological sort", "directed acyclic graphs",
	],
	paragraphs: [
		{
			who: "L",
			say: [
				"Okay, let's get started.",
				"Last time we finished breadth-first search, which finds shortest paths when every edge has the same weight.",
				"Today we handle weighted graphs, and the main tool is {Dijkstra's|Dike-struh's} algorithm.",
				"Edsger {Dijkstra|Dike-struh} published it in 1959, and it is still the first thing you should reach for.",
			],
		},
		{
			who: "L",
			say: [
				"Here is the setup.",
				"We have a directed graph with V vertices and E edges, and every edge has a non-negative weight.",
				"We keep a distance estimate for every vertex, initialized to infinity, except the source, which starts at zero.",
				"Then we repeat one step.",
				"Take the unvisited vertex with the smallest estimate out of a priority queue, and relax all of its outgoing edges.",
				"Relaxing an edge means checking whether going through the first vertex gives a shorter path to the second, and if it does, we lower the estimate.",
			],
		},
		{
			who: "L",
			say: [
				"The running time depends on the priority queue.",
				"With a binary heap, each extract-min and each decrease-key costs logarithmic time, so the total is big O of E log V.",
				"With a Fibonacci heap, which Fredman and Tarjan introduced in 1984, decrease-key takes constant amortized time, and the bound improves to E plus V log V.",
				"In practice, on a graph with 10,000 vertices and 50,000 edges, the binary heap is usually faster, because the constants are smaller and the memory layout is friendlier to the cache.",
			],
		},
		{ who: "S", say: ["Professor, what happens if some of the edge weights are negative?"] },
		{
			who: "L",
			say: [
				"Good question.",
				"{Dijkstra's|Dike-struh's} algorithm is greedy.",
				"Once a vertex leaves the queue, we never look at it again, and a negative edge can break that assumption.",
				"For negative weights we use the Bellman-Ford algorithm instead.",
				"It relaxes every edge V minus 1 times, so it runs in big O of V times E, which is slower, but it also detects negative cycles.",
				"If one more round of relaxation still improves some estimate, the graph has a negative cycle and shortest paths are not defined.",
			],
		},
		{ who: "S", say: ["So is Bellman-Ford an example of dynamic programming?"] },
		{
			who: "L",
			say: [
				"Yes, exactly.",
				"The subproblem is the shortest path that uses at most k edges, and each round extends k by one.",
				"The same idea gives the Floyd-Warshall algorithm for all pairs of vertices, which fills in a table with V squared entries and takes V cubed time.",
				"For 500 vertices that is 125 million basic steps, which is fine.",
				"For 50,000 vertices it is hopeless, and you would run {Dijkstra|Dike-struh} from every source instead.",
			],
		},
		{
			who: "L",
			say: [
				"Two implementation notes before the break.",
				"First, store the graph as an adjacency list, not an adjacency matrix, unless the graph is dense.",
				"Second, most libraries do not support decrease-key, so the common trick is lazy deletion.",
				"You push a duplicate entry into the heap and skip the stale entries when they come out.",
				"The heap can then hold up to E entries, but the asymptotic bound stays the same, because log E is at most 2 log V.",
			],
		},
		{ who: "S", say: ["Will the proof of correctness be on the midterm?"] },
		{
			who: "L",
			say: [
				"You should know the invariant, not every line of the proof.",
				"The invariant says that when a vertex is extracted, its estimate equals the true shortest distance.",
				"The proof is by contradiction, and it uses the fact that the weights are non-negative.",
				"The midterm is on Thursday, October 22nd, and it covers everything through chapter 24.",
				"Homework 6 is due Friday at midnight.",
				"For next time, read the section on the A-star heuristic, and the one on topological sort for directed acyclic graphs.",
			],
		},
	],
};

const BIO: LectureScript = {
	id: "bio",
	course: "Molecular Biology",
	courseCode: "BIOL 510",
	slides: [
		"--- Page 1 ---",
		"Gene expression: the central dogma (Francis Crick, 1958)",
		"DNA to messenger RNA (mRNA) to protein",
		"--- Page 2 ---",
		"Transcription: RNA polymerase, promoter, template strand",
		"Processing in eukaryotes: the spliceosome removes introns and joins exons; 5' cap; poly-A tail",
		"--- Page 3 ---",
		"Translation: ribosome, codon, anticodon, transfer RNA (tRNA)",
		"Start codon AUG = methionine; three stop codons",
		"Mutations: synonymous, missense, nonsense. Sickle cell anemia: beta-globin, glutamic acid to valine",
		"--- Page 4 ---",
		"Genome editing: CRISPR and the Cas9 nuclease (Doudna and Charpentier, 2012)",
		"Guide RNA, PAM, double-strand break",
		"Repair: non-homologous end joining, homology-directed repair",
		"Base editors, prime editing. Lab: polymerase chain reaction (PCR), agarose gel",
	].join("\n"),
	terms: [
		"genome", "central dogma", "transcribed", "messenger RNA", "Crick", "RNA polymerase", "promoter", "double helix",
		"complementary", "eukaryotes", "spliceosome", "introns", "exons", "poly-A tail", "base pairs", "ribosome",
		"nucleotides", "codon", "amino acids", "transfer RNA", "anticodon", "methionine", "synonymous mutation",
		"missense mutation", "nonsense mutation", "sickle cell anemia", "beta-globin", "glutamic acid", "valine",
		"hemoglobin", "polymerize", "CRISPR", "Doudna", "Charpentier", "Cas9", "nuclease", "guide RNA", "PAM",
		"non-homologous end joining", "homology-directed repair", "base editors", "prime editing",
		"polymerase chain reaction", "annealing", "agarose gel",
	],
	paragraphs: [
		{
			who: "L",
			say: [
				"All right, welcome back.",
				"Today's topic is how a cell reads its genome, and then how we can edit it.",
				"Recall the central dogma.",
				"DNA is transcribed into messenger RNA, and messenger RNA is translated into protein.",
				"Francis Crick stated it in 1958, and with a few exceptions it has held up.",
			],
		},
		{
			who: "L",
			say: [
				"Start with transcription.",
				"RNA polymerase binds to a promoter upstream of the gene, unwinds the double helix, and builds a strand of RNA that is complementary to the template strand.",
				"In eukaryotes the first product is a precursor, and it has to be processed.",
				"The spliceosome removes the introns and joins the exons, a cap is added at one end, and a poly-A tail is added at the other end.",
				"The human genome has about 3.2 billion base pairs, but only around 1.5 percent of it codes for protein, in roughly 20,000 genes.",
			],
		},
		{
			who: "L",
			say: [
				"Translation happens on the ribosome.",
				"The ribosome reads the messenger RNA three nucleotides at a time.",
				"Each triplet is a codon, and there are 64 codons for only 20 amino acids, so the genetic code is redundant.",
				"Transfer RNA molecules carry the amino acids, and each one has an anticodon that pairs with its codon.",
				"Translation begins at the start codon, which codes for methionine, and it ends at one of three stop codons.",
			],
		},
		{ who: "S", say: ["If the code is redundant, does a mutation in the third position of a codon matter?"] },
		{
			who: "L",
			say: [
				"Often it does not.",
				"That is called a synonymous mutation, or a silent mutation, because the amino acid stays the same.",
				"A {missense|miss-sense} mutation changes one amino acid, and a nonsense mutation creates a premature stop codon, which usually destroys the protein.",
				"Sickle cell anemia is the classic {missense|miss-sense} example.",
				"A single change in the beta-globin gene replaces glutamic acid with valine at position 6 of the protein, and hemoglobin starts to polymerize when oxygen is low.",
			],
		},
		{
			who: "L",
			say: [
				"Now, editing.",
				"{CRISPR|Crisper} was first described as an immune system in bacteria.",
				"In 2012, Jennifer {Doudna|Dowdna} and Emmanuelle {Charpentier|Sharpon-tee-ay} showed that the {Cas9|Cass nine} nuclease can be programmed with a guide RNA of about 20 nucleotides.",
				"The guide finds its matching sequence in the genome, next to a short motif called the {PAM|pam}, and {Cas9|Cass nine} cuts both strands.",
				"The cell then repairs the break.",
				"Non-homologous end joining is fast but sloppy, and it usually knocks the gene out.",
				"Homology-directed repair is precise, but it needs a donor template, and it is much less efficient.",
			],
		},
		{ who: "S", say: ["How often does {Cas9|Cass nine} cut in the wrong place?"] },
		{
			who: "L",
			say: [
				"It depends on the guide.",
				"Off-target cutting can happen when another site differs by only 1 or 2 nucleotides, so we design guides with software, and we verify the edits by sequencing.",
				"Newer tools, like base editors and prime editing, avoid the double-strand break altogether.",
				"For the lab on Wednesday you will run a polymerase chain reaction, 30 cycles, with an annealing temperature of 58 degrees, and then check the product on an agarose gel.",
				"Read chapter 17 before you come, and bring your lab notebook.",
			],
		},
	],
};

const PHYS: LectureScript = {
	id: "phys",
	course: "Modern Physics",
	courseCode: "PHGN 300",
	slides: [
		"--- Page 1 ---",
		"From classical to quantum mechanics",
		"Photoelectric effect (Einstein, 1905): photons, E = hf, the Planck constant",
		"--- Page 2 ---",
		"Matter waves (Louis de Broglie, 1924): wavelength = h / p",
		"Electron diffraction",
		"--- Page 3 ---",
		"The wave function psi; the Born rule: probability density",
		"The Schrödinger equation; the Hamiltonian operator",
		"Eigenfunctions and eigenvalues. Hydrogen: -13.6 eV, the Bohr radius",
		"--- Page 4 ---",
		"Heisenberg uncertainty principle",
		"Tunneling: alpha decay, the scanning tunneling microscope (STM)",
		"Next week: the harmonic oscillator, zero-point energy. Reading: Griffiths 2.1 to 2.4",
	].join("\n"),
	terms: [
		"classical mechanics", "quantum mechanics", "photoelectric effect", "electrons", "Einstein", "photons",
		"Planck constant", "de Broglie", "wavelength", "momentum", "nanometers", "diffract", "wave function", "psi",
		"Born rule", "probability density", "Schrödinger equation", "h-bar", "Hamiltonian", "kinetic",
		"eigenfunctions", "eigenvalues", "hydrogen atom", "electron volts", "Bohr radius",
		"Heisenberg uncertainty principle", "tunneling", "exponentially", "alpha decay",
		"scanning tunneling microscope", "harmonic oscillator", "zero-point energy", "omega", "Griffiths",
	],
	paragraphs: [
		{
			who: "L",
			say: [
				"Good morning.",
				"Today we move from classical mechanics to quantum mechanics, and I want to begin with the experiment that forced the change.",
				"In the photoelectric effect, light shining on a metal knocks out electrons.",
				"The puzzle was that the energy of each electron depends on the frequency of the light, and not on its intensity.",
				"In 1905, Albert Einstein explained this by treating light as packets of energy, which we now call photons.",
				"Each photon carries an energy equal to the Planck constant times the frequency.",
			],
		},
		{
			who: "L",
			say: [
				"Louis {de Broglie|de Broy} turned the idea around in 1924.",
				"If light can behave like a particle, then a particle should behave like a wave, with a wavelength equal to the Planck constant divided by the momentum.",
				"For an electron accelerated through 100 volts, the {de Broglie|de Broy} wavelength is about 0.12 nanometers, which is comparable to the spacing between atoms in a crystal.",
				"That is why electrons diffract.",
			],
		},
		{
			who: "L",
			say: [
				"So we describe a particle with a wave function, usually written with the Greek letter {psi|sigh}.",
				"The wave function itself is not observable.",
				"According to the Born rule, the squared magnitude of {psi|sigh} gives the probability density of finding the particle at a given position.",
				"The wave function evolves according to the {Schrödinger|Shrow-dinger} equation.",
				"On the left side we have i times h-bar times the time derivative of {psi|sigh}, and on the right side the Hamiltonian operator acts on {psi|sigh}.",
				"The Hamiltonian is the operator for the total energy, kinetic plus potential.",
			],
		},
		{ who: "S", say: ["Is the wave function a real physical wave, or just a tool for calculation?"] },
		{
			who: "L",
			say: [
				"That question is almost a hundred years old, and physicists still disagree about it.",
				"For this course, take the practical view.",
				"The wave function is what lets us calculate probabilities, and the predictions agree with experiment to better than 1 part in a billion.",
				"When the potential does not depend on time, we can separate variables and solve the time-independent equation.",
				"Its solutions are eigenfunctions of the Hamiltonian, and the eigenvalues are the allowed energies.",
				"For the hydrogen atom, the ground state energy is minus 13.6 electron volts, and the size of the atom is set by the Bohr radius, about 0.053 nanometers.",
			],
		},
		{
			who: "L",
			say: [
				"Two consequences are worth remembering.",
				"The first is the Heisenberg uncertainty principle.",
				"The product of the uncertainty in position and the uncertainty in momentum can never be smaller than h-bar over 2.",
				"It is not a limit of our instruments.",
				"It follows from the mathematics of waves.",
				"The second is tunneling.",
				"A particle can cross a barrier that it does not have enough energy to climb, because the wave function decays exponentially inside the barrier but does not drop to zero.",
				"Tunneling explains alpha decay, and it is the principle behind the scanning tunneling microscope.",
			],
		},
		{ who: "S", say: ["Does tunneling violate conservation of energy?"] },
		{
			who: "L",
			say: [
				"No, it does not.",
				"The particle comes out with the same energy it went in with.",
				"What fails is the classical picture of a particle with a definite position and a definite momentum at the same time.",
				"Next week we solve the harmonic oscillator, where the energy levels are evenly spaced, and the lowest level is not zero.",
				"That zero-point energy is one half of h-bar times omega.",
				"Problem set 4 is due on Tuesday, and the quiz covers sections 2.1 through 2.4 of Griffiths.",
			],
		},
	],
};

export const LECTURE_SCRIPTS: Record<ScriptId, LectureScript> = { cs: CS, bio: BIO, phys: PHYS };

/** The text of a sentence as it should be transcribed (`written` side of every `{written|spoken}`). */
export function writtenForm(sentence: string): string {
	return sentence.replace(/\{([^|{}]*)\|([^|{}]*)\}/g, "$1");
}

/** The text handed to the speech synthesiser (`spoken` side of every `{written|spoken}`). */
export function spokenForm(sentence: string): string {
	return sentence.replace(/\{([^|{}]*)\|([^|{}]*)\}/g, "$2");
}

/** The reference transcript of a whole script. */
export function scriptReference(script: LectureScript): string {
	return script.paragraphs.map((p) => p.say.map(writtenForm).join(" ")).join("\n\n");
}
