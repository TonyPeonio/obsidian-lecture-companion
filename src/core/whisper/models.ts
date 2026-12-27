// Pinned GGML models from the official whisper.cpp Hugging Face repos. Sizes and SHA-256 are the
// LFS object ids published by the repo (verified 2026-11-05); a download that does not match is deleted.

import { untilAborted } from "../abort";

export interface ModelEntry {
	/** What it is good for is said by the text `model.<id>` (i18n-en.ts). */
	id: string;
	file: string;
	repo: string;
	bytes: number;
	sha256: string;
}

const W = "ggerganov/whisper.cpp";

export const WHISPER_MODELS: ModelEntry[] = [
	{ id: "large-v3-turbo", file: "ggml-large-v3-turbo.bin", repo: W, bytes: 1624555275, sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69" },
	{ id: "large-v3-turbo-q8_0", file: "ggml-large-v3-turbo-q8_0.bin", repo: W, bytes: 874188075, sha256: "317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1" },
	{ id: "large-v3-turbo-q5_0", file: "ggml-large-v3-turbo-q5_0.bin", repo: W, bytes: 574041195, sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2" },
	{ id: "medium", file: "ggml-medium.bin", repo: W, bytes: 1533763059, sha256: "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208" },
	{ id: "medium-q8_0", file: "ggml-medium-q8_0.bin", repo: W, bytes: 823369779, sha256: "42a1ffcbe4167d224232443396968db4d02d4e8e87e213d3ee2e03095dea6502" },
	{ id: "medium.en", file: "ggml-medium.en.bin", repo: W, bytes: 1533774781, sha256: "cc37e93478338ec7700281a7ac30a10128929eb8f427dda2e865faa8f6da4356" },
	{ id: "small", file: "ggml-small.bin", repo: W, bytes: 487601967, sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b" },
	{ id: "small-q8_0", file: "ggml-small-q8_0.bin", repo: W, bytes: 264464607, sha256: "49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f" },
	{ id: "small.en", file: "ggml-small.en.bin", repo: W, bytes: 487614201, sha256: "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d" },
	{ id: "base", file: "ggml-base.bin", repo: W, bytes: 147951465, sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe" },
	{ id: "base.en", file: "ggml-base.en.bin", repo: W, bytes: 147964211, sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002" },
	{ id: "tiny", file: "ggml-tiny.bin", repo: W, bytes: 77691713, sha256: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21" },
	{ id: "tiny.en", file: "ggml-tiny.en.bin", repo: W, bytes: 77704715, sha256: "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f" },
	{ id: "large-v3", file: "ggml-large-v3.bin", repo: W, bytes: 3095033483, sha256: "64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2" },
	{ id: "large-v3-q5_0", file: "ggml-large-v3-q5_0.bin", repo: W, bytes: 1081140203, sha256: "d75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1" },
];

/** Silero VAD model for whisper-server's `--vad` (skips silence inside a chunk). */
export const VAD_MODEL: ModelEntry = {
	id: "silero-vad",
	file: "ggml-silero-v6.2.0.bin",
	repo: "ggml-org/whisper-vad",
	bytes: 885098,
	sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
};

export function findModel(id: string): ModelEntry | undefined {
	return WHISPER_MODELS.find((m) => m.id === id);
}

export function modelUrl(entry: ModelEntry): string {
	return `https://huggingface.co/${entry.repo}/resolve/main/${entry.file}`;
}

export function modelPath(modelsDir: string, entry: ModelEntry): string {
	return `${modelsDir.replace(/[\\/]+$/, "")}/${entry.file}`;
}

export interface DownloadDeps {
	exists(path: string): Promise<boolean>;
	size(path: string): Promise<number>;
	mkdir(dir: string): Promise<void>;
	/** Streams `url` to `dest`, following redirects, reporting bytes received. Goes on behind what `dest` has already. */
	download(url: string, dest: string, onProgress: (received: number, total: number) => void, signal?: AbortSignal): Promise<void>;
	sha256(path: string): Promise<string>;
	rename(from: string, to: string): Promise<void>;
	unlink(path: string): Promise<void>;
	/** Resolves after this long, or when the signal is aborted. */
	wait(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The disk is full, or takes no more from this account (a quota has no name in Node: "Unknown system error -122 …, write"; the network says "write ECONNRESET"). */
const NO_ROOM = /ENOSPC|, write$/;
/** Pauses between the attempts of a download that was cut off; after one that got further they begin again. */
const RETRY_AFTER_MS = [1000, 3000, 10_000, 20_000, 30_000];

export class ModelDownloadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelDownloadError";
	}
}

/** True when the model file is present with the expected size (cheap check; hashing 1.5 GB on every start is not). */
export async function isModelInstalled(modelsDir: string, entry: ModelEntry, deps: Pick<DownloadDeps, "exists" | "size">): Promise<boolean> {
	const path = modelPath(modelsDir, entry);
	if (!(await deps.exists(path))) return false;
	return (await deps.size(path)) === entry.bytes;
}

/**
 * Downloads a model to `<modelsDir>/<file>.part`, verifies its SHA-256, then renames it into
 * place. Returns the final path. The caller is responsible for having asked the user first.
 * What came before Obsidian was closed or the network went is kept, and the next download goes on
 * behind it; a cancelled one leaves nothing.
 */
export async function downloadModel(
	modelsDir: string,
	entry: ModelEntry,
	deps: DownloadDeps,
	onProgress: (received: number, total: number) => void = () => {},
	signal?: AbortSignal,
): Promise<string> {
	const dest = modelPath(modelsDir, entry);
	const same = running.get(dest);
	if (same) {
		same.told.add(onProgress);
		return untilAborted(same.done, signal);
	}
	const told = new Set([onProgress]);
	const done = resumeModel(modelsDir, entry, dest, deps, (received, total) => told.forEach((tell) => tell(received, total)), signal).finally(() => running.delete(dest));
	running.set(dest, { done, told });
	return done;
}

/** The downloads that run now, by their file: the setup and the settings can both ask for one, and two would write into each other. */
const running = new Map<string, { done: Promise<string>; told: Set<(received: number, total: number) => void> }>();

async function resumeModel(modelsDir: string, entry: ModelEntry, dest: string, deps: DownloadDeps, onProgress: (received: number, total: number) => void, signal?: AbortSignal): Promise<string> {
	await deps.mkdir(modelsDir);
	const part = `${dest}.part`;
	const begun = (await deps.exists(part)) ? await deps.size(part) : 0;
	if (begun > entry.bytes) await deps.unlink(part);
	/** Removes what is left of another model's download. False: there was nothing. */
	const clearOthers = async (): Promise<boolean> => {
		let some = false;
		for (const other of WHISPER_MODELS.includes(entry) ? WHISPER_MODELS : []) {
			const file = modelPath(modelsDir, other);
			if (running.has(file) || !(await deps.exists(`${file}.part`))) continue;
			await deps.unlink(`${file}.part`);
			some = true;
		}
		return some;
	};
	try {
		await fetchModel(entry, part, dest, deps, onProgress, signal);
		// It is not wanted any more.
		await clearOthers();
		return dest;
	} catch (err) {
		// The disk is full, and the other download takes the room that is needed here.
		if (NO_ROOM.test(String(err)) && !signal?.aborted && (await clearOthers())) return fetchModel(entry, part, dest, deps, onProgress, signal);
		// The end of what a crash left can be damaged: once more, from the beginning.
		if (begun > 0 && begun <= entry.bytes && err instanceof ModelDownloadError && !signal?.aborted) return fetchModel(entry, part, dest, deps, onProgress, signal);
		throw err;
	}
}

async function fetchModel(entry: ModelEntry, part: string, dest: string, deps: DownloadDeps, onProgress: (received: number, total: number) => void, signal?: AbortSignal): Promise<string> {
	let lost = false;
	try {
		let got = 0;
		for (let failed = 0; ; failed++) {
			const before = got;
			try {
				await deps.download(modelUrl(entry), part, (received, total) => onProgress((got = received), total || entry.bytes), signal);
				break;
			} catch (err) {
				if (got > before) failed = 0;
				const pause = RETRY_AFTER_MS[failed];
				// Nothing came at all: no network, or a server that refuses. A full disk does not get better either.
				const noRoom = NO_ROOM.test(String(err)) || /EACCES|EPERM/.test(String(err));
				lost = !noRoom && !signal?.aborted;
				if (got === 0 || pause === undefined || signal?.aborted || noRoom) throw err;
				await deps.wait(pause, signal);
				lost = false;
			}
		}
		const size = await deps.size(part);
		if (size !== entry.bytes) {
			throw new ModelDownloadError(`Downloaded ${size} bytes, expected ${entry.bytes}. The download was incomplete or the file changed upstream.`);
		}
		const hash = await deps.sha256(part);
		if (hash.toLowerCase() !== entry.sha256) {
			throw new ModelDownloadError(`SHA-256 mismatch for ${entry.file}: got ${hash}, expected ${entry.sha256}. The file was deleted.`);
		}
		if (await deps.exists(dest)) await deps.unlink(dest);
		await deps.rename(part, dest);
		return dest;
	} catch (err) {
		// Lost with the network: what is there is worth hours on a slow connection.
		if (!lost && (await deps.exists(part))) await deps.unlink(part);
		throw err;
	}
}

export function formatBytes(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
	if (n >= 1e3) return `${(n / 1e3).toFixed(0)} kB`;
	return `${n} B`;
}
