# Director configuration

All values live in `$DSH_HOME/director/company.json` and are changed either through the Director settings page, the `director_config` tool, or `POST /director/api/config`. Changes persist immediately; the pool reads `maxWorkers` at the moment of every spawn, so an update applies to the next assignment without a restart.

## Company settings

| Key | Default | Meaning |
| --- | --- | --- |
| `maxWorkers` | `2` | Global active worker limit, integer 1–64. The CEO is not counted. Lowering it never kills running work; new spawns queue until the active count drops below it. |
| `enforceGlobalSpawn` | `true` | Denies raw spawn tools so the pool cannot be bypassed. Only `director_spawn` starts workers. |
| `subagentProvider` | `"spawn"` | Subagent provider used by `ctx.subagents.startActivation`. |
| `ceoEnabled` | `true` | Injects the CEO operating contract into each session root. |
| `ceoModel` | `null` | Model for the CEO section's delegation defaults; `null` inherits the session route. |
| `defaultModel` | `null` | Fallback model when an agent has no model configured. |
| `queuePolicy` | `"priority-fifo"` | Queue order: priority first, then creation time. |
| `taskTimeoutMs` | `1800000` | Worker timeout budget used by the CEO when it decides a task is stuck. |
| `staleAfterMs` | `300000` | A worker whose heartbeat is older than this is reported as stale. |
| `mergePolicy` | `"manual"` | `auto` lets the session CEO merge on green; `manual` also lets the CEO merge, but only after the owner confirms; `never` denies every merge. A worker session is refused in all three. |
| `allowDirectPush` | `false` | When false, `git push … main`/`master` is denied. Enable only for an authorised emergency. |
| `freeOnly` | `true` | When true, `director_spawn` rejects an *explicit* model whose provider is not in `allowedProviders`. It never affects an inherited session route, which is the default. |
| `workerModelPolicy` | `"ask"` | How the CEO picks a worker's route: `ask` (the CEO asks once per session; inheritance until an answer names a model), `inherit` (always the session route), `explicit` (always `workerModel`, falling back to inheritance while it is empty). The tool does not prompt on its own — the asking is part of the CEO prompt. |
| `workerModel` | `{ "provider": "", "model": "" }` | Route used when the policy is `explicit` or the owner names one model. Empty strings mean "inherit". |
| `allowedProviders` | `[]` | Provider allow-list for free-only mode. Empty means "no provider explicitly allowed" for pinned models; the session route is still usable when the agent has no model. |
| `sessionIsolation` | `true` | Keeps session memory and task lists scoped to their session. |
| `memoryRetentionDays` | `90` | Advisory retention for memory cleanup; Director does not delete memory automatically. |

### Kanban and self-improvement

```json
{
  "kanban": { "enabled": true, "boardTitle": "Director", "syncComments": true, "cacheMs": 60000 },
  "selfImprove": {
    "enabled": true,
    "autoApplyLessons": true,
    "autoApplyAgentMemory": true,
    "maxWorkerCeiling": 8,
    "maxOpen": 20,
    "reviewStaleMs": 86400000,
    "reviewEveryReports": 5
  }
}
```

- `kanban.enabled` mirrors every task start and status change onto the installed `@alpacachen/dsh-kanban` board through the `kanban_*` tools. Director never writes the kanban plugin's storage. `syncComments` posts the worker report as a card comment when a task reaches Review or Done.
- `selfImprove.maxWorkerCeiling` is the largest limit a self-improvement may propose. Raising the real limit above it stays an owner action.
- `autoApplyLessons` applies evidence-backed lessons to company memory immediately; `autoApplyAgentMemory` applies agent-memory-only changes. Anything touching a soul, instructions or policy remains a proposal.
- `maxOpen` caps open proposals; `reviewStaleMs` is the age at which a task in `REVIEW_REQUIRED` counts as a stalled review.

### Policy objects

