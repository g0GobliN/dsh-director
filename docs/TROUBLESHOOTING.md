# Director troubleshooting

## The Settings page has no Director entry

The host half and the client half load at different times. `plugin_manager` links the bundle and the host plugin starts immediately, but client plugins are composed when the desktop page boots. Reload the page (or restart the desktop app) and open Settings again.

If the entry is still missing:

1. `plugin_manager({ action: 'list_plugins' })` and confirm `sutra-orchestra` is present and enabled.
2. Check `$DSH_HOME/profiles/<profile>/package.json` lists `dsh-director` (as a `link:` dependency or under `dsh.workspaces`) and that `node_modules/dsh-director` resolves to your checkout.
3. Look for a client-side error in the page console. A syntax error in `client.js` stops the whole module factory; `node --check client.js` catches it.
4. Reinstall: `plugin_manager({ action: 'remove_bundle', target: 'sutra-orchestra' })` then install again.

## The host API answers 401

`http://127.0.0.1:3080/` requires the authenticated URL printed by `dsh web`. Director's route inherits the same session: `curl` from a plain shell gets `dsh web authentication required` until you use the authenticated URL or the authenticated cookie. This is the harness, not the plugin. The page's own `fetch('/director/api/state')` is same-origin and already authenticated.

## `director_spawn` says "worker-limit-reached"

The pool is full: `activeWorkers >= maxWorkers`. That is the intended behaviour, and the task is saved as `QUEUED`. Options:

- Wait for a `subagent/end`; the automatic pump starts the next queued task.
- Raise the limit (`director_config` with `{ action: 'set', patch: { maxWorkers: 4 } }`), then call `director_pump`.
- Reorder priorities with `director_task` so the next free slot starts the task that matters.

Never raise the limit merely to "unblock" a bad task; the queue is doing its job.

## A tool was refused with `DIRECTOR_WORKER_POOL`

A raw spawn tool (`subagent`, `subagent_fork`, `workflow`, `summon_expert`, `summon_experts`, `spawn_teammate`, agent-team tools) was called. Use `director_spawn`; the guard exists so the global limit and the report loop cannot be bypassed. If you genuinely want the raw tools back for a profile, pin `enforceGlobalSpawn: false` in that profile's bundle layer — but then the worker limit no longer applies.

## A command was refused with `DIRECTOR_MERGE_POLICY`

`gh pr merge` was attempted while `mergePolicy` is `manual` or `never`. Confirm the gates (CI, `pr-check`, QA, no conflicts), report to the owner, and let the owner merge — or deliberately set `mergePolicy: "auto"` when the company is trusted to merge on green.

## A command was refused with `DIRECTOR_MERGE_AUTHORITY`

Only the session root may merge. A worker — a specialist session spawned by the CEO — is refused, even under `mergePolicy: "auto"`. The CEO is the session the owner talks to; it runs the merge itself after the gates pass. Do not grant a worker a merge path: a merge is where the company's work becomes the repository's history, so the authority stays with the session the owner can hold responsible.

The guard fails closed: when the host cannot prove which session is the root (the subagent service is unavailable), the merge is refused with this code rather than allowed.

## A command was refused with `DIRECTOR_PROTECTED_BRANCH`

`git push` targeted `main`/`master`. Create a branch and open a pull request. `allowDirectPush: true` exists for an explicitly authorised emergency and should be turned back off afterwards.

## Work never starts after a restart

On load, Director resets tasks that were `RUNNING` or `ASSIGNED` without a live worker to `QUEUED` with blocker `recovered-interrupted-run`. Those tasks start again when a session CEO exists and a slot is free:

- The pump needs a parent agent. A session that never fired `agent/created` (for example a process that started before the plugin loaded) has no CEO on record; the next `director_spawn` from that session registers it.
- Call `director_pump` once after a restart to drain the queue.

A task whose worker crashed mid-run stays `QUEUED` after recovery; its previous `attempts` count is preserved, so repeated crashes are visible on the board.

## Kanban cards are missing or duplicated

- Duplicates mean the bridge could not read back the card id: `kanbanCardId` would stay empty and the next sync would add another card. Check the `kanban/synced` event for `"cardId": null`. The id is parsed from the installed kanban tool's text answer; if that release changed its formatting, fix `cardIdOf` in `lib/kanban.js`.
- Missing cards with `kanban/failed` events mean the board rejected the call — usually a missing permission in the kanban plugin or a board that does not accept the configured column. Read the event's `error` field, fix it, then run `director_kanban { action: 'sync' }`.
- A thrown call (host timeout, a dropped connection) is retried once, 250 ms later. A deterministic refusal — the tool answering `{ "error": "…" }` — is not retried: the host has already decided, and a second identical call cannot change the answer. That rule lives in `mirrorCall` in `lib/kanban.js`; `mirrorRetryDelayMs` exists only so tests can drop the wait.
- When both attempts fail, the task gets `blocker: "kanban-mirror"` and one `kanban/failed` event is logged. Fix the cause, clear the blocker, then sync again. A mirror failure no longer lives only in the event stream.
- Director never writes the kanban plugin's own board file. If the board is corrupt, repair it in the kanban plugin; Director will pick it up on the next sync.
- `no live agent has opened a Director turn yet` from the Kanban tab means the process has not seen a session turn since start; open a session, then retry.

