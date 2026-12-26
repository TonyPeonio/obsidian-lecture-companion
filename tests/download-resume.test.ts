// The model's download over a connection that breaks: against a real server on this computer.
import { createHash } from "crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as deps from "../src/node/deps";
import { downloadModel, type ModelEntry } from "../src/core/whisper/models";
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
