import { describe, expect, it } from "vitest";
import { abortError } from "../src/core/abort";
import { hasOllama, LocalSetup, LOOK_EVERY_MS, LOOK_FOR_MS, SETUP_STEPS, type LocalSetupDeps, type SetupStep } from "../src/core/local-setup";

/** A computer on which parts appear when the test says so. */
class Computer {
	there = new Set<SetupStep>();
	opened: string[] = [];
	looks = 0;
	slept = 0;
	ended: { speech: boolean; chat: boolean }[] = [];
	ready: SetupStep[] = [];
	/** Called after each sleep, with how many there were. */
	afterSleep: (n: number) => void = () => undefined;
	downloadModel: LocalSetupDeps["downloadModel"] = async (say) => {
		say("Downloading: 50% of 1.62 GB");
		this.there.add("model");
	};
	deps: LocalSetupDeps = {
		ready: async (step) => {
			this.looks++;
			return this.there.has(step);
		},
		installWhisper: async () => {
			this.opened.push("whisper installer");
			return "The installer has opened";
		},
		getChatServer: async () => {
			this.opened.push("ollama.com");
			return "Install Ollama";
		},
		downloadModel: (say, signal) => this.downloadModel(say, signal),
		downloadChatModel: async () => void this.there.add("chatModel"),
		sleep: async () => {
			this.slept++;
			await new Promise((resolve) => setTimeout(resolve, 0));
			this.afterSleep(this.slept);
		},
		partReady: (step) => this.ready.push(step),
		ended: (result) => this.ended.push(result),
	};
	setup = new LocalSetup(this.deps);

	states(): string[] {
		return SETUP_STEPS.map((step) => this.setup.state(step).kind);
	}
}

describe("whether Ollama is installed", () => {
	const on = (platform: string, there: string, path: string | null = null): Promise<boolean> =>
		hasOllama({ platform, home: "/Users/j/", env: { LOCALAPPDATA: "C:\\Users\\j\\AppData\\Local" }, exists: async (p) => p === there, which: async () => path });

	it("finds it on the PATH and in the usual places", async () => {
		expect(await on("linux", "", "/usr/bin/ollama")).toBe(true);
		expect(await on("darwin", "/Applications/Ollama.app")).toBe(true);
		expect(await on("darwin", "/Users/j/Applications/Ollama.app")).toBe(true);
		expect(await on("win32", "C:\\Users\\j\\AppData\\Local\\Programs\\Ollama\\ollama.exe")).toBe(true);
		expect(await on("darwin", "/somewhere/else")).toBe(false);
	});
});

