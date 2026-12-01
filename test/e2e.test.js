/**
 * End-to-end rehearsal: one card crosses the whole company flow.
 *
 * The plugin's claim is that a card walks implement -> verify -> repair ->
 * review -> merge -> Done without a CEO turn, and that a merge is only recorded
 * when GitHub confirms the reviewed head, the push was explained on the pull
 * request, and the goal file records why the work exists. Those facts are
 * asserted piecemeal elsewhere; this file drives the real plugin through one
 * card and fails loudly if any link in that chain breaks.
 *
 * The fake host is local on purpose: importing test/plugin.test.js would
 * register its tests in this file, so a small copy of the host shape keeps the
 * rehearsal independent of the suite it complements.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { createCompany, writeJson } from '../lib/core.js'
import { hasAllowance } from '../lib/release.js'

const homes = []
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

// A workspace per test, so a goal file written by one rehearsal cannot be
// counted by the next one.
function harness() {
  const home = mkdtempSync(join(tmpdir(), 'director-e2e-'))
  const workspace = mkdtempSync(join(tmpdir(), 'director-e2e-ws-'))
  homes.push(home, workspace)
  // The roster is materialized first, then every fake agent is pinned to this
  // workspace: a worker's goal file belongs to the workspace it reports against,
  // never to the process that runs the tests.
  mkdirSync(join(home, 'agents'), { recursive: true })
  for (const agent of createCompany({ home }).listAgents()) {
    writeJson(join(home, 'agents', `${agent.id}.json`), { ...agent, cwd: workspace })
  }
  const state = {
    tools: [],
    handlers: new Map(),
    kanban: { columns: [], cards: [] },
    // Every shell command the plugin asked the host to run, in order.
    commands: [],
    // What `gh` answers. The merge verifier reads state, head and merge commit;
    // a comment lookup reads comments and viewer.
    gh: undefined,
    children: 0,
  }
  const ctx = {
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
      async execute({ calls }) {
        const parsed = calls.map(call => ({ call, args: argsOf(call) }))
        return {
          results: parsed.map(({ call, args }) => {
            if (call.name === 'bash') {
              state.commands.push(args.command)
              // The flow now runs a stage's verify commands through this seam, so a
              // shell command and a GitHub lookup must not share one answer: a merge
              // lookup wants the pull request, a verify run wants its exit code.
              if (!/^\s*gh\s/.test(String(args.command ?? ''))) {
                const exitCode = state.exitCodes?.[args.command] ?? 0
                return { callId: call.id, result: { isError: false, value: JSON.stringify({ exitCode, stdout: '', stderr: '' }), content: [] } }
              }
              const answer = state.gh ?? DEFAULT_GH
              return { callId: call.id, result: { isError: false, value: JSON.stringify(answer), content: [] } }
            }
            return { callId: call.id, result: { isError: false, value: respond(call.name, args, state.kanban), content: [] } }
          }),
        }
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: {
      section() {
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
      register() {
        return () => {}
      },
    },
    subagents: {
      rootOf: agent => agent.root ?? agent,
      async startActivation(spec) {
        state.children += 1
        const childId = `child-${state.children}`
        // The host may answer with the child id alone; a reply must not depend
        // on the name travelling with it.
        return { childId, name: spec.name, result: Promise.resolve({ stopReason: 'completed' }) }
      },
    },
  }
  apply(ctx, { home })
  return { state, home, workspace }
}

const DEFAULT_GH = Object.freeze({
  state: 'MERGED',
  headRefOid: 'ab'.repeat(20),
  mergeCommit: { oid: 'cd'.repeat(20) },
})

function argsOf(call) {
  if (!call?.arguments) return {}
  try {
    return JSON.parse(call.arguments)
  } catch {
    return {}
  }
}

// The fake board speaks the installed host's envelope: columns and cards travel
// beside the message, and a created column/card reports the whole board.
function boardEnvelope(kanban, extra = {}) {
  return {
    board: {
      columns: kanban.columns.map(column => ({ ...column })),
      cards: kanban.cards.map(card => ({ ...card })),
    },
    warnings: [],
    ...extra,
  }
}

function respond(name, args, kanban) {
  if (name === 'kanban_get') return boardEnvelope(kanban, { message: 'Board loaded' })
  if (name === 'kanban_add_column') {
    const column = { id: `col-${kanban.columns.length + 1}`, title: args.title }
    kanban.columns.push(column)
    return boardEnvelope(kanban, { message: `List added: "${args.title}"` })
  }
  if (name === 'kanban_add_card') {
    const card = { id: `card-${kanban.cards.length + 1}`, title: args.title, columnId: args.columnId }
    kanban.cards.push(card)
    return boardEnvelope(kanban, { cardId: card.id, message: 'Card added' })
  }
  if (name === 'kanban_move_card') {
    const card = kanban.cards.find(item => item.id === args.id)
    if (card) card.columnId = args.columnId
    return boardEnvelope(kanban, { message: 'Card moved' })
  }
  if (name === 'kanban_add_comment') return boardEnvelope(kanban, { message: 'Comment added' })
  return { id: 'card-1' }
}

function toolOf(state, name) {
  const definition = state.tools.find(item => item.name === name)
  assert.ok(definition, `tool ${name} is registered`)
  return definition
}

const sessionAgent = (id = 'session-e2e') => ({ id: `agent-${id}`, session: { id } })

const execOf = id => ({ agent: sessionAgent(id), signal: new AbortController().signal })

const taskNowOf = (state, taskId) => () => toolOf(state, 'director_task').execute({ action: 'get', id: taskId })

const reportOf = state => (childId, text) =>
  state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })

const checkerOf = task => task.assignee.split(':')[1]

// A PASS only advances on a command the report says ran, so every non-merge
// stage carries one.
const passingReport = summary => [summary, '', 'EVIDENCE:', '- `npm test` exit 0', '', 'DIRECTOR-VERDICT: PASS'].join('\n')

const HEAD = 'a'.repeat(40)
const MERGE = 'b'.repeat(40)
const PR = 'https://github.com/g0GobliN/dsh-director/pull/99'

// Flow hops and board mirrors are asynchronous; poll the observed card instead
// of sleeping a fixed time, which is what makes such tests flaky on a busy host.
async function waitFor(taskNow, predicate, label) {
  let task = await taskNow()
  for (let attempt = 0; attempt < 200 && !predicate(task); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    task = await taskNow()
  }
  assert.ok(predicate(task), `timed out waiting for ${label}; saw stage ${task.flow?.stage} status ${task.status}`)
  return task
}

async function waitForValue(read, predicate, label) {
  let value = read()
  for (let attempt = 0; attempt < 200 && !predicate(value); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    value = read()
  }
  assert.ok(predicate(value), `timed out waiting for ${label}`)
  return value
}

// A stage is only reportable once advanceFlow bound the worker that runs it.
const atStage = name => now => now.flow?.stage === name && now.flow?.spawned?.stage === name

/**
 * Drive one card from spawn to its review report, leaving the reviewer's report
 * to the caller: every test below starts from the same two trusted passes.
 */
