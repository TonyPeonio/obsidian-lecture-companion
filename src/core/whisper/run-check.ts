// A whisper-server that is on the disk is not always one that runs: the Windows build needs
// Microsoft's Visual C++ runtime, the Linux one the libraries it comes with. Such a program ends at
// once with a number. This says what the number means and what to do about it.

import { english, type Translate } from "../../i18n-en";

/** How a program ended, or that it could not be started at all. */
export interface RunResult {
	/** Exit code; null when it was ended by a signal or never started. */
	code: number | null;
	/** What it printed. */
	output: string;
	/** Why it could not be started ("spawn EACCES"). */
	error?: string;
}

export interface RunProblem {
	text: string;
	/** A page that has what is missing, and what to call the button that opens it. */
	fix?: { label: string; url: string };
}

/** Microsoft's page with the runtime for every kind of processor. */
export const VC_RUNTIME_PAGE = "https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist";

/** Windows' numbers for a program that did not get as far as its own code. */
const DLL_NOT_FOUND = 0xc0000135;
const ENTRY_POINT_NOT_FOUND = 0xc0000139;
const ILLEGAL_INSTRUCTION = 0xc000001d;
const BAD_IMAGE = 0xc000007b;

/**
 * Why a program that is there does not run, or null when the end is not one of those that say so
 * (an old version that has no `--help` runs well enough).
 */
export function runProblem(platform: string, result: RunResult, tr: Translate = english): RunProblem | null {
	const { output, error } = result;
	// PowerShell and some launchers give the same number as a negative one.
	const code = result.code === null ? null : result.code >>> 0;
	if (platform === "win32") {
		if (code === DLL_NOT_FOUND || code === ENTRY_POINT_NOT_FOUND) {
			return {
				text: tr("setup.runRuntime"),
				fix: { label: tr("setup.getRuntime"), url: VC_RUNTIME_PAGE },
			};
		}
		if (code === BAD_IMAGE) return { text: tr("setup.runDamaged") };
		if (code === ILLEGAL_INSTRUCTION) return { text: tr("setup.runOldProcessor") };
	} else {
		const library = /error while loading shared libraries: (\S+?):/.exec(output)?.[1] ?? /Library not loaded: (\S+)/.exec(output)?.[1];
		if (library) return { text: tr("setup.runLibrary", { library: library.split("/").pop() ?? library }) };
		const glibc = /version `(GLIBC[^']*)' not found/.exec(output)?.[1];
		if (glibc) return { text: tr("setup.runOldLinux", { version: glibc }) };
	}
	// "spawn UNKNOWN": Windows gives no reason (a damaged file, Smart App Control, a rule of the school). A file that is still being written is no such case.
	if (error && /EACCES|EPERM|^spawn (?!.*(?:EBUSY|ETXTBSY))/.test(error)) return { text: tr("setup.runDenied", { reason: error }) };
	return null;
}
