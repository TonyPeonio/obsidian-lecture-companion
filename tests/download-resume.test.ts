// The model's download over a connection that breaks: against a real server on this computer.
import { createHash } from "crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as deps from "../src/node/deps";
import { downloadModel, WHISPER_MODELS, type DownloadDeps, type ModelEntry } from "../src/core/whisper/models";
import { runProblem } from "../src/core/whisper/run-check";

let dir = "";
let server: Server;
let base = "";
let asked: string[] = [];
const BYTES = Buffer.from(Array.from({ length: 1_000_000 }, (_, i) => (i * 31 + (i >> 8)) & 255));
const entry: ModelEntry = { id: "t", file: "ggml-t.bin", repo: "r/w", bytes: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") };

beforeAll(async () => {
	dir = mkdtempSync(path.join(tmpdir(), "lc-download-"));
	server = createServer((req, res) => {
		asked.push(`${req.url} ${req.headers.range ?? "-"}`);
		if (req.url === "/moved") return void res.writeHead(302, { location: "/cut" }).end();
		const from = req.url === "/norange" ? 0 : Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
		const rest = BYTES.subarray(from);
		res.writeHead(from ? 206 : 200, { "content-length": rest.length, ...(from ? { "content-range": `bytes ${from}-${BYTES.length - 1}/${BYTES.length}` } : {}) });
		// "/norange" is cut off once and always answers with the whole file.
		if (req.url === "/norange" && asked.length > 1) return void res.end(rest);
		if (req.url === "/silent" && !from) return void res.write(rest.subarray(0, 300_000)); // and nothing after it
		const piece = req.url === "/silent" ? rest : rest.subarray(0, 300_000);
		if (piece.length === rest.length) return void res.end(piece);
		res.write(piece);
		setTimeout(() => res.destroy(), 100);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
	rmSync(dir, { recursive: true, force: true });
});
const real = deps.nodeDownloadDeps(500);
const via = (where: string): typeof real => ({ ...real, ...("wait" in real ? { wait: async () => undefined } : {}), download: (_u, dest, p, s) => real.download(`${base}${where}`, dest, p, s) });

describe("a connection that is lost every 300 kB", () => {
	it.each(["/cut", "/moved", "/norange"])("%s: the file is whole in the end", async (where) => {
		asked = [];
		const seen: number[] = [];
		const err = await downloadModel(dir, entry, via(where), (r) => seen.push(r)).then(() => null, (e: Error) => e);
		expect(err).toBeNull();
		expect(readFileSync(path.join(dir, entry.file)).equals(BYTES)).toBe(true);
		// And a vault that is kept with Git leaves the model out.
		expect(readdirSync(dir).sort()).toEqual([".gitignore", entry.file]);
		expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
		rmSync(path.join(dir, entry.file));
	}, 30_000);

	it("a connection that goes silent (the laptop slept) does not hang for good", async () => {
		asked = [];
		const stop = new AbortController();
		const ended = await Promise.race([
			downloadModel(dir, entry, via("/silent"), undefined, stop.signal).then(() => "done", (e: Error) => `error ${e.message}`),
			new Promise((r) => setTimeout(() => r("still waiting after 20 s"), 20_000)),
		]);
		stop.abort();
		await new Promise((r) => setTimeout(r, 200));
		rmSync(path.join(dir, entry.file), { force: true });
		expect(ended).toBe("done");
	}, 30_000);
});

describe("a download that was begun before", () => {
	const part = (): string => path.join(dir, `${entry.file}.part`);
	const whole = (): boolean => readFileSync(path.join(dir, entry.file)).equals(BYTES);
	const clean = (): void => {
		for (const f of readdirSync(dir)) if (f !== ".gitignore") rmSync(path.join(dir, f));
	};

	it("goes on behind what was there when Obsidian was closed", async () => {
		clean();
		asked = [];
		writeFileSync(part(), BYTES.subarray(0, 800_000));
		const seen: number[] = [];
		await downloadModel(dir, entry, via("/cut"), (r) => seen.push(r));
		expect(asked).toEqual(["/cut bytes=800000-"]);
		expect(Math.min(...seen)).toBeGreaterThan(800_000);
		expect(whole()).toBe(true);
	});

	it("is not asked for again when only the last step was missing", async () => {
		clean();
		writeFileSync(part(), BYTES);
		await downloadModel(dir, entry, { ...via("/cut"), download: async () => undefined });
		expect(whole()).toBe(true);
	});

	it.each([
		["its end is damaged", (): Buffer => Buffer.concat([BYTES.subarray(0, 700_000), Buffer.alloc(100_000)])],
		["it is longer than the model", (): Buffer => Buffer.alloc(1_200_000)],
	])("begins again by itself when %s", async (_why, left) => {
		clean();
		writeFileSync(part(), left());
		await downloadModel(dir, entry, via("/norange"));
		expect(whole()).toBe(true);
		expect(readdirSync(dir).sort()).toEqual([".gitignore", entry.file]);
	});

	it("keeps what came when the network is gone for good, and nothing when it is cancelled", async () => {
		clean();
		const gone = { ...real, wait: async () => undefined, download: async (_u: string, dest: string, say: (a: number, b: number) => void) => {
			if (!readdirSync(dir).some((f) => f.endsWith(".part"))) writeFileSync(dest, BYTES.subarray(0, 500_000));
			say(500_000, BYTES.length);
			throw new Error("getaddrinfo ENOTFOUND huggingface.co");
		} };
		await expect(downloadModel(dir, entry, gone)).rejects.toThrow("ENOTFOUND");
		expect(readFileSync(part())).toHaveLength(500_000);
		const stop = new AbortController();
		await expect(downloadModel(dir, entry, via("/cut"), () => stop.abort(), stop.signal)).rejects.toThrow("cancelled");
		expect(readdirSync(dir)).toEqual([".gitignore"]);
	});

	it("runs once when the setup and the settings both ask for it", async () => {
		clean();
		asked = [];
		const first: number[] = [];
		const second: number[] = [];
		await Promise.all([downloadModel(dir, entry, via("/cut"), (r) => first.push(r)), downloadModel(dir, entry, via("/cut"), (r) => second.push(r))]);
		expect(asked).toHaveLength(4);
		expect(second).toEqual(first);
		expect(whole()).toBe(true);
	});

	it("does not leave the beginning of another model behind", async () => {
		const [one, two] = WHISPER_MODELS as [ModelEntry, ModelEntry];
		const files = new Map<string, number>([[`/m/${one.file}.part`, 5]]);
		const fake: DownloadDeps = {
			exists: async (p) => files.has(p),
			size: async (p) => files.get(p) ?? 0,
			mkdir: async () => undefined,
			download: async (_u, dest) => void files.set(dest, two.bytes),
			sha256: async () => two.sha256,
			rename: async (a, b) => {
				files.set(b, files.get(a) ?? 0);
				files.delete(a);
			},
			unlink: async (p) => void files.delete(p),
			wait: async () => undefined,
		};
		await downloadModel("/m", two, fake);
		expect([...files.keys()]).toEqual([`/m/${two.file}`]);
		clean();
	});
});

describe("what node says about a program the system refuses", () => {
	it("a file that is not a program", async () => {
		const exe = path.join(dir, "whisper-server.exe");
		writeFileSync(exe, "this is not a program\n");
		const run = await deps.tryRun(exe);
		let server = "";
		try {
			const p = deps.nodeServerDeps().spawn(exe, []);
			p.onStderr((s) => (server += s));
			server += ` exit ${String(await new Promise((r) => p.onExit(r)))}`;
		} catch (err) {
			server = `throws: ${(err as Error).message}`;
		}
		rmSync(exe);
		expect(runProblem("win32", run)).not.toBeNull();
	});

	it("an ordinary end of whisper-server is not called refused", () => {
		expect(runProblem("win32", { code: 1, output: "error: failed to load model", error: "error: failed to load model" })).toBeNull();
		expect(runProblem("win32", { code: null, output: "" })).toBeNull();
	});
});
