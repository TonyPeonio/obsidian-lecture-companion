// What the plugin hides (class is-hidden) must be hidden by a rule of its own styles: Obsidian has no
// rule for that class, so an element that no rule fits stays on the page, a button with nothing behind it.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startPlugin, tick, type AppUnderTest } from "./plugin-app";
import { type as choose, type FakeElement } from "./fake-dom";

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const hiding = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter((m) => /display:\s*none/.test(m[2] ?? "")).flatMap((m) => (m[1] ?? "").split(",").map((s) => s.trim())).filter((s) => s.includes(".is-hidden"));

/** Fits a selector of the kind the styles use: ".a.b" or ".a > .b". */
function fits(el: FakeElement, selector: string): boolean {
	const [own = "", parent] = selector.split(/\s*>\s*/).reverse();
	return el.matches(own) && (parent === undefined || (el.parentElement?.matches(parent) ?? false));
}
const seenAlthoughHidden = (app: AppUnderTest): string[] =>
	app.body
		.querySelectorAll(".is-hidden")
		.filter((el) => !hiding.some((s) => fits(el, s)))
		.map((el) => `${el.tagName.toLowerCase()} "${el.textContent}" in .${el.parentElement?.className ?? ""}`);

describe("what is hidden cannot be seen", () => {
	it("in the panel, the checklist and the settings", async () => {
		const app = await startPlugin();
		await app.panel();
		app.settings();
		app.plugin.openSetup();
		await tick(50);
		expect(app.body.querySelectorAll(".is-hidden").length).toBeGreaterThan(5);
		expect(seenAlthoughHidden(app)).toEqual([]);
	});

	it("in the dialog for a speech or chat service, whichever is chosen", async () => {
		const app = await startPlugin();
		const { HostedSetupModal } = await import("../src/hosted-setup");
		new HostedSetupModal(app.app as never, app.plugin, () => undefined).open();
		const services = app.modal.modalEl.querySelector("#lc-hosted-service") ?? app.modal.modalEl.querySelectorAll("select")[0];
		if (!services) throw new Error("no list of services");
		for (const id of services.querySelectorAll("option").map((o) => o.value)) {
			choose(services, id);
			await tick();
			expect({ id, seen: seenAlthoughHidden(app) }).toEqual({ id, seen: [] });
		}
	});
});
