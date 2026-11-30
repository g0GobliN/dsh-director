import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALLOWANCE_TTL_MS,
  CLAIM_TTL_MS,
  allowMerge,
  allowanceFile,
  checkAllowance,
  claimAllowance,
  claimFile,
  hasAllowance,
  hasClaim,
  prNumberOf,
} from '../lib/release.js'

const PR_URL = 'https://github.com/g0GobliN/dsh-director/pull/12'
const HEAD = 'abababababababababababababababababababab'
const OTHER = 'f'.repeat(40)
const BASE = Date.parse('2026-11-30T10:00:00.000Z')
const MERGE = `gh pr merge 12 --squash --match-head-commit ${HEAD}`

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'director-release-'))
  return { dir, now: () => BASE, done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('a pull request number is read from its URL', () => {
  assert.equal(prNumberOf(PR_URL), 12)
  assert.equal(prNumberOf('see https://github.com/o/r/pull/7#issuecomment-1'), 7)
  assert.equal(prNumberOf('https://github.com/o/r/issues/12'), null)
  assert.equal(prNumberOf(undefined), null)
})

test('the allowance and its claim are named per pull request', () => {
  assert.equal(allowanceFile('/tmp/x', 42), '/tmp/x/merge-allow/pr-42.json')
  assert.equal(claimFile('/tmp/x', 42), '/tmp/x/merge-allow/pr-42.claim.json')
})

test('an allowance is written for a full sha and checked before a merge runs', () => {
  const { dir, now, done } = sandbox()
  try {
    const written = allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    assert.equal(written.ok, true)
    assert.ok(hasAllowance(dir, 12))
    assert.equal(hasClaim(dir, 12), false)

    const checked = checkAllowance({ dir, command: MERGE, now })
    assert.deepEqual(checked, { ok: true, pr: 12, headSha: HEAD })
    // Checking changes nothing: a failed merge can still be retried.
    assert.ok(hasAllowance(dir, 12))
    assert.equal(hasClaim(dir, 12), false)
  } finally {
    done()
  }
})

test('an allowance refuses a head that is not a full commit sha', () => {
  const { dir, now, done } = sandbox()
  try {
    const written = allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234', now })
    assert.equal(written.ok, false)
    assert.match(written.reason, /full 40-character commit sha/)
  } finally {
    done()
  }
})

test('a failed merge can be retried once its claim has aged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'director-retry-'))
  const now = Date.now()
  const url = 'https://github.com/g0GobliN/dsh-director/pull/21'
  const command = `gh pr merge 21 --squash --match-head-commit ${HEAD}`
  allowMerge({ dir, prUrl: url, headSha: HEAD, now })
  assert.equal(claimAllowance({ dir, command, now }).ok, true)
  // The merge failed on a conflict: the claim is still looking fresh, so a
  // second attempt waits instead of racing the first.
  assert.equal(checkAllowance({ dir, command, now: now + 1000 }).ok, false)
  // Once the claim has aged the token is untouched and the retry is admitted.
  const retried = claimAllowance({ dir, command, now: now + CLAIM_TTL_MS + 1 })
  assert.equal(retried.ok, true)
  assert.equal(existsSync(allowanceFile(dir, 21)), true)
})

test('a merge command claims the allowance once while the merge is in flight', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    assert.equal(claimAllowance({ dir, command: MERGE, now }).ok, true)
    assert.ok(hasClaim(dir, 12))
    // The token stays: a merge that failed can be retried once the claim ages.
    assert.ok(hasAllowance(dir, 12))

    const again = claimAllowance({ dir, command: MERGE, now })
    assert.equal(again.ok, false)
    assert.match(again.reason, /already in flight/)

    const later = () => BASE + CLAIM_TTL_MS + 1
    assert.equal(claimAllowance({ dir, command: MERGE, now: later }).ok, true)
  } finally {
    done()
  }
})

