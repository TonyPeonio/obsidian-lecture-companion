// A lecture on a clock of its own: recorded in steps, with a Whisper and a chat model that take their time.
import { expect, vi } from "vitest";
import { tick, type AppUnderTest, type Panel } from "./plugin-app";
import { answer, haveOllama, haveWhisper, machine, speech } from "./fake-machine";
import { t } from "../src/i18n";

export const NOTE = "Courses/Bio/2026-03-02.md";
export const clock = (now = "2026-03-02T10:00:00"): void => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date(now) });
export const advance = async (s: number): Promise<void> => {
	await vi.advanceTimersByTimeAsync(s * 1000);
	await tick();
};
export async function record(app: AppUnderTest, panel: Panel, course = "Bio", within = 20): Promise<void> {
	await panel.type(course);
	await panel.press(t("panel.record"));
	for (let i = 0; i < within && !(app.plugin.session.status === "recording" && app.plugin.session.course === course); i++) await advance(1);
	expect([app.plugin.session.status, app.plugin.session.course]).toEqual(["recording", course]);
}
export async function hear(sec: number): Promise<void> {
	for (let i = 0; i < sec; i += 15) {
		machine.recorder?.hear(speech(15));
		await advance(15);
	}
}
export const sentence = (n: number): string => `Sentence number ${n} about cells and membranes and what they are made of in detail.`;
export function slowWhisper(sec: number, words: (n: number) => string = sentence): void {
	haveWhisper();
	let n = 0;
	answer(/\/inference$/, async () => {
		const i = n++;
		await new Promise((r) => setTimeout(r, sec * 1000));
		return { json: { text: words(i), segments: [{ start: 0, end: 5, text: words(i), no_speech_prob: 0.01 }] } };
	});
}
/** Ollama; the first `slow` answers take `sec` seconds. */
export function slowOllama(slow = 0, sec = 600): { asked: number; prompts: string[] } {
	const seen = { asked: 0, prompts: [] as string[] };
	haveOllama(async (r) => {
		seen.prompts.push(r.messages.map((m) => m.content).join("\n"));
		const n = seen.asked++;
		if (n < slow) await new Promise((r) => setTimeout(r, sec * 1000));
		return `## Overview\nA summary number ${n}.`;
	});
	return seen;
}
export const queue = (p: Panel): string => (p.sees(".lc-queue") ? p.text(".lc-queue-line") : "");
export const take = (app: AppUnderTest) => ({
	files: Object.fromEntries([...app.app.vault.adapter.files].filter(([p]) => !p.startsWith(".obsidian")).map(([p, f]) => [p, f.data])) as Record<string, string | Uint8Array>,
	local: Object.fromEntries([...app.app.localStorage].map(([k, v]) => [k, JSON.parse(v) as unknown])),
});
