import test from 'node:test'
import assert from 'node:assert/strict'
import {
  agentForStage,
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

test('implementation advances to verification, verification to review, review to merge', () => {
  assert.deepEqual(nextStep({ stage: 'implement', verdict: 'pass', round: 1, maxRounds: 3 }), { action: 'spawn', stage: 'verify', round: 1 })
  assert.deepEqual(nextStep({ stage: 'verify', verdict: 'pass', round: 1, maxRounds: 3, trusted: true }), { action: 'spawn', stage: 'review', round: 1 })
  assert.deepEqual(nextStep({ stage: 'review', verdict: 'pass', round: 2, maxRounds: 3, trusted: true }), { action: 'merge', stage: 'review', round: 2 })
})

test('a pass from the implementing side is checked, never merged', () => {
  const step = nextStep({ stage: 'review', verdict: 'pass', round: 1, maxRounds: 3, trusted: false })
  assert.equal(step.action, 'spawn')
  assert.equal(step.stage, 'verify')
  assert.match(step.reason, /implementing side/)
})

test('a repair pass re-verifies instead of merging', () => {
  assert.deepEqual(nextStep({ stage: 'repair', verdict: 'pass', round: 2, maxRounds: 3 }), { action: 'spawn', stage: 'verify', round: 2 })
})

test('a failing stage goes back to repair and counts the round', () => {
  assert.deepEqual(nextStep({ stage: 'implement', verdict: 'fail', round: 1, maxRounds: 3 }), { action: 'spawn', stage: 'repair', round: 2 })
  assert.deepEqual(nextStep({ stage: 'verify', verdict: 'fail', round: 2, maxRounds: 3 }), { action: 'spawn', stage: 'repair', round: 3 })
})

test('the flow stops after the last round instead of looping forever', () => {
  const step = nextStep({ stage: 'review', verdict: 'fail', round: 3, maxRounds: 3 })
  assert.equal(step.action, 'blocked')
  assert.match(step.reason, /3 round/)
})

test('a missing verdict holds instead of advancing', () => {
  assert.equal(nextStep({ stage: 'implement', verdict: null, round: 1, maxRounds: 3 }).action, 'hold')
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
