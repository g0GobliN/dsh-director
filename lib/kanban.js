/**
 * Kanban projection: every Director task is mirrored on the installed kanban
 * board so the company has one human-readable workflow in the same workspace.
 *
 * The board lives in another plugin, so this module never touches its storage.
 * It speaks to the installed `kanban_*` tools through a caller-supplied `call`
 * function and keeps only an in-memory column cache.
 */

export const COLUMNS = Object.freeze([
  { title: 'Todo', statuses: ['PENDING', 'QUEUED', 'BLOCKED'] },
  { title: 'In Progress', statuses: ['ASSIGNED', 'RUNNING'] },
  { title: 'Review', statuses: ['REVIEW_REQUIRED'] },
  { title: 'Done', statuses: ['COMPLETED'] },
  { title: 'Cancelled', statuses: ['CANCELLED'] },
])

export function columnTitleFor(status) {
  const column = COLUMNS.find(item => item.statuses.includes(status))
  return column ? column.title : 'Todo'
}

/** Markdown card body: enough for a human to act without opening Director. */
export function cardNote(task) {
  const lines = [`**Director task** \`${task.id}\``]
  if (task.description) lines.push('', task.description)
  if (task.acceptance?.length) {
    lines.push('', '**Acceptance**')
    for (const item of task.acceptance) lines.push(`- ${item}`)
  }
  if (task.files?.length) lines.push('', `**Files**: ${task.files.map(file => `\`${file}\``).join(', ')}`)
  if (task.assignee) lines.push('', `**Assignee**: ${task.assignee}`)
  if (task.dependencies?.length) lines.push(`**Depends on**: ${task.dependencies.join(', ')}`)
  if (task.blocker) lines.push('', `**Blocker**: ${task.blocker}`)
  return lines.join('\n').slice(0, 2000)
}

/** Comment posted when a task reaches review or completion. */
export function reportComment(task) {
  const lines = [`**${task.status}**`]
  if (task.report) lines.push('', task.report)
  else if (task.blocker) lines.push('', task.blocker)
  return lines.join('\n').slice(0, 2000)
}

/**
 * Columns from whichever shape the installed board answered in: a structured
 * `{ columns }`, the current plugin's `{ board: { columns } }` envelope, or
 * nothing when the answer is rendered text.
 */
export function boardColumns(value) {
  if (!value || typeof value !== 'object') return null
  if (Array.isArray(value.columns)) return value.columns
  if (value.board && Array.isArray(value.board.columns)) return value.board.columns
  return null
}

/** A host refusal (`{ error }`) must surface, never parse into an empty board. */
export function hostError(value) {
  if (value && typeof value === 'object' && typeof value.error === 'string' && value.error) {
    return new Error(value.error)
  }
  return null
}

/** Read a board answer: structured envelope first, rendered text second. */
export function parseBoard(value) {
  const structured = boardColumns(value)
  if (structured) {
    // The host keeps cards beside the columns, not inside them; count the
    // ones each column owns. A column that does carry a `cards` array (some
    // callers build one) is read as-is.
    const board = Array.isArray(value.columns) ? value : value.board
    const cards = Array.isArray(board?.cards) ? board.cards : []
    return structured.map(column => ({
      id: column?.id,
      title: String(column?.title ?? ''),
      cards: Array.isArray(column?.cards)
        ? column.cards.length
        : cards.filter(card => card?.columnId === column?.id).length,
    }))
  }
  const text = typeof value === 'string' ? value : value?.text
  if (typeof text !== 'string') return []
  const columns = []
  const pattern = /·\s*\[([^\]]+)\]\s+([^\n(]+?)\s+\((\d+)\)/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    columns.push({ id: match[1], title: match[2].trim(), cards: Number(match[3]) })
  }
  return columns
}

/** `Card added to "Todo" … - [k5] Title` -> `k5`; structured answers also work. */
export function cardIdOf(value, title) {
  if (!value) return undefined
  if (typeof value === 'object') {
    const direct = value.id ?? value.cardId ?? value.card?.id
    if (direct) return direct
    const cards = Array.isArray(value.cards)
      ? value.cards
      : Array.isArray(value.board?.cards) ? value.board.cards : null
    if (cards && title) {
      const wanted = String(title).trim().toLowerCase()
      const match = [...cards].reverse().find(card => String(card?.title ?? '').trim().toLowerCase() === wanted)
      if (match?.id) return match.id
    }
    const text = value.message ?? value.text
    if (typeof text !== 'string') return undefined
    return cardIdOf(text, title)
  }
  if (typeof value !== 'string') return undefined
  const card = value.match(/^-\s*\[([^\]]+)\]/m)
  if (card) return card[1]
  const any = value.match(/\[([^\]]+)\]/)
  return any ? any[1] : undefined
}

/**
 * `List added: "Cancelled" … · [c7] Cancelled (0)` -> `c7`. The current host
 * answers `{ board: { columns }, message: 'List added: "X"' }` with no id on
 * the answer itself, so the created list is resolved by title from the board
 * the answer carries.
 */
export function columnIdOf(value, title) {
  if (!value) return undefined
  if (typeof value === 'object') {
    const direct = value.id ?? value.columnId ?? value.column?.id
    if (direct) return direct
    const columns = boardColumns(value)
    if (columns && title) {
      const wanted = String(title).trim().toLowerCase()
      const match = columns.find(column => String(column?.title ?? '').trim().toLowerCase() === wanted)
      if (match?.id) return match.id
    }
    const text = value.message ?? value.text
    if (typeof text !== 'string') return undefined
    return columnIdOf(text, title)
  }
  if (typeof value !== 'string') return undefined
  const columns = parseBoard(value)
  if (title) {
    const wanted = String(title).trim().toLowerCase()
    const match = columns.find(column => String(column.title ?? '').trim().toLowerCase() === wanted)
    if (match?.id) return match.id
  }
  const newest = /\[completed\]/.test(value) ? columns[0] : columns[columns.length - 1]
  if (newest && /List added/i.test(value)) return newest.id
  const any = value.match(/\[([^\]]+)\]/)
  return any ? any[1] : undefined
}

/**
 * @param call - `(toolName, args) => Promise<object>` bound to the kanban tools.
 * @param options - `{ boardTitle, cacheMs, comments }`.
 */
export function createKanbanBridge({ call, options = {} }) {
  const boardTitle = options.boardTitle ?? 'Director'
  const cacheMs = options.cacheMs ?? 60_000
  const comments = options.comments !== false
  let cache

  async function board(force = false) {
    if (!force && cache && Date.now() - cache.at < cacheMs) return cache.board
    const value = await call('kanban_get', {})
    cache = { at: Date.now(), board: value }
    return value
  }

  async function ensureColumns(force = false) {
    const current = await board(force)
    const refusal = hostError(current)
    if (refusal) throw refusal
    const ids = new Map()
    for (const column of parseBoard(current)) {
      if (typeof column?.title === 'string' && column.id) ids.set(column.title.toLowerCase(), column.id)
    }
    for (const column of COLUMNS) {
      if (ids.has(column.title.toLowerCase())) continue
      const created = await call('kanban_add_column', { title: column.title })
      const failure = hostError(created)
      if (failure) throw failure
      // The host answers the new board, not the new id; resolve it by title,
      // and re-read once if that answer somehow does not carry the column.
      let id = columnIdOf(created, column.title)
      if (!id) id = parseBoard(await board(true)).find(item => String(item.title).toLowerCase() === column.title.toLowerCase())?.id
      if (!id) throw new Error(`kanban_add_column returned no id for "${column.title}"`)
      ids.set(column.title.toLowerCase(), id)
    }
    cache = undefined
    return ids
  }

  async function syncTask(task) {
    if (!task?.id) return { skipped: 'no-task' }
    const title = columnTitleFor(task.status)
    const ids = await ensureColumns()
    const columnId = ids.get(title.toLowerCase())
    let cardId = task.kanbanCardId

    if (!cardId) {
      const cardTitle = String(task.subject ?? 'Director task').slice(0, 120)
      const created = await call('kanban_add_card', {
        title: cardTitle,
        note: cardNote(task),
        columnId,
        priority: task.priority === 'high' ? 'high' : task.priority === 'low' ? 'low' : 'medium',
      })
      const failure = hostError(created)
      if (failure) throw failure
      cardId = cardIdOf(created, cardTitle)
      if (!cardId) cardId = cardIdOf(await board(true), cardTitle)
      if (!cardId) throw new Error('kanban_add_card returned no card id')
    } else {
      const moved = await call('kanban_move_card', { id: cardId, columnId })
      const failure = hostError(moved)
      if (failure) throw failure
    }

    if (comments && (task.status === 'REVIEW_REQUIRED' || task.status === 'COMPLETED') && (task.report || task.blocker)) {
      const noted = await call('kanban_add_comment', { id: cardId, content: reportComment(task) })
      const failure = hostError(noted)
      if (failure) throw failure
    }
    return { cardId, column: title, boardTitle }
  }

  return {
    board,
    ensureColumns,
    syncTask,
    invalidate() {
      cache = undefined
    },
  }
}
