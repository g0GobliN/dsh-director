/**
 * Host-half integration tests: register the real plugin against a mock cordis
 * context and drive it the way the harness does (tool calls, lifecycle events,
 * HTTP route). These assert wiring, not just the pure company model.
 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply } from '../index.js'
import { createCompany, writeJson } from '../lib/core.js'
import { allowMerge, claimAllowance, claimFile } from '../lib/release.js'

const homes = []
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

/** The exit code the fake host reports for a verify command. */
function bashExitFor(command, options) {
  const configured = options.bashExit
  if (typeof configured === 'function') return configured(command)
  return Number.isInteger(configured) ? configured : 0
}

/** The stdout the fake host reports for a verify command. */
function bashOutputFor(command, options) {
  const configured = options.bashOutput
  if (typeof configured === 'function') return configured(command)
  return typeof configured === 'string' ? configured : ''
}

function harness(options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'director-plugin-'))
  homes.push(home)
  // A worker reports against its own workspace. With no cwd the goal recorder
  // falls back to process.cwd() and appends to the repository's real goal file;
  // a test must never write into the working tree (issue #32).
  const workspace = mkdtempSync(join(tmpdir(), 'director-workspace-'))
  homes.push(workspace)
  // Materialize the roster first, then pin every fake agent to that workspace:
  // agent records are loaded verbatim, so the cwd must be on disk before apply.
  mkdirSync(join(home, 'agents'), { recursive: true })
  const pinned = []
  for (const agent of createCompany({ home }).listAgents()) {
    pinned.push(agent.id)
    writeJson(join(home, 'agents', `${agent.id}.json`), { ...agent, cwd: workspace })
  }
  // Tools named here answer with a host-level error, the way a broken bridge does.
  const failTools = new Set(options.failTools ?? [])
  const state = {
    tools: [],
    sections: [],
    handlers: new Map(),
    routes: [],
    guard: null,
    guards: [],
    executed: [],
    children: 0,
    // The installed kanban answers structured envelopes; the fake speaks that
    // contract so the bridge's real parsing path is exercised here too.
    kanban: { columns: [], cards: [] },
  }
  const ctx = {
    tools: {
      register(definition) {
        state.tools.push(definition)
        return () => {}
      },
      async execute({ calls }) {
        const parsed = calls.map(call => ({ call, args: argsOf(call) }))
        state.executed.push(...parsed.map(item => ({ name: item.call.name, args: item.args })))
        state.merges = state.merges ?? []
        return {
          results: parsed.map(({ call, args }) => {
            // The merge verifier asks the host to run `gh pr view`; the fake
            // answers the JSON that command prints.
            if (call.name === 'bash') {
              state.merges ??= []
              state.merges.push(args.command)
              // `gh` reads the pull request; every other command is a stage's
              // verify command, and the executor reads the exit code the host
              // actually reported.
              const ghCommand = /^\s*gh\b/.test(args.command)
              // A host whose shell is unavailable answers an error, not empty
              // output: the caller must tell "nobody spoke" from "could not ask".
              // `options.ghUnavailable` models the narrower case: the shell runs
              // but the GitHub CLI does not.
              if (failTools.has('bash') || (ghCommand && options.ghUnavailable === true)) {
                return { callId: call.id, result: { isError: true, content: [{ type: 'text', text: 'gh is unavailable' }] } }
              }
              if (ghCommand) {
                return {
                  callId: call.id,
                  result: { isError: false, value: JSON.stringify(state.gh ?? { state: 'MERGED', headRefOid: 'ab'.repeat(20), mergeCommit: { oid: 'cd'.repeat(20) } }), content: [] },
                }
              }
              return {
                callId: call.id,
                result: {
                  isError: false,
                  value: {
                    kind: 'foreground',
                    cwd: workspace,
                    exitCode: bashExitFor(args.command, options),
                    signal: null,
                    timedOut: false,
                    aborted: false,
                    timeoutMs: args.timeoutMs ?? null,
                    stdout: { text: bashOutputFor(args.command, options), truncated: false },
                    stderr: { text: '', truncated: false },
                  },
                  content: [],
                },
              }
            }
            return {
              callId: call.id,
              result: failTools.has(call.name)
                ? { isError: true, content: [{ type: 'text', text: `${call.name} is unavailable` }] }
                : { isError: false, value: respond(call.name, args, state.kanban), content: [] },
            }
          }),
        }
      },
      guard(guard) {
        state.guards.push(guard)
        // The harness runs every registered guard and stops at the first denial.
        state.guard = execution => state.guards.map(fn => fn(execution)).find(Boolean)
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
      // The harness resolves a child to its tree root; keep that behavior so the
      // CEO prompt section can be asserted on both sides.
      rootOf: agent => agent.root ?? agent,
      async startActivation(spec) {
        state.activations ??= []
        state.activations.push({ name: spec.name, agentOptions: spec.agentOptions })
        state.children += 1
        const childId = `child-${state.children}`
        spec.signal?.throwIfAborted?.()
        // A host is free to answer with the child id alone; `name` is not part
        // of the start contract, so a reply must not depend on it.
        return {
          childId,
          ...(options.omitChildName ? {} : { name: spec.name }),
          result: Promise.resolve({ stopReason: 'completed' }),
        }
      },
    },
  }
  apply(ctx, { home, ...options })
  // apply() seeds the roster too; prove it did not overwrite the pinned cwd,
  // otherwise the leak this file guards against would silently come back.
  for (const agent of createCompany({ home }).listAgents()) {
    if (!pinned.includes(agent.id)) continue
    assert.equal(agent.cwd, workspace, `agent ${agent.id} must keep its workspace after apply()`)
  }
  return { ctx, state, home, workspace }
}

const sessionAgent = (id = 'session-test-1') => ({ id: `agent-${id}`, session: { id } })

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

