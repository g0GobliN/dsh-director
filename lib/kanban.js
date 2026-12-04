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
  { title: 'Todo', statuses: ['PENDING', 'QUEUED'] },
  { title: 'In Progress', statuses: ['ASSIGNED', 'RUNNING'] },
  // A card stopped by the flow is waiting on a decision, not on a worker: it
  // must not sit in Todo where it reads as queued work.
  { title: 'Blocked', statuses: ['BLOCKED'] },
  { title: 'Review', statuses: ['REVIEW_REQUIRED'] },
  { title: 'in PR', statuses: ['PR_OPEN'] },
  { title: 'Done', statuses: ['COMPLETED'] },
  // The owner ended the card, and the work never happened. They are different
  // outcomes and must stay different columns; both are terminal.
  { title: 'Cancelled', statuses: ['CANCELLED'] },
  { title: 'Failed', statuses: ['FAILED'] },
])

export function columnTitleFor(status) {
  const column = COLUMNS.find(item => item.statuses.includes(status))
  return column ? column.title : 'Todo'
}

/**
 * What a reviewer would want to know about a card before opening it: is anyone
 * working on it, has its report arrived, and did that report pass or fail. A
 * card parked in Review must never read as work in progress, and a card whose
 * worker is still running must never read as waiting for a human.
 */
export function reviewState(task) {
  if (!task) return 'unknown'
  switch (task.status) {
    case 'COMPLETED': return 'done'
    case 'CANCELLED': return 'cancelled'
    case 'FAILED': return 'failed'
    case 'BLOCKED': return 'blocked'
    case 'RUNNING':
    case 'ASSIGNED': return 'working'
    case 'REVIEW_REQUIRED': {
      const verdict = /DIRECTOR-VERDICT:\s*(PASS|FAIL)/i.exec(String(task.report ?? ''))
      if (!verdict) return 'waiting for a report'
      return verdict[1].toUpperCase() === 'PASS' ? 'passed, waiting for the gate' : 'failed, waiting for repair'
    }
    case 'QUEUED':
    case 'PENDING': return 'queued'
    default: return String(task.status ?? 'unknown').toLowerCase()
  }
}

