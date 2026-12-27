// The microphone and the computer's sound, with the browser's audio parts replaced: what is asked of
// the system, what is handed on, and that everything is let go of again. A track that is not stopped
// leaves the red microphone sign on after the lecture.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "./obsidian-mock";
import { AUDIO_SLICE_MS, decodeAudioFile, desktopPlatform, MicRecorder, NO_ANSWER_END_MS, NO_ANSWER_SAY_MS, TARGET_RATE, type RecorderOptions } from "../src/recorder";

class Track {
	stopped = false;
	private ended: (() => void)[] = [];
	constructor(readonly kind: "audio" | "video") {}
	stop(): void {
		this.stopped = true;
	}
	addEventListener(_type: string, fn: () => void): void {
		this.ended.push(fn);
	}
	/** Unplugged, or taken away by the system. */
	lose(): void {
		for (const fn of this.ended) fn();
	}
}
class Stream {
	constructor(readonly tracks: Track[]) {
		all.push(...tracks);
	}
	getTracks = (): Track[] => this.tracks;
	getAudioTracks = (): Track[] => this.tracks.filter((t) => t.kind === "audio");
}
const all: Track[] = [];
let asked: MediaStreamConstraints[] = [];
let give: (c: MediaStreamConstraints) => Stream | Error;
let contexts: Context[] = [];
let rate = TARGET_RATE;
let refuseRate = false;
let refuseBlob = false;
let types: string[] = [];
let recorders: Recorder[] = [];
let sources: { id: string; name: string }[] | null = null;

const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 }, stream: new Stream([]) });
class Context {
	state = "suspended";
	closed = false;
	modules: string[] = [];
	sampleRate: number;
	audioWorklet = {
		addModule: async (url: string) => {
			if (refuseBlob && url.startsWith("blob:")) throw new Error("blocked by the content security policy");
			this.modules.push(url);
		},
	};
	constructor(options?: { sampleRate?: number }) {
		if (refuseRate && options) throw new Error("this rate is not supported");
		this.sampleRate = options?.sampleRate ?? rate;
		contexts.push(this);
	}
	createGain = node;
	createMediaStreamSource = node;
	createMediaStreamDestination = node;
	resume = async (): Promise<void> => void (this.state = "running");
	close = async (): Promise<void> => void (this.closed = true);
}
class Worklet {
	static last: Worklet | null = null;
	port = { onmessage: null as null | ((e: { data: Float32Array }) => void), close: vi.fn() };
	disconnect = vi.fn();
	constructor() {
		Worklet.last = this;
	}
	hear(samples: Float32Array): void {
		this.port.onmessage?.({ data: samples });
	}
}
class Recorder {
	state = "inactive";
	ondataavailable: (e: { data: Blob }) => void = () => undefined;
	onstop: () => void = () => undefined;
	slice = 0;
	constructor(readonly stream: Stream, readonly options?: MediaRecorderOptions) {
		recorders.push(this);
	}
	static isTypeSupported = (type: string): boolean => types.includes(type);
	start(ms: number): void {
		this.slice = ms;
		this.state = "recording";
	}
	pause = (): void => void (this.state = "paused");
	resume = (): void => void (this.state = "recording");
	stop(): void {
		this.state = "inactive";
		// The browser hands out what it still has, and then says that it has stopped.
		this.ondataavailable({ data: new Blob(["last"]) });
		setTimeout(() => this.onstop(), 0);
	}
}

const heard = () => {
	const got = { frames: [] as Float32Array[], levels: [] as number[], lost: [] as string[], audio: [] as Blob[] };
	return { got, cb: { onFrame: (f: Float32Array) => got.frames.push(f), onLevel: (l: number) => got.levels.push(l), onLost: (s: "microphone" | "system") => got.lost.push(s), onAudio: (b: Blob) => got.audio.push(b) } };
};
const options = (o: Partial<RecorderOptions> = {}): RecorderOptions => ({ source: "microphone", deviceId: "", keepAudio: true, platform: "windows", ...o });
const revoked: string[] = [];