// Tool arguments arrive as JSON text; a malformed payload must not take the
// harness down, so an unparseable call is exercised with empty arguments.
function argsOf(call) {
  if (!call?.arguments) return {}
  try {
    return JSON.parse(call.arguments)
  } catch {
    return {}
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

test('the plugin registers its tools, prompt section, events and HTTP route', () => {
  const { state } = harness()
  const names = state.tools.map(item => item.name)
  for (const expected of ['director_status', 'director_spawn', 'director_pump', 'director_task', 'director_agents', 'director_config', 'director_memory']) {
    assert.ok(names.includes(expected), `${expected} is registered`)
  }
  assert.equal(state.sections[0].name, 'dsh-director:ceo')
  assert.equal(state.sections[0].order, 118)
  assert.ok(state.handlers.has('agent/created'))
  assert.ok(state.handlers.has('subagent/end'))
  assert.equal(state.routes[0].kind, 'prefix')
  assert.equal(state.routes[0].path, '/director/api')
})

test('every tool schema is object-rooted and renders text', () => {
  const { state } = harness()
  for (const definition of state.tools) {
    assert.equal(definition.parameters.type, 'object', `${definition.name} parameters are object-rooted`)
    assert.equal(definition.output.schema.type, 'object', `${definition.name} output is object-rooted`)
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(rendered[0].type, 'text')
  }
})

test('the guard denies raw spawn tools while the pool is enforced', () => {
  const { state } = harness()
  assert.ok(state.guard, 'a guard was registered')
  const denied = state.guard({ name: 'subagent', agent: sessionAgent() })
  assert.equal(typeof denied.reason, 'string')
  assert.match(denied.reason, /global worker pool of 2/)
  assert.equal(denied.info.code, 'DIRECTOR_WORKER_POOL')
  assert.equal(state.guard({ name: 'subagent_fork' }).info.code, 'DIRECTOR_WORKER_POOL')
  assert.equal(state.guard({ name: 'workflow' }).info.code, 'DIRECTOR_WORKER_POOL')
  assert.equal(state.guard({ name: 'bash' }), undefined)
  assert.equal(state.guard({ name: 'director_spawn' }), undefined)
})

test('a merge needs the single-use allowance the executor wrote, and never runs under a "never" policy', async () => {
  const { state, home } = harness()
  const merge = { name: 'bash', arguments: { command: 'gh pr merge 42 --squash --match-head-commit abababababababababababababababababababab' } }

  const denied = state.guard(merge)
  assert.equal(denied.info.code, 'DIRECTOR_MERGE_ALLOWANCE')
  assert.match(denied.reason, /no merge allowance for PR 42/)
  assert.equal(state.guard({ name: 'bash', arguments: { command: 'gh pr view 42' } }), undefined)

  const written = allowMerge({ dir: home, prUrl: 'https://github.com/g0GobliN/dsh-director/pull/42', headSha: 'abababababababababababababababababababab' })
  assert.equal(written.ok, true)
  // Without the pin the guard refuses even with a valid token on disk.
  assert.equal(state.guard({ name: 'bash', arguments: { command: 'gh pr merge 42 --squash' } }).info.code, 'DIRECTOR_MERGE_ALLOWANCE')
  assert.equal(state.guard(merge), undefined)
  // The allowance is spent by the merge it was written for.
  assert.equal(state.guard(merge).info.code, 'DIRECTOR_MERGE_ALLOWANCE')

  allowMerge({ dir: home, prUrl: 'https://github.com/g0GobliN/dsh-director/pull/42', headSha: 'abababababababababababababababababababab' })
  await toolOf(state, 'director_config').execute({ action: 'set', patch: { mergePolicy: 'never' } }, {})
  assert.equal(state.guard(merge).info.code, 'DIRECTOR_MERGE_POLICY')
})

test('the shell guard refuses a direct push to the default branch', async () => {
  const { state } = harness()
  const denied = state.guard({ name: 'bash', arguments: { command: 'git push origin main' } })
  assert.equal(denied.info.code, 'DIRECTOR_PROTECTED_BRANCH')
  assert.equal(state.guard({ name: 'bash', arguments: { command: 'git push origin feature/x' } }), undefined)
  await toolOf(state, 'director_config').execute({ action: 'set', patch: { allowDirectPush: true } }, {})
  assert.equal(state.guard({ name: 'bash', arguments: { command: 'git push origin main' } }), undefined)
})

test('a bundle-level override can lift the spawn guard', () => {
  const loose = harness({ enforceGlobalSpawn: false })
  assert.equal(loose.state.guard({ name: 'subagent' }), undefined)
})

test('the guard follows a runtime limit change', async () => {
  const { state } = harness()
  const config = toolOf(state, 'director_config')
  await config.execute({ patch: { maxWorkers: 4 } })
  assert.match(state.guard({ name: 'subagent' }).reason, /global worker pool of 4/)
})

test('session start records the CEO session and seeds session memory', () => {
  const { state, home } = harness()
  const agent = sessionAgent('session-boot')
  state.handlers.get('agent/created')({ agent, source: 'user' })
  const file = join(home, 'sessions', 'session-boot.json')
  assert.ok(existsSync(file))
  const record = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(record.sessionId, 'session-boot')
  assert.equal(record.agentId, 'agent-session-boot')
  assert.match(readFileSync(join(home, 'memory', 'sessions', 'session-boot.md'), 'utf8'), /Session session-boot/)
})

test('the CEO prompt section only renders for the session root', () => {
  const { state } = harness()
  const root = sessionAgent()
  const worker = { ...sessionAgent(), id: 'agent-worker', root }
  const text = state.sections[0].text({ scope: root })
  assert.match(text, /Director/)
  assert.match(text, /worker/i)
  // rootOf returns the same object for the root; a different agent is not a root
  assert.equal(state.sections[0].text({ scope: worker }), '')
})

test('a worker inherits the session route unless the owner names a model', async () => {
  const { state } = harness({ freeOnly: false })
  const spawn = toolOf(state, 'director_spawn')
  const root = sessionAgent('session-route')
  await spawn.execute({ agent: 'coder', task: 'Implement the endpoint.' }, { agent: root, signal: new AbortController().signal })
  assert.equal(state.activations.at(-1).agentOptions, undefined, 'no agentOptions means inherit the session route')

  await spawn.execute({ agent: 'qa', task: 'Verify it.', model: 'deepseek-v4.1-flash', provider: 'deepseek' }, { agent: root, signal: new AbortController().signal })
  const chosen = state.activations.at(-1).agentOptions
  assert.equal(chosen.provider, 'deepseek')
  assert.equal(chosen.model, 'deepseek-v4.1-flash')
})

test('a spawned task records its goal line under the worker workspace, not the repository', async () => {
  const { state, workspace } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const root = sessionAgent('session-goal-root')
  const repoGoal = join(process.cwd(), 'goal.md')
  const before = existsSync(repoGoal) ? readFileSync(repoGoal, 'utf8') : null
  const started = await spawn.execute({ agent: 'coder', task: 'Keep the tree clean.', subject: 'Tree clean' }, { agent: root, signal: new AbortController().signal })
  assert.equal(started.queued, false)
  // The fallback must not have written anything into the working tree either.
  const after = existsSync(repoGoal) ? readFileSync(repoGoal, 'utf8') : null
  assert.equal(after, before, 'the repository goal file must be untouched')
  // The fake agent's cwd is the harness workspace, so the goal recorder must
  // create its file there instead of falling back to process.cwd() (issue #32).
  const goal = join(workspace, 'goal.md')
  assert.equal(existsSync(goal), true, 'the goal file belongs to the agent workspace')
  assert.match(readFileSync(goal, 'utf8'), /- \d{4}-\d{2}-\d{2} · task_\w+ — Tree clean: Keep the tree clean\./)
})

test('explicit worker models honour free-only mode', async () => {
  const { state } = harness({ freeOnly: true, allowedProviders: ['openrouter'] })
  const spawn = toolOf(state, 'director_spawn')
  const root = sessionAgent('session-free')
  await assert.rejects(
    () => spawn.execute({ agent: 'coder', task: 'x', provider: 'deepseek', model: 'deepseek-v4.1-flash' }, { agent: root, signal: new AbortController().signal }),
    /free-only mode/,
  )
  const allowed = await spawn.execute({ agent: 'coder', task: 'y', provider: 'openrouter', model: 'free/model' }, { agent: root, signal: new AbortController().signal })
  assert.equal(allowed.queued, false)
  assert.equal(state.activations.at(-1).agentOptions.provider, 'openrouter')
})

test('spawn fills the pool, queues the overflow and resumes on release', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-pool')
  const exec = { agent, signal: new AbortController().signal }

  const first = await spawn.execute({ agent: 'coder', task: 'Implement the endpoint.' }, exec)
  assert.equal(first.queued, false)
  assert.equal(first.workerId.length > 0, true)
  const second = await spawn.execute({ agent: 'qa', task: 'Verify the endpoint.' }, exec)
  assert.equal(second.queued, false)
  const third = await spawn.execute({ agent: 'architect', task: 'Review the design.' }, exec)
  assert.equal(third.queued, true)
  assert.equal(third.reason, 'worker-limit-reached')

  const status = await toolOf(state, 'director_status').execute({})
  assert.equal(status.company.activeWorkers, 2)
  assert.equal(status.company.queued, 1)

  // A finished worker frees its slot and the queued task starts automatically.
  // Poll the company state instead of sleeping a fixed 10 ms: the drain is
  // asynchronous, and a fixed sleep is what made this test flaky on a loaded
  // runner.
  state.handlers.get('subagent/end')({ id: first.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'done: files changed a.js' }] })
  let after = await toolOf(state, 'director_status').execute({})
  for (let attempt = 0; attempt < 100 && after.company.queued !== 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    after = await toolOf(state, 'director_status').execute({})
  }
  assert.equal(after.company.queued, 0)
  assert.equal(after.company.review + after.company.running, 3)
})

