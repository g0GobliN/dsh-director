/**
 * Company flow: the stage machine that turns one worker report into the next
 * move. A card is implemented, verified, reviewed and merged on the same task,
 * with the stage recorded on the task, so the board shows one card travelling
 * through the columns instead of a scatter of derived copies.
 *
 * Pure functions only: the host plugin decides when to advance, this module
 * decides what the advance is. Every step is a value, so the machine is tested
 * without a Harness, a worker or a board.
 */
import { defaultPlan, nextStage, planStages, stageFor, validatePlan } from './plan.js'

// Kept for callers that only need the well-known stage ids. The card's plan is
// the source of truth; this list is documentation, not a chain.
export const STAGES = Object.freeze(['implement', 'verify', 'repair', 'review', 'merge'])

export const DEFAULT_FLOW = Object.freeze({
  enabled: true,
  stage: 'implement',
  round: 1,
  maxRounds: 3,
})

/**
 * The task's flow with defaults filled in; never mutates the task.
 *
 * The card's plan is what drives the chain. A plan that validates is kept as
 * given; anything else falls back to the default template and the refusal is
 * recorded on the flow, so an invalid plan is visible instead of silently
 * changing what the executor does.
 */
export function flowOf(task) {
  const flow = task?.flow ?? {}
  const checked = validatePlan(flow.plan)
  return {
    ...DEFAULT_FLOW,
    ...flow,
    plan: checked.ok ? checked.plan : defaultPlan(),
    planErrors: checked.ok ? [] : checked.errors,
    history: Array.isArray(flow.history) ? flow.history : [],
  }
}

