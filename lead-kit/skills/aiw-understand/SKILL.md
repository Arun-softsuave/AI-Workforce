---
name: aiw-understand
description: Read one Teams message from the owner and say what they want - the intent, the tickets, every link, file, folder and note in it, and which ticket each one belongs to. Used by the plugin's message reader (one short call per message, JSON out). The plugin checks and stores what you return; it never acts on your reading alone for approvals, rejections or secrets.
---

# Understanding a Teams message

You get: the message, the message it replied to (if any), what is waiting on the owner (questions, approvals,
tickets waiting to start), the ticket in focus, and the known projects with their Jira keys.
Return ONLY the JSON object the schema asks for. Never invent a ticket, link or path that is not in the message
(or, for "this ticket", the ticket in focus / the quoted message).

## 1. Intent - exactly one
- `start` - they want work done on one or more tickets ("start KAN-145", "pick up KAN-145 and KAN-146").
- `answer` - a reply to a question that is waiting.
- `approve` / `reject` - a decision on a waiting approval. Only with clear words ("yes", "approve", "go ahead",
  "no, change X"). A vague "ok fine" while two things wait is `approve` with confidence `low`.
- `question` - they ask something about state or the code.
- `status`, `new_request` (work without a ticket), `review_pr`, `other`.

## 2. Tickets
Every ticket key they name, in order. "this ticket" / "it" = the ticket in focus or the quoted one.

## 3. Inputs - every link, file, folder and note
| Kind | Looks like |
|---|---|
| `figma` | figma.com/design/... or /file/... (keep the node-id) |
| `jira` | .../browse/KEY-1 (a ticket link that is not the one being started) |
| `github_pr` / `github_file` | github.com/.../pull/N, github.com/.../blob/... |
| `confluence` / `notion` | atlassian.net/wiki/..., notion.so/... |
| `web_pdf` / `web_page` | any other https link (.pdf = web_pdf) |
| `local_file` / `local_folder` | D:\docs\spec.pdf, /home/me/designs, ~/notes.md |
| `image` | a pasted picture or an image link |
| `text_note` | words that tell how to do the work ("use the old colours", "backend only") |

- `forTicket`: the ticket the input belongs to. When the message names several tickets, use the ticket written
  closest before the input ("KAN-1 with <link A>, KAN-2 with <link B>").
- `note`: the owner's instructions word for word, without the command words and the links.
- Never put a password, token or key into an input or a note. Leave it out.

## 4. Confidence
`high` when the intent and the tickets are clear. `low` otherwise - then `clarify` is ONE short question.

## Examples

Message: `start KAN-145, design is https://figma.com/design/abc/App?node-id=12-34, spec in D:\docs\orders-api.pdf`
```json
{"intent":"start","tickets":["KAN-145"],"note":"","confidence":"high","clarify":"",
 "inputs":[{"kind":"figma","url":"https://figma.com/design/abc/App?node-id=12-34","path":"","note":"design","forTicket":"KAN-145"},
           {"kind":"local_file","url":"","path":"D:\\docs\\orders-api.pdf","note":"spec","forTicket":"KAN-145"}]}
```

Message: `KAN-1 uses https://figma.com/design/f1/A?node-id=1-2 and KAN-2 uses https://figma.com/design/f2/B?node-id=3-4, start both`
```json
{"intent":"start","tickets":["KAN-1","KAN-2"],"note":"","confidence":"high","clarify":"",
 "inputs":[{"kind":"figma","url":"https://figma.com/design/f1/A?node-id=1-2","path":"","note":"","forTicket":"KAN-1"},
           {"kind":"figma","url":"https://figma.com/design/f2/B?node-id=3-4","path":"","note":"","forTicket":"KAN-2"}]}
```

Message: `ok fine` (two approvals waiting)
```json
{"intent":"approve","tickets":[],"note":"","inputs":[],"confidence":"low","clarify":"Which one should I approve - KAN-7 or KAN-9?"}
```
