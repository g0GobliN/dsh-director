/**
 * Guard tests: the pure decision function plus the CLI over a temporary state
 * home. The CLI must be read-only, so these tests snapshot the directory and
 * compare it after every run.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decide } from '../scripts/guard.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/guard.mjs', import.meta.url))

function stateHome({ workers, company } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'director-guard-'))
  if (workers !== undefined) writeFileSync(join(home, 'workers.json'), JSON.stringify(workers))
  if (company !== undefined) writeFileSync(join(home, 'company.json'), JSON.stringify(company))
  return home
}

function run(home, args = []) {
  return spawnSync(process.execPath, [SCRIPT, '--home', home, ...args], {
    encoding: 'utf8',
    // Keep the optional notifier out of the test: an absent notify-send must
    // be silent, and a test run must never pop a desktop notification.
    env: { ...process.env, PATH: '/nonexistent' },
  })
}

/** Every entry, its content and its mtime: reading must leave this identical. */
function snapshot(home) {
  return readdirSync(home, { recursive: true }).sort().map(name => {
    const path = join(home, name)
    const stat = statSync(path)
    return [name, stat.isFile() ? readFileSync(path, 'utf8') : null, stat.mtimeMs]
  })
}

test('decide: under capacity is ok and names the queue', () => {
  assert.deepEqual(decide({ running: 1, max: 2, queued: 3 }), {
    level: 'ok',
    message: 'ok running=1 max=2 queued=3',
  })
})

test('decide: exactly at capacity is ok, not a warning', () => {
  assert.deepEqual(decide({ running: 2, max: 2, queued: 0 }), {
    level: 'ok',
    message: 'ok running=2 max=2 queued=0',
  })
})

test('decide: over capacity is critical', () => {
  assert.deepEqual(decide({ running: 3, max: 2, queued: 1 }), {
    level: 'critical',
    message: 'WARN over-cap running=3 max=2',
  })
  // A caller that already counted the excess can pass it directly.
  assert.equal(decide({ running: 2, max: 2, over: 1 }).level, 'critical')
})

test('decide: an unreadable state is unknown, never a guess', () => {
  assert.deepEqual(decide({ error: 'workers.json missing or unreadable' }), {
    level: 'unknown',
    message: 'unknown workers.json missing or unreadable',
  })
})

test('the CLI reports ok and exits 0', (t) => {
  const home = stateHome({
    workers: { active: [{ id: 'w1', status: 'running' }], queue: [{ id: 'q1' }] },
    company: { maxWorkers: 2 },
  })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const before = snapshot(home)
  const result = run(home)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.trim(), 'ok running=1 max=2 queued=1')
  assert.deepEqual(snapshot(home), before)
})

test('the CLI treats exactly-at-cap as ok and exits 0', (t) => {
  const home = stateHome({
    workers: { active: [{ id: 'w1', status: 'running' }, { id: 'w2', status: 'running' }], queue: [] },
    company: { maxWorkers: 2 },
  })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const result = run(home)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.trim(), 'ok running=2 max=2 queued=0')
})

test('the CLI exits 2 over cap and writes nothing', (t) => {
  const home = stateHome({
    workers: {
      active: [1, 2, 3].map(index => ({ id: `w${index}`, agentId: 'coder', taskId: `t${index}`, status: 'running' })),
      queue: [],
    },
    company: { maxWorkers: 2 },
  })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const before = snapshot(home)
  const result = run(home)
  assert.equal(result.status, 2)
  assert.equal(result.stdout.trim(), 'WARN over-cap running=3 max=2')
  assert.deepEqual(snapshot(home), before, 'the guard modified the state home')
})

test('an empty or incomplete state home is unknown and exits 0', (t) => {
  const empty = mkdtempSync(join(tmpdir(), 'director-guard-empty-'))
  t.after(() => rmSync(empty, { recursive: true, force: true }))
  const emptyBefore = snapshot(empty)
  const emptyRun = run(empty)
  assert.equal(emptyRun.status, 0)
  assert.match(emptyRun.stdout, /^unknown /)
  assert.deepEqual(snapshot(empty), emptyBefore)

  // workers.json present, company.json missing: still unknown, still 0.
  const partial = stateHome({ workers: { active: [], queue: [] } })
  t.after(() => rmSync(partial, { recursive: true, force: true }))
  const partialRun = run(partial)
  assert.equal(partialRun.status, 0)
  assert.match(partialRun.stdout, /^unknown company\.json/)
})

test('an invalid argument is one unknown line and exits 0', (t) => {
  const home = stateHome({
    workers: { active: [], queue: [] },
    company: { maxWorkers: 2 },
  })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const before = snapshot(home)
  const result = run(home, ['--bogus'])
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.deepEqual(result.stdout.trim().split('\n'), ['unknown argument: --bogus'])
  assert.deepEqual(snapshot(home), before)
})

test('the guard has no debug output outside its single reporter', () => {
  // The CLI prints only the documented report line; a raw debug print is not it:
  // the CLI writes exactly one line through `report` and nothing else.
  const source = readFileSync(SCRIPT, 'utf8')
  assert.doesNotMatch(source, /console\.log\s*\(/, 'the guard must not print outside its reporter')
})

test('malformed state JSON is unknown, never an exception', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'director-guard-bad-json-'))
  writeFileSync(join(home, 'workers.json'), '{"active": [')
  writeFileSync(join(home, 'company.json'), JSON.stringify({ maxWorkers: 2 }))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const result = run(home)
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout.trim(), 'unknown workers.json invalid')
})

test('loop mode exits promptly on SIGTERM instead of waiting out the interval', async (t) => {
  const home = stateHome({ workers: { active: [], queue: [] }, company: { maxWorkers: 2 } })
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const child = spawn(process.execPath, [SCRIPT, '--home', home, '--interval', '60000'], {
    env: { ...process.env, PATH: '/nonexistent' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      // Already exited.
    }
  })
  // The first check must land before the signal, otherwise this tests nothing.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the guard printed no first check')), 5000)
    child.stdout.once('data', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  const started = Date.now()
  child.kill('SIGTERM')
  const result = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error('the guard did not exit after SIGTERM')), 5000)),
  ])
  const elapsed = Date.now() - started
  assert.equal(result.signal, null, 'a handler that returns cleanly exits by code')
  assert.equal(result.code, 0)
  assert.ok(elapsed < 3000, `shutdown took ${elapsed}ms with a 60s interval`)
})
