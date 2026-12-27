// Audio capture in the renderer: the microphone, the computer's own output (a Zoom, Teams or
// YouTube lecture) through Chromium's desktop capture, or both mixed. An AudioWorklet delivers
// 16 kHz mono PCM frames for transcription while a MediaRecorder keeps a compact Opus copy, handed
// out in slices every few seconds so it can be written to disk while the lecture is still running.

import { Platform } from "obsidian";
import { resample, rms } from "./core/audio/wav";
import { t } from "./i18n";
import { isDeviceMissing, microphoneConstraints, pickScreenSource, systemAudioConstraints, systemAudioUnavailable, type AudioSource, type DesktopPlatform, type DesktopSource } from "./core/audio/sources";

export const TARGET_RATE = 16000;

export function desktopPlatform(): DesktopPlatform {
	if (Platform.isMacOS) return "macos";
	if (Platform.isWin) return "windows";
	if (Platform.isLinux) return "linux";
	return "other";
}

export interface RecorderCallbacks {
	onFrame(pcm: Float32Array): void;
	onLevel(level: number): void;
	/** A source went away (microphone unplugged, OS revoked access, screen capture ended). */
	onLost?(source: "microphone" | "system"): void;
	/** The chosen microphone is not connected; the system's default one, of this name, is used. */
	onOtherMicrophone?(name: string): void;
	/** The microphone has not answered for some seconds: the system may be asking the student for it, behind another window. */
	onNoAnswer?(): void;
	/**
	 * The next slice of the Opus copy (every `AUDIO_SLICE_MS`, and once more when capture stops).
	 * The slices, appended in the order they arrive, are one playable file.
	 */
	onAudio?(slice: Blob): void;
}

/** After this long without an answer from the microphone the student is told. */
export const NO_ANSWER_SAY_MS = 6_000;
/** After this long the recording is given up: a driver that hangs never answers, and Record must come back. */
export const NO_ANSWER_END_MS = 60_000;

/** How often the audio copy is handed out: what a crash can cost at most. */
export const AUDIO_SLICE_MS = 5000;

export interface AudioFormat {
	/** Undefined: the browser's default container. */
	mime?: string;
	extension: string;
}

/** What a session needs from a recorder (the microphone in the plugin, a fake in the tests). */
export interface LectureRecorder {
	readonly active: boolean;
	/** The format of the audio copy; null when no copy can be made. Known before `start`, so the file can be named. */
	audioFormat(): AudioFormat | null;
	start(options: RecorderOptions, cb: RecorderCallbacks): Promise<void>;
	pause(): void;
	resume(): void;
	/** Stops capture; every slice of the audio copy has been handed to `onAudio` when it resolves. */
	stop(): Promise<void>;
}

export interface RecorderOptions {
	source: AudioSource;
	/** Microphone device id; "" = system default. Used by "microphone" and "both". */
	deviceId: string;
	keepAudio: boolean;
	platform: DesktopPlatform;
}

// Runs inside the AudioWorklet global scope; batches ~100 ms of samples per message.
const WORKLET_SOURCE = `
class LectureCapture extends AudioWorkletProcessor {
	constructor() { super(); this.buf = []; this.n = 0; }
	process(inputs) {
		const ch = inputs[0] && inputs[0][0];
		if (ch && ch.length) {
			this.buf.push(ch.slice());
			this.n += ch.length;
			if (this.n >= 1600) {
				const out = new Float32Array(this.n);
				let o = 0;
				for (const b of this.buf) { out.set(b, o); o += b.length; }
				this.port.postMessage(out, [out.buffer]);
				this.buf = []; this.n = 0;
			}
		}
		return true;
	}
}
registerProcessor("lecture-capture", LectureCapture);
`;

export interface AudioInput {
	id: string;
	label: string;
}

interface DesktopCapturer {
	getSources(options: { types: string[]; thumbnailSize?: { width: number; height: number }; fetchWindowIcons?: boolean }): Promise<DesktopSource[]>;
}

/** Electron's desktop capturer through Obsidian's remote module; undefined when not exposed. */
export function desktopCapturer(): DesktopCapturer | undefined {
	try {
		const req = (window as unknown as { require?: (name: string) => unknown }).require;
		const electron = req?.("electron") as { remote?: { desktopCapturer?: DesktopCapturer } } | undefined;
		const dc = electron?.remote?.desktopCapturer;
		return dc && typeof dc.getSources === "function" ? dc : undefined;
	} catch {
		return undefined;
	}
}

export class MicRecorder implements LectureRecorder {
	private streams: MediaStream[] = [];
	private ctx?: AudioContext;
	private node?: AudioWorkletNode;
	private sources: MediaStreamAudioSourceNode[] = [];
	private mix?: GainNode;
	private recordDest?: MediaStreamAudioDestinationNode;
	private mediaRecorder?: MediaRecorder;
	private workletUrl?: string;
	paused = false;

