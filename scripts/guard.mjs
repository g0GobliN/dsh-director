#!/usr/bin/env node
/**
 * Opt-in, read-only capacity guard for Director state.
 *
 * The worker cap is enforced in-process by `lib/core.js` (`acquire`). That
 * check cannot see a second process, a restart storm or a stale `workers.json`,
 * so this script reads the same on-disk evidence and reports it. It never
 * writes state, never starts or stops a worker and never chooses a task: it
 * only prints one line and, when over capacity, exits 2.
 *
 * Usage:
 *   node scripts/guard.mjs [--home <dir>] [--once | --interval <ms>]
 *
 * Default home is `~/.dsh/director`; default mode is one check, and
 * `--interval` keeps checking (default 5000 ms).
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_HOME = join(homedir(), '.dsh', 'director')
const DEFAULT_INTERVAL = 5000

/**
 * Pure decision function shared by the CLI and the tests.
 *
 * `over` is an optional caller-supplied excess (for a caller that already
 * counted it); when absent, the excess is `running - max`. At exactly the cap
 * the answer is still `ok`: the cap is a ceiling, not a warning threshold.
 */
export function decide({ running = 0, max = 0, queued = 0, over = 0, error } = {}) {
  if (error) return { level: 'unknown', message: `unknown ${error}` }
  const active = Number(running)
  const limit = Number(max)
  const pending = Number(queued)
  if (!Number.isFinite(active) || active < 0 || !Number.isInteger(limit) || limit < 1) {
    return { level: 'unknown', message: `unknown invalid state: running=${String(running)} max=${String(max)}` }
  }
  const excess = Number.isFinite(over) && over > 0 ? Math.floor(over) : Math.max(0, active - limit)
  if (excess > 0) return { level: 'critical', message: `WARN over-cap running=${active} max=${limit}` }
  return { level: 'ok', message: `ok running=${active} max=${limit} queued=${Number.isFinite(pending) ? pending : 0}` }
}

function readJson(path, label) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { error: `${label} missing or unreadable` }
  }
  try {
    const value = JSON.parse(text)
    // The state files are objects; an array or scalar parsed without throwing
    // is still not a state file, so it is an `unknown` reason, not a value.
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { error: `${label} invalid` }
    }
    return { value }
  } catch {
    return { error: `${label} invalid` }
  }
}

/**
 * Read the state home without modifying it. A missing or malformed file is an
 * `unknown` reason, never an exception and never an inferred number.
 */
export function readState(home = DEFAULT_HOME) {
  const workers = readJson(join(home, 'workers.json'), 'workers.json')
  if (workers.error) return { error: workers.error }
  const company = readJson(join(home, 'company.json'), 'company.json')
  if (company.error) return { error: company.error }
  const active = Array.isArray(workers.value?.active) ? workers.value.active : null
  if (!active) return { error: 'workers.json invalid' }
  const max = company.value?.maxWorkers
  if (!Number.isInteger(max) || max < 1) return { error: 'company.json invalid' }
  const running = active.filter(worker => worker?.status === undefined || worker.status === 'running').length
  const queued = Array.isArray(workers.value?.queue) ? workers.value.queue.length : 0
  return { running, max, queued }
}

function parseArgs(argv) {
  const options = { home: DEFAULT_HOME, interval: DEFAULT_INTERVAL, loop: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--once') {
      options.loop = false
    } else if (arg === '--interval' || arg.startsWith('--interval=')) {
      const raw = arg === '--interval' ? argv[++index] : arg.slice('--interval='.length)
      const interval = Number(raw)
      if (!Number.isInteger(interval) || interval <= 0) return { error: 'unknown invalid --interval' }
      options.interval = interval
      options.loop = true
    } else if (arg === '--home' || arg.startsWith('--home=')) {
      const home = arg === '--home' ? argv[++index] : arg.slice('--home='.length)
      if (typeof home !== 'string' || home.length === 0) return { error: 'unknown invalid --home' }
      options.home = home
    } else {
      return { error: `unknown argument: ${arg}` }
    }
  }
  return options
}

/** Best effort only: a desktop without notify-send simply stays silent. */
function notify(message) {
  try {
    spawnSync('notify-send', ['Director capacity guard', message], { stdio: 'ignore', timeout: 2000 })
  } catch {
    // Nothing to do: the guard must not fail because a notifier is missing.
  }
}

function check(options) {
  const decision = decide(readState(options.home))
  if (decision.level === 'critical') notify(decision.message)
  return decision
}

/** Emit the one documented line and turn the decision into the exit code. */
function report(decision) {
  process.stdout.write(`${decision.message}\n`)
  return decision.level === 'critical' ? 2 : 0
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  // Every outcome, including a bad argument, leaves through the one reporter.
  if (options.error) return report({ level: 'unknown', message: options.error })
  if (!options.loop) return report(check(options))
  let stopped = false
  let cancelWait = null
  const stop = () => {
    stopped = true
    // Wake the pending interval immediately instead of waiting it out.
    cancelWait?.()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    while (!stopped) {
      report(check(options))
      if (stopped) break
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          cancelWait = null
          resolve()
        }, options.interval)
        cancelWait = () => {
          clearTimeout(timer)
          cancelWait = null
          resolve()
        }
      })
    }
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
  return 0
}

const invokedAsScript = typeof process.argv[1] === 'string' && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedAsScript) process.exitCode = await main()
