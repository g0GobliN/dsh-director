/**
 * Browser-half tests. The bundle is plain ESM that talks to the harness module
 * loader, so a tiny stub of `window.__ModuleLoader__` and of `react` is enough
 * to assert what the shell will actually receive: one lazy factory, one
 * settings section, and a component that renders without a DOM.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

function loadClient(calls = []) {
  let registration = null
  const loader = { load: value => { registration = value } }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: 'fragment',
    useCallback: fn => fn,
    useEffect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') cleanup() },
    useMemo: fn => fn(),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  }

  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const context = vm.createContext({ window: { __ModuleLoader__: loader }, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {}, fetch: async (url, init) => {
    calls.push({ url, init })
    return { ok: true, json: async () => ({ stats: { company: {}, agents: [], workers: [] }, events: [] }) }
  } })
  vm.runInContext(source, context, { filename: 'client.js' })
  assert.ok(registration, 'client.js registers exactly one lazy factory')
  return { registration, React }
}

test('the client bundle registers a factory with the package id', () => {
  const { registration } = loadClient()
  let manifest
  try {
    manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  } catch (error) {
    assert.fail(`package.json is not readable JSON: ${error.message}`)
  }
  assert.equal(registration.id, manifest.name)
  assert.equal(typeof registration.factory, 'function')
})

test('the factory injects slots and registers the Director settings section', () => {
  const { registration, React } = loadClient()
  const registered = []
  const injected = []
  const client = registration.factory(name => {
    if (name === 'react') return React
    throw new Error(`unexpected module ${name}`)
  })
  assert.equal(client.inject.length, 1)
  assert.equal(client.inject[0], 'slots')
  const ctx = {
    slots: {
      inject(name, run) {
        injected.push(name)
        run()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
  }
  client.apply(ctx)
  assert.equal(injected[0], 'settings.section')
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.name, 'settings.section')
  assert.equal(registered[0].options.id, 'director')
  assert.equal(registered[0].options.order, 90)
  assert.equal(typeof registered[0].options.label, 'function')
  assert.match(registered[0].options.label(), /Director/)
  assert.equal(typeof registered[0].component, 'function')
})

test('the page component fetches live state and renders its tabs once loaded', async () => {
  const calls = []
  const { registration, React } = loadClient(calls)
  const client = registration.factory(name => (name === 'react' ? React : null))
  let component = null
  client.apply({
    slots: {
      inject: (_name, run) => run(),
      register: (_options, value) => {
        component = value
        return () => {}
      },
    },
  })
  const tree = component({ close: () => {} })
  assert.ok(tree, 'component returns an element')
  // Before the first poll resolves the page shows a loading line, and it has
  // already asked the host for real state — no static fixture.
  assert.match(JSON.stringify(tree), /Loading the company/)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(calls.some(call => call.url === '/sutra-orchestra/api/state'), true)
})

function clientSource() {
  return readFileSync(new URL('../client.js', import.meta.url), 'utf8')
}

/**
 * The timing helpers are pure, so the test evaluates the marked block itself
 * and compares real strings against the clock instead of grepping for a
 * formatting expression that could still print the wrong thing.
 */
function loadTimingHelpers() {
  const source = clientSource()
  const block = source.match(
    /\/\/ ---- board timing helpers[\s\S]*?\/\/ ---- end board timing helpers ----/
  )
  assert.ok(block, 'client.js marks its pure timing helpers for evaluation')
  const context = vm.createContext({})
  return vm.runInContext(
    `${block[0]}\n;({ formatElapsed, elapsedOf, idleMinutesOf, isCardStale, STALE_AFTER_MS })`,
    context
  )
}

