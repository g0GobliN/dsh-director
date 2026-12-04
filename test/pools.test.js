/**
 * Per-workspace worker pools (goal6 §3, §18.1). Two workspaces share one
 * roster, one home and one process, and still schedule independently: a full
 * pool in one must never refuse or delay a slot in the other.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { WorkspaceHub } from '../lib/hub.js'
import { canonicalRoot, workspaceId } from '../lib/workspace.js'

const roots = []
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

const homeRoot = label => {
  const dir = mkdtempSync(join(tmpdir(), `director-pools-${label}-`))
  roots.push(dir)
  return canonicalRoot(dir)
}

const folder = label => {
  const dir = mkdtempSync(join(tmpdir(), `director-pools-ws-${label}-`))
  roots.push(dir)
  mkdirSync(join(dir, '.git'))
  return canonicalRoot(dir)
}

const scope = root => ({ workspaceId: workspaceId(root), workspaceRoot: root, repositoryRoot: root })

function pair(label) {
  const root = homeRoot(label)
  const left = folder(`${label}-left`)
  const right = folder(`${label}-right`)
  const hub = new WorkspaceHub({ root })
  return { root, hub, left, right, a: hub.get(scope(left)), b: hub.get(scope(right)) }
}

test('two workspaces fill their own pool and never each other', () => {
  const { a, b, left, right } = pair('independent')
  a.updateConfig({ maxWorkers: 2 }, 'owner')
  b.updateConfig({ maxWorkers: 1 }, 'owner')

  const aOne = a.addTask({ subject: 'Left one', status: 'QUEUED' })
  const aTwo = a.addTask({ subject: 'Left two', status: 'QUEUED' })
  const bOne = b.addTask({ subject: 'Right one', status: 'QUEUED' })

  assert.equal(a.acquire({ agentId: 'coder', taskId: aOne.id }).ok, true)
  assert.equal(b.acquire({ agentId: 'coder', taskId: bOne.id }).ok, true)
  assert.equal(a.availableSlots(), 1, 'the left pool still has its second slot')
  assert.equal(b.availableSlots(), 0, 'the right pool is full at its own limit')

  const refused = b.acquire({ agentId: 'qa', taskId: b.addTask({ subject: 'Right two', status: 'QUEUED' }).id })
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, 'worker-limit-reached')
  assert.equal(refused.active, 1, 'the refusal counts only this workspace')
  assert.equal(refused.max, 1)

  assert.equal(a.acquire({ agentId: 'qa', taskId: aTwo.id }).ok, true, 'the full right pool does not refuse the left')
  assert.equal(a.activeWorkers().length, 2)
  assert.equal(b.activeWorkers().length, 1)

  // The roster is shared; the slots are not.
  assert.deepEqual(
    a.listAgents().map(agent => agent.id).sort(),
    b.listAgents().map(agent => agent.id).sort(),
  )
  assert.notEqual(workspaceId(left), workspaceId(right))
})

test('a queued task waits in its own queue only', () => {
  const { a, b } = pair('queue')
  a.updateConfig({ maxWorkers: 1 }, 'owner')
  b.updateConfig({ maxWorkers: 1 }, 'owner')
  const aTask = a.addTask({ subject: 'Left queued', status: 'QUEUED' })
  const bTask = b.addTask({ subject: 'Right queued', status: 'QUEUED' })

  assert.equal(a.nextQueued().id, aTask.id)
  assert.equal(b.nextQueued().id, bTask.id, 'the left queue never leaks into the right one')

  // `acquire` only takes the slot; moving the task out of the queue is the
  // dispatcher's step, and the test states that contract explicitly.
  assert.equal(a.acquire({ agentId: 'coder', taskId: aTask.id }).ok, true)
  a.updateTask(aTask.id, { status: 'RUNNING' }, 'owner')
  assert.equal(a.nextQueued(), null, 'a started task is no longer queued')
  assert.equal(b.nextQueued().id, bTask.id, 'the right queue is untouched by the left start')
})

test('releasing a worker frees only the pool it occupied', () => {
  const { a, b } = pair('release')
  a.updateConfig({ maxWorkers: 1 }, 'owner')
  b.updateConfig({ maxWorkers: 1 }, 'owner')
  const aTask = a.addTask({ subject: 'Left', status: 'RUNNING' })
  const bTask = b.addTask({ subject: 'Right', status: 'RUNNING' })
  const aWorker = a.acquire({ agentId: 'coder', taskId: aTask.id }).worker
  const bWorker = b.acquire({ agentId: 'coder', taskId: bTask.id }).worker

  assert.equal(aWorker.workspaceId, a.workspace.id, 'the worker names the pool it occupies')
  assert.equal(a.release(aWorker.id, 'COMPLETED').released, true)
  assert.equal(a.availableSlots(), 1, 'the released slot is back')
  assert.equal(b.availableSlots(), 0, 'the other pool never gained a slot')
  assert.equal(b.activeWorkers()[0].id, bWorker.id)
})

test('a dependency completed in another workspace does not release a local task', () => {
  const { a, b } = pair('dependency')
  const shared = a.addTask({ subject: 'Left dependency', status: 'QUEUED' })
  // The dependency id exists nowhere in the right workspace, so the right task
  // must stay blocked: dependencies never resolve across a workspace boundary.
  const blocked = b.addTask({ subject: 'Right blocked', status: 'QUEUED' })
  blocked.dependencies = [shared.id]
  b.saveTask(blocked)

  assert.equal(b.nextQueued(), null, 'an unknown dependency keeps the task waiting')
  a.updateTask(shared.id, { status: 'COMPLETED' }, 'owner')
  assert.equal(b.nextQueued(), null, 'completing it elsewhere changes nothing here')
})
