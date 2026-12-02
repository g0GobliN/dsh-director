import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const board = JSON.parse(readFileSync(new URL('../board/package.json', import.meta.url), 'utf8'))

// The plugin manager refuses a package whose own `engines.dsh` does not admit
// the running release, and since DSH 0.2.1-alpha.3 that value decides alone.
// An exact pin therefore locks the board to the one build it was written
// against; the range has to carry every release of the same minor.
test('the bundled board admits the DSH releases it can run on', () => {
  const range = board.engines?.dsh
  assert.equal(typeof range, 'string', 'the board declares engines.dsh')
  assert.match(range, /^>=\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? <\d+\.\d+\.\d+$/, 'a bounded range, not an exact pin')
  assert.ok(range.startsWith('>=0.2.2-rc.3'), 'the floor stays the release the board was built against')
})
