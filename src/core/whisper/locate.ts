// Finds a locally installed whisper.cpp `whisper-server`. The plugin never downloads the binary
// (Obsidian's developer policy forbids plugins installing their own dependencies); it only looks
// in the places a package manager or a manual unzip would put it.

export interface LocateDeps {
	/** Node's `process.platform`: "win32", "darwin", "linux", … */
	platform: string;
	home: string;
	env: Record<string, string | undefined>;
	exists(path: string): Promise<boolean>;
	/** `where`/`which` equivalent; null when not on PATH. */
	which(name: string): Promise<string | null>;
}

export function binaryName(platform: string): string {
	return platform === "win32" ? "whisper-server.exe" : "whisper-server";
}

/** The Linux builds whisper.cpp publishes. The whole folder is needed: the program loads the libraries beside it. */
const LINUX_BUILDS: Record<string, { name: string; sha256: string; size: string }> = {
	x64: { name: "whisper-bin-ubuntu-x64", sha256: "a72becf15d7917f990f6313867a52638b82b7f9ef237fb0c980dac56a135781c", size: "10 MB" },
	arm64: { name: "whisper-bin-ubuntu-arm64", sha256: "6b95ebfc60447df48e70ef00a73bdc3f41679ed2d01ef465827206a2ff325149", size: "5 MB" },
};
const WHISPER_RELEASE = "b5454";

/** Where the plugin's own installer (Windows) and its command (Linux) put whisper.cpp. */
export function ownInstallPaths(deps: LocateDeps): string[] {
	const bin = binaryName(deps.platform);
	const home = deps.home.replace(/[\\/]+$/, "");
	if (deps.platform === "win32") return [`${deps.env.LOCALAPPDATA ?? `${home}\\AppData\\Local`}\\whisper.cpp\\${bin}`];
	if (deps.platform === "linux") return Object.values(LINUX_BUILDS).map((b) => `${home}/.local/share/${b.name}/${bin}`);
	return [];
}

/** Well-known install locations, most likely first. */
export function candidatePaths(deps: LocateDeps): string[] {
	const bin = binaryName(deps.platform);
	const home = deps.home.replace(/[\\/]+$/, "");
	// What the plugin itself told the student to install wins over an older copy from elsewhere.
	const out = ownInstallPaths(deps);
	if (deps.platform === "win32") {
		const scoop = deps.env.SCOOP ?? `${home}\\scoop`;
		out.push(
			`${scoop}\\shims\\${bin}`,
			`${scoop}\\apps\\whisper-cpp\\current\\${bin}`,
			`${scoop}\\apps\\whisper-cpp\\current\\Release\\${bin}`,
			`${scoop}\\apps\\whisper-cpp\\current\\bin\\${bin}`,
			`${home}\\whisper.cpp\\${bin}`,
			`${home}\\whisper.cpp\\Release\\${bin}`,
			`${home}\\whisper.cpp\\build\\bin\\Release\\${bin}`,
			`C:\\whisper.cpp\\${bin}`,
			`C:\\whisper.cpp\\Release\\${bin}`,
		);
	} else {
		out.push(
			`/opt/homebrew/bin/${bin}`,
			`/usr/local/bin/${bin}`,
			`/usr/bin/${bin}`,
			`${home}/.local/bin/${bin}`,
			`${home}/whisper.cpp/build/bin/${bin}`,
			`${home}/whisper.cpp/${bin}`,
		);
	}
	return out;
}

/**
 * Resolution order: the explicit path from settings, then what this plugin's setup installed (a
 * student who has just pressed Install means that one, whatever else is on the PATH), then PATH,
 * then known folders.
 * Returns the first that exists, or null.
 */
export async function locateWhisperServer(explicitPath: string, deps: LocateDeps): Promise<string | null> {
	const explicit = explicitPath.trim();
	if (explicit) {
		return (await deps.exists(explicit)) ? explicit : null;
	}
	for (const p of ownInstallPaths(deps)) {
		if (await deps.exists(p)) return p;
	}
	const onPath = await deps.which(binaryName(deps.platform));
	if (onPath && (await deps.exists(onPath))) return onPath;
	for (const p of candidatePaths(deps)) {
		if (await deps.exists(p)) return p;
	}
	return null;
}

export interface InstallHint {
	/** A one-line shell command when a package manager ships it (only works if that package manager is installed). */
	command?: string;
	/** What to call `command` where it is too long to show; the command itself when absent. */
	commandLabel?: string;
	/** What `command` needs, shown next to it. */
	commandNote?: string;
	url: string;
	guideUrl: string;
	text: string;
}

export const WHISPER_RELEASES_URL = "https://github.com/ggml-org/whisper.cpp/releases";
export const INSTALL_GUIDE_URL = "https://github.com/TonyPeonio/obsidian-lecture-companion/blob/main/docs/install.md";

export function installHint(platform: string, arch = "x64"): InstallHint {
	if (platform === "win32") {
		return {
			command: "scoop install whisper-cpp",
			commandNote: "only if Scoop is installed",
			url: WHISPER_RELEASES_URL,
			guideUrl: INSTALL_GUIDE_URL,
			text:
				"Easiest: run the install script from the install guide (Install guide button) in Command Prompt or PowerShell; it downloads the official whisper-bin-x64.zip, verifies it and unpacks it to %LOCALAPPDATA%\\whisper.cpp. " +
				"Or unzip whisper-bin-x64.zip from the releases page yourself (use a bNNNN build tag; the vX.Y.Z tags carry no files) and paste the path to whisper-server.exe in the settings (whisper-server binary). " +
				"The CPU build is the right one; no NVIDIA card needed.",
		};
	}
	if (platform === "darwin") {
		return {
			command: "brew install whisper-cpp",
			commandNote: "needs Homebrew",
			url: WHISPER_RELEASES_URL,
			guideUrl: INSTALL_GUIDE_URL,
			text: "Install with Homebrew (brew install whisper-cpp). On Apple silicon (M1 and later) Homebrew's build uses the GPU through Metal, which makes even the large models keep up live; nothing else to set. Or build whisper.cpp from source (Metal is on by default on macOS) and paste the path to build/bin/whisper-server in the settings (whisper-server binary).",
		};
	}
	const build = platform === "linux" ? LINUX_BUILDS[arch] : undefined;
	if (!build) {
		return {
			url: WHISPER_RELEASES_URL,
			guideUrl: INSTALL_GUIDE_URL,
			text: "Build whisper.cpp from source (the install guide says how) and paste the path to build/bin/whisper-server in the settings (whisper-server binary).",
		};
	}
	const file = `${build.name}.tar.gz`;
	return {
		// The checksum is the one GitHub publishes for the file; nothing is unpacked when it differs.
		command: `mkdir -p ~/.local/share && cd ~/.local/share && curl -fLO ${WHISPER_RELEASES_URL}/download/${WHISPER_RELEASE}/${file} && echo "${build.sha256}  ${file}" | sha256sum -c && tar -xzf ${file} && rm ${file}`,
		commandLabel: "the install command",
		commandNote: "needs curl",
		url: WHISPER_RELEASES_URL,
		guideUrl: INSTALL_GUIDE_URL,
		text: `Copy the install command and run it in a terminal. It downloads the official ${file} (${build.size}), checks it, and unpacks it to ~/.local/share/${build.name}. Or build whisper.cpp from source and paste the path to build/bin/whisper-server in the settings (whisper-server binary).`,
	};
}