const VERDICT = /^[ \t>*_`~-]*DIRECTOR-VERDICT:[ \t]*(PASS|FAIL)\b/gim

/**
 * The one machine-readable line a worker must end its report with. Everything
 * else in a report is prose for a human; only this decides the next stage, and
 * a missing line never advances on a guess.
 *
 * A report that quotes the contract above its own verdict, or that changed its
 * mind halfway through, would otherwise be judged on whichever line a
 * first-match scan happened to hit, so every candidate is collected and only
 * the last one counts. Prose after that line is ignored, never read as a
 * second decision.
 */
/**
 * A role name is not an id. The owner may register the verifier as `tester`
 * with role `qa`, so a stage resolves through the roster instead of assuming
 * the role name is what the agent is called.
 */
export function specialistFor(agents, role) {
  const list = Array.isArray(agents) ? agents.filter(Boolean) : []
  return list.find(agent => agent.id === role) ?? list.find(agent => agent.role === role) ?? null
}

export function parseVerdict(report) {
  const text = String(report ?? '')
  const matches = [...text.matchAll(VERDICT)]
  if (matches.length === 0) return { verdict: null, findings: [], reason: 'the report carries no DIRECTOR-VERDICT line' }
  const last = matches[matches.length - 1]
  // Whatever follows the verdict is prose, not a second decision: the last
  // verdict line wins, and a closing remark after it does not hold the card.
  const verdict = last[1].toUpperCase() === 'PASS' ? 'pass' : 'fail'
  // Findings belong to the verdict they precede, so a quoted block earlier in
  // the report cannot supply them; the scan stops at this verdict line.
  const before = text.slice(0, last.index ?? 0)
  const after = text.slice((last.index ?? 0) + last[0].length)
  // Findings normally precede the verdict; a report that puts them after it is
  // still read rather than failing with an unexplained verdict.
  const findings = verdict === 'pass' ? [] : (findingsOf(before).length > 0 ? findingsOf(before) : findingsOf(after))
  return { verdict, findings, reason: verdict === 'pass' ? null : findings.length === 0 ? 'the report failed without naming a finding' : null }
}

/** Bullets under a `FINDINGS` heading, trimmed and de-duplicated. */
export function findingsOf(text) {
  const lines = String(text ?? '').split('\n')
  // The last heading is the one this report wrote; an earlier one is usually a
  // quotation of a previous review.
  const start = lines.reduce((found, line, index) => (/^\s*FINDINGS\s*:?\s*$/i.test(line) ? index : found), -1)
  if (start === -1) return []
  const findings = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s*DIRECTOR-VERDICT\b/i.test(line)) break
    if (/^\s*(#|\*\*[A-Z])/.test(line)) break
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$/.exec(line)
    if (bullet) findings.push(bullet[1].slice(0, 400))
    else if (line.trim() === '') {
      if (findings.length > 0) break
    } else if (findings.length === 0) {
      findings.push(line.trim().slice(0, 400))
    }
  }
  return [...new Set(findings)]
}

/**
 * Decide a card that is waiting in Review from its own report, with no CEO turn.
 *
 * A card outside the stage machine sits in Review until someone reads it, which
 * makes an autonomous company depend on the CEO being awake. Its report already
 * carries the one machine-readable line the flow uses, so the same evidence can
 * resolve the card: a PASS closes it (or shows it in "in PR" when a pull request
 * is named), a FAIL sends it back through the flow's own repair step, and no
 * verdict leaves it waiting with a blocker that says why.
 *
 * A card with a live worker or an unexpired lease is never decided: the report
 * on it may belong to the previous stage, and the worker still owns the outcome.
 * Flow-driven cards are excluded because their plan decides them; a second
 * decision here would move a card the stage machine is still travelling through.
 *
 * @param {object} task the card as stored
 * @param {number} [now] epoch milliseconds, so a test controls expiry
 * @returns {{status: string, reason: string, round?: number, stage?: string, prUrl?: string, findings?: string[]} | null}
 */
export function evidenceDecision(task, now = Date.now()) {
  if (!task || typeof task !== 'object') return null
  // A live worker is still producing the report this would judge.
  if (task.status === 'RUNNING' || task.status === 'ASSIGNED') return null
  if (task.status !== 'REVIEW_REQUIRED') return null
  // An unexpired lease means a worker (or a merge) still holds the card.
  if (Number(task.claimExpires ?? 0) > now) return null
  // The plan owns a flowing card; this gate only resolves the ones nobody else
  // will, so it never duplicates or overrides a stage decision.
  if (task.flow?.enabled === true) return null

  const report = String(task.report ?? '')
  const verdict = parseVerdict(report)
  if (verdict.verdict === null) {
    return { status: 'REVIEW_REQUIRED', reason: 'no DIRECTOR-VERDICT in the report' }
  }
  if (verdict.verdict === 'fail') {
    // The flow's own step decides the round and the stop, so the repair path
    // counts rounds exactly as it does for a plan-driven card.
    const flow = flowOf(task)
    const step = nextStep({ stage: flow.stage, verdict: 'fail', round: flow.round, maxRounds: flow.maxRounds, plan: flow.plan })
    if (step.action === 'blocked') return { status: 'BLOCKED', reason: step.reason, round: step.round }
    return {
      status: 'QUEUED',
      reason: 'report failed, sent back for repair',
      stage: step.stage,
      round: step.round,
      findings: verdict.findings,
    }
  }
  // The card names a pull request when its record holds one or when the report
  // or description quotes the URL; either is a reviewable change, not a finish.
  const prUrl = task.prUrl ?? prUrlOf(report) ?? prUrlOf(task.description) ?? null
  if (prUrl) return { status: 'PR_OPEN', reason: 'report passed and names a pull request', prUrl }
  return { status: 'COMPLETED', reason: 'report passed, no PR to review' }
}

/**
 * The next move for a finished task.
 *
 * The card's plan decides the chain: a PASS advances to the next stage that
 * does not run only after a failure, a FAIL sends the card to the plan's repair
 * stage, and the merge stage closes the card after its MERGED line. `hold`
 * means the report cannot be judged automatically: a human or the CEO reads it.
 * That is the fail-closed default, so a worker cannot advance itself by
 * omitting a verdict.
 */
export function nextStep({ stage, verdict, round, maxRounds, trusted = false, plan, merged = null } = {}) {
  const checked = validatePlan(plan)
  const active = checked.ok ? checked.plan : defaultPlan()
  const stages = planStages(active)
  const attempt = Number.isFinite(round) && round > 0 ? round : 1
  const limit = Number.isFinite(maxRounds) && maxRounds > 0 ? maxRounds : DEFAULT_FLOW.maxRounds

  // A stage id the plan does not name is resolved to the first stage, so a
  // stale card still follows a defined chain instead of crashing.
  const current = stageFor(active, stage) ?? stages[0] ?? null
  const currentId = current?.id ?? DEFAULT_FLOW.stage

  // The merge gate has no verdict line: its evidence is the MERGED commit the
  // worker reports after the shell spent the allowance.
  if (current?.gate === 'merge') {
    if (!merged) return { action: 'hold', stage: currentId, round: attempt, reason: 'the merge stage did not report MERGED <sha>' }
    if (!/^[0-9a-f]{40}$/i.test(String(merged))) {
      return { action: 'hold', stage: currentId, round: attempt, reason: 'the merge stage reported a merge commit that is not a full 40-character sha' }
    }
    return { action: 'merge', stage: currentId, round: attempt, complete: true, merged }
  }

  if (verdict === null || verdict === undefined) {
    return { action: 'hold', stage: currentId, round: attempt, reason: 'no verdict in the report' }
  }

  if (verdict === 'fail') {
    if (attempt >= limit) {
      return { action: 'blocked', stage: currentId, round: attempt, reason: `still failing after ${attempt} round(s); the flow stopped` }
    }
    const repair = stages.find(item => item?.runsAfterFailure === true) ?? null
    if (!repair) {
      return { action: 'blocked', stage: currentId, round: attempt, reason: 'the plan has no repair stage, so a failure cannot advance; the flow stopped' }
    }
    return { action: 'spawn', stage: repair.id, round: attempt + 1 }
  }

  // A repair pass goes back to the check it repairs: the nearest earlier stage
  // whose gate is a verdict, never straight onward.
  if (current?.runsAfterFailure === true) {
    const index = stages.findIndex(item => item?.id === currentId)
    const earlier = index > 0 ? stages.slice(0, index) : []
    const target = [...earlier].reverse().find(item => item?.gate === 'verdict')
      ?? [...earlier].reverse().find(item => item?.runsAfterFailure !== true && item?.gate !== 'merge')
      ?? null
    return target
      ? { action: 'spawn', stage: target.id, round: attempt + 1 }
      : { action: 'blocked', stage: currentId, round: attempt, reason: 'the plan has no stage for a repaired pass to return to' }
  }

  // Only a check stage run by the verifying specialist may end a card. A
  // coder's own PASS is a claim, so it buys a check, never a merge.
  if (current?.gate === 'verdict' && !trusted) {
    const check = stages.find(item => item?.gate === 'verdict' && item?.id !== currentId) ?? current
    return { action: 'spawn', stage: check.id, round: attempt, reason: 'a verdict from the implementing side is checked, not trusted' }
  }

  const next = nextPassableStage(active, currentId)
  if (!next) {
    // A plan that never declares a merge gate cannot close a card: a PASS there
    // is a finished check, not a merge the executor may perform.
    return { action: 'blocked', stage: currentId, round: attempt, reason: 'the plan has no merge stage after this check, so the card cannot close; the flow stopped' }
  }
  // The plan decides where the merge happens: a merge-gated stage reached after
  // a trusted verdict is the merge step, not another work stage.
  if (next.gate === 'merge') {
    if (current?.gate !== 'verdict') return { action: 'spawn', stage: next.id, round: attempt }
    return { action: 'merge', stage: next.id, round: attempt }
  }
  return { action: 'spawn', stage: next.id, round: attempt }
}

/** The next stage that is not a repair stage; repair only runs after a failure. */
function nextPassableStage(plan, id) {
  let candidate = nextStage(plan, id)
  while (candidate && candidate.runsAfterFailure === true) candidate = nextStage(plan, candidate.id)
  return candidate
}

/** Who works a stage: implementation and repair on the coder, checks elsewhere. */
export function agentForStage(stage, fallback = 'coder') {
  if (stage === 'verify' || stage === 'review') return 'qa'
  return fallback
}

/** Subject for the next stage on the same card. */
export function stageSubject(subject, stage, round) {
  const base = String(subject ?? '').replace(/^\[[^\]]+\]\s*/, '')
  const label = stage === 'repair' ? `repair r${round}` : stage
  return `[${label}] ${base}`.slice(0, 120)
}

/** What the next worker is told, on top of the card's own description. */
export function stageBrief(task, step, findings) {
  if (step.action === 'blocked') return `The flow stopped at ${step.stage}: ${step.reason}`
  if (step.action === 'merge') {
    if (step.complete) return 'The merge is recorded. Nothing further to do.'
    const pr = step.pr ?? '<pr>'
    const sha = step.headSha ?? '<sha>'
    return [
      `Verify the pull request still points at the reviewed commit: run \`gh pr view ${pr} --json headRefOid\` and confirm the value is ${sha}. If it differs, stop and report the actual head; do not merge.`,
      `Then run \`gh pr merge ${pr} --squash --delete-branch --match-head-commit ${sha}\`.`,
      'Report the resulting merge commit on its own line: MERGED <merge-commit-sha>.',
    ].join('\n')
  }
  if (step.stage === 'verify') {
    return [
      'Verify the previous stage independently. Do not change product code; if something is wrong, say exactly what and stop.',
      'Re-run the relevant tests yourself and read the output. A worker claim is not evidence.',
    ].join('\n')
  }
  if (step.stage === 'review') {
    return [
      'Review the change as a reviewer: read the diff, run the repository checks, and run the configured reviewer command on any pull request.',
      'Report findings as a plain-bulleted FINDINGS list, most severe first, each naming the file and the fix.',
      'Name the pull request URL and, on its own line, the exact commit you reviewed: HEAD-SHA: <full-sha>.',
    ].join('\n')
  }
  return [
    'Repair the findings below on the same branch. Change only what a finding requires.',
    ...(findings ?? []).map(item => `- ${item}`),
  ].join('\n')
}

