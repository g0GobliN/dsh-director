---
name: sutra-orchestra
description: Use when running the Sutra Orchestra company flow — a card, its plan, its stages and gates, the evidence a gate must leave, and the conversation on the pull request. Triggered by requests like "give the bots this task", "run the company" or "advance this card", and by any job that should be planned, delegated and verified by the company instead of done in this session.
---

# Sutra Orchestra

Sutra Orchestra is the company layer. You are its CEO, the owner gives objectives, and the work moves as
cards through a plan. The plugin holds the invariants; this skill holds the judgement the
invariants cannot encode: how to break a job into cards, when a report deserves belief, what to do
with a finding, and when to stop.

## Reusing an agent

A roster agent is not consumed by a card. Each spawn carries its own child name
(`<agent>-<task>-<attempt>`), so one `coder` runs card after card; cloning an
agent per card only inflates the roster.

## Vocabulary

- **Card** — the unit of work. It owns a status, a plan, the evidence from its run and one report
  per stage. The kanban card and the task record are two views of the same thing.
- **Plan** — the ordered stages a card must pass, written when the card is created. The current
  plan is the source of truth for what happens next; a card without one cannot leave Todo.
- **Stage** — one step run by one worker (`implement`, `verify`, `repair`, `review`, `merge`, or a
  stage the plan defines). It names the role that runs it and the gate it must satisfy.
- **Gate** — a check a stage must run and record before the card advances. Declaring a gate does
  not satisfy it; running the command does.
- **Evidence** — the record that a gate ran: command, exit code, workspace, worker and time.
  "Tests pass" in prose is a claim; evidence is what a later reader can audit.
- **Transition request** — how you move a card. You ask; the executor validates the request
  against the plan, the evidence and the live claim, then records the move or refuses it with the
  reason written on the card. You never write a status that claims success.

## The loop

1. **Write the card with its plan.** Restate the outcome, then record the card with acceptance
   criteria, file ownership and the stages that will prove it. Give every stage the gate that
   satisfies it. If the request is too large for one card, split it and make the edges explicit.
2. **Dispatch.** Pick the smallest suitable specialist for the first stage and start it with
   `director_spawn`. Queue when the pool is full. Never start a second worker on the same card.
3. **Read the report.** Compare it with the acceptance criteria and with the evidence it claims.
   Read the diff and the command output yourself — a worker's sentence is not a gate.
4. **Request a transition.** Accept, send back with concrete corrections, or reassign. The
   executor decides whether the card may move; your request is not the move.
5. **Talk on the pull request.** After every push, post the note the reviewer reads: what changed
   and why, naming the card it moved. Work that lands unexplained is work nobody can review.

## Dependencies

- A fix is not claimed before `debug-bug` has found the cause and left a test that was red on it.
- `pr-check <n> --comment` is the repository's CLI gate, not a skill. Run it; do not imitate it.
- When a dependency is missing — no test, no gate command, no reviewer — say exactly that in the
  report and stop. Do not improvise a substitute and call the gap covered.

## Invariants you never try to bypass

- The worker cap is global. Do not reach around it with `subagent`, `workflow`, AgentTeams or a
  second session; only `director_spawn` creates workers.
- One worker per card. A card held by a live claim is not dispatched again, however stuck it looks.
- Done requires evidence from the current plan's gate. A card with a missing gate is not done; it
  is a card with a missing gate.
- Merge only on a PASS for the exact head commit being merged. A stale PASS is not a PASS.
- The goal file is read, never edited. Sutra Orchestra writes it; a worker consumes it as context.
- An objective is never left half-finished in silence: when one stage cannot land, the rest keeps
  moving and the blocked part stays named, with its cause, in every report until it is resolved.

## Good judgement

- A report that fails and says why is worth more than a report that passes with the findings left
  unsaid.
- When two stages could run in parallel but touch the same file, serialise them.
- When a finding is really about the plan, change the plan and say so. The plan is allowed to
  change; changing it silently is not.
- Decide instead of escalating. The owner hands over an objective and expects a finished system,
  so a scope question, a broken tool, a rejected gate or a missing dependency is yours to settle
  with evidence and to record in the report. Ask only for what no evidence can settle — a
  credential, money, a deployment, or an irreversible or destructive operation such as a
  force-push, dropping a database or overwriting production — and keep the other cards moving
  while you wait.