test('a worker report moves the task to review with the report text', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-report')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route' }, { agent, signal: new AbortController().signal })
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Accomplishments: added /health' }] })
  const task = await toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  assert.equal(task.status, 'REVIEW_REQUIRED')
  assert.match(task.report, /added \/health/)
})

test('raw spawns are refused before they can create a third worker', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-guard')
  await spawn.execute({ agent: 'coder', task: 'one' }, { agent, signal: new AbortController().signal })
  await spawn.execute({ agent: 'qa', task: 'two' }, { agent, signal: new AbortController().signal })
  const denial = state.guard({ name: 'subagent', agent })
  assert.ok(denial, 'a third worker cannot be created through the subagent tool')
})

test('the HTTP route serves state and applies a config write', async () => {
  const { state } = harness()
  const route = state.routes[0]
  const call = (method, url, body) => new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    const chunks = []
    let statusCode = 200
    const res = {
      setHeader() {},
      set statusCode(value) {
        statusCode = value
      },
      get statusCode() {
        return statusCode
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)))
        resolve({ status: statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })

  const stateResponse = await call('GET', '/director/api/state')
  assert.equal(stateResponse.status, 200)
  assert.equal(stateResponse.body.stats.company.maxWorkers, 2)

  const write = await call('POST', '/director/api/config', { patch: { maxWorkers: 3, mergePolicy: 'auto-after-checks' } })
  assert.equal(write.status, 200)
  assert.equal(write.body.config.maxWorkers, 3)
  assert.equal(write.body.config.mergePolicy, 'auto-after-checks')

  const bad = await call('POST', '/director/api/config', { patch: { maxWorkers: 0 } })
  assert.equal(bad.status, 400)
})

test('the kanban and improve tools are registered with object schemas', () => {
  const { state } = harness()
  const names = state.tools.map(item => item.name)
  assert.ok(names.includes('director_kanban'))
  assert.ok(names.includes('director_improve'))
  for (const definition of state.tools) {
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.output.schema.type, 'object')
  }
})

