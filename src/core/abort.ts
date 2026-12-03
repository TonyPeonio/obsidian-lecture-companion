// Cancelling: background work is stopped through an AbortSignal, and what is stopped ends with an
// error named "AbortError", which every caller takes for a quiet stop and not for a failure.

/** The error a cancelled step ends with. */
export function abortError(message = "Cancelled"): Error {
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

export function isAbortError(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}
