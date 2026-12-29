# aiw-memory-server

A small shared team memory server. Notes are markdown files with YAML frontmatter in a vault folder, each write is a git commit in that vault, and a JSON API on top lets each team member's AI Workforce search, save and sync notes. No dependencies beyond Node ≥ 22 and `git` on PATH.

## Run

```sh
cd memory-server
npm run build                      # syntax-checks src/ and copies it to dist/
node dist/cli.js invite alice --vault D:/team-vault    # prints a key once
node dist/cli.js serve --vault D:/team-vault --port 8787 --backup-dir D:/team-vault-backups
```

- `serve --vault <dir> [--port 8787] [--host 127.0.0.1] [--backup-dir <dir>]` — the vault is created and `git init`-ed if missing. `--backup-dir` with no value uses `<vault>-backups`. A backup (a full copy, including `.git`) is written to `<backup-dir>/<YYYY-MM-DD>` once per day.
- `invite <name> --vault <dir>` — creates or rotates the user's key and prints it once. Only a SHA-256 hash is stored, in `<vault>/.keys.json`, which is git-ignored.
- `revoke <name> --vault <dir>` — removes the key. This takes effect on the next request; no restart is needed.
- Installed as a package, the same commands run as `aiw-memory-server …` or `npx aiw-memory-server …`.
- `npm test` builds the package and runs the node:test suite in `test/`.

By default the server binds to `127.0.0.1`. Expose it only through the tunnel described below.

## Vault layout

```
<vault>/<project>/<kind>/<id>.md
```

Frontmatter fields: `id, project, kind (decision|requirement|answer|owner|date|fact|open), status (active|replaced|wrong|open), source (teams|slack|transcript|ticket), source_ref, said_by, said_at, subject, claim, replaces, replaced_by, conflicts_with, seen_in, tags, wrong_by, wrong_reason, created_at, updated_at`. Values are written in JSON flow style, which is valid YAML. The body may contain `[[note-id]]` links.

## Save logic (`POST /save`)

Each candidate is handled in this order:
1. **Same claim already live.** If an active or open note in the project has the same normalised claim and subject, the candidate is skipped and its `source_ref` is added to `seen_in`.
2. **Same subject, different value, from different people less than 24h apart.** Both notes get `status: open`, are linked through `conflicts_with`, and the body gets a `[[link]]` ("not agreed").
3. **Same subject, different value, otherwise.** The new note becomes active, and the old one is marked `replaced` with `replaced_by`. The new note gets `replaces`, and the two link each other in their bodies.
4. **Anything else.** A new note is created (`kind: open` notes start with `status: open`).

Further rules:
- **Secret scan.** Notes that match common secret patterns are dropped: `sk-…`, AWS `AKIA…`/`ASIA…`, `ghp_`/`gho_`/`github_pat_`, Slack `xox…`, Google `AIza…`, Stripe keys, JWTs, private key blocks, and `password=`/`token:`/`api_key=`. Only the count is logged.
- **Size caps.** Each note can be at most 8 KiB, each request at most 200 notes, and each request body at most 1 MiB.
- **Deletes.** Nothing is ever deleted except by undo.
- **Write order.** All writes run one at a time through a queue, and each write is one git commit.

## Sign-in: GitHub tokens and invite keys

Every endpoint except `/health` needs one of these:

- **GitHub token** (how AIW clients connect, with no setup): `Authorization: Bearer gh:<github-token>` or `X-GitHub-Token: <github-token>`. The server calls GitHub with the caller's token, only in memory, never stored or logged: `GET /user` for the login, and `GET /repos/{owner}/{repo}` for the permissions. Decisions are cached for about 10 minutes per (SHA-256 of the token, repo). If GitHub can't answer (rate limit, network, 5xx), the request is **denied** with a 503 that says why; access is never granted on an error. The GitHub login is the actor: it is the default `said_by`, `wrong_by` and lock holder, and it appears in commit messages. Set `GITHUB_API_URL` to use another API base (GitHub Enterprise, or a fake one in tests).
- **Invite key** (for admins and scripts): `Authorization: Bearer <key>` from `invite <name>`. An invite key may do everything in every space.

