// The functions that touch the real computer (src/node): programs, files, downloads. They run here for
// real, in a temporary folder and against a server on this computer. And the stand-ins the other tests
// use (fake-machine.ts) must have the same functions, or those tests would test something else.

import { createHash } from "crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { tmpdir } from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as convert from "../src/node/convert";
import * as deps from "../src/node/deps";
import * as recorder from "../src/recorder";
import * as fake from "./fake-machine";

let dir = "";
let server: Server;
let base = "";
const BYTES = Buffer.alloc(300_000, 7);

beforeAll(async () => {
	dir = mkdtempSync(path.join(tmpdir(), "lecture-companion-test-"));
	server = createServer((req, res) => {
		if (req.url === "/moved") return void res.writeHead(302, { location: "/file" }).end();
		if (req.url === "/round") return void res.writeHead(302, { location: "/round" }).end();
		if (req.url === "/gone") return void res.writeHead(404).end("no");
		res.writeHead(200, { "content-length": BYTES.length });
		if (req.url === "/file") return void res.end(BYTES);
		res.write(BYTES.subarray(0, 1000));
		// "/broken" loses the connection; "/slow" never sends the rest.
		if (req.url === "/broken") setTimeout(() => res.destroy(), 20);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
	server.closeAllConnections();
	server.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("the stand-ins of the tests", () => {
	const functions = (module: object): string[] => Object.entries(module).filter(([, v]) => typeof v === "function").map(([k]) => k);

	it.each([["src/node/deps", deps], ["src/node/convert", convert]] as const)("have every function of %s", (_name, real) => {
		expect(functions(real).filter((name) => typeof (fake as Record<string, unknown>)[name] !== "function")).toEqual([]);
	});

	it.each(["nodeLocateDeps", "nodeServerDeps", "nodeDownloadDeps"] as const)("%s gives the same members", (name) => {
		const members = (o: object): string[] => Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${typeof v}`).sort();
		expect(members(fake[name]())).toEqual(members(deps[name]()));
	});

	it("the microphone has the members of the real one", () => {
		const own = (type: { prototype: object }): string[] => Object.getOwnPropertyNames(type.prototype);
		const wanted: (keyof recorder.LectureRecorder)[] = ["start", "stop", "pause", "resume"];
		for (const name of wanted) {
			expect(own(recorder.MicRecorder), name).toContain(name);
			expect(own(fake.FakeRecorder), name).toContain(name);
		}
	});
});

describe("programs", () => {
	it("finds a program on the PATH, and says null for one that is not there", async () => {
		expect(await deps.which("node")).toMatch(/node/i);
		expect(await deps.which("no-such-program-anywhere")).toBeNull();
	});

	it("starts a program and hears what it says and how it ends", async () => {
		const child = deps.nodeServerDeps().spawn(process.execPath, ["-e", "console.log('out'); console.error('err'); process.exitCode = 3"]);
		let said = "";
		child.onStderr((text) => (said += text));
		expect(await new Promise((resolve) => child.onExit(resolve))).toBe(3);
		await new Promise((r) => setTimeout(r, 50));
		expect(said).toContain("err");
		expect(said).toContain("out");
	});

	it("stops a program it has started", async () => {
		const child = deps.nodeServerDeps().spawn(process.execPath, ["-e", "setInterval(() => 0, 1000)"]);
		const ended = new Promise((resolve) => child.onExit(resolve));
		child.kill();
		await ended;
	});

	it("a program that cannot be started is an end, not an exception", async () => {
		const child = deps.nodeServerDeps().spawn(path.join(dir, "nothing-here"), []);
		expect(await new Promise((resolve) => child.onExit(resolve))).toBe(-1);
		expect(await deps.tryRun(path.join(dir, "nothing-here"))).toMatchObject({ code: null, error: expect.any(String) as string });
	});

	it("tryRun gives what the program printed, and does not wait for one that goes on", async () => {
		expect(await deps.tryRun(process.execPath, ["-e", "console.log('usage')"], 20_000)).toMatchObject({ code: 0, output: expect.stringContaining("usage") as string });
		const start = performance.now();
		expect((await deps.tryRun(process.execPath, ["-e", "setTimeout(() => 0, 5000)"], 300)).code).toBeNull();
		expect(performance.now() - start).toBeLessThan(4500);
	});

	it("a free port is one a server can use; probe knows whether one answers", async () => {
		const d = deps.nodeServerDeps();
		const port = await d.freePort();
		expect(port).toBeGreaterThan(1023);
		expect(await d.probe(`http://127.0.0.1:${port}/`)).toBe(false);
		expect(await d.probe(`${base}/gone`)).toBe(true);
		// Something answers there, and it is no whisper-server.
		expect(await d.isWhisper(`${base}/gone`)).toBe(false);
		expect(await d.isWhisper(`http://127.0.0.1:${port}/`)).toBe(false);
	});

	it("knows a whisper-server by its header or its page, and ends a process by its number", async () => {
		const d = deps.nodeServerDeps();
		const child = d.spawn(process.execPath, ["-e", "require('http').createServer((q, s) => { if (q.url === '/page') s.end('<title>Whisper.cpp Server</title>'); else s.writeHead(404, { Server: 'whisper.cpp' }).end(); }).listen(0, '127.0.0.1', function () { console.log('port ' + this.address().port); })"]);
		const port = await new Promise<string>((resolve) => child.onStderr((text) => resolve(/port (\d+)/.exec(text)?.[1] ?? "")));
		expect(await d.isWhisper(`http://127.0.0.1:${port}`)).toBe(true);
		expect(await d.isWhisper(`http://127.0.0.1:${port}/page`)).toBe(true);
		const pid = child.pid ?? 0;
		expect(d.alive(pid)).toBe(true);
		const ended = new Promise((resolve) => child.onExit(resolve));
		d.kill(pid);
		await ended;
		expect(d.alive(pid)).toBe(false);
	});
});

describe("downloads", () => {
	const d = deps.nodeDownloadDeps();
	const target = (name: string): string => path.join(dir, name);

	it("writes the file, follows a redirect and says how far it is", async () => {
		const progress: [number, number][] = [];
		await d.download(`${base}/moved`, target("a"), (received, total) => progress.push([received, total]));
		expect(readFileSync(target("a")).equals(BYTES)).toBe(true);
		expect(progress.at(-1)).toEqual([BYTES.length, BYTES.length]);
		expect(await d.size(target("a"))).toBe(BYTES.length);
		expect(await d.sha256(target("a"))).toBe(createHash("sha256").update(BYTES).digest("hex"));
	});

	it("fails for an error of the server, for a circle, and for a connection that is lost", async () => {
		await expect(d.download(`${base}/gone`, target("b"), () => undefined)).rejects.toThrow("404");
		await expect(d.download(`${base}/round`, target("b"), () => undefined)).rejects.toThrow("redirects");
		await expect(d.download(`${base}/broken`, target("b"), () => undefined)).rejects.toThrow();
	});

	it("is cancelled in the middle", async () => {
		const stop = new AbortController();
		await expect(d.download(`${base}/slow`, target("c"), () => stop.abort(), stop.signal)).rejects.toMatchObject({ name: "AbortError" });
	});

	it("renames, makes folders, and removing what is not there is no error", async () => {
		writeFileSync(target("part"), "x");
		await d.mkdir(path.join(dir, "deep", "er"));
		await d.rename(target("part"), path.join(dir, "deep", "er", "whole"));
		expect(await d.exists(path.join(dir, "deep", "er", "whole"))).toBe(true);
		expect(await d.exists(target("part"))).toBe(false);
		await d.unlink(target("part"));
		await d.unlink(path.join(dir, "deep", "er", "whole"));
		expect(existsSync(path.join(dir, "deep", "er", "whole"))).toBe(false);
	});
});

describe("the computer", () => {
	it("has processors and memory, and leaves some of them to the student", () => {
		expect(deps.cpuCount()).toBeGreaterThan(0);
		expect(deps.defaultThreads()).toBeGreaterThan(0);
		expect(deps.defaultThreads()).toBeLessThanOrEqual(deps.cpuCount());
		expect(deps.ramGb()).toBeGreaterThan(0.5);
	});
});