beforeEach(() => {
	all.length = 0;
	asked = [];
	contexts = [];
	recorders = [];
	revoked.length = 0;
	rate = TARGET_RATE;
	refuseRate = refuseBlob = false;
	types = ["audio/webm;codecs=opus", "audio/webm"];
	sources = [{ id: "screen:0", name: "Screen 1" }];
	give = (c) => new Stream(c.video ? [new Track("audio"), new Track("video")] : [new Track("audio")]);
	vi.stubGlobal("navigator", {
		mediaDevices: {
			getUserMedia: async (c: MediaStreamConstraints) => {
				asked.push(c);
				const s = give(c);
				if (s instanceof Error) throw s;
				return s;
			},
			enumerateDevices: async () => [{ kind: "audioinput", deviceId: "a", label: "Headset" }, { kind: "videoinput", deviceId: "v", label: "Camera" }, { kind: "audioinput", deviceId: "b", label: "" }],
		},
	});
	vi.stubGlobal("window", { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (id: number) => clearTimeout(id), require: () => (sources ? { remote: { desktopCapturer: { getSources: async () => sources } } } : {}) });
	vi.stubGlobal("AudioContext", Context);
	vi.stubGlobal("AudioWorkletNode", Worklet);
	vi.stubGlobal("MediaRecorder", Recorder);
	vi.stubGlobal("MediaStream", class extends Stream {
		constructor(tracks: Track[]) {
			super([]);
			this.tracks.push(...tracks);
		}
	});
	vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:worklet");
	vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void revoked.push(url));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** What must be true after a recording, however it went. */
function letGo(): void {
	expect(all.filter((t) => !t.stopped)).toEqual([]);
	expect(contexts.filter((c) => !c.closed)).toEqual([]);
	expect(recorders.filter((r) => r.state !== "inactive")).toEqual([]);
}

describe("the microphone", () => {
	it("hands on sound at 16 kHz with its level, keeps a copy in slices, and lets go of everything", async () => {
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options(), cb);
		expect(r.active).toBe(true);
		expect(contexts[0]?.state).toBe("running");
		Worklet.last?.hear(new Float32Array(1600).fill(0.5));
		expect(got.frames.map((f) => f.length)).toEqual([1600]);
		expect(got.levels[0]).toBeCloseTo(0.5);
		expect(recorders[0]?.slice).toBe(AUDIO_SLICE_MS);
		recorders[0]?.ondataavailable({ data: new Blob([]) });
		recorders[0]?.ondataavailable({ data: new Blob(["one"]) });
		await r.stop();
		// The last slice came before stop() was done, and the empty one never.
		expect(await Promise.all(got.audio.map((b) => b.text()))).toEqual(["one", "last"]);
		expect(r.active).toBe(false);
		letGo();
		expect(revoked).toEqual(["blob:worklet"]);
	});

	it("uses the one that was chosen", async () => {
		const r = new MicRecorder();
		await r.start(options({ deviceId: "headset-7" }), heard().cb);
		expect(JSON.stringify(asked[0])).toContain("headset-7");
		expect(asked[0]?.video).toBeFalsy();
		await r.stop();
	});

	it("lists the inputs, with a name for one that has none", async () => {
		expect(await MicRecorder.listInputs()).toEqual([{ id: "a", label: "Headset" }, { id: "b", label: "Microphone 2" }]);
	});

	it("paused, hands on nothing, and goes on afterwards", async () => {
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options(), cb);
		r.pause();
		Worklet.last?.hear(new Float32Array(1600));
		expect(got.frames).toHaveLength(0);
		expect(recorders[0]?.state).toBe("paused");
		r.resume();
		Worklet.last?.hear(new Float32Array(1600));
		expect(got.frames).toHaveLength(1);
		expect(recorders[0]?.state).toBe("recording");
		await r.stop();
		letGo();
	});

	it("stopped while paused, lets go as well, and can be started again", async () => {
		const r = new MicRecorder();
		await r.start(options(), heard().cb);
		r.pause();
		await r.stop();
		letGo();
		const second = heard();
		await r.start(options(), second.cb);
		Worklet.last?.hear(new Float32Array(1600));
		expect(second.got.frames).toHaveLength(1);
		await r.stop();
	});

	it("does not start twice", async () => {
		const r = new MicRecorder();
		await r.start(options(), heard().cb);
		await expect(r.start(options(), heard().cb)).rejects.toThrow("Already recording");
		await r.stop();
	});

	it("says when it was unplugged", async () => {
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options(), cb);
		all[0]?.lose();
		expect(got.lost).toEqual(["microphone"]);
		await r.stop();
	});

	it("that is refused is an error, and nothing stays open", async () => {
		give = () => new Error("Permission denied");
		const r = new MicRecorder();
		await expect(r.start(options(), heard().cb)).rejects.toThrow("Permission denied");
		expect(r.active).toBe(false);
	});

	it("keeps no copy when none is wanted", async () => {
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options({ keepAudio: false }), cb);
		expect(recorders).toEqual([]);
		await r.stop();
		expect(got.audio).toEqual([]);
	});

	it("a sound card that does not know 16 kHz is recorded at its own rate and converted", async () => {
		refuseRate = true;
		rate = 48000;
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options(), cb);
		Worklet.last?.hear(new Float32Array(4800).fill(0.25));
		expect(got.frames[0]?.length).toBe(1600);
		expect(got.frames[0]?.[800]).toBeCloseTo(0.25);
		await r.stop();
	});

	it("works where Obsidian does not let a module be loaded from a blob", async () => {
		refuseBlob = true;
		const r = new MicRecorder();
		await r.start(options(), heard().cb);
		expect(contexts[0]?.modules[0]).toMatch(/^data:application\/javascript;base64,/);
		await r.stop();
	});
});

