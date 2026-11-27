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

/** The installed kanban tools answer with text, so parse the rendered board. */
export function parseBoard(value) {
  if (value && typeof value === 'object' && Array.isArray(value.columns)) return value.columns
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

/** `Card added to "Todo" … - [k5] Title` -> `k5`; JSON answers also work. */
export function cardIdOf(value) {
  if (!value) return undefined
  if (typeof value === 'object') return value.id ?? value.cardId ?? value.card?.id
  if (typeof value !== 'string') return undefined
  const card = value.match(/^-\s*\[([^\]]+)\]/m)
  if (card) return card[1]
  const any = value.match(/\[([^\]]+)\]/)
  return any ? any[1] : undefined
}

/** `List added: "Cancelled" … · [c7] Cancelled (0)` -> `c7`. */
export function columnIdOf(value) {
  if (!value) return undefined
  if (typeof value === 'object') return value.id ?? value.columnId ?? value.column?.id
  if (typeof value !== 'string') return undefined
  const columns = parseBoard(value)
  const newest = columns.find(column => /\[completed\]/.test(value)) ?? columns[columns.length - 1]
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
    const ids = new Map()
    for (const column of parseBoard(current)) {
      if (typeof column?.title === 'string' && column.id) ids.set(column.title.toLowerCase(), column.id)
    }
    for (const column of COLUMNS) {
      if (ids.has(column.title.toLowerCase())) continue
      const created = await call('kanban_add_column', { title: column.title })
      const id = columnIdOf(created)
      if (id) ids.set(column.title.toLowerCase(), id)
      else throw new Error(`kanban_add_column returned no id for "${column.title}"`)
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
      const created = await call('kanban_add_card', {
        title: String(task.subject ?? 'Director task').slice(0, 120),
        note: cardNote(task),
        columnId,
        priority: task.priority === 'high' ? 'high' : task.priority === 'low' ? 'low' : 'medium',
      })
      cardId = cardIdOf(created)
      if (!cardId) throw new Error('kanban_add_card returned no card id')
    } else {
      await call('kanban_move_card', { id: cardId, columnId })
    }

    if (comments && (task.status === 'REVIEW_REQUIRED' || task.status === 'COMPLETED') && (task.report || task.blocker)) {
      await call('kanban_add_comment', { id: cardId, content: reportComment(task) })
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
