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

## Translations

`t("panel.record")` looks a text up in the language Obsidian is in. The English texts are in
`src/i18n-en.ts`, the translations beside it: `i18n-de.ts`, `i18n-es.ts`, `i18n-fr.ts`,
`i18n-pt-br.ts` and `i18n-zh.ts`. To correct one, change the text in its file. To add a language:

1. Copy `src/i18n-de.ts` to `src/i18n-<code>.ts` and translate the values. Leave `{placeholders}`,
   commands, file names and the headings of a note (*My notes*, *Transcript*) as they are. A text that names a
   setting or a command names it by its translation: the tests compare them. The type `Translation` has every
   key; a missing one is a type error.
2. Register it in `LOCALES` in `src/i18n.ts`, under the code Obsidian uses.
3. Add what a failure is called to `FAILURE_WORDS` in `src/core/report.ts`: these words give a
   message its **Report** link.
4. Add the language to `LANGUAGES` in `tests/i18n.test.ts` (placeholders, commands, names of
   buttons) and in `e2e/specs/languages.e2e.ts`, which opens the setup, the panel and the settings in a
   real Obsidian and fails where English is left or a text does not fit.

A new English text needs a translation in every file, too.

## Tests

Run `npm test` after every change, and `npm run build`, which also type-checks and runs the check Obsidian's
community site makes. The site looks at `e2e/` as well: a rule broken in a test fails the plugin's review.

There are two kinds of unit tests. Those named after a module of `src/core/` give it input and look at what
comes back. The others start the whole plugin and do what a person does:

| File | What it guards |
| --- | --- |
| `recording.test.ts`, `recorder.test.ts` | A lecture from Record to the finished note; no microphone, no Whisper, a crash, a full disk, a low battery |
| `closing.test.ts`, `cut-short.test.ts`, `crash.test.ts`, `cut-off-write.test.ts`, `held-notes.test.ts`, `local-store.test.ts` | Obsidian closed, killed or reloaded at any moment: the note is whole, the lecture is finished, nothing stands twice, and it is said once |
| `panel.test.ts`, `commands.test.ts`, `settings-tab.test.ts` | Every button, menu entry, command and setting |
| `no-english.test.ts` | Text that was written into the code instead of into `src/i18n-en.ts` |
| `edges.test.ts` | The first and the last value a rule accepts: dates, sizes, addresses, class times |
| `setup-dialogs.test.ts` | The first start, the checklist, *Set it up for me*, a service with a key, the report without secrets |
| `slides.test.ts`, `campus-clients.test.ts` | Canvas, Moodle, decks of one's own, the picker |
| `waiting-list.test.ts`, `unattended.test.ts` | What happens by itself: waiting lectures, reminders, the recording inbox, start and unload |
| `playback-api.test.ts` | Timestamps, and the API other plugins use |
| `contracts.test.ts` | What must not change for those who have the plugin: the form of a note, names and defaults of settings, stored lists, styles |
| `old-versions.test.ts` | An update from 0.1.19 up to 0.13.5: `fixtures/old-versions` holds what each of them wrote |
| `student-weeks.test.ts` | Weeks of a student at random, from fixed seeds: no spoken sentence and no typed word is lost or doubled |
| `random-students.test.ts` | Students at random who type below summaries, tick, rename, restart and make cards; `VAULTS=1500 FROM=70000` tries more of them, `ONLY=70141` shows one |
| `odd-text.test.ts`, `odd-notes.test.ts`, `windows-lines.test.ts`, `split-year.test.ts`, `years-of-days.test.ts` | Notes, names, dates and stored data nobody thought of |
| `words-below-summary.test.ts`, `own-words-in-summary.test.ts`, `headings-in-my-notes.test.ts`, `cards-again.test.ts`, `end-of-summary.test.ts` | What the student wrote where the plugin writes too |
| `node-contract.test.ts` | Programs, files and downloads for real, and that the stand-ins have the same functions |

```ts
import { startPlugin, until } from "./plugin-app";      // before anything from ../src
import { haveOllama, haveWhisper, machine, speech } from "./fake-machine";

haveWhisper("Bubble sort compares neighbours.");        // Whisper is installed and hears this
haveOllama("### Overview\nSorting.");                    // the chat model writes this
const app = await startPlugin({ files: { "Diary.md": "Hello" }, settings: { flashcards: true } });
const panel = await app.panel();
await panel.type("Bio", "2026-03-02");
await panel.press("Start recording");
await until("the recording", () => app.plugin.session.status === "recording");
machine.recorder?.hear(speech(90));                     // ninety seconds of sound
await panel.press("Stop and write the note");
await until("the note", () => app.plugin.session.status === "done");
expect(app.read("Courses/Bio/2026-03-02.md")).toContain("Bubble sort");
```

Nothing real is touched: `obsidian-mock.ts` stands in for Obsidian with a vault in memory, `fake-dom.ts` for
the page, `fake-machine.ts` for the computer (programs, downloads, microphone, network), `fake-campus.ts` for a
course site. A request nobody answers fails as on a computer without a network. If the plugin starts to use
something a stand-in does not have, add it there in the way the real one behaves.

- A test that fails after a change is right until shown otherwise. Change what it expects only when the new
  behaviour is what was asked for, and say so in the commit.
- `contracts.test.ts` fails when notes, settings or names of an installed version would stop working. Carry
  the old form over (`migrateSettings`) before changing it.
- A fixed bug gets a test that failed before the fix.
- The tests in `e2e/` open windows of a real Obsidian; GitHub runs them for every push to `main`.

### On GitHub

Every push to `main` is checked there. Before a release all of these are green for the commit that is tagged
(`gh run list --limit 10`):

| Workflow | What a failure means |
| --- | --- |
| `ci.yml` | A unit test, a type or a rule of Obsidian's review is broken. The release would fail too |
| `e2e.yml` | A real Obsidian (the newest, on Linux) does not do what a click should do |
| `versions.yml` | The same with the oldest Obsidian the plugin supports, an old installation, Windows or macOS |
| `review.yml` | The newest version of Obsidian's rules finds something. After a release it stands on the plugin's community page |

These use real programs and run when something they depend on changes, or by hand (`gh workflow run real.yml`):

| Workflow | What it does |
| --- | --- |
| `real.yml` | Records a lecture in Obsidian with whisper.cpp, summarizes and plays it; closes, reloads and kills Obsidian during a recording; turns PowerPoint slides into PDF with LibreOffice |
| `setup.yml`, `summary.yml` | Installs whisper.cpp and Ollama on clean computers the way the setup does |
| `accuracy.yml`, `language.yml`, `speech-language.yml`, `speed.yml` | Measurements, by hand only |

No computer of GitHub has a microphone, PowerPoint or LM Studio. A recording from a real microphone, slides from
a real PowerPoint and summaries from LM Studio have to be tried by a person.

## Beta versions (BRAT)

Betas are GitHub pre-releases tagged like `0.3.1-beta.1`, built by the same workflow as releases.
To test one, install [BRAT](https://github.com/TfTHacker/obsidian42-brat), choose *Add beta plugin*
and enter `TonyPeonio/obsidian-lecture-companion`. To publish one (maintainer): set the version in
`manifest-beta.json` (create it as a copy of `manifest.json`; `manifest.json` keeps the stable
version, so the community store never offers a beta), commit, then
`git tag -a 0.3.1-beta.1 -m "Lecture Companion 0.3.1-beta.1"` and push the tag. The workflow checks
the tag against `manifest-beta.json`, marks the release as a pre-release and attaches
`manifest-beta.json` as its `manifest.json`.
