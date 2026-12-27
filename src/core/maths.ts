// Formulas in what a model writes. Obsidian shows what stands between $ signs, Anki what stands
// between \( and \), and models write either one, whatever they are asked for.

/** Code, where a dollar sign or a bracket is what it is. */
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;
/** What a formula has and a remark in escaped brackets has not. */
const SIGNS = /[\\^_=+<>/*{}|()≤≥±×·−-]/;

function outsideCode(text: string, change: (part: string) => string): string {
	return text
		.split(CODE)
		.map((part, i) => (i % 2 === 1 ? part : change(part)))
		.join("");
}

/** `\( x \)` and `\[ x \]` as `$x$` and `$$x$$`. Escaped brackets around words, a number or a checkbox stay. */
export function toDollars(text: string): string {
	if (!/\\[([]/.test(text)) return text;
	return outsideCode(text, (part) =>
		part
			.replace(/(^|[^\\])\\\[((?:(?!\n\s*\n)[\s\S]){1,800}?)\\\]/g, (all, before: string, formula: string) => (SIGNS.test(formula) ? `${before}$$${formula.trim()}$$` : all))
			.replace(/(^|[^\\])\\\((.{1,400}?)\\\)/g, (all, before: string, formula: string) => (SIGNS.test(formula) || formula.trim().length <= 3 ? `${before}$${formula.trim()}$` : all)),
	);
}

/** `$x$` and `$$x$$` as Anki reads them. An amount of money ("$5 and $10") is no formula, and neither is a column in R ("cars$mpg"; "CO$_2$" is one). */
export function toAnkiMath(text: string): string {
	if (!text.includes("$")) return text;
	return outsideCode(text, (part) =>
		part
			.replace(/\$\$([^$]+?)\$\$/g, (_all, formula: string) => `\\[${formula}\\]`)
			.replace(/(^|[^\\$\w)\]]|[\w)\]](?=\$[\\^_{(]))\$([^\s$](?:[^$\n]*?[^\s$\\])?)\$(?![\d$])/g, (_all, before: string, formula: string) => `${before}\\(${formula}\\)`),
	);
}
