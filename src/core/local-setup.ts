// "Set it up for me": everything the plugin needs on this computer, from one button. Whisper, its
// model, the chat server and its model are fetched side by side; what a plugin may not do itself
// (install a program) is opened for the student, and the setup sees by itself when it is done.
// It belongs to the plugin, not to the dialog: closing the dialog cancels no download.

import { said } from "../i18n-en";
import { abortError, isAbortError } from "./abort";
import type { LocateDeps } from "./whisper/locate";

export type SetupStep = "whisper" | "model" | "chat" | "chatModel";
export const SETUP_STEPS: readonly SetupStep[] = ["whisper", "model", "chat", "chatModel"];

export type SetupState =
	| { kind: "idle" }
	/** `text`: how far a download is, once it has begun. */
	| { kind: "working"; text: string }
	/** The student has something to do outside Obsidian (an installer, a website): what `text` says. */
	| { kind: "yours"; text: string }
	| { kind: "done" }
	| { kind: "failed"; reason: string };

export interface LocalSetupDeps {
	/** Whether each part is there already. A check that fails counts as "not there". */
	ready(step: SetupStep): Promise<boolean>;
	/** Why a part that is there does not work (a program Windows cannot start), or null. */
	problem?(step: SetupStep): Promise<string | null>;
	/** Opens what installs whisper.cpp (Windows) or prepares the command (elsewhere); answers what the student has to do. */
	installWhisper(): Promise<string>;
	/** Opens the page Ollama is downloaded from; answers what the student has to do. */
	getChatServer(): Promise<string>;
	downloadModel(onProgress: (text: string) => void, signal: AbortSignal): Promise<void>;
	downloadChatModel(onProgress: (text: string) => void, signal: AbortSignal): Promise<void>;
	/** Transcribes a moment of sound with what was set up; rejects when that does not work. */
	test?(signal: AbortSignal): Promise<void>;
	/** What the model's row says meanwhile. */
	testText?: string;
	/** Resolves after this long, or when the signal is aborted. */
	sleep(ms: number, signal: AbortSignal): Promise<void>;
	/** A part became ready. */
	partReady?(step: SetupStep): void;
	/** Speech works, and the chat model is still on its way (that can take an hour). */
	speechReady?(): void;
	/** Everything has been tried: whether speech and summaries work now. */
	ended?(result: { speech: boolean; chat: boolean }): void;
	log?(message: string): void;
	/** What went wrong, as the row says it; the log has the English message. */
	reasonOf?(err: unknown): string;
}

/**
 * Whether Ollama is on this computer, running or not. Its usual places are looked at as well: an
 * app started from the Dock does not have the shell's PATH.
 */
export async function hasOllama(deps: LocateDeps): Promise<boolean> {
	if (await deps.which("ollama")) return true;
	const home = deps.home.replace(/[\\/]+$/, "");
	const places =
		deps.platform === "win32"
			? [`${deps.env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\Programs\\Ollama\\ollama.exe`]
			: ["/Applications/Ollama.app", `${home}/Applications/Ollama.app`, "/opt/homebrew/bin/ollama", "/usr/local/bin/ollama", "/usr/bin/ollama"];
	for (const place of places) if (await deps.exists(place)) return true;
	return false;
}

/** How often a program the student is installing is looked for, and for how long. */
export const LOOK_EVERY_MS = 4000;
export const LOOK_FOR_MS = 60 * 60_000;

export class LocalSetup {
	private states: Record<SetupStep, SetupState> = { whisper: { kind: "idle" }, model: { kind: "idle" }, chat: { kind: "idle" }, chatModel: { kind: "idle" } };
	private abort: AbortController | null = null;
	private listeners = new Set<() => void>();

	constructor(private deps: LocalSetupDeps) {}

	get running(): boolean {
		return this.abort !== null;
	}

