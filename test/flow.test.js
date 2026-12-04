import test from 'node:test'
import assert from 'node:assert/strict'
import {
  hostSignal,
  agentForStage,
  evidenceDecision,
  findingsOf,
  flowOf,
  nextStep,
  parseVerdict,
  recorded,
  specialistFor,
  stageBrief,
  stageSubject,
  STAGES,
} from '../lib/flow.js'
import { defaultPlan } from '../lib/plan.js'

const PASS = 'Did the work.\n\nDIRECTOR-VERDICT: PASS'
const FAIL = 'Found two problems.\n\nFINDINGS:\n- a.mjs:12 reads a stale cache\n- b.mjs:4 tests the wrong branch\n\nDIRECTOR-VERDICT: FAIL'

test('a report without a verdict is held, never guessed', () => {
  const verdict = parseVerdict('Looks fine to me.')
  assert.equal(verdict.verdict, null)
  assert.equal(verdict.findings.length, 0)
  assert.match(verdict.reason, /DIRECTOR-VERDICT/)
})

test('a pass is read from the marker line, whatever surrounds it', () => {
  assert.equal(parseVerdict(PASS).verdict, 'pass')
  assert.equal(parseVerdict('> **DIRECTOR-VERDICT: PASS**').verdict, 'pass')
  assert.equal(parseVerdict('DIRECTOR-VERDICT: fail').verdict, 'fail')
})

test('a failure carries its findings', () => {
  const verdict = parseVerdict(FAIL)
  assert.equal(verdict.verdict, 'fail')
  assert.deepEqual(verdict.findings, ['a.mjs:12 reads a stale cache', 'b.mjs:4 tests the wrong branch'])
})

test('findings stop at the next heading and ignore duplicates', () => {
  const text = ['FINDINGS:', '- same', '- same', '', '## Notes', '- not a finding', 'DIRECTOR-VERDICT: FAIL'].join('\n')
  assert.deepEqual(findingsOf(text), ['same'])
})

test('a failure with no findings is reported as such', () => {
  assert.match(parseVerdict('DIRECTOR-VERDICT: FAIL').reason, /without naming a finding/)
})

test('the plan drives the chain: implementation passes to verification, verification to review', () => {
  assert.deepEqual(nextStep({ stage: 'implement', verdict: 'pass', round: 1, maxRounds: 3 }), { action: 'spawn', stage: 'verify', round: 1 })
  assert.deepEqual(nextStep({ stage: 'verify', verdict: 'pass', round: 1, maxRounds: 3, trusted: true }), { action: 'spawn', stage: 'review', round: 1 })
})

test('a trusted review pass whose next stage is merge returns the merge action', () => {
  assert.deepEqual(
    nextStep({ stage: 'review', verdict: 'pass', round: 2, maxRounds: 3, trusted: true }),
    { action: 'merge', stage: 'merge', round: 2 },
  )
})

test('a pass from the implementing side is checked, never merged', () => {
  const step = nextStep({ stage: 'review', verdict: 'pass', round: 1, maxRounds: 3, trusted: false })
  assert.equal(step.action, 'spawn')
  assert.equal(step.stage, 'verify')
  assert.match(step.reason, /implementing side/)
})

test('a repair pass returns to the check it repairs and counts the round', () => {
  // Counting here is what bounds the loop: a repair that passes but is failed
  // again must reach maxRounds instead of cycling at the same attempt.
  assert.deepEqual(nextStep({ stage: 'repair', verdict: 'pass', round: 2, maxRounds: 3 }), { action: 'spawn', stage: 'verify', round: 3 })
})

test('a failing stage spawns the plan repair stage and counts the round', () => {
  assert.deepEqual(nextStep({ stage: 'implement', verdict: 'fail', round: 1, maxRounds: 3 }), { action: 'spawn', stage: 'repair', round: 2 })
  assert.deepEqual(nextStep({ stage: 'verify', verdict: 'fail', round: 2, maxRounds: 3 }), { action: 'spawn', stage: 'repair', round: 3 })
})