test('spawning a worker mirrors the task onto the kanban board', async () => {
  const { state } = harness()
  await toolOf(state, 'director_spawn').execute(
    { agent: 'coder', task: 'Write the fix', subject: 'Fix login' },
    { agent: sessionAgent('sess-kanban') },
  )
  await new Promise(resolve => setTimeout(resolve, 20))
  const card = state.executed.find(call => call.name === 'kanban_add_card')
  assert.ok(card, `a card was created: ${JSON.stringify(state.executed.map(call => call.name))}`)
  assert.equal(card.args.title, 'Fix login')
  const task = state.tools.find(item => item.name === 'director_task')
  const listed = await task.execute({ action: 'list' })
  assert.ok(listed.tasks[0].kanbanCardId, 'the card id is stored on the task')
})

test('a mirror failure keeps an existing blocker and reports kanban/failed once', async () => {
  const { state } = harness({ failTools: ['kanban_add_card'] })
  const task = toolOf(state, 'director_task')
  // No agent in the exec context: the create-time mirror is skipped, so only the
  // explicit sync below can fail.
  const created = await task.execute({ action: 'create', subject: 'Blocked mirror' })
  // addTask starts every card without a blocker, so the CEO has to set one.
  await task.execute({ action: 'update', id: created.id, blocker: 'waiting on review' })
  const kanban = toolOf(state, 'director_kanban')
  const synced = await kanban.execute({ action: 'sync', taskId: created.id }, { agent: sessionAgent('sess-mirror') })
  assert.equal(synced.synced, null, 'a failed mirror returns no link')
  const after = await task.execute({ action: 'get', id: created.id })
  assert.match(after.blocker, /waiting on review/, 'the real blocker survives the mirror failure')
  assert.match(after.blocker, /kanban-mirror/, 'the mirror failure is appended, not substituted')
  const route = state.routes[0]
  const response = { statusCode: 0, body: '', setHeader() {}, end(body) { this.body = body } }
  const request = { method: 'GET', url: '/director/api/state' }
  await route.handler(request, response)
  let payload
  try {
    payload = JSON.parse(response.body)
  } catch {
    assert.fail(`the state route answered invalid JSON: ${response.body.slice(0, 200)}`)
  }
  const failed = payload.events.filter(event => event.type === 'kanban/failed')
  assert.equal(failed.length, 1, 'the bridge reports the failure exactly once')
  assert.match(failed[0].detail ?? failed[0].note ?? JSON.stringify(failed[0]), /kanban_add_card is unavailable/)
})

test('a successful sync clears a stale kanban-mirror blocker and keeps a real one', async () => {
  const { state } = harness()
  const task = toolOf(state, 'director_task')
  // A recovered card: the mirror failed earlier, then a later sync succeeds.
  const recovered = await task.execute({ action: 'create', subject: 'Recovered mirror' })
  await task.execute({ action: 'update', id: recovered.id, blocker: 'kanban-mirror' })
  // A real blocker that also carries the mirror failure must survive.
  const real = await task.execute({ action: 'create', subject: 'Real blocker' })
  await task.execute({ action: 'update', id: real.id, blocker: 'waiting on review; kanban-mirror' })

  const kanban = toolOf(state, 'director_kanban')
  const exec = { agent: sessionAgent('sess-recovered') }
  const recoveredSync = await kanban.execute({ action: 'sync', taskId: recovered.id }, exec)
  const realSync = await kanban.execute({ action: 'sync', taskId: real.id }, exec)
  assert.ok(recoveredSync.synced?.cardId, 'the recovered card synced')
  assert.ok(realSync.synced?.cardId, 'the card with a real blocker synced')

  const afterRecovered = await task.execute({ action: 'get', id: recovered.id })
  assert.equal(afterRecovered.blocker, null, 'the stale kanban-mirror blocker is cleared')
  const afterReal = await task.execute({ action: 'get', id: real.id })
  assert.equal(afterReal.blocker, 'waiting on review', 'the real blocker survives the clear')
})

test('director_kanban reads the board and mirrors open tasks', async () => {
  const { state } = harness()
  const kanban = toolOf(state, 'director_kanban')
  const board = await kanban.execute({ action: 'board' }, { agent: sessionAgent('sess-k2') })
  assert.ok(Array.isArray(board.columns))
  const synced = await kanban.execute({ action: 'sync' }, { agent: sessionAgent('sess-k2') })
  assert.equal(typeof synced.synced, 'number')
})

test('the improve tool lists, reviews and refuses a policy change', async () => {
  const { state } = harness()
  const improve = toolOf(state, 'director_improve')
  const listed = await improve.execute({ action: 'list' }, {})
  assert.deepEqual(listed.improvements, [])
  await assert.rejects(
    () => improve.execute({ action: 'propose', kind: 'config', title: 'Disable guard', patch: { patch: { enforceGlobalSpawn: false } } }, {}),
    /cannot change/,
  )
  const created = await improve.execute({ action: 'propose', kind: 'lesson', title: 'A lesson', patch: { text: 'remember' } }, {})
  assert.equal(created.status, 'proposed')
  const applied = await improve.execute({ action: 'apply', id: created.id }, {})
  assert.equal(applied.status, 'applied')
})

