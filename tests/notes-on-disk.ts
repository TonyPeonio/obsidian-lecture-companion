// Notes as they are in the vaults of people who use the plugin. Written out here and not made with the
// plugin's own functions: when the plugin stops understanding what earlier versions wrote, a test fails.

export interface NoteOnDisk {
	course?: string;
	date?: string;
	transcript?: string;
	summary?: string;
	slides?: string;
	myNotes?: string;
	/** Further lines of the properties. */
	properties?: string[];
	meeting?: boolean;
}

/** Said in five minutes: long enough to be summarized. */
export const LONG_TRANSCRIPT = [
	"**[0:00]** Good morning, today we compare two ways of sorting a list, bubble sort and merge sort, and we look at how long each of them takes.",
	"**[1:10]** Bubble sort compares neighbours and swaps them whenever they are out of order, again and again, until nothing moves any more.",
	"**[2:30]** ⭐ marked important",
	"**[2:31]** Merge sort splits the list in halves until every piece has one element, and then merges the sorted pieces back together.",
	"**[4:55]** On long lists merge sort is much faster, because the number of comparisons grows with n log n and not with n squared.",
].join("\n\n");

export function lectureOnDisk(n: NoteOnDisk = {}): string {
	return [
		"---",
		`course: "${n.course ?? "Bio"}"`,
		`date: ${n.date ?? "2026-03-02"}`,
		"tags:",
		n.meeting ? "  - meeting" : "  - lecture",
		...(n.properties ?? []),
		"---",
		"",
		...(n.meeting ? [] : ["## Slides", "", n.slides ?? "_No slides yet._", ""]),
		"## Summary",
		"",
		n.summary ?? "_No summary yet._",
		"",
		"## Transcript",
		"",
		n.transcript ?? "_No transcript yet._",
		"",
		"## My notes",
		"",
		n.myNotes ?? "",
		"",
	].join("\n");
}

/** The text below a heading of the second level. */
export function section(md: string, heading: string): string {
	return md.split(`## ${heading}\n`)[1]?.split("\n## ")[0]?.trim() ?? "";
}