/** Append a stage result to the flow history, keeping the last ten. */
export function recorded(flow, entry) {
  const history = [...(flow.history ?? []), entry].slice(-10)
  return { ...flow, history }
}

const PR_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/i
const HEAD_SHA = /^[ \t>*_`~-]*HEAD-SHA:[ \t]*([0-9a-f]{7,40})\b/im
const MERGED_SHA = /\bMERGED\s+([0-9a-f]{7,40})\b/i

/** The pull request a report points at, when it names one. */
export function prUrlOf(report) {
  const match = PR_URL.exec(String(report ?? ''))
  return match ? match[0] : null
}

/** The reviewed head commit a report pins, when it names one. */
export function headShaOf(report) {
  const text = String(report ?? '')
  return HEAD_SHA.exec(text)?.[1] ?? null
}

/** The merge commit a merge-stage report names, when it names one. */
export function mergeShaOf(report) {
  const match = MERGED_SHA.exec(String(report ?? ''))
  return match ? match[1] : null
}

/**
 * What a spawn may hand the host as a cancellation handle.
 *
 * The host accepts only a real `AbortSignal`; anything else makes the whole
 * activation fail at the seam, which stops a card mid-plan. A caller that means
 * to cancel therefore gets its signal through, and a caller that passes
 * something signal-shaped gets a warning instead of a dead stage — dropping it
 * silently would leave the work uncancellable with nobody the wiser.
 *
 * @param {unknown} signal the caller's cancellation handle
 * @param {(reason: string) => void} [warn] called when a lookalike is dropped
 * @returns {{ signal?: AbortSignal }} the fields to spread into the spawn call
 */
export function hostSignal(signal, warn = () => {}) {
  if (signal == null) return {}
  if (signal instanceof AbortSignal) return { signal }
  warn(`a ${typeof signal} was passed as a cancellation signal and dropped; the worker runs uncancelled`)
  return {}
}
