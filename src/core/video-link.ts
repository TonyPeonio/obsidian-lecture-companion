// A lecture that is a video somewhere else (YouTube, Vimeo, Panopto): the note's `video:` property
// holds its address, and a click on a timestamp opens the video at that moment. Pure.

/** The note's property that holds the address. */
export const VIDEO_PROPERTY = "video";

/** A web address, cleaned; null for anything else (a note's property could hold any text). */
export function videoUrl(value: unknown): string | null {
	if (typeof value !== "string" || !value.trim()) return null;
	try {
		const url = new URL(value.trim());
		return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
	} catch {
		return null;
	}
}

/**
 * A page that plays a recording and has no audio file behind its address: YouTube, Vimeo, and the
 * viewers of Panopto, Zoom, Echo360 and Kaltura. (Panopto's podcast links and the like are files.)
 */
export function isVideoPage(address: string): boolean {
	const clean = videoUrl(address);
	if (!clean) return false;
	const url = new URL(clean);
	const host = url.hostname.toLowerCase();
	const path = url.pathname;
	if (/\.(?:mp3|mp4|m4a|m4v|wav|ogg|opus|webm|aac|flac|mov)$/i.test(path)) return false;
	if (/(?:^|\.)(?:youtube\.com|youtu\.be|youtube-nocookie\.com|vimeo\.com)$/.test(host)) return true;
	if (/(?:^|\.)panopto\.(?:com|eu)$/.test(host)) return /\/pages\//i.test(path);
	if (/(?:^|\.)zoom\.us$/.test(host)) return /^\/rec\/(?!download\/)/.test(path);
	if (/(?:^|\.)echo360\.[a-z.]+$/.test(host)) return /^\/(?:lesson|media|section|public)\//.test(path);
	return /(?:^|\.)mediaspace\./.test(host);
}

/** The address that opens the video at `seconds`, in the way each site understands. */
export function videoAt(address: string, seconds: number): string {
	const url = new URL(address);
	const sec = Math.max(0, Math.floor(seconds));
	const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, "");
	if (host === "youtube.com" || host === "youtu.be" || host === "youtube-nocookie.com") {
		url.searchParams.delete("start");
		url.searchParams.set("t", `${sec}s`);
	} else if (/(?:^|\.)panopto\.(?:com|eu)$/.test(host)) url.searchParams.set("start", String(sec));
	else url.hash = `t=${sec}s`;
	return url.toString();
}