## A self-improvement was not applied

Proposals that change a specialist or company settings wait for a decision by design. Apply or reject them in Settings → Director → Improve, or with `director_improve { action: 'apply', id }`. Lessons apply automatically only while `selfImprove.autoApplyLessons` is true and `selfImprove.enabled` is true. `too many open improvements` means `maxOpen` was reached: apply or reject some first.

`cannot change: …; those need the owner` is the policy boundary working — guards, merge policy, approvals, free-only mode and the worker ceiling above `maxWorkerCeiling` are owner decisions.

## Stale workers

`director_status` returns `staleWorkers`: reservations whose heartbeat is older than `staleAfterMs` (default five minutes). They are reported, not automatically freed, because killing an agent that is merely slow is worse than waiting. If the child session is genuinely gone, release the slot by finishing or cancelling the task; the next spawn will take the freed slot.

## The worker cap was exceeded

`maxWorkers` is enforced inside the plugin by `lib/core.js`; nothing outside Director knows how many workers a burst may start. On one Hermes machine a restart storm started nine workers within ten seconds while the configured cap was two, because several sessions resumed at once and each process saw only its own snapshot of `workers.json`.

`scripts/guard.mjs` is an opt-in, read-only observer for that gap:

```
node scripts/guard.mjs                  # one check of ~/.dsh/director
node scripts/guard.mjs --home /path     # check another state home
node scripts/guard.mjs --interval 5000  # keep checking every five seconds
```

It prints one line — `ok running=N max=M queued=Q`, `WARN over-cap running=N max=M`, or `unknown <reason>` — and sends a desktop notification through `notify-send` when that tool is installed. One-shot mode exits 0 normally, 2 when over capacity, and 0 when the state cannot be read; loop mode keeps running until it is signalled. It never writes state, never spawns, never dispatches and never kills anything: a human, or the supervisor of the unit below, decides what to do. That is deliberate — an external killer would race the plugin's own admission path.

A systemd user unit:

```
[Unit]
Description=Director capacity guard

[Service]
Type=simple
ExecStart=/usr/bin/node /path/to/dsh-director/scripts/guard.mjs --interval 5000
Restart=always

[Install]
WantedBy=default.target
```

A cron entry, every five seconds inside each minute:

```
* * * * * timeout 55 node /path/to/dsh-director/scripts/guard.mjs --interval 5000
```

The package installs no daemon, no systemd unit and no cron entry. Both examples are things you add yourself; without them nothing runs in the background.

## Reports are missing from a task

`subagent/end` writes the child's final message into the task and moves it to `REVIEW_REQUIRED`. If the task still shows `RUNNING`, the end event never arrived for that child id — usually because the run was interrupted before publication. The recovery pass will queue the task again; do not treat the absence of a report as success.

## A new default specialist does not appear

The roster is seeded only when the agents directory is empty. An existing company keeps its own roster, so a later change to the built-in templates does not silently overwrite it. Create the missing specialist with `director_agents` `action: 'create'` (name, role, soul) and it becomes available to the CEO immediately.

## Memory looks empty or wrong-scoped

- Session memory is seeded at `agent/created`: `memory/sessions/<sessionId>.md`.
- Project memory is `memory/projects/<projectId>.md`; the default project id is `default`.
- Agent memory is `memory/agents/<agentId>.md`.
- `director_memory` with `action: 'list'` shows every entry and its path.

If two sessions seem to share context, check `sessionIsolation` and confirm the session ids differ; a shared project id is intentional sharing.

## An edit to an agent lost its previous text

Every update snapshots the previous object under `$DSH_HOME/director/agents/history/`. Find the newest snapshot for that id, read the field you need, and write it back with `director_agents` `action: 'update'`. The same applies to memory writes (`history/` under the memory directory).

## Reset or remove

- Reset the company: stop the harness, move `$DSH_HOME/director` aside, restart. A fresh default company (limit 2, seeded roster) is created.
- Remove the plugin: `plugin_manager({ action: 'remove_bundle', target: 'sutra-orchestra' })`. The state directory is not deleted, so a later reinstall resumes the same company.
- An installed bundle that fails to load can be disabled with `plugin_manager({ action: 'set_plugin', target: 'sutra-orchestra', enabled: false })`.

## Tests

```
cd /path/to/dsh-director
node --check index.js && node --check client.js && node --check lib/core.js && node --check lib/prompt.js && node --check scripts/guard.mjs
node --test test/core.test.js test/plugin.test.js test/client.test.js test/kanban.test.js test/improve.test.js
node --test test/guard.test.js
```

Pass the files explicitly; `node --test test/` fails on Node 24 with `Cannot find module .../test`.

The guard test spawns `scripts/guard.mjs` against a temporary state home and compares the directory before and after, so it also proves the script writes nothing.

The tests never touch `$DSH_HOME/director`: each harness test builds its own temporary home and removes it afterwards.