### Spaces (notes keyed by GitHub repository)

- **Space id.** The repository id `owner/name` in lowercase, written as the folder name `owner__name`. GitHub owner names never contain `_`, so the first `__` splits it unambiguously. A product made of several repositories (an AIW project group) shares **one** space. Its id is the `owner__name` of its anchor repository: the alphabetically smallest repo id of the group when the space is first created. After that the id never changes, and later repositories are added to the space's list.
- **Mapping.** `<vault>/.spaces.json` holds `{spaces: {<id>: {repos: [...], created, updated, by}}}`. It is git-ignored, so an undo never reverts it. A repo-style id that was never registered belongs to that one repository.
- **Permissions (GitHub callers).** *Read* (search, changes, note) needs **pull** on **any** repository of the space. *Write* (save, mark-wrong, undo, lock) needs **push** on **any** repository of the space. For a public repository, reading also needs push, because team notes are not public. GitHub callers must name the space (`project=`) on search and changes. An undo is allowed only for a note commit whose every touched space the caller may write.
- **Names.** Project and space names are 1-160 characters of letters, digits, `_`, `.` and `-`. They can't start with a dot and can't contain `..`, so a name is always one folder directly under the vault. Anything else gets a 400.

| Method & path | Description |
|---|---|
| `POST /spaces/join` | `{repos:["owner/name"…], migrateFrom?}`. **The server decides which space these repositories belong to** (3.9.7). Repositories the caller cannot open are left out. A space that already lists one of them (by name or GitHub's permanent id, so renames keep it; a fork counts as its original) is joined. Two spaces are merged into the older one when the caller can push to both: a backup of the vault first, one commit, the old name keeps forwarding, and `/undo/<commit>` takes them apart for good. With none, a new space is created when the caller can push. If GitHub cannot be reached nothing is created. Returns `{space, repos, created, joined, merged, notAdded, migrated, notes, read, write}`. Off: `AIW_MEMORY_JOIN=0`. |
| `POST /spaces/register` | Used by plugins before 3.9.7; answers 409 when a repository already has a space under another name. |
| ↳ details | `{space, repos:["owner/name"…], migrateFrom?:["old-project-id"…]}`. A **new** space needs push on every listed repository, and its id must be the `owner__name` of one of them. An **existing** space only grows, and every **added** repository needs push from the caller. Re-sending repos already in the list needs read access. `migrateFrom` moves notes saved under old local project ids (plain names: not repo-style, not a registered space) into the space, once; without write access nothing is moved. Each note keeps its id, its `project` is rewritten, and the move is one commit. Returns `{space, repos, migrated:{id: count}, read, write}`. |
| `GET /spaces/:id` | `{space, repos, read, write}` for the caller. |

## API

All bodies and responses are JSON.

| Method & path | Description |
|---|---|
| `GET /health` | `{ok, notes}`. No auth. |
| `GET /search?project&q&kind&limit&status` | Keyword search (exact token = 2, prefix = 1, subject match bonus). Returns active and open notes by default; `status=` selects one status. Returns `{notes:[…, score]}`. |
| `GET /note/:id` | The note, plus `links` and `backlinks`. Returns 404 if it does not exist. |
| `POST /save` | Body is `[candidate…]` or `{notes:[…]}`. A candidate is `{project, kind, claim, subject?, body?, source?, source_ref?, said_by?, said_at?, tags?}`; `said_by` defaults to the key's user. Returns `{commit, droppedSecrets, results:[{action: created|skipped|replaced|open|dropped|rejected, id?, reason?}]}`. |
| `POST /mark-wrong` | `{id, by?, reason?}` sets `status: wrong`. Returns `{commit, note}`. |
| `GET /changes?project&since=<ISO>` | `{now, notes:[changed since], removed:[{id, project, at}]}`. Pass `now` back as the next `since`. |
| `POST /lock/acquire` | `{project, source, holder, ttlSec}`. Returns 200 `{ok, holder, expires}`, or 409 with the current holder. The same holder can renew. Locks are held in memory and expire after the TTL. |
| `POST /lock/release` | `{project, source, holder}`. Returns 409 if another holder has the lock. |
| `POST /undo/:commit` | Runs `git revert` on that commit, rebuilds the index, bumps `updated_at` on restored notes, and records removed ids for `/changes`. Returns 400 for a bad id, 404 for an unknown commit, and 409 if the revert conflicts. |

## Expose it with Cloudflare Tunnel + Cloudflare Access

1. Install `cloudflared` on the host (`winget install Cloudflare.cloudflared`) and run `cloudflared tunnel login`.
2. Create the tunnel with `cloudflared tunnel create aiw-memory`.
3. Write `%USERPROFILE%\.cloudflared\config.yml`:
   ```yaml
   tunnel: aiw-memory
   credentials-file: C:\Users\<you>\.cloudflared\<tunnel-id>.json
   ingress:
     - hostname: memory.example.com
       service: http://127.0.0.1:8787
     - service: http_status:404
   ```
4. Route DNS with `cloudflared tunnel route dns aiw-memory memory.example.com`.
5. Run it as a service: `cloudflared service install` (Windows service), or `cloudflared tunnel run aiw-memory` for a test.
6. In Cloudflare Zero Trust, go to **Access → Applications → Add → Self-hosted** and set the domain to `memory.example.com`.
   - Add a policy that allows your team's emails or identity-provider group, for browsers.
   - Create a **Service Token** (Access → Service credentials) and add a "Service Auth" policy for it, for the AIW clients. The clients then send `CF-Access-Client-Id` / `CF-Access-Client-Secret` headers in addition to `Authorization: Bearer <key>`.
     On each AIW machine, `aiw brain shared setup <project>` asks (optionally) for the service token's Client ID (kept in the project settings as `brain.cfAccessClientId`) and its Client Secret (hidden input, kept only in the OS vault via `brain.cfAccessSecretRef`). Flags: `--cf-access-client-id <id>`; leave both empty when the server is not behind Access.
   - Optionally leave `/health` on a bypass policy for monitoring.
7. Keep the server bound to `127.0.0.1`, so the only way in is through the tunnel and Access.

## Run as a Windows service

**NSSM** (https://nssm.cc):
```bat
nssm install aiw-memory "C:\Program Files\nodejs\node.exe" "D:\ai-workforce\memory-server\dist\cli.js" serve --vault D:\team-vault --port 8787 --backup-dir D:\team-vault-backups
nssm set aiw-memory AppStdout D:\team-vault-logs\out.log
nssm set aiw-memory AppStderr D:\team-vault-logs\err.log
nssm set aiw-memory Start SERVICE_AUTO_START
nssm start aiw-memory
```
The service account needs `git` on its PATH. To set it, run `nssm set aiw-memory AppEnvironmentExtra PATH=...`.

**Scheduled task** (no extra tools):
```powershell
$a = New-ScheduledTaskAction -Execute "node.exe" -Argument 'D:\ai-workforce\memory-server\dist\cli.js serve --vault D:\team-vault --port 8787 --backup-dir D:\team-vault-backups'
$t = New-ScheduledTaskTrigger -AtStartup
$s = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName "aiw-memory" -Action $a -Trigger $t -Settings $s -User "$env:USERNAME" -RunLevel Limited
```

## Notes and limits

- The index is in memory and is rebuilt from the vault files at start. That is fine up to tens of thousands of notes.
- Locks are in memory, so a restart clears them. Readers simply re-acquire.
- Undo can fail with 409 if later commits touched the same notes. In that case, undo the later commits first.