/** Markdown card body: enough for a human to act without opening Director. */
export function cardNote(task) {
  const lines = [`**Director task** \`${task.id}\``, `**Review**: ${reviewState(task)}`]
  if (task.flow?.stage) lines.push(`**Stage**: ${task.flow.stage}${Number.isInteger(task.flow.round) ? ` (round ${task.flow.round})` : ''}`)
  if (task.description) lines.push('', task.description)
  if (task.acceptance?.length) {
    lines.push('', '**Acceptance**')
    for (const item of task.acceptance) lines.push(`- ${item}`)
  }
  if (task.files?.length) lines.push('', `**Files**: ${task.files.map(file => `\`${file}\``).join(', ')}`)
  if (task.assignee) lines.push('', `**Assignee**: ${task.assignee}`)
  if (task.dependencies?.length) lines.push(`**Depends on**: ${task.dependencies.join(', ')}`)
  if (task.consecutiveFailures > 0) lines.push('', `Failures: ${task.consecutiveFailures}`)
  if (task.blocker) lines.push('', `**Blocker**: ${task.blocker}`)
  return lines.join('\n').slice(0, 2000)
}

/** The orchestra reads this view; the human panel keeps the full `board`. */
export const SUMMARY_TITLE_LIMIT = 80
/** A card still in a working status after this long reads as stale. */
export const CARD_STALE_AFTER_MS = 30 * 60_000
const STALE_STATUSES = new Set(['PENDING', 'QUEUED', 'ASSIGNED', 'RUNNING', 'REVIEW_REQUIRED'])
const KNOWN_STATUSES = Object.freeze(COLUMNS.flatMap(column => column.statuses))

/** `**Director task** \`task-1\`` -> `task-1`; a note without it has no owner. */
function taskIdFromNote(note) {
  if (typeof note !== 'string') return undefined
  return /\*\*Director task\*\*\s*`([^`]+)`/.exec(note)?.[1]
}

function statusOfColumn(title) {
  const column = COLUMNS.find(item => item.title.toLowerCase() === String(title ?? '').trim().toLowerCase())
  return column ? column.statuses[0] : 'UNKNOWN'
}

function timeOf(value) {
  const time = Date.parse(value ?? '')
  return Number.isFinite(time) ? time : null
}

/**
 * One card as an agent needs it: who it is, which task it mirrors, what state
 * it is in and how long that state has held. The note never travels: notes are
 * the expensive part of a board read, and the tool returns them only for the
 * human panel.
 */
function compactCard(card, columnTitle, { byId, byTitle, now, staleAfterMs }) {
  const noteTaskId = taskIdFromNote(card.note) ?? (typeof card.taskId === 'string' ? card.taskId : undefined)
  const task = (noteTaskId && byId.get(noteTaskId))
    || byTitle.get(String(card.title ?? '').trim())
    || undefined
  const status = task?.status ?? statusOfColumn(columnTitle)
  const started = timeOf(task?.startedAt) ?? timeOf(task?.createdAt)
    ?? timeOf(card.createdAt) ?? timeOf(card.updatedAt)
  const ended = STALE_STATUSES.has(status) ? now : (timeOf(task?.completedAt) ?? now)
  const elapsedMs = started === null ? 0 : Math.max(0, ended - started)
  return {
    id: card.id,
    title: String(card.title ?? '').slice(0, SUMMARY_TITLE_LIMIT),
    taskId: task?.id ?? noteTaskId ?? null,
    status,
    reviewState: reviewState(task ?? { status }),
    assignee: task?.assignee ?? card.assignee ?? null,
    elapsedMs,
    stale: STALE_STATUSES.has(status) && elapsedMs > staleAfterMs,
  }
}

/**
 * A compact board for the orchestra: counts plus one short line per card, no
 * notes. Columns keep the board's order and casing, duplicate lists merge into
 * one entry, and a rendered-text board (which carries no cards) still reports
 * its counts.
 */
export function summarizeBoard(value, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const staleAfterMs = Number.isFinite(options.staleAfterMs) ? options.staleAfterMs : CARD_STALE_AFTER_MS
  const tasks = Array.isArray(options.tasks) ? options.tasks : []
  const byId = new Map(tasks.filter(task => task?.id).map(task => [task.id, task]))
  const byTitle = new Map()
  for (const task of tasks) {
    const title = String(task?.subject ?? '').trim()
    if (!title) continue
    // Only a title that names one task is an identity; a shared title is not.
    byTitle.set(title, byTitle.has(title) ? null : task)
  }

  const groups = new Map()
  const group = title => {
    const canonical = COLUMNS.find(item => item.title.toLowerCase() === String(title).trim().toLowerCase())
    const name = canonical ? canonical.title : String(title ?? '').trim()
    const key = name.toLowerCase()
    if (!groups.has(key)) groups.set(key, { title: name, cards: [], countOnly: 0 })
    return groups.get(key)
  }

  const columns = boardColumns(value)
  if (columns) {
    const travelling = boardCards(value)
    for (const column of columns) {
      const inline = Array.isArray(column?.cards) ? column.cards : []
      const own = inline.length ? inline : travelling.filter(card => card?.columnId === column?.id)
      group(column?.title).cards.push(...own)
    }
  } else {
    for (const column of parseBoard(value)) {
      const target = group(column.title)
      target.countOnly += Number(column.cards ?? 0) || 0
    }
  }

  const context = { byId, byTitle, now, staleAfterMs }
  const summary = [...groups.values()]
    .map(item => {
      const cards = item.cards.map(card => compactCard(card, item.title, context))
      return { title: item.title, count: cards.length + item.countOnly, cards }
    })
  const totals = {
    columns: summary.length,
    cards: summary.reduce((total, column) => total + column.count, 0),
    stale: summary.reduce((total, column) => total + column.cards.filter(card => card.stale).length, 0),
  }
  return { columns: summary, totals }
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

/** Cards travelling beside a structured board answer, or `[]` when it has none. */
function boardCards(value) {
  if (!value || typeof value !== 'object') return []
  const board = Array.isArray(value.columns) ? value : value.board
  return Array.isArray(board?.cards) ? board.cards : []
}

/** A host refusal (`{ error }`) must surface, never parse into an empty board. */
export function hostError(value) {
  if (value && typeof value === 'object' && typeof value.error === 'string' && value.error) {
    return new Error(value.error)
  }
  return null
}

/**
 * The blocker a task carries after its card synced again: the mirror's own
 * `kanban-mirror` segment is dropped, while any real blocker the task already
 * had survives. A blocker without that segment is returned unchanged, and a
 * blocker that was nothing but the mirror failure becomes `null`.
 */
export function withoutMirrorBlocker(blocker) {
  if (typeof blocker !== 'string' || !blocker.includes('kanban-mirror')) return blocker
  const parts = blocker.split(';')
    .map(part => part.trim())
    .filter(part => part && part !== 'kanban-mirror')
  return parts.length ? parts.join('; ') : null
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
    // A message is prose. The lowest-risk reading is the create call's own
    // sentence naming the card, then a bulleted `- [id]` line, which is how the
    // rendered board lists the card it just added.
    if (/card\s+added|added\s+card/i.test(text)) {
      const added = text.match(/(?:card\s+added|added\s+card)[^\n]*?\[([^\]]+)\]/i)
      if (added) return added[1]
    }
    const line = text.match(/^\s*-\s*\[([^\]]+)\]\s/m)
    if (line) return line[1]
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
 * Every id a create call's answer presents for the requested title that the
 * caller had not seen: a direct id the answer's board titles, or a rendered
 * board that lists a new column with that title. Order is never trusted.
 */
function newColumnCandidates(value, title, knownIds) {
  if (!value) return []
  const wanted = String(title).trim().toLowerCase()
  if (typeof value !== 'object') {
    if (typeof value !== 'string') return []
    return parseBoard(value).filter(column => column.id
      && !knownIds.has(column.id)
      && String(column.title ?? '').trim().toLowerCase() === wanted).map(column => column.id)
  }
  const direct = value.id ?? value.columnId ?? value.column?.id
  const columns = boardColumns(value)
  if (direct && !knownIds.has(direct)) {
    // An id is trusted only when a board travelling with the answer shows it
    // under the requested title. A bare id is that answer's own claim about
    // the list it just created — nothing else can corroborate it, and the host
    // is the only source of truth for its own ids, so it is accepted as-is.
    const titled = !columns || columns.some(column => column?.id === direct
      && String(column.title ?? '').trim().toLowerCase() === wanted)
    if (titled) return [direct]
  }
  if (!columns) return typeof value.text === 'string' ? newColumnCandidates(value.text, title, knownIds) : []
  return columns.filter(column => column?.id
    && !knownIds.has(column.id)
    && String(column.title ?? '').trim().toLowerCase() === wanted).map(column => column.id)
}

function newColumnId(value, title, knownIds) {
  const candidates = [...new Set(newColumnCandidates(value, title, knownIds))]
  return candidates.length === 1 ? candidates[0] : undefined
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
 * @param options - `{ boardTitle, cacheMs, comments, mirrorRetryDelayMs, onTerminalFailure }`.
 */
export function createKanbanBridge({ call, options = {} }) {
  const boardTitle = options.boardTitle ?? 'Director'
  const cacheMs = options.cacheMs ?? 60_000
  const comments = options.comments !== false
  // Bounded so a host that never catches up costs at most ~1s per column
  // rather than hanging the mirror: at most 6 attempts, 150ms apart.
  const retries = Math.min(Number.isInteger(options.retries) ? options.retries : 3, 5)
  const retryDelayMs = Math.min(Number.isInteger(options.retryDelayMs) ? options.retryDelayMs : 150, 1000)
  // Two attempts total is enough to ride out a transient host hiccup; the
  // delay is injectable so tests never sleep.
  const mirrorRetryDelayMs = Math.max(0, Number.isFinite(options.mirrorRetryDelayMs) ? options.mirrorRetryDelayMs : 250)
  const onTerminalFailure = typeof options.onTerminalFailure === 'function' ? options.onTerminalFailure : null
  let cache

  /**
   * A board read answers for the session that asked. An agent is passed only by
   * a caller that resolved a session (the web route); the shared cache belongs
   * to the tool path that runs under one agent, so an agent-scoped read never
   * serves another session's snapshot.
   */
  async function board(force = false, agent) {
    if (!agent && !force && cache && Date.now() - cache.at < cacheMs) return cache.board
    const value = await call('kanban_get', {}, agent)
    const refusal = hostError(value)
    if (refusal) throw refusal // a refused read is never a board, and never cache
    if (!agent) cache = { at: Date.now(), board: value }
    return value
  }

  // Two mirrors can ask for the workflow lists at the same moment, and two
  // racing creates leave duplicate lists on the owner's board. One caller does
  // the work and every other caller shares its answer.
  let ensuringColumns = null
  function ensureColumns(force = false, agent) {
    // A forced refresh never reuses an in-flight result, so asking again always
    // re-reads the board. An ordinary call shares one, because two mirrors
    // creating the same list twice is what makes a healthy board ambiguous.
    if (force) return ensureColumnsOnce(force, agent)
    if (ensuringColumns) return ensuringColumns
    const running = ensureColumnsOnce(force, agent)
    ensuringColumns = running
    const settle = () => { if (ensuringColumns === running) ensuringColumns = null }
    running.then(settle, settle)
    return running
  }

  async function ensureColumnsOnce(force = false, agent) {
    const current = await board(force, agent)
    const ids = new Map()
    const knownIds = new Set()
    // Two mirrors can race and create the same list twice. Keep the copy that
    // already holds cards, so a duplicate never steals the cards' destination.
    const canonical = new Map()
    for (const column of parseBoard(current)) {
      if (!column?.id) continue
      knownIds.add(column.id)
      if (typeof column.title !== 'string') continue
      const key = column.title.trim().toLowerCase()
      const held = canonical.get(key)
      if (!held || Number(column.cards ?? 0) > Number(held.cards ?? 0)) canonical.set(key, column)
    }
    for (const [title, column] of canonical) ids.set(title, column.id)
    // An empty duplicate left behind by a racing create is noise on a board
    // the owner has to scroll. Only a known workflow list, and only when it
    // holds no cards, is removed; a populated duplicate keeps its cards.
    const workflow = new Set(COLUMNS.map(item => item.title.toLowerCase()))
    for (const [title, column] of canonical) {
      if (!workflow.has(title)) continue
      for (const other of parseBoard(current)) {
        if (!other?.id || other.id === column.id) continue
        if (String(other.title ?? '').trim().toLowerCase() !== title) continue
        if (Number(other.cards ?? 0) > 0) continue
        try {
          await call('kanban_delete_column', { id: other.id }, agent)
          knownIds.delete(other.id)
        } catch {
          // Cleanup never costs a sync: a refusal leaves the list as it was.
        }
      }
    }
    for (const column of COLUMNS) {
      if (ids.has(column.title.toLowerCase())) continue
      const created = await call('kanban_add_column', { title: column.title }, agent)
      const failure = hostError(created)
      if (failure) throw failure
      // The host answers the new board, not the new id: resolve it by title.
      // A just-created list may not appear in the answer yet, so re-read a few
      // times rather than failing the whole sync over one stale snapshot.
      let id
      let candidates = []
      for (let attempt = 0; attempt <= retries && !id; attempt += 1) {
        if (attempt > 0) await sleep(retryDelayMs)
        candidates = [...new Set(newColumnCandidates(attempt === 0 ? created : await board(true, agent), column.title, knownIds))]
        if (candidates.length === 1) id = candidates[0]
      }
      if (!id) {
        if (candidates.length > 1) {
          throw new Error(`kanban_add_column is ambiguous: ${candidates.length} new lists titled "${column.title}"`)
        }
        throw new Error(`kanban_add_column did not report a new list for "${column.title}"`)
      }
      knownIds.add(id)
      ids.set(column.title.toLowerCase(), id)
    }
    cache = undefined
    return ids
  }

  /**
   * Retry rule for the move/comment calls: only a thrown call or a timeout is
   * transient and earns a second attempt, `mirrorRetryDelayMs` later (250 ms by
   * default). A host refusal (`{ error }`) is a deterministic answer, so it
   * fails on the first attempt and is never retried. Card creation is handled
   * by `addCard`, because a retried create is not safe on its own.
   */
  const TRANSIENT_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ABORT_ERR'])

  /**
   * A call fault is transient when it names a network/timeout code or carries an
   * explicit flag; anything else is a deterministic answer and is not retried.
   */
  function isTransient(error) {
    if (!error || typeof error !== 'object') return false
    if (error.transient === true) return true
    return TRANSIENT_CODES.has(String(error.code ?? error.errno ?? ''))
  }

  async function mirrorCall(tool, args, agent) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(mirrorRetryDelayMs)
      let value
      try {
        value = await call(tool, args, agent)
      } catch (error) {
        // Only a fault that can clear on its own (a timeout, a dropped socket)
        // earns a second attempt. A deterministic rejection is an answer: the
        // second attempt would only duplicate the effect it refused.
        if (attempt === 0 && isTransient(error)) continue
        throw error
      }
      const refusal = hostError(value)
      if (refusal) throw refusal
      return value
    }
  }

  /** More than one card could be the one a lost create made: refuse to guess. */
  const AMBIGUOUS_CARD = Symbol('ambiguous-card')

  /**
   * The id of the card a lost create call already made, proven from the board:
   * a card with this title in the target column whose note names this task.
   * Zero candidates prove the card was not created; more than one candidate, or
   * candidates whose notes do not name exactly this task, are ambiguous. A card
   * the bridge cannot prove it created is never adopted.
   */
  async function findCreatedCard(title, columnId, taskId, agent) {
    const cards = boardCards(await board(true, agent)).filter(card => card?.id
      && card.columnId === columnId
      && String(card.title ?? '').trim() === title.trim())
    if (cards.length === 0) return undefined
    const named = cards.filter(card => typeof card.note === 'string' && card.note.includes(`\`${taskId}\``))
    return named.length === 1 ? named[0].id : AMBIGUOUS_CARD
  }

  /**
   * A create call is retried only after the board proves the first attempt did
   * not create the card: a lost response must never become a duplicate. When
   * the board cannot be read, or two cards match, the call fails instead.
   */
  async function addCard(task, args, agent) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(mirrorRetryDelayMs)
      let value
      try {
        value = await call('kanban_add_card', args, agent)
      } catch (error) {
        lastError = error
        let existing
        try {
          existing = await findCreatedCard(args.title, args.columnId, task.id, agent)
        } catch {
          throw error // Cannot verify: never risk a duplicate.
        }
        if (existing === AMBIGUOUS_CARD) {
          // A same-title card is not proof of ownership: surface the ambiguity
          // instead of binding, moving or commenting on a card we did not make.
          throw new Error(`kanban_add_card is ambiguous: no single card titled "${args.title}" proves this task's id (${String(error?.message ?? error)})`)
        }
        if (existing) return { cardId: existing }
        continue // The board proves nothing was created; a retry is safe.
      }
      const refusal = hostError(value)
      if (refusal) throw refusal
      return value
    }
    // Both attempts were refused: surface the failure that caused them instead
    // of returning nothing, which the caller would misreport as a silent card.
    throw lastError
  }

  async function syncTask(task, agent) {
    if (!task?.id) return { skipped: 'no-task' }
    try {
      return await mirrorTask(task, agent)
    } catch (error) {
      const reason = String(error?.message ?? error)
      if (onTerminalFailure) {
        try {
          onTerminalFailure(task.id, reason)
          // Tell the caller's outer catch that this failure was reported, so it
          // does not log a second `kanban/failed` for the same attempt.
          try {
            if (error && typeof error === 'object') error.kanbanReported = true
          } catch {
            // A frozen error still needs its failure reported to the caller.
          }
        } catch {
          // A failing reporter must not hide the failure it was told about.
        }
      }
      throw error
    }
  }

  async function mirrorTask(task, agent) {
    // A live card that has a pull request is in PR, whatever round of the
    // repair loop it is in: the owner opened the board to see which changes are
    // out for review. The statuses are an allowlist, so a terminal or parked
    // card keeps its own column and nothing hides behind "in PR".
    const liveWithPr = ['QUEUED', 'ASSIGNED', 'RUNNING', 'REVIEW_REQUIRED', 'PR_OPEN']
    const title = task.prUrl && liveWithPr.includes(task.status) ? 'in PR' : columnTitleFor(task.status)
    const ids = await ensureColumns(false, agent)
    const columnId = ids.get(title.toLowerCase())
    let cardId = task.kanbanCardId

    if (!cardId) {
      const cardTitle = String(task.subject ?? 'Director task').slice(0, 120)
      const created = await addCard(task, {
        title: cardTitle,
        note: cardNote(task),
        columnId,
        priority: task.priority === 'high' ? 'high' : task.priority === 'low' ? 'low' : 'medium',
      }, agent)
      // A title is not an identity: every card in a column can share one, so
      // an answer without an id is refused rather than guessed at from the
      // board. The installed host answers `{ cardId }`.
      cardId = cardIdOf(created)
      if (!cardId) {
        throw new Error('kanban_add_card did not report a card id; the bridge does not bind a card by title')
      }
    } else {
      await mirrorCall('kanban_move_card', { id: cardId, columnId }, agent)
    }

    if (comments && (task.status === 'REVIEW_REQUIRED' || task.status === 'COMPLETED') && (task.report || task.blocker)) {
      await mirrorCall('kanban_add_comment', { id: cardId, content: reportComment(task) }, agent)
    }
    return { cardId, column: title, boardTitle }
  }

  /**
   * Delete a mirrored card. The host tool is the same seam the rest of the
   * bridge uses, so a purge never grows a second way to reach the board. The
   * cached board still counts the card, so it is dropped first: a later read
   * must not resurrect what was just deleted.
   */
  async function deleteCard(cardId, agent) {
    if (!cardId) return { cardId: null, deleted: false }
    cache = undefined
    await mirrorCall('kanban_delete_card', { id: cardId }, agent)
    return { cardId, deleted: true }
  }

  /**
   * The id of the card a task owns, proven: the binding the store remembers,
   * or the one card whose note names this task. Never guessed from a title.
   */
  async function cardIdForTask(task, agent) {
    if (task.kanbanCardId) return task.kanbanCardId
    const matches = boardCards(await board(true, agent))
      .filter(card => taskIdFromNote(card.note) === task.id)
    if (matches.length === 1) return matches[0].id
    if (matches.length > 1) throw new Error(`task "${task.id}" has ${matches.length} cards on the board; refusing to guess`)
    throw new Error(`task "${task.id}" has no card to move`)
  }

  /**
   * One call moves a task's card to the column its status names. Both refusals
   * (unknown task, status outside the workflow) happen before any board call,
   * so a refused move changes nothing.
   */
  async function moveTaskCard(task, status, agent) {
    if (!task?.id) throw new Error('move requires a known task')
    if (!KNOWN_STATUSES.includes(status)) {
      throw new Error(`unknown task status "${status}"; expected one of ${KNOWN_STATUSES.join(', ')}`)
    }
    const column = columnTitleFor(status)
    const cardId = await cardIdForTask(task, agent)
    const ids = await ensureColumns(true, agent)
    const columnId = ids.get(column.toLowerCase())
    if (!columnId) throw new Error(`board has no column titled "${column}"`)
    await mirrorCall('kanban_move_card', { id: cardId, columnId }, agent)
    cache = undefined
    const fresh = await board(true, agent)
    const card = boardCards(fresh).find(item => item.id === cardId)
      ?? { id: cardId, title: task.subject, note: `**Director task** \`${task.id}\`` }
    return {
      moved: true,
      column,
      card: compactCard(card, column, {
        byId: new Map([[task.id, { ...task, status }]]),
        byTitle: new Map(),
        now: Date.now(),
        staleAfterMs: CARD_STALE_AFTER_MS,
      }),
    }
  }

  return {
    board,
    ensureColumns,
    syncTask,
    deleteCard,
    moveTaskCard,
    invalidate() {
      cache = undefined
    },
  }
}