test('the flow stops after the last round instead of looping forever', () => {
  const step = nextStep({ stage: 'review', verdict: 'fail', round: 3, maxRounds: 3 })
  assert.equal(step.action, 'blocked')
  assert.equal(step.stage, 'review')
  assert.match(step.reason, /still failing after 3 round\(s\)/)
})

test('a missing verdict holds instead of advancing', () => {
  assert.equal(nextStep({ stage: 'implement', verdict: null, round: 1, maxRounds: 3 }).action, 'hold')
})

test('the merge stage completes on its MERGED line and holds without one', () => {
  assert.deepEqual(
    nextStep({ stage: 'merge', merged: 'ab'.repeat(20) }),
    { action: 'merge', stage: 'merge', round: 1, complete: true, merged: 'ab'.repeat(20) },
  )
  const held = nextStep({ stage: 'merge', merged: null })
  assert.equal(held.action, 'hold')
  assert.match(held.reason, /MERGED/)
})

test('a custom plan drives the chain instead of the built-in stage ids', () => {
  const plan = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'check', role: 'qa', gate: 'verdict', runsAfterFailure: false },
      { id: 'fix', role: 'coder', gate: 'report', runsAfterFailure: true },
      { id: 'merge', role: 'coder', gate: 'merge' },
    ],
  }
  assert.deepEqual(nextStep({ stage: 'implement', verdict: 'pass', plan }), { action: 'spawn', stage: 'check', round: 1 })
  assert.deepEqual(nextStep({ stage: 'check', verdict: 'fail', plan }), { action: 'spawn', stage: 'fix', round: 2 })
  assert.deepEqual(nextStep({ stage: 'fix', verdict: 'pass', plan }), { action: 'spawn', stage: 'check', round: 2 })
  assert.deepEqual(nextStep({ stage: 'check', verdict: 'pass', trusted: true, plan }), { action: 'merge', stage: 'merge', round: 1 })
})

test('a plan without a merge stage blocks instead of merging', () => {
  const plan = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'check', role: 'qa', gate: 'verdict', runsAfterFailure: false },
    ],
  }
  const step = nextStep({ stage: 'check', verdict: 'pass', trusted: true, plan })
  assert.equal(step.action, 'blocked')
  assert.match(step.reason, /no merge stage/)
})

test('an invalid plan falls back to the default plan and records why', () => {
  const flow = flowOf({ flow: { stage: 'verify', round: 2, plan: { stages: [{ id: 'Verify', role: 'qa', gate: 'verdict' }] } } })
  assert.deepEqual(flow.plan, defaultPlan())
  assert.ok(Array.isArray(flow.planErrors) && flow.planErrors.length > 0)
  assert.match(flow.planErrors.join('\n'), /lowercase slug/)
  const step = nextStep({ stage: 'implement', verdict: 'pass', plan: flow.plan })
  assert.deepEqual(step, { action: 'spawn', stage: 'verify', round: 1 })
})

test('a valid plan is kept as given', () => {
  const plan = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false },
      { id: 'merge', role: 'coder', gate: 'merge' },
    ],
  }
  const flow = flowOf({ flow: { plan } })
  assert.deepEqual(flow.plan, plan)
  assert.deepEqual(flow.planErrors, [])
})

test('unknown stages and rounds fall back to safe defaults', () => {
  assert.deepEqual(nextStep({ stage: 'nonsense', verdict: 'pass' }), { action: 'spawn', stage: 'verify', round: 1 })
  const flow = flowOf({ flow: { stage: 'review', round: 2 } })
  assert.equal(flow.stage, 'review')
  assert.equal(flow.round, 2)
  assert.equal(flow.maxRounds, 3)
  assert.equal(flow.enabled, true)
})

test('checks go to QA, implementation stays with the coder', () => {
  assert.equal(agentForStage('verify'), 'qa')
  assert.equal(agentForStage('review'), 'qa')
  assert.equal(agentForStage('repair', 'coder-copy-313a'), 'coder-copy-313a')
  assert.equal(agentForStage('implement', 'coder-copy-4747'), 'coder-copy-4747')
})

