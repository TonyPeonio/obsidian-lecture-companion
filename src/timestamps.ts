// Clickable timestamps: `**[m:ss]**` transcript markers and `[mm:ss]` summary citations seek the
// note's recording to that time, in reading view (a markdown post-processor) and in live preview
// (a CodeMirror decoration). The note text is not changed.

import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { editorInfoField, type MarkdownPostProcessorContext, TFile } from "obsidian";
import { LcNotice as Notice } from "./report-modal";
import { findTimestamps } from "./core/transcript";
import { VIDEO_PROPERTY, videoAt, videoUrl } from "./core/video-link";
import type LectureCompanionPlugin from "./main";
import { PLAY_WAIT_MS, playTarget, startOrPutAway } from "./play-api";

const AUDIO_EXT = /^(?:webm|ogg|oga|opus|m4a|mp3|wav|flac|aac|mp4|m4v|mov|mkv|3gp)$/i;

export class TimestampLinks {
	private player?: { wrap: HTMLElement; audio: HTMLAudioElement; label: HTMLElement; page: Document };
	/** Counts the takeovers of the floating player: a `playFile` that gives up touches it only while no newer one took it. */
	private claims = 0;

	constructor(private plugin: LectureCompanionPlugin) {}

	register(): void {
		this.plugin.registerMarkdownPostProcessor((el, ctx) => this.process(el, ctx));
		this.plugin.registerEditorExtension(this.editorExtension());
		this.plugin.register(() => this.player?.wrap.remove());
	}

	/** The recording a note refers to: frontmatter `audio`, else the first embedded audio file. */
	audioFileOf(sourcePath: string): TFile | null {
		const { metadataCache } = this.plugin.app;
		const file = this.plugin.app.vault.getAbstractFileByPath(sourcePath);
		if (!(file instanceof TFile)) return null;
		const cache = metadataCache.getFileCache(file);
		const fm = cache?.frontmatter?.audio as unknown;
		const fromFm = typeof fm === "string" ? fm.replace(/^\[\[|\]\]$/g, "").split("|")[0]?.trim() : undefined;
		const candidates = [fromFm, ...(cache?.embeds ?? []).map((e) => e.link.split("#")[0])].filter((l): l is string => !!l);
		for (const link of candidates) {
			const dest = metadataCache.getFirstLinkpathDest(link, sourcePath);
			if (dest && AUDIO_EXT.test(dest.extension)) return dest;
		}
		return null;
	}

	/** The address of the video the note's transcript belongs to (its `video` property), for a lecture that has no recording here. */
	videoOf(sourcePath: string): string | null {
		const file = this.plugin.app.vault.getAbstractFileByPath(sourcePath);
		return file instanceof TFile ? videoUrl(this.plugin.app.metadataCache.getFileCache(file)?.frontmatter?.[VIDEO_PROPERTY]) : null;
	}

	private process(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
		if (!/\[\d{1,3}:\d{2}/.test(el.textContent ?? "")) return;
		// Right after Obsidian starts, a note can render before the metadata index has reached it,
		// and the recording cannot be found yet. Decorate anyway then (a click looks the recording up
		// again and says so if there is none); skip only notes that are indexed and have no recording.
		const file = this.plugin.app.vault.getAbstractFileByPath(ctx.sourcePath);
		const indexed = file instanceof TFile && this.plugin.app.metadataCache.getFileCache(file) !== null;
		if (indexed && !this.audioFileOf(ctx.sourcePath) && !this.videoOf(ctx.sourcePath)) return;
		const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
			acceptNode: (node) => (node.parentElement?.closest("code, pre, a, .lc-timestamp") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
		});
		const nodes: Text[] = [];
		for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
		for (const node of nodes) {
			const text = node.data;
			const matches = findTimestamps(text);
			if (matches.length === 0) continue;
			const frag = createFragment();
			let at = 0;
			for (const m of matches) {
				frag.append(text.slice(at, m.from));
				const span = createSpan({ cls: "lc-timestamp", text: text.slice(m.from, m.to), attr: { "aria-label": "Play the recording from here", role: "button" } });
				span.addEventListener("click", (e) => {
					e.preventDefault();
					e.stopPropagation();
					void this.seek(ctx.sourcePath, m.seconds, span, ctx.getSectionInfo?.(el) ?? null);
				});
				span.tabIndex = 0;
				span.addEventListener("keydown", (e) => {
					if (e.key !== "Enter" && e.key !== " ") return;
					e.preventDefault();
					void this.seek(ctx.sourcePath, m.seconds, span, ctx.getSectionInfo?.(el) ?? null);
				});
				frag.append(span);
				at = m.to;
			}
			frag.append(text.slice(at));
			node.replaceWith(frag);
		}
	}

