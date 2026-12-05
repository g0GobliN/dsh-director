import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Company, createCompany, migrateHome, readJson } from '../lib/core.js'
import { jsonSafe } from '../lib/json.js'
import { cardNote } from '../lib/kanban.js'
import { ceoSection, workerPrompt } from '../lib/prompt.js'

function workspace({ tasks = [] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  const company = createCompany({ home })
  // A slot may only be reserved for a task the store holds, so a test that
  // speaks about tasks seeds them by id.
  for (const id of tasks) company.addTask({ id, subject: `task ${id}`, status: 'RUNNING' })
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
  const { company, dispose } = workspace({ tasks: ['t1', 't2', 't3', 't4'] })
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
  const { company, dispose } = workspace({ tasks: ['t1', 't2', 't3', 't4'] })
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
  const { company, dispose } = workspace({ tasks: ['t1', 't2', 't3', 't4'] })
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
  const { company, dispose } = workspace({ tasks: ['t1', 't2', 't3', 't4'] })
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
  const { company, dispose } = workspace({ tasks: ['t1', 't2', 't3', 't4'] })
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

// ---------------------------------------------------------------- admission #8

function clocked(home) {
  const state = { ms: Date.parse('2026-01-01T00:00:00.000Z') }
  const now = () => new Date(state.ms)
  return { state, now, company: createCompany({ home, now }) }
}

test('a heartbeating worker is never stale; a silent one is reconciled back to the queue', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Long run', assignee: 'coder', status: 'QUEUED' })
    const worker = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
    company.attachChild(worker.worker.id, 'child-1')
    // Progress keeps the slot: half a stale window elapses, then a heartbeat.
    state.ms += company.config.staleAfterMs / 2
    company.heartbeat(worker.worker.id)
    state.ms += company.config.staleAfterMs / 2 - 1000
    assert.deepEqual(company.staleWorkers(), [])
    // A reported task update is progress too, without any explicit heartbeat.
    state.ms += company.config.staleAfterMs - 1000
    company.updateTask(task.id, { report: 'still working' })
    assert.equal(company.staleWorkers().length, 0)
    // Silence past the window with no liveness source: the slot is reclaimed.
    state.ms += company.config.staleAfterMs + 1000
    assert.equal(company.staleWorkers().length, 1)
    const reconciled = company.reconcileWorkers()
    assert.equal(reconciled.length, 1)
    assert.equal(company.activeWorkers().length, 0)
    assert.equal(company.availableSlots(), company.config.maxWorkers)
    // The card never ran, so the reclaimed slot is not a failure: it keeps its
    // streak and only loses the lease.
    const queued = company.getTask(task.id)
    assert.equal(queued.status, 'QUEUED')
    assert.equal(queued.blocker, null)
    assert.equal(queued.consecutiveFailures, 0)
    assert.equal(queued.claimLock, null)
    assert.ok(company.listEvents(50).some(event => event.type === 'worker/exited'))
    // A second pass cannot release the same worker twice.
    assert.deepEqual(company.reconcileWorkers(), [])
    assert.equal(company.getTask(task.id).consecutiveFailures, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a live child is never reconciled, however old its heartbeat is', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Long child', assignee: 'coder', status: 'QUEUED' })
    const worker = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
    company.attachChild(worker.worker.id, 'child-live')
    state.ms += company.config.staleAfterMs * 10
    const reconciled = company.reconcileWorkers(item => item.childId === 'child-live' ? true : undefined)
    assert.deepEqual(reconciled, [])
    assert.equal(company.activeWorkers().length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('maxPerAgent defaults to one and queues a second worker for the same specialist', () => {
  const { company, dispose } = workspace({ tasks: ['t1', 't2', 't3', 't4'] })
  try {
    assert.equal(company.config.maxPerAgent, 1)
    const first = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: 't1' })
    assert.equal(first.ok, true)
    // Different session id, so this is the per-agent cap, not the duplicate guard.
    const capped = company.acquire({ agentId: 'coder', sessionId: 's2', taskId: 't2' })
    assert.equal(capped.ok, false)
    assert.equal(capped.reason, 'agent-limit-reached')
    const other = company.acquire({ agentId: 'qa', sessionId: 's1', taskId: 't3' })
    assert.equal(other.ok, true)
    assert.throws(() => company.updateConfig({ maxPerAgent: 0 }), /maxPerAgent must be an integer between 1 and 8/)
    assert.throws(() => company.updateConfig({ maxPerAgent: 9 }), /maxPerAgent must be an integer between 1 and 8/)
    company.updateConfig({ maxPerAgent: 2 })
    company.release(other.worker.id)
    const second = company.acquire({ agentId: 'coder', sessionId: 's3', taskId: 't4' })
    assert.equal(second.ok, true)
  } finally {
    dispose()
  }
})

// ---------------------------------------------------------------- failures #9

test('two consecutive failures block the task and nextQueued never returns it', () => {
  const { company, dispose } = workspace()
  try {
    const task = company.addTask({ subject: 'Fragile', assignee: 'coder', status: 'QUEUED' })
    assert.equal(company.nextQueued().id, task.id)
    company.updateTask(task.id, { status: 'FAILED', blocker: 'first boom' }, 'controller')
    assert.equal(company.getTask(task.id).consecutiveFailures, 1)
    // A retry keeps the streak: the blocker is not the owner's reset.
    company.updateTask(task.id, { status: 'QUEUED', blocker: 'retry' }, 'controller')
    assert.equal(company.getTask(task.id).consecutiveFailures, 1)
    assert.equal(company.nextQueued().id, task.id)
    company.updateTask(task.id, { status: 'FAILED', blocker: 'second boom' }, 'controller')
    const blocked = company.getTask(task.id)
    assert.equal(blocked.status, 'BLOCKED')
    assert.equal(blocked.blocker, 'failure-limit')
    assert.equal(blocked.consecutiveFailures, 2)
    assert.equal(company.nextQueued(), null)
    // An edit or a plain requeue at the limit is not new evidence of failure:
    // only a recorded failure transition can (re)block the card.
    company.updateTask(task.id, { report: 'owner note' }, 'owner')
    assert.equal(company.getTask(task.id).status, 'BLOCKED')
    assert.equal(company.getTask(task.id).consecutiveFailures, 2)
    company.updateTask(task.id, { status: 'QUEUED' }, 'owner')
    const requeued = company.getTask(task.id)
    assert.equal(requeued.status, 'QUEUED')
    assert.equal(requeued.consecutiveFailures, 2)
    // The owner's reset clears both the blocker and the streak.
    company.updateTask(task.id, { status: 'QUEUED', blocker: null }, 'owner')
    const reset = company.getTask(task.id)
    assert.equal(reset.status, 'QUEUED')
    assert.equal(reset.blocker, null)
    assert.equal(reset.consecutiveFailures, 0)
    assert.equal(company.nextQueued().id, task.id)
    // A success resets the counter.
    company.updateTask(task.id, { status: 'FAILED' }, 'controller')
    assert.equal(company.getTask(task.id).consecutiveFailures, 1)
    company.updateTask(task.id, { status: 'COMPLETED' }, 'owner')
    assert.equal(company.getTask(task.id).consecutiveFailures, 0)
    assert.throws(() => company.updateConfig({ failureLimit: 11 }), /failureLimit must be an integer between 1 and 10/)
    assert.throws(() => company.updateConfig({ failureLimit: 0 }), /failureLimit must be an integer between 1 and 10/)
  } finally {
    dispose()
  }
})

test('reconcile counts a failure only for a card that was actually RUNNING', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const neverRan = company.addTask({ subject: 'Never ran', assignee: 'coder', status: 'QUEUED' })
    const ranOnce = company.addTask({ subject: 'Ran once', assignee: 'qa', status: 'QUEUED' })
    const a = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: neverRan.id })
    company.attachChild(a.worker.id, 'child-a')
    company.updateTask(ranOnce.id, { status: 'RUNNING', sessionId: 's2' })
    const b = company.acquire({ agentId: 'qa', sessionId: 's2', taskId: ranOnce.id })
    company.attachChild(b.worker.id, 'child-b')
    state.ms += company.config.staleAfterMs + 1000
    assert.equal(company.reconcileWorkers().length, 2)
    const queued = company.getTask(neverRan.id)
    assert.equal(queued.status, 'QUEUED')
    assert.equal(queued.consecutiveFailures, 0)
    assert.equal(queued.blocker, null)
    const failed = company.getTask(ranOnce.id)
    assert.equal(failed.status, 'QUEUED')
    assert.equal(failed.consecutiveFailures, 1)
    assert.equal(failed.blocker, 'worker-exited')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a child that dies at the limit blocks the task instead of requeueing it', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Dies twice', assignee: 'coder', status: 'QUEUED' })
    for (let attempt = 0; attempt < company.config.failureLimit; attempt += 1) {
      const worker = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
      company.attachChild(worker.worker.id, `child-${attempt}`)
      company.updateTask(task.id, { status: 'RUNNING' })
      state.ms += company.config.staleAfterMs + 1000
      company.reconcileWorkers()
    }
    const dead = company.getTask(task.id)
    assert.equal(dead.consecutiveFailures, company.config.failureLimit)
    assert.equal(dead.status, 'BLOCKED')
    assert.equal(dead.blocker, 'failure-limit')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------- claim lease #10

