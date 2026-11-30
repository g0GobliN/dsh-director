import test from 'node:test'
import assert from 'node:assert/strict'
import { evidenceFor, parseEvidence, passingEvidence, reviewEvidence } from '../lib/evidence.js'
import { defaultPlan } from '../lib/plan.js'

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
