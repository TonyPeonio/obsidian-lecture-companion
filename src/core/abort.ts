// Cancelling: background work is stopped through an AbortSignal, and what is stopped ends with an
// error named "AbortError", which every caller takes for a quiet stop and not for a failure.

/** The error a cancelled step ends with. */
export function abortError(message = "Cancelled"): Error {
	const err = new Error(message);
	err.name = "AbortError";
	return err;
}

/** `work` that cannot be stopped itself (Obsidian's `requestUrl`): it is not waited for any more once the signal is given. */
export function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	return new Promise<T>((resolve, reject) => {
		const stop = (): void => reject(abortError());
		if (signal.aborted) stop();
		signal.addEventListener("abort", stop, { once: true });
		void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

export function isAbortError(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}