```json
{
  "github":   { "enabled": false, "remote": "origin", "baseBranch": "main", "push": true, "openPr": true },
  "reviewer": { "enabled": true, "command": "pr-check", "required": true, "blockOnFindings": true },
  "notifications": { "progress": true },
  "approvals": { "merge": false, "push": false, "deploy": true, "destructive": true, "credentials": true }
}
```

`github` and `reviewer` are policy consumed by the CEO prompt and the task contract: Director does not call the GitHub API or `pr-check` itself. `reviewer.command` is the exact command the CEO should run (`pr-check <n>` report, `pr-check <n> --comment` to post). `approvals` records which classes of action require the owner; `true` means "ask first".

## Agents

Each file in `$DSH_HOME/director/agents/<id>.json`:

```json
{
  "id": "coder",
  "name": "Senior Software Engineer",
  "role": "Implementation",
  "department": "Engineering",
  "description": "…",
  "enabled": true,
  "system": false,
  "model": { "provider": "", "model": "", "reasoningEffort": "" },
  "tools": ["bash", "edit", "write", "read", "grep", "glob"],
  "permissions": { "repositoryRead": true, "fileWrite": true, "terminal": true, "gitCommit": true, "gitPush": false, "github": false, "merge": false, "deploy": false },
  "identity": "…",
  "soul": "…",
  "instructions": "…",
  "toolsNote": "…",
  "memory": "…",
  "revision": 1,
  "history": ["history/…json"]
}
```

- `ceo` is `system: true`: it cannot be deleted or disabled, and its edit path is the normal `director_agents` update.
- `model.provider` and `model.model` are passed through to the spawn call. Leaving them empty inherits the session route.
- `permissions` is descriptive policy for the CEO and the prompt; it is not an OS-level sandbox. Real enforcement exists only for the two tool guards described below.
- Every update increments `revision` and writes the previous object into `history/`, so a bad edit can be compared and restored by hand.
- Deleting an agent removes it from the roster. Its tasks, reports and history remain; `events.jsonl` keeps the `agent/deleted` record.

## Memory

Scopes and files:

| Scope | File | Intended content |
| --- | --- | --- |
| `company` | `memory/company.md` | Standing organisation rules and lessons. |
| `ceo` | `memory/ceo.md` | Long-term executive decisions and orchestration knowledge. |
| `project` | `memory/projects/<projectId>.md` | Technical context shared by workers on one project. |
| `agent` | `memory/agents/<agentId>.md` | Knowledge that belongs to one specialist. |
| `session` | `memory/sessions/<sessionId>.md` | Context for one session, seeded at `agent/created`. |

Writes are versioned under `history/`. The worker prompt includes company, project and the agent's own memory — not other agents' memory, and not another session's memory. Nothing in Director writes secrets on its own; the CEO is instructed not to store credentials, and the prompt builder does not copy conversation text into memory.

## Worker pool semantics

- `acquire({ agentId, sessionId, taskId })` succeeds only when active slots are below `maxWorkers` and the agent is not already running a task. Otherwise it returns `worker-limit-reached` or `duplicate-assignment`.
- `release(workerId)` frees the slot, records the outcome, and triggers the automatic pump.
- A child session id is attached to its reservation so `subagent/end` can find and release the right slot.
- A reservation with no heartbeat for `staleAfterMs` is reported by `staleWorkers()`; it is not silently reused.
- The CEO calls `director_pump` after raising the limit or after reviewing a report.

## Guards

Two guards are registered on the plugin scope:

1. **Spawn guard** — code `DIRECTOR_WORKER_POOL`. Denies `subagent`, `subagent_fork`, `workflow`, `summon_expert`, `summon_experts`, `spawn_teammate`, `agent_teams_create`, `agent_teams_add_member`, `team_task_create` while `enforceGlobalSpawn` is true.
2. **Merge authority guard** — code `DIRECTOR_MERGE_AUTHORITY`. A merge command is allowed only from the session root, where `subagents.rootOf(agent) === agent`. A specialist's attempt is refused before dispatch, whatever the merge policy says.
3. **Shell policy guard** — codes `DIRECTOR_MERGE_POLICY` and `DIRECTOR_PROTECTED_BRANCH`. Inspects the `command` argument of `bash`, `shell`, `terminal` and `run_terminal_cmd`. A merge command is denied under `mergePolicy: "manual"` and `"never"`; a push at the default branch is denied unless `allowDirectPush` is true.