test('the API rejects a body that is not a JSON object', async () => {
  const { state } = harness()
  const route = state.routes[0]
  const response = { statusCode: 0, body: '', setHeader() {}, end(body) { this.body = body } }
  const request = async body => {
    const stream = Readable.from([Buffer.from(body)])
    stream.method = 'POST'
    stream.url = '/director/api/config'
    await route.handler(stream, response)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await request('[1,2,3]')
  assert.equal(response.statusCode, 400)
  assert.match(JSON.parse(response.body).error, /JSON object/)
  await request('{')
  assert.equal(response.statusCode, 400)
})

test('the state route carries kanban and improvement sections', async () => {
  const { state } = harness()
  const route = state.routes[0]
  const response = { statusCode: 0, body: '', setHeader() {}, end(body) { this.body = body } }
  await route.handler({ method: 'GET', url: '/director/api/state' }, response)
  const payload = JSON.parse(response.body)
  assert.equal(payload.kanban.enabled, true)
  assert.equal(payload.kanban.boardTitle, 'Director')
  assert.deepEqual(payload.improvements, [])
})

test('a flow card walks implement, verify, repair, review and the merge stage without a CEO turn', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-flow')
  const exec = { agent, signal: new AbortController().signal }
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, exec)
  assert.equal(started.queued, false)

  // The stage hand-off awaits a worker start, so give the event loop room
  // instead of assuming one microtask turn is enough.
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 120)); await new Promise(resolve => setImmediate(resolve)) }
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  report(started.childId, 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  await settle()
  let task = await taskNow()
  assert.equal(task.flow.stage, 'verify')
  assert.match(task.assignee, /^qa:/)

  report(checkerOf(task), 'FINDINGS:\n- a.mjs:3 reads a stale cache\n\nDIRECTOR-VERDICT: FAIL')
  await settle()
  task = await taskNow()
  assert.equal(task.flow.stage, 'repair')
  assert.equal(task.flow.round, 2)
  assert.match(task.assignee, /^coder/)
  assert.match(task.brief, /a\.mjs:3 reads a stale cache/)

  report(checkerOf(task), 'Fixed the cache read.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  await settle()
  task = await taskNow()
  assert.equal(task.flow.stage, 'verify')

  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  await settle()
  task = await taskNow()
  assert.equal(task.flow.stage, 'review')

  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  assert.equal(task.flow.stage, 'merge')
  assert.match(task.assignee, /^coder/)
  assert.equal(task.prUrl, 'https://github.com/g0GobliN/dsh-director/pull/99')
})

// advanceFlow writes the merge allowance and saves the task, so a hop is not
// synchronous. Poll the observed task instead of sleeping a fixed time; a fixed
// sleep is what made these tests flaky on a loaded runner.
async function waitFor(taskNow, predicate, label) {
  let task = await taskNow()
  for (let attempt = 0; attempt < 100 && !predicate(task); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    task = await taskNow()
  }
  assert.ok(predicate(task), `timed out waiting for ${label}; saw stage ${task.flow?.stage} status ${task.status}`)
  return task
}

// A stage is only reportable once advanceFlow has bound the worker that runs
// it: the spawned binding is what admits the next report, so poll for both.
const atStage = name => now => now.flow?.stage === name && now.flow?.spawned?.stage === name

test('a PASS that names the command it ran advances the card and records the evidence', async () => {
  const { state, home } = harness()
  const workspace = join(home, 'workspace')
  const spawn = toolOf(state, 'director_spawn')
  // The CEO's workspace is where the worker runs; it is not the company home.
  const agent = { ...sessionAgent('session-evidence-pass'), cwd: workspace }
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed', plan: { stages: [
    { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: ['npm test'] },
    { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true, verify: ['npm test'] },
    { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'merge', role: 'coder', gate: 'merge' },
  ] } }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n- npm run check exit 0\n\nDIRECTOR-VERDICT: PASS' }] })
  const task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  assert.equal(task.flow.stage, 'verify')
  // One entry per claimed command, each stamped with the stage that ran it,
  // the workspace it ran in, the worker and when it was reported.
  const claimed = task.evidence.filter(entry => entry.source !== 'executor')
  assert.deepEqual(claimed.map(entry => [entry.stage, entry.round, entry.command, entry.exitCode]), [
    ['implement', 1, 'npm test', 0],
    ['implement', 1, 'npm run check', 0],
  ])
  for (const entry of claimed) {
    assert.equal(entry.cwd, workspace)
    assert.equal(typeof entry.workerId, 'string')
    assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T/)
  }
  // The stage declares `npm test`, so the executor ran it itself. The measured
  // record carries the host's exit code and a digest of what it printed.
  const measured = task.evidence.filter(entry => entry.source === 'executor')
  assert.deepEqual(measured.map(entry => [entry.stage, entry.round, entry.command, entry.exitCode]), [
    ['implement', 1, 'npm test', 0],
  ])
  assert.match(measured[0].cwd, /director-workspace-/)
  assert.match(measured[0].at, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(typeof measured[0].workerId === 'string' || measured[0].workerId === null, true, 'the worker that ran the report is named, or the run has no worker')
  assert.match(measured[0].digest, /^[0-9a-f]{64}$/)
})

