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
export function cardIdOf(value) {
  if (!value) return undefined
  if (typeof value === 'object') {
    const direct = value.id ?? value.cardId ?? value.card?.id
    if (direct) return direct
    const text = value.message ?? value.text
    if (typeof text !== 'string') return undefined
    // A message is prose: only the documented card forms count, so a stray
    // bracket (a priority tag, a list marker) is never read as a card id.
    const line = text.match(/^\s*-\s*\[([^\]]+)\]\s/m)
    if (line) return line[1]
    const added = text.match(/Card added[^\n]*?\[([^\]]+)\]/i)
    if (added) return added[1]
    return undefined
  }
  if (typeof value !== 'string') return undefined
  const card = value.match(/^-\s*\[([^\]]+)\]/m)
  if (card) return card[1]
  const any = value.match(/\[([^\]]+)\]/)
  return any ? any[1] : undefined
}

/**
 * Every card a board answer carries, whether the cards sit beside the columns
 * or inside them. Cards without an id are dropped: they cannot be addressed.
 */
export function boardCards(value) {
  if (!value || typeof value !== 'object') return []
  const board = Array.isArray(value.columns) ? value : value.board
  const cards = Array.isArray(board?.cards) ? board.cards : []
  return cards.filter(card => card && card.id)
}

/**
 * The column a created list got: same title, never an id the caller already
 * bound to another title, newest last. The host appends what it creates, so
 * the last free match is the strongest guess when a title repeats.
 */
function newestTitled(columns, title, taken) {
  const wanted = String(title).trim().toLowerCase()
  const matches = columns.filter(column => column?.id && String(column?.title ?? '').trim().toLowerCase() === wanted)
  const free = taken ? matches.filter(column => !taken.has(column.id)) : matches
  return (free.length ? free : matches).at(-1)
}

/**
 * `List added: "Cancelled" … · [c7] Cancelled (0)` -> `c7`. The current host
 * answers `{ board: { columns }, message: 'List added: "X"' }` with no id on
 * the answer itself, so the created list is resolved by title from the board
 * the answer carries.
 */
export function columnIdOf(value, title, taken) {
  if (!value) return undefined
  if (typeof value === 'object') {
    const direct = value.id ?? value.columnId ?? value.column?.id
    if (direct) return direct
    const columns = boardColumns(value)
    if (columns && title) {
      const match = newestTitled(columns, title, taken)
      if (match?.id) return match.id
    }
    const text = value.message ?? value.text
    if (typeof text !== 'string') return undefined
    return columnIdOf(text, title)
  }
  if (typeof value !== 'string') return undefined
  const columns = parseBoard(value)
  if (title) {
    const match = newestTitled(columns, title, taken)
    if (match?.id) return match.id
  }
  if (/\[completed\]/.test(value)) {
    // The completed marker sits on the column's own line; quote that column,
    // not whichever column happens to be first.
    const line = value.split('\n').find(item => /\[completed\]/.test(item))
    const marked = line?.match(/\[([^\]]+)\]/)?.[1]
    if (marked && columns.some(column => column.id === marked)) return marked
  }
  const newest = columns[columns.length - 1]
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
    const refusal = hostError(value)
    if (refusal) throw refusal // a refused read is never a board, and never cache
    cache = { at: Date.now(), board: value }
    return value
  }

  async function ensureColumns(force = false) {
    const current = await board(force)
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
      const taken = new Set(ids.values())
      let id = columnIdOf(created, column.title, taken)
      // A stale answer may not carry the new list yet; one forced re-read
      // settles it, and a host refusal there throws instead of masking it.
      if (!id) id = columnIdOf(await board(true), column.title, taken)
      if (!id) throw new Error(`kanban_add_column returned no id for "${column.title}"`)
      if (taken.has(id)) {
        throw new Error(`kanban_add_column bound "${column.title}" to an id already used by another list`)
      }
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
      // Snapshot the board first: if the answer does not quote the new card,
      // only a card absent from this snapshot can be the one just created,
      // which keeps duplicate titles from binding to an older card.
      const before = new Set(boardCards(await board(true)).map(card => card.id))
      const created = await call('kanban_add_card', {
        title: cardTitle,
        note: cardNote(task),
        columnId,
        priority: task.priority === 'high' ? 'high' : task.priority === 'low' ? 'low' : 'medium',
      })
      const failure = hostError(created)
      if (failure) throw failure
      cardId = cardIdOf(created)
      if (!cardId) {
        const wanted = cardTitle.trim().toLowerCase()
        const newTitled = cards => cards.filter(card =>
          !before.has(card.id) && String(card.title ?? '').trim().toLowerCase() === wanted)
        // Title alone: the host may put the card in a different column than
        // the one asked for, and a card that is both new and titled so is
        // still unambiguous. A board that has not caught up gets one more
        // read after a short pause rather than a spurious failure.
        let fresh = newTitled(boardCards(await board(true)))
        if (fresh.length !== 1) {
          await new Promise(resolve => setTimeout(resolve, 100))
          fresh = newTitled(boardCards(await board(true)))
        }
        if (fresh.length === 1) cardId = fresh[0].id
        else if (fresh.length > 1) throw new Error(`kanban_add_card left ${fresh.length} new cards titled "${cardTitle}"`)
      }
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
