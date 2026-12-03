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

test('the card form leaves the clock to the card badge and the heartbeat tab', () => {
  assert.ok(!bundle.includes('v("fieldTiming")'), 'the drawer no longer repeats the timing block')
  assert.ok(!bundle.includes('"kanban-timing"'), 'the drawer has no second timing layout')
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

test('each card drawer has its own heartbeat tab beside its activity', () => {
  const source = readFileSync(new URL('../board/lib/client.js', import.meta.url), 'utf8')
  assert.match(source, /aria-pressed":soTab==="heartbeat"/, 'the drawer tab switches on the heartbeat mode')
  assert.match(source, /soTab==="activity"\?\(0,le\.jsx\)\("div",\{className:"kanban-activity-scroll"/, 'the same box renders activity first')
  assert.match(source, /function\(te\)\{return te\.type==="heartbeat"\}/, 'the heartbeat tab selects only heartbeat events')
  assert.match(source, /\.slice\(-20\)\.reverse\(\)/, 'it shows the most recent 20, newest first')
  assert.match(source, /"kanban-heartbeat-list"/, 'the events render as a list, not as a bare label')
  assert.doesNotMatch(source, /function HB\(\{workspaceId/, 'heartbeats are not a board-wide dock tab')
})

test('the board collapses to a rail and remembers the choice', () => {
  assert.ok(bundle.includes('is-collapsed'), 'the collapsed board carries a class, not a second layout')
  assert.ok(bundle.includes('.kanban-board.is-collapsed .kanban-column'), 'the class actually narrows the columns')
  assert.ok(bundle.includes('sutra-orchestra.board.collapsed'), 'the rail choice has one storage key')
  assert.match(bundle, /localStorage\.setItem\("sutra-orchestra\.board\.collapsed"/, 'toggling writes the choice')
  assert.match(bundle, /localStorage\.getItem\("sutra-orchestra\.board\.collapsed"\)==="1"/, 'mounting restores the choice')
  assert.ok(bundle.includes('"aria-label":Zc?"Expand board":"Collapse board"'), 'one button names both states')
  assert.ok(bundle.includes('"aria-pressed":Zc'), 'the toggle reports whether the rail is on')
})

test('the list dialog keeps finished cards for the chosen window', () => {
  assert.ok(bundle.includes('"Keep finished cards"'), 'the select has a label')
  assert.ok(bundle.includes('24h keeps the board lean.'), 'one muted line says what the window means')
  assert.ok(bundle.includes('[24,48,72,96]'), 'the four windows are offered once')
  assert.match(bundle, /retentionHours:o\.retentionHours/, 'the select reads the board payload field')
  assert.match(bundle, /U\("setRetention",\{hours:N\}\)/, 'it dispatches the existing board action by name')
})
