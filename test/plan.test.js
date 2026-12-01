import test from 'node:test'
import assert from 'node:assert/strict'
import {
  STAGE_SHAPE,
  defaultPlan,
  nextStage,
  planStages,
  stageFor,
  validatePlan,
} from '../lib/plan.js'

const idsOf = plan => plan.stages.map(stage => stage.id)
const stage = (overrides = {}) => ({ id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, ...overrides })

test('the default plan validates and round-trips unchanged', () => {
  const plan = defaultPlan()
  const result = validatePlan(plan)
  assert.equal(result.ok, true)
  assert.equal(result.plan, plan)
  assert.deepEqual(result.plan, plan)
})

test('the default plan is implement, verify, repair, review and merge in that order', () => {
  assert.deepEqual(idsOf(defaultPlan()), ['implement', 'verify', 'repair', 'review', 'merge'])
})

test('the default plan carries the stage shape and today\'s gates', () => {
  const [implement, verify, repair, review, merge] = defaultPlan().stages
  // No stage declares a command by default: the caller passes the commands it
  // wants (company.config.flow.verify), and a card that measures says so (#34).
  assert.deepEqual(implement, { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false })
  assert.deepEqual(verify, { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] })
  assert.deepEqual(repair, { id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true })
  assert.deepEqual(review, { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false, verify: [] })
  assert.deepEqual(merge, { id: 'merge', role: 'coder', gate: 'merge' })
})

test('the default plan takes the verify commands the company configures', () => {
  const [implement, , repair] = defaultPlan(['npm test', ' npm run check ', '']).stages
  assert.deepEqual(implement.verify, ['npm test', 'npm run check'])
  assert.deepEqual(repair.verify, ['npm test', 'npm run check'])
})

test('STAGE_SHAPE documents the fields, roles and gates', () => {
  assert.deepEqual(STAGE_SHAPE.fields, ['id', 'role', 'gate', 'runsAfterFailure', 'verify'])
  assert.deepEqual(STAGE_SHAPE.roles, ['coder', 'qa'])
  assert.deepEqual(STAGE_SHAPE.gates, ['report', 'verdict', 'merge'])
  assert.ok(Object.isFrozen(STAGE_SHAPE))
})

test('the merge gate belongs to the last stage and only there', () => {
  const early = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'merge', role: 'coder', gate: 'merge' },
      { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false },
    ],
  }
  const refused = validatePlan(early)
  assert.equal(refused.ok, false)
  assert.match(refused.errors.join('\n'), /carries the merge gate but is not the last stage/)

  const twice = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'merge', role: 'coder', gate: 'merge' },
      { id: 'land', role: 'coder', gate: 'merge' },
    ],
  }
  assert.match(validatePlan(twice).errors.join('\n'), /may name one merge stage, found 2/)
})

test('a custom plan that keeps the implement stage validates', () => {
  const plan = {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false },
      { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false },
    ],
  }
  const result = validatePlan(plan)
  assert.equal(result.ok, true)
  assert.equal(result.plan, plan)
})

const refusals = [
  {
    name: 'an empty stage list',
    plan: { stages: [] },
    pattern: /at least one stage/,
  },
  {
    name: 'a duplicate stage id',
    plan: { stages: [stage({ id: 'implement', role: 'coder', gate: 'report' }), stage({ id: 'implement', role: 'coder', gate: 'report' })] },
    pattern: /appears more than once/,
    names: ['implement'],
  },
  {
    name: 'an id that is not a lowercase slug',
    plan: { stages: [stage({ id: 'Verify' })] },
    pattern: /lowercase slug/,
    names: ['Verify'],
  },
  {
    name: 'an unknown role',
    plan: { stages: [stage({ role: 'tester' })] },
    pattern: /unknown role 'tester'/,
    names: ['verify'],
  },
  {
    name: 'a missing gate',
    plan: { stages: [stage({ gate: undefined })] },
    pattern: /no gate/,
    names: ['verify'],
  },
  {
    name: 'an unknown gate',
    plan: { stages: [stage({ gate: 'test-suite' })] },
    pattern: /unknown gate 'test-suite'/,
    names: ['verify'],
  },
  {
    name: 'a repair stage that is first',
    plan: { stages: [stage({ id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true }), stage({})] },
    pattern: /cannot be first/,
    names: ['repair'],
  },
  {
    name: 'a plan without an implement stage',
    plan: { stages: [stage({ id: 'verify' }), stage({ id: 'review' })] },
    pattern: /implement stage/,
    names: ['verify'],
  },
]

