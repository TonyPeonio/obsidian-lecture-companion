// Lifecycle of a locally spawned `whisper-server`. Process control, port probing and file
// checks are injected so this stays Obsidian- and Node-free and unit-testable.

import { said } from "../../i18n-en";
import { runProblem } from "./run-check";

export interface ProcessHandle {
	pid?: number;
	kill(): void;
	onExit(cb: (code: number | null) => void): void;
	onStderr(cb: (text: string) => void): void;
}

export interface ServerDeps {
	spawn(command: string, args: string[]): ProcessHandle;
	/** True when something answers HTTP on `url` (any status counts: the server has no index page). */
	probe(url: string): Promise<boolean>;
	freePort(): Promise<number>;
	exists(path: string): Promise<boolean>;
	/** True when what answers on `url` is a whisper-server. */
	isWhisper(url: string): Promise<boolean>;
	/** Whether a process of this number runs, started by whomever. */
	alive(pid: number): boolean;
	kill(pid: number): void;
	/** Node's process.platform: what an exit code means depends on it. */
	platform?: string;
	/** Injected so tests do not wait; defaults to the window timers. */
	timers?: Timers;
}

export interface Timers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

function windowTimers(): Timers {
	return {
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: (h) => window.clearTimeout(h as number),
	};
}

export interface ServerConfig {
	/** Absolute path to whisper-server; empty when not found. */
	binary: string;
	modelPath: string;
	threads: number;
	language: string;
	vadModelPath?: string;
	/** Appended verbatim, e.g. ["-fa"] for flash attention on GPU builds. */
	extraArgs?: string[];
	/** When set, no process is spawned; requests go to this URL instead. */
	remoteUrl?: string;
	/** Stop the local server after this long without a request. 0 = never. */
	idleUnloadMs: number;
	startupTimeoutMs?: number;
	pollIntervalMs?: number;
}

/** The whisper-server that was started last, kept outside the process: after a crash of Obsidian it is still running. */
export interface RunningServer {
	pid: number;
	url: string;
}

export interface RunningServerStore {
	read(): RunningServer | null;
	write(server: RunningServer | null): void;
}

export function parseRunningServer(raw: unknown): RunningServer | null {
	if (typeof raw !== "object" || raw === null) return null;
	const { pid, url } = raw as Record<string, unknown>;
	return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) ? { pid, url } : null;
}

/** How often, and how many seconds apart, a leftover server is looked for: it can still be loading its model. */
const LEFTOVER_LOOKS = 12;
const LEFTOVER_EVERY_MS = 5000;

export type ServerStatus = "stopped" | "starting" | "ready" | "error" | "remote";

export interface ServerState {
	status: ServerStatus;
	baseUrl?: string;
	message?: string;
	pid?: number;
}

export class WhisperServerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WhisperServerError";
	}
}

export function buildServerArgs(cfg: ServerConfig, port: number): string[] {
	const args = [
		"-m", cfg.modelPath,
		"-t", String(Math.max(1, Math.floor(cfg.threads))),
		"--host", "127.0.0.1",
		"--port", String(port),
		"-l", cfg.language.trim() || "en",
	];
	if (cfg.vadModelPath) args.push("--vad", "-vm", cfg.vadModelPath);
	if (cfg.extraArgs?.length) args.push(...cfg.extraArgs);
	return args;
}

/** Splits a user-typed argument string on whitespace, honouring double quotes. */
export function parseExtraArgs(text: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) out.push(m[1] ?? m[2] ?? "");
	return out.filter((a) => a.length > 0);
}

const DISPOSED = "whisper-server is not started: Lecture Companion was unloaded.";

export class WhisperServerManager {
	state: ServerState = { status: "stopped" };
	/** Last lines of the server's stderr, for the settings diagnostics panel. */
	readonly stderrTail: string[] = [];
	private proc?: ProcessHandle;
	private baseUrl?: string;
	private launchedSignature?: string;
	private starting?: Promise<string>;
	private idleTimer?: unknown;
	/** The plugin was unloaded: nothing is spawned any more (see `dispose`). */
	private disposed = false;
	private timers: Timers;

	constructor(
		private deps: ServerDeps,
		private getConfig: () => ServerConfig,
		private onState: (state: ServerState) => void = () => {},
		private store?: RunningServerStore,
	) {
		this.timers = deps.timers ?? windowTimers();
	}

