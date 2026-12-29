---
description: See the project's whole shared brain in the browser – graph, notes and search (read-only, no login)
argument-hint: "[project]"
allowed-tools: Bash(aiw:*)
---
Run `aiw brain view $ARGUMENTS`. If it says the service is not running, offer `aiw service start`, then run it again.

Then say in a few lines:
- Which project's brain opened, how many notes it has and when it last synced (from the output). Repositories of one project share one brain; the switcher at the top changes the project.
- **Graph**: every note as a dot coloured by its kind; topics, tickets and people are the bigger dots. Click a dot to read the note.
- **Note**: the text, who said it, when and where, and the notes that link to it. The search is on the left.
- It is read-only, works only on this computer, and shows the copy synced here, so it also works while the brain server is off. **Sync now** gets the latest.

If I only want the address, without a browser opening, use `aiw brain view <project> --no-open`.
