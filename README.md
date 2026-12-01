# Sutra Orchestra

A CEO-led autonomous engineering company for DeepSeek Harness.

> The product is **Sutra Orchestra**. The DSH package id is still `dsh-director`
> until the repository rename lands; `director_*` tools and `~/.dsh/director`
> state keep their names for compatibility. See `docs/sutra-orchestra-rename.md`.

You bring the objective. The session root acts as the CEO: it inspects the
repository, plans the work, selects specialists, delegates through one enforced
worker pool, evaluates their reports, runs the quality gates, mirrors everything
onto the workspace kanban board, learns from its own failures and reports back.

This is a real DSH plugin bundle, not a prompt pack. The worker limit, the
roster, the souls, the models, the memory scopes and the policy all live in
persisted state that the settings page and the `director_*` tools write through.

## Requirements

- DeepSeek Harness with a profile that can install local bundles
  (`plugin_manager` available).
- Node.js 22 or newer for the test suite.
- Optional: the kanban plugin (`@alpacachen/dsh-kanban`) for the workflow
  projection. Director degrades honestly when it is absent.

## Install

```bash
git clone https://github.com/g0GobliN/dsh-director.git
```

Then, from a DeepSeek Harness session:

```ts
plugin_manager({ action: 'install_bundle', target: '<absolute path to the dsh-director checkout>' })
```

Restart the app so the host half loads. The Company Control Center appears as
**Settings → Director**; reload the page if the section is missing.

## Skill discovery

The package ships one skill at `skills/director/SKILL.md`. Installing the bundle
links the package but does not register the skill: the host's `skill-filesystem`
service reads project roots, the user roots under `$DSH_HOME`, and the
directories listed in `customSkillDirs`. A package directory is never scanned
implicitly, so the skill stays invisible to the catalog until its directory is
listed in the profile patch:

```yaml
- id: skill-filesystem
  name: '@deepseek-ai/dsh-skill-filesystem'
  config:
    customSkillDirs:
      - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('dsh-director')), 'skills')
```

Add that one item to the `customSkillDirs` list of every existing
`skill-filesystem` row — a profile usually has one row per agent preset — and
keep the entries already in those lists. Do not add a second
`skill-filesystem` row: a duplicate service definition will not load. Then
restart the host. The expression resolves the linked package from the profile,
so it follows the checkout instead of naming this machine.

Two things make the skill available, and they are not redundant:

- the CEO prompt carries one pointer line, `Director skill:
  skills/director/SKILL.md — read it before running a card`, so a session can
  open the file even when the catalog does not list it;
- the `customSkillDirs` entry is what puts `director` in the skill catalog, which
  is what lets `skill`-style discovery find it by name in any session.

After installing on another machine, repeat the registration there: link the
package in that profile, add its `skills` directory to every `customSkillDirs`
list in the profile patch, and restart. [docs/skill-install.md](docs/skill-install.md)
has the copy-ready block and the verification command.

## Quick start

1. Open a session in the repository you want to work on.
2. Describe the objective: *"Improve authentication in this repository."*
3. The session root is now the CEO. It plans, calls `director_spawn` for
   specialists, keeps the queue inside the configured limit, and reports what it
   verified.
4. Watch or steer it in **Settings → Director**: worker slots, roster, souls,
   task board, kanban sync, improvement proposals, memory and policy.

You never manage an individual worker. You set the limit, the policy and the
roster; the CEO runs the company.

## What is real

| Capability | How it works |
| --- | --- |
| CEO per session | `agent/created` records the session; a system-prompt section renders the CEO contract only for the session root |
| Enforced worker limit | one pool in `lib/core.js`; a global tool guard denies `subagent`, `subagent_fork`, `workflow`, `summon_expert(s)`, AgentTeams creation, so no other spawn path can bypass it |
| Delegation | the pool calls `ctx.subagents.startActivation` directly, so Director itself never depends on the tools it denies |
| Task board | persisted tasks with dependencies, statuses, reports and blockers |
| Kanban workflow | every task mirrored onto the installed kanban board as a card and moved through Todo → In Progress → Review → Done |
| Self-improvement | evidence-driven proposals in `improvements/`, automatic for lessons, gated for anything that changes a specialist or policy, revertible |
| Control Center | a Settings section talking to `/director/api`, every control persisted |
| Recovery | interrupted tasks return to the queue on startup; slots are released on worker end and stale workers are detectable |

## Worker pool

The default is **2** active workers, configurable from 1 to 64 in Settings or
with `director_config`. The CEO is not a worker and is never counted.

- A third concurrent spawn is queued, not silently dropped.
- Lowering the limit does not kill running workers: no new worker starts until
  the active count is below the limit.
- Raising the limit takes effect immediately; queued work starts on
  `director_pump` or the next CEO turn.
