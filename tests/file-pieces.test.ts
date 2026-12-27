// A recording that is transcribed from its file is in memory once: its pieces, which all wait at once, are
// parts of it and not copies (three hours are 0.7 GB).

import { describe, expect, it, vi } from "vitest";
import { startPlugin } from "./plugin-app";
import { haveWhisper } from "./fake-machine";
import { Chunker } from "../src/core/audio/chunker";
import type { AudioChunk } from "../src/core/audio/chunker";
import { TranscriptionPipeline } from "../src/core/audio/pipeline";
import { fillGaps } from "../src/core/retranscribe";
import { chunkLengths } from "../src/speech";

/** Bursts of a voice of changing level, with pauses of changing length: every way a piece can end. */
function lecture(minutes: number): Float32Array {
	const pcm = new Float32Array(minutes * 60 * 16000);
	let seed = 7;
	const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
	for (let at = 0; at < pcm.length; ) {
		const loud = 0.05 + 0.4 * random();
		const end = Math.min(pcm.length, at + Math.round((2 + 28 * random()) * 16000));
		for (; at < end; at++) pcm[at] = loud * Math.sin(at / 11) * (at % 9000 < 6500 ? 1 : 0.02);
		at += Math.round((0.2 + 1.5 * random()) * 16000);
	}
	return pcm;
}

describe("a recording that is transcribed from its file", () => {
	it("is cut like the microphone's, sample for sample, into parts of the samples that are in memory anyway", async () => {
		haveWhisper();
		const sent: AudioChunk[] = [];
		const enqueue = TranscriptionPipeline.prototype.enqueue;
		vi.spyOn(TranscriptionPipeline.prototype, "enqueue").mockImplementation(function (this: TranscriptionPipeline, chunk) {
			sent.push(chunk);
			enqueue.call(this, chunk);
		});
		const app = await startPlugin({ settings: { summarizeOnStop: false } });
		const pcm = lecture(12).subarray(0, 12 * 60 * 16000 - 777);
		const same = (want: AudioChunk[], got: AudioChunk[]): void => {
			expect(got.map(({ pcm: p, ...rest }) => ({ ...rest, length: p.length }))).toEqual(want.map(({ pcm: p, ...rest }) => ({ ...rest, length: p.length })));
			for (const [i, chunk] of want.entries()) if (Buffer.compare(Buffer.from(chunk.pcm.buffer, chunk.pcm.byteOffset, chunk.pcm.byteLength), Buffer.from(got[i]!.pcm.buffer, got[i]!.pcm.byteOffset, got[i]!.pcm.byteLength)) !== 0) throw new Error(`piece ${i} differs`);
		};
		const cut = (from: number, opts: object): AudioChunk[] => {
			const chunker = new Chunker({ sampleRate: 16000, ...opts });
			const out: AudioChunk[] = [];
			for (let i = from; i < pcm.length; i += 1600) out.push(...chunker.push(pcm.subarray(i, i + 1600)));
			const last = chunker.flush();
			return last ? [...out, last] : out;
		};
		await app.plugin.session.transcribeAudio("Bio", "2026-03-02", pcm, { name: "x.webm", bytes: new ArrayBuffer(10) });
		same(cut(0, chunkLengths(app.plugin.settings)), sent);
		const own = sent.length > 0 && sent.every((c) => c.pcm.buffer === pcm.buffer);
		sent.length = 0;
		await fillGaps("![[x.webm]]\n\n**[5:00]** ⚠ Not transcribed (5:00–12:00)", { loadAudio: async () => pcm, transcribe: async () => ({ text: "Words.", segments: [] }), sampleRate: 16000 });
		same(cut(300 * 16000, {}), sent);
		expect({ own, gap: sent.length > 0 && sent.every((c) => c.pcm.buffer === pcm.buffer) }).toEqual({ own: true, gap: true });
	}, 100_000);
});
