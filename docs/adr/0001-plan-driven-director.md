# 0001 — Skill carries judgement, plugin carries invariants, plans drive execution

Status: accepted (2026-11-30)

## Context

The plugin grew a flow engine that sequences `implement → verify → repair → review` on its own.
That fixed the immediate problem — a card no longer stalls waiting for the operator — but it
moved judgement into code: every rule about when a report is believable, when a stage may be
skipped, or when a card needs splitting became a release.

At the same time the code must keep holding a small number of conditions that cannot be left to
a model's memory: the worker cap, one live worker per card, a board that does not contradict the
record, and a merge that cannot happen without a PASS on the exact head commit.

## Decision

1. **The skill is the doctrine, the code is the invariant.** `skills/director/SKILL.md` ships
   inside the package, versioned with the code, and the plugin injects a pointer to it at session
   start. The skill tells the model how to plan, dispatch, judge a report and handle a finding.
   The plugin enforces the invariants and nothing else.
2. **A card carries a plan.** The plan is written when the card is created — a default template
   (`implement → verify → repair → review → merge`) unless the model supplies a custom one — and
   the card's current plan is the source of truth for what happens next.
3. **Plans are freely editable, and every revision is recorded.** A model may add stages, change a
   gate, or drop one, because findings change the shape of work. The history keeps every revision,
   so a dropped gate is a visible decision rather than a silent absence.
4. **The executor validates transitions; the model only requests them.** No model writes a status
   that claims success. It requests a transition; the executor checks the plan, the evidence and
   the worker's claim, then records the result or refuses with the reason on the card.
5. **Done requires evidence from the current plan's gate.** A card reaches Done only when every
   gate its current plan declares has an evidence record — command, exit code, workspace, worker,
   time, and the stage round it ran in, so a superseded round cannot close the card. A report that
   asserts success is not evidence.

## Consequences

- New stages and new gate policies no longer need a plugin release; they need a skill edit or a
  plan written on the card.
- The invariant set is small enough to test exhaustively, and each invariant maps to a refusal
  that is recorded rather than a silent pass.
- A plan that is edited badly produces bad work — the record shows it, and the fix is a plan
  revision, not a code change.
- Evidence is both a claim and a measurement. A worker's `EVIDENCE:` block is the claim,
  auditable through its session; when a plan stage declares `verify` commands the executor runs
  those commands itself through the host shell and records the real exit code and output digest.
  A measured record is what advances the stage, and a claim that disagrees with it holds the
  card. The default plan measures its work stages (`npm test`); a stage that declares nothing
  holds rather than advancing on its own sentence, unless the card was started with
  `measure: "claimed"` — claim-only handling is an explicit choice, never the default.
- The flow engine is not deleted: it becomes the executor of the default plan template, so the
  behaviour already covered by tests stays covered.

## Alternatives considered

- **Skill only, no plugin.** Maximum autonomy and the smallest codebase, but nothing stops a
  second spawn or a board that lies; the failures this repository was built to prevent return.
- **Plugin only.** Predictable, but every judgement becomes a release, and the model cannot adapt
  a pipeline to the work in front of it.
- **Immutable plans.** More auditable, slower when a finding genuinely changes the shape of a card,
  and it pushes the same edits into a CEO amendment path that is itself code.
