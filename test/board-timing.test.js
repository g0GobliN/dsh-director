/**
 * The board shows the clock it keeps: an in-progress card carries the
 * heartbeat dot and the running time, and the card form lists started,
 * last heartbeat and finished. These assertions pin the rendering contract
 * to the fields the store already writes (startedAt, lastHeartbeatAt,
 * finishedAt), so the panel cannot silently drop them again.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const bundle = readFileSync(new URL('../board/lib/client.js', import.meta.url), 'utf8')

test('an in-progress card renders the heartbeat dot and its running time', () => {
  assert.ok(bundle.includes('"kanban-card-timing"'), 'the card carries the timing badge class')
  assert.ok(bundle.includes('"kanban-heartbeat-dot"'), 'the card carries the heartbeat dot')
  assert.ok(bundle.includes('"data-so-elapsed":!0,"data-so-started":e.startedAt'), 'the badge starts from the card clock')
  assert.ok(bundle.includes('"data-so-dot":!0,"data-so-beat":e.lastHeartbeatAt||""'), 'the dot reads the last heartbeat')
  assert.ok(bundle.includes('(e.startedAt&&!a)'), 'only a card that is running shows the clock')
})

test('the card form lists started, heartbeat and finished', () => {
  assert.ok(bundle.includes('"kanban-timing"'), 'the form renders the timing block')
  assert.ok(bundle.includes('v("fieldTiming")'), 'the block has a label')
  assert.ok(bundle.includes('v("fieldStarted")'), 'started time is shown')
  assert.ok(bundle.includes('v("fieldHeartbeat")'), 'last heartbeat is shown')
  assert.ok(bundle.includes('v("fieldFinished")'), 'finished time is shown')
  assert.ok(bundle.includes('v("fieldClaimedBy")'), 'the claim holder is shown when present')
})

test('both locales define the timing labels', () => {
  for (const key of ['fieldTiming', 'fieldStarted', 'fieldHeartbeat', 'fieldFinished', 'fieldNoHeartbeat', 'fieldClaimedBy']) {
    const hits = bundle.split(`${key}:`).length - 1
    assert.equal(hits, 2, `${key} must exist in the English and the Chinese table`)
  }
})

test('the live clock ticks slowly and forgets detached nodes', () => {
  const tick = Number(bundle.match(/SO_TICK_MS = (\d+)/)?.[1])
  assert.ok(Number.isFinite(tick), 'the ticker has an interval')
  assert.ok(tick >= 5000, 'a heartbeat clock must not re-render faster than five seconds')
  assert.ok(bundle.includes('if (!node.isConnected) { SO_LIVE.delete(node); return; }'), 'a removed card stops being repainted')
  assert.ok(bundle.includes('function soBeatState(beat, now)'), 'the heartbeat age maps to a fixed set of states')
  assert.ok(bundle.includes('age < 120000') && bundle.includes('age < 600000'), 'fresh, late and stale heartbeats are distinguishable')
})

test('the dock exposes heartbeats as their own tab, not only on the card', () => {
  const source = readFileSync(new URL('../board/lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /function HB\(\{workspaceId:e,api:t\}\)/, 'a dedicated heartbeat view exists')
  assert.match(source, /aria-pressed":l==="heartbeat"/, 'the dock tab switches on the heartbeat mode')
  assert.match(source, /className:"kanban-heartbeat-feed"/, 'the view renders its own feed container')
  assert.match(source, /slice\(-20\)/, 'the feed shows the most recent 20 activities')
})
