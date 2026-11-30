import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { GOAL_MAX_CHARS, excludeFile, excludeGoals, goalFileFor, goalFiles, goalIndex, recordGoal } from '../lib/goals.js'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'director-goals-'))
  test.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('the first goal file is created with its heading', () => {
  const root = workspace()
  const name = recordGoal(root, { subject: 'Ship the flow', objective: 'a card advances on its own', taskId: 'task_1', at: '2026-12-01T00:00:00Z' })
  assert.equal(name, 'goal.md')
  const text = readFileSync(join(root, 'goal.md'), 'utf8')
  assert.match(text, /^# Goals/)
  assert.match(text, /- 2026-12-01 · task_1 — Ship the flow: a card advances on its own/)
})

test('the next entry appends to the highest-numbered file', () => {
  const root = workspace()
  recordGoal(root, { subject: 'one', taskId: 't1' })
  writeFileSync(join(root, 'goal1.md'), '# Goals\n\n- an older entry\n', 'utf8')
  const name = recordGoal(root, { subject: 'two', taskId: 't2' })
  assert.equal(name, 'goal1.md')
  assert.match(readFileSync(join(root, 'goal1.md'), 'utf8'), /an older entry[\s\S]*two/)
  // goal.md is left alone once a later file exists: the newest file is the log.
  assert.doesNotMatch(readFileSync(join(root, 'goal.md'), 'utf8'), /two/)
})

test('a full file starts the next one instead of overflowing', () => {
  const root = workspace()
  writeFileSync(join(root, 'goal.md'), `# Goals\n\n${'- filler\n'.repeat(Math.ceil(GOAL_MAX_CHARS / 9) + 10)}`, 'utf8')
  const name = recordGoal(root, { subject: 'after the cap', taskId: 't3' })
  assert.equal(name, 'goal1.md')
  assert.match(readFileSync(join(root, 'goal1.md'), 'utf8'), /after the cap/)
})

test('files sort by their number, not by their name', () => {
  const root = workspace()
  for (const name of ['goal10.md', 'goal2.md', 'goal.md', 'goal1.md']) writeFileSync(join(root, name), '# Goals\n', 'utf8')
  assert.deepEqual(goalFiles(root), ['goal.md', 'goal1.md', 'goal2.md', 'goal10.md'])
  assert.equal(goalFileFor(root), join(root, 'goal10.md'))
  assert.equal(goalIndex('goal.md'), 0)
  assert.equal(goalIndex('goal7.md'), 7)
})

test('a worktree writes the exclude file the repository shares', () => {
  const root = workspace()
  const common = join(root, '.git-common')
  const worktree = join(common, 'worktrees', 'wt')
  mkdirSync(worktree, { recursive: true })
  mkdirSync(join(common, 'info'), { recursive: true })
  writeFileSync(join(worktree, 'commondir'), '../..\n', 'utf8')
  writeFileSync(join(root, '.git'), `gitdir: ${worktree}\n`, 'utf8')
  assert.equal(excludeFile(root), join(common, 'info', 'exclude'))
  assert.equal(excludeGoals(root), true)
  const text = readFileSync(join(common, 'info', 'exclude'), 'utf8')
  assert.match(text, /^goal\.md$/m)
  assert.match(text, /^goal\*\.md$/m)
  // A second call is idempotent.
  assert.equal(excludeGoals(root), true)
  assert.equal(readFileSync(join(common, 'info', 'exclude'), 'utf8'), text)
})

test('a workspace without a repository cannot claim it excluded anything', () => {
  const root = workspace()
  assert.equal(excludeGoals(root), false)
})
