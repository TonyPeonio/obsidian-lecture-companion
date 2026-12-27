// PowerPoint to PDF with a program of the computer (src/node/convert): that a program that fails is an
// error with its reason, and that nothing stays in the temporary folder.

import { readdirSync } from "fs";
import { tmpdir } from "os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convertPptxToPdf, findPptxConverter } from "../src/node/convert";

const left = (): string[] => readdirSync(tmpdir()).filter((f) => f.startsWith("lecture-companion-") && !f.startsWith("lecture-companion-test-"));
beforeEach(() => vi.stubGlobal("window", globalThis));
afterEach(() => vi.unstubAllGlobals());

describe("a PowerPoint deck", () => {
	it("looks for PowerPoint and LibreOffice without starting them", async () => {
		const found = await findPptxConverter();
		if (found) expect(["powerpoint", "libreoffice"]).toContain(found.kind);
		else expect(found).toBeNull();
	});

	it("with a program that refuses, is an error with what the program said", async () => {
		const before = left();
		// Node does not know LibreOffice's options and says so.
		await expect(convertPptxToPdf({ kind: "libreoffice", path: process.execPath }, new ArrayBuffer(4), "Week 3: Sorting.pptx")).rejects.toThrow(/bad option|headless/);
		expect(left()).toEqual(before);
	}, 60_000); // a real program is started: on a busy computer that takes a while

	it("with a program that is gone, is an error, too", async () => {
		const before = left();
		await expect(convertPptxToPdf({ kind: "libreoffice", path: "/no/such/soffice" }, new ArrayBuffer(4), "a.pptx")).rejects.toThrow(/ENOENT/);
		expect(left()).toEqual(before);
	});
});
