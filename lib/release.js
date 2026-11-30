/**
 * Merge allowance: the shell half of the merge gate.
 *
 * A pull request may be merged from a shell only once, only with a token the
 * executor wrote for that exact PR, and only within fifteen minutes of the
 * reviewed head being pinned. The token is a file on disk, not process state,
 * so a worker process, the plugin and the guard all see the same allowance.
 *
 * Pure filesystem functions, no Harness imports.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/** A merge allowance may be spent for this long after it is written. */
export const ALLOWANCE_TTL_MS = 15 * 60 * 1000

const MERGE_COMMAND = /\bgh\s+pr\s+merge\b/
/** The flag that makes gh itself refuse a head the reviewer did not see. */
const MERGE_HEAD_FLAG = /--match-head-commit[=\s]+([0-9a-f]{7,40})\b/i
const PULL_REQUEST_URL = /\/pull\/(\d+)(?:[/?#\s]|$)/

/** The number of a pull request URL (or of the URL part of a command). */
export function prNumberOf(value) {
  const match = PULL_REQUEST_URL.exec(String(value ?? ''))
  return match ? Number(match[1]) : null
}

/** Where the single-use token for this PR lives. */
export function allowanceFile(dir, pr) {
  return join(dir, 'merge-allow', `pr-${pr}.json`)
}

function timeOf(now) {
  const value = typeof now === 'function' ? now() : now
  return value === undefined || value === null ? Date.now() : value
}

/**
 * Write the allowance for one PR, pinned to the reviewed head commit. The
 * record is written to a temporary file and renamed into place, so a reader
 * never sees a half-written token. Returns `{ ok: true, file }`.
 */
export function allowMerge({ dir, prUrl, headSha, now } = {}) {
  const pr = prNumberOf(prUrl)
  if (pr === null) {
    return { ok: false, reason: `cannot read a pull request number from "${String(prUrl ?? '')}"` }
  }
  const file = allowanceFile(dir, pr)
  mkdirSync(dirname(file), { recursive: true })
  const record = { pr, headSha: String(headSha ?? ''), at: new Date(timeOf(now)).toISOString() }
  const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  writeFileSync(temp, `${JSON.stringify(record)}\n`, 'utf8')
  renameSync(temp, file)
  return { ok: true, file }
}

/** The pull request number named on a `gh pr merge` command line. */
function prOfCommand(command) {
  const match = MERGE_COMMAND.exec(String(command ?? ''))
  if (!match) return null
  const line = command.slice(match.index + match[0].length).split(/[\n;|&]/)[0]
  const url = PULL_REQUEST_URL.exec(line)
  if (url) return Number(url[1])
  for (const token of line.trim().split(/\s+/)) {
    const bare = token.replace(/^#/, '')
    if (/^\d+$/.test(bare)) return Number(bare)
  }
  return null
}

/**
 * Spend the allowance for a `gh pr merge` command. Any other command is
 * ignored (`{ ok: true, ignored: true }`), so the guard can ask this module
 * about every shell command. A matching command needs a token for its own PR,
 * no older than fifteen minutes; on success the file is deleted, so the token
 * is single use.
 */
/** Whether a token for this pull request is still on disk (unspent). */
export function hasAllowance(dir, pr) {
  return Number.isInteger(pr) && existsSync(allowanceFile(dir, pr))
}

export function takeAllowance({ dir, command, now } = {}) {
  if (!MERGE_COMMAND.test(String(command ?? ''))) {
    return { ok: true, pr: null, ignored: true }
  }
  const pr = prOfCommand(command)
  if (pr === null) {
    return { ok: false, reason: 'the merge command names no pull request number' }
  }
  const file = allowanceFile(dir, pr)
  if (!existsSync(file)) {
    return { ok: false, reason: `no merge allowance for PR ${pr}` }
  }
  let record
  try {
    record = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { ok: false, reason: `the merge allowance for PR ${pr} is unreadable` }
  }
  if (Number(record?.pr) !== pr) {
    return { ok: false, reason: `the merge allowance names PR ${String(record?.pr)}, not PR ${pr}` }
  }
  // The command must pin the reviewed head: gh compares it server-side, so a
  // merge whose branch moved after the review is refused by the host itself.
  const pinned = MERGE_HEAD_FLAG.exec(String(command ?? ''))?.[1] ?? null
  if (!pinned) {
    return { ok: false, reason: `the merge command must pin the reviewed head with --match-head-commit ${String(record?.headSha ?? '<sha>')}` }
  }
  if (!String(record?.headSha ?? '').toLowerCase().startsWith(pinned.toLowerCase())) {
    return { ok: false, reason: `the merge command pins ${pinned}, but the allowance is for ${String(record?.headSha ?? '')}` }
  }
  const at = new Date(record.at).getTime()
  const time = new Date(timeOf(now)).getTime()
  if (!Number.isFinite(at) || time - at > ALLOWANCE_TTL_MS) {
    unlinkSync(file)
    return { ok: false, reason: `the merge allowance for PR ${pr} is older than 15 minutes` }
  }
  unlinkSync(file)
  return { ok: true, pr }
}
