import test from 'node:test'
import assert from 'node:assert/strict'
import { evidenceDigest, evidenceFor, measuredEvidence, measuredPassing, parseEvidence, passingEvidence, reviewEvidence } from '../lib/evidence.js'
import { defaultPlan, validatePlan, verifyCommands } from '../lib/plan.js'

const CONTEXT = { stage: 'verify', round: 2, cwd: '/work/repo', workerId: 'qa:child-1', at: '2026-12-01T00:00:00.000Z' }

test('an evidence block parses one entry per bullet, with and without backticks', () => {
  const report = 'EVIDENCE:\n- `npm test` exit 0\n- npm run check exit 0\n\nDIRECTOR-VERDICT: PASS'
  const { entries, errors } = parseEvidence(report, CONTEXT)
  assert.deepEqual(errors, [])
  assert.deepEqual(entries, [
    { stage: 'verify', round: 2, command: 'npm test', exitCode: 0, cwd: '/work/repo', workerId: 'qa:child-1', at: '2026-12-01T00:00:00.000Z' },
    { stage: 'verify', round: 2, command: 'npm run check', exitCode: 0, cwd: '/work/repo', workerId: 'qa:child-1', at: '2026-12-01T00:00:00.000Z' },
  ])
})

test('context fields land on each entry, and the clock has a default', () => {
  const { entries } = parseEvidence('EVIDENCE:\n- `make test` exit 0', { stage: 'review', round: 3, cwd: '/srv/checkout', workerId: 'qa:child-9' })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].stage, 'review')
  assert.equal(entries[0].round, 3)
  assert.equal(entries[0].cwd, '/srv/checkout')
  assert.equal(entries[0].workerId, 'qa:child-9')
  assert.match(entries[0].at, /^\d{4}-\d{2}-\d{2}T/)
  // Without a round, the entry says so instead of borrowing one.
  const bare = parseEvidence('EVIDENCE:\n- `make test` exit 0', { stage: 'review', cwd: '/srv/checkout' }).entries[0]
  assert.equal(bare.round, null)
})

test('an exit code other than 0 is recorded but is not passing evidence', () => {
  const { entries } = parseEvidence('EVIDENCE:\n- `npm test` exit 1', CONTEXT)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].exitCode, 1)
  assert.deepEqual(passingEvidence(entries), [])
})

test('an empty block yields no entries and no errors', () => {
  for (const report of ['EVIDENCE:\n\nDIRECTOR-VERDICT: PASS', 'EVIDENCE:', 'DIRECTOR-VERDICT: PASS']) {
    const { entries, errors } = parseEvidence(report, CONTEXT)
    assert.deepEqual(entries, [], report)
    assert.deepEqual(errors, [], report)
  }
})

test('a malformed bullet is an error naming its line, never a silent skip', () => {
  const report = 'EVIDENCE:\n- `npm test` exit 0\n- npm test\n- `npm run check` exit nope\nDIRECTOR-VERDICT: PASS'
  const { entries, errors } = parseEvidence(report, CONTEXT)
  assert.equal(entries.length, 1)
  assert.deepEqual(entries.map(entry => entry.command), ['npm test'])
  assert.equal(errors.length, 2)
  assert.equal(errors[0].line, 3)
  assert.equal(errors[1].line, 4)
  assert.match(errors[0].message, /EVIDENCE line 3/)
  assert.match(errors[0].text, /npm test/)
  assert.match(errors[1].message, /EVIDENCE line 4/)
})

test('the block ends at the first non-bullet line', () => {
  const report = 'EVIDENCE:\n- `npm test` exit 0\n\nNotes: this prose is not evidence.\n- `late command` exit 0'
  const { entries, errors } = parseEvidence(report, CONTEXT)
  assert.deepEqual(errors, [])
  assert.deepEqual(entries.map(entry => entry.command), ['npm test'])
})