	state(step: SetupStep): SetupState {
		return this.states[step];
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** Runs every step that is not done yet. A second call while it runs does nothing. */
	async run(): Promise<void> {
		if (this.abort) return;
		const abort = new AbortController();
		this.abort = abort;
		const { signal } = abort;
		for (const step of SETUP_STEPS) this.states[step] = { kind: "idle" };
		this.emit();
		let tried = false;
		const [worked, chat] = await Promise.all([
			Promise.all([
				this.step("whisper", signal, () => this.installed("whisper", () => this.deps.installWhisper(), signal)),
				this.step("model", signal, () => this.deps.downloadModel((text) => this.set("model", { kind: "working", text }), signal)),
			]).then(async ([whisper, model]) => {
				const works = whisper && model && (tried = true) && (await this.tested(signal));
				// Said only now: a lecture that waits for Whisper begins at once, and would take part in the test.
				if (whisper) this.deps.partReady?.("whisper");
				if (model) this.deps.partReady?.("model");
				if (works && this.states.chatModel.kind !== "done" && this.states.chat.kind !== "failed" && this.states.chatModel.kind !== "failed") this.deps.speechReady?.();
				return works;
			}),
			// The chat model is downloaded by the chat server, so it comes after it.
			this.step("chat", signal, () => this.installed("chat", () => this.deps.getChatServer(), signal)).then(
				(there) => there && this.step("chatModel", signal, () => this.deps.downloadChatModel((text) => this.set("chatModel", { kind: "working", text }), signal)),
			),
		]);
		// What had failed was perhaps made good with its row's own button while the chat model was on its way.
		const mended = !worked && !tried && !signal.aborted && (await this.isReady("whisper")) && (await this.isReady("model")) && !(await this.deps.problem?.("whisper").catch(() => null));
		const speech = worked || (mended && (await this.tested(signal)));
		this.abort = null;
		this.emit();
		if (!signal.aborted) this.deps.ended?.({ speech, chat });
	}

	/** The student closed the installer or lost the command: opened again, while the looking and the downloads go on. */
	async again(step: SetupStep): Promise<void> {
		if (this.states[step].kind !== "yours") return;
		try {
			const text = await (step === "whisper" ? this.deps.installWhisper() : this.deps.getChatServer());
			if (this.states[step].kind === "yours") this.set(step, { kind: "yours", text });
		} catch (err) {
			this.deps.log?.(`Setup (${step}): ${err instanceof Error ? err.message : String(err)}`);
			if (this.states[step].kind === "yours") this.set(step, { kind: "yours", text: this.deps.reasonOf?.(err) ?? String(err) });
		}
	}

	/** Stops the downloads and the looking. A program that is being installed outside goes on. */
	cancel(): void {
		this.abort?.abort();
	}

	/** Everything for speech is there: tried once, so that a fault shows now and not in the lecture hall. */
	private async tested(signal: AbortSignal): Promise<boolean> {
		if (!this.deps.test || signal.aborted) return !signal.aborted;
		try {
			this.set("model", { kind: "working", text: this.deps.testText ?? "" });
			await this.deps.test(signal);
			if (signal.aborted) throw abortError();
			this.set("model", { kind: "done" });
			return true;
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			if (!signal.aborted) this.deps.log?.(`Setup (test): ${reason}`);
			this.set("model", signal.aborted ? { kind: "idle" } : { kind: "failed", reason: this.deps.reasonOf?.(err) ?? reason });
			return false;
		}
	}

	/** One step: nothing to do when its part is there, else the work. True when the part is there in the end. */
	private async step(step: SetupStep, signal: AbortSignal, work: () => Promise<void>): Promise<boolean> {
		try {
			this.set(step, { kind: "working", text: "" });
			if (!(await this.isReady(step))) {
				if (signal.aborted) throw abortError();
				await work();
			}
			const problem = await this.deps.problem?.(step).catch(() => null);
			if (signal.aborted) throw abortError();
			if (problem) throw new Error(problem);
			this.set(step, { kind: "done" });
			if (step === "chat" || step === "chatModel") this.deps.partReady?.(step);
			return true;
		} catch (err) {
			if (signal.aborted || isAbortError(err)) this.set(step, { kind: "idle" });
			else {
				const reason = err instanceof Error ? err.message : String(err);
				this.deps.log?.(`Setup (${step}): ${reason}`);
				this.set(step, { kind: "failed", reason: this.deps.reasonOf?.(err) ?? reason });
			}
			return false;
		}
	}

	/**
	 * Opens an installer and looks for the program until it is there. Found twice in a row: an
	 * installer that is still copying shows the program before the files it needs.
	 */
	private async installed(step: SetupStep, open: () => Promise<string>, signal: AbortSignal): Promise<void> {
		this.set(step, { kind: "yours", text: await open() });
		let found = 0;
		for (let waited = 0; waited < LOOK_FOR_MS; waited += LOOK_EVERY_MS) {
			await this.deps.sleep(LOOK_EVERY_MS, signal);
			if (signal.aborted) throw abortError();
			found = (await this.isReady(step)) ? found + 1 : 0;
			if (found >= 2) return;
		}
		throw said((m) => new Error(m), "setup.notFound");
	}

	private isReady(step: SetupStep): Promise<boolean> {
		return this.deps.ready(step).catch(() => false);
	}

	private set(step: SetupStep, state: SetupState): void {
		this.states[step] = state;
		this.emit();
	}

	private emit(): void {
		for (const fn of [...this.listeners]) fn();
	}
}