test('the card keeps its subject and gains a stage prefix', () => {
  assert.equal(stageSubject('[implement] Ship the parser', 'verify'), '[verify] Ship the parser')
  assert.equal(stageSubject('Ship the parser', 'repair', 2), '[repair r2] Ship the parser')
})

test('each stage gets its own brief', () => {
  assert.match(stageBrief({}, { stage: 'verify' }, []), /Verify the previous stage/)
  assert.match(stageBrief({}, { stage: 'review' }, []), /as a reviewer/)
  assert.match(stageBrief({}, { stage: 'repair' }, ['a.mjs:12 stale cache']), /- a.mjs:12 stale cache/)
  assert.match(stageBrief({}, { action: 'blocked', stage: 'review', reason: 'tired' }, []), /tired/)
})

test('history keeps only the last ten entries', () => {
  let flow = flowOf({})
  for (let index = 0; index < 12; index += 1) flow = recorded(flow, { stage: 'implement', verdict: 'pass', at: String(index) })
  assert.equal(flow.history.length, 10)
  assert.equal(flow.history.at(-1).at, '11')
})

test('only the trailing verdict counts', () => {
  const quoted = 'The contract says end with DIRECTOR-VERDICT: PASS then stop.\nWork done.\nDIRECTOR-VERDICT: FAIL'
  assert.equal(parseVerdict(quoted).verdict, 'fail')
  const changed = 'DIRECTOR-VERDICT: FAIL\n\nOn reflection it passes.\nDIRECTOR-VERDICT: PASS'
  assert.equal(parseVerdict(changed).verdict, 'pass')
  const closing = 'DIRECTOR-VERDICT: PASS\nThat is everything I ran.'
  assert.equal(parseVerdict(closing).verdict, 'pass')
  const reversedOrder = 'DIRECTOR-VERDICT: PASS\nActually the tests fail.\nDIRECTOR-VERDICT: FAIL'
  assert.equal(parseVerdict(reversedOrder).verdict, 'fail')
})

test('repair is a stage the machine records', () => {
  assert.ok(STAGES.includes('repair'))
  assert.equal(flowOf({ flow: { stage: 'repair', round: 2 } }).stage, 'repair')
})

test('a closing code fence after the verdict does not unseat it', () => {
  assert.equal(parseVerdict('Work done.\n\n```\nDIRECTOR-VERDICT: PASS\n```').verdict, 'pass')
  assert.equal(parseVerdict('Broke it.\n\nFINDINGS:\n- a.mjs:1 wrong\n\nDIRECTOR-VERDICT: FAIL\n```').verdict, 'fail')
})

test('a verdict followed by a sentence is still the last word', () => {
  assert.equal(parseVerdict('Ran the suite: 81 pass.\n\nDIRECTOR-VERDICT: PASS.').verdict, 'pass')
})

test('findings come from the verdict they belong to', () => {
  const report = [
    'Earlier quotation of another review:',
    'FINDINGS:',
    '- unrelated.mjs:9 stale history',
    '',
    'Real check:',
    'FINDINGS:',
    '- b.mjs:4 tests the wrong branch',
    '',
    'DIRECTOR-VERDICT: FAIL',
  ].join('\n')
  const verdict = parseVerdict(report)
  assert.equal(verdict.verdict, 'fail')
  assert.deepEqual(verdict.findings, ['b.mjs:4 tests the wrong branch'])
})

test('a stage finds its specialist by role, not by the role being its id', () => {
  const roster = [
    { id: 'ceo', role: 'Chief Orchestrator' },
    { id: 'implementer', role: 'coder' },
    { id: 'tester', role: 'qa' },
  ]
  assert.equal(specialistFor(roster, 'qa')?.id, 'tester')
  assert.equal(specialistFor(roster, 'coder')?.id, 'implementer')
  assert.equal(specialistFor(roster, 'qa')?.id === 'qa', false)
  assert.equal(specialistFor([], 'qa'), null)
  assert.equal(specialistFor(roster, 'reviewer'), null)
})