	static async listInputs(): Promise<AudioInput[]> {
		const devices = await navigator.mediaDevices.enumerateDevices();
		return devices
			.filter((d) => d.kind === "audioinput")
			.map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
	}

	get active(): boolean {
		return this.streams.length > 0;
	}

	audioFormat(): AudioFormat | null {
		if (typeof MediaRecorder === "undefined") return null;
		const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((m) => MediaRecorder.isTypeSupported(m));
		return { mime, extension: mime?.includes("ogg") ? "ogg" : "webm" };
	}

	async start(options: RecorderOptions, cb: RecorderCallbacks): Promise<void> {
		if (this.streams.length) throw new Error("Already recording");
		const wantMic = options.source !== "system";
		const wantSystem = options.source !== "microphone";
		try {
			if (wantSystem) {
				const system = await openSystemAudio(options.platform);
				this.streams.push(system);
				for (const track of system.getAudioTracks()) track.addEventListener("ended", () => cb.onLost?.("system"));
			}
			if (wantMic) {
				let mic: MediaStream;
				try {
					mic = await openMicrophone(options.deviceId, cb);
				} catch (err) {
					// The headset stayed at home: the class is recorded with what is there.
					if (!options.deviceId || !isDeviceMissing(err)) throw err;
					mic = await openMicrophone("", cb);
					cb.onOtherMicrophone?.(mic.getAudioTracks()[0]?.label ?? "");
				}
				this.streams.push(mic);
				for (const track of mic.getAudioTracks()) track.addEventListener("ended", () => cb.onLost?.("microphone"));
			}
		} catch (err) {
			this.releaseStreams();
			throw err;
		}

		let ctx: AudioContext;
		try {
			ctx = new AudioContext({ sampleRate: TARGET_RATE });
		} catch {
			ctx = new AudioContext();
		}
		this.ctx = ctx;
		const mix = ctx.createGain();
		mix.gain.value = 1;
		this.mix = mix;
		for (const stream of this.streams) {
			const audioOnly = new MediaStream(stream.getAudioTracks());
			const source = ctx.createMediaStreamSource(audioOnly);
			source.connect(mix);
			this.sources.push(source);
		}
		const rate = ctx.sampleRate;
		const deliver = (frame: Float32Array): void => {
			if (this.paused) return;
			const pcm = rate === TARGET_RATE ? frame : resample(frame, rate, TARGET_RATE);
			cb.onLevel(rms(pcm));
			cb.onFrame(pcm);
		};
		// Obsidian's Electron always has AudioWorklet. The module is loaded from a blob: URL, and
		// from a data: URL if a content security policy blocks blob: (the deprecated
		// ScriptProcessorNode fallback of earlier versions is gone).
		this.workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
		try {
			await ctx.audioWorklet.addModule(this.workletUrl);
		} catch {
			await ctx.audioWorklet.addModule(`data:application/javascript;base64,${btoa(WORKLET_SOURCE)}`);
		}
		this.node = new AudioWorkletNode(ctx, "lecture-capture", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
		this.node.port.onmessage = (ev: MessageEvent<Float32Array>) => deliver(ev.data);
		mix.connect(this.node);
		if (ctx.state === "suspended") await ctx.resume();

		const format = options.keepAudio ? this.audioFormat() : null;
		if (format) {
			// One source: record its audio track as is. Two: record the mix.
			let toRecord: MediaStream;
			const only = this.streams[0];
			if (this.streams.length === 1 && only) toRecord = new MediaStream(only.getAudioTracks());
			else {
				this.recordDest = ctx.createMediaStreamDestination();
				mix.connect(this.recordDest);
				toRecord = this.recordDest.stream;
			}
			this.mediaRecorder = new MediaRecorder(toRecord, format.mime ? { mimeType: format.mime, audioBitsPerSecond: 48000 } : undefined);
			// Nothing is collected here: each slice goes straight to the caller, which appends it to the file.
			this.mediaRecorder.ondataavailable = (e) => {
				if (e.data.size > 0) cb.onAudio?.(e.data);
			};
			this.mediaRecorder.start(AUDIO_SLICE_MS);
		}
	}

	pause(): void {
		if (!this.streams.length || this.paused) return;
		this.paused = true;
		if (this.mediaRecorder?.state === "recording") this.mediaRecorder.pause();
	}

	resume(): void {
		if (!this.streams.length || !this.paused) return;
		this.paused = false;
		if (this.mediaRecorder?.state === "paused") this.mediaRecorder.resume();
	}

	/** Stops capture. The MediaRecorder hands out its last slice before it reports that it stopped. */
	async stop(): Promise<void> {
		const recorder = this.mediaRecorder;
		if (recorder && recorder.state !== "inactive") {
			await new Promise<void>((resolve) => {
				recorder.onstop = () => resolve();
				recorder.stop();
			});
		}
		this.mediaRecorder = undefined;
		this.node?.port.close();
		this.node?.disconnect();
		for (const s of this.sources) s.disconnect();
		this.mix?.disconnect();
		this.recordDest?.disconnect();
		this.node = undefined;
		this.sources = [];
		this.mix = undefined;
		this.recordDest = undefined;
		this.releaseStreams();
		if (this.ctx) {
			await this.ctx.close().catch(() => undefined);
			this.ctx = undefined;
		}
		if (this.workletUrl) {
			URL.revokeObjectURL(this.workletUrl);
			this.workletUrl = undefined;
		}
		this.paused = false;
	}

	private releaseStreams(): void {
		for (const stream of this.streams) for (const track of stream.getTracks()) track.stop();
		this.streams = [];
	}
}

/** The microphone. One that answers only after it was given up is closed again: nobody records with it. */
async function openMicrophone(deviceId: string, cb: RecorderCallbacks): Promise<MediaStream> {
	let givenUp = false;
	const asked = navigator.mediaDevices.getUserMedia(microphoneConstraints(deviceId)).then((stream) => {
		if (givenUp) for (const track of stream.getTracks()) track.stop();
		return stream;
	});
	const say = window.setTimeout(() => cb.onNoAnswer?.(), NO_ANSWER_SAY_MS);
	let end: number | undefined;
	const silence = new Promise<never>((_, reject) => {
		end = window.setTimeout(() => {
			givenUp = true;
			reject(Object.assign(new Error("The microphone did not answer."), { name: "NoAnswerError" }));
		}, NO_ANSWER_END_MS);
	});
	try {
		return await Promise.race([asked, silence]);
	} finally {
		window.clearTimeout(say);
		window.clearTimeout(end);
	}
}

/**
 * The computer's output as a MediaStream (plus a throwaway 1×1 video track Chromium insists on).
 * Throws with an explanation when the platform or the Obsidian build cannot provide it.
 */
async function openSystemAudio(platform: DesktopPlatform): Promise<MediaStream> {
	const dc = desktopCapturer();
	const why = systemAudioUnavailable(platform, dc !== undefined, t);
	if (why || !dc) throw new Error(why ?? "System audio capture is not available.");
	const sources = await dc.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 }, fetchWindowIcons: false });
	const screen = pickScreenSource(sources);
	if (!screen) throw new Error("No screen was offered for capture, so the computer's audio cannot be recorded.");
	const stream = await navigator.mediaDevices.getUserMedia(systemAudioConstraints(screen.id));
	if (stream.getAudioTracks().length === 0) {
		for (const track of stream.getTracks()) track.stop();
		throw new Error("The screen capture came back with no audio track.");
	}
	return stream;
}

