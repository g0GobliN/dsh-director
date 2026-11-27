import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompany } from '../lib/core.js'
import { ceoSection, workerPrompt } from '../lib/prompt.js'

function workspace() {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  const company = createCompany({ home })
  return { home, company, dispose: () => rmSync(home, { recursive: true, force: true }) }
}

test('default worker limit is two and persists across reloads', () => {
  const { home, company, dispose } = workspace()
  try {
    assert.equal(company.config.maxWorkers, 2)
    company.updateConfig({ maxWorkers: 4 })
    const reloaded = createCompany({ home })
    assert.equal(reloaded.config.maxWorkers, 4)
  } finally {
    dispose()
  }
})

test('slots are atomic: two workers run, a third is denied', () => {
  const { company, dispose } = workspace()
  try {
    const first = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't1' })
    const second = company.acquire({ agentId: 'qa', sessionId: 's1', taskId: 't2' })
    const third = company.acquire({ agentId: 'architect', sessionId: 's1', taskId: 't3' })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(third.ok, false)
    assert.equal(third.reason, 'worker-limit-reached')
    assert.equal(company.availableSlots(), 0)
    company.release(first.worker.id)
    assert.equal(company.availableSlots(), 1)
    const retry = company.acquire({ agentId: 'architect', sessionId: 's1', taskId: 't3' })
    assert.equal(retry.ok, true)
  } finally {
    dispose()
  }
})

test('duplicate assignment of the same agent in one session is refused', () => {
  const { company, dispose } = workspace()
  try {
    assert.equal(company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't1' }).ok, true)
    const duplicate = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't2' })
    assert.equal(duplicate.ok, false)
    assert.equal(duplicate.reason, 'duplicate-assignment')
  } finally {
    dispose()
  }
})

test('queued tasks start when the limit rises and respect priority', () => {
  const { company, dispose } = workspace()
  try {
    const first = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't1' })
    const low = company.addTask({ subject: 'low', assignee: 'qa', status: 'QUEUED', priority: 'low' })
    const high = company.addTask({ subject: 'high', assignee: 'architect', status: 'QUEUED', priority: 'high' })
    assert.equal(company.nextQueued().id, high.id)
    company.release(first.worker.id)
    company.updateConfig({ maxWorkers: 1 })
    assert.equal(company.nextQueued().id, high.id)
    assert.equal(company.availableSlots(), 1)
    // the setter rejects invalid values, so the previous valid limit is kept
    assert.throws(() => company.updateConfig({ maxWorkers: 0 }), /maxWorkers/)
    assert.equal(company.config.maxWorkers, 1)
    assert.ok(low.id)
  } finally {
    dispose()
  }
})

test('lowering the limit keeps running workers until they finish', () => {
  const { company, dispose } = workspace()
  try {
    const a = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't1' })
    const b = company.acquire({ agentId: 'qa', sessionId: 's1', taskId: 't2' })
    assert.equal(company.availableSlots(), 0)
    company.updateConfig({ maxWorkers: 1 })
    assert.equal(company.activeWorkers().length, 2)
    assert.equal(company.availableSlots(), 0)
    company.release(a.worker.id)
    assert.equal(company.availableSlots(), 0)
    company.release(b.worker.id)
    assert.equal(company.availableSlots(), 1)
  } finally {
    dispose()
  }
})

test('worker slots are released by child id and stale detection works', () => {
  const { company, dispose } = workspace()
  try {
    const acquired = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't1' })
    company.attachChild(acquired.worker.id, 'child-1')
    const released = company.releaseByChild('child-1', { status: 'completed' })
    assert.equal(released.released, true)
    assert.equal(company.activeWorkers().length, 0)
    const second = company.acquire({ agentId: 'qa', sessionId: 's1', taskId: 't2' })
    assert.equal(company.staleWorkers().length, 0)
    company.workers.active.find(worker => worker.id === second.worker.id).heartbeatAt = new Date(Date.now() - 10 * 60_000).toISOString()
    assert.equal(company.staleWorkers().length, 1)
    company.markStale(second.worker.id, 'test')
    assert.equal(company.activeWorkers().length, 0)
  } finally {
    dispose()
  }
})

test('agents can be created, edited, cloned and deleted; the CEO is protected', () => {
  const { company, dispose } = workspace()
  try {
    const created = company.createAgent({ id: 'docs', name: 'Documentation Writer', role: 'Docs' })
    assert.equal(company.getAgent('docs').name, 'Documentation Writer')
    company.updateAgent('docs', { soul: 'Write for the reader.' })
    assert.equal(company.getAgent('docs').soul, 'Write for the reader.')
    assert.equal(company.getAgent('docs').history.length >= 2, true)
    const cloned = company.cloneAgent('docs', { id: 'docs-2', name: 'Docs 2' })
    assert.equal(cloned.id, 'docs-2')
    company.deleteAgent('docs-2', 'test')
    assert.equal(company.getAgent('docs-2'), null)
    assert.throws(() => company.deleteAgent('ceo', 'test'), /protected system agent/)
    assert.throws(() => company.updateAgent('ceo', { enabled: false }, 'test'), /cannot be disabled/)
    assert.equal(created.enabled, true)
  } finally {
    dispose()
  }
})