test('a FAIL that lists its findings after the verdict is still understood', () => {
  const report = 'Checked the change.\n\nDIRECTOR-VERDICT: FAIL\n\nFINDINGS:\n- c.mjs:7 drops the retry'
  const verdict = parseVerdict(report)
  assert.equal(verdict.verdict, 'fail')
  assert.deepEqual(verdict.findings, ['c.mjs:7 drops the retry'])
})

test('a spawn is handed a real AbortSignal or nothing at all', () => {
  const warnings = []
  const controller = new AbortController()

  assert.deepEqual(hostSignal(null, reason => warnings.push(reason)), {})
  assert.deepEqual(hostSignal(undefined, reason => warnings.push(reason)), {})
  assert.equal(hostSignal(controller.signal).signal, controller.signal)

  // A lookalike is not a cancellation handle: passing it stops the whole stage,
  // so it is dropped with a warning instead of silently uncancelling the work.
  const lookalike = { aborted: false, addEventListener() {} }
  assert.deepEqual(hostSignal(lookalike, reason => warnings.push(reason)), {})
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /dropped/)
})

// A Review card is the shape the report handler stores: the report text, the
// status the worker's end event set, and whatever record the card already had.
const reviewCard = (patch = {}) => ({
  status: 'REVIEW_REQUIRED',
  report: null,
  description: '',
  prUrl: null,
  claimExpires: null,
  ...patch,
})

test('a passing Review card with no pull request completes itself', () => {
  assert.deepEqual(evidenceDecision(reviewCard({ report: PASS })), {
    status: 'COMPLETED',
    reason: 'report passed, no PR to review',
  })
})

test('a passing card that names a pull request moves to in PR', () => {
  const url = 'https://github.com/g0GobliN/sutra-orchestra/pull/15'
  assert.deepEqual(evidenceDecision(reviewCard({ report: `${PASS}\n${url}` })), {
    status: 'PR_OPEN',
    reason: 'report passed and names a pull request',
    prUrl: url,
  })
  // The record's own url counts even when the report did not repeat it.
  assert.deepEqual(evidenceDecision(reviewCard({ report: PASS, prUrl: url })), {
    status: 'PR_OPEN',
    reason: 'report passed and names a pull request',
    prUrl: url,
  })
})

test('a failing Review card goes back for repair and counts the round', () => {
  const decision = evidenceDecision(reviewCard({ report: FAIL }))
  assert.equal(decision.status, 'QUEUED')
  assert.equal(decision.stage, 'repair')
  assert.equal(decision.round, 2)
  assert.deepEqual(decision.findings, ['a.mjs:12 reads a stale cache', 'b.mjs:4 tests the wrong branch'])
})

test('a card still failing on its last round stops instead of looping', () => {
  const decision = evidenceDecision(reviewCard({ report: FAIL, flow: { round: 3, maxRounds: 3 } }))
  assert.equal(decision.status, 'BLOCKED')
  assert.match(decision.reason, /still failing after 3 round/)
})

test('a Review card without a verdict says why it waits', () => {
  assert.deepEqual(evidenceDecision(reviewCard({ report: 'Looks fine to me.' })), {
    status: 'REVIEW_REQUIRED',
    reason: 'no DIRECTOR-VERDICT in the report',
  })
})

test('a live worker is never decided for', () => {
  assert.equal(evidenceDecision(reviewCard({ status: 'RUNNING', report: PASS })), null)
  assert.equal(evidenceDecision(reviewCard({ status: 'ASSIGNED', report: PASS })), null)
})

test('an unexpired claim keeps the gate away, an expired one does not', () => {
  const now = 1_000_000
  assert.equal(evidenceDecision(reviewCard({ report: PASS, claimExpires: now + 1 }), now), null)
  assert.equal(evidenceDecision(reviewCard({ report: PASS, claimExpires: now - 1 }), now)?.status, 'COMPLETED')
})

test('a plan-driven card is left to its stage machine', () => {
  assert.equal(evidenceDecision(reviewCard({ report: PASS, flow: { enabled: true, stage: 'review' } })), null)
})
