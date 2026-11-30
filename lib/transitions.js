/**
 * The operator's record of what the flow executor decided.
 *
 * The model may request a transition; the executor validates it and this module
 * keeps the receipt. A card is long-lived, so the record is bounded: it answers
 * "why is this card here" for the recent history, not as an append-only audit
 * log. Pure functions only, so the shape and the rendering are tested without a
 * board.
 */

/** How many decisions one card keeps; older ones fall off the front. */
export const TRANSITION_LIMIT = 20

/** The decisions an executor may record, in the order a card usually sees them. */
export const DECISIONS = Object.freeze(['advanced', 'held', 'blocked', 'merge', 'completed'])

/** Fill a record's shape once, so a later reader never has to guess a key. */
function normalise(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('a transition must be a record object')
  }
  // A missing or mistyped decision would make every later reader misread the
  // card, so the caller must name one of the decisions above.
  const decision = entry.decision
  if (!DECISIONS.includes(decision)) throw new Error(`unknown decision "${decision}"`)
  return {
    at: typeof entry?.at === 'string' && entry.at ? entry.at : new Date().toISOString(),
    from: entry?.from ?? null,
    to: entry?.to ?? null,
    actor: entry?.actor ?? 'controller',
    verdict: entry?.verdict ?? null,
    decision,
    reason: entry?.reason ?? null,
  }
}

/**
 * Normalise a stored list: every entry must be a record with a known decision,
 * and the list is capped like one built by `record`. A replacement list is a
 * caller's claim about the card, so a string or a typo is refused here rather
 * than stored for a later reader to misread.
 */
export function normaliseList(transitions) {
  const list = Array.isArray(transitions) ? transitions : []
  return list.map(normalise).slice(-TRANSITION_LIMIT)
}

/**
 * Append one decision, keeping the last TRANSITION_LIMIT records. Returns a new
 * list; the caller's array is never mutated.
 */
export function record(transitions, entry) {
  const list = Array.isArray(transitions) ? transitions : []
  return [...list, normalise(entry)].slice(-TRANSITION_LIMIT)
}

/**
 * One line per record for the CLI and the board: a timestamp, who acted, where
 * the card was and where it went, the decision, and the reason it gave.
 *
 * A terminal decision has no destination, so `to` renders as `-`; a decision
 * without a reason (an ordinary advance) drops the empty parenthetical instead
 * of printing `()`.
 */
export function describe(entry) {
  const at = entry?.at ?? '-'
  const actor = entry?.actor ?? 'controller'
  const from = entry?.from ?? '-'
  const to = entry?.to ?? '-'
  const decision = entry?.decision ?? '-'
  const reason = typeof entry?.reason === 'string' && entry.reason.length > 0 ? ` (${entry.reason})` : ''
  return `${at} ${actor}: ${from} -> ${to} ${decision}${reason}`
}

/** The last n records, oldest first; the whole list when n is omitted. */
export function latest(transitions, n) {
  const list = Array.isArray(transitions) ? transitions : []
  const count = Number.isInteger(n) ? Math.max(0, n) : list.length
  return count === 0 ? [] : list.slice(-count)
}
