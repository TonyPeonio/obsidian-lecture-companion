// Turns a PowerPoint file into a PDF with the plugin's own code and the LibreOffice of this
// computer. Runs in CI only (.github/workflows/real.yml).
//
//   convert-check <file.pptx>
import { readFileSync } from "fs";
import { convertPptxToPdf, findPptxConverter } from "../src/node/convert";

// The plugin runs in a window; its timers are the window's.
Object.assign(globalThis, { window: globalThis });

async function main(): Promise<void> {
	const converter = await findPptxConverter();
	if (!converter) throw new Error("no converter was found");
	console.log(`${converter.kind}: ${converter.path}`);
	const deck = readFileSync(process.argv[2] ?? "");
	const began = Date.now();
	// A name as lecturers give them.
	const pdf = Buffer.from(await convertPptxToPdf(converter, new Uint8Array(deck).buffer, "Woche 3 – Sortieren & Suchen (final).pptx"));
	const pages = pdf.toString("latin1").match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
	console.log(`${pdf.length} bytes, ${pages} pages, ${((Date.now() - began) / 1000).toFixed(1)} s`);
	if (pdf.toString("latin1", 0, 5) !== "%PDF-") throw new Error("this is no PDF");
	if (pages !== 3) throw new Error(`3 slides became ${pages} pages`);
}

main().catch((err: Error) => {
	console.error(`FAIL: ${err.message}`);
	process.exit(1);
});