describe("Set it up for me", () => {
	it("gets what is missing, sees the installed programs by itself, and pulls the chat model once Ollama runs", async () => {
		const pc = new Computer();
		pc.afterSleep = (n) => {
			if (n === 5) pc.there.add("whisper");
			if (n === 9) pc.there.add("chat");
		};
		const texts = new Set<string>();
		pc.setup.subscribe(() => {
			for (const step of SETUP_STEPS) {
				const state = pc.setup.state(step);
				if ("text" in state && state.text) texts.add(state.text);
			}
		});
		await pc.setup.run();
		expect(pc.opened).toEqual(["whisper installer", "ollama.com"]);
		expect(pc.states()).toEqual(["done", "done", "done", "done"]);
		expect(pc.ready).toEqual(["whisper", "model", "chat", "chatModel"]);
		expect([...texts]).toEqual(expect.arrayContaining(["The installer has opened", "Install Ollama", "Downloading: 50% of 1.62 GB"]));
		expect(pc.ended).toEqual([{ speech: true, chat: true }]);
		expect(pc.setup.running).toBe(false);
	});

	it("opens and downloads nothing that is there already", async () => {
		const pc = new Computer();
		for (const step of SETUP_STEPS) pc.there.add(step);
		pc.downloadModel = async () => {
			throw new Error("must not be asked for");
		};
		await pc.setup.run();
		expect(pc.opened).toEqual([]);
		expect(pc.slept).toBe(0);
		expect(pc.ended).toEqual([{ speech: true, chat: true }]);
	});

	it("waits for a second look before it takes an installer for finished", async () => {
		const pc = new Computer();
		for (const step of ["model", "chat", "chatModel"] as const) pc.there.add(step);
		// Seen once while the files are being copied, gone, then there for good.
		pc.afterSleep = (n) => (n === 1 || n >= 3 ? pc.there.add("whisper") : pc.there.delete("whisper"));
		await pc.setup.run();
		expect(pc.slept).toBe(4);
		expect(pc.states()[0]).toBe("done");
	});

	it("a download that fails says why and does not stop the rest", async () => {
		const pc = new Computer();
		for (const step of ["whisper", "chat"] as const) pc.there.add(step);
		pc.downloadModel = async () => {
			throw new Error("SHA-256 mismatch");
		};
		await pc.setup.run();
		expect(pc.setup.state("model")).toEqual({ kind: "failed", reason: "SHA-256 mismatch" });
		expect(pc.states()).toEqual(["done", "failed", "done", "done"]);
		expect(pc.ended).toEqual([{ speech: false, chat: true }]);
		// Pressed again: it is tried again, and only what is missing.
		pc.downloadModel = async () => void pc.there.add("model");
		await pc.setup.run();
		expect(pc.ended[1]).toEqual({ speech: true, chat: true });
	});

	it("tries what it set up once: only when speech is there, and a test that fails is not called done", async () => {
		const pc = new Computer();
		let tests = 0;
		let fault: string | null = "whisper-server exited with code 3";
		const setup = new LocalSetup({
			...pc.deps,
			testText: "Testing",
			test: async () => {
				tests++;
				expect(setup.state("model")).toEqual({ kind: "working", text: "Testing" });
				// A lecture that waits for Whisper would begin now, and be timed with it.
				expect(pc.ready).not.toContain("model");
				if (fault) throw new Error(fault);
			},
		});
		pc.downloadModel = async () => {
			throw new Error("offline");
		};
		pc.there.add("whisper").add("chat").add("chatModel");
		await setup.run();
		expect(tests).toBe(0);
		pc.there.add("model");
		await setup.run();
		expect(setup.state("model")).toEqual({ kind: "failed", reason: "whisper-server exited with code 3" });
		expect(pc.ready).toContain("model");
		pc.ready = [];
		fault = null;
		await setup.run();
		expect(setup.state("model").kind).toBe("done");
		expect(tests).toBe(2);
		expect(pc.ended.map((e) => e.speech)).toEqual([false, false, true]);
	});

	it("a program that is there and does not start is not called done", async () => {
		const pc = new Computer();
		for (const step of SETUP_STEPS) pc.there.add(step);
		let problem: string | null = "Microsoft's Visual C++ runtime is missing";
		const setup = new LocalSetup({ ...pc.deps, problem: async (step) => (step === "whisper" ? problem : null) });
		await setup.run();
		expect(setup.state("whisper")).toEqual({ kind: "failed", reason: problem });
		expect(pc.ended).toEqual([{ speech: false, chat: true }]);
		problem = null;
		await setup.run();
		expect(setup.state("whisper").kind).toBe("done");
	});

	it("Stop ends the downloads and the looking, says nothing, and it can be started again", async () => {
		const pc = new Computer();
		pc.downloadModel = (_say, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(abortError())));
		pc.afterSleep = (n) => {
			if (n === 3) pc.setup.cancel();
		};
		const first = pc.setup.run();
		const second = pc.setup.run(); // a second press while it runs starts nothing
		await Promise.all([first, second]);
		expect(pc.opened).toEqual(["whisper installer", "ollama.com"]);
		expect(pc.states()).toEqual(["idle", "idle", "idle", "idle"]);
		expect(pc.ended).toEqual([]);
		expect(pc.setup.running).toBe(false);
		for (const step of SETUP_STEPS) pc.there.add(step);
		await pc.setup.run();
		expect(pc.ended).toEqual([{ speech: true, chat: true }]);
	});

	it("a check that fails counts as not there, and the looking has an end", async () => {
		let slept = 0;
		const setup = new LocalSetup({
			ready: async (step) => {
				if (step === "whisper") throw new Error("EPERM");
				return true;
			},
			installWhisper: async () => "",
			getChatServer: async () => "",
			downloadModel: async () => undefined,
			downloadChatModel: async () => undefined,
			sleep: async (ms) => void (slept += ms),
		});
		await setup.run();
		expect(slept).toBe(Math.ceil(LOOK_FOR_MS / LOOK_EVERY_MS) * LOOK_EVERY_MS);
		expect(setup.state("whisper").kind).toBe("failed");
	});
});
