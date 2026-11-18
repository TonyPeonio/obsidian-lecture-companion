/// <reference types="node" />
// Appending to the audio file through Node, for Obsidian versions whose vault adapter has no
// binary append of its own (it arrived in 1.12.3). Desktop only, like the rest of src/node.

import { promises as fs } from "fs";

export async function appendToFile(fullPath: string, bytes: ArrayBuffer): Promise<void> {
	await fs.appendFile(fullPath, new Uint8Array(bytes));
}
