// A disk that takes no more: full, or the end of the account's quota, whose error Node has no name for.
import { describe, expect, it } from "vitest";
import { downloadModel, WHISPER_MODELS, type DownloadDeps } from "../src/core/whisper/models";
const pick = (id: string) => WHISPER_MODELS.find((m) => m.id === id)!;
function machine(free: number, code: string) {
	const files = new Map<string, number>(); const loaded: string[] = [];
	const used = (): number => [...files.values()].reduce((a, b) => a + b, 0);
	const deps: DownloadDeps = {
		exists: async (p) => files.has(p), size: async (p) => files.get(p) ?? 0, mkdir: async () => undefined,
		download: async (url, dest, say) => {
			const e = WHISPER_MODELS.find((m) => url.endsWith(m.file))!;
			const have = files.get(dest) ?? 0, got = Math.min(e.bytes, have + free - used());
			files.set(dest, got); loaded.push(`${e.id} +${Math.round((got - have) / 1e6)} MB`); say(got, e.bytes);
			if (got < e.bytes) throw Object.assign(new Error(`${code}, write`), { code: code.slice(0, code.indexOf(":")) });
		},
		sha256: async (p) => WHISPER_MODELS.find((m) => p.includes(m.file))!.sha256,
		rename: async (a, b) => void (files.set(b, files.get(a)!), files.delete(a)), unlink: async (p) => void files.delete(p), wait: async () => undefined,
	};
	return { files, deps, loaded };
}
describe.each(["ENOSPC: no space left on device", "Unknown system error -122: Unknown system error -122"])("%s", (code) => {
	it("1 GB is left: the recommended model does not fit, the smaller one is taken instead", async () => {
		const m = machine(1e9, code);
		const get = (id: string) => downloadModel("/m", pick(id), m.deps).then(() => "installed", (e: Error) => e.message);
		const first = await get("large-v3-turbo");
		const second = await get("small");
		expect(first).toContain(code);
		expect(second).toBe("installed");
	});
});