test('two concurrent claims on one free task: exactly one wins the exclusive lock', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const first = createCompany({ home })
    const second = createCompany({ home })
    const task = first.addTask({ subject: 'Only once', assignee: 'coder', status: 'QUEUED' })
    // Both pumps read the same free task before either writes: the lock file,
    // not the task record, decides who wins.
    const [a, b] = await Promise.all([
      first.claimTask(task.id, 'lock-a'),
      second.claimTask(task.id, 'lock-b'),
    ])
    const winners = [a, b].filter(result => result === true)
    assert.equal(winners.length, 1)
    const loser = a === true ? b : a
    assert.equal(loser.ok, false)
    assert.equal(loser.reason, 'claim-held')
    const winner = a === true ? first : second
    const held = winner.getTask(task.id)
    assert.equal(held.claimLock, a === true ? 'lock-a' : 'lock-b')
    assert.equal(winner.listEvents(50).filter(event => event.type === 'claim/acquired').length, 1)
    // A writer that saved a task copy read before the claim cannot hand it out
    // again: the exclusive lock file is still there.
    const taskFile = join(home, 'tasks', `${task.id}.json`)
    let stale = null
    try {
      stale = JSON.parse(readFileSync(taskFile, 'utf8'))
    } catch (error) {
      assert.fail(`the published task record is not valid JSON: ${error.message}`)
    }
    writeFileSync(taskFile, JSON.stringify({ ...stale, claimLock: null, claimExpires: null }, null, 2))
    const third = await first.claimTask(task.id, 'lock-c')
    assert.equal(third.reason, 'claim-held')
    // Releasing by the wrong id is refused; the owner can hand it over.
    assert.equal(winner.releaseClaim(task.id, 'lock-wrong'), false)
    assert.equal((await first.claimTask(task.id, 'lock-c')).reason, 'claim-held')
    assert.equal(winner.releaseClaim(task.id, held.claimLock), true)
    assert.equal(await first.claimTask(task.id, 'lock-c'), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an expired claim is reclaimable and the takeover is logged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const other = createCompany({ home, now: () => new Date(state.ms) })
    const task = company.addTask({ subject: 'Lease', assignee: 'coder', status: 'QUEUED' })
    assert.equal(await company.claimTask(task.id, 'lock-a'), true)
    state.ms += company.config.claimTtlMs + 1000
    assert.equal(await other.claimTask(task.id, 'lock-b'), true)
    assert.equal(other.getTask(task.id).claimLock, 'lock-b')
    assert.ok(other.listEvents(50).some(event => event.type === 'claim/expired'))
    assert.ok(other.listEvents(50).some(event => event.type === 'claim/acquired'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a third writer that wins the takeover gap is reported and its lock stays', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Gap race', assignee: 'coder', status: 'QUEUED' })
    assert.equal(await company.claimTask(task.id, 'lock-old'), true)
    const lockFile = join(home, 'claims', `${task.id}.lock`)
    state.ms += company.config.claimTtlMs + 1000
    // The takeover renames the expired lock aside. Before its replacement
    // create, a third writer claims that gap; the answer must be a fresh read
    // naming the third writer, not a retry drawn from the takeover budget.
    let raced = false
    const log = company.logEvent.bind(company)
    company.logEvent = (type, data, actor) => {
      if (type === 'claim/expired' && data.lockId === 'lock-new' && !raced) {
        raced = true
        writeFileSync(lockFile, `${JSON.stringify({ lockId: 'lock-third', expires: state.ms + company.config.claimTtlMs })}\n`)
      }
      return log(type, data, actor)
    }
    const claim = await company.claimTask(task.id, 'lock-new')
    assert.equal(raced, true)
    assert.equal(claim.ok, false)
    assert.equal(claim.reason, 'claim-held')
    assert.equal(claim.heldBy, 'lock-third')
    // The loser must not have removed the winner's lock file.
    assert.equal(existsSync(lockFile), true)
    assert.equal(readJson(lockFile, null)?.lockId, 'lock-third')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an exhausted takeover budget never answers claim-held without a lock file', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Budget race', assignee: 'coder', status: 'QUEUED' })
    assert.equal(await company.claimTask(task.id, 'lock-old'), true)
    const lockFile = join(home, 'claims', `${task.id}.lock`)
    state.ms += company.config.claimTtlMs + 1000
    // A competing writer keeps re-creating an already expired lease, so every
    // iteration consumes the budget; after the last rename nobody does. The
    // claim must still end with a lock file on disk, never a bare "held".
    let expiries = 0
    const log = company.logEvent.bind(company)
    company.logEvent = (type, data, actor) => {
      if (type === 'claim/expired' && data.lockId === 'lock-new' && ++expiries < 4) {
        writeFileSync(lockFile, `${JSON.stringify({ lockId: `stale-${expiries}`, expires: state.ms - 1000 })}\n`)
      }
      return log(type, data, actor)
    }
    const claim = await company.claimTask(task.id, 'lock-new')
    if (claim === true) {
      assert.equal(readJson(lockFile, null)?.lockId, 'lock-new')
    } else {
      assert.equal(claim.reason, 'claim-held')
      assert.equal(existsSync(lockFile), true)
      assert.equal(readJson(lockFile, null)?.lockId, `stale-${expiries}`)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a stale terminal update keeps the live holder lease', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { company } = clocked(home)
    const task = company.addTask({ subject: 'Live lease', assignee: 'coder', status: 'QUEUED' })
    assert.equal(await company.claimTask(task.id, 'lock-live'), true)
    const lockFile = join(home, 'claims', `${task.id}.lock`)
    // A caller that read the card before the claim reports a terminal outcome:
    // it does not hold the lease, so it must clear nothing.
    company.updateTask(task.id, { status: 'COMPLETED' }, 'controller', 'lock-stale')
    assert.equal(company.getTask(task.id).claimLock, 'lock-live')
    assert.equal(readJson(lockFile, null)?.lockId, 'lock-live')
    // The holder itself may still drop it.
    assert.equal(company.releaseClaim(task.id, 'lock-live'), true)
    assert.equal(company.getTask(task.id).claimLock, null)
    assert.equal(existsSync(lockFile), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('reconcile skips a worker with no lock id and never clears the newer lease', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Handover', assignee: 'coder', status: 'QUEUED' })
    // A dead reservation admitted before the lease existed carries no lock id.
    const dead = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
    company.attachChild(dead.worker.id, 'child-dead')
    // A newer worker owns the card now.
    assert.equal(await company.claimTask(task.id, 'lock-new'), true)
    const live = company.acquire({ agentId: 'qa', sessionId: 's2', taskId: task.id, claimLock: 'lock-new' })
    assert.equal(live.ok, true)
    const lockFile = join(home, 'claims', `${task.id}.lock`)
    state.ms += company.config.staleAfterMs + 1000
    const reconciled = company.reconcileWorkers(item => item.childId === 'child-dead' ? false : true)
    assert.equal(reconciled.length, 1)
    assert.equal(company.getTask(task.id).claimLock, 'lock-new')
    assert.equal(readJson(lockFile, null)?.lockId, 'lock-new')
    // A release without an owner id is refused, never applied to live work.
    assert.equal(company.releaseClaim(task.id), false)
    assert.equal(existsSync(lockFile), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the kanban card note carries the failure count when there is one', () => {
  const note = cardNote({ id: 't1', subject: 'Fragile', consecutiveFailures: 2, blocker: 'failure-limit' })
  assert.match(note, /^Failures: 2$/m)
  assert.match(note, /\*\*Blocker\*\*: failure-limit/)
  assert.doesNotMatch(cardNote({ id: 't2', subject: 'Fine', consecutiveFailures: 0 }), /Failures:/)
})

test('jsonSafe projects a value onto lossless JSON (issue #7)', () => {
  const reply = {
    id: undefined,
    missing: undefined,
    ratio: Number.NaN,
    limit: Number.POSITIVE_INFINITY,
    when: new Date('2026-01-02T03:04:05.000Z'),
    big: 12n,
    flag: false,
    nested: { keep: 1, gone: undefined },
    list: [1, undefined, Number.NEGATIVE_INFINITY],
    instance: new (class Reply { constructor() { this.named = 'value' } })(),
  }
  const safe = jsonSafe(reply)
  assert.deepEqual(JSON.parse(JSON.stringify(safe)), safe)
  // "no value" is omitted, not turned into a null the caller never stored.
  assert.equal('id' in safe, false)
  assert.equal('missing' in safe, false)
  assert.equal(safe.ratio, null)
  assert.equal(safe.limit, null)
  assert.equal(safe.when, '2026-01-02T03:04:05.000Z')
  assert.equal(safe.big, '12')
  assert.equal(safe.flag, false)
  assert.deepEqual(safe.nested, { keep: 1 })
  assert.deepEqual(safe.list, [1, null, null])
  assert.deepEqual(safe.instance, { named: 'value' })
})

test('jsonSafe marks a cycle instead of recursing (issue #7)', () => {
  const loop = { name: 'loop' }
  loop.self = loop
  const safe = jsonSafe(loop)
  assert.deepEqual(JSON.parse(JSON.stringify(safe)), safe)
  assert.equal(safe.self, '[Circular]')
})

test('a scope-level memory entry keeps its path for a missing id (issue #7)', () => {
  const { home, company, dispose } = workspace()
  try {
    company.writeMemory('ceo', undefined, 'worker-model=inherit', 'ceo')
    assert.equal(readFileSync(join(home, 'memory', 'ceo.md'), 'utf8'), 'worker-model=inherit')
    // `null` and `undefined` select the same file, so a previous write is read.
    company.writeMemory('project', null, 'first', 'ceo')
    assert.equal(company.readMemory('project', undefined), 'first')
    assert.equal(company.readMemory('project', null), 'first')
    company.writeMemory('project', undefined, 'second', 'ceo')
    assert.equal(company.readMemory('project'), 'second')
  } finally {
    dispose()
  }
})

test('the state directory migrates once and leaves the old tree alone', () => {
  const home = mkdtempSync(join(tmpdir(), 'sutra-orchestra-migrate-'))
  try {
    const old = join(home, 'director')
    mkdirSync(join(old, 'tasks'), { recursive: true })
    writeFileSync(join(old, 'tasks', 'task_1.json'), JSON.stringify({ id: 'task_1' }))
    const moved = migrateHome(old, join(home, 'sutra-orchestra'))
    assert.equal(moved, join(home, 'sutra-orchestra'))
    assert.equal(existsSync(join(moved, 'tasks', 'task_1.json')), true, 'the cards came across')
    assert.equal(existsSync(join(old, 'tasks', 'task_1.json')), true, 'the old tree stays as a fallback')
    assert.deepEqual(readdirSync(join(moved, '..')).filter(name => name.includes('partial')), [], 'no partial copy is left behind')
    writeFileSync(join(moved, 'after.txt'), 'x')
    assert.equal(migrateHome(old, join(home, 'sutra-orchestra')), join(home, 'sutra-orchestra'))
    assert.equal(existsSync(join(moved, 'after.txt')), true, 'an existing target is never overwritten')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a registry restored from disk is reclaimed after the grace period instead of holding both slots', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Orphaned child', assignee: 'coder', status: 'RUNNING' })
    const worker = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
    company.attachChild(worker.worker.id, 'child-gone')
    // A restart reads the same home: the child lived in the old process.
    const restarted = createCompany({ home, now: () => new Date(state.ms) })
    assert.equal(restarted.activeWorkers().length, 1)
    assert.equal(restarted.activeWorkers()[0].adopted, true)
    // Nothing renews an adopted heartbeat, so the grace period must end it.
    assert.deepEqual(restarted.reconcileWorkers(), [])
    state.ms += Company.ADOPTED_GRACE_MS + 1000
    const reclaimed = restarted.reconcileWorkers()
    assert.equal(reclaimed.length, 1)
    assert.equal(restarted.activeWorkers().length, 0)
    assert.equal(restarted.availableSlots(), restarted.config.maxWorkers)
    const requeued = restarted.getTask(task.id)
    assert.equal(requeued.status, 'QUEUED')
    assert.equal(requeued.consecutiveFailures, 1)
    assert.ok(restarted.listEvents(50).some(event => event.type === 'worker/exited'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a real progress event revives an adopted worker before the grace period ends', () => {
  const home = mkdtempSync(join(tmpdir(), 'director-test-'))
  try {
    const { state, company } = clocked(home)
    const task = company.addTask({ subject: 'Survived reload', assignee: 'coder', status: 'RUNNING' })
    const worker = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
    company.attachChild(worker.worker.id, 'child-alive')
    const restarted = createCompany({ home, now: () => new Date(state.ms) })
    const adopted = restarted.activeWorkers()[0]
    restarted.heartbeat(adopted.id)
    state.ms += Company.ADOPTED_GRACE_MS + 1000
    assert.deepEqual(restarted.reconcileWorkers(), [])
    assert.equal(restarted.activeWorkers().length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a finished or hand-edited card frees its slot without waiting for a heartbeat', () => {
  const { company, dispose } = workspace()
  try {
    const task = company.addTask({ subject: 'Already finished', assignee: 'coder', status: 'RUNNING' })
    const worker = company.acquire({ agentId: 'coder', sessionId: 's1', taskId: task.id })
    company.attachChild(worker.worker.id, 'child-1')
    company.updateTask(task.id, { status: 'COMPLETED' }, 'ceo')
    assert.equal(company.availableSlots(), company.config.maxWorkers - 1)
    const released = company.releaseClosedWorkers()
    assert.equal(released.length, 1)
    assert.equal(released[0].taskId, task.id)
    assert.equal(company.availableSlots(), company.config.maxWorkers)
    // A worker whose card was deleted is just as closed.
    const doomed = company.addTask({ subject: 'Deleted while running', assignee: 'qa', status: 'RUNNING' })
    const orphan = company.acquire({ agentId: 'qa', sessionId: 's2', taskId: doomed.id })
    assert.equal(orphan.ok, true)
    company.deleteTask(doomed.id)
    assert.equal(company.releaseClosedWorkers().length, 1)
    assert.equal(company.availableSlots(), company.config.maxWorkers)
  } finally {
    dispose()
  }
})
