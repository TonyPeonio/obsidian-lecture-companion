import { describe, expect, it } from "vitest";
import { runProblem } from "../src/core/whisper/run-check";

describe("why whisper-server does not start", () => {
	it("knows Windows' numbers, also as PowerShell writes them", () => {
		for (const code of [3221225781, -1073741515, 3221225785]) {
			const problem = runProblem("win32", { code, output: "" });
			expect(problem?.text).toMatch(/Visual C\+\+ runtime/);
			expect(problem?.fix?.url).toMatch(/^https:\/\/learn\.microsoft\.com\//);
		}
		expect(runProblem("win32", { code: 3221225501, output: "" })?.text).toMatch(/processor is too old/);
		expect(runProblem("win32", { code: 3221225595, output: "" })?.text).toMatch(/Install it again/);
	});

	it("names the library a Linux or Mac program is missing, and the Linux version it needs", () => {
		const alone = "/home/t/.local/bin/whisper-server: error while loading shared libraries: libwhisper.so.1: cannot open shared object file: No such file or directory";
		expect(runProblem("linux", { code: 127, output: alone })?.text).toContain("libwhisper.so.1");
		expect(runProblem("darwin", { code: null, output: "dyld[5]: Library not loaded: /opt/homebrew/opt/ggml/lib/libggml.0.dylib" })?.text).toContain("(libggml.0.dylib)");
		expect(runProblem("linux", { code: 1, output: "whisper-server: /lib/libc.so.6: version `GLIBC_2.38' not found (required by whisper-server)" })?.text).toContain("GLIBC_2.38");
		expect(runProblem("linux", { code: null, output: "", error: "spawn /x/whisper-server EACCES" })?.text).toMatch(/does not let it run/);
	});

	it("says nothing about a program that ends in another way", () => {
		expect(runProblem("win32", { code: 0, output: "usage" })).toBeNull();
		expect(runProblem("win32", { code: 1, output: "error: unknown argument: --help" })).toBeNull();
		expect(runProblem("linux", { code: 127, output: "" })).toBeNull();
		// The same number means nothing on another system, and a program stopped by the time limit runs.
		expect(runProblem("linux", { code: 3221225781, output: "" })).toBeNull();
		expect(runProblem("win32", { code: null, output: "" })).toBeNull();
	});
});