test('evidence is filtered by stage, and a non-array is empty rather than a throw', () => {
  const entries = [
    { stage: 'implement', command: 'npm test', exitCode: 0 },
    { stage: 'review', command: 'pr-check 22', exitCode: 0 },
    { stage: 'review', command: 'npm run check', exitCode: 2 },
  ]
  assert.deepEqual(evidenceFor(entries, 'review').map(entry => entry.command), ['pr-check 22', 'npm run check'])
  assert.deepEqual(evidenceFor(entries, 'merge'), [])
  assert.deepEqual(passingEvidence(evidenceFor(entries, 'review')).map(entry => entry.command), ['pr-check 22'])
  assert.deepEqual(evidenceFor(null, 'review'), [])
  assert.deepEqual(passingEvidence(undefined), [])
})

test('Done rests on the review stage: an earlier check does not stand in for it', () => {
  const plan = defaultPlan()
  const entries = [
    { stage: 'implement', command: 'npm test', exitCode: 0 },
    { stage: 'verify', command: 'npm test', exitCode: 0 },
  ]
  // The implement and verify runs are green, but the card was never reviewed.
  assert.deepEqual(reviewEvidence(entries, plan), [])
  const reviewed = [...entries, { stage: 'review', command: 'npm run check', exitCode: 0 }]
  assert.deepEqual(reviewEvidence(reviewed, plan).map(entry => entry.command), ['npm run check'])
  // A failing review command does not make the review evidence passing.
  assert.deepEqual(reviewEvidence([...reviewed, { stage: 'review', command: 'pr-check 22', exitCode: 1 }], plan).map(entry => entry.command), ['npm run check'])
  // A plan with no verdict gate can never have review evidence to close on.
  const unchecked = { stages: [{ id: 'implement', role: 'coder', gate: 'report' }, { id: 'merge', role: 'coder', gate: 'merge' }] }
  assert.deepEqual(reviewEvidence(reviewed, unchecked), [])
})

test('a repair round supersedes the review evidence of the round before it', () => {
  const plan = defaultPlan()
  const entries = [
    { stage: 'review', round: 1, command: 'npm run check', exitCode: 0 },
    { stage: 'review', round: 1, command: 'pr-check 22', exitCode: 0 },
    { stage: 'review', round: 2, command: 'npm test', exitCode: 1 },
  ]
  // Round 1 once passed, but the card went back for repair; only round 2 is live.
  assert.deepEqual(reviewEvidence(entries, plan, 2), [])
  assert.deepEqual(reviewEvidence(entries, plan, 1).map(entry => entry.command), ['npm run check', 'pr-check 22'])
  // Without a round the reader sees the whole history, as the unit tests expect.
  assert.equal(reviewEvidence(entries, plan).length, 2)
})

test('a measured record carries the executor, the command, the exit code and a digest', () => {
  const record = measuredEvidence({
    stage: 'implement',
    round: 1,
    command: 'npm test',
    exitCode: 0,
    cwd: '/work/repo',
    workerId: 'coder:child-2',
    at: '2026-12-01T00:00:00.000Z',
    stdout: 'ok 12 - the suite\n',
    stderr: 'a warning\n',
  })
  assert.deepEqual(record, {
    stage: 'implement',
    round: 1,
    command: 'npm test',
    exitCode: 0,
    cwd: '/work/repo',
    workerId: 'coder:child-2',
    at: '2026-12-01T00:00:00.000Z',
    source: 'executor',
    digest: evidenceDigest('ok 12 - the suite\n', 'a warning\n'),
  })
  assert.match(record.digest, /^[0-9a-f]{64}$/)
})

test('the digest covers both streams, truncated to 20 KB each, so it never grows with the log', () => {
  const edge = 20 * 1024
  // Output past the ceiling does not change the digest; output before it does.
  assert.equal(evidenceDigest('a'.repeat(edge), ''), evidenceDigest('a'.repeat(edge + 5000), ''))
  assert.equal(evidenceDigest('', 'b'.repeat(edge)), evidenceDigest('', 'b'.repeat(edge + 5000)))
  assert.notEqual(evidenceDigest('a'.repeat(edge), ''), evidenceDigest('c'.repeat(edge), ''))
  // Streams are hashed in order, so swapping them is a different run.
  assert.notEqual(evidenceDigest('out', 'err'), evidenceDigest('err', 'out'))
})