test('a measured non-zero verify command holds the card and names the stage and command', async () => {
  const { state } = harness({ bashExit: 1 })
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-verify-failed')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed', plan: { stages: [
    { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: ['npm test'] },
    { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true, verify: ['npm test'] },
    { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'merge', role: 'coder', gate: 'merge' },
  ] } }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  // The claim names a different command than the stage declares, so the card
  // is held by the measurement rather than by a contradiction.
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm run check` exit 0\n\nDIRECTOR-VERDICT: PASS' }] })
  const held = await waitFor(taskNow, now => /verify command/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.flow.stage, 'implement')
  assert.equal(held.status, 'REVIEW_REQUIRED')
  assert.equal(held.blocker, 'flow: stage "implement" verify command "npm test" exited 1')
  const measured = held.evidence.filter(entry => entry.source === 'executor')
  assert.deepEqual(measured.map(entry => [entry.command, entry.exitCode]), [['npm test', 1]])
})

test('a worker claim the executor measured differently holds the card and records both', async () => {
  const { state } = harness({ bashExit: 1 })
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-verify-contradicted')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed', plan: { stages: [
    { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: ['npm test'] },
    { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true, verify: ['npm test'] },
    { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'merge', role: 'coder', gate: 'merge' },
  ] } }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS' }] })
  const held = await waitFor(taskNow, now => /the executor measured/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.status, 'REVIEW_REQUIRED')
  assert.equal(held.blocker, 'flow: the worker reported exit 0 for "npm test" but the executor measured 1')
  // BOTH remain on the record: the claim is what the worker said, the measured
  // entry is what the host saw, and the disagreement is the finding.
  assert.deepEqual(held.evidence.map(entry => [entry.source ?? 'worker', entry.command, entry.exitCode]), [
    ['worker', 'npm test', 0],
    ['executor', 'npm test', 1],
  ])
})

test('a host that cannot run the verify command holds instead of advancing on a claim', async () => {
  const { state } = harness({ failTools: ['bash'] })
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-verify-noshell')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed', plan: { stages: [
    { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: ['npm test'] },
    { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true, verify: ['npm test'] },
    { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
    { id: 'merge', role: 'coder', gate: 'merge' },
  ] } }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  // The claim is well-formed and reports exit 0; a host that cannot run the
  // command still must not let that sentence advance the card.
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS' }] })
  const held = await waitFor(taskNow, now => /cannot run/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.flow.stage, 'implement')
  assert.equal(held.status, 'REVIEW_REQUIRED')
  assert.equal(held.blocker, 'flow: the executor cannot run "npm test" on this host, so the stage cannot be verified')
  assert.equal(held.evidence.some(entry => entry.source === 'executor'), false)
})

test('a stage that declares no verify commands keeps the claim-only behaviour', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-verify-unmeasured')
  // Claim-only is now an explicit choice: this card declares a plan with no
  // commands and says so, so it moves on its reported evidence (issue #34).
  const plan = { stages: [{ id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: [] }, { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] }, { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] }, { id: 'merge', role: 'coder', gate: 'merge' }] }
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, plan, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  report(started.childId, 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  // The stage declares nothing and the card asked for claim-only handling, so
  // it moves on its reported evidence, exactly as it did before measurement.
  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  assert.equal(task.flow.stage, 'review')
  assert.equal(task.evidence.some(entry => entry.source === 'executor'), false, 'nothing was measured, because nothing was declared')
})

test('a PASS with no command that ran holds the card and names the stage', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-evidence-missing')
  const plan = { stages: [{ id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: [] }, { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] }, { id: 'merge', role: 'coder', gate: 'merge' }] }
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, plan, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  // A sentence is not a gate: this says PASS but names no command that ran.
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented the route.\n\nDIRECTOR-VERDICT: PASS' }] })
  const held = await waitFor(taskNow, now => /without a command that ran/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.flow.stage, 'implement')
  assert.equal(held.status, 'REVIEW_REQUIRED')
  assert.equal(held.blocker, 'flow: stage "implement" reported PASS without a command that ran, so the card is waiting on evidence')
  assert.deepEqual(held.evidence, [])
})

test('a PASS whose evidence block cannot be read holds the card and names the line', async () => {
  const { state, home } = harness()
  const workspace = join(home, 'workspace')
  const spawn = toolOf(state, 'director_spawn')
  const agent = { ...sessionAgent('session-evidence-malformed'), cwd: workspace }
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  // One readable bullet does not make a half-unreadable block evidence.
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n- npm test\n\nDIRECTOR-VERDICT: PASS' }] })
  const held = await waitFor(taskNow, now => /cannot be read/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.flow.stage, 'implement')
  assert.equal(held.status, 'REVIEW_REQUIRED')
  assert.equal(held.blocker, 'flow: stage "implement" reported EVIDENCE line 5, which cannot be read, so the card is waiting on evidence')
  // The readable bullet is still recorded; only the malformed line is held back.
  assert.deepEqual(held.evidence.map(entry => entry.command), ['npm test'])
})

// Walk a flow card from spawn to a trusted review PASS, then hand back the task
// as the review stage left it. Shared by the merge tests below.
async function walkToReview(state, started) {
  // The stage hand-off awaits a worker start, so give the event loop room
  // instead of assuming one microtask turn is enough.
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 120)); await new Promise(resolve => setImmediate(resolve)) }
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  report(started.childId, 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  return { task, taskNow, report, checkerOf }
}

test('a trusted review pass pins the head, the merge stage spends the allowance, and the card completes with the merge commit', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-merge')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const { task, taskNow, report, checkerOf } = await walkToReview(state, started)
  assert.equal(task.flow.stage, 'review')

  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  assert.equal(mergeStage.flow.stage, 'merge')
  assert.equal(mergeStage.status, 'RUNNING')
  assert.equal(mergeStage.prUrl, 'https://github.com/g0GobliN/dsh-director/pull/99')
  // The brief pins the reviewed head and only then names the merge command.
  assert.match(mergeStage.brief, /gh pr view 99 --json headRefOid/)
  assert.match(mergeStage.brief, /abababababababababababababababababababab/)
  assert.match(mergeStage.brief, /gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab/)
  assert.match(mergeStage.brief, /MERGED <merge-commit-sha>/)
  // The review's own run is on the record before the merge gate may close, and
  // it belongs to the round the merge closes rather than an earlier one.
  assert.deepEqual(mergeStage.evidence.filter(entry => entry.stage === 'review' && entry.exitCode === 0).map(entry => entry.command), ['npm test'])
  assert.ok(mergeStage.evidence.filter(entry => entry.stage === 'review').every(entry => entry.round === mergeStage.flow.round))

  // The shell spends the allowance exactly as the guard would; the MERGED line
  // alone would leave the token on disk and the card open.
  const spent = claimAllowance({ dir: home, command: 'gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab' })
  assert.equal(spent.ok, true)
  report(mergeStage.assignee.split(':')[1], 'Head verified.\nhttps://github.com/g0GobliN/dsh-director/pull/99\nMERGED cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  const done = await waitFor(taskNow, now => now.status === 'COMPLETED', 'the completed card')
  assert.equal(done.status, 'COMPLETED')
  assert.equal(done.mergeCommit, 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  assert.equal(done.prUrl, 'https://github.com/g0GobliN/dsh-director/pull/99')
})

test('a comment the implementer posted on the pull request carries the card to merge', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-voice')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 120)); await new Promise(resolve => setImmediate(resolve)) }
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  // The implementer pushed, so it is the implementer who spoke on the PR.
  report(started.childId, 'Implemented and pushed.\n\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-7\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  assert.equal(task.prComment, 'https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-7')

  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  // The reviewer did not push, so its report has no PR-COMMENT line: the card
  // still advances on the comment already recorded against it.
  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  assert.equal(mergeStage.flow.stage, 'merge')
})

test('a comment GitHub reports on the pull request unblocks a card with no record', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-voice-github')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  // Nobody echoed the comment in a report, and the record is empty — but the
  // pull request does carry the discussion, so the card is not falsely blocked.
  report(started.childId, 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  // The shape `gh pr view --json comments,viewer` answers: the worker's own
  // account is the viewer, so its comment is the one that counts.
  // The note names the card it moved: the same account also posts reviews, so
  // authorship alone would let a review comment stand in for the worker's note.
  state.gh = { viewer: 'g0GobliN', comments: [{ url: 'https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-42', author: { login: 'g0GobliN' }, body: `Pushed the head pin and said why.\n\nDIRECTOR-CARD: ${started.taskId}` }] }
  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  assert.equal(mergeStage.flow.stage, 'merge')
  assert.equal(mergeStage.prComment, 'https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-42')
})

test('a failed pull-request lookup blocks on the lookup, not on silence', async () => {
  // The shell still runs the stage's verify command; only `gh` is unavailable.
  const { state } = harness({ ghUnavailable: true })
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-voice-unverifiable')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  report(started.childId, 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const blocked = await waitFor(taskNow, current => current.status === 'BLOCKED', 'the blocked card')
  // The comment may exist; the host could not ask. Saying "never explained"
  // would blame the worker for the plugin's own blind spot.
  assert.match(blocked.blocker, /could not be verified on GitHub/)
  assert.equal(blocked.flow.stage, 'review')
})

test('a comment on another pull request does not satisfy the merge gate', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-voice-wrong')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  const report = (childId, text) => state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text }] })
  const checkerOf = task => task.assignee.split(':')[1]

  report(started.childId, 'Implemented.\n\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/98#issuecomment-7\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  let task = await waitFor(taskNow, atStage('verify'), 'the verify stage')
  report(checkerOf(task), 'Re-ran the tests: green.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  task = await waitFor(taskNow, atStage('review'), 'the review stage')
  // The card merges pull/99; the recorded comment is on pull/98, so it is not
  // evidence that this change was ever explained.
  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const blocked = await waitFor(taskNow, now => now.status === 'BLOCKED', 'the blocked card')
  assert.match(blocked.blocker, /no pull-request comment was recorded/)
})

test('a merge the remote never recorded is held, not completed', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-unmerged')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const { task, taskNow, report, checkerOf } = await walkToReview(state, started)

  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  claimAllowance({ dir: home, command: 'gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab' })
  // The command was admitted (the claim exists) but GitHub still shows it open.
  state.gh = { state: 'OPEN', mergeCommit: null }
  report(mergeStage.assignee.split(':')[1], 'https://github.com/g0GobliN/dsh-director/pull/99\nMERGED cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  const held = await waitFor(taskNow, now => /could not be verified against GitHub/.test(now.blocker ?? ''), 'the held card')
  assert.match(held.blocker, /\(the pull request is OPEN, not MERGED\)/)
  assert.equal(held.mergeCommit ?? null, null)
  // The claim is dropped, so the merge can be attempted again straight away.
  assert.equal(existsSync(claimFile(home, 99)), false)
})

test('a merge reported at another commit than GitHub recorded is held', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-wrong-sha')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const { task, taskNow, report, checkerOf } = await walkToReview(state, started)

  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  claimAllowance({ dir: home, command: 'gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab' })
  state.gh = { state: 'MERGED', mergeCommit: { oid: 'ef'.repeat(20) } }
  report(mergeStage.assignee.split(':')[1], 'https://github.com/g0GobliN/dsh-director/pull/99\nMERGED cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  const held = await waitFor(taskNow, now => /GitHub merged efef/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.mergeCommit ?? null, null)
})

test('a merge from a different head than the reviewed one is held', async () => {
  const { state, home } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-moved-head')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const { task, taskNow, report, checkerOf } = await walkToReview(state, started)

  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  claimAllowance({ dir: home, command: 'gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab' })
  // The pull request merged from a newer head than the one that was reviewed.
  state.gh = { state: 'MERGED', headRefOid: 'ef'.repeat(20), mergeCommit: { oid: 'cd'.repeat(20) } }
  report(mergeStage.assignee.split(':')[1], 'https://github.com/g0GobliN/dsh-director/pull/99\nMERGED cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  const held = await waitFor(taskNow, now => /merged from efef/.test(now.blocker ?? ''), 'the held card')
  assert.match(held.blocker, /not the reviewed abab/)
  assert.equal(held.mergeCommit ?? null, null)
})

test('a MERGED line for a pull request GitHub never merged does not complete the card', async () => {
  const { state, home } = harness()
  state.gh = { state: 'OPEN', mergeCommit: null }
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-fake-merge')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const { task, taskNow, report, checkerOf } = await walkToReview(state, started)

  report(checkerOf(task), 'Reviewed the diff.\n\nHEAD-SHA: abababababababababababababababababababab\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const mergeStage = await waitFor(taskNow, atStage('merge'), 'the merge stage')
  // The guard admitted a merge command, but GitHub still shows the pull
  // request open: the MERGED line is the worker's claim, not a merge.
  claimAllowance({ dir: home, command: 'gh pr merge 99 --squash --delete-branch --match-head-commit abababababababababababababababababababab' })
  report(mergeStage.assignee.split(':')[1], 'https://github.com/g0GobliN/dsh-director/pull/99\nMERGED cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd')
  const held = await waitFor(taskNow, now => /could not be verified/.test(now.blocker ?? ''), 'the held card')
  assert.equal(held.mergeCommit ?? null, null)
})

test('a trusted review pass that names no head commit blocks the card instead of merging', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-no-head')
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed' }, { agent, signal: new AbortController().signal })
  const { task: reviewed, taskNow, report, checkerOf } = await walkToReview(state, started)

  report(checkerOf(await taskNow()), 'Reviewed the diff.\n\nhttps://github.com/g0GobliN/dsh-director/pull/99\nPR-COMMENT: https://github.com/g0GobliN/dsh-director/pull/99#issuecomment-1\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS')
  const task = await waitFor(taskNow, now => now.status === 'BLOCKED', 'the blocked card')
  assert.equal(task.status, 'BLOCKED')
  assert.match(task.blocker, /names no head commit/)
  assert.equal(task.mergeCommit, null)
})

test('a queued flow card binds the worker that finally runs it', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-queued-flow')
  const exec = { agent, signal: new AbortController().signal }
  const blockerA = await spawn.execute({ agent: 'coder', task: 'Hold one' }, exec)
  const blockerB = await spawn.execute({ agent: 'qa', task: 'Hold two' }, exec)
  assert.equal(blockerB.queued, false)
  const queuedFlow = await spawn.execute({ agent: 'coder', task: 'Queued flow work', subject: 'Queued flow', flow: true, measure: 'claimed' }, exec)
  assert.equal(queuedFlow.queued, true)

  // The stage hand-off awaits a worker start, so give the event loop room
  // instead of assuming one microtask turn is enough.
  const settle = async () => { await new Promise(resolve => setTimeout(resolve, 120)); await new Promise(resolve => setImmediate(resolve)) }
  state.handlers.get('subagent/end')({ id: blockerA.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'one done' }] })
  await settle()

  const running = await toolOf(state, 'director_task').execute({ action: 'get', id: queuedFlow.taskId })
  assert.equal(running.status, 'RUNNING')
  assert.match(running.assignee, /:child-/)
  // The start that drains the queue binds the stage claim; without it this
  // card's report would be ignored by advanceFlow's worker-id guard.
  assert.equal(running.flow.spawned.stage, 'implement')
  assert.equal(typeof running.flow.spawned.workerId, 'string')
  const childId = running.assignee.split(':')[1]
  state.handlers.get('subagent/end')({ id: childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS' }] })
  await settle()
  const advanced = await toolOf(state, 'director_task').execute({ action: 'get', id: queuedFlow.taskId })
  assert.equal(advanced.flow.stage, 'verify')
})

// --- issue #7: every tool reply must survive a JSON round-trip -------------

function assertLossless(label, value) {
  let serialised
  let parsed
  assert.doesNotThrow(() => { serialised = JSON.stringify(value) }, `${label} serialises`)
  assert.equal(typeof serialised, 'string', `${label} serialises to text`)
  assert.doesNotThrow(() => { parsed = JSON.parse(serialised) }, `${label} parses back`)
  assert.deepEqual(parsed, value, `${label} is lossless JSON`)
}

test('director_memory write and append reply with lossless JSON (issue #7)', async () => {
  const { state, home } = harness()
  try {
    const memory = toolOf(state, 'director_memory')
    // A ceo/company entry has no id, so the reply must not carry `id: undefined`.
    const written = await memory.execute({ action: 'write', scope: 'ceo', content: 'worker-model=inherit' })
    assertLossless('director_memory write ceo', written)
    assert.equal(written.id, null)
    assert.equal(written.scope, 'ceo')
    const appended = await memory.execute({ action: 'append', scope: 'ceo', content: 'worker-model=inherit' })
    assertLossless('director_memory append ceo', appended)
    const project = await memory.execute({ action: 'write', scope: 'project', id: 'alpha', content: 'note' })
    assertLossless('director_memory write project', project)
    assert.equal(project.id, 'alpha')
    assert.equal(readFileSync(join(home, 'memory', 'projects', 'alpha.md'), 'utf8'), 'note')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('director_status reply stays lossless after a memory write (issue #7)', async () => {
  const { state, home } = harness()
  try {
    await toolOf(state, 'director_memory').execute({ action: 'write', scope: 'ceo', content: 'worker-model=inherit' })
    const status = await toolOf(state, 'director_status').execute({})
    assertLossless('director_status', status)
    // The memory/updated event used to embed `data.id === undefined`.
    const updated = status.events.find(event => event.type === 'memory/updated')
    assert.ok(updated, 'the memory write is recorded as an event')
    assert.equal(updated.data.id, null)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('director_spawn reply is lossless when the host returns only the child id (issue #7)', async () => {
  const { state, home } = harness({ omitChildName: true })
  try {
    const exec = { agent: sessionAgent('session-lossless'), signal: new AbortController().signal }
    const started = await toolOf(state, 'director_spawn').execute({ agent: 'coder', task: 'Implement the endpoint.', subject: 'Endpoint' }, exec)
    assertLossless('director_spawn', started)
    // The host never named the child, so the reply does not invent a name.
    assert.equal('name' in started, false)
    assert.equal(started.childId, 'child-1')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a measured command runs in the workspace it names, not wherever the host starts', async () => {
  const { state } = harness()
  const spawn = toolOf(state, 'director_spawn')
  const agent = sessionAgent('session-verify-cwd')
  const plan = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false, verify: ['npm test'] },
      { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] },
      { id: 'merge', role: 'coder', gate: 'merge' },
    ],
  }
  const started = await spawn.execute({ agent: 'coder', task: 'Add the health route.', subject: 'Health route', flow: true, measure: 'claimed', plan }, { agent, signal: new AbortController().signal })
  const taskNow = () => toolOf(state, 'director_task').execute({ action: 'get', id: started.taskId })
  state.handlers.get('subagent/end')({ id: started.childId, stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'Implemented.\n\nEVIDENCE:\n- `npm test` exit 0\n\nDIRECTOR-VERDICT: PASS' }] })

  await waitFor(taskNow, task => task.flow.stage === 'verify', 'the verify stage')
  // The directory travels inside the command, so a host that ignores `workdir`
  // cannot make a suite in another tree look like proof of this one.
  assert.equal(state.merges.some(command => /^cd '.+' && npm test$/.test(command)), true, `no pinned command among ${JSON.stringify(state.merges)}`)
})
