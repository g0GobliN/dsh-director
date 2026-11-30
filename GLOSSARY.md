# Glossary

The vocabulary this project runs on. Terms are deliberately narrow: if two words could mean
the same thing here, one of them is wrong.

**Card**
The unit of work the company tracks. A card owns a status, a plan, the evidence produced while
it ran, and one report per stage. On the kanban board the card is what a human sees; on disk it
is a task record.

**Plan**
The ordered stages a card must pass, written when the card is created. The card's plan is the
source of truth for what happens next. A card with no plan cannot leave Todo.

**Stage**
One step of a plan, executed by one worker: `implement`, `verify`, `repair`, `review`, `merge`,
or a stage the plan defines. A stage names the role that runs it and the gate it must satisfy.

**Gate**
A check a stage must run and record before the card may advance past it — a test command, a
review command, a merge check. Declaring a gate does not satisfy it; running it does.

**Evidence**
The record that a gate actually ran: the command, its exit code, the workspace it ran in, the
worker that ran it, and when. A report that says "tests pass" is not evidence. Evidence is
what lets a later reader audit the claim instead of trusting it.

**Transition request**
A request from a model or a worker to move a card to another status or stage. The executor
validates a request against the plan, the evidence and the worker's claim, then records it or
refuses it with the reason written on the card. A model never moves a card by writing its own
status.

**Executor**
The code that turns a plan into work: it picks the next stage, refuses illegal transitions,
requires gate evidence, and records each result. It executes the plan; it does not invent one.

**Claim**
Ownership of a card by one live worker, held as a lease. A claim is dropped only by the actor
holding it, or reclaimed after it expires. Two workers may never hold the same card.

**Invariant**
A condition the code refuses to violate no matter what a plan or a model asks: the worker cap,
one worker per card, no Done without the current plan's gate evidence, a board that cannot
contradict the record, and no merge without a PASS verdict on the exact head commit.

**Skill**
The written doctrine an agent reads — how to break work into cards, when a report is believable,
what to do with a finding. The skill carries judgement; it is never the enforcement.