describe("the format of the copy", () => {
	it("is WebM, else Ogg, else what the browser takes, else there is none", () => {
		expect(new MicRecorder().audioFormat()).toEqual({ mime: "audio/webm;codecs=opus", extension: "webm" });
		types = ["audio/ogg;codecs=opus"];
		expect(new MicRecorder().audioFormat()).toEqual({ mime: "audio/ogg;codecs=opus", extension: "ogg" });
		types = [];
		expect(new MicRecorder().audioFormat()).toEqual({ mime: undefined, extension: "webm" });
		vi.stubGlobal("MediaRecorder", undefined);
		expect(new MicRecorder().audioFormat()).toBeNull();
	});
});

describe("the microphone that was chosen", () => {
	const gone = () => Object.assign(new Error("Requested device not found"), { name: "NotFoundError" });
	const other = vi.fn();
	it("and is not connected: the system's default one records", async () => {
		give = (c) => ((c.audio as MediaTrackConstraints).deviceId ? gone() : new Stream([new Track("audio")]));
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options({ deviceId: "headset" }), { ...cb, onOtherMicrophone: other });
		expect(asked).toHaveLength(2);
		expect(other).toHaveBeenCalledOnce();
		expect(r.active).toBe(true);
		all[0]?.lose();
		expect(got.lost).toEqual(["microphone"]);
		await r.stop();
		letGo();
	});
	it("is not looked for again when there is none at all, or when it is refused or taken", async () => {
		give = () => gone();
		await expect(new MicRecorder().start(options(), heard().cb)).rejects.toThrow("Requested device not found");
		expect(asked).toHaveLength(1);
		for (const name of ["NotAllowedError", "NotReadableError"]) {
			asked = [];
			give = () => Object.assign(new Error("no"), { name });
			await expect(new MicRecorder().start(options({ deviceId: "headset" }), heard().cb)).rejects.toThrow("no");
			expect(asked).toHaveLength(1);
		}
		letGo();
	});
});

