// Many short stories at random about one note: writes of the plugin that fail or are cut off, a window that ends, looks
// that come at once or late, and a student who types, deletes and renames in between. Whatever happens, no line that
// was in the note may be lost. (A line that was deleted may come back when it is deleted from a note that is cut in half.)
import { expect, it } from "vitest";
import { UnfinishedWrites, type NotesIO, type TextFiles } from "../src/core/unfinished";

type Then = "same" | "noread" | "cut" | "busy";
type Op =
	| { k: "plugin"; where: "end" | "middle"; n: number; fail: "no" | "busy" | "empty" | "part" | "crash" | "crashpart"; then: Then }
	| { k: "props"; n: number; fail: "no" | "empty" | "part" | "crash"; then: Then }
	| { k: "type"; n: number }
	| { k: "del" | "deltail"; r: number }
	| { k: "mode"; r: "ok" | "fail"; w: "ok" | "busy" | "cut" }
	| { k: "wait"; ms: number }
	| { k: "look" | "read" | "restart" | "rename" | "gone" | "here" };

const NOTE = "---\ncourse: Bio\n---\n# Bio\n\n## 1\n\nold1\n\n### Notes\n\n_None._\n\n## 2\n\nold2\n\n### Notes\n\n_None._\n\n## TODO\n\n- [ ] essay\n";

class Story {
	copies = new Map<string, { text: string; at: number }>();
	notes = new Map<string, { text: string; at: number }>();
	away = new Map<string, { text: string; at: number }>();
	time = 1_000_000_000;
	path = "a.md";
	/** What the disk does with the next reads and writes. */
	mode: { r: "ok" | "fail"; w: "ok" | "busy" | "cut" } = { r: "ok", w: "ok" };
	writes!: UnfinishedWrites;
	/** A look is due (`onHeld`, or one that failed). */
	due = false;
	/** The lines that the note is to hold, and those that were deleted. */
	want = new Set(["old1", "old2", "- [ ] essay"]);
	deleted = new Set<string>();
	renames = 0;
	constructor() {
		this.notes.set(this.path, { text: NOTE, at: this.time });
		this.open();
	}
	files: TextFiles = {
		write: (p, text) => void this.copies.set(p, { text, at: this.time }),
		replace: (p, text) => void this.copies.set(p, { text, at: this.time }),
		read: (p) => this.copies.get(p)?.text ?? null,
		rename: (from, to) => {
			const copy = this.copies.get(from);
			if (!copy) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			this.copies.delete(from);
			this.copies.set(to, copy);
		},
		remove: (p) => void this.copies.delete(p),
		list: () => [...this.copies.keys()].map((p) => p.slice(2)),
		writtenAt: (p) => this.copies.get(p)?.at ?? null,
	};
	io: NotesIO = {
		read: async (p) => {
			if (this.mode.r === "fail") throw new Error("EIO");
			return this.notes.get(p)?.text ?? null;
		},
		writtenAt: async (p) => this.notes.get(p)?.at ?? null,
		write: async (p, text, was) => {
			if (this.notes.get(p)?.text !== was) return false;
			this.put(text);
			return true;
		},
	};
	/** Obsidian is started. */
	open(): void {
		this.writes = new UnfinishedWrites(() => "f", this.files, () => this.time, "pc");
		this.due = false;
		this.writes.onHeld = () => (this.due = true);
	}
	get text(): string {
		return this.notes.get(this.path)?.text ?? "";
	}
	set text(text: string) {
		this.notes.set(this.path, { text, at: this.time });
	}
	put(text: string): void {
		if (this.mode.w === "busy") throw new Error("EBUSY");
		if (this.mode.w === "cut") return this.cut(text, false);
		this.text = text;
	}
	cut(text: string, part: boolean): never {
		this.text = part ? text.slice(0, Math.floor(text.length * 0.6)) : "";
		throw new Error("EIO");
	}
	then(what: Then): void {
		if (what === "noread") this.mode = { r: "fail", w: "busy" };
		else if (what !== "same") this.mode = { r: "ok", w: what };
	}
	async look(): Promise<void> {
		this.due = false;
		if ((await this.writes.restore(this.io)).held.length > 0) this.due = true;
	}
	/** As src/vault.ts writes a note (`rewrite`), and its properties (`changeProperties`). */
	async write(op: Extract<Op, { k: "plugin" | "props" }>): Promise<void> {
		const raw = this.text;
		const before = this.writes.whole(this.path, raw);
		const line = `P${op.n}`;
		const props = op.k === "props";
		if (props && before !== raw) return;
		const next = props
			? before.replace(/^---\ncourse: .*\n---/, `---\ncourse: C${op.n}\n---`)
			: op.where === "end" || !before.includes("## TODO")
				? `${before.trimEnd()}\n${line}\n`
				: before.replace("## TODO", `${line}\n\n## TODO`);
		const going = props ? this.writes.begin(this.path, before, before, true) : this.writes.begin(this.path, next, before, false, raw);
		try {
			if (op.fail === "busy") throw new Error("EBUSY");
			if (op.fail !== "no") this.cut(next, op.fail.endsWith("part"));
			this.put(next);
			this.writes.end(going);
			if (props) return;
			this.writes.written(this.path);
			this.want.add(line);
		} catch {
			if (op.fail !== "no") this.then(op.then);
			if (!op.fail.startsWith("crash")) return this.writes.failed(going, this.io);
			this.time += 600_000;
			this.open();
			await this.look();
		}
	}
	async step(op: Op): Promise<void> {
		this.time += 5000;
		if (this.due) await this.look();
		const here = this.notes.has(this.path) && this.mode.r === "ok";
		const whole = here && [...this.want].every((l) => this.text.split("\n").includes(l));
		const note = this.notes.get(this.path);
		if (op.k === "plugin" || op.k === "props") {
			if (here) await this.write(op);
		} else if (op.k === "type") {
			if (!here) return;
			this.text += `S${op.n}\n`;
			this.want.add(`S${op.n}`);
		} else if (op.k === "del" || op.k === "deltail") {
			if (!whole) return;
			const lines = this.text.trimEnd().split("\n");
			const all = [...this.want];
			const out = op.k === "del" ? all.slice(op.r % all.length).slice(0, 1) : lines.slice(-1 - (op.r % 6)).filter((l) => this.want.has(l));
			this.text = op.k === "del" ? this.text.split("\n").filter((l) => !out.includes(l)).join("\n") : `${lines.slice(0, -1 - (op.r % 6)).join("\n")}\n`;
			for (const l of out) if (!this.text.split("\n").includes(l)) (this.want.delete(l), this.deleted.add(l));
		} else if (op.k === "mode") this.mode = { r: op.r, w: op.w };
		else if (op.k === "wait") {
			this.time += op.ms;
			if (this.due) await this.look();
		} else if (op.k === "look") await this.look();
		else if (op.k === "read") {
			if (here) this.writes.whole(this.path, this.text);
		} else if (op.k === "restart") {
			this.open();
			await this.look();
		} else if (op.k === "rename" && note) {
			const to = `n${++this.renames}.md`;
			this.notes.delete(this.path);
			this.notes.set(to, note);
			this.writes.renamed(this.path, to);
			this.path = to;
		} else if (op.k === "gone" && note) {
			this.notes.delete(this.path);
			this.away.set(this.path, note);
		} else if (op.k === "here" && this.away.has(this.path)) {
			this.notes.set(this.path, this.away.get(this.path) as { text: string; at: number });
			this.away.delete(this.path);
		}
	}
	/** All is well again in the end: what is lost, and what came back? */
	async play(ops: readonly Op[]): Promise<{ lost: string[]; back: string[] }> {
		for (const op of ops) await this.step(op);
		this.mode = { r: "ok", w: "ok" };
		await this.step({ k: "here" });
		await this.look();
		this.time += 600_000;
		await this.step({ k: "restart" });
		return { lost: [...this.want].filter((l) => !this.text.includes(l)), back: [...this.deleted].filter((l) => this.text.split("\n").includes(l)) };
	}
}