test('agent edits survive reload and keep version history', () => {
  const { home, company, dispose } = workspace()
  try {
    company.updateAgent('coder', { instructions: 'Always run the tests.' })
    const reloaded = createCompany({ home })
    assert.equal(reloaded.getAgent('coder').instructions, 'Always run the tests.')
    assert.equal(reloaded.getAgent('coder').revision >= 2, true)
  } finally {
    dispose()
  }
})

test('memory scopes are isolated and versioned', () => {
  const { home, company, dispose } = workspace()
  try {
    company.writeMemory('project', 'alpha', 'alpha memory')
    company.writeMemory('project', 'beta', 'beta memory')
    company.writeMemory('agent', 'coder', 'coder memory')
    company.writeMemory('company', null, 'standards')
    assert.equal(company.readMemory('project', 'alpha'), 'alpha memory')
    assert.equal(company.readMemory('project', 'beta'), 'beta memory')
    assert.equal(company.readMemory('agent', 'coder'), 'coder memory')
    company.writeMemory('project', 'alpha', 'alpha v2')
    const history = join(home, 'history')
    assert.equal(existsSync(history), true)
    company.appendMemory('company', null, 'new rule')
    assert.match(company.readMemory('company', null), /new rule/)
    assert.doesNotMatch(company.readMemory('project', 'beta'), /new rule/)
  } finally {
    dispose()
  }
})

test('tasks enforce dependencies and record completion', () => {
  const { company, dispose } = workspace()
  try {
    const first = company.addTask({ subject: 'first' })
    const second = company.addTask({ subject: 'second', dependencies: [first.id] })
    assert.equal(company.readyTasks().some(task => task.id === second.id), false)
    company.updateTask(first.id, { status: 'COMPLETED' })
    assert.equal(company.readyTasks().some(task => task.id === second.id), true)
    company.updateTask(second.id, { status: 'REVIEW_REQUIRED', report: 'done' })
    assert.equal(company.getTask(second.id).report, 'done')
  } finally {
    dispose()
  }
})

test('interrupted runs return to the queue on reload', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const company = createCompany({ home })
    const task = company.addTask({ subject: 'interrupted', status: 'RUNNING', sessionId: 's1' })
    assert.equal(company.getTask(task.id).status, 'RUNNING')
    const recovered = createCompany({ home })
    assert.equal(recovered.getTask(task.id).status, 'QUEUED')
    assert.equal(recovered.getTask(task.id).blocker, 'recovered-interrupted-run')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the event log records decisions and survives reload', () => {
  const { home, company, dispose } = workspace()
  try {
    company.updateConfig({ maxWorkers: 3 })
    company.createAgent({ id: 'perf', name: 'Performance Engineer', role: 'Performance' })
    const events = company.listEvents(10)
    assert.equal(events.some(event => event.type === 'config/updated'), true)
    assert.equal(events.some(event => event.type === 'agent/created'), true)
    const reloaded = createCompany({ home })
    assert.equal(readFileSync(join(home, 'events.jsonl'), 'utf8').length > 0, true)
    assert.equal(reloaded.config.maxWorkers, 3)
  } finally {
    dispose()
  }
})

test('CEO prompt names the roster, the limit and the no-bypass rule', () => {
  const { company, dispose } = workspace()
  try {
    const text = ceoSection(company, 'session-1')
    assert.match(text, /maximum|at most 2/i)
    assert.match(text, /director_spawn/)
    assert.match(text, /coder/)
    assert.match(text, /never.*subagent/i)
  } finally {
    dispose()
  }
})

test('worker prompt carries identity, soul, acceptance and the report format', () => {
  const { company, dispose } = workspace()
  try {
    company.writeMemory('agent', 'coder', 'project uses pnpm')
    const agent = company.getAgent('coder')
    const task = company.addTask({ subject: 'Fix auth', description: 'Fix the token refresh path', acceptance: ['tests pass'], files: ['auth.ts'] })
    const text = workerPrompt(company, agent, task)
    assert.match(text, /Senior Software Engineer/)
    assert.match(text, /project uses pnpm/)
    assert.match(text, /Fix the token refresh path/)
    assert.match(text, /Acceptance criteria/)
    assert.match(text, /Required report/)
  } finally {
    dispose()
  }
})
