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

export const STAGES = Object.freeze(['implement', 'verify', 'review', 'repair'])

export const DEFAULT_FLOW = Object.freeze({
  enabled: true,
  stage: 'implement',
  round: 1,
  maxRounds: 3,
})

/** The task's flow with defaults filled in; never mutates the task. */
export function flowOf(task) {
  const flow = task?.flow ?? {}
  return {
    ...DEFAULT_FLOW,
    ...flow,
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
 * The next move for a finished task.
 *
 * `hold` means the report cannot be judged automatically: a human or the CEO
 * reads it. That is the fail-closed default, so a worker cannot advance itself
 * by omitting a verdict.
 */
export function nextStep({ stage, verdict, round, maxRounds, trusted = false }) {
  const current = STAGES.includes(stage) ? stage : DEFAULT_FLOW.stage
  const attempt = Number.isFinite(round) && round > 0 ? round : 1
  const limit = Number.isFinite(maxRounds) && maxRounds > 0 ? maxRounds : DEFAULT_FLOW.maxRounds
  if (verdict === null || verdict === undefined) {
    return { action: 'hold', stage: current, round: attempt, reason: 'no verdict in the report' }
  }
  if (verdict === 'pass') {
    // Only a check stage run by the verifying specialist may end a card. A
    // coder's own PASS is a claim, so it buys a verify pass, never a merge.
    if (current === 'implement' || current === 'repair') return { action: 'spawn', stage: 'verify', round: attempt }
    if (!trusted) return { action: 'spawn', stage: 'verify', round: attempt, reason: 'a verdict from the implementing side is checked, not trusted' }
    if (current === 'verify') return { action: 'spawn', stage: 'review', round: attempt }
    return { action: 'merge', stage: 'review', round: attempt }
  }
  if (attempt >= limit) {
    return { action: 'blocked', stage: current, round: attempt, reason: `still failing after ${attempt} round(s); the flow stopped` }
  }
  return { action: 'spawn', stage: 'repair', round: attempt + 1 }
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
  if (step.action === 'merge') return 'The work passed review. Run the merge gate and record the result.'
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

/** The pull request a report points at, when it names one. */
export function prUrlOf(report) {
  const match = PR_URL.exec(String(report ?? ''))
  return match ? match[0] : null
}