function story(seed: number): Op[] {
	let a = seed;
	const random = (): number => {
		a = (a + 0x6d2b79f5) | 0;
		let x = Math.imul(a ^ (a >>> 15), 1 | a);
		x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
		return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
	};
	const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)] as T;
	const then = ["same", "noread", "cut", "busy"] as const;
	return Array.from({ length: 2 + Math.floor(random() * 7) }, (_, n): Op => {
		const k = pick(["plugin", "plugin", "plugin", "props", "type", "del", "deltail", "look", "mode", "mode", "mode", "read", "restart", "rename", "gone", "here", "wait", "wait"] as const);
		if (k === "plugin") return { k, where: pick(["end", "middle"] as const), n, fail: pick(["no", "busy", "empty", "part", "crash", "crashpart"] as const), then: pick(then) };
		if (k === "props") return { k, n, fail: pick(["no", "empty", "part", "crash"] as const), then: pick(then) };
		if (k === "type") return { k, n };
		if (k === "del" || k === "deltail") return { k, r: Math.floor(random() * 100) };
		if (k === "mode") return { k, r: pick(["ok", "ok", "fail"] as const), w: pick(["ok", "busy", "cut"] as const) };
		if (k === "wait") return { k, ms: pick([2000, 60_000, 3_600_000]) };
		return { k };
	});
}

// More of them: SEEDS=200000 (one story in some 150,000 loses its text: the drive fails, goes away and comes back, and the student
// types into the emptied note before anybody has looked at it).
const SEEDS = Number(process.env.SEEDS ?? 6000);

it(`${SEEDS} stories: no line is lost, and hardly any that was deleted comes back`, async () => {
	const lost: string[] = [];
	let back = 0;
	for (let seed = 1; seed <= SEEDS; seed++) {
		const end = await new Story().play(story(seed));
		if (end.lost.length > 0) lost.push(`${seed}: ${end.lost.join(", ")} of ${JSON.stringify(story(seed))}`);
		if (end.back.length > 0) back++;
	}
	expect(lost).toEqual([]);
	expect(back).toBeLessThanOrEqual(Math.ceil(SEEDS / 5000));
}, 300_000);
