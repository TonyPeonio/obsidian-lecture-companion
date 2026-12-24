# Development

```bash
npm install
npm run dev     # watch build → main.js
npm test        # unit tests (vitest): chunker, pipeline, whisper client/server manager, Canvas, extractors, notes
npm run build   # type-check + Obsidian review lint + production bundle
npm run e2e:obsidian   # end-to-end tests in a real Obsidian (downloaded into .obsidian-cache): course rename, course-note migration, clickable timestamps, sample, import
npm run check-summaries -- <vault folder>   # faithfulness: does every [mm:ss] a summary cites point at a transcript paragraph within 20 s that shares a content word? Prints precision per note; fails below 90%
npm run bench:transcribe -- --tag=<name>    # transcription benchmark against a real whisper-server: word error rate, term recall, speed, chunk boundaries (uses the GPU or every core for minutes; see bench/README.md)
npm run bench:summary                       # long-lecture summary check against Ollama, in parts and by the old single call (needs a transcription benchmark run in .bench-cache; see bench/README.md)
```

`src/core/` has no Obsidian or Node imports; process control, HTTP, file system and pdf.js are
injected (`src/node/deps.ts`, `src/main.ts`) and faked in tests. `src/recorder.ts`,
`src/session.ts`, `src/view.ts`, `src/settings-tab.ts` and `src/main.ts` are the Obsidian layer.

To release: bump `version` in `manifest.json` and `package.json`, add the version to
`versions.json`, write `release-notes/<version>.md`, commit, then push a tag named exactly
`<version>`.

## Beta versions (BRAT)

Betas are GitHub pre-releases tagged like `0.3.1-beta.1`, built by the same workflow as releases.
To test one, install [BRAT](https://github.com/TfTHacker/obsidian42-brat), choose *Add beta plugin*
and enter `TonyPeonio/obsidian-lecture-companion`. To publish one (maintainer): set the version in
`manifest-beta.json` (create it as a copy of `manifest.json`; `manifest.json` keeps the stable
version, so the community store never offers a beta), commit, then
`git tag -a 0.3.1-beta.1 -m "Lecture Companion 0.3.1-beta.1"` and push the tag. The workflow checks
the tag against `manifest-beta.json`, marks the release as a pre-release and attaches
`manifest-beta.json` as its `manifest.json`.