/** Decodes any audio file Chromium understands (mp3, m4a, webm, wav, ogg) into 16 kHz mono PCM. */
export async function decodeAudioFile(data: ArrayBuffer): Promise<Float32Array> {
	// Decoded straight at 16 kHz (decodeAudioData converts to the context's rate): at the device's
	// 48 kHz one channel of a three-hour lecture is 2 GB of samples, at 16 kHz it is 0.7 GB, and
	// `resample` below then hands the samples back as they are instead of making a second copy.
	// That is the size of what comes back, not the most that is held on the way: Chromium is
	// expected to decode at the file's own rate inside before it converts (not verified here), and
	// the plugin's own recordings are Opus, which is 48 kHz.
	let ctx: AudioContext;
	try {
		ctx = new AudioContext({ sampleRate: TARGET_RATE });
	} catch {
		ctx = new AudioContext();
	}
	try {
		const buffer = await ctx.decodeAudioData(data.slice(0));
		const channels: Float32Array[] = [];
		for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c));
		// More than one channel is mixed into the first one in place, not into a new array: the
		// buffer is this function's own and is dropped afterwards, and for a stereo lecture a third
		// array of that length is what there may be no room for.
		const mono = channels[0] ?? new Float32Array(buffer.length);
		for (const ch of channels.slice(1)) for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] ?? 0) + (ch[i] ?? 0);
		if (channels.length > 1) for (let i = 0; i < mono.length; i++) mono[i] = (mono[i] ?? 0) / channels.length;
		return resample(mono, buffer.sampleRate, TARGET_RATE);
	} finally {
		await ctx.close().catch(() => undefined);
	}
}
