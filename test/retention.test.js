/**
 * Retention tests (issue #46). The policy is pure, so the thresholds are tested
 * with fixed timestamps and an injected `now`; only the last case drives the
 * real plugin to prove that a purge reaches the store, the bridge and the event
 * stream.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { createCompany, writeJson } from '../lib/core.js'
import {
  DEFAULT_RETENTION_HOURS,
  PURGE_IDLE_AFTER_MS,
  PURGE_SWEEP_EVERY_MS,
  PURGE_TERMINAL_AFTER_MS,
  RETENTION_HOUR_OPTIONS,
  dueForSweep,
  lastTouched,
  purgeable,
  retentionHoursFrom,
  terminalAfterMsFrom,
} from '../lib/retention.js'

const HOUR = 60 * 60 * 1000
// A fixed instant: the policy must not depend on the wall clock.
const NOW = Date.UTC(2026, 11, 1, 0, 0, 0)

/**
 * A minimal plugin host: the tool registry, the hook surfaces `apply()` needs
 * and a recorder of the calls the plugin makes through the board bridge.
 */
function fakeHost() {
  const state = { tools: [], executed: [] }
  const ctx = {
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
      async execute({ calls }) {
        return {
          results: calls.map(call => {
            let args = {}
            try {
              args = JSON.parse(call.arguments)
            } catch {
              // A malformed payload is a test bug, not a reason to crash the
              // fake host; the caller's assertion reports the missing call.
            }
            state.executed.push({ name: call.name, args })
            return {
              callId: call.id,
              result: { isError: false, value: { cardId: args.id }, content: [] },
            }
          }),
        }
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: { section: () => () => {} },
    on() {},
    effect(fn) {
      fn()
    },
    webServer: { register: () => () => {} },
    subagents: { rootOf: agent => agent, async startActivation() { throw new Error('not used') } },
  }
  return { state, ctx }
}

function seededHome() {
  const home = mkdtempSync(join(tmpdir(), 'director-retention-'))
  const workspace = mkdtempSync(join(tmpdir(), 'director-retention-ws-'))
  homes.push(home, workspace)
  mkdirSync(join(home, 'agents'), { recursive: true })
  // Pin the seeded agents to a temporary workspace so the goal recorder never
  // appends to the checkout.
  for (const agent of createCompany({ home }).listAgents()) {
    writeJson(join(home, 'agents', `${agent.id}.json`), { ...agent, cwd: workspace })
  }
  return home
}

const homes = []
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

test('a 48h-old Done card is purged', () => {
  const task = { id: 'done', status: 'COMPLETED', completedAt: NOW - 48 * HOUR - 1 }
  const decision = purgeable([task], { now: NOW })
  assert.deepEqual(decision.purge, [{ id: 'done', reason: 'terminal', idleMs: 48 * HOUR + 1 }])
  assert.equal(decision.keep, 0)
})

test('a 47h-old Done card is kept', () => {
  // The newest timestamp wins: an old createdAt must not make the card look
  // older than its completion.
  const task = { id: 'fresh', status: 'COMPLETED', createdAt: NOW - 100 * HOUR, completedAt: NOW - 47 * HOUR }
  const decision = purgeable([task], { now: NOW })
  assert.deepEqual(decision.purge, [])
  assert.equal(decision.keep, 1)
  assert.equal(lastTouched(task), NOW - 47 * HOUR)
  // A card that cannot be dated is never deleted: deleting what cannot be
  // dated risks deleting what is still in use.
  const undated = { id: 'undated', status: 'COMPLETED' }
  assert.deepEqual(purgeable([undated], { now: NOW }), { purge: [], keep: 1 })
})

test('a 96h-old PENDING card is purged', () => {
  const task = { id: 'abandoned', status: 'PENDING', updatedAt: NOW - 96 * HOUR - 1 }
  const decision = purgeable([task], { now: NOW })
  assert.deepEqual(decision.purge, [{ id: 'abandoned', reason: 'idle', idleMs: 96 * HOUR + 1 }])
  assert.equal(decision.keep, 0)
})

test('a 120h-old RUNNING card is kept', () => {
  const task = { id: 'working', status: 'RUNNING', startedAt: NOW - 120 * HOUR }
  const decision = purgeable([task], { now: NOW })
  assert.deepEqual(decision.purge, [])
  assert.equal(decision.keep, 1)
})

test('the sweep is throttled to once per sweepEveryMs', () => {
  assert.equal(dueForSweep(0, NOW, PURGE_SWEEP_EVERY_MS), true, 'a company that never swept is due')
  assert.equal(dueForSweep(NOW - PURGE_SWEEP_EVERY_MS + 1, NOW, PURGE_SWEEP_EVERY_MS), false)
  assert.equal(dueForSweep(NOW - PURGE_SWEEP_EVERY_MS, NOW, PURGE_SWEEP_EVERY_MS), true)
  // A missing clock is treated as "never swept", not as "swept just now".
  assert.equal(dueForSweep(null, NOW, PURGE_SWEEP_EVERY_MS), true)
})

test('a purge writes one tasks/purged event and deletes the record and its card', async () => {
  const home = mkdtempSync(join(tmpdir(), 'director-retention-'))
  const workspace = mkdtempSync(join(tmpdir(), 'director-retention-ws-'))
  homes.push(home, workspace)
  mkdirSync(join(home, 'agents'), { recursive: true })
  // Pin the seeded agents to a temporary workspace so the goal recorder never
  // appends to the checkout.
  for (const agent of createCompany({ home }).listAgents()) {
    writeJson(join(home, 'agents', `${agent.id}.json`), { ...agent, cwd: workspace })
  }
  const state = { tools: [], executed: [] }
  const ctx = {
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
      async execute({ calls }) {
        return {
          results: calls.map(call => {
            let args = {}
            try {
              args = JSON.parse(call.arguments)
            } catch {
              // A malformed payload is a test bug, not a reason to crash the
              // fake host; the assertion below will report the missing call.
            }
            state.executed.push({ name: call.name, args })
            return {
              callId: call.id,
              result: { isError: false, value: { cardId: args.id }, content: [] },
            }
          }),
        }
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: { section: () => () => {} },
    on() {},
    effect(fn) {
      fn()
    },
    webServer: { register: () => () => {} },
    subagents: { rootOf: agent => agent, async startActivation() { throw new Error('not used') } },
  }
  const plugin = apply(ctx, { home })
  const company = plugin.company
  const agent = company.listAgents()[0]

  // `apply()` already swept at startup; make the next sweep due without
  // sleeping and without making the test depend on the wall clock.
  company.markSwept(0)
  const age = 48 * HOUR + 60_000
  const task = company.addTask({ subject: 'done and old', status: 'COMPLETED', kanbanCardId: 'card-42' })
  const completedAt = Date.now() - age
  // Creation predates completion, as it must: the newest timestamp wins, so a
  // freshly created record with an ancient completion would be kept.
  task.createdAt = new Date(completedAt - HOUR).toISOString()
  task.completedAt = completedAt
  company.saveTask(task)

  const status = state.tools.find(tool => tool.name === 'director_status')
  assert.ok(status, 'director_status is registered')
  // No agent means no way to reach the board: the record and its card stay put
  // rather than deleting the record and orphaning the card.
  await status.execute({}, {})
  assert.ok(company.getTask(task.id), 'a carded record waits for a live agent')
  assert.equal(state.executed.length, 0, 'no board call happened without an agent')
  assert.equal(company.listEvents().filter(event => event.type === 'tasks/purged').length, 0)

  company.markSwept(0)
  await status.execute({}, { agent })
  // A second status right after is throttled, so the event count stays one
  // and the check also proves the throttle is wired, not just exported.
  await status.execute({}, { agent })

  assert.equal(company.getTask(task.id), null, 'the record is gone from the index')
  assert.equal(existsSync(join(home, 'tasks', `${task.id}.json`)), false, 'the record file is gone')
  assert.ok(
    state.executed.some(entry => entry.name === 'kanban_delete_card' && entry.args.id === 'card-42'),
    'the mirrored card is deleted through the bridge',
  )

  const events = company.listEvents().filter(event => event.type === 'tasks/purged')
  assert.equal(events.length, 1, 'exactly one event per purge, not one per sweep')
  assert.deepEqual(events[0].data.ids, [task.id])
  assert.equal(events[0].data.reason, 'status')
  assert.ok(events[0].data.idleMs[task.id] >= age, 'the event records how long the card was idle')
})
