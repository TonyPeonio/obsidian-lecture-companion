// What an interrupted model download leaves, on a disk that is nearly full.
import { describe, expect, it } from "vitest";
import { downloadModel, WHISPER_MODELS, type DownloadDeps } from "../src/core/whisper/models";

const pick = (id: string) => WHISPER_MODELS.find((m) => m.id === id)!;
/** `free` bytes; each call of `download` gets `net[i]` bytes over the network (then ECONNRESET), afterwards all; 0: no network. */
function machine(free: number, net: number[]) {
	const files = new Map<string, number>();
	const loaded: string[] = [];
	const used = (): number => [...files.values()].reduce((a, b) => a + b, 0);
	const deps: DownloadDeps = {
		exists: async (p) => files.has(p),
		size: async (p) => files.get(p) ?? 0,
		mkdir: async () => undefined,
		download: async (url, dest, say) => {
			const e = WHISPER_MODELS.find((m) => url.endsWith(m.file))!;
			const have = files.get(dest) ?? 0;
			const comes = net.length ? net.shift()! : Infinity;
			if (comes === 0) throw new Error("getaddrinfo ENOTFOUND huggingface.co");
			const want = Math.min(e.bytes, have + comes);
			const got = Math.min(want, have + free - used());
			files.set(dest, got);
			loaded.push(`${e.id} ${Math.round((got - have) / 1e6)} MB`);
			say(got, e.bytes);
			if (got < want) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			if (want < e.bytes) throw new Error("read ECONNRESET");
		},
		sha256: async (p) => WHISPER_MODELS.find((m) => p.includes(m.file))!.sha256,
		rename: async (a, b) => void (files.set(b, files.get(a)!), files.delete(a)),
		unlink: async (p) => void files.delete(p),
		wait: async () => undefined,
	};
	return { files, deps, loaded };
}
const get = (m: ReturnType<typeof machine>, id: string): Promise<string> => downloadModel("/m", pick(id), m.deps).then(() => "installed", (e: Error) => e.message);
const LOST = [1.2e9, 0, 0, 0, 0, 0];

describe("large-v3-turbo is lost with the network at 1.2 GB", () => {
	it("1.6 GB free: a smaller one is taken instead", async () => {
		const m = machine(1.6e9, [...LOST]);
		expect(await get(m, "large-v3-turbo")).toContain("ENOTFOUND");
		const end = await get(m, "large-v3-turbo-q5_0");
		expect(end).toBe("installed");
		expect([...m.files.keys()]).toEqual([`/m/${pick("large-v3-turbo-q5_0").file}`]);
	});
	it("room enough, still no network: trying a smaller one does not throw the 1.2 GB away", async () => {
		const m = machine(9e9, [...LOST, 0]);
		expect(await get(m, "large-v3-turbo")).toContain("ENOTFOUND");
		expect(await get(m, "small")).toContain("ENOTFOUND");
		expect(await get(m, "large-v3-turbo")).toBe("installed");
		expect(m.loaded.at(-1)).toBe("large-v3-turbo 425 MB");
	});
	it("a disk that is full of other things: the reason is said, and nothing is left", async () => {
		const m = machine(0.3e9, []);
		expect(await get(m, "small")).toContain("ENOSPC");
		expect([...m.files]).toEqual([]);
		expect(m.loaded).toHaveLength(1);
	});
	it("two at a time: the one that runs is not taken away for the room", async () => {
		const m = machine(1.6e9, []);
		let go: () => void = () => undefined;
		const wait = new Promise<void>((r) => (go = r));
		const load = m.deps.download;
		let first = true;
		m.deps.download = async (url, dest, say, signal) => {
			if (first) {
				first = false;
				m.files.set(dest, 1.2e9);
				await wait;
			}
			return load(url, dest, say, signal);
		};
		const big = get(m, "large-v3-turbo-q8_0");
		await new Promise((r) => setTimeout(r, 5));
		expect(await get(m, "large-v3-turbo-q5_0")).toContain("ENOSPC");
		expect([...m.files.keys()]).toEqual([`/m/${pick("large-v3-turbo-q8_0").file}.part`]);
		go();
		await big;
	});
});
