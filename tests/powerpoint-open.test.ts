// The script that turns a .pptx into a PDF, run against a stand-in for PowerPoint. The real one
// is never started: `New-Object` is a function here that answers with an object that counts.
import { EventEmitter } from "events";
import { writeFileSync } from "fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ script: "" }));
vi.mock("child_process", async (original) => ({
	...(await original<typeof import("child_process")>()),
	spawn: (_command: string, args: string[]) => {
		seen.script = args.at(-1) ?? "";
		const pdf = /SaveAs\('([^']+)'/.exec(seen.script)?.[1];
		if (pdf) writeFileSync(pdf, "%PDF");
		const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => undefined });
		setTimeout(() => child.emit("close", 0), 1);
		return child;
	},
}));
import { convertPptxToPdf } from "../src/node/convert";

beforeEach(() => vi.stubGlobal("window", globalThis));
afterEach(() => vi.unstubAllGlobals());

/** Runs the plugin's script with a PowerPoint that has these presentations of the student's open; says what was called. */
async function run(open: number, protectedViews: number, saveFails = false): Promise<string[]> {
	await convertPptxToPdf({ kind: "powerpoint", path: "x" }, new ArrayBuffer(4), "Week 3.pptx");
	const { execFileSync } = await vi.importActual<typeof import("child_process")>("child_process");
	const fake = [
		"$global:log = New-Object System.Collections.ArrayList",
		`$global:list = [pscustomobject]@{ Count = ${open} }`,
		`$global:views = [pscustomobject]@{ Count = ${protectedViews} }`,
		"$global:pres = [pscustomobject]@{}",
		`$global:pres | Add-Member ScriptMethod SaveAs { param($p, $f) [void]$global:log.Add('save'); ${saveFails ? "throw 'disk full'" : ""} }`,
		"$global:pres | Add-Member ScriptMethod Close { [void]$global:log.Add('close'); $global:list.Count-- }",
		"$global:list | Add-Member ScriptMethod Open { param($a, $b, $c, $d) [void]$global:log.Add('open'); $global:list.Count++; $global:pres }",
		"$global:app = [pscustomobject]@{ Presentations = $global:list; ProtectedViewWindows = $global:views }",
		"$global:app | Add-Member ScriptMethod Quit { [void]$global:log.Add('quit') }",
		"function New-Object { param([string]$ComObject) $global:app }",
	].join("\n");
	const script = `${fake}\ntry { & { ${seen.script} } } catch { [void]$global:log.Add('error') }\n$global:log -join ','`;
	return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8" }).trim().split(",");
}

describe.skipIf(process.platform !== "win32")("PowerPoint is open while a deck is converted", () => {
	it("a presentation of the student's: PowerPoint is not told to quit", async () => {
		expect(await run(1, 0)).toEqual(["open", "save", "close"]);
	});
	it("a downloaded one in the protected view: neither", async () => {
		expect(await run(0, 1)).toEqual(["open", "save", "close"]);
	});
	it("a conversion that fails closes its own presentation, and leaves theirs", async () => {
		expect(await run(1, 0, true)).toEqual(["open", "save", "close", "error"]);
	});
	it("nothing else open: PowerPoint ends, as today, also after a failure", async () => {
		expect(await run(0, 0)).toEqual(["open", "save", "close", "quit"]);
		expect((await run(0, 0, true)).at(-2)).toBe("quit");
	});
});
