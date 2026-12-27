/// <reference types="node" />
// Node-backed implementations of the core's injected dependencies. This plugin is desktop-only
// (`isDesktopOnly: true`), so Node built-ins are available in Obsidian's renderer.

import { spawn } from "child_process";
import { createHash } from "crypto";
import { createReadStream, createWriteStream, mkdirSync, promises as fs, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import * as http from "http";
import * as https from "https";
import * as net from "net";
import * as os from "os";
import { dirname, join } from "path";
import { setTimeout as sleep } from "timers/promises";
import type { TextFiles } from "../core/unfinished";
import type { DownloadDeps } from "../core/whisper/models";
import type { LocateDeps } from "../core/whisper/locate";
import type { RunResult } from "../core/whisper/run-check";
import type { ProcessHandle, ServerDeps } from "../core/whisper/server";

export async function exists(path: string): Promise<boolean> {
	try {
		await fs.access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * A mark of this computer, for telling it from another one that was set up as a copy of it: made from the
 * processor and the memory, which nobody can read out of it. (The computer's name changes with the network.)
 */
export function machineMark(): string {
	const what = [os.platform(), os.arch(), os.cpus()[0]?.model ?? "", Math.round(os.totalmem() / 1024 ** 3)].join("|");
	return createHash("sha256").update(what).digest("hex").slice(0, 12);
}

/** The plugin's own small files: copies of notes that are being written (core/unfinished), what it remembers (core/local-store). */
export function nodeTextFiles(): TextFiles {
	const write = (path: string, text: string): void => {
		try {
			writeFileSync(path, text, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			// The first one. They are of this computer: a vault that is kept with Git leaves them out.
			const folder = dirname(path);
			mkdirSync(folder, { recursive: true });
			writeFileSync(join(folder, ".gitignore"), "*\n", "utf8");
			writeFileSync(path, text, "utf8");
		}
	};
	return {
		write,
		replace: (path, text) => {
			write(`${path}.new`, text);
			try {
				renameSync(`${path}.new`, path);
			} catch {
				// Windows does not rename onto a file that another program is reading at that moment.
				writeFileSync(path, text, "utf8");
				rmSync(`${path}.new`, { force: true });
			}
		},
		read: (path) => readFileSync(path, "utf8"),
		rename: (from, to) => renameSync(from, to),
		writtenAt: (path) => statSync(path).mtimeMs,
		remove: (path) => rmSync(path, { force: true }),
		list: (folder) => readdirSync(folder),
	};
}

export function cpuCount(): number {
	const n = os.cpus().length;
	return n > 0 ? n : 4;
}

/**
 * whisper.cpp runs fastest with one thread per physical core; hyper-threads add contention.
 * Node cannot see physical cores, so assume SMT on x86 with 8+ logical CPUs (ARM processors have none).
 */
export function defaultThreads(): number {
	const logical = cpuCount();
	if (process.platform === "darwin" || process.arch === "arm64" || logical < 8) return logical;
	return Math.max(4, Math.floor(logical / 2));
}

export interface GpuInfo {
	vendor: "nvidia" | "apple" | "none";
	name?: string;
	/** Dedicated memory of an NVIDIA card. */
	vramGb?: number;
}

/** Total RAM in GB. */
export function ramGb(): number {
	return os.totalmem() / 1024 ** 3;
}

/** NVIDIA via nvidia-smi (Windows/Linux); Apple silicon uses Metal through the Homebrew build automatically. */
export async function detectGpu(): Promise<GpuInfo> {
	if (process.platform === "darwin") return { vendor: process.arch === "arm64" ? "apple" : "none" };
	const smi = process.platform === "win32" ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\nvidia-smi.exe` : await which("nvidia-smi");
	if (!smi || !(await exists(smi))) return { vendor: "none" };
	const name = await new Promise<string>((resolve) => {
		let out = "";
		try {
			const child = spawn(smi, ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
			child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
			child.on("error", () => resolve(""));
			child.on("close", () => resolve(out.split(/\r?\n/)[0]?.trim() ?? ""));
		} catch {
			resolve("");
		}
	});
	// "NVIDIA GeForce RTX 4070, 12282" (MiB)
	const [gpuName, mib] = name.split(",").map((x) => x.trim());
	const vram = Number(mib);
	return gpuName ? { vendor: "nvidia", name: gpuName, ...(Number.isFinite(vram) && vram > 0 ? { vramGb: vram / 1024 } : {}) } : { vendor: "none" };
}

/** Writes the installer script next to the plugin and opens it in a visible PowerShell window. */
export async function runWindowsInstaller(scriptDir: string, scriptText: string, args: (scriptPath: string) => { command: string; args: string[] }): Promise<string> {
	await fs.mkdir(scriptDir, { recursive: true });
	const scriptPath = `${scriptDir.replace(/[\\/]+$/, "")}\\install-whisper-windows.ps1`;
	await fs.writeFile(scriptPath, scriptText, "utf8");
	const { command, args: argv } = args(scriptPath);
	// The launcher itself stays hidden and exits at once; Start-Process inside it opens the visible window.
	await new Promise<void>((resolve, reject) => {
		let err = "";
		const child = spawn(command, argv, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
		child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || `launcher exited with code ${String(code)}`))));
	});
	return scriptPath;
}

export function nodeLocateDeps(): LocateDeps {
	return {
		platform: process.platform,
		home: os.homedir(),
		env: process.env,
		exists,
		which: (name) => which(name),
	};
}

/** `where` on Windows, `which` elsewhere. Resolves to the first hit or null. */
export function which(name: string): Promise<string | null> {
	return new Promise((resolve) => {
		const cmd = process.platform === "win32" ? "where" : "which";
		let out = "";
		let child;
		try {
			child = spawn(cmd, [name], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolve(null);
			return;
		}
		child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
		child.on("error", () => resolve(null));
		child.on("close", (code) => {
			const first = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
			resolve(code === 0 && first ? first : null);
		});
	});
}

/**
 * Starts a program for its `--help` and says how that ended. One the system cannot start ends at
 * once; one that is still busy after `waitMs` (whisper.cpp prepares the graphics code of a Mac the
 * first time) has started, and is left to finish.
 */
export function tryRun(command: string, args: string[] = ["--help"], waitMs = 5000): Promise<RunResult> {
	return new Promise((resolve) => {
		let output = "";
		try {
			const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
			AbortSignal.timeout(waitMs).addEventListener("abort", () => resolve({ code: null, output }), { once: true });
			const add = (d: Buffer): void => {
				if (output.length < 20_000) output += d.toString();
			};
			child.stdout?.on("data", add);
			child.stderr?.on("data", add);
			child.on("error", (err) => resolve({ code: null, output, error: err.message }));
			child.on("close", (code) => resolve({ code, output }));
		} catch (err) {
			resolve({ code: null, output, error: (err as Error).message });
		}
	});
}

export function nodeServerDeps(): ServerDeps {
	return {
		platform: process.platform,
		spawn(command, args): ProcessHandle {
			const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
			const stderrListeners: ((text: string) => void)[] = [];
			const exitListeners: ((code: number | null) => void)[] = [];
			const forward = (d: Buffer): void => {
				const text = d.toString();
				for (const l of stderrListeners) l(text);
			};
			child.stdout?.on("data", forward);
			child.stderr?.on("data", forward);
			let exited = false;
			const fire = (code: number | null): void => {
				if (exited) return;
				exited = true;
				for (const l of exitListeners) l(code);
			};
			child.on("exit", (code) => fire(code));
			child.on("error", (err) => {
				forward(Buffer.from(`${err.message}\n`));
				fire(-1);
			});
			return {
				pid: child.pid,
				kill: () => {
					if (!exited) child.kill();
				},
				onExit: (cb) => exitListeners.push(cb),
				onStderr: (cb) => stderrListeners.push(cb),
			};
		},
		probe: (url) =>
			new Promise<boolean>((resolve) => {
				const req = http.get(url, { timeout: 1500 }, (res) => {
					res.resume();
					resolve(true);
				});
				req.on("timeout", () => {
					req.destroy();
					resolve(false);
				});
				req.on("error", () => resolve(false));
			}),
		isWhisper: (url) =>
			new Promise<boolean>((resolve) => {
				const req = http.get(url, { timeout: 1500 }, (res) => {
					let page = "";
					res.on("data", (d: Buffer) => (page += page.length < 4000 ? d.toString() : ""));
					res.on("error", () => resolve(false));
					res.on("end", () => resolve(/whisper/i.test(`${String(res.headers.server ?? "")} ${page}`)));
				});
				req.on("timeout", () => {
					req.destroy();
					resolve(false);
				});
				req.on("error", () => resolve(false));
			}),
		alive: (pid) => {
			try {
				return process.kill(pid, 0);
			} catch {
				return false;
			}
		},
		kill: (pid) => void process.kill(pid),
		freePort: () =>
			new Promise<number>((resolve, reject) => {
				const server = net.createServer();
				server.unref();
				server.on("error", reject);
				server.listen(0, "127.0.0.1", () => {
					const addr = server.address();
					const port = typeof addr === "object" && addr ? addr.port : 0;
					server.close(() => (port ? resolve(port) : reject(new Error("No free port"))));
				});
			}),
		exists,
	};
}

export function nodeDownloadDeps(silentMs = SILENT_MS): DownloadDeps {
	return {
		exists,
		size: async (p) => (await fs.stat(p)).size,
		// The models lie in the plugin's folder: a vault that is kept with Git must not take gigabytes along (GitHub refuses the file, and with it the student's backup).
		mkdir: (dir) => fs.mkdir(dir, { recursive: true }).then(() => fs.writeFile(`${dir}/.gitignore`, "*\n", { flag: "wx" }).catch(() => undefined)),
		download: (url, dest, onProgress, signal) => download(url, dest, onProgress, signal, silentMs),
		sha256: (p) =>
			new Promise<string>((resolve, reject) => {
				const hash = createHash("sha256");
				const stream = createReadStream(p);
				stream.on("data", (d: string | Buffer) => hash.update(d));
				stream.on("error", reject);
				stream.on("end", () => resolve(hash.digest("hex")));
			}),
		rename: (from, to) => fs.rename(from, to),
		unlink: (p) => fs.unlink(p).catch(() => undefined),
		wait: (ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined),
	};
}

/** A connection on which nothing comes for this long is dead: a laptop that slept is told of it by nobody. */
const SILENT_MS = 30_000;

/** Streams a URL to disk following redirects (Hugging Face redirects to its CDN), behind what the file has already. */
export async function download(
	url: string,
	dest: string,
	onProgress: (received: number, total: number) => void,
	signal?: AbortSignal,
	silentMs = SILENT_MS,
	redirects = 0,
): Promise<void> {
	const have = await fs.stat(dest).then((s) => s.size, () => 0);
	return new Promise<void>((resolve, reject) => {
		if (redirects > 10) {
			reject(new Error("Too many redirects"));
			return;
		}
		const lib = url.startsWith("http:") ? http : https;
		const req = lib.get(url, { timeout: silentMs, headers: { "User-Agent": "obsidian-lecture-companion", ...(have > 0 ? { Range: `bytes=${have}-` } : {}) } }, (res) => {
			const status = res.statusCode ?? 0;
			if (status >= 300 && status < 400 && res.headers.location) {
				res.resume();
				const next = new URL(res.headers.location, url).toString();
				download(next, dest, onProgress, signal, silentMs, redirects + 1).then(resolve, reject);
				return;
			}
			// Nothing is missing behind what is there.
			if (status === 416 && have > 0) {
				res.resume();
				resolve();
				return;
			}
			if (status !== 200 && status !== 206) {
				res.resume();
				reject(new Error(`HTTP ${status} from ${new URL(url).host}`));
				return;
			}
			// 200: the server does not go on, the file comes from the beginning.
			const from = status === 206 ? have : 0;
			const total = from + Number(res.headers["content-length"] ?? 0);
			let received = from;
			const file = createWriteStream(dest, { flags: from > 0 ? "a" : "w" });
			const abort = (): void => {
				req.destroy();
				file.destroy();
				const err = new Error("Download cancelled");
				err.name = "AbortError";
				reject(err);
			};
			if (signal?.aborted) {
				abort();
				return;
			}
			signal?.addEventListener("abort", abort, { once: true });
			const whole = (): void => {
				signal?.removeEventListener("abort", abort);
				resolve();
			};
			res.on("data", (chunk: Buffer) => {
				received += chunk.length;
				onProgress(received, total);
			});
			res.on("error", (err) => {
				// What came is written first: the next attempt goes on behind it.
				signal?.removeEventListener("abort", abort);
				file.off("finish", whole);
				file.end(() => reject(err));
			});
			file.on("error", reject);
			file.on("finish", whole);
			res.pipe(file);
		});
		req.on("timeout", () => req.destroy(new Error("The connection was lost.")));
		req.on("error", reject);
	});
}