	private editorExtension() {
		const hasAudio = (path: string): boolean => this.audioFileOf(path) !== null || this.videoOf(path) !== null;
		const seek = (path: string, seconds: number, from: HTMLElement, at: { text: string; lineStart: number } | null): Promise<void> => this.seek(path, seconds, from, at);
		const mark = (seconds: number, at: number) => Decoration.mark({ class: "lc-timestamp", attributes: { "data-lc-seconds": String(seconds), "data-lc-at": String(at), "aria-label": "Play the recording from here (Alt-click to edit)" } });
		const build = (view: EditorView): DecorationSet => {
			const builder = new RangeSetBuilder<Decoration>();
			const path = view.state.field(editorInfoField, false)?.file?.path;
			if (!path || !hasAudio(path)) return builder.finish();
			for (const { from, to } of view.visibleRanges) {
				const text = view.state.doc.sliceString(from, to);
				for (const m of findTimestamps(text)) builder.add(from + m.from, from + m.to, mark(m.seconds, from + m.from));
			}
			return builder.finish();
		};
		const plugin = ViewPlugin.fromClass(
			class {
				decorations: DecorationSet;
				constructor(view: EditorView) {
					this.decorations = build(view);
				}
				update(u: ViewUpdate): void {
					if (u.docChanged || u.viewportChanged) this.decorations = build(u.view);
				}
			},
			{ decorations: (v) => v.decorations },
		);
		const clicks = EditorView.domEventHandlers({
			mousedown(e, view) {
				if (e.altKey || e.button !== 0) return false;
				const target = (e.target as HTMLElement | null)?.closest<HTMLElement>(".lc-timestamp");
				const seconds = Number(target?.dataset.lcSeconds);
				const path = view.state.field(editorInfoField, false)?.file?.path;
				if (!target || !path || !Number.isFinite(seconds)) return false;
				e.preventDefault();
				const at = Number(target.dataset.lcAt);
				const doc = view.state.doc;
				void seek(path, seconds, target, at >= 0 && at <= doc.length ? { text: doc.toString(), lineStart: doc.lineAt(at).number - 1 } : null);
				return true;
			},
		});
		return [plugin, clicks];
	}

	/** Plays the note's recording from `seconds`: the embedded player in the same view when it is rendered, else a small floating player. */
	async seek(sourcePath: string, seconds: number, from: HTMLElement, at: { text: string; lineStart: number } | null = null): Promise<void> {
		// Two recordings in one note both begin at 0:00: a time in the transcript is of the recording it
		// stands under, any other (a citation) of the one that `play()` of the API would choose.
		const file = this.embedAbove(sourcePath, at) ?? (await playTarget(this.plugin.app, this, sourcePath, seconds).catch(() => null)) ?? this.audioFileOf(sourcePath);
		if (!file) {
			const video = this.videoOf(sourcePath);
			if (video) window.open(videoAt(video, seconds));
			else new Notice("This note has no recording to play.");
			return;
		}
		const src = this.plugin.app.vault.getResourcePath(file).split("?")[0] ?? "";
		const container = from.closest(".workspace-leaf-content") ?? from.closest(".markdown-preview-view, .markdown-source-view") ?? activeDocument.body;
		const embedded = Array.from(container.querySelectorAll("audio")).find((a) => (a.currentSrc || a.src).split("?")[0] === src);
		const audio = embedded ?? this.floatingPlayer(file, src);
		try {
			await seekTo(audio, seconds);
			await audio.play();
		} catch (err) {
			new Notice(`Could not play the recording: ${(err as Error).message}`, 6000);
		}
	}

