/**
 * Self-improvement ledger tests: proposals are evidence-backed, bounded, and
 * reversible; policy keys and the worker ceiling cannot be changed by the
 * company itself.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCompany } from '../lib/core.js'
import { createImprover } from '../lib/improve.js'

const homes = []
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

function fixture(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'director-improve-'))
  homes.push(home)
  const company = createCompany({ home })
  if (overrides.maxWorkers) company.updateConfig({ maxWorkers: overrides.maxWorkers })
  const improver = createImprover({ home, company, config: () => company.config })
  return { home, company, improver }
}

test('a lesson is proposed, applied to company memory and recorded', () => {
  const { company, improver } = fixture()
  const record = improver.propose({
    kind: 'lesson',
    title: 'State the verification command',
    rationale: 'Two failures came from vague acceptance criteria.',
    patch: { scope: 'company', text: 'Always name the exact command that proves the task.' },
  })
  assert.equal(record.status, 'proposed')
  const applied = improver.apply(record.id)
  assert.equal(applied.status, 'applied')
  assert.match(company.readMemory('company', null), /exact command that proves the task/)
  assert.equal(improver.list().length, 1)
})

test('an agent change captures the previous text and reverts', () => {
  const { company, improver } = fixture()
  const before = company.getAgent('coder').soul
  const record = improver.propose({
    kind: 'agent',
    title: 'Tighten the coder soul',
    patch: { agentId: 'coder', soul: 'Evidence first. No claim without a command and its output.' },
  })
  improver.apply(record.id)
  assert.match(company.getAgent('coder').soul, /Evidence first/)
  const reverted = improver.revert(record.id)
  assert.equal(reverted.status, 'reverted')
  assert.equal(company.getAgent('coder').soul, before)
})

test('the company cannot change policy, guards or the worker ceiling', () => {
  const { improver } = fixture()
  assert.throws(() => improver.propose({ kind: 'config', title: 'Disable the guard', patch: { patch: { enforceGlobalSpawn: false } } }), /cannot change/)
  assert.throws(() => improver.propose({ kind: 'config', title: 'Auto merge', patch: { patch: { mergePolicy: 'auto' } } }), /cannot change/)
  assert.throws(() => improver.propose({ kind: 'config', title: 'Huge pool', patch: { patch: { maxWorkers: 99 } } }), /between 1 and 8/)
  assert.throws(() => improver.propose({ kind: 'agent', title: 'Unknown field', patch: { agentId: 'coder', permissions: {} } }), /cannot change/)
  assert.throws(() => improver.propose({ kind: 'nonsense', title: 'Bad kind' }), /unknown improvement kind/)
})

test('a bounded config change applies and reverts', () => {
  const { company, improver } = fixture()
  const record = improver.propose({ kind: 'config', title: 'Raise the pool', patch: { patch: { maxWorkers: 3 } } })
  improver.apply(record.id)
  assert.equal(company.config.maxWorkers, 3)
  improver.revert(record.id)
  assert.equal(company.config.maxWorkers, 2)
})

test('review turns a failed task into an applied lesson', () => {
  const { company, improver } = fixture()
  const task = company.addTask({ subject: 'Fix the login bug', acceptance: ['tests pass'] }, 'ceo')
  company.updateTask(task.id, { status: 'FAILED', blocker: 'migration missing' }, 'ceo')
  const created = improver.review()
  assert.ok(created.length >= 1)
  const lesson = created.find(item => item.key === `failed:${task.id}`)
  assert.ok(lesson, 'a lesson was created for the failed task')
  assert.equal(lesson.status, 'applied', 'lessons apply automatically')
  assert.match(company.readMemory('company', null), /migration missing/)
})

test('review proposes raising the limit only when the queue is saturated', () => {
  const { company, improver } = fixture({ maxWorkers: 1 })
  const busy = company.addTask({ subject: 'Running work', status: 'RUNNING' }, 'ceo')
  company.acquire({ agentId: 'coder', taskId: busy.id, sessionId: 's1' })
  const queued = company.addTask({ subject: 'Queued work' }, 'ceo')
  company.updateTask(queued.id, { status: 'QUEUED' }, 'ceo')
  const created = improver.review()
  const proposal = created.find(item => item.key === 'queue-saturation')
  assert.ok(proposal, 'a saturated queue produces a proposal')
  assert.equal(proposal.status, 'proposed', 'the limit is not raised without a decision')
  assert.equal(proposal.patch.patch.maxWorkers, 2)
})

test('duplicates are not proposed twice and open proposals are capped', () => {
  const { company, improver } = fixture()
  const first = improver.propose({ kind: 'lesson', title: 'One', key: 'same', patch: { text: 'remember this' } })
  const second = improver.propose({ kind: 'lesson', title: 'One again', key: 'same', patch: { text: 'remember this' } })
  assert.equal(first.id, second.id)

  improver.reject(first.id, 'duplicate probe closed')
  company.updateConfig({ selfImprove: { ...company.config.selfImprove, maxOpen: 1 } })
  improver.propose({ kind: 'lesson', title: 'A', key: 'a', patch: { text: 'a' } })
  assert.throws(() => improver.propose({ kind: 'lesson', title: 'B', key: 'b', patch: { text: 'b' } }), /too many open improvements/)
})

test('rejecting a proposal leaves the company untouched', () => {
  const { company, improver } = fixture()
  const before = company.getAgent('qa').soul
  const record = improver.propose({ kind: 'agent', title: 'Change QA', patch: { agentId: 'qa', soul: 'changed' } })
  improver.reject(record.id, 'not evidence-backed')
  assert.equal(record.status, 'proposed')
  const stored = improver.get(record.id)
  assert.equal(stored.status, 'rejected')
  assert.equal(company.getAgent('qa').soul, before)
})
