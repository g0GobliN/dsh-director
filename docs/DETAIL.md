# Director

Director is a CEO-led company layer for DeepSeek Harness. It does not add another chat persona; it adds the machinery a company needs: one worker pool with a real limit, a roster of specialists with editable souls, a task board with dependencies and reports, scoped memory, a merge and default-branch policy enforced at the tool boundary, and a settings page that reads live state.

## How a session works

The session root is the CEO. When a session is created, Director records it, keeps its CEO agent, and seeds its session memory. A system-prompt section gives the CEO its operating contract: inspect, plan, decompose, select, delegate, verify, report.

The CEO delegates through `director_spawn`. The call asks the pool first. Below the limit it starts a subagent through the harness activation API; at the limit it queues the task and says so. Every completion arrives at the reason `subagent/end`, which stores the worker's final report, moves the task to `REVIEW_REQUIRED`, releases the slot, and starts the next queued task. A report never completes a task by itself: the CEO accepts it.

## What the owner controls

- **Worker limit** — 1 to 64, default 2, changed live. Lowering it stops new starts without killing running work; raising it lets the queue drain.
- **Roster** — nine seeded specialists, any number of custom ones. Identity, soul, instructions, tools note, model and per-agent memory are editable, versioned and restorable. The CEO cannot be deleted or disabled.
- **Policy** — merge mode, direct-push permission, free-only provider allow-list, GitHub and reviewer settings, approvals, timeouts and stale detection.
- **Memory** — company, CEO, project, agent and session scopes, each a file with history.

## Kanban and self-improvement

The workspace kanban board is the human-facing workflow: each task is mirrored as a card and moved through Todo → In Progress → Review → Done as the task moves, with the worker report posted as a comment. Director keeps its own task board authoritative, so a board outage is logged and retried rather than stalling work.

The company also reviews itself. Failed tasks, a saturated queue and stalled reviews become proposals in the Improve tab: lessons apply automatically to company memory, while changes to a specialist or to settings wait for a decision, keep their previous values, and can be reverted. Guards, merge policy, approvals and the worker ceiling are out of reach by design.

## Boundaries

Director owns policy, state and prompts. It does not call the GitHub API, poll CI, or run the reviewer; the CEO does that with repository tools and the existing `pr-check` gate. Merge and protected-branch rules are enforced for shell commands, not for every possible path a model could take. Parallel file ownership is expressed on tasks, not locked with worktrees.