	/** The recording embedded above this line, in the same section of the note; null when there is none. */
	private embedAbove(sourcePath: string, at: { text: string; lineStart: number } | null): TFile | null {
		if (!at) return null;
		const lines = at.text.split("\n");
		for (let i = at.lineStart; i >= 0 && !/^#{1,6}\s/.test(lines[i] ?? ""); i--) {
			const link = /^\s*!\[\[([^\]|#]+)/.exec(lines[i] ?? "")?.[1]?.trim();
			const dest = link ? this.plugin.app.metadataCache.getFirstLinkpathDest(link, sourcePath) : null;
			if (dest && AUDIO_EXT.test(dest.extension)) return dest;
		}
		return null;
	}

	/** Pauses the floating player, if there is one: a recording has just started capturing sound (see core/play-target `captureBegins`). */
	pause(): void {
		this.player?.audio.pause();
	}

	/** The API's `play()`: `file` in the floating player from `seconds`; true once it plays. No notice either way; when it did not play, the player is put away again. */
	async playFile(file: TFile, seconds: number): Promise<boolean> {
		const src = this.plugin.app.vault.getResourcePath(file).split("?")[0] ?? "";
		const audio = this.floatingPlayer(file, src);
		// The player is shared: a newer play() or timestamp click takes it over, and this call then
		// leaves it alone (no pause, no hiding) when it gives up.
		const mine = this.claims;
		const current = (): boolean => this.claims === mine;
		return startOrPutAway(
			audio,
			seconds,
			() => {
				if (!current()) return;
				this.player?.audio.pause();
				this.player?.wrap.addClass("is-hidden");
			},
			PLAY_WAIT_MS,
			current,
		);
	}

	/** The floating player, shown with `file` in it; each call takes it over (`claims`). */
	private floatingPlayer(file: TFile, src: string): HTMLAudioElement {
		this.claims++;
		// Made in another window, which may be closed by now (a note in a window of its own): made again in this one.
		if (this.player && this.player.page !== activeDocument) {
			this.player.audio.pause();
			this.player.wrap.remove();
			this.player = undefined;
		}
		if (!this.player) {
			const wrap = activeDocument.body.createDiv({ cls: "lc-player" });
			const label = wrap.createDiv({ cls: "lc-player-label" });
			const close = wrap.createEl("button", { cls: "lc-player-close clickable-icon", text: "×", attr: { "aria-label": "Close player" } });
			const audio = wrap.createEl("audio", { attr: { controls: "" } });
			close.addEventListener("click", () => {
				audio.pause();
				wrap.addClass("is-hidden");
			});
			this.player = { wrap, audio, label, page: activeDocument };
		}
		const p = this.player;
		p.wrap.removeClass("is-hidden");
		p.label.setText(file.name);
		if (p.audio.src.split("?")[0] !== src) p.audio.src = this.plugin.app.vault.getResourcePath(file);
		return p.audio;
	}
}

/**
 * Seeks once metadata is loaded. Recordings made by MediaRecorder (WebM) carry no duration, and
 * Chromium will not seek in them until it has scanned the file; jumping far past the end first
 * makes it compute the duration.
 */
async function seekTo(audio: HTMLAudioElement, seconds: number): Promise<void> {
	if (audio.readyState < 1) await once(audio, "loadedmetadata");
	if (!Number.isFinite(audio.duration)) {
		const settled = once(audio, "durationchange", 3000);
		audio.currentTime = 1e101;
		await settled;
	}
	audio.currentTime = Math.max(0, Math.min(seconds, Number.isFinite(audio.duration) ? audio.duration : seconds));
}

function once(el: HTMLElement, event: string, timeoutMs = 10_000): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			window.clearTimeout(timer);
			el.removeEventListener(event, done);
			resolve();
		};
		const timer = window.setTimeout(done, timeoutMs);
		el.addEventListener(event, done);
	});
}
