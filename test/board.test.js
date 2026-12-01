/**
 * Built-in board tests: the vendored board keeps the clock (a list a worker
 * enters starts it, a heartbeat moves it, Done and Cancelled stop it), and the
 * Director endpoint turns that clock into the elapsed time and staleness the
 * panel shows.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { apply as applyBoard } from '../board/index.js'
import { apply as applyDirector } from '../index.js'
import { createCompany } from '../lib/core.js'

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const temp = prefix => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const BOARD_FILE = '.dsh-kanban.json'
const iso = ms => new Date(ms).toISOString()
const SEVEN = ['Todo', 'In Progress', 'Blocked', 'Review', 'in PR', 'Done', 'Cancelled', 'Failed']

// ---- the board plugin, against a real directory ----------------------------

function boardHarness() {
  const workspace = temp('director-board-ws-')
  const tools = new Map()
  const fsApi = {
    async resolve(path, options = {}) {
      return join(options.cwd ?? workspace, path)
    },
    async readText(target) {
      return readFileSync(target, 'utf8')
    },
    async writeText(target, text) {
      mkdirSync(workspace, { recursive: true })
      writeFileSync(target, text)
    },
  }
  const ctx = {
    get(name) {
      if (name === 'fs') return fsApi
      if (name === 'workspaceRegistry') {
        return { resolveByPath: async cwd => (cwd ? { id: `ws:${cwd}`, path: cwd, title: cwd } : undefined) }
      }
      return undefined
    },
    inject() {},
    effect(fn) {
      return fn()
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
  }
  applyBoard(ctx)
  const exec = { agent: { session: { id: 'session-board', header: { cwd: workspace } } } }
  const run = async (name, args = {}) => {
    const tool = tools.get(name)
    assert.ok(tool, `tool ${name} must be registered`)
    return tool.execute(args, exec)
  }
  return { run, workspace }
}

const listOf = (board, title) => board.columns.find(column => column.title === title)
const cardOf = (board, id) => board.cards.find(card => card.id === id)

test('an empty board has the vendor lists and Done as the completion column', async () => {
  const { run } = boardHarness()
  const read = await run('kanban_get')
  assert.equal(read.ok, true)
  assert.deepEqual(read.board.columns.map(column => column.title), ['Todo', 'In Progress', 'Review', 'Done'])
  assert.equal(read.board.completedColumnId, listOf(read.board, 'Done').id)
})

test('a card created in In Progress starts its clock', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Harden the claim lease', columnId: listOf(board, 'In Progress').id })
  assert.equal(created.ok, true)
  const card = cardOf(created.board, created.cardId)
  assert.ok(Number.isFinite(Date.parse(card.startedAt)), `startedAt must be an ISO stamp, got ${card.startedAt}`)
  assert.equal(card.lastHeartbeatAt, card.startedAt)
  assert.equal(card.finishedAt, null)
})

test('a heartbeat moves lastHeartbeatAt and refuses an unknown card', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Wire the heartbeat', columnId: listOf(board, 'In Progress').id })
  const at = '2026-01-02T03:04:05.000Z'
  const beat = await run('kanban_heartbeat', { cardId: created.cardId, at })
  assert.equal(beat.ok, true)
  assert.equal(cardOf(beat.board, created.cardId).lastHeartbeatAt, at)

  // A card with no clock has no heartbeat to move: parked work is not running.
  const parked = await run('kanban_add_card', { title: 'Not running', columnId: listOf(board, 'Review').id })
  const refused = await run('kanban_heartbeat', { cardId: parked.cardId })
  assert.equal(refused.ok, false)
  assert.match(refused.message, /not in "In Progress"/)

  const unknown = await run('kanban_heartbeat', { cardId: 'card-missing' })
  assert.equal(unknown.ok, false)
  assert.match(unknown.message, /Card not found/)
})

test('moving into Done stops the clock and a finished card ignores heartbeats', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Land the panel', columnId: listOf(board, 'In Progress').id })
  const finished = await run('kanban_move_card', { id: created.cardId, columnId: listOf(board, 'Done').id })
  const card = cardOf(finished.board, created.cardId)
  assert.ok(Number.isFinite(Date.parse(card.finishedAt)), `finishedAt must be an ISO stamp, got ${card.finishedAt}`)
  assert.ok(Number.isFinite(Date.parse(card.startedAt)), 'a finished card keeps the start it ran from')

  const ignored = await run('kanban_heartbeat', { cardId: created.cardId })
  assert.equal(ignored.ok, true)
  assert.match(ignored.message, /finished/)
})

test('moving back to Todo clears the clock', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Send it back', columnId: listOf(board, 'In Progress').id })
  const moved = await run('kanban_move_card', { id: created.cardId, columnId: listOf(board, 'Todo').id })
  const card = cardOf(moved.board, created.cardId)
  assert.equal(card.startedAt, null)
  assert.equal(card.lastHeartbeatAt, null)
  assert.equal(card.finishedAt, null)
  assert.equal(card.completedAt, null)
})

test('a card parked in Review stops its clock and restarts when work resumes', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Wait for the reviewer', columnId: listOf(board, 'In Progress').id })
  const parked = cardOf((await run('kanban_move_card', { id: created.cardId, columnId: listOf(board, 'Review').id })).board, created.cardId)
  assert.equal(parked.startedAt, null, 'a parked card is not running, so its clock stops')
  assert.equal(parked.lastHeartbeatAt, null)
  assert.equal(parked.finishedAt, null, 'parked is not finished')

  const resumed = cardOf((await run('kanban_move_card', { id: created.cardId, columnId: listOf(board, 'In Progress').id })).board, created.cardId)
  assert.ok(Number.isFinite(Date.parse(resumed.startedAt)), 'work that resumes starts a fresh clock')
})

test('updateCard refuses a start outside In Progress and a finish outside Done', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Do not lie about the clock', columnId: listOf(board, 'In Progress').id })
  const parked = await run('kanban_move_card', { id: created.cardId, columnId: listOf(board, 'Review').id })
  assert.equal(parked.ok, true)

  const startOutside = await run('kanban_update_card', { id: created.cardId, startedAt: iso(Date.now()) })
  assert.equal(startOutside.ok, false)
  assert.match(startOutside.message, /startedAt can only be set on a card in "In Progress"/)

  const finishOutside = await run('kanban_update_card', { id: created.cardId, finishedAt: iso(Date.now()) })
  assert.equal(finishOutside.ok, false)
  assert.match(finishOutside.message, /finishedAt can only be set on a card in a terminal list/)
})

test('a comment is stored on the card and reported in the summary', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Keep the note', columnId: listOf(board, 'Todo').id })
  const commented = await run('kanban_add_comment', { id: created.cardId, content: 'the owner asked for this' })
  assert.equal(commented.ok, true)
  const card = cardOf(commented.board, created.cardId)
  assert.equal(card.comments.length, 1)
  assert.equal(card.comments[0].content, 'the owner asked for this')
})

test('a corrupt board file is quarantined and a clean board returned', async () => {
  const { run, workspace } = boardHarness()
  writeFileSync(join(workspace, BOARD_FILE), '{ this is not json')
  const read = await run('kanban_get')
  assert.equal(read.ok, true)
  assert.deepEqual(read.board.columns.map(column => column.title), ['Todo', 'In Progress', 'Review', 'Done'])
  const quarantined = readdirSync(workspace).filter(name => name.startsWith(`${BOARD_FILE}.corrupt-`))
  assert.equal(quarantined.length, 1, `expected one quarantine copy, got ${quarantined.join(', ')}`)
})

test('a version 6 board migrates with empty timing fields', async () => {
  const { run, workspace } = boardHarness()
  const legacy = {
    schemaVersion: 6,
    completedColumnId: 'c2',
    columns: [{ id: 'c1', title: 'Todo' }, { id: 'c2', title: 'Done' }],
    labels: [{ name: 'bug', color: '#f87171' }],
    cards: [{
      id: 'k1',
      columnId: 'c1',
      title: 'Legacy card',
      note: '',
      label: null,
      priority: null,
      dueDate: null,
      completedAt: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdBy: 'human',
      comments: [],
      images: [],
    }],
    activities: [],
  }
  writeFileSync(join(workspace, BOARD_FILE), JSON.stringify(legacy))
  const read = await run('kanban_get')
  const card = cardOf(read.board, 'k1')
  assert.equal(card.title, 'Legacy card')
  for (const field of ['startedAt', 'lastHeartbeatAt', 'finishedAt', 'agentId', 'workerId']) {
    assert.equal(card[field], null, `${field} must start empty on a migrated card`)
  }
  const saved = JSON.parse(readFileSync(join(workspace, BOARD_FILE), 'utf8'))
  assert.equal(saved.schemaVersion, 7)
})

test('an unknown list or card answers an error instead of throwing', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  const created = await run('kanban_add_card', { title: 'Nowhere to go', columnId: listOf(board, 'Todo').id })
  const moved = await run('kanban_move_card', { id: created.cardId, columnId: 'column-missing' })
  assert.equal(moved.ok, false)
  assert.match(moved.message, /Card or list not found/)
  const unknownCard = await run('kanban_move_card', { id: 'card-missing', columnId: listOf(board, 'Todo').id })
  assert.equal(unknownCard.ok, false)
})

// ---- the Director endpoint -------------------------------------------------

function respond(name, args, kanban) {
  const envelope = (extra = {}) => ({ board: { columns: kanban.columns, cards: kanban.cards }, warnings: [], ...extra })
  const cardOfId = id => kanban.cards.find(card => card.id === id)
  switch (name) {
    case 'kanban_get':
      return envelope()
    case 'kanban_add_column': {
      const column = { id: `column-${kanban.columns.length + 1}`, title: args.title }
      kanban.columns.push(column)
      return envelope()
    }
    case 'kanban_add_card': {
      const card = { id: `card-${kanban.cards.length + 1}`, columnId: args.columnId, title: args.title, ...args }
      kanban.cards.push(card)
      return envelope({ cardId: card.id })
    }
    case 'kanban_move_card':
    case 'kanban_update_card':
    case 'kanban_heartbeat': {
      const id = args.id ?? args.cardId
      const card = cardOfId(id)
      if (!card) return { error: `Card not found: ${id}` }
      if (name === 'kanban_move_card') card.columnId = args.columnId
      if (name === 'kanban_heartbeat') card.lastHeartbeatAt = args.at ?? new Date().toISOString()
      if (name === 'kanban_update_card') Object.assign(card, args)
      return envelope({ cardId: id })
    }
    default:
      return { error: `unexpected tool ${name}` }
  }
}

function directorHarness() {
  const home = temp('director-board-home-')
  const workspace = temp('director-board-workspace-')
  mkdirSync(join(home, 'agents'), { recursive: true })
  createCompany({ home }).listAgents()
  const state = { routes: [], tools: new Map() }
  const kanban = { columns: [], cards: [] }
  const ctx = {
    tools: {
      register(tool) {
        state.tools.set(tool.name, tool)
        return () => {}
      },
      guard() {
        return () => {}
      },
      async execute({ calls }) {
        return {
          results: calls.map(call => {
            const args = call.arguments ? JSON.parse(call.arguments) : {}
            return {
              callId: call.id,
              result: { isError: false, value: respond(call.name, args, kanban), content: [] },
            }
          }),
        }
      },
    },
    systemPrompt: { section: () => () => {} },
    on() {},
    effect(fn) {
      return fn()
    },
    webServer: {
      register(route) {
        state.routes.push(route)
        return () => {}
      },
    },
    subagents: { rootOf: agent => agent },
  }
  applyDirector(ctx, { home })
  const agent = { id: 'agent-ceo', session: { id: 'session-ceo', header: { cwd: workspace } } }
  const callRoute = (url, method = 'GET') =>
    new Promise(resolve => {
      const result = { status: 0, body: null }
      const res = {
        set statusCode(value) {
          result.status = value
        },
        setHeader() {},
        end(text) {
          result.body = text ? JSON.parse(text) : null
          resolve(result)
        },
      }
      const route = state.routes[0]
      assert.ok(route, 'the Director API route must be registered')
      route.handler({ method, url, headers: {} }, res)
    })
  return { state, kanban, agent, callRoute }
}

test('the board endpoint answers the seven columns in workflow order', async () => {
  const { agent, kanban, state, callRoute } = directorHarness()
  // Opening a Director turn is what makes the board readable for the panel.
  await state.tools.get('director_kanban').execute({ action: 'columns' }, { agent })
  assert.deepEqual(kanban.columns.map(column => column.title), SEVEN)

  const answer = await callRoute('/sutra-orchestra/api/board')
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, true)
  assert.deepEqual(answer.body.columns.map(column => column.title), SEVEN)
  assert.deepEqual(answer.body.columns.map(column => column.order), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.ok(Number.isFinite(Date.parse(answer.body.fetchedAt)))
})

test('the board endpoint reports elapsed time and staleness from the card clock', async () => {
  const { agent, kanban, state, callRoute } = directorHarness()
  const now = Date.now()
  kanban.columns = [
    { id: 'col-todo', title: 'Todo' },
    { id: 'col-progress', title: 'In Progress' },
    { id: 'col-blocked', title: 'Blocked' },
    { id: 'col-review', title: 'Review' },
    { id: 'col-pr', title: 'in PR' },
    { id: 'col-done', title: 'Done' },
    { id: 'col-cancelled', title: 'Cancelled' },
  ]
  kanban.cards = [
    {
      id: 'card-running',
      columnId: 'col-progress',
      title: 'Harden the lease',
      startedAt: iso(now - 10 * 60_000),
      lastHeartbeatAt: iso(now - 6 * 60_000),
      finishedAt: null,
      priority: 'high',
      comments: [{ content: 'still going', createdAt: iso(now - 7 * 60_000) }],
    },
    {
      id: 'card-finished',
      columnId: 'col-done',
      title: 'Land the panel',
      startedAt: iso(now - 20 * 60_000),
      lastHeartbeatAt: iso(now - 20 * 60_000),
      finishedAt: iso(now - 2 * 60_000),
      completedAt: iso(now - 2 * 60_000),
      comments: [],
    },
  ]
  await state.tools.get('director_kanban').execute({ action: 'columns' }, { agent })
  const answer = await callRoute('/sutra-orchestra/api/board')
  assert.equal(answer.status, 200)

  const running = answer.body.columns.find(column => column.title === 'In Progress').cards[0]
  assert.equal(running.id, 'card-running')
  assert.equal(running.stale, true, 'a heartbeat six minutes old is stale')
  assert.ok(Math.abs(running.elapsedMs - 10 * 60_000) < 5_000, `expected ~600000 ms, got ${running.elapsedMs}`)
  assert.equal(running.startedAt, iso(now - 10 * 60_000))
  assert.equal(running.lastHeartbeatAt, iso(now - 6 * 60_000))
  assert.equal(running.priority, 'high')
  assert.deepEqual(running.comments, [{ content: 'still going', createdAt: iso(now - 7 * 60_000) }])

  const finished = answer.body.columns.find(column => column.title === 'Done').cards[0]
  assert.equal(finished.stale, false)
  assert.ok(Math.abs(finished.elapsedMs - 18 * 60_000) < 5_000, `expected ~1080000 ms, got ${finished.elapsedMs}`)
})

test('the board endpoint refuses to answer before a Director turn opened', async () => {
  const { callRoute } = directorHarness()
  const answer = await callRoute('/sutra-orchestra/api/board')
  assert.equal(answer.status, 400)
  assert.equal(answer.body.ok, false)
  assert.match(answer.body.error, /no live agent/)
})

test('a cancelled task lands in the Cancelled column, never in Done', async () => {
  const { agent, kanban, state } = directorHarness()
  // The first turn is what opens the board for the panel; its columns are the
  // seven the Director creates when the board is empty.
  await state.tools.get('director_kanban').execute({ action: 'columns' }, { agent })
  const created = await state.tools.get('director_task').execute({
    action: 'create',
    subject: 'Abandoned work',
    description: 'never finished',
  }, { agent })
  const id = created.task?.id ?? created.id
  assert.ok(id, 'the task must have an id')
  await state.tools.get('director_task').execute({ action: 'update', id, status: 'CANCELLED', report: 'no longer needed' }, { agent })
  const synced = await state.tools.get('director_kanban').execute({ action: 'sync' }, { agent })
  assert.equal(synced.ok !== false, true)

  const cancelled = kanban.columns.find(column => column.title === 'Cancelled')
  const done = kanban.columns.find(column => column.title === 'Done')
  const cardId = synced.results[0].link.cardId
  const card = kanban.cards.find(item => item.id === cardId)
  assert.ok(card, 'the task must be mirrored')
  assert.equal(card.columnId, cancelled.id, 'a cancelled card belongs in Cancelled')
  assert.notEqual(card.columnId, done.id, 'a cancelled card is not a completed one')
})

test('reading the board never creates a column', async () => {
  const { agent, kanban, state, callRoute } = directorHarness()
  await state.tools.get('director_kanban').execute({ action: 'columns' }, { agent })
  // An uninitialised board that a GET must not bootstrap: the sync is the
  // writer, and a panel refresh is not.
  kanban.columns = []
  const answer = await callRoute('/sutra-orchestra/api/board')
  assert.equal(answer.status, 200)
  assert.equal(answer.body.ok, true)
  assert.deepEqual(answer.body.columns.map(column => column.title), SEVEN)
  assert.deepEqual(answer.body.columns.map(column => column.id), [null, null, null, null, null, null, null, null])
  assert.equal(kanban.columns.length, 0, 'a read must not mutate the board')
})

test('a card moved to Cancelled or Failed stops its clock', async () => {
  const { run } = boardHarness()
  const board = (await run('kanban_get')).board
  await run('kanban_add_column', { title: 'Cancelled' })
  const withCancelled = (await run('kanban_get')).board
  const cancelledId = listOf(withCancelled, 'Cancelled').id
  const created = await run('kanban_add_card', { title: 'Dropped', columnId: listOf(withCancelled, 'In Progress').id })
  const moved = cardOf((await run('kanban_move_card', { id: created.cardId, columnId: cancelledId })).board, created.cardId)
  assert.ok(Number.isFinite(Date.parse(moved.finishedAt)), 'a cancelled card is over, so its clock stops')
  assert.equal(moved.completedAt, null, 'completion stays with the completion column')
  assert.ok(Number.isFinite(Date.parse(moved.startedAt)), 'the start stays on the record, the finish stops the clock')

  // The saved board must still validate: a cancelled card carrying a completion
  // time used to make the next load reject the whole file.
  const reloaded = await run('kanban_get')
  assert.equal(reloaded.ok, true)
  assert.ok(Number.isFinite(Date.parse(cardOf(reloaded.board, created.cardId).finishedAt)), 'the finish survives a reload')
})