- Duplicate assignment of the same agent to the same task is refused.
- A roster agent is reusable: each spawn gets its own child name
  (`coder-<task>-<attempt>`), so a finished agent takes the next card without
  being cloned. If the host already holds that name, the spawn retries once
  with a random suffix instead of failing the card.
- A crashed or stalled worker is detected by heartbeat age and releases its slot.

## Tools

| Tool | Purpose |
| --- | --- |
| `director_status` | company, pool, queue, workers and recent activity |
| `director_spawn` | assign a task to a specialist and start it, respecting the limit; optional `provider`/`model` name that worker's route |
| `director_pump` | start the highest-priority queued task in a free slot |
| `director_task` | create, update, list or inspect tasks |
| `director_agents` | list, create, clone, edit, enable or delete specialists |
| `director_config` | read or change company settings |
| `director_memory` | read or write memory scopes |
| `director_kanban` | read the board, ensure columns, re-mirror tasks |
| `director_improve` | list, propose, apply, reject, revert or review improvements |

## Company Control Center

**Settings → Director** has seven tabs:

- **Overview** — active workers and slots, queue, task counts, session and project.
- **Workforce** — the roster with roles, departments, models, souls, instructions and enable/disable/delete.
- **Task board** — every task, its assignee, status, report and blocker.
- **Kanban** — board linkage and a sync action.
- **Improve** — proposals with apply, reject and revert.
- **Memory** — company, CEO, project, agent and session scopes, editable.
- **Settings** — worker limit, merge policy, queue policy, spawn enforcement, free-only mode, allowed providers.

## HTTP surface

The page uses the same-origin route group `/director/api`:

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| `GET` | `/director/api/state` | — | stats, agents, tasks, memory index, config, events, kanban summary, improvements |
| `POST` | `/director/api/config` | `{ patch }` | updated config |
| `POST` | `/director/api/agents` | `{ action, id?, agent?, patch? }` | created, updated, cloned, enabled or deleted agent |
| `POST` | `/director/api/memory` | `{ action, scope, id?, content? }` | memory body |
| `POST` | `/director/api/tasks` | `{ action, id?, … }` | created or updated task |
| `POST` | `/director/api/kanban` | `{ action: 'sync', limit? }` | `{ synced, attempted }` |
| `POST` | `/director/api/improve` | `{ action, id?, reason? }` | the improvement record |

## State

Everything persists under `$DSH_HOME/director` (usually `~/.dsh/director`):

```
company.json            config, worker pool, queue position
agents/<id>.json        identity, role, soul, instructions, memory, model
agents/<id>/history/    snapshots written on every edit
tasks/<id>.json         one task per file
memory/company.md       company standards and lessons
memory/ceo.md           the CEO's own memory
memory/projects/<id>.md shared project knowledge
memory/agents/<id>.md   per-specialist memory
memory/sessions/<id>.md session memory
sessions/<id>.json      which session had which CEO
events.jsonl            append-only audit trail
history/                snapshots
improvements/<id>.json  self-improvement proposals and applied changes
```

## Configuration

The defaults live in `DEFAULT_CONFIG` in `lib/core.js` and every key is
documented in [docs/CONFIGURATION.md](docs/CONFIGURATION.md): worker limit, queue
policy, merge policy, free-only mode, allowed providers, reviewer command,
approvals, timeouts, kanban and self-improvement bounds.

Bundles may pin overrides in their own config; Director applies only keys it
already knows, and an invalid pinned value is ignored instead of preventing the
plugin from loading.

## Safety

- The company cannot disable its own guards, change the merge policy, touch
  approvals, or raise the worker limit beyond `selfImprove.maxWorkerCeiling`.
- A push to a default branch is denied unless `allowDirectPush` is set.
- A merge command is refused for every worker session: only the session CEO
  may merge, and only when `mergePolicy` is `auto` (and never under `never`).
- Workers inherit the session's provider, model and reasoning effort unless the
  owner names a model for that worker. Nothing is silently downgraded to a free
  route.
- Deleting an agent never deletes its history; the CEO is protected.
- Memory is scoped, and workers only read the scopes their assignment includes.

## Tests

```bash
npm test
```

The suite runs 54 tests over the engine, the host plugin, the client bundle, the
kanban projection and the improvement ledger, with no external services: the
harness context, the kanban tools and the browser module loader are simulated.

## Limitations

- Director does not call the GitHub API, poll CI, or invoke the reviewer itself;
  the CEO runs `git`, `gh` and the configured review command as tools.
- No worktree isolation: tasks that touch the same files must be ordered.
- The kanban tools answer with rendered text, so the projection parses ids from
  that rendering. A kanban release that changes it needs `lib/kanban.js` updated.
- The settings page render is covered by a simulated React harness, not by a
  browser test.
- The company improves its memory, its specialists and its own bounded settings.
  It does not rewrite the plugin's source code.

## License

MIT — see [LICENSE](LICENSE).
