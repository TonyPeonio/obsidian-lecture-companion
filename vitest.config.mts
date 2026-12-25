import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		environment: "node",
		// Only a test that hangs takes this long; on a busy computer the slowest need more than the 5 s of vitest.
		testTimeout: 30_000,
	},
	resolve: {
		alias: {
			obsidian: path.resolve(__dirname, "tests/obsidian-mock.ts"),
		},
	},
});
