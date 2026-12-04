/**
 * Kanban projection tests: pure mapping plus the bridge over a fake kanban
 * tool surface. The real board belongs to another plugin, so these tests fix
 * the contract Director depends on: get -> columns -> add/move/comment.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { COLUMNS, cardIdOf, cardNote, columnIdOf, columnTitleFor, createKanbanBridge, parseBoard, reportComment, reviewState, summarizeBoard, withoutMirrorBlocker } from '../lib/kanban.js'

test('statuses map onto the workflow columns', () => {
  assert.equal(columnTitleFor('PENDING'), 'Todo')
  assert.equal(columnTitleFor('QUEUED'), 'Todo')
  assert.equal(columnTitleFor('BLOCKED'), 'Blocked')
  assert.equal(columnTitleFor('RUNNING'), 'In Progress')
  assert.equal(columnTitleFor('ASSIGNED'), 'In Progress')
  assert.equal(columnTitleFor('REVIEW_REQUIRED'), 'Review')
  assert.equal(columnTitleFor('PR_OPEN'), 'in PR')
  assert.equal(columnTitleFor('COMPLETED'), 'Done')
  assert.equal(columnTitleFor('FAILED'), 'Failed')
  assert.equal(columnTitleFor('CANCELLED'), 'Cancelled')
  assert.equal(columnTitleFor('nonsense'), 'Todo')
  assert.equal(COLUMNS.length, 8)
})

test('the card body carries what a human needs to act', () => {
  const note = cardNote({
    id: 'task-1',
    description: 'Implement the thing.',
    acceptance: ['tests pass', 'no new warnings'],
    files: ['src/a.js'],
    assignee: 'coder',
    dependencies: ['task-0'],
    blocker: 'waiting on review',
  })
  assert.match(note, /task-1/)
  assert.match(note, /tests pass/)
  assert.match(note, /src\/a\.js/)
  assert.match(note, /waiting on review/)
  assert.ok(note.length <= 2000)
})

test('report comments quote the report and never exceed the note limit', () => {
  const comment = reportComment({ status: 'REVIEW_REQUIRED', report: 'x'.repeat(4000) })
  assert.match(comment, /REVIEW_REQUIRED/)
  assert.ok(comment.length <= 2000)
})

test('a recovered sync drops only the mirror segment of the blocker', () => {
  assert.equal(withoutMirrorBlocker('kanban-mirror'), null)
  assert.equal(withoutMirrorBlocker('waiting on review; kanban-mirror'), 'waiting on review')
  assert.equal(withoutMirrorBlocker('kanban-mirror; waiting on review'), 'waiting on review')
  assert.equal(withoutMirrorBlocker('waiting on review'), 'waiting on review')
  assert.equal(withoutMirrorBlocker(null), null)
})

function fakeBoard({ columns = [], cards = [], failOn, failOnceOn, loseResponseOn, refuseOn, hideCardId, dropCard } = {}) {
  const calls = []
  const state = {
    columns: columns.map(column => ({ ...column })),
    cards: new Map(cards.map(card => [card.id, { ...card }])),
    nextId: 1,
  }
  // The installed host answers `{ board: { columns, cards }, message, warnings }`
  // and `{ error }` on refusal; the fake mirrors that contract, not a simpler one.
  const envelope = (extra) => ({
    board: { columns: state.columns.map(column => ({ ...column })), cards: [...state.cards.values()] },
    warnings: [],
    ...extra,
  })
  const call = async (name, args) => {
    calls.push([name, args])
    if (failOn === name) throw new Error(`boom:${name}`)
    if (failOnceOn === name) {
      failOnceOn = undefined
      // A dropped socket: the only class of failure that earns a retry.
      throw Object.assign(new Error(`boom-once:${name}`), { code: 'ETIMEDOUT' })
    }
    if (refuseOn === name) return envelope({ error: `refused:${name}` })
    if (name === 'kanban_get') return envelope({ message: 'Board loaded' })
    if (name === 'kanban_add_column') {
      state.columns.push({ id: `col-${state.nextId++}`, title: args.title })
      return envelope({ message: `List added: "${args.title}"` })
    }
    if (name === 'kanban_add_card') {
      const card = { id: `card-${state.nextId++}`, title: args.title, columnId: args.columnId, note: args.note }
      if (!dropCard) state.cards.set(card.id, card)
      // The host created the card, then the response was lost in transit.
      if (loseResponseOn === 'kanban_add_card') {
        loseResponseOn = undefined
        throw new Error('lost-response:kanban_add_card')
      }
      return envelope({
        ...(hideCardId ? {} : { cardId: card.id }),
        message: `Card added to "${state.columns.find(column => column.id === args.columnId)?.title ?? ''}"`,
      })
    }
    if (name === 'kanban_move_card') {
      const card = state.cards.get(args.id)
      if (card) card.columnId = args.columnId
      return envelope({ message: 'Card moved' })
    }
    if (name === 'kanban_delete_column') {
      state.columns = state.columns.filter(column => column.id !== args.id)
      return envelope({ message: 'List deleted' })
    }
    if (name === 'kanban_add_comment') return envelope({ message: 'Comment added' })
    throw new Error(`unexpected tool ${name}`)
  }
  return { call, calls, state }
}

test('the bridge creates missing columns, adds a card and reuses it', async () => {
  const { call, calls, state } = fakeBoard()
  const bridge = createKanbanBridge({ call })
  const first = await bridge.syncTask({ id: 't1', subject: 'Do work', status: 'QUEUED', priority: 'high' })
  assert.equal(first.column, 'Todo')
  assert.ok(first.cardId)
  const added = calls.filter(([name]) => name === 'kanban_add_column').map(([, args]) => args.title)
  assert.deepEqual(added, ['Todo', 'In Progress', 'Blocked', 'Review', 'in PR', 'Done', 'Cancelled', 'Failed'])

  const second = await bridge.syncTask({ id: 't1', subject: 'Do work', status: 'RUNNING', kanbanCardId: first.cardId })
  assert.equal(second.cardId, first.cardId)
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'one card per task')
  const moved = calls.filter(([name]) => name === 'kanban_move_card')
  assert.equal(moved.length, 1)
  const columnId = state.columns.find(column => column.title === 'In Progress').id
  assert.equal(moved[0][1].columnId, columnId)
})

test('review and completion post the report as a comment', async () => {
  const { call, calls } = fakeBoard()
  const bridge = createKanbanBridge({ call })
  const link = await bridge.syncTask({ id: 't2', subject: 'Review me', status: 'REVIEW_REQUIRED', report: 'all tests pass' })
  const comments = calls.filter(([name]) => name === 'kanban_add_comment')
  assert.equal(comments.length, 1)
  assert.match(comments[0][1].content, /all tests pass/)
  assert.equal(comments[0][1].id, link.cardId)
})

test('a board failure surfaces instead of being swallowed by the bridge', async () => {
  const { call } = fakeBoard({ failOn: 'kanban_add_card' })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  await assert.rejects(() => bridge.syncTask({ id: 't3', subject: 'Fail', status: 'QUEUED' }), /boom:kanban_add_card/)
})

test('a transient card-create throw is retried once, then creates one card', async () => {
  const { call, calls, state } = fakeBoard({ failOnceOn: 'kanban_add_card' })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  const link = await bridge.syncTask({ id: 't5', subject: 'Transient', status: 'QUEUED' })
  assert.ok(link.cardId)
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 2, 'two attempts total')
  assert.equal(state.cards.size, 1, 'one card, not a duplicate')
})

test('a lost card-create response binds the card the board already holds', async () => {
  const { call, calls, state } = fakeBoard({ loseResponseOn: 'kanban_add_card' })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  const link = await bridge.syncTask({ id: 't8', subject: 'Lost response', status: 'QUEUED' })
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'the create is never re-sent')
  assert.equal(state.cards.size, 1, 'one card on the board')
  assert.equal(link.cardId, [...state.cards.keys()][0], 'the card the host already made is bound')
})

test('a lost create with an ambiguous title fails instead of guessing or retrying', async () => {
  const { call, calls } = fakeBoard({
    columns: [{ id: 'c1', title: 'Todo' }],
    cards: [
      { id: 'old-1', title: 'Twin', columnId: 'c1' },
      { id: 'old-2', title: 'Twin', columnId: 'c1' },
    ],
    failOnceOn: 'kanban_add_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  await assert.rejects(
    () => bridge.syncTask({ id: 't9', subject: 'Twin', status: 'QUEUED' }),
    /boom-once:kanban_add_card/,
  )
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'no retry without proof')
})

test('a same-title card whose note names another task is never adopted', async () => {
  const { call, calls } = fakeBoard({
    columns: [{ id: 'c1', title: 'Todo' }, { id: 'c3', title: 'Review' }],
    cards: [{ id: 'old-1', title: 'Twin', columnId: 'c3', note: '**Director task** `task-old`' }],
    dropCard: true,
    loseResponseOn: 'kanban_add_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  await assert.rejects(
    () => bridge.syncTask({ id: 't10', subject: 'Twin', status: 'REVIEW_REQUIRED', report: 'done' }),
    /ambiguous/,
  )
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'no retry without proof')
  assert.equal(calls.filter(([name]) => name === 'kanban_add_comment').length, 0, 'the wrong card is never commented on')
})

test('a lone same-title card without this task id in its note is not adopted', async () => {
  const { call, calls } = fakeBoard({
    columns: [{ id: 'c1', title: 'Todo' }],
    cards: [{ id: 'old-2', title: 'Twin', columnId: 'c1' }],
    dropCard: true,
    loseResponseOn: 'kanban_add_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  await assert.rejects(
    () => bridge.syncTask({ id: 't11', subject: 'Twin', status: 'QUEUED' }),
    /ambiguous/,
  )
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'no retry without proof')
})

test('a lost create binds the one same-title card whose note names this task', async () => {
  const { call, calls, state } = fakeBoard({
    columns: [{ id: 'c1', title: 'Todo' }],
    cards: [{ id: 'old-1', title: 'Twin', columnId: 'c1', note: '**Director task** `task-old`' }],
    loseResponseOn: 'kanban_add_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  const link = await bridge.syncTask({ id: 't12', subject: 'Twin', status: 'QUEUED' })
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'the create is never re-sent')
  assert.equal(state.cards.size, 2, 'the pre-existing card and the one the host made')
  assert.notEqual(link.cardId, 'old-1', 'the pre-existing card is not this task')
  assert.equal(link.cardId, [...state.cards.keys()][1], 'the card whose note names this task is bound')
})

test('a terminal mirror failure is attempted twice and reported once', async () => {
  const { call, calls } = fakeBoard({ failOn: 'kanban_add_card' })
  const failures = []
  const bridge = createKanbanBridge({
    call,
    options: {
      mirrorRetryDelayMs: 0,
      onTerminalFailure: (taskId, reason) => failures.push([taskId, reason]),
    },
  })
  const error = await bridge.syncTask({ id: 't6', subject: 'Always fails', status: 'QUEUED' }).catch(caught => caught)
  assert.match(error.message, /boom:kanban_add_card/)
  assert.equal(error.kanbanReported, true, 'the bridge says it already reported the failure')
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 2, 'two attempts total')
  assert.deepEqual(failures, [['t6', 'boom:kanban_add_card']], 'one terminal report with the reason')
})

test('an unreported failure stays unmarked so the caller can log it', async () => {
  const { call } = fakeBoard({ failOn: 'kanban_add_card' })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  const error = await bridge.syncTask({ id: 't12', subject: 'No hook', status: 'QUEUED' }).catch(caught => caught)
  assert.match(error.message, /boom:kanban_add_card/)
  assert.equal(error.kanbanReported, undefined, 'without a hook the caller owns the kanban/failed log')
})

test('a deterministic host refusal is not retried', async () => {
  const { call, calls } = fakeBoard({ refuseOn: 'kanban_add_card' })
  const failures = []
  const bridge = createKanbanBridge({
    call,
    options: {
      mirrorRetryDelayMs: 0,
      onTerminalFailure: (taskId, reason) => failures.push([taskId, reason]),
    },
  })
  await assert.rejects(
    () => bridge.syncTask({ id: 't7', subject: 'Refused', status: 'QUEUED' }),
    /refused:kanban_add_card/,
  )
  assert.equal(calls.filter(([name]) => name === 'kanban_add_card').length, 1, 'refusal fails at once')
  assert.deepEqual(failures, [['t7', 'refused:kanban_add_card']])
})

test('a mirror-call host refusal fails on the first attempt', async () => {
  const columns = COLUMNS.map((column, index) => ({ id: `col-${index}`, title: column.title }))
  const { call, calls } = fakeBoard({
    columns,
    cards: [{ id: 'card-1', title: 'Existing', columnId: 'col-1', note: '**Director task** `t13`' }],
    refuseOn: 'kanban_move_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  await assert.rejects(
    () => bridge.syncTask({ id: 't13', subject: 'Existing', status: 'RUNNING', kanbanCardId: 'card-1' }),
    /refused:kanban_move_card/,
  )
  assert.equal(calls.filter(([name]) => name === 'kanban_move_card').length, 1, 'a refusal is a decision, not a transient fault')
})

test('a thrown mirror call is retried once, then succeeds', async () => {
  const columns = COLUMNS.map((column, index) => ({ id: `col-${index}`, title: column.title }))
  const { call, calls } = fakeBoard({
    columns,
    cards: [{ id: 'card-1', title: 'Existing', columnId: 'col-1', note: '**Director task** `t14`' }],
    failOnceOn: 'kanban_move_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  const link = await bridge.syncTask({ id: 't14', subject: 'Existing', status: 'RUNNING', kanbanCardId: 'card-1' })
  assert.equal(link.cardId, 'card-1')
  assert.equal(calls.filter(([name]) => name === 'kanban_move_card').length, 2, 'a thrown call earns exactly one retry')
})

test('a deterministic throw is not retried', async () => {
  const columns = COLUMNS.map((column, index) => ({ id: `col-${index}`, title: column.title }))
  const { call, calls } = fakeBoard({
    columns,
    cards: [{ id: 'card-1', title: 'Existing', columnId: 'col-1', note: '**Director task** `t15`' }],
    failOn: 'kanban_move_card',
  })
  const bridge = createKanbanBridge({ call, options: { mirrorRetryDelayMs: 0 } })
  await assert.rejects(
    () => bridge.syncTask({ id: 't15', subject: 'Existing', status: 'RUNNING', kanbanCardId: 'card-1' }),
    /boom:kanban_move_card/,
  )
  assert.equal(calls.filter(([name]) => name === 'kanban_move_card').length, 1, 'a deterministic failure is an answer')
})

test('an existing board is not duplicated', async () => {
  const { call, calls } = fakeBoard({
    columns: ['Todo', 'In Progress', 'Blocked', 'Review', 'in PR', 'Done', 'Cancelled', 'Failed'].map((title, index) => ({ id: `existing-${index}`, title })),
  })
  const bridge = createKanbanBridge({ call })
  const link = await bridge.syncTask({ id: 't4', subject: 'Existing board', status: 'RUNNING' })
  assert.equal(calls.filter(([name]) => name === 'kanban_add_column').length, 0)
  assert.equal(link.column, 'In Progress')
})

test('the bridge reads the installed board\'s rendered text format', () => {
  const boardText = `Board loaded
Board state:
Completion column: c4
· [c1] Todo (1)
· [c2] In Progress (0)
· [c3] Review (0)
· [c4] Done (0) [completed]
· [c7] Cancelled (0)
Labels: New Feature / bug / Feedback
  - [k5] Director contract probe`
  const columns = parseBoard(boardText)
  assert.deepEqual(columns.map(column => [column.id, column.title, column.cards]), [
    ['c1', 'Todo', 1],
    ['c2', 'In Progress', 0],
    ['c3', 'Review', 0],
    ['c4', 'Done', 0],
    ['c7', 'Cancelled', 0],
  ])
  assert.equal(cardIdOf('Card added to "Todo"\nBoard state:\n  - [k5] Director contract probe'), 'k5')
  assert.equal(cardIdOf({ id: 'json-card' }), 'json-card')
  assert.equal(columnIdOf('List added: "Cancelled"\nBoard state:\n· [c7] Cancelled (0)'), 'c7')
  assert.equal(parseBoard({ columns: [{ id: 'x', title: 'Todo' }] }).length, 1)
})

test('the installed host envelope is read: { board: { columns, cards } }', () => {
  const answer = {
    board: {
      columns: [{ id: 'c1', title: 'Todo' }, { id: 'c2', title: 'In Progress' }],
      cards: [{ id: 'k5', title: 'Director contract probe', columnId: 'c1' }],
    },
    message: 'Board loaded',
    warnings: [],
  }
  assert.deepEqual(parseBoard(answer).map(column => [column.id, column.title, column.cards]), [
    ['c1', 'Todo', 1],
    ['c2', 'In Progress', 0],
  ])
  // addColumn answers the new board, never the new column id.
  const added = { board: { columns: [{ id: 'c8', title: 'Cancelled' }], cards: [] }, message: 'List added: "Cancelled"' }
  assert.equal(columnIdOf(added, 'Cancelled'), 'c8')
  assert.equal(cardIdOf({ cardId: 'k9', board: { columns: [], cards: [] } }), 'k9')
  assert.equal(cardIdOf({ message: 'Card added to "Todo"\n- [k7] Do work' }), 'k7')
})

test('a card answer without an id is refused, never bound by title', async () => {
  const { call } = fakeBoard({ columns: [{ id: 'c1', title: 'Todo' }], hideCardId: true })
  const bridge = createKanbanBridge({ call })
  await assert.rejects(
    () => bridge.syncTask({ id: 't1', subject: 'Alpha', status: 'QUEUED' }),
    /did not report a card id/,
  )
})

test('a rendered add-list answer resolves the new column by diff', async () => {
  const columns = [{ id: 'c1', title: 'In Progress' }]
  let next = 2
  const render = () => ['Board state:', ...columns.map(column => `· [${column.id}] ${column.title} (0)`)].join('\n')
  const call = async (name, args) => {
    if (name === 'kanban_get') return render()
    if (name === 'kanban_add_column') {
      columns.push({ id: `c${next++}`, title: args.title })
      // The legacy answer names the list but does not render the board.
      return `List added: "${args.title}"`
    }
    return { ok: true }
  }
  const ids = await createKanbanBridge({ call }).ensureColumns()
  assert.equal(ids.get('todo'), 'c2')
  assert.equal(ids.get('review'), 'c4')
  assert.equal(ids.get('cancelled'), 'c7')
})

test('a created list id that the answer board does not title is not trusted', async () => {
  const columns = []
  let next = 1
  const call = async (name, args) => {
    if (name === 'kanban_get') return { board: { columns: [...columns] }, message: 'Board loaded' }
    if (name === 'kanban_add_column') {
      const created = { id: `c${next++}`, title: args.title }
      columns.push(created)
      // The answer carries an id that belongs to no column of the board.
      return { id: 'wrong-id', board: { columns: [...columns] }, message: `List added: "${args.title}"` }
    }
    return { ok: true }
  }
  const ids = await createKanbanBridge({ call }).ensureColumns()
  assert.equal(ids.get('todo'), 'c1')
})

test('an ambiguous column title is not resolved to one column', () => {
  const answer = { board: { columns: [{ id: 'c1', title: 'Todo' }, { id: 'c9', title: 'Todo' }] } }
  assert.equal(columnIdOf(answer, 'Todo'), undefined)
})

test('a pre-existing column is reused whatever its casing', async () => {
  const { call, calls, state } = fakeBoard({
    columns: [
      { id: 'c1', title: 'todo' },
      { id: 'c2', title: 'in progress' },
      { id: 'c3', title: 'REVIEW' },
      { id: 'c6', title: 'BLOCKED' },
      { id: 'c9', title: 'In PR' },
      { id: 'c4', title: 'Done' },
      { id: 'c5', title: 'Cancelled' },
      { id: 'c10', title: 'Failed' },
    ],
  })
  const bridge = createKanbanBridge({ call })
  await bridge.syncTask({ id: 't9', subject: 'Case', status: 'PR_OPEN' })
  assert.equal(calls.filter(([name]) => name === 'kanban_add_column').length, 0, 'no duplicate column')
  const added = calls.find(([name]) => name === 'kanban_add_card')
  assert.equal(added[1].columnId, 'c9')
  assert.equal(state.columns.length, 8)
})

test('a card with a pull request sits in in PR even while a repair runs', async () => {
  const { state, call } = fakeBoard({})
  const bridge = createKanbanBridge({ call })
  const result = await bridge.syncTask({
    id: 'task_pr',
    subject: 'Repair the thing',
    status: 'RUNNING',
    prUrl: 'https://github.com/g0GobliN/dsh-director/pull/99',
  })
  assert.equal(result.column, 'in PR')
  const inPr = state.columns.find(column => column.title === 'in PR')
  assert.ok(inPr, 'the in PR column exists')
  assert.equal([...state.cards.values()][0].columnId, inPr.id)
})

test('a terminal or parked card with a pull request keeps its own column', async () => {
  for (const [status, column] of [['FAILED', 'Failed'], ['CANCELLED', 'Cancelled'], ['PENDING', 'Todo']]) {
    const { state, call } = fakeBoard({})
    const bridge = createKanbanBridge({ call })
    const result = await bridge.syncTask({
      id: `task_${status}`,
      subject: `Card ${status}`,
      status,
      prUrl: 'https://github.com/g0GobliN/dsh-director/pull/98',
    })
    assert.equal(result.column, column, `${status} stays in ${column}`)
    const target = state.columns.find(item => item.title === column)
    assert.ok(target, `the ${column} column exists`)
    assert.equal([...state.cards.values()][0].columnId, target.id)
  }
})

test('a review card says whether work is running, waiting, done or cancelled', () => {
  assert.equal(reviewState({ status: 'RUNNING' }), 'working')
  assert.equal(reviewState({ status: 'REVIEW_REQUIRED' }), 'waiting for a report')
  assert.equal(reviewState({ status: 'REVIEW_REQUIRED', report: 'DIRECTOR-VERDICT: PASS' }), 'passed, waiting for the gate')
  assert.equal(reviewState({ status: 'REVIEW_REQUIRED', report: 'DIRECTOR-VERDICT: FAIL' }), 'failed, waiting for repair')
  assert.equal(reviewState({ status: 'COMPLETED' }), 'done')
  assert.equal(reviewState({ status: 'CANCELLED' }), 'cancelled')
  const note = cardNote({ id: 't1', status: 'REVIEW_REQUIRED', report: 'DIRECTOR-VERDICT: PASS', flow: { stage: 'review', round: 2 } })
  assert.match(note, /\*\*Review\*\*: passed, waiting for the gate/)
  assert.match(note, /\*\*Stage\*\*: review \(round 2\)/)
})

test('a duplicated list is not created again, and the copy holding cards wins', async () => {
  const { call, calls, state } = fakeBoard({
    columns: [
      { id: 'c1', title: 'Todo' },
      { id: 'c2', title: 'In Progress' },
      { id: 'c3', title: 'Blocked' },
      { id: 'c4', title: 'Review' },
      { id: 'c5', title: 'in PR' },
      { id: 'c6', title: 'Done' },
      { id: 'c7', title: 'Cancelled' },
      { id: 'c8', title: 'Failed' },
      { id: 'c9', title: 'Cancelled' },
    ],
    cards: [{ id: 'card-a', title: 'Old cancelled work', columnId: 'c9' }],
  })
  const bridge = createKanbanBridge({ call })
  const link = await bridge.syncTask({ id: 't9', subject: 'Cancel me', status: 'CANCELLED' })
  assert.equal(link.column, 'Cancelled')
  // No new list was added: the duplicate title is already covered.
  assert.deepEqual(calls.filter(([name]) => name === 'kanban_add_column'), [])
  // The card joined the list that already held the cancelled card.
  assert.equal(state.cards.get(link.cardId).columnId, 'c9')
  assert.ok(!state.columns.some(column => column.id === 'c10'))
})

function fullBoard(extra = {}) {
  return COLUMNS.map((column, index) => ({ id: `col-${index}`, title: column.title }))
}

test('a summary gives the orchestra counts and short cards, never the notes', async () => {
  const longTitle = 'T'.repeat(120)
  const startedAt = new Date(Date.now() - 90 * 60_000).toISOString()
  const { call } = fakeBoard({
    columns: fullBoard(),
    cards: [
      { id: 'card-1', title: longTitle, columnId: 'col-1', note: `**Director task** \`t1\`\n\nan expensive description` },
      { id: 'card-2', title: 'Unbound card', columnId: 'col-0' },
    ],
  })
  const summary = summarizeBoard(await call('kanban_get', {}), {
    tasks: [{ id: 't1', subject: longTitle, status: 'RUNNING', assignee: 'coder', startedAt }],
    now: Date.now(),
  })
  const inProgress = summary.columns.find(column => column.title === 'In Progress')
  assert.equal(inProgress.count, 1)
  const card = inProgress.cards[0]
  assert.equal(card.id, 'card-1')
  assert.equal(card.title.length, 80, 'titles are cut at 80 characters')
  assert.equal(card.taskId, 't1')
  assert.equal(card.status, 'RUNNING')
  assert.equal(card.reviewState, 'working')
  assert.equal(card.assignee, 'coder')
  assert.ok(card.elapsedMs >= 90 * 60_000, 'elapsed covers the running time')
  assert.equal(card.stale, true)
  assert.ok(!('note' in card), 'the note never travels')
  assert.ok(!JSON.stringify(summary).includes('expensive description'))
  assert.equal(summary.columns.find(column => column.title === 'Todo').count, 1)
  assert.deepEqual(summary.totals, { columns: COLUMNS.length, cards: 2, stale: 1 })
})

test('one move call puts the task card in its status column', async () => {
  const { call, calls, state } = fakeBoard({
    columns: fullBoard(),
    cards: [{ id: 'card-1', title: 'Fix it', columnId: 'col-0', note: '**Director task** `t1`' }],
  })
  const bridge = createKanbanBridge({ call })
  const result = await bridge.moveTaskCard({
    id: 't1', subject: 'Fix it', status: 'QUEUED', assignee: 'coder', kanbanCardId: 'card-1',
    startedAt: new Date().toISOString(),
  }, 'RUNNING')
  assert.equal(result.moved, true)
  assert.equal(result.column, 'In Progress')
  assert.equal(result.card.id, 'card-1')
  assert.equal(result.card.taskId, 't1')
  assert.equal(result.card.status, 'RUNNING')
  assert.equal(result.card.reviewState, 'working')
  assert.equal(state.cards.get('card-1').columnId, 'col-1')
  assert.equal(calls.filter(([name]) => name === 'kanban_move_card').length, 1)
})

test('a refused move names the reason and never reaches the board', async () => {
  const { call, calls } = fakeBoard({ columns: fullBoard() })
  const bridge = createKanbanBridge({ call })
  await assert.rejects(() => bridge.moveTaskCard(null, 'RUNNING'), /known task/)
  await assert.rejects(
    () => bridge.moveTaskCard({ id: 't1', kanbanCardId: 'card-1' }, 'NONSENSE'),
    /unknown task status "NONSENSE"/,
  )
  assert.equal(calls.length, 0, 'nothing was read, moved or created')
})