A denial is returned to the model as the tool result; nothing is executed.

## HTTP API

The client page and scripts use these endpoints. They are served by the host plugin and require the same session as the web UI.

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/director/api/state` | — | `{ stats, agents, tasks, events }` |
| `POST` | `/director/api/config` | `{ patch: { … } }` | `{ config }`, `400` on an invalid value |
| `POST` | `/director/api/agents` | `{ action, … }` | created or updated agent |
| `POST` | `/director/api/memory` | `{ scope, id?, content }` | written memory entry |
| `POST` | `/director/api/tasks` | `{ action, … }` | created or updated task |
| `POST` | `/director/api/kanban` | `{ action: 'sync', limit? }` | `{ synced, attempted }` |
| `POST` | `/director/api/improve` | `{ action: list\|review\|apply\|reject\|revert, id?, reason? }` | the improvement record |

## Bundle-level overrides

`apply(ctx, config)` accepts overrides for keys already present in the default config, for example a profile layer pinned with `enforceGlobalSpawn: false`. Unknown keys and `home` are ignored. An invalid pinned value is caught so a bad profile value cannot stop the plugin from loading.

## Kanban projection

The mapping is fixed:

| Director status | Kanban column |
| --- | --- |
| `PENDING`, `QUEUED`, `BLOCKED` | Todo |
| `ASSIGNED`, `RUNNING` | In Progress |
| `REVIEW_REQUIRED` | Review |
| `COMPLETED` | Done |
| `CANCELLED` | Cancelled |

Columns are matched by title (case-insensitive) and created on first use. The card id is stored on the task as `kanbanCardId`, so a task is never duplicated. A failed board call is recorded as `kanban/failed` in `events.jsonl` and does not change the task; `director_kanban { action: 'sync' }` retries.

The installed kanban tools answer with rendered text (`· [c1] Todo (0)`, `- [k5] Title`), so `lib/kanban.js` parses those ids. If a kanban release changes the rendering, update `parseBoard`, `cardIdOf` and `columnIdOf` there; the rest of the integration does not care.

## Self-improvement

Proposals live in `improvements/<id>.json`:

```json
{
  "id": "imp_1a2b3c4d",
  "kind": "lesson",
  "title": "Failure lesson from \"Fix login\"",
  "rationale": "A failed assignment is evidence…",
  "evidence": { "taskId": "task_x" },
  "patch": { "scope": "company", "text": "…" },
  "status": "applied",
  "before": {},
  "after": {}
}
```

Kinds and what they may change:

| Kind | Patch shape | Allowed |
| --- | --- | --- |
| `lesson` | `{ scope, id?, text }` | company, CEO, project or agent memory append |
| `agent` | `{ agentId, soul?, identity?, instructions?, memory?, toolsNote?, model? }` | any listed field of one agent |
| `config` | `{ patch: { maxWorkers?, taskTimeoutMs?, staleAfterMs?, queuePolicy?, memoryRetentionDays?, notifications?, kanban?, selfImprove? } }` | the listed keys, `maxWorkers` bounded by `selfImprove.maxWorkerCeiling` |

Forbidden for every self-improvement: `enforceGlobalSpawn`, `mergePolicy`, `allowDirectPush`, `freeOnly`, `subagentProvider`, `approvals`, `github`, `reviewer`, `sessionIsolation`, deleting the CEO, and any agent field outside the list above. Those are owner decisions enforced in code, not in the prompt.

`review` creates at most one open proposal per subject key and never exceeds `maxOpen`. Applied changes store `before`, so `revert` restores the previous soul, instructions or setting; reverting a lesson appends a retraction note because memory is append-only by design.
