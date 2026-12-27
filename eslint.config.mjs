import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

// The same files and rules as the check that Obsidian's community site runs on every release: it
// leaves out `tests/` and `*.test.*`, but not `e2e/`. A finding there is shown on the plugin's page,
// and an error there fails the release (0.12.0, a <style> element made by an end-to-end test).
const E2E = ["e2e/**/*.ts", "wdio.conf.mts"];

export default defineConfig([
	globalIgnores(["node_modules", "main.js", ".e2e", "esbuild.config.mjs", "version-bump.mjs", "vitest.config.mts", "scripts", "bench", "tests", "test-vault", "models", ".obsidian-cache"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: { allowDefaultProject: ["eslint.config.*", "vitest.config.*", "wdio.conf.mts"] },
			},
		},
	},
	{
		// The community site's check still reports a chained `Setting` as a promise.
		files: ["src/**/*.ts"],
		rules: { "@typescript-eslint/no-misused-promises": "error" },
	},
	{
		// The plugin's own config leaves these out for end-to-end tests; the site's check does not.
		files: E2E,
		// These tests run in Node, which has no `window`: they import their timers (0.13.5 was marked for one that did not).
		rules: { "obsidianmd/prefer-create-el": "error", "obsidianmd/prefer-window-timers": "error" },
	},
]);
