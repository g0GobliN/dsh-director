/**
 * Merge allowance: the shell half of the merge gate.
 *
 * A pull request may be merged from a shell only with a token the executor
 * wrote for that exact PR, only within the allowance window after the review
 * being pinned, and only once per token: the merge command that runs claims
 * the token, and a second command for the same PR is refused while that claim
 * is fresh. Nothing is deleted before the merge runs, so a merge that fails
 * (conflict, network, protected branch) can be retried with the same review
 * instead of forcing another one.
 *
 * The token and the claim are files on disk, not process state, so a worker
 * process, the plugin and the guard all see the same facts.
 *
 * Pure filesystem functions, no Harness imports.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/** A merge allowance may be claimed for this long after it is written. */
export const ALLOWANCE_TTL_MS = 15 * 60 * 1000
/** A claim is an in-flight merge: another command waits this long before it can take the token. */
export const CLAIM_TTL_MS = 30 * 1000

/** The window in minutes, so the text a user reads cannot drift from the check. */
const minutes = ms => Math.round(ms / 60000)

const MERGE_COMMAND = /\bgh\s+pr\s+merge\b/
/** The flag that makes gh itself refuse a head the reviewer did not see. */
const MERGE_HEAD_FLAG = /--match-head-commit[=\s]+([0-9a-f]{7,40})\b/i
const PULL_REQUEST_URL = /\/pull\/(\d+)(?:[/?#\s]|$)/
/** A commit the reviewed head is pinned to, in full. */
export const FULL_SHA = /^[0-9a-f]{40}$/i

/** The number of a pull request URL (or of the URL part of a command). */
export function prNumberOf(value) {
  const match = PULL_REQUEST_URL.exec(String(value ?? ''))
  return match ? Number(match[1]) : null
}

/** Where the single-use token for this PR lives. */
export function allowanceFile(dir, pr) {
  return join(dir, 'merge-allow', `pr-${pr}.json`)
}

/** Where the in-flight claim for this PR lives. */
export function claimFile(dir, pr) {
  return join(dir, 'merge-allow', `pr-${pr}.claim.json`)
}

function timeOf(now) {
  const value = typeof now === 'function' ? now() : now
  return value === undefined || value === null ? Date.now() : value
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Write the allowance for one PR, pinned to the reviewed head commit. The
 * record is written to a temporary file and renamed into place, so a reader
 * never sees a half-written token. The head must be a full commit sha: a short
 * pin could match a different commit than the one the reviewer read.
 */
export function allowMerge({ dir, prUrl, headSha, now } = {}) {
  const pr = prNumberOf(prUrl)
  if (pr === null) {
    return { ok: false, reason: `cannot read a pull request number from "${String(prUrl ?? '')}"` }
  }
  const head = String(headSha ?? '')
  if (!FULL_SHA.test(head)) {
    return { ok: false, reason: `the reviewed head must be a full 40-character commit sha, got "${head}"` }
  }
  const file = allowanceFile(dir, pr)
  mkdirSync(dirname(file), { recursive: true })
  const record = { pr, headSha: head.toLowerCase(), at: new Date(timeOf(now)).toISOString() }
  const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  writeFileSync(temp, `${JSON.stringify(record)}\n`, 'utf8')
  renameSync(temp, file)
  // A new token supersedes any claim the previous one left behind.
  if (existsSync(claimFile(dir, pr))) unlinkSync(claimFile(dir, pr))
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

/** Whether a token for this pull request is still on disk (unspent). */
/**
 * Drops the claim so a merge that could not be verified can be attempted again
 * without waiting out the claim window.
 */
export function clearClaim(dir, pr) {
  const file = claimFile(dir, pr)
  try { if (existsSync(file)) unlinkSync(file) } catch { /* the claim aged out */ }
}

/**
 * Spends the allowance: the only place the token leaves the disk. A merge is
 * recorded only after GitHub confirmed it, so a token that is gone cannot be
 * mistaken for a merge that never landed.
 */
export function consumeAllowance(dir, pr) {
  for (const file of [allowanceFile(dir, pr), claimFile(dir, pr)]) {
    try { if (existsSync(file)) unlinkSync(file) } catch { /* already spent */ }
  }
}

export function hasAllowance(dir, pr) {
  return Number.isInteger(pr) && existsSync(allowanceFile(dir, pr))
}

/** Whether a merge for this pull request is in flight (a claim was written). */
export function hasClaim(dir, pr) {
  return Number.isInteger(pr) && existsSync(claimFile(dir, pr))
}

/**
 * Decide whether a `gh pr merge` command may run, without changing anything.
 * Any other command is ignored (`{ ok: true, ignored: true }`), so the guard can
 * ask this module about every shell command. A matching command needs a token
 * for its own PR, no older than the allowance window, pinned to the reviewed head by
 * the command's own `--match-head-commit`. Returns `{ ok: true, pr, headSha }`
 * when the command may run.
 */
export function checkAllowance({ dir, command, now } = {}) {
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
  const record = readJson(file)
  if (record === null) {
    return { ok: false, reason: `the merge allowance for PR ${pr} is unreadable` }
  }
  if (Number(record?.pr) !== pr) {
    return { ok: false, reason: `the merge allowance names PR ${String(record?.pr)}, not PR ${pr}` }
  }
  if (!FULL_SHA.test(String(record?.headSha ?? ''))) {
    return { ok: false, reason: `the merge allowance for PR ${pr} does not pin a full commit sha` }
  }
  // The command must pin the reviewed head: gh compares it server-side, so a
  // merge whose branch moved after the review is refused by the host itself.
  const pinned = MERGE_HEAD_FLAG.exec(String(command ?? ''))?.[1] ?? null
  if (!pinned) {
    return { ok: false, reason: `the merge command must pin the reviewed head with --match-head-commit ${record.headSha}` }
  }
  if (pinned.toLowerCase() !== record.headSha) {
    return { ok: false, reason: `the merge command pins ${pinned}, but the allowance is for ${record.headSha}` }
  }
  const at = new Date(record.at).getTime()
  const time = new Date(timeOf(now)).getTime()
  if (!Number.isFinite(at) || time - at > ALLOWANCE_TTL_MS) {
    unlinkSync(file)
    return { ok: false, reason: `the merge allowance for PR ${pr} is older than ${minutes(ALLOWANCE_TTL_MS)} minutes` }
  }
  const claim = readJson(claimFile(dir, pr))
  const claimedAt = new Date(claim?.at ?? 0).getTime()
  if (Number.isFinite(claimedAt) && time - claimedAt < CLAIM_TTL_MS) {
    return { ok: false, reason: `a merge for PR ${pr} is already in flight` }
  }
  return { ok: true, pr, headSha: record.headSha }
}

/**
 * Claim the allowance for a `gh pr merge` command: the token stays on disk, and
 * a claim names the merge that is now running, so a second command for the same
 * PR is refused until that claim expires. Returns the same value as
 * `checkAllowance`.
 */
export function claimAllowance({ dir, command, now } = {}) {
  const checked = checkAllowance({ dir, command, now })
  if (!checked.ok || checked.ignored) return checked
  const file = claimFile(dir, checked.pr)
  mkdirSync(dirname(file), { recursive: true })
  const record = { pr: checked.pr, headSha: checked.headSha, at: new Date(timeOf(now)).toISOString() }
  const temp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  writeFileSync(temp, `${JSON.stringify(record)}\n`, 'utf8')
  renameSync(temp, file)
  return checked
}
