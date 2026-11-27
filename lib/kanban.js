/**
 * Kanban projection: every Director task is mirrored on the installed kanban
 * board so the company has one human-readable workflow in the same workspace.
 *
 * The board lives in another plugin, so this module never touches its storage.
 * It speaks to the installed `kanban_*` tools through a caller-supplied `call`
 * function and keeps only an in-memory column cache.
 */

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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
    // A message is prose: a card id is read only from the documented card
    // forms, and a bulleted line counts only inside a "Card added" answer, so
    // an unrelated list can never supply an id.
    if (/card\s+added|added\s+card/i.test(text)) {
      const added = text.match(/(?:card\s+added|added\s+card)[^\n]*?\[([^\]]+)\]/i)
      if (added) return added[1]
      const line = text.match(/^\s*-\s*\[([^\]]+)\]\s/m)
      if (line) return line[1]
    }
    return undefined
  }
  if (typeof value !== 'string') return undefined
  const card = value.match(/^-\s*\[([^\]]+)\]/m)
  if (card) return card[1]
  const any = value.match(/\[([^\]]+)\]/)
  return any ? any[1] : undefined
}

/** The last column with this title: the host appends the lists it creates. */
function titledColumn(columns, title) {
  const wanted = String(title).trim().toLowerCase()
  return columns.filter(column => column?.id && String(column?.title ?? '').trim().toLowerCase() === wanted).at(-1)
}

/**
 * The id of the list a create call produced: an id the caller had not seen
 * before, or the single column that both matches the title and is new. Array
 * order is never trusted, and a repeated title cannot shadow an older column.
 */
function newColumnId(value, title, knownIds) {
  if (!value) return undefined
  if (typeof value !== 'object') {
    // A rendered board quotes `[id] Title (n)` and carries no structure to
    // diff, so parse it and keep only an id the caller had not seen.
    if (typeof value !== 'string') return undefined
    const wanted = String(title).trim().toLowerCase()
    const fresh = parseBoard(value).filter(column => column.id
      && !knownIds.has(column.id)
      && String(column.title ?? '').trim().toLowerCase() === wanted)
    return fresh.length === 1 ? fresh[0].id : undefined
  }
  const direct = value.id ?? value.columnId ?? value.column?.id
  const columns = boardColumns(value)
  if (direct && !knownIds.has(direct)) {
    // An id is trusted only when a board travelling with the answer shows it
    // under the requested title; a bare id is the create call's own answer.
    const titled = !columns || columns.some(column => column?.id === direct
      && String(column.title ?? '').trim().toLowerCase() === String(title).trim().toLowerCase())
    if (titled) return direct
  }
  if (!columns) return typeof value.text === 'string' ? newColumnId(value.text, title, knownIds) : undefined
  const wanted = String(title).trim().toLowerCase()
  const fresh = columns.filter(column => column?.id
    && !knownIds.has(column.id)
    && String(column.title ?? '').trim().toLowerCase() === wanted)
  return fresh.length === 1 ? fresh[0].id : undefined
}

/**
 * Every card a board answer carries, whether the cards sit beside the columns
 * or inside them. Cards without an id are dropped: they cannot be addressed.
 */
export function boardCards(value) {
  if (!value || typeof value !== 'object') return []
  const board = Array.isArray(value.columns) ? value : value.board
  const cards = Array.isArray(board?.cards) ? board.cards : []
  return cards.filter(card => card?.id)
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
      const matches = columns.filter(column => column?.id
        && String(column.title ?? '').trim().toLowerCase() === String(title).trim().toLowerCase())
      if (matches.length === 1) return matches[0].id
      if (matches.length > 1) return undefined
    }
    const text = value.message ?? value.text
    if (typeof text !== 'string') return undefined
    return columnIdOf(text, title)
  }
  if (typeof value !== 'string') return undefined
  const columns = parseBoard(value)
  if (title) {
    const match = titledColumn(columns, title)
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
    const knownIds = new Set()
    for (const column of parseBoard(current)) {
      if (typeof column?.title === 'string' && column.id) ids.set(column.title.toLowerCase(), column.id)
      if (column?.id) knownIds.add(column.id)
    }
    for (const column of COLUMNS) {
      if (ids.has(column.title.toLowerCase())) continue
      const created = await call('kanban_add_column', { title: column.title })
      const failure = hostError(created)
      if (failure) throw failure
      // The host answers the new board, not the new id: resolve it by title.
      // A just-created list may not appear in the answer yet, so re-read a few
      // times rather than failing the whole sync over one stale snapshot.
      let id = newColumnId(created, column.title, knownIds)
      for (let attempt = 0; !id && attempt < 3; attempt += 1) {
        if (attempt > 0) await sleep(150)
        id = newColumnId(await board(true), column.title, knownIds)
      }
      if (!id) throw new Error(`kanban_add_column did not report a new list for "${column.title}"`)
      knownIds.add(id)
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
      // Card titles repeat, so the pre-call board is the only honest way to
      // tell the card just created from an older card with the same title.
      // The read is forced (never cached); a stale or ambiguous snapshot
      // throws instead of binding a card by title.
      const knownCards = new Set(boardCards(await board(true)).map(card => card.id))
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
        // A silent answer is resolved by the board diff: new, same title, and
        // in the column that was asked for, and only when that is unique. A
        // host that reports the card a moment later gets a short retry, so a
        // lagging snapshot does not fail a sync that actually succeeded.
        const wanted = cardTitle.trim().toLowerCase()
        for (let attempt = 0; !cardId && attempt < 3; attempt += 1) {
          if (attempt > 0) await sleep(150)
          const fresh = boardCards(await board(true)).filter(card => !knownCards.has(card.id)
            && String(card.title ?? '').trim().toLowerCase() === wanted
            && (!columnId || card.columnId === columnId))
          if (fresh.length === 1) cardId = fresh[0].id
          else if (fresh.length > 1) {
            throw new Error(`kanban_add_card is ambiguous: ${fresh.length} new cards titled "${cardTitle}"`)
          }
        }
        if (!cardId) throw new Error('kanban_add_card answered no card id and the board does not show the new card')
      }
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