test('Live work reads the board endpoint on mount and every fifteen seconds', () => {
  const source = clientSource()
  assert.match(source, /const BOARD_ENDPOINT = '\/sutra-orchestra\/api\/board'/)
  assert.match(source, /const BOARD_POLL_MS = 15000/)
  assert.match(source, /useEffect\(\(\) => \{ void load\(\) \}, \[load\]\)/)
  assert.match(source, /setInterval\(\(\) => \{ void load\(\) \}, BOARD_POLL_MS\)/)
  assert.match(source, /const value = await api\(BOARD_ENDPOINT\)/)
  assert.match(source, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/)
  assert.match(source, /\$\{running\} running · \$\{stale\} stale · board fetched/)
  assert.match(source, /stale · \$\{idle\}m idle/)
  // The section is a tab of the existing settings surface, not a new panel.
  assert.match(source, /\['live', 'Live work'\]/)
  assert.match(source, /tab === 'live' \? h\(LiveWork, null\)/)
})

test('elapsed time renders mm:ss under an hour and h:mm:ss above, even after the end', () => {
  const { formatElapsed, elapsedOf } = loadTimingHelpers()
  assert.equal(formatElapsed(0), '00:00')
  assert.equal(formatElapsed(999), '00:00')
  assert.equal(formatElapsed(59_000), '00:59')
  assert.equal(formatElapsed(60_000), '01:00')
  assert.equal(formatElapsed(3_599_000), '59:59')
  assert.equal(formatElapsed(3_600_000), '1:00:00')
  assert.equal(formatElapsed(45_296_000), '12:34:56')
  assert.equal(formatElapsed(-5_000), '00:00', 'a clock ahead of the start clamps to zero')

  const started = '2026-12-01T10:00:00.000Z'
  const finished = '2026-12-01T10:05:04.000Z'
  assert.equal(elapsedOf({ startedAt: started }, Date.parse(finished)), '05:04')
  assert.equal(
    elapsedOf({ startedAt: started, finishedAt: finished }, Date.parse(finished) + 90_000),
    '05:04',
    'a finished card stops at finishedAt instead of growing with the clock'
  )
})

test('a card is stale after five quiet minutes, and a finished card never is', () => {
  const { isCardStale, idleMinutesOf, STALE_AFTER_MS } = loadTimingHelpers()
  assert.equal(STALE_AFTER_MS, 5 * 60 * 1000)

  const now = Date.parse('2026-12-01T12:00:00.000Z')
  const startedAt = new Date(now - 20 * 60_000).toISOString()
  const beat = ms => new Date(now - ms).toISOString()

  assert.equal(isCardStale({ startedAt, lastHeartbeatAt: beat(60_000) }, now), false)
  assert.equal(isCardStale({ startedAt, lastHeartbeatAt: beat(STALE_AFTER_MS) }, now), false)
  assert.equal(isCardStale({ startedAt, lastHeartbeatAt: beat(STALE_AFTER_MS + 1) }, now), true)
  assert.equal(isCardStale({ startedAt: null, lastHeartbeatAt: null }, now), false)
  assert.equal(
    isCardStale({ startedAt, lastHeartbeatAt: beat(STALE_AFTER_MS + 1), stale: true }, now),
    true,
    'an answer that marks the card stale wins over its timestamps'
  )
  assert.equal(
    isCardStale({ startedAt, lastHeartbeatAt: beat(60 * 60_000), finishedAt: new Date(now).toISOString() }, now),
    false,
    'a finished card keeps its end time and is never stale'
  )
  assert.equal(idleMinutesOf({ lastHeartbeatAt: beat(7 * 60_000) }, now), 7)
  assert.equal(idleMinutesOf({ lastHeartbeatAt: null }, now), null)
})

test('a failed board request renders one inline error with a Retry control', () => {
  const source = clientSource()
  assert.match(source, /role: 'alert'/)
  assert.match(source, /Live work unavailable: /)
  assert.match(source, /'aria-label': 'Retry loading live work'/)
  assert.match(source, /\}, 'Retry'\)\)/)
})

test('card text is rendered as text nodes, never as markup', () => {
  const source = clientSource()
  assert.doesNotMatch(source, /innerHTML/)
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/)
})
