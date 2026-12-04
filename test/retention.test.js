/**
 * Retention tests (issue #46). The policy is pure, so the thresholds are tested
 * with fixed timestamps and an injected `now`; the last cases drive the real
 * plugin to prove that the owner's setting reaches the sweep and that a purge
 * reaches the store, the bridge and the event stream.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { createCompany, writeJson } from '../lib/core.js'
import { workspaceId } from '../lib/workspace.js'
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

const homes = []
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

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
        // A malformed payload is a test bug, not a reason to crash the fake
        // host; the caller's assertion reports the missing call.
        const parseArguments = raw => {
          if (typeof raw !== 'string' || !raw.trim()) return {}
          try {
            const parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' ? parsed : {}
          } catch {
            return {}
          }
        }
        return {
          results: calls.map(call => {
            const args = parseArguments(call.arguments)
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

/**
 * A temporary company home with the seeded roster pinned to a temporary
 * workspace, so the goal recorder never appends to the checkout.
 */
/**
 * A per-workspace store for a seeded hub: the workspace is the folder the
 * roster agents name, so the hub places its store under `workspaces/<id>`.
 */
function storeFor(plugin, workspace) {
  return plugin.hub.get({ workspaceId: workspaceId(workspace), workspaceRoot: workspace, repositoryRoot: workspace })
}

/** A live session in the seeded workspace; tools need one to act at all. */
function retainedAgent(workspace) {
  return { id: 'agent-retention', session: { id: 'sess-retention', header: { cwd: workspace } } }
}

function seededHome() {
  const home = mkdtempSync(join(tmpdir(), 'director-retention-'))
  const workspace = mkdtempSync(join(tmpdir(), 'director-retention-ws-'))
  homes.push(home, workspace)
  mkdirSync(join(home, 'agents'), { recursive: true })
  for (const agent of createCompany({ home }).listAgents()) {
    writeJson(join(home, 'agents', `${agent.id}.json`), { ...agent, cwd: workspace })
  }
  return { home, workspace }
}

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

test('the retention window defaults to 48h and ignores unsupported values', () => {
  assert.equal(DEFAULT_RETENTION_HOURS, 48)
  assert.deepEqual([...RETENTION_HOUR_OPTIONS], [24, 48, 72, 96])
  assert.equal(retentionHoursFrom({}), 48)
  assert.equal(retentionHoursFrom(undefined), 48)
  assert.equal(retentionHoursFrom({ retention: {} }), 48)
  // 48h has always been the window, so an unset config must keep it.
  assert.equal(retentionHoursFrom({}), PURGE_TERMINAL_AFTER_MS / HOUR)
  assert.equal(retentionHoursFrom({ retentionHours: 24 }), 24)
  assert.equal(retentionHoursFrom({ retention: { hours: 72 } }), 72)
  // A settings form or a hand-edited company.json can hand back a string.
  assert.equal(retentionHoursFrom({ retentionHours: '96' }), 96)
  // Anything else is ignored, not coerced into a window nobody chose.
  for (const bad of [25, 12, 0, -24, 48.5, 4800, 'abc', '', null, true, [24]]) {
    assert.equal(retentionHoursFrom({ retentionHours: bad }), 48, `retentionHours=${JSON.stringify(bad)} falls back to 48`)
  }
  assert.equal(terminalAfterMsFrom({ retentionHours: 24 }), 24 * HOUR)
})

test('a terminalAfterMs override changes which terminal cards are purged', () => {
  const task = { id: 'thirty', status: 'COMPLETED', completedAt: NOW - 30 * HOUR }
  assert.deepEqual(purgeable([task], { now: NOW }).purge, [], 'the 48h default keeps a 30h-old card')
  assert.deepEqual(
    purgeable([task], { now: NOW, terminalAfterMs: terminalAfterMsFrom({ retentionHours: 24 }) }).purge,
    [{ id: 'thirty', reason: 'terminal', idleMs: 30 * HOUR }],
    'a 24h window purges it',
  )
  assert.deepEqual(
    purgeable([task], { now: NOW, terminalAfterMs: terminalAfterMsFrom({ retentionHours: 96 }) }).purge,
    [],
    'a 96h window keeps it',
  )
  // A non-numeric window must not degrade into "purge everything" (null
  // compares as 0) or "never purge" (NaN): it falls back to the built-in 48h.
  assert.deepEqual(purgeable([task], { now: NOW, terminalAfterMs: null }).purge, [])
})

test('a purge writes one tasks/purged event and deletes the record and its card', async () => {
  const { home, workspace } = seededHome()
  const { state, ctx } = fakeHost()
  const plugin = apply(ctx, { home })
  const company = storeFor(plugin, workspace)
  const agent = retainedAgent(workspace)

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
  assert.equal(existsSync(join(company.dir.tasks, `${task.id}.json`)), false, 'the record file is gone')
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

test('director_config exposes and applies the owner retention window', async () => {
  const { home, workspace } = seededHome()
  const { state, ctx } = fakeHost()
  const plugin = apply(ctx, { home })
  const company = storeFor(plugin, workspace)
  const agent = retainedAgent(workspace)

  const configTool = state.tools.find(tool => tool.name === 'director_config')
  assert.ok(configTool, 'director_config is registered')
  const initial = await configTool.execute({ action: 'get' }, { agent })
  assert.equal(initial.retentionHours, 48, 'the default window is exposed')
  assert.equal(initial.retention.terminalAfterMs, PURGE_TERMINAL_AFTER_MS)

  // An unsupported value is normalised on write, not stored for the sweep to
  // misinterpret as an unbounded (or zero) window.
  const ignored = await configTool.execute({ action: 'set', patch: { retentionHours: 25 } }, { agent })
  assert.equal(ignored.config.retentionHours, 48)
  assert.equal(company.config.retention.hours, 48)

  const status = state.tools.find(tool => tool.name === 'director_status')
  company.markSwept(0)
  const completedAt = Date.now() - 30 * HOUR
  const task = company.addTask({ subject: 'finished 30h ago', status: 'COMPLETED' })
  task.createdAt = new Date(completedAt - HOUR).toISOString()
  task.completedAt = completedAt
  company.saveTask(task)

  await status.execute({}, { agent })
  assert.ok(company.getTask(task.id), 'the default 48h window keeps a 30h-old terminal card')

  const shortened = await configTool.execute({ action: 'set', patch: { retentionHours: 24 } }, { agent })
  assert.equal(shortened.config.retentionHours, 24)
  assert.equal(shortened.config.retention.terminalAfterMs, 24 * HOUR)
  assert.equal(company.config.retention.hours, 24, 'the owner value is stored in the retention block')

  company.markSwept(0)
  await status.execute({}, { agent })
  assert.equal(company.getTask(task.id), null, 'a 24h window purges the 30h-old terminal card')
  const purged = company.listEvents().filter(event => event.type === 'tasks/purged')
  assert.equal(purged.length, 1)
  assert.deepEqual(purged[0].data.ids, [task.id])
})
