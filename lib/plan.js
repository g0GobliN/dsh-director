/**
 * Plan: the ordered stages a card must pass. The card's current plan is the
 * source of truth for what happens next (see docs/adr/0001-plan-driven-director.md
 * and GLOSSARY.md). This module is pure: it defines the stage shape, the default
 * template that reproduces today's behaviour, the validator the executor runs
 * before it executes anything, and the small readers it needs to walk the chain.
 *
 * A plan is `{ stages: [...] }`. A stage is `{ id, role, gate,
 * runsAfterFailure }`, as documented by `STAGE_SHAPE`.
 */

/**
 * Documentation-level constants for the stage schema. `fields` is the exact
 * object shape the executor relies on; `roles` and `gates` are the known sets a
 * plan may name.
 */
export const STAGE_SHAPE = Object.freeze({
  fields: Object.freeze(['id', 'role', 'gate', 'runsAfterFailure']),
  id: 'a stable lowercase slug, unique within the plan',
  role: 'the agent role the executor resolves (one of roles)',
  gate: 'the evidence that must pass before the card leaves the stage (one of gates)',
  runsAfterFailure: 'true only for the repair stage',
  roles: Object.freeze(['coder', 'qa']),
  gates: Object.freeze(['report', 'verdict', 'merge']),
})

/** A stage id: lowercase words joined by single hyphens, never leading digits. */
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/** How an error names the stage it is about; an id when there is one. */
function labelOf(stage, index) {
  const id = stage?.id
  return typeof id === 'string' && id.length > 0 ? `stage '${id}'` : `stage at position ${index}`
}

/**
 * The default template. `implement` produces the work, `verify` checks it,
 * `repair` runs only after a failure, `review` judges the repaired result, and
 * `merge` closes the card once the review passes and the shell has consumed a
 * merge allowance (see lib/release.js).
 */
export function defaultPlan() {
  return {
    stages: [
      { id: 'implement', role: 'coder', gate: 'report', runsAfterFailure: false },
      { id: 'verify', role: 'qa', gate: 'verdict', runsAfterFailure: false },
      { id: 'repair', role: 'coder', gate: 'report', runsAfterFailure: true },
      { id: 'review', role: 'qa', gate: 'verdict', runsAfterFailure: false },
      { id: 'merge', role: 'coder', gate: 'merge' },
    ],
  }
}

/**
 * Validate a plan before the executor runs it. Returns `{ ok: true, plan }` for
 * a valid plan, or `{ ok: false, errors }` with one message per problem. It
 * never throws: a refusal is a value the executor records on the card.
 */
export function validatePlan(plan) {
  const stages = plan?.stages
  if (!Array.isArray(stages) || stages.length === 0) {
    return { ok: false, errors: ['a plan needs at least one stage; none was given'] }
  }

  const errors = []
  const seen = new Map()

  stages.forEach((stage, index) => {
    if (stage === null || typeof stage !== 'object' || Array.isArray(stage)) {
      errors.push(`stage at position ${index} is not an object`)
      return
    }
    const label = labelOf(stage, index)
    const { id, role, gate, runsAfterFailure } = stage

    if (typeof id !== 'string' || !SLUG.test(id)) {
      errors.push(`${label} must have a lowercase slug id`)
    }
    if (typeof id === 'string' && id.length > 0) {
      if (seen.has(id)) {
        errors.push(`${label} appears more than once (positions ${seen.get(id)} and ${index})`)
      } else {
        seen.set(id, index)
      }
    }
    if (!STAGE_SHAPE.roles.includes(role)) {
      errors.push(`${label} has unknown role '${String(role)}' (known roles: ${STAGE_SHAPE.roles.join(', ')})`)
    }
    if (gate === undefined || gate === null || gate === '') {
      errors.push(`${label} has no gate (expected ${STAGE_SHAPE.gates.join(' or ')})`)
    } else if (!STAGE_SHAPE.gates.includes(gate)) {
      errors.push(`${label} has unknown gate '${String(gate)}' (expected ${STAGE_SHAPE.gates.join(' or ')})`)
    }
    if (runsAfterFailure !== undefined && typeof runsAfterFailure !== 'boolean') {
      errors.push(`${label} has a non-boolean runsAfterFailure`)
    }
  })

  const first = stages[0]
  if (first && (first.id === 'repair' || first.runsAfterFailure === true)) {
    errors.push(`${labelOf(first, 0)} is a repair stage and cannot be first; repair runs after a failure`)
  }
  if (!stages.some(stage => stage?.id === 'implement')) {
    errors.push(`a plan needs an implement stage; none was given (stages: ${stages.map(labelOf).join(', ')})`)
  }
  // The merge gate is where a card stops being work and becomes history, so the
  // plan names it exactly once and nothing may follow it.
  const merges = stages.map((stage, index) => ({ stage, index })).filter(item => item.stage?.gate === 'merge')
  if (merges.length > 1) {
    errors.push(`a plan may name one merge stage, found ${merges.length} (${merges.map(item => labelOf(item.stage, item.index)).join(', ')})`)
  }
  if (merges.length === 1 && merges[0].index !== stages.length - 1) {
    errors.push(`${labelOf(merges[0].stage, merges[0].index)} carries the merge gate but is not the last stage; nothing can follow a merge`)
  }
  if (merges.length === 1 && merges[0].index === 0) {
    errors.push(`${labelOf(merges[0].stage, 0)} is a merge stage and cannot be first; a card must be worked before it merges`)
  }

  return errors.length === 0 ? { ok: true, plan } : { ok: false, errors }
}

/** The stages of a plan; an empty list for anything the validator refused. */
export function planStages(plan) {
  return Array.isArray(plan?.stages) ? plan.stages : []
}

/** The stage with this id, or null. */
export function stageFor(plan, id) {
  return planStages(plan).find(stage => stage?.id === id) ?? null
}

/** The stage after this id, or null at the end of the chain (or for an unknown id). */
export function nextStage(plan, id) {
  const stages = planStages(plan)
  const index = stages.findIndex(stage => stage?.id === id)
  return index === -1 ? null : stages[index + 1] ?? null
}
