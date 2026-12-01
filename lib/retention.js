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
    if (terminal && idleMs > terminalAfterMs) {
      purge.push({ id: task.id, reason: 'terminal', idleMs })
    } else if (!terminal && !IN_FLIGHT.has(task.status) && idleMs > staleAfterMs) {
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