	/** Returns a base URL ready to accept `/inference`, starting the server if needed. */
	async ensureRunning(): Promise<string> {
		if (this.disposed) throw new WhisperServerError(DISPOSED);
		const cfg = this.getConfig();
		if (cfg.remoteUrl?.trim()) {
			const url = cfg.remoteUrl.trim().replace(/\/+$/, "");
			if (this.proc) this.stop();
			this.setState({ status: "remote", baseUrl: url });
			return url;
		}
		const signature = JSON.stringify([cfg.binary, cfg.modelPath, cfg.threads, cfg.language, cfg.vadModelPath ?? "", cfg.extraArgs ?? []]);
		if (this.proc && this.baseUrl && this.launchedSignature === signature) {
			this.touch();
			return this.baseUrl;
		}
		if (this.starting) return this.starting;
		if (this.proc) this.stop();
		this.starting = this.start(cfg, signature).finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	/** Call after each request so the idle timer only fires when the server is unused. */
	touch(): void {
		this.clearIdle();
		const ms = this.getConfig().idleUnloadMs;
		if (ms > 0 && this.proc) {
			this.idleTimer = this.timers.setTimeout(() => this.stop("idle"), ms);
		}
	}

	/**
	 * Obsidian crashed or was ended by force: nobody stopped its whisper-server, which keeps the model in
	 * memory until the computer is switched off. Called once, at the next start. The number of a process
	 * is given to another program later on, so it is ended only while a whisper-server answers at the
	 * address it had.
	 */
	async endLeftover(): Promise<void> {
		const left = this.store?.read();
		if (!left) return;
		for (let look = 0; look < LEFTOVER_LOOKS && !this.disposed && this.deps.alive(left.pid); look++) {
			if (look > 0) await new Promise<void>((r) => this.timers.setTimeout(r, LEFTOVER_EVERY_MS));
			if (this.disposed) return;
			if (!(await this.deps.isWhisper(left.url))) continue;
			try {
				this.deps.kill(left.pid);
			} catch {
				// gone, or another user's
			}
			break;
		}
		// A server that was started meanwhile has taken its place there.
		if (!this.disposed && this.store?.read()?.pid === left.pid) this.store.write(null);
	}

	stop(reason = "stopped"): void {
		this.clearIdle();
		const proc = this.proc;
		this.proc = undefined;
		this.baseUrl = undefined;
		this.launchedSignature = undefined;
		if (proc) {
			try {
				proc.kill();
			} catch {
				// already gone
			}
			this.store?.write(null);
		}
		if (this.state.status !== "remote" || proc) {
			this.setState({ status: "stopped", message: reason === "idle" ? "Stopped after idle timeout" : undefined });
		}
	}

	/**
	 * Stops the server for good (the plugin is unloaded): a start that is still waiting for the
	 * binary, the model or a free port spawns nothing afterwards, and every later call is refused.
	 * Nobody would stop a server spawned after this.
	 */
	dispose(): void {
		this.disposed = true;
		this.stop();
	}

	get isRunning(): boolean {
		return this.proc !== undefined && this.baseUrl !== undefined;
	}

	private async start(cfg: ServerConfig, signature: string): Promise<string> {
		if (!cfg.binary) {
			throw said((m) => new WhisperServerError(m), "err.whisperMissing");
		}
		if (!(await this.deps.exists(cfg.binary))) {
			throw said((m) => new WhisperServerError(m), "err.whisperPath", { path: cfg.binary });
		}
		if (!cfg.modelPath || !(await this.deps.exists(cfg.modelPath))) {
			throw said((m) => new WhisperServerError(m), "err.whisperModel");
		}
		const port = await this.deps.freePort();
		// Disposed while the files and the port were looked at.
		if (this.disposed) throw new WhisperServerError(DISPOSED);
		const url = `http://127.0.0.1:${port}`;
		const args = buildServerArgs(cfg, port);
		this.setState({ status: "starting", message: `Loading ${cfg.modelPath.split(/[\\/]/).pop() ?? "model"}…` });

		let proc: ProcessHandle;
		try {
			proc = this.deps.spawn(cfg.binary, args);
		} catch (err) {
			const message = `Could not start whisper-server: ${(err as Error).message}`;
			this.setState({ status: "error", message });
			throw new WhisperServerError(message);
		}
		this.proc = proc;
		this.launchedSignature = signature;
		if (proc.pid) this.store?.write({ pid: proc.pid, url });
		let exitCode: number | null | undefined;
		proc.onStderr((text) => this.pushStderr(text));
		proc.onExit((code) => {
			exitCode = code ?? -1;
			if (this.proc === proc) {
				this.proc = undefined;
				this.baseUrl = undefined;
				this.launchedSignature = undefined;
				this.store?.write(null);
				this.clearIdle();
				this.setState({
					status: "error",
					message: this.whyItEnded(exitCode, `whisper-server exited (code ${String(exitCode)}).`),
				});
			}
		});

		const timeout = cfg.startupTimeoutMs ?? 120_000;
		const interval = cfg.pollIntervalMs ?? 500;
		const sleep = (ms: number): Promise<void> => new Promise<void>((r) => this.timers.setTimeout(r, ms));
		const started = Date.now();
		for (;;) {
			if (exitCode !== undefined) {
				throw new WhisperServerError(this.whyItEnded(exitCode, `whisper-server exited with code ${String(exitCode)} during startup.`));
			}
			if (await this.deps.probe(url)) break;
			if (Date.now() - started > timeout) {
				this.stop();
				const message = `whisper-server did not become ready within ${Math.round(timeout / 1000)} s.`;
				this.setState({ status: "error", message });
				throw new WhisperServerError(message);
			}
			await sleep(interval);
		}
		if (this.proc !== proc) {
			throw new WhisperServerError("whisper-server was stopped while starting.");
		}
		this.baseUrl = url;
		this.setState({ status: "ready", baseUrl: url, pid: proc.pid });
		this.touch();
		return url;
	}

	private pushStderr(text: string): void {
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			this.stderrTail.push(line);
			if (this.stderrTail.length > 50) this.stderrTail.shift();
		}
	}

	/** A known reason in words; else what is known, with the last line it printed. */
	private whyItEnded(code: number | null, otherwise: string): string {
		const problem = runProblem(this.deps.platform ?? "", { code, output: this.stderrTail.join("\n"), error: this.lastStderrLine() });
		return problem?.text ?? `${otherwise} ${this.lastStderrLine()}`.trim();
	}

	private lastStderrLine(): string {
		return this.stderrTail[this.stderrTail.length - 1] ?? "";
	}

	private clearIdle(): void {
		if (this.idleTimer !== undefined) {
			this.timers.clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}

	private setState(state: ServerState): void {
		this.state = state;
		this.onState(state);
	}
}
