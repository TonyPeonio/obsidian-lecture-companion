// A chat model on a laptop without a graphics card reads a long lecture for minutes before it
// writes its first word, and Ollama sends nothing until then. Does the request survive that inside a
// real Obsidian? (qwen3.5:4b on a 4-thread ARM machine took eleven minutes for a lecture of fifty.)
// Takes over twelve minutes, so it is no part of the ordinary tests (.github/workflows/summary.yml).

import { createServer } from "http";
import type { AddressInfo } from "net";
import { setTimeout } from "timers";
import { browser, expect } from "@wdio/globals";

const SILENT_MS = 720_000;
type Plugin = { settings: Record<string, unknown>; createSample(): Promise<void> };
type WithPlugins = { plugins: { plugins: Record<string, Plugin> } };

describe("a chat model that thinks for minutes", () => {
	// The time limit is on the command line: the runner does not heed one that is set here.
	it("writes the summary when the first word comes after twelve minutes", async () => {
		const log: string[] = [];
		const began = Date.now();
		const at = (): string => `${((Date.now() - began) / 1000).toFixed(0)} s`;
		let asked = 0;
		const ollama = createServer((req, res) => {
			res.setHeader("Access-Control-Allow-Origin", "*");
			res.setHeader("Access-Control-Allow-Headers", "*");
			res.setHeader("Content-Type", "application/json");
			let body = "";
			req.on("data", (d: Buffer) => (body += d.toString())).on("end", () => {
				if (req.url === "/api/version") return res.end(JSON.stringify({ version: "0.99.0" }));
				if (req.url === "/api/tags") return res.end(JSON.stringify({ models: [{ name: "slow", size: 1 }] }));
				if (req.url !== "/api/chat" || req.method !== "POST") return res.end("{}");
				const n = ++asked;
				log.push(`request ${n} (stream: ${String((JSON.parse(body) as { stream: boolean }).stream)}) at ${at()}`);
				let open = true;
				res.on("close", () => {
					if (open) log.push(`request ${n} was given up by Obsidian at ${at()}`);
				});
				setTimeout(() => {
					if (res.destroyed) return;
					open = false;
					log.push(`request ${n} answered at ${at()}`);
					res.end(`${JSON.stringify({ message: { role: "assistant", content: "**In one sentence:** Patience pays `[0:10]`." }, done: true })}\n`);
				}, SILENT_MS);
			});
		});
		ollama.requestTimeout = 0;
		await new Promise<void>((resolve) => ollama.listen(0, "127.0.0.1", resolve));
		try {
			await browser.reloadObsidian({ vault: "./e2e/vault" });
			await browser.executeObsidian(({ app }, url) => {
				const plugin = (app as unknown as WithPlugins).plugins.plugins["lecture-companion"];
				Object.assign(plugin.settings, { setupShown: true, llmProvider: "ollama", ollamaUrl: url, ollamaModel: "slow", flashcards: false });
				void plugin.createSample();
			}, `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`);
			const written = async (): Promise<boolean> =>
				await browser.executeObsidian(async ({ app }) => {
					const notes = app.vault.getMarkdownFiles().filter((f) => f.path.includes("Sample course"));
					const texts = await Promise.all(notes.map((f) => app.vault.read(f)));
					return texts.some((text) => text.includes("Patience pays"));
				});
			await browser.waitUntil(written, { timeout: SILENT_MS + 120_000, interval: 5000, timeoutMsg: "the summary was not written" }).catch((err: Error) => {
				throw new Error(`${err.message}: ${log.join("; ")}`);
			});
			expect(asked).toBe(1);
		} finally {
			console.debug(`slow chat: ${log.join("; ")}`);
			ollama.closeAllConnections();
			ollama.close();
		}
	});
});
