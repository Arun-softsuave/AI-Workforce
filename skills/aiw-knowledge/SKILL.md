---
name: aiw-knowledge
description: Publish or show the AI Workforce knowledge page – how the plugin works, what's new, the projects and their Brain, recent tickets and lessons – as a private claude.ai artifact. Use when the user asks for the knowledge page or its link, or when the AI Workforce session context says the knowledge page changed.
---

# The AI Workforce knowledge page

The plugin builds one HTML page on this computer (`<plugin home>/knowledge/page.html`) and keeps it up to date: how
AI Workforce works (the flow of a ticket, auto mode, pauses that resume themselves), what's new per version, every
project (repository, role, base branch, Figma, Brain facts and the latest lessons), the recent tickets and their PRs, and
health. It holds summaries only – never code, diffs, secrets or credentials. Background agents cannot publish it; this
interactive session can, with the Artifact tool.

1. Run `aiw knowledge status`. It prints the page's local path, whether it changed since the last publish (and what
   changed), and the artifact link if it was published before.
   - "not built yet": run `aiw knowledge build` (it prints the path), then continue.
2. Publish when the state says it changed, or when the user asks for the page:
   - Read the page file first (the Artifact tool publishes only files you have seen).
   - A link is saved: call the Artifact tool with action `publish`, `file_path` = the page path and `url` = the saved
     link. If the publish is refused because this session has not read that artifact, call the Artifact tool with
     action `read` and that link, then publish the same file again – the local file is the source of truth; nobody
     edits the page by hand.
   - No link yet: call the Artifact tool with action `publish`, `file_path` = the page path, icon `book` and description
     "How AI Workforce works, its projects, tickets and lessons – kept up to date by the plugin."
3. Record it: run `aiw knowledge published <the artifact url>` (only a `https://claude.ai/artifact/…` or
   `https://claude.ai/code/artifact/…` link is accepted).
4. Give the user the link in one line. When the publish was triggered by the session context (not asked for), say
   nothing unless it failed.

If the state is "up to date" and the user only asked for the link, give the saved link without publishing again.
