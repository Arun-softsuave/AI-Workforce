---
name: aiw-research
description: What to read before planning a ticket - linked and parent tickets, the product document (BRD/PRD) sections for every requirement id the ticket names, sibling tickets in the same area, every Figma frame, and what the context left out. Use at the start of the understand phase and whenever request_plan_approval says research is missing.
---

# Research before the plan

The plan is only as good as what you read. The ticket is often a short pointer into bigger material; read
that material, not a guess of it. `request_plan_approval` is refused while a linked ticket or a named
requirement id has not been looked up, and the refusal names each one.

## 1. The ticket's own pointers (required)
- **Linked and parent tickets**: `jira_get_issue("<KEY>")` for each one in "Linked tickets" / "Parent".
  Note what each says that this ticket depends on, repeats, or contradicts (same table, same screen,
  same migration, an earlier decision).
- **Requirement ids** the ticket names (e.g. `FR-212`, `BR-7`, `US-14`): `prd("<ID>")` for each. The
  section that names exactly that id comes first. Put what it requires into the ticket map as rows -
  the document often holds the use case the ticket only summarises.
- **Figma**: every frame listed (a section is all of its frames). A frame that doesn't match the
  ticket's subject, or no frame at all for a UI change: ask_user, never adapt silently.

## 2. Context you were told was cut
The brief ends with a list of sources and whether each was given full, summarised or cut. For each cut
one that matters to this ticket, read the rest (the list says how) or write in the ticket map row's
`why` that you deliberately didn't.

## 3. Siblings
The brief lists open tickets touching the same area (same requirement id, epic or files) and their
migrations. Read the sibling's plan or diff before choosing an approach for shared code: align with it,
or ask_user which one wins. Never create a migration revision another open branch already uses.

## 4. What counts as read
Only a lookup through the tools above counts (it is recorded). Reading a ticket in another tool doesn't
show up - use `jira_get_issue` / `prd` for the record. If something can't be read (no access, deleted),
write that under "Open questions" in the design document and ask_user whether to go on without it.

## Examples
- The ticket says "as described in FR-212": `prd("FR-212")` first; its acceptance rules become ticket-map rows.
- The brief lists frame "Checkout / Error state" and the ticket is about checkout errors: `figma(frame: "<id>")`, values into the design document.
- A linked ticket's Figma is for a different screen: `source_skip` with "linked ticket ABC-9 is about the invoice page, not this one".
