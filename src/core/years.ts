// Last year's course and this year's often have one name. What tells them apart is the long break: more
// than two months between the last lecture and the day the new course begins, or its first lecture.

import { dateHeading } from "./notes";

const LONG_BREAK_DAYS = 60;

/** The date (YYYY-MM-DD) in the heading of a lecture: a date and any words after it, or as the "Date heading" setting writes it. "" for any other heading. */
export function lectureDateOf(heading: string, template: string): string {
	const date = /\b20\d\d-\d\d-\d\d\b/.exec(heading)?.[0] ?? "";
	return heading.startsWith(date) || heading === dateHeading(template, date).replace(/^#+\s*/, "") ? date : "";
}

/** Does a long break lie between the last lecture and this later day (YYYY-MM-DD)? False when one of them is not known. */
export function afterLongBreak(lastLecture: string | undefined, day: string | undefined): boolean {
	return Date.parse(day ?? "") - Date.parse(lastLecture ?? "") > LONG_BREAK_DAYS * 86_400_000;
}
