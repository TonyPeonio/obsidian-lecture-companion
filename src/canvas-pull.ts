// "Pull today's slides": deterministic Canvas → vault ingestion. No model involved.

import { loadPdfJs } from "obsidian";
import type { CanvasCourse } from "./core/canvas";
import { extractSlideText, slideKind } from "./core/extract";
import type { PdfJsLike } from "./core/extract/pdf";
import { addDays, safeFileName, SECTION_SLIDES, slidesToMarkdown, startOfDay, type SlideAttachment } from "./core/notes";
import type LectureCompanionPlugin from "./main";
import { vaultCourseName } from "./settings";
import { reasonOf, t } from "./i18n";
import { english, said, type Translate } from "./i18n-en";

export interface PullResult {
	course: string;
	added: string[];
	skipped: number;
	errors: string[];
}

export interface PullOptions {
	/** YYYY-MM-DD; files changed on this local day are pulled. */
	date: string;
	/** Restrict to one course (Canvas id or name). */
	course?: CanvasCourse;
	onStatus?(message: string): void;
}

export async function pullSlides(plugin: LectureCompanionPlugin, opts: PullOptions): Promise<PullResult[]> {
	const canvas = plugin.lms();
	if (!canvas.configured) throw said((m) => new Error(m), "slides.noSite");
	const until = addDays(startOfDay(opts.date), 1);
	const since = addDays(until, -Math.max(1, plugin.settings.lookbackDays));
	const courses = opts.course ? [opts.course] : await plugin.refreshCourses();
	const results: PullResult[] = [];
	for (const course of courses) {
		opts.onStatus?.(t("slides.checking", { course: course.name }));
		const result: PullResult = { course: course.name, added: [], skipped: 0, errors: [] };
		results.push(result);
		let files;
		try {
			files = await canvas.listFiles(course.id, { since, until });
		} catch (err) {
			result.errors.push(`${course.name}: ${reasonOf(err)}`);
			continue;
		}
		if (files.length === 0) continue;
		const target = await plugin.ensureLectureNote(vaultCourseName(plugin.settings, course), opts.date, true);
		const existing = (await plugin.vault.readSection(target, SECTION_SLIDES)) ?? "";
		const attachments: SlideAttachment[] = [];
		for (const file of files) {
			const safeName = safeFileName(file.displayName || file.filename);
			if (existing.includes(`[[${safeName}`) || existing.includes(`[[${safeName.replace(/\.pptx$/i, ".pdf")}`) || existing.includes(`[[${file.filename}`)) {
				result.skipped++;
				continue;
			}
			opts.onStatus?.(t("slides.downloading", { file: `${file.displayName} (${course.name})` }));
			try {
				const { bytes, contentType } = await canvas.download(file);
				const saved = await plugin.saveDeck(bytes, safeName, target.path);
				const vaultPath = saved.vaultPath;
				if (saved.note) result.errors.push(`${file.displayName}: ${saved.note}`);
				let text: string | undefined;
				if (slideKind(file.displayName, contentType) !== "other") {
					try {
						text = (await extractSlideText(file.displayName, bytes, { loadPdfJs: () => loadPdfJs() as Promise<PdfJsLike> }, contentType)) ?? undefined;
					} catch (err) {
						result.errors.push(t("slides.notRead", { file: file.displayName, reason: reasonOf(err) }));
					}
				}
				attachments.push({
					vaultPath,
					title: file.displayName,
					text,
					source: file.moduleName ? `Canvas · ${file.moduleName}` : "Canvas · Files",
				});
				result.added.push(file.displayName);
			} catch (err) {
				result.errors.push(`${file.displayName}: ${reasonOf(err)}`);
			}
		}
		if (attachments.length > 0) {
			await plugin.vault.writeSection(target, SECTION_SLIDES, slidesToMarkdown(attachments), "append");
		}
	}
	return results;
}

/** What a pull did, in one line; the first thing that went wrong is named, the rest is counted. */
export function describePull(results: PullResult[], tr: Translate = english): string {
	const added = results.reduce((n, r) => n + r.added.length, 0);
	const errors = results.flatMap((r) => r.errors);
	const parts = [tr(added === 1 ? "slides.addedOne" : "slides.added", { count: added })];
	const touched = results.filter((r) => r.added.length > 0).map((r) => r.course);
	if (touched.length) parts.push(`(${touched.join(", ")})`);
	if (errors.length) parts.push(`· ${tr(errors.length === 1 ? "slides.errorOne" : "slides.errors", { count: errors.length, first: errors[0] ?? "" })}`);
	return parts.join(" ");
}
