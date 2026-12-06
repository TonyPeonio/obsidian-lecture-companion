// The plugin's `startServer` after (and during) an unload: whisper-server is never left running
// by a plugin that is gone. The plugin is the real class with only the fields startServer uses;
// finding the binary is held open so that the unload can come in between.

import { describe, expect, it, vi } from "vitest";
import LectureCompanionPlugin from "../src/main";
import { DEFAULT_SETTINGS } from "../src/settings";

const locate = vi.hoisted(() => ({ find: async (): Promise<string | null> => "/bin/whisper-server" }));
vi.mock("../src/core/whisper/locate", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/core/whisper/locate")>()), locateWhisperServer: () => locate.find() }));

interface FakeServer {
	isRunning: boolean;
	ensureRunning: () => Promise<string>;
	stop: () => void;
}

function plugin(server: FakeServer): LectureCompanionPlugin & { unloaded: boolean } {
	const fake = Object.create(LectureCompanionPlugin.prototype) as LectureCompanionPlugin & { unloaded: boolean };
	Object.assign(fake, { unloaded: false, settings: { ...DEFAULT_SETTINGS, remoteWhisperUrl: "" }, server, cachedBinary: "" });
	return fake;
}

function server(): FakeServer & { started: number; stopped: number } {
	const s = {
		isRunning: false,
		started: 0,
		stopped: 0,
		ensureRunning: async () => {
			s.started++;
			return "http://127.0.0.1:1";
		},
		stop: () => void s.stopped++,
	};
	return s;
}

describe("starting Whisper and unloading the plugin", () => {
	it("starts nothing after the unload", async () => {
		const s = server();
		const p = plugin(s);
		p.unloaded = true;
		await expect(p.startServer()).rejects.toThrow(/unloaded/);
		expect(s.started).toBe(0);
	});

	it("starts nothing when the plugin is unloaded while the binary is looked for", async () => {
		const s = server();
		const p = plugin(s);
		let asked = false;
		let found: (path: string) => void = () => undefined;
		locate.find = () => {
			asked = true;
			return new Promise((resolve) => (found = resolve));
		};
		const starting = p.startServer();
		await vi.waitFor(() => expect(asked).toBe(true));
		p.unloaded = true;
		found("/bin/whisper-server");
		await expect(starting).rejects.toThrow(/unloaded/);
		expect(s.started).toBe(0);
	});

	it("stops a server that came up after the unload (the unload came while it was being started)", async () => {
		const s = server();
		const p = plugin(s);
		locate.find = async () => "/bin/whisper-server";
		s.ensureRunning = async () => {
			s.started++;
			// onunload runs while the server is spawned and loads its model.
			p.unloaded = true;
			return "http://127.0.0.1:1";
		};
		await expect(p.startServer()).rejects.toThrow(/unloaded/);
		expect(s.started).toBe(1);
		expect(s.stopped).toBe(1);
	});
});