test('only the executor can satisfy a stage: a claim never counts as a measurement', () => {
  const claimed = { stage: 'implement', round: 1, command: 'npm test', exitCode: 0, cwd: '/work/repo', workerId: 'coder:1', at: '2026-12-01T00:00:00.000Z' }
  const measured = measuredEvidence({ stage: 'implement', round: 1, command: 'npm test', exitCode: 0, cwd: '/work/repo', workerId: 'coder:1', at: '2026-12-01T00:00:00.000Z', stdout: 'ok' })
  const failed = measuredEvidence({ stage: 'implement', round: 1, command: 'npm test', exitCode: 1, cwd: '/work/repo', workerId: 'coder:1', at: '2026-12-01T00:00:00.000Z' })
  assert.deepEqual(passingEvidence([claimed, measured]), [claimed, measured])
  assert.deepEqual(measuredPassing([claimed, measured]), [measured])
  assert.deepEqual(measuredPassing([claimed, failed]), [])
  assert.deepEqual(measuredPassing([failed]), [])
})

test('the default plan measures only the commands it is given, and reads a declared plan back in order', () => {
  // A default that ran `npm test` would make every card pay ten minutes for a
  // suite it may not own, so the commands come from company.config.flow.verify.
  const plan = defaultPlan(['npm test'])
  const stage = id => plan.stages.find(item => item.id === id)
  assert.deepEqual(stage('implement').verify, ['npm test'])
  assert.deepEqual(stage('repair').verify, ['npm test'])
  assert.equal('verify' in defaultPlan().stages[0], false)
  assert.equal(validatePlan(plan).ok, true)

  const declared = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: ['npm test', 'npm run check'] },
      { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
      { id: 'merge', role: 'coder', gate: 'merge' },
    ],
  }
  assert.equal(validatePlan(declared).ok, true)
  assert.deepEqual(verifyCommands(declared.stages[0]), ['npm test', 'npm run check'])
  assert.deepEqual(verifyCommands(declared.stages[1]), [])
})

test('a verify list of the wrong shape is refused and names the stage', () => {
  const refused = verify => validatePlan({ stages: [{ id: 'implement', role: 'coder', gate: 'report', verify }] })
  for (const [value, pattern] of [
    [['npm test', ''], /stage 'implement' verify command at position 1 is empty/],
    [['npm test', '   '], /stage 'implement' verify command at position 1 is empty/],
    [['npm test', 42], /stage 'implement' verify command at position 1 is not a string/],
    [Array.from({ length: 9 }, (_, index) => `make target-${index}`), /stage 'implement' lists 9 verify commands; at most 8 are allowed/],
    [['x'.repeat(300)], /stage 'implement' verify command at position 0 is 300 characters long/],
    ['npm test', /stage 'implement' has verify commands that are not an array/],
  ]) {
    const result = refused(value)
    assert.equal(result.ok, false)
    assert.ok(result.errors.some(message => pattern.test(message)), `expected ${pattern} in ${JSON.stringify(result.errors)}`)
  }
  // The boundary shape is accepted: eight commands, each shorter than 300.
  assert.equal(refused(Array.from({ length: 8 }, (_, index) => `make target-${index}`)).ok, true)
  assert.equal(refused(['x'.repeat(299)]).ok, true)
  // A stage that omits verify entirely keeps the old behaviour.
  assert.equal(validatePlan({ stages: [{ id: 'implement', role: 'coder', gate: 'report' }] }).ok, true)
})

test('a measured record without a command or an integer exit code is refused', () => {
  assert.throws(() => measuredEvidence({ exitCode: 0 }), /needs the command/)
  assert.throws(() => measuredEvidence({ command: 'npm test' }), /integer exit code/)
  assert.throws(() => measuredEvidence({ command: 'npm test', exitCode: '0' }), /integer exit code/)
})
