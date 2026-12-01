# Changelog

What changed for the people who run Sutra Orchestra, oldest first. Every entry names the behaviour that changed, not the file that changed.

## Unreleased

### Changed

- The product is named **Sutra Orchestra**. User-facing text, the skill id and the
  bundled board package carry the new name. The DSH package id, the `director_*`
  tools and the `~/.dsh/director` state directory keep their current names until the
  repository rename, as recorded in `docs/sutra-orchestra-rename.md`.

## 0.5.0

The card decides what happens next; the executor decides whether it may.

- **A card carries its own plan.** `director_spawn({ flow: true })` attaches a plan (implement → verify → repair on failure → review → merge by default), and a plan can be rewritten while the card runs with every revision kept on the card. The executor validates a plan before it runs one: stage ids are slugs, roles are known, a merge stage must be last. (#19, #20)
- **The executor walks the plan, not the model's suggestion.** A worker ends with `DIRECTOR-VERDICT: PASS|FAIL`; the executor validates the requested transition, and a missing or unreadable verdict holds the card instead of advancing it. (#20, #21)
- **Done requires evidence from the current round.** A worker's `EVIDENCE:` block is recorded per stage with command, exit code, workspace, worker and time; a PASS without a command that ran holds the card with the stage named (#22). The executor records what the worker reports; it does not run the gate commands itself yet (#34).
- **Merging is closed by a single-use allowance bound to the reviewed head.** A trusted review PASS writes an allowance for that PR and head; only a merge command carrying `--match-head-commit <sha>` for that head can spend it, and completion also asks GitHub whether the merge actually happened, at that head, and whether the merge commit is the one the report names. (#24)
- **The work says why it exists.** Before a worker starts, the workspace gets a `goal.md` (rotating to `goal1.md`, `goal2.md` … as it fills) and the file is added to `.git/info/exclude` — never `.gitignore`. Each spawned card appends the objective it serves. (#25)
- **Silent pushes are over.** A flow card cannot pass review without a pull-request comment recorded for it; the note carries `DIRECTOR-CARD: <task id>` and the executor checks that the comment exists on GitHub, from the pushing account, on the right PR. (#26)
- **The Director skill ships inside the package** at `skills/director/SKILL.md`, is registered for discovery, and the CEO prompt points at it, so the judgement lives in versioned prose instead of being re-derived each session. (#23, #30)
- **Every tool reply is lossless JSON.** A reply that would have carried `undefined` now answers `null` or omits the value, so the host accepts the call instead of refusing it after the write already landed. (#7)
- **The kanban mirror retries only a transient fault.** A failed create surfaces as an error and a recovered blocker clears itself, instead of a retry storm or a silently empty board. (#12)
- **The chain is rehearsed end to end.** An independent suite drives implement → verify → review → merge → Done, proves the merge against GitHub, honours the pull-request comment, repairs a FAIL and checks the goal file, so a regression in any link fails the build. (#39)

## 0.4.0

- **Company flow.** A card advances implement → verify → review → repair on its own when a worker ends, so a normal change no longer needs a CEO turn between stages.
- **A failed stage comes back to the same card** with the findings attached, bounded by `flow.maxRounds` (default 3); a card that exceeds it is BLOCKED with the round named.
- **Kanban columns follow the card's real state**, including `Blocked` and `in PR`, so a stopped card never reads as queued work.

## 0.3.1

- **The kanban mirror reads the installed host's answers** instead of guessing their shape: board envelopes, created-card ids, created-column ids, and the host's refusals now surface as errors rather than as an empty board.
- **A card is never bound by title.** A create answer without an id holds the card rather than adopting a same-titled card that already existed.
