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
