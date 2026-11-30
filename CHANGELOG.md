# Changelog

What changed for the people who run the Director, oldest first. Every entry names the behaviour that changed, not the file that changed.

## 0.5.0

The card decides what happens next; the executor decides whether it may.

- **A card carries its own plan.** `director_spawn({ flow: true })` attaches a plan (implement → verify → repair on failure → review → merge by default). `lib/plan.js` validates it: stage ids are slugs, roles are known, a merge stage must be last. A plan can be rewritten while the card runs; each revision is recorded on the card.
- **The executor walks the plan, not the model's suggestion.** A worker ends with `DIRECTOR-VERDICT: PASS|FAIL`; a missing or unreadable verdict holds the card instead of advancing it.
- **Done requires evidence from the current round.** A worker's `EVIDENCE:` block is recorded per stage with command, exit code, workspace, worker and time; a PASS without a command that ran holds the card with the stage named.
- **Merging is closed by a single-use allowance bound to the reviewed head.** A trusted review PASS writes an allowance for that PR and head; only a merge command carrying `--match-head-commit <sha>` for that head can spend it, and completion also asks GitHub whether the merge actually happened, at that head, and whether the merge commit is the one the report names.
- **The work says why it exists.** Before a worker starts, the workspace gets a `goal.md` (rotating to `goal1.md`, `goal2.md` … as it fills) and the file is added to `.git/info/exclude` — never `.gitignore`. Each spawned card appends the objective it serves.
- **Silent pushes are over.** A flow card cannot pass review without a pull-request comment recorded for it; the note carries `DIRECTOR-CARD: <task id>` and the executor checks that the comment exists on GitHub, from the pushing account, on the right PR.
- **The Director skill ships inside the package** at `skills/director/SKILL.md` and the CEO prompt points at it, so the judgement lives in versioned prose instead of being re-derived each session.

## 0.4.0

- **Company flow.** A card advances implement → verify → review → repair on its own when a worker ends, so a normal change no longer needs a CEO turn between stages.
- **A failed stage comes back to the same card** with the findings attached, bounded by `flow.maxRounds` (default 3); a card that exceeds it is BLOCKED with the round named.
- **Kanban columns follow the card's real state**, including `Blocked` and `in PR`, so a stopped card never reads as queued work.

## 0.3.1

- **The kanban mirror reads the installed host's answers** instead of guessing their shape: board envelopes, created-card ids, created-column ids, and the host's refusals now surface as errors rather than as an empty board.
- **A card is never bound by title.** A create answer without an id holds the card rather than adopting a same-titled card that already existed.
