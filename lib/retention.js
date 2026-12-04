/**
 * Retention policy for the Director task store.
 *
 * The store only grows: every card ever created keeps its JSON record and its
 * kanban card. A card deserves to survive long enough that a report can still
 * be read after the owner has moved on, but not forever. The decision is pure
 * so it can be tested with fixed timestamps instead of a clock, a disk or a
 * board; deleting the card is the caller's job.
 */

const HOUR_MS = 60 * 60 * 1000

// Terminal work is kept for two days so its report is still there when the
// owner comes back to it; a card that never reached a terminal state gets a
// second grace period of two more days.
export const PURGE_TERMINAL_AFTER_MS = 48 * HOUR_MS
export const PURGE_IDLE_AFTER_MS = 96 * HOUR_MS

// The sweep runs from pump/status, which can happen many times an hour, so it
// pays for itself once per hour at most.
export const PURGE_SWEEP_EVERY_MS = 60 * 60 * 1000

// The owner chooses the terminal window in whole hours from a short list. A
// free-form number is not offered on purpose: a mistyped 480 (twenty days) or
// 4 would either keep cards far past their usefulness or delete a report
// before it is read. Anything outside the list is ignored rather than coerced.
export const RETENTION_HOUR_OPTIONS = Object.freeze([24, 48, 72, 96])
export const DEFAULT_RETENTION_HOURS = 48

/**
 * The retention window in hours the sweep will actually use.
 *
 * `config.retentionHours` is the owner-facing spelling; `config.retention.hours`
 * is where `updateConfig` persists it, because the existing per-key merge of
 * the retention block already accepts nested fields. A missing or unsupported
 * value falls back to the 48h default instead of reaching the sweep as NaN,
 * which would make every comparison false and pin the store forever. A numeric
 * string is accepted because a settings form or a hand-edited `company.json`
 * can hand one back; any other type is not an integer.
 */
export function retentionHoursFrom(config) {
  const raw = config?.retentionHours ?? config?.retention?.hours
  // Only a number or a numeric string can name an integer; an array or a
  // boolean would coerce into one (`Number([24])` is 24) without meaning it.
  if (typeof raw !== 'number' && typeof raw !== 'string') return DEFAULT_RETENTION_HOURS
  const hours = Number(raw)
  return Number.isInteger(hours) && RETENTION_HOUR_OPTIONS.includes(hours)
    ? hours
    : DEFAULT_RETENTION_HOURS
}

/** The terminal threshold in milliseconds that matches `retentionHoursFrom`. */
export function terminalAfterMsFrom(config) {
  return retentionHoursFrom(config) * HOUR_MS
}

// Statuses that say the card will not move on its own. BLOCKED belongs here:
// it waits for a decision that may never come, and it is terminal for the
// purpose of retention even though a human can still requeue it.
export const TERMINAL = Object.freeze(['COMPLETED', 'BLOCKED', 'CANCELLED', 'FAILED'])

// A card with one of these statuses owns a live worker or a claim: deleting it
// would throw away work in progress, so no amount of idleness makes it go.
const IN_FLIGHT = new Set(['RUNNING', 'ASSIGNED'])

/**
 * The newest moment a task was touched, in epoch milliseconds, or `null` when
 * it carries no usable timestamp.
 *
 * Several timestamp fields can exist, so the newest wins: a later
 * `completedAt` must not be hidden by an older `startedAt`. A task that cannot
 * be dated is kept, because deleting what cannot be dated risks deleting what
 * is still in use.
 */
export function lastTouched(task) {
  if (!task || typeof task !== 'object') return null
  const stamps = [task.completedAt, task.finishedAt, task.startedAt, task.updatedAt, task.createdAt]
    .map(value => (typeof value === 'number' ? value : Date.parse(String(value ?? ''))))
    .filter(value => Number.isFinite(value))
  if (stamps.length === 0) return null
  return Math.max(...stamps)
}

/**
 * Decide which cards may be deleted. Pure: it reads the tasks and returns the
 * ids, reasons and idle ages; the caller writes the store.
 *
 * A terminal card goes once it is past `terminalAfterMs` of quiet. Anything
 * else that is not running or assigned goes after the longer `staleAfterMs`
 * window — the extra time is the grace period for work that was abandoned
 * before it could finish. The comparison is strict: a card is deleted once it
 * is past the window, not on its edge.
 */
export function purgeable(tasks, {
  now = Date.now(),
  terminalAfterMs = PURGE_TERMINAL_AFTER_MS,
  staleAfterMs = PURGE_IDLE_AFTER_MS,
} = {}) {
  // A threshold that is not a finite number would make `idleMs > window` false
  // for every card (keeping the store forever) or true for every card when it
  // coerces to 0 (deleting work in progress-adjacent records). The caller may
  // derive it from owner configuration, so normalise it here too.
  const terminalWindow = Number.isFinite(terminalAfterMs) ? terminalAfterMs : PURGE_TERMINAL_AFTER_MS
  const staleWindow = Number.isFinite(staleAfterMs) ? staleAfterMs : PURGE_IDLE_AFTER_MS
  const list = Array.isArray(tasks) ? tasks : []
  const purge = []
  let keep = 0
  for (const task of list) {
    if (!task || typeof task !== 'object' || !task.id) {
      keep += 1
      continue
    }
    const touched = lastTouched(task)
    if (touched === null) {
      keep += 1
      continue
    }
    const idleMs = now - touched
    const terminal = TERMINAL.includes(task.status)
    if (terminal && idleMs > terminalWindow) {
      purge.push({ id: task.id, reason: 'terminal', idleMs })
    } else if (!terminal && !IN_FLIGHT.has(task.status) && idleMs > staleWindow) {
      purge.push({ id: task.id, reason: 'idle', idleMs })
    } else {
      keep += 1
    }
  }
  return { purge, keep }
}

/**
 * Whether the throttle allows a sweep now. `lastAt` of 0 or `null` means the
 * company has never swept, so the first call is always due; the sweep is
 * allowed again once a full `everyMs` has passed.
 */
export function dueForSweep(lastAt, now = Date.now(), everyMs = PURGE_SWEEP_EVERY_MS) {
  const last = Number(lastAt)
  if (!Number.isFinite(last) || last <= 0) return true
  return now - last >= everyMs
}