// The system asks behind another window whether Obsidian may use it, or a driver hangs.
describe("a microphone that does not answer", () => {
	let answer: (s: Stream) => void;
	beforeEach(() => {
		vi.useFakeTimers();
		navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => (answer = resolve as unknown as typeof answer));
	});
	afterEach(() => void vi.useRealTimers());

	it("is told of once, and records as soon as it answers", async () => {
		const onNoAnswer = vi.fn();
		const r = new MicRecorder();
		const started = r.start(options(), { ...heard().cb, onNoAnswer });
		await vi.advanceTimersByTimeAsync(NO_ANSWER_SAY_MS - 1);
		expect(onNoAnswer).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(onNoAnswer).toHaveBeenCalledOnce();
		answer(new Stream([new Track("audio")]));
		await started;
		expect(r.active).toBe(true);
		await vi.advanceTimersByTimeAsync(NO_ANSWER_END_MS * 2);
		expect(r.active).toBe(true);
		expect(onNoAnswer).toHaveBeenCalledOnce();
		vi.useRealTimers();
		await r.stop();
		letGo();
	});

	it("is given up after a minute, and closed again if it answers after all", async () => {
		const r = new MicRecorder();
		const failed = expect(r.start(options(), heard().cb)).rejects.toMatchObject({ name: "NoAnswerError" });
		await vi.advanceTimersByTimeAsync(NO_ANSWER_END_MS);
		await failed;
		expect(r.active).toBe(false);
		const late = new Stream([new Track("audio")]);
		answer(late);
		await vi.advanceTimersByTimeAsync(0);
		expect(late.tracks.every((track) => track.stopped)).toBe(true);
		expect(r.active).toBe(false);
	});

	it("says nothing when it answers at once", async () => {
		const onNoAnswer = vi.fn();
		const r = new MicRecorder();
		const started = r.start(options(), { ...heard().cb, onNoAnswer });
		answer(new Stream([new Track("audio")]));
		await started;
		await vi.advanceTimersByTimeAsync(NO_ANSWER_END_MS * 2);
		expect(onNoAnswer).not.toHaveBeenCalled();
		vi.useRealTimers();
		await r.stop();
		letGo();
	});
});

describe("the computer's sound", () => {
	it("alone is recorded without the microphone", async () => {
		const { got, cb } = heard();
		const r = new MicRecorder();
		await r.start(options({ source: "system" }), cb);
		expect(asked).toHaveLength(1);
		expect(JSON.stringify(asked[0])).toContain("screen:0");
		all[0]?.lose();
		expect(got.lost).toEqual(["system"]);
		await r.stop();
		letGo();
	});

	it("together with the microphone is mixed into one copy", async () => {
		const r = new MicRecorder();
		await r.start(options({ source: "both" }), heard().cb);
		expect(asked).toHaveLength(2);
		expect(recorders).toHaveLength(1);
		await r.stop();
		letGo();
	});

	it("is let go of when the microphone is then refused", async () => {
		give = (c) => (c.video ? new Stream([new Track("audio"), new Track("video")]) : new Error("Permission denied"));
		await expect(new MicRecorder().start(options({ source: "both" }), heard().cb)).rejects.toThrow("Permission denied");
		letGo();
	});

	it("that Obsidian, the system or the screen does not give is said", async () => {
		const start = (platform: RecorderOptions["platform"]) => new MicRecorder().start(options({ source: "system", platform }), heard().cb);
		await expect(start("macos")).rejects.toThrow();
		expect(asked).toEqual([]);
		give = () => new Stream([new Track("video")]);
		await expect(start("windows")).rejects.toThrow("no audio track");
		letGo();
		sources = [];
		await expect(start("windows")).rejects.toThrow("No screen");
		sources = null;
		await expect(start("windows")).rejects.toThrow();
	});
});

describe("this computer", () => {
	it.each([["isMacOS", "macos"], ["isWin", "windows"], ["isLinux", "linux"], ["", "other"]] as const)("%s is %s", (flag, name) => {
		const before = { ...Platform };
		Object.assign(Platform, { isMacOS: false, isWin: false, isLinux: false, ...(flag ? { [flag]: true } : {}) });
		expect(desktopPlatform()).toBe(name);
		Object.assign(Platform, before);
	});
});

describe("an audio file", () => {
	it("becomes one channel at 16 kHz", async () => {
		const channel = (v: number) => new Float32Array(16000).fill(v);
		const buffer = { numberOfChannels: 2, length: 16000, sampleRate: 16000, duration: 1, getChannelData: (n: number) => channel(n === 0 ? 0.2 : 0.6) };
		const decode = async () => buffer;
		class Decoder {
			decodeAudioData = decode;
			close = async () => undefined;
		}
		vi.stubGlobal("AudioContext", Decoder);
		vi.stubGlobal("OfflineAudioContext", Decoder);
		vi.stubGlobal("window", { AudioContext: Decoder, OfflineAudioContext: Decoder });
		const pcm = await decodeAudioFile(new ArrayBuffer(8));
		expect(pcm.length).toBe(16000);
		expect(pcm[100]).toBeCloseTo(0.4);
	});
});
