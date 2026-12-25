// What Obsidian's community site checks in a release and `npm run lint` cannot see: its CSS lint and
// the files that name the release. A finding is shown on the plugin's page; an error fails the release.

import { readFileSync } from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";

const read = (file: string): string => readFileSync(path.resolve(__dirname, "..", file), "utf8");
const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");

describe("the community site's check of a release", () => {
	it("finds no CSS that the oldest Obsidian versions know only in part", () => {
		expect(css).not.toMatch(/clip-path\s*:/);
		// `underline` alone is fine; a style, a colour or a thickness with it is not.
		expect(css).not.toMatch(/text-decoration-(?:line|style|color|thickness)\s*:/);
		for (const [, value = ""] of css.matchAll(/text-decoration\s*:\s*([^;]+);/g)) expect(value.trim().split(/\s+/)).toHaveLength(1);
		expect(css).not.toMatch(/!important|:has\(|@import/);
	});

	it("finds the same version in every file that names it, and notes for it", () => {
		const { version, minAppVersion } = JSON.parse(read("manifest.json")) as { version: string; minAppVersion: string };
		const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: Record<string, { version: string }> };
		expect((JSON.parse(read("package.json")) as { version: string }).version).toBe(version);
		expect([lock.version, lock.packages[""]?.version]).toEqual([version, version]);
		expect((JSON.parse(read("versions.json")) as Record<string, string>)[version]).toBe(minAppVersion);
		expect(read(`release-notes/${version}.md`).trim().length).toBeGreaterThan(50);
	});
});