async function walkToReview(state, started) {
  const taskNow = taskNowOf(state, started.taskId)
  const report = reportOf(state)
  report(started.childId, passingReport('Implemented the route.'))
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  assert.match(task.assignee, /^qa:/)
  report(checkerOf(task), passingReport('Re-ran the tests.'))
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  assert.match(task.assignee, /^qa:/)
  return { task, taskNow, report }
}

test('one card walks implement, verify, review, merge and Done with no CEO turn', async () => {
  const { state, home } = harness()
  // GitHub answers with the reviewed head and the merge commit the merge stage
  // will report; a mismatch is covered by its own test.
  state.gh = { state: 'MERGED', headRefOid: HEAD, mergeCommit: { oid: MERGE } }
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute(
    { agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' },
    execOf('session-e2e-chain'),
  )
  assert.equal(started.queued, false)
  const taskNow = taskNowOf(state, started.taskId)
  const report = reportOf(state)

  report(started.childId, passingReport('Implemented the route.'))
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  assert.match(task.assignee, /^qa:/)
  report(checkerOf(task), passingReport('Re-ran the tests myself.'))
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  assert.match(task.assignee, /^qa:/)

  // The reviewer pins the commit it read and names the comment that explained
  // the push, so the merge can be bound to both.
  report(checkerOf(task), [
    'Reviewed the diff.',
    `HEAD-SHA: ${HEAD}`,
    PR,
    `PR-COMMENT: ${PR}#issuecomment-1`,
    '',
    'EVIDENCE:',
    '- `npm test` exit 0',
    '',
    'DIRECTOR-VERDICT: PASS',
  ].join('\n'))
  task = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  assert.match(task.assignee, /^coder/)
  assert.equal(task.flow.allowanceHeadSha, HEAD, 'the allowance is pinned to the reviewed head')
  assert.equal(hasAllowance(home, 99), true, 'the review wrote a merge allowance')
  assert.match(task.brief, /gh pr view 99 --json headRefOid/, 'the merge stage is told to re-check the head')

  report(task.assignee.split(':')[1], `Head verified at ${HEAD}.\n${PR}\nMERGED ${MERGE}`)
  task = await waitFor(taskNow, now => now.status === 'COMPLETED', 'COMPLETED')
  assert.equal(task.mergeCommit, MERGE, 'the merge commit comes from the GitHub answer, not the report')
  assert.equal(task.prUrl, PR)
  assert.equal(task.blocker, null)
  assert.equal(hasAllowance(home, 99), false, 'the allowance is spent by the verified merge')
  assert.ok(
    state.commands.includes('gh pr view 99 --json state,mergeCommit,headRefOid'),
    'the merge was proven with gh pr view, not trusted from the report',
  )

  // The card travelled the plan without a CEO turn: the only driver was each
  // worker's report, and the history records exactly that chain.
  assert.deepEqual(
    task.flow.history.map(entry => [entry.stage, entry.verdict, entry.action]),
    [
      ['implement', 'pass', 'spawn'],
      ['verify', 'pass', 'spawn'],
      ['review', 'pass', 'merge'],
      ['merge', null, 'merge'],
    ],
  )

  const doneCard = await waitForValue(
    () => {
      const done = state.kanban.columns.find(column => String(column.title ?? '').toLowerCase() === 'done')
      return done ? state.kanban.cards.find(card => card.columnId === done.id) ?? null : null
    },
    card => card !== null,
    'the kanban card in Done',
  )
  assert.equal(doneCard.title, 'Health route')
  const mirrored = await taskNow()
  assert.equal(mirrored.kanbanCardId, doneCard.id, 'the mirrored card is the task card')
})

test('a review PASS without a pull-request comment is held, and a matching DIRECTOR-CARD comment advances', async () => {
  const { state, home } = harness()
  // Scenario one: nobody recorded a comment and GitHub carries none either.
  state.gh = { state: 'MERGED', headRefOid: HEAD, mergeCommit: { oid: MERGE } }
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute(
    { agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' },
    execOf('session-e2e-unexplained'),
  )
  let walked = await walkToReview(state, started)
  walked.report(checkerOf(walked.task), [
    'Reviewed the diff.',
    `HEAD-SHA: ${HEAD}`,
    PR,
    '',
    'EVIDENCE:',
    '- `npm test` exit 0',
    '',
    'DIRECTOR-VERDICT: PASS',
  ].join('\n'))
  const held = await waitFor(walked.taskNow, now => now.status === 'BLOCKED', 'the held review')
  assert.equal(held.flow.stage, 'review', 'the card stays on the review stage')
  assert.match(held.blocker, /never explained/, 'the blocker says why the card cannot merge')
  assert.equal(hasAllowance(home, 99), false, 'a silent review writes no allowance')

  // Scenario two: the reviewer said nothing, but GitHub reports a comment by the
  // worker that names this card; the card is not blocked on a fact GitHub knows.
  const second = await spawn.execute(
    { agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' },
    execOf('session-e2e-explained'),
  )
  walked = await walkToReview(state, second)
  const explained = `${PR}#issuecomment-42`
  state.gh = {
    viewer: 'g0GobliN',
    comments: [{
      url: explained,
      author: { login: 'g0GobliN' },
      body: `The head pin and the reason it moved.\n\nDIRECTOR-CARD: ${second.taskId}`,
    }],
  }
  walked.report(checkerOf(walked.task), [
    'Reviewed the diff.',
    `HEAD-SHA: ${HEAD}`,
    PR,
    '',
    'EVIDENCE:',
    '- `npm test` exit 0',
    '',
    'DIRECTOR-VERDICT: PASS',
  ].join('\n'))
  const advanced = await waitFor(walked.taskNow, atStage('merge'), 'the merge stage after the GitHub lookup')
  assert.equal(advanced.prComment, explained, 'the comment found on GitHub is recorded on the card')
  assert.equal(hasAllowance(home, 99), true, 'the matching comment lets the allowance be written')
})

test('a merge GitHub records at a different head is held without a mergeCommit', async () => {
  const { state, home } = harness()
  state.gh = { state: 'MERGED', headRefOid: HEAD, mergeCommit: { oid: MERGE } }
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute(
    { agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' },
    execOf('session-e2e-head-moved'),
  )
  const { task, taskNow, report } = await walkToReview(state, started)
  report(checkerOf(task), [
    'Reviewed the diff.',
    `HEAD-SHA: ${HEAD}`,
    PR,
    `PR-COMMENT: ${PR}#issuecomment-1`,
    '',
    'EVIDENCE:',
    '- `npm test` exit 0',
    '',
    'DIRECTOR-VERDICT: PASS',
  ].join('\n'))
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  assert.equal(hasAllowance(home, 99), true, 'the reviewed head is pinned before the merge runs')

  // The pull request merged a commit the reviewer never read. The MERGED line
  // is the worker's claim; GitHub's head is the fact that contradicts it.
  const moved = 'ef'.repeat(20)
  state.gh = { state: 'MERGED', headRefOid: moved, mergeCommit: { oid: MERGE } }
  report(mergeStage.assignee.split(':')[1], `Head checked.\n${PR}\nMERGED ${MERGE}`)
  const held = await waitFor(
    taskNow,
    // A worker report first parks the card in REVIEW_REQUIRED with a null
    // blocker; the flow then settles the real verdict. Wait for the sentence,
    // otherwise this would pass on the intermediate state.
    now => typeof now.blocker === 'string' && now.blocker.includes('merge could not be verified against GitHub'),
    'the held merge',
  )
  assert.equal(held.status, 'REVIEW_REQUIRED')
  assert.ok(!held.mergeCommit, 'no merge commit is recorded from a mismatched head')
  assert.match(held.blocker, new RegExp(`merged from ${moved}, not the reviewed ${HEAD}`))
  assert.equal(hasAllowance(home, 99), true, 'the allowance is only spent by a verified merge')
})

test('an implement FAIL hands the card to a repair round on the coder, then PASS returns to verify', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute(
    { agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' },
    execOf('session-e2e-repair'),
  )
  const taskNow = taskNowOf(state, started.taskId)
  const report = reportOf(state)

  report(started.childId, [
    'Implemented, but one finding stands.',
    '',
    'FINDINGS:',
    '- src/health.js:3 answers 500 instead of 200',
    '',
    'DIRECTOR-VERDICT: FAIL',
  ].join('\n'))
  let task = await waitFor(taskNow, atStage('repair'), 'the repair stage')
  assert.match(task.assignee, /^coder/, 'repair runs on the implementer, not the verifier')
  assert.equal(task.flow.round, 2, 'a failed round increments the counter')
  assert.deepEqual(task.findings, ['src/health.js:3 answers 500 instead of 200'])
  assert.match(task.brief, /src\/health\.js:3 answers 500 instead of 200/, 'the repair brief carries the finding')

  report(checkerOf(task), passingReport('Repaired the status code.'))
  task = await waitFor(taskNow, atStage('verify'), 'the verify stage after repair')
  assert.match(task.assignee, /^qa:/, 'the repaired card is checked by the verifier again')
  assert.equal(task.flow.stage, 'verify')
  assert.equal(task.flow.round, 3, 'the counter keeps counting across the repair')
})

test('the goal file in the worker workspace records one line for the spawned card', async () => {
  const { state, workspace } = harness()
  // The goal recorder refuses a workspace whose goal files git would publish,
  // so the fake workspace must look like a repository root.
  mkdirSync(join(workspace, '.git'), { recursive: true })
  // The repository that runs the tests is not the worker's workspace: capture
  // its goal file so a leak into the checkout is a failure, not a surprise.
  const repoRoot = process.cwd()
  const before = snapshot(join(repoRoot, 'goal.md'))

  const spawn = toolOf(state, 'director_spawn')
  const started = await spawn.execute(
    { agent: 'coder', task: 'Add the health route.', subject: 'Health route' },
    execOf('session-e2e-goal'),
  )
  assert.equal(started.queued, false)

  const goalPath = join(workspace, 'goal.md')
  assert.ok(existsSync(goalPath), 'the workspace goal file was created before the worker ran')
  const lines = readFileSync(goalPath, 'utf8').split('\n').filter(line => line.startsWith('- '))
  assert.equal(lines.length, 1, `exactly one goal line for the spawned card; got ${lines.length}`)
  assert.match(lines[0], new RegExp(started.taskId), 'the line names the card')
  assert.match(lines[0], /— Health route: Add the health route\./, 'the line names the subject and objective')
  assert.match(lines[0], /^- \d{4}-\d{2}-\d{2} · /, 'the line is dated')

  const task = await taskNowOf(state, started.taskId)()
  assert.equal(task.goalFile, 'goal.md')

  assert.deepEqual(snapshot(join(repoRoot, 'goal.md')), before, 'the repository root goal file was not touched')
})

function snapshot(file) {
  return { exists: existsSync(file), text: existsSync(file) ? readFileSync(file, 'utf8') : null }
}