test('a merge command without the head pin is refused', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    const unpinned = checkAllowance({ dir, command: 'gh pr merge 12 --squash', now })
    assert.equal(unpinned.ok, false)
    assert.match(unpinned.reason, new RegExp(`must pin the reviewed head with --match-head-commit ${HEAD}`))

    const wrong = checkAllowance({ dir, command: `gh pr merge 12 --squash --match-head-commit ${OTHER}`, now })
    assert.equal(wrong.ok, false)
    assert.match(wrong.reason, new RegExp(`pins ${OTHER}, but the allowance is for ${HEAD}`))

    const short = checkAllowance({ dir, command: `gh pr merge 12 --squash --match-head-commit ${HEAD.slice(0, 7)}`, now })
    assert.equal(short.ok, false)
  } finally {
    done()
  }
})

test('a merge with no allowance for that PR is refused', () => {
  const { dir, now, done } = sandbox()
  try {
    const refused = checkAllowance({ dir, command: MERGE, now })
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /no merge allowance for PR 12/)
  } finally {
    done()
  }
})

test('a merge of another pull request is refused, and the untouched token still works', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    const taken = checkAllowance({ dir, command: `gh pr merge 13 --squash --match-head-commit ${HEAD}`, now })
    assert.equal(taken.ok, false)
    assert.match(taken.reason, /no merge allowance for PR 13/)
    assert.equal(checkAllowance({ dir, command: MERGE, now }).ok, true)
  } finally {
    done()
  }
})

test('an allowance older than fifteen minutes is refused and dropped', () => {
  const { dir, now, done } = sandbox()
  try {
    const written = allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    const later = () => BASE + ALLOWANCE_TTL_MS + 1
    const taken = checkAllowance({ dir, command: MERGE, now: later })
    assert.equal(taken.ok, false)
    assert.match(taken.reason, /older than 15 minutes/)
    assert.equal(existsSync(written.file), false)
  } finally {
    done()
  }
})

test('the allowance tolerates exactly the TTL', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    const atLimit = () => BASE + ALLOWANCE_TTL_MS
    assert.equal(checkAllowance({ dir, command: MERGE, now: atLimit }).ok, true)
  } finally {
    done()
  }
})

test('every other command is ignored, not refused', () => {
  const { dir, now, done } = sandbox()
  try {
    for (const command of ['git status', 'npm test', 'gh pr view 12 --json headRefOid', 'gh pr create --fill']) {
      const taken = checkAllowance({ dir, command, now })
      assert.equal(taken.ok, true, command)
      assert.equal(taken.ignored, true, command)
      assert.equal(taken.pr, null, command)
    }
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    done()
  }
})

test('an allowance naming another PR is refused even at its own path', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    writeFileSync(allowanceFile(dir, 12), `${JSON.stringify({ pr: 99, headSha: HEAD, at: new Date(BASE).toISOString() })}\n`)
    const taken = checkAllowance({ dir, command: MERGE, now })
    assert.equal(taken.ok, false)
    assert.match(taken.reason, /names PR 99, not PR 12/)
  } finally {
    done()
  }
})

test('allowMerge refuses a URL it cannot read', () => {
  const { dir, now, done } = sandbox()
  try {
    const result = allowMerge({ dir, prUrl: 'https://example.com/no-pr', headSha: HEAD, now })
    assert.equal(result.ok, false)
    assert.match(result.reason, /cannot read a pull request number/)
  } finally {
    done()
  }
})

test('a rewrite drops the old claim so the fresh token is usable', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: HEAD, now })
    assert.equal(claimAllowance({ dir, command: MERGE, now }).ok, true)
    allowMerge({ dir, prUrl: PR_URL, headSha: OTHER, now })
    assert.equal(hasClaim(dir, 12), false)
    assert.equal(checkAllowance({ dir, command: `gh pr merge 12 --squash --match-head-commit ${OTHER}`, now }).ok, true)
  } finally {
    done()
  }
})
