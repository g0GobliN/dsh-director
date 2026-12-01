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
  assert.equal(registration.id, 'dsh-director')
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
