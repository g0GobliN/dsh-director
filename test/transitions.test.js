/**
 * Why a flow card moved: the executor records every transition it decided
 * (issue #21). These tests cover the record itself, its cap and rendering, and
 * that advanceFlow writes one record per outcome - an advance, a hold and a
 * blocked decision - carrying the executor's own reason.
 *
 * The integration assertions live here rather than in plugin.test.js because
 * that suite is not to be edited for this change. The harness below is the
 * same mock cordis context plugin.test.js uses, trimmed to what these tests
 * drive.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { claimAllowance } from '../lib/release.js'
import { DECISIONS, TRANSITION_LIMIT, describe, latest, normaliseList, record } from '../lib/transitions.js'
import { workspaceId } from '../lib/workspace.js'

const homes = []
// The folder the fake session works in. A live agent must state its workspace,
// so the harness gives every fake session one; the plugin never guesses it.
let currentWorkspace = null
// The store of that workspace: tasks live under workspaces/<id>/tasks, not at
// the root, so a test reads the record where the plugin actually wrote it.
let currentStore = null
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

function harness() {
  const home = mkdtempSync(join(tmpdir(), 'director-transitions-'))
  const workspace = mkdtempSync(join(tmpdir(), 'director-transitions-ws-'))
  homes.push(home, workspace)
  currentWorkspace = workspace
  const state = {
    tools: [],
    sections: [],
    handlers: new Map(),
    routes: [],
    guards: [],
    children: 0,
    kanban: { columns: [], cards: [] },
  }
  const ctx = {
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
      async execute({ calls }) {
        return {
          results: calls.map(call => {
            const args = argsOf(call)
            // The merge verifier asks the host to run `gh pr view`; the fake
            // answers the JSON that command prints.
            if (call.name === 'bash') {
              return {
                callId: call.id,
                result: { isError: false, value: JSON.stringify(state.gh ?? { state: 'MERGED', headRefOid: 'ab'.repeat(20), mergeCommit: { oid: 'cd'.repeat(20) } }), content: [] },
              }
            }
            return {
              callId: call.id,
              result: { isError: false, value: respond(call.name, args, state.kanban), content: [] },
            }
          }),
        }
      },
      guard(guard) {
        state.guards.push(guard)
        return () => {}
      },
    },
    systemPrompt: {
      section(section) {
        state.sections.push(section)
        return () => {}
      },
    },
    on(event, handler) {
      state.handlers.set(event, handler)
    },
    effect(fn) {
      fn()
    },
    webServer: {
      register(route) {
        state.routes.push(route)
        return () => {}
      },
    },
    subagents: {
      rootOf: agent => agent.root ?? agent,
      async startActivation(spec) {
        state.children += 1
        spec.signal?.throwIfAborted?.()
        return { childId: `child-${state.children}`, name: spec.name, result: Promise.resolve({ stopReason: 'completed' }) }
      },
    },
  }
  const plugin = apply(ctx, { home })
  currentStore = plugin.hub.homeOf(workspaceId(currentWorkspace))
  // Direct model calls go to the store of this workspace, not to a global one:
  // there is no global store any more.
  const scoped = plugin.hub.get({ workspaceId: workspaceId(currentWorkspace), workspaceRoot: currentWorkspace, repositoryRoot: currentWorkspace })
  return { state, home, company: scoped, hub: plugin.hub }
}

const sessionAgent = (id = 'session-test-1') => ({
  id: `agent-${id}`,
  session: { id, header: { cwd: currentWorkspace } },
})

function argsOf(call) {
  if (!call?.arguments) return {}
  try {
    return JSON.parse(call.arguments)
  } catch {
    return {}
  }
}

function respond(name, args, kanban) {
  const board = () => ({
    board: { columns: kanban.columns.map(column => ({ ...column })), cards: kanban.cards.map(card => ({ ...card })) },
    warnings: [],
  })
  if (name === 'kanban_get') return board()
  if (name === 'kanban_add_card') {
    const card = { id: `card-${kanban.cards.length + 1}`, title: args.title, columnId: args.columnId }
    kanban.cards.push(card)
    return { ...board(), cardId: card.id }
  }
  if (name === 'kanban_move_card') {
    const card = kanban.cards.find(item => item.id === args.id)
    if (card) card.columnId = args.columnId
    return board()
  }
  return { ...board(), message: 'ok' }
}

function toolOf(state, name) {
  const definition = state.tools.find(item => item.name === name)
  assert.ok(definition, `tool ${name} is registered`)
  return definition
}

// The saved record, not the rendered line, is what a transition's fields are
// asserted on.
function taskFile(home, id) {
  const root = currentStore ?? home
  return JSON.parse(readFileSync(join(root, 'tasks', `${id}.json`), 'utf8'))
}

const taskNow = (state, id) => () => toolOf(state, 'director_task').execute({ action: 'get', id })

const report = (state, childId, text) =>
  state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })

const settle = async () => {
  await new Promise(resolve => setTimeout(resolve, 120))
  await new Promise(resolve => setImmediate(resolve))
}

async function waitFor(task, predicate, label) {
  let now = await task()
  for (let attempt = 0; attempt < 100 && !predicate(now); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    now = await task()
  }
  assert.ok(predicate(now), `timed out waiting for ${label}; saw stage ${now.flow?.stage} status ${now.status}`)
  return now
}

const atStage = name => now => now.flow?.stage === name && now.flow?.spawned?.stage === name

const checkerOf = task => task.assignee.split(':')[1]

const PASS = 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS'

// --- the record itself -----------------------------------------------------

test('record appends a full entry and fills what the caller did not say', () => {
  const before = Date.now()
  const list = record([], { from: 'implement', to: 'verify', actor: 'coder', verdict: 'pass', decision: 'advanced', reason: null })
  assert.equal(list.length, 1)
  const [entry] = list
  assert.deepEqual([entry.from, entry.to, entry.actor, entry.verdict, entry.decision, entry.reason], ['implement', 'verify', 'coder', 'pass', 'advanced', null])
  // Every record is stamped, so "when" never depends on the caller.
  const at = Date.parse(entry.at)
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, `at is an ISO instant, saw ${entry.at}`)

  const bare = record([], { decision: 'held' })[0]
  assert.deepEqual([bare.from, bare.to, bare.actor, bare.verdict, bare.decision, bare.reason], [null, null, 'controller', null, 'held', null])

  // A record must name one of the decisions; a silent default (or a typo)
  // would mislabel the card, which is what this feature exists to prevent.
  assert.throws(() => record([], {}), /unknown decision/)
  assert.throws(() => record([], { decision: 'skipped', actor: 'someone' }), /unknown decision/)
  assert.throws(() => record([], 'advanced'), /must be a record object/)
  assert.deepEqual([...DECISIONS], ['advanced', 'held', 'blocked', 'merge', 'completed'])
})

test('record keeps the last 20 entries, oldest first', () => {
  let list = []
  for (let index = 0; index < TRANSITION_LIMIT + 5; index += 1) {
    list = record(list, { from: `s${index}`, to: `s${index + 1}`, decision: 'advanced' })
  }
  assert.equal(list.length, TRANSITION_LIMIT)
  // The newest entry is last; the five oldest are gone.
  assert.equal(list[0].from, 's5')
  assert.equal(list.at(-1).from, `s${TRANSITION_LIMIT + 4}`)
})

test('a record is not mutated when another one is appended', () => {
  const first = record([], { from: 'implement', to: 'verify', decision: 'advanced', actor: 'coder' })
  const second = record(first, { from: 'verify', to: 'review', decision: 'advanced', actor: 'qa' })
  assert.equal(first.length, 1)
  assert.equal(second.length, 2)
  assert.equal(second[0], first[0])
})

test('describe renders one line an operator can read', () => {
  const entry = { at: '2026-12-01T00:00:00.000Z', from: 'implement', to: 'verify', actor: 'coder', verdict: 'pass', decision: 'advanced', reason: null }
  assert.equal(describe(entry), '2026-12-01T00:00:00.000Z coder: implement -> verify advanced')

  // A hold goes nowhere, so "to" renders as a dash rather than "null".
  const held = { ...entry, to: null, decision: 'held', actor: 'controller', reason: 'flow: stage "implement" reported PASS without a command that ran' }
  assert.equal(describe(held), '2026-12-01T00:00:00.000Z controller: implement -> - held (flow: stage "implement" reported PASS without a command that ran)')

  // An empty reason is no reason: no empty parentheses.
  assert.equal(describe({ ...entry, reason: '' }), '2026-12-01T00:00:00.000Z coder: implement -> verify advanced')
})

test('latest returns the tail, and all of it when no count is asked for', () => {
  let list = []
  for (let index = 0; index < 6; index += 1) list = record(list, { from: `s${index}`, decision: 'advanced' })
  assert.deepEqual(latest(list, 2).map(entry => entry.from), ['s4', 's5'])
  assert.equal(latest(list).length, 6)
  assert.deepEqual(latest(list, 0), [])
  assert.deepEqual(latest([], 3), [])
})

// --- the executor's decisions ----------------------------------------------

test('an advance is recorded with the executor as actor and the worker verdict beside it', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true }, { agent: sessionAgent('session-transition-advance'), signal: new AbortController().signal })
  const now = taskNow(state, started.taskId)

  report(state, started.childId, PASS)
  const task = await waitFor(now, atStage('verify'), 'the verify stage')
  assert.equal(task.flow.stage, 'verify')

  const saved = taskFile(home, started.taskId)
  assert.equal(saved.transitions.length, 1)
  const [entry] = saved.transitions
  assert.deepEqual(
    [entry.from, entry.to, entry.actor, entry.verdict, entry.decision, entry.reason],
    ['implement', 'verify', 'controller', 'pass', 'advanced', null],
  )
  assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)

  // The same record is what director_task get hands the operator.
  assert.deepEqual(task.transitionsText, [`${entry.at} controller: implement -> verify advanced`])
})

test('a hold is recorded with the executor as actor and the blocker as its reason', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true }, { agent: sessionAgent('session-transition-hold'), signal: new AbortController().signal })
  const now = taskNow(state, started.taskId)

  // A sentence is not evidence: the executor holds the card, and the record
  // must say why in the executor's own words.
  report(state, started.childId, 'Implemented the route.\n\nDIRECTOR-VERDICT: PASS')
  const held = await waitFor(now, current => /without a command that ran/.test(current.blocker ?? ''), 'the held card')
  const blocker = 'flow: stage "implement" reported PASS without a command that ran, so the card is waiting on evidence'
  assert.equal(held.blocker, blocker)

  const saved = taskFile(home, started.taskId)
  assert.equal(saved.transitions.length, 1)
  const [entry] = saved.transitions
  assert.deepEqual(
    [entry.from, entry.to, entry.actor, entry.verdict, entry.decision, entry.reason],
    ['implement', null, 'controller', 'pass', 'held', blocker],
  )
  assert.match(held.transitionsText[0], /^.+ controller: implement -> - held \(flow: stage "implement" reported PASS without a command that ran/)
})

test('a blocked decision is recorded with the refusal, not a generic failure', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true }, { agent: sessionAgent('session-transition-blocked'), signal: new AbortController().signal })
  const now = taskNow(state, started.taskId)

  report(state, started.childId, PASS)
  let task = await waitFor(now, atStage('verify'), 'the verify stage')
  report(state, checkerOf(task), PASS)
  task = await waitFor(now, atStage('review'), 'the review stage')
  // The review passes, but the change was never explained on the pull request:
  // the executor refuses the merge and names that refusal.
  report(state, checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const blocked = await waitFor(now, current => current.status === 'BLOCKED', 'the blocked card')
  assert.match(blocked.blocker, /no pull-request comment was recorded/)

  const saved = taskFile(home, started.taskId)
  assert.equal(saved.transitions.length, 3)
  assert.deepEqual(saved.transitions.map(entry => entry.decision), ['advanced', 'advanced', 'blocked'])
  const last = saved.transitions.at(-1)
  assert.equal(last.actor, 'controller')
  assert.equal(last.from, 'review')
  assert.equal(last.to, null)
  assert.equal(last.verdict, 'pass')
  // The reason is the executor's blocker, not a sentence invented for the log.
  assert.equal(last.reason, blocked.blocker)
  assert.match(blocked.transitionsText.at(-1), /review -> - blocked \(flow: the review passed but no pull-request comment was recorded/)
})

test('the merge request and the completion are recorded as their own decisions', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true }, { agent: sessionAgent('session-transition-merge'), signal: new AbortController().signal })
  const now = taskNow(state, started.taskId)

  report(state, started.childId, PASS)
  let task = await waitFor(now, atStage('verify'), 'the verify stage')
  report(state, checkerOf(task), PASS)
  task = await waitFor(now, atStage('review'), 'the review stage')
  report(state, checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(now, atStage('merge'), 'the merge stage')

  // Asking for the merge is its own decision: review -> merge, made by the
  // executor on the verifier's PASS, so the actor is the executor.
  const atMerge = taskFile(home, started.taskId).transitions.at(-1)
  assert.deepEqual(
    [atMerge.from, atMerge.to, atMerge.actor, atMerge.verdict, atMerge.decision, atMerge.reason],
    ['review', 'merge', 'controller', 'pass', 'merge', null],
  )

  // The shell spends the allowance; the MERGED report then closes the card.
  claimAllowance({ dir: home, command: 'gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab' })
  report(state, checkerOf(mergeStage), 'Head verified.\nhttps://github.com/g0GobliN/dsh-director/pull/99\nMERGED cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  const done = await waitFor(now, current => current.status === 'COMPLETED', 'the completed card')

  // Completing the card is the executor's decision too; the merge stage's own
  // report is what it decided on, not who decided.
  const last = taskFile(home, started.taskId).transitions.at(-1)
  assert.deepEqual(
    [last.from, last.to, last.actor, last.verdict, last.decision, last.reason],
    ['merge', null, 'controller', null, 'completed', 'merged cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd'],
  )
  assert.match(done.transitionsText.at(-1), /merge -> - completed \(merged cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd\)$/)
})

test('director_task get returns every record, and renders the last ten', async () => {
  const { state, home, company } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true }, { agent: sessionAgent('session-transition-ten'), signal: new AbortController().signal })
  const now = taskNow(state, started.taskId)

  report(state, started.childId, PASS)
  await waitFor(now, atStage('verify'), 'the verify stage')

  // Grow the record past the rendering window the way a long-lived card does.
  let list = taskFile(home, started.taskId).transitions
  for (let index = 0; index < 12; index += 1) {
    list = record(list, { from: `stage-${index}`, to: `stage-${index + 1}`, actor: 'coder', decision: 'advanced' })
  }
  company.updateTask(started.taskId, { transitions: list }, 'test')

  const task = await now()
  // Every stored record survives the reply, so a caller that writes the value
  // back cannot truncate the history; only the rendered lines are the tail.
  assert.deepEqual(task.transitions, list)
  assert.equal(task.transitionsText.length, 10)
  assert.equal(task.transitionsText[0], describe(list.at(-10)))
  assert.equal(task.transitionsText.at(-1), describe(list.at(-1)))

  company.updateTask(started.taskId, { transitions: task.transitions }, 'test')
  assert.equal(taskFile(home, started.taskId).transitions.length, list.length)
})

test('a stored list is normalised, and a rendered line is refused', async () => {
  const long = Array.from({ length: TRANSITION_LIMIT + 5 }, (_, index) => ({
    from: `stage-${index}`,
    to: `stage-${index + 1}`,
    actor: 'coder',
    decision: 'advanced',
  }))
  assert.equal(normaliseList(long).length, TRANSITION_LIMIT)
  assert.throws(() => normaliseList(['2026-01-01T00:00:00.000Z coder: implement -> verify advanced']), /must be a record object/)
  assert.throws(() => normaliseList([{ decision: 'skipped' }]), /unknown decision/)

  const { state, home, company } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true }, { agent: sessionAgent('session-transition-validate'), signal: new AbortController().signal })
  // A caller that writes a rendered line back is refused, not stored as an
  // opaque entry: only records reach the card. The refusal happens before
  // anything is stored, so the card keeps exactly the state it had.
  // Let the spawn's own first record land, so this test measures the refusal
  // rather than a race with the flow that just started the card.
  await new Promise(resolve => setTimeout(resolve, 50))
  // The write still lands: only the transition list is refused, and the refusal
  // leaves an event behind instead of freezing the card in its previous state.
  company.updateTask(started.taskId, { status: 'COMPLETED', transitions: ['2026-01-01T00:00:00.000Z coder: implement -> verify advanced'] }, 'test')
  assert.equal(taskFile(home, started.taskId).status, 'COMPLETED')
  const stored = company.getTask(started.taskId).transitions
  assert.equal(stored.filter(item => typeof item !== 'object' || item === null).length, 0)
  const refusal = company.events.filter(item => item.type === 'transition/refused').pop()
  assert.match(refusal.data.reason, /must be a record object/)
  company.updateTask(started.taskId, { transitions: [{ from: 'implement', to: 'verify', actor: 'coder', decision: 'advanced' }] }, 'test')
  const saved = taskFile(home, started.taskId)
  assert.equal(saved.transitions.length, 1)
  assert.deepEqual([saved.transitions[0].from, saved.transitions[0].to, saved.transitions[0].decision], ['implement', 'verify', 'advanced'])
})
