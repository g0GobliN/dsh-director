/**
 * Evidence: the machine-readable record of a command that actually ran.
 *
 * A worker's `DIRECTOR-VERDICT: PASS` is a claim; an evidence bullet is the part
 * the executor can check. The shape is the one fixed by
 * docs/adr/0001-plan-driven-director.md:
 * `{ stage, command, exitCode, cwd, workerId, at }`, plus the round the stage is
 * on, so a later round cannot be closed by an earlier round's evidence.
 *
 * Pure functions only: the report is text, the context is passed in, and the
 * result is a value the executor records on the card. Nothing here runs a
 * command or decides that a stage passed — it only reads what the report says
 * ran, so a missing block yields no entries rather than an invented one.
 */

/** The block heading: `EVIDENCE:` on its own line, optionally a markdown heading. */
const HEADING = /^\s*(?:#{1,6}\s*)?EVIDENCE\s*:?\s*$/i

/** One bullet, the same list shapes the findings reader accepts. */
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$/

/** The trailing `exit <code>`; the command is everything before it. */
const EXIT = /\s+exit\s+(-?\d+)\s*$/i

/**
 * Read the report's evidence block.
 *
 * One bullet per command, the command in backticks or bare, then `exit <code>`:
 *
 * ```
 * EVIDENCE:
 * - `npm test` exit 0
 * - npm run check exit 0
 * ```
 *
 * The block ends at the first line that is neither blank nor a bullet. A bullet
 * that does not fit the shape becomes an error naming its line: silently
 * skipping it would turn a malformed claim into "no evidence", which reads the
 * same as a report that ran nothing.
 *
 * @returns {{ entries: Array<{stage, round, command, exitCode, cwd, workerId, at}>, errors: Array<{line, text, message}> }}
 */
export function parseEvidence(report, context = {}) {
  const lines = String(report ?? '').split('\n')
  // The last heading wins, the same rule the verdict reader uses: a report that
  // quotes the contract above its own block is judged on its own block.
  const heading = lines.reduce((found, line, index) => (HEADING.test(line) ? index : found), -1)
  const entries = []
  const errors = []
  if (heading === -1) return { entries, errors }

  const stage = typeof context.stage === 'string' && context.stage.length > 0 ? context.stage : null
  const round = Number.isInteger(context.round) && context.round > 0 ? context.round : null
  const cwd = context.cwd ?? context.workspace ?? null
  const workerId = context.workerId ?? null
  const at = typeof context.at === 'string' && context.at.length > 0 ? context.at : new Date().toISOString()

  for (let index = heading + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (!BULLET.test(line)) break
    const parsed = parseBullet(line)
    if (parsed.error) {
      const number = index + 1
      errors.push({ line: number, text: line.trim(), message: `EVIDENCE line ${number}: ${parsed.error}` })
      continue
    }
    entries.push({ stage, round, command: parsed.command, exitCode: parsed.exitCode, cwd, workerId, at })
  }

  return { entries, errors }
}

/** One bullet's command and exit code, or the reason it cannot be read. */
function parseBullet(line) {
  const bullet = BULLET.exec(line)
  if (!bullet) return { error: 'is not a list bullet' }
  const body = bullet[1]
  const exit = EXIT.exec(body)
  if (!exit) return { error: 'does not end with "exit <code>"' }
  let command = body.slice(0, exit.index).trim()
  if (command.startsWith('`') || command.endsWith('`')) {
    // A worker may wrap the command in backticks, but one stray backtick is a
    // malformed bullet rather than a command name that quietly keeps a tick.
    if (!(command.length > 1 && command.startsWith('`') && command.endsWith('`'))) {
      return { error: 'has unbalanced backticks around the command' }
    }
    command = command.slice(1, -1).trim()
  }
  if (!command) return { error: 'names no command before "exit"' }
  const exitCode = Number(exit[1])
  if (!Number.isInteger(exitCode)) return { error: 'has a non-integer exit code' }
  return { command, exitCode }
}

/** The entries that recorded a successful run. */
export function passingEvidence(entries) {
  return Array.isArray(entries) ? entries.filter(entry => entry?.exitCode === 0) : []
}

/** The entries recorded for one stage, in the order they were read. */
export function evidenceFor(entries, stage) {
  return Array.isArray(entries) ? entries.filter(entry => entry?.stage === stage) : []
}

/**
 * The passing evidence recorded for the plan's review stage: the last verdict
 * gate, which is the check the merge gate closes. Empty for a plan that names
 * no verdict stage, because a card that was never checked cannot be Done.
 *
 * With a round, only that round counts: a review pass the card has since
 * repaired and checked again is history, not the evidence the merge closes.
 */
export function reviewEvidence(entries, plan, round = null) {
  const stages = Array.isArray(plan?.stages) ? plan.stages : []
  const review = [...stages].reverse().find(stage => stage?.gate === 'verdict') ?? null
  if (!review) return []
  const scoped = Number.isInteger(round) ? entries?.filter?.(entry => entry?.round === round) ?? [] : entries
  return passingEvidence(evidenceFor(scoped, review.id))
}
