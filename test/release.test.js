import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALLOWANCE_TTL_MS, allowMerge, allowanceFile, prNumberOf, takeAllowance } from '../lib/release.js'

const PR_URL = 'https://github.com/g0GobliN/dsh-director/pull/12'
const BASE = Date.parse('2026-11-30T10:00:00.000Z')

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

test('the allowance file is named per pull request', () => {
  assert.equal(allowanceFile('/tmp/x', 42), '/tmp/x/merge-allow/pr-42.json')
})

test('an allowance round-trips and is spent by the merge command', () => {
  const { dir, now, done } = sandbox()
  try {
    const written = allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234def', now })
    assert.equal(written.ok, true)
    assert.equal(written.file, allowanceFile(dir, 12))
    assert.ok(existsSync(written.file))

    const taken = takeAllowance({ dir, command: `gh pr merge ${PR_URL} --squash --delete-branch --match-head-commit abc1234def`, now })
    assert.deepEqual(taken, { ok: true, pr: 12 })
    assert.equal(existsSync(written.file), false)
  } finally {
    done()
  }
})

test('an allowance is single use', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234', now })
    assert.equal(takeAllowance({ dir, command: `gh pr merge 12 --squash --match-head-commit abc1234`, now }).ok, true)
    const second = takeAllowance({ dir, command: `gh pr merge 12 --squash --match-head-commit abc1234`, now })
    assert.equal(second.ok, false)
    assert.match(second.reason, /no merge allowance for PR 12/)
  } finally {
    done()
  }
})

test('a merge of another pull request is refused', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234', now })
    const taken = takeAllowance({ dir, command: 'gh pr merge 13 --squash --match-head-commit abc1234', now })
    assert.equal(taken.ok, false)
    assert.match(taken.reason, /no merge allowance for PR 13/)
    // The allowance it did not spend is still there for the PR it names.
    assert.equal(takeAllowance({ dir, command: 'gh pr merge 12 --squash --match-head-commit abc1234', now }).ok, true)
  } finally {
    done()
  }
})

test('an allowance older than fifteen minutes is refused and dropped', () => {
  const { dir, now, done } = sandbox()
  try {
    const written = allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234', now })
    const later = () => BASE + ALLOWANCE_TTL_MS + 1
    const taken = takeAllowance({ dir, command: 'gh pr merge 12 --squash --match-head-commit abc1234', now: later })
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
    allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234', now })
    const atLimit = () => BASE + ALLOWANCE_TTL_MS
    assert.equal(takeAllowance({ dir, command: 'gh pr merge 12 --squash --match-head-commit abc1234', now: atLimit }).ok, true)
  } finally {
    done()
  }
})

test('a merge command that does not pin the reviewed head is refused', () => {
  const { dir, now, done } = sandbox()
  try {
    allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234def', now })
    const unpinned = takeAllowance({ dir, command: 'gh pr merge 12 --squash', now })
    assert.equal(unpinned.ok, false)
    assert.match(unpinned.reason, /must pin the reviewed head with --match-head-commit abc1234def/)

    const wrongHead = takeAllowance({ dir, command: 'gh pr merge 12 --squash --match-head-commit deadbeef', now })
    assert.equal(wrongHead.ok, false)
    assert.match(wrongHead.reason, /pins deadbeef, but the allowance is for abc1234def/)
  } finally {
    done()
  }
})

test('every other command is ignored, not refused', () => {
  const { dir, now, done } = sandbox()
  try {
    for (const command of ['git status', 'npm test', 'gh pr view 12 --json headRefOid', 'gh pr create --fill']) {
      const taken = takeAllowance({ dir, command, now })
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
    allowMerge({ dir, prUrl: PR_URL, headSha: 'abc1234', now })
    writeFileSync(allowanceFile(dir, 12), `${JSON.stringify({ pr: 99, headSha: 'abc1234', at: new Date(BASE).toISOString() })}\n`)
    const taken = takeAllowance({ dir, command: 'gh pr merge 12 --squash --match-head-commit abc1234', now })
    assert.equal(taken.ok, false)
    assert.match(taken.reason, /names PR 99, not PR 12/)
  } finally {
    done()
  }
})

test('allowMerge refuses a URL it cannot read', () => {
  const { dir, now, done } = sandbox()
  try {
    const result = allowMerge({ dir, prUrl: 'https://example.com/no-pr', headSha: 'abc1234', now })
    assert.equal(result.ok, false)
    assert.match(result.reason, /cannot read a pull request number/)
  } finally {
    done()
  }
})
