# Contributing

Thank you for helping. Three things help most:

- **Tell what went wrong.** [Open an issue](https://github.com/TonyPeonio/obsidian-lecture-companion/issues)
  with what you did, what happened and what you expected. The command **Report a problem** writes the versions,
  the settings and the last log lines into the form for you, without your keys and folder paths. A log line can
  name a course or a note, so read it before you send it.
- **Correct a translation.** The texts are in `src/i18n-de.ts`, `i18n-es.ts`, `i18n-fr.ts`, `i18n-pt-br.ts` and
  `i18n-zh.ts`, one line each. If you would rather not use Git, write the better wording into an issue.
- **Say how it works on your computer.** Real microphones, PowerPoint and LM Studio cannot be tested
  automatically. A short note that something works, or does not, with the name of the device is worth a lot.

## Changing the code

1. `npm install`, then `npm run dev` builds `main.js` whenever a file changes.
   [Development](docs/development.md) says how the code is laid out, how the tests work and how to add a language.
2. Before a larger change, open an issue first, so that nobody works for nothing.
3. A fixed bug gets a test that fails without the fix. New texts go into every language file.
4. `npm test` and `npm run build` pass. The second one also runs the check that Obsidian makes.
5. Open a pull request that says what a student notices of the change.

The plugin sends nothing home, contacts only the servers its user set up, and does not lose what a student
recorded or typed. A change that would break one of these is not taken.

What you contribute is published under the [license](LICENSE) of the plugin.