for (const { name, plan, pattern, names = [] } of refusals) {
  test(`validation refuses ${name}`, () => {
    const result = validatePlan(plan)
    assert.equal(result.ok, false)
    assert.ok(result.errors.length > 0, 'a refusal needs at least one error')
    const message = result.errors.find(error => pattern.test(error))
    assert.ok(message, `no error matched ${pattern}: ${result.errors.join(' | ')}`)
    for (const stageId of names) {
      assert.ok(message.includes(stageId), `"${message}" does not name the stage '${stageId}'`)
    }
  })
}

test('validation never throws on bad input; it returns errors the executor can record', () => {
  const bad = [null, undefined, 42, 'plan', {}, { stages: null }, { stages: 'implement' }, { stages: [null] }, { stages: [42] }]
  for (const plan of bad) {
    let result
    assert.doesNotThrow(() => {
      result = validatePlan(plan)
    })
    assert.equal(result.ok, false)
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0)
  }
})

test('nextStage walks the default chain and returns null at the end', () => {
  const plan = defaultPlan()
  const chain = []
  let current = 'implement'
  while (current !== null) {
    chain.push(current)
    current = nextStage(plan, current)?.id ?? null
  }
  assert.deepEqual(chain, ['implement', 'verify', 'repair', 'review', 'merge'])
  assert.equal(nextStage(plan, 'merge'), null)
})

test('nextStage returns null for an unknown id, and the readers tolerate a refused plan', () => {
  const plan = defaultPlan()
  assert.equal(nextStage(plan, 'missing'), null)
  assert.deepEqual(planStages(null), [])
  assert.equal(stageFor(null, 'implement'), null)
  assert.equal(nextStage({ stages: [] }, 'implement'), null)
  assert.equal(stageFor(plan, 'repair')?.gate, 'report')
  assert.equal(stageFor(plan, 'missing'), null)
})

test('only a report stage may declare commands to measure', () => {
  for (const gate of ['verdict', 'merge']) {
    const plan = {
      stages: [
        { id: 'implement', role: 'coder', gate: 'report', verify: ['npm test'] },
        { id: 'judge', role: 'qa', gate, verify: ['npm test'] },
      ],
    }
    const result = validatePlan(plan)
    assert.equal(result.ok, false)
    assert.match(result.errors.join('\n'), new RegExp(`stage 'judge' declares verify commands, but only a report stage can be measured`))
  }
})

test('a verify command may not chain a second one', () => {
  for (const command of ['npm test; rm -rf .', 'npm test && echo ok', '`whoami`', '$(whoami)']) {
    const result = validatePlan({ stages: [{ id: 'implement', role: 'coder', gate: 'report', verify: [command] }] })
    assert.equal(result.ok, false, command)
    assert.match(result.errors.join('\n'), /would chain a second command/)
  }
})

test('a verify command may not span lines or redirect output', () => {
  for (const command of ['npm test\nrm -rf .', 'npm test\r\necho x', 'npm test; rm -rf .', 'npm test && rm -rf .', 'npm test | tee out', 'npm test $(rm -rf .)', 'npm test `whoami`']) {
    const result = validatePlan({ stages: [{ id: 'implement', role: 'coder', gate: 'report', verify: [command] }] })
    assert.equal(result.ok, false, JSON.stringify(command))
  }
})

test('a backslash-escaped separator is refused too', () => {
  const result = validatePlan({ stages: [{ id: 'implement', role: 'coder', gate: 'report', verify: ['npm test\\; rm -rf .'] }] })
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /would chain a second command/)
})
