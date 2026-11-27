/**
 * Self-improvement ledger.
 *
 * The company proposes changes to itself from evidence (failed tasks, a
 * saturated queue, stalled reviews). Low-risk lessons are applied immediately;
 * anything that changes an agent's behaviour or company policy stays a
 * proposal until the owner or the CEO applies it. Every applied change keeps
 * the previous value so it can be reverted.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const LESSON = 'lesson'
export const AGENT = 'agent'
export const CONFIG = 'config'
export const KINDS = Object.freeze([LESSON, AGENT, CONFIG])

/** Agent fields a self-improvement may touch. */
export const AGENT_PATCH_KEYS = Object.freeze(['soul', 'identity', 'instructions', 'memory', 'toolsNote', 'model'])

/** Company fields a self-improvement may touch, with their own bounds. */
export const CONFIG_PATCH_KEYS = Object.freeze(['maxWorkers', 'taskTimeoutMs', 'staleAfterMs', 'queuePolicy', 'memoryRetentionDays', 'notifications', 'kanban', 'selfImprove'])

/** Policy keys no self-improvement may change, even with a proposal. */
export const PROTECTED_KEYS = Object.freeze(['enforceGlobalSpawn', 'mergePolicy', 'allowDirectPush', 'freeOnly', 'subagentProvider', 'approvals', 'github', 'reviewer', 'sessionIsolation'])

const pick = (object, keys) => {
  const out = {}
  for (const key of keys) if (object[key] !== undefined) out[key] = object[key]
  return out
}

const stable = value => JSON.stringify(value, Object.keys(value ?? {}).sort())

export function createImprover({ home, company, config }) {
  const dir = join(home, 'improvements')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  const fileOf = id => join(dir, `${id}.json`)

  function list() {
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => {
        try {
          return JSON.parse(readFileSync(join(dir, name), 'utf8'))
        } catch {
          return undefined
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  }

  const get = id => {
    const record = list().find(item => item.id === id)
    return record
  }

  const save = record => {
    writeFileSync(fileOf(record.id), JSON.stringify(record, null, 2))
    company.logEvent('improve/' + record.status, { id: record.id, kind: record.kind, title: record.title }, record.actor ?? 'director')
    return record
  }

  function validate(proposal) {
    if (!KINDS.includes(proposal.kind)) throw new Error(`unknown improvement kind "${proposal.kind}"`)
    if (!proposal.title) throw new Error('an improvement needs a title')
    if (proposal.kind === LESSON) {
      if (!proposal.patch?.text) throw new Error('a lesson needs patch.text')
      return
    }
    if (proposal.kind === AGENT) {
      if (!proposal.patch?.agentId) throw new Error('an agent improvement needs patch.agentId')
      const unknown = Object.keys(proposal.patch).filter(key => key !== 'agentId' && !AGENT_PATCH_KEYS.includes(key))
      if (unknown.length) throw new Error(`agent improvements cannot change: ${unknown.join(', ')}`)
      if (!company.getAgent(proposal.patch.agentId)) throw new Error(`unknown agent "${proposal.patch.agentId}"`)
      return
    }
    const patch = proposal.patch?.patch
    if (!patch || typeof patch !== 'object') throw new Error('a config improvement needs patch.patch')
    const blocked = Object.keys(patch).filter(key => PROTECTED_KEYS.includes(key) || !CONFIG_PATCH_KEYS.includes(key))
    if (blocked.length) throw new Error(`config improvements cannot change: ${blocked.join(', ')}; those need the owner`)
    if (patch.maxWorkers !== undefined) {
      const ceiling = config().selfImprove?.maxWorkerCeiling ?? 8
      if (!Number.isInteger(patch.maxWorkers) || patch.maxWorkers < 1 || patch.maxWorkers > ceiling) {
        throw new Error(`maxWorkers must be an integer between 1 and ${ceiling} for a self-improvement`)
      }
    }
  }

  function propose(input, actor = 'ceo') {
    validate(input)
    const key = input.key ?? `${input.kind}:${stable(input.patch)}`
    const open = list().find(item => item.key === key && (item.status === 'proposed' || item.status === 'applied'))
    if (open) return open
    const limit = config().selfImprove?.maxOpen ?? 20
    if (list().filter(item => item.status === 'proposed').length >= limit) {
      throw new Error(`too many open improvements (limit ${limit}); apply or reject some first`)
    }
    return save({
      id: `imp_${randomUUID().slice(0, 8)}`,
      key,
      kind: input.kind,
      title: input.title,
      rationale: input.rationale ?? '',
      evidence: input.evidence ?? {},
      patch: input.patch,
      status: 'proposed',
      createdAt: new Date().toISOString(),
      actor,
    })
  }

  function capture(record) {
    if (record.kind === AGENT) {
      const agent = company.getAgent(record.patch.agentId)
      return pick(agent, Object.keys(record.patch).filter(key => key !== 'agentId'))
    }
    if (record.kind === CONFIG) return pick(company.config, Object.keys(record.patch.patch))
    return {}
  }

  function apply(id, actor = 'owner') {
    const record = get(id)
    if (!record) throw new Error(`unknown improvement "${id}"`)
    if (record.status === 'applied') return record
    if (record.status !== 'proposed') throw new Error(`improvement "${id}" is ${record.status}, not proposed`)
    record.before = capture(record)
    if (record.kind === LESSON) {
      company.appendMemory(record.patch.scope ?? 'company', record.patch.id, record.patch.text, actor)
    } else if (record.kind === AGENT) {
      const { agentId, ...patch } = record.patch
      if (patch.model && config().freeOnly) {
        const provider = patch.model.provider
        const allowed = config().allowedProviders ?? []
        if (provider && allowed.length && !allowed.includes(provider)) {
          throw new Error(`free-only policy rejects provider "${provider}"`)
        }
      }
      company.updateAgent(agentId, patch, actor)
    } else {
      company.updateConfig(record.patch.patch, actor)
    }
    record.status = 'applied'
    record.appliedAt = new Date().toISOString()
    record.actor = actor
    record.after = capture(record)
    return save(record)
  }

  function reject(id, reason = '') {
    const record = get(id)
    if (!record) throw new Error(`unknown improvement "${id}"`)
    if (record.status !== 'proposed') throw new Error(`improvement "${id}" is ${record.status}`)
    record.status = 'rejected'
    record.reason = reason
    record.actor = 'owner'
    return save(record)
  }

  function revert(id, actor = 'owner') {
    const record = get(id)
    if (!record) throw new Error(`unknown improvement "${id}"`)
    if (record.status !== 'applied') throw new Error(`improvement "${id}" is ${record.status}, not applied`)
    if (record.kind === AGENT) company.updateAgent(record.patch.agentId, record.before, actor)
    else if (record.kind === CONFIG) company.updateConfig(record.before, actor)
    else company.appendMemory(record.patch.scope ?? 'company', record.patch.id, `Reverted lesson ${record.id}: ${record.title}`, actor)
    record.status = 'reverted'
    record.revertedAt = new Date().toISOString()
    record.actor = actor
    return save(record)
  }

  /** Evidence-driven review; returns the proposals it created or refreshed. */
  function review(actor = 'ceo') {
    const settings = config().selfImprove ?? {}
    if (settings.enabled === false) return []
    const created = []
    const push = proposal => {
      const record = propose(proposal, actor)
      const settled = record.status === 'proposed' ? autoApply(record) : record
      created.push(settled)
      return settled
    }

    // 1. A failed task teaches the company something; write the lesson down.
    for (const task of company.listTasks({ status: 'FAILED' }).slice(0, 5)) {
      push({
        key: `failed:${task.id}`,
        kind: LESSON,
        title: `Failure lesson from "${task.subject}"`,
        rationale: 'A failed assignment is evidence about the brief, the model or the verification step.',
        evidence: { taskId: task.id, assignee: task.assignee ?? null },
        patch: {
          scope: 'company',
          text: `Task "${task.subject}" failed (${task.blocker ?? 'no blocker recorded'}). Restate the acceptance criteria and the exact verification command in the next assignment, and keep the failed attempt on the board as evidence.`,
        },
      })
    }

    // 2. A saturated queue is the one case where raising the limit is justified.
    const stats = company.stats().company
    if (stats.queued > 0 && stats.availableSlots === 0) {
      const next = Math.min(stats.maxWorkers + 1, settings.maxWorkerCeiling ?? 8)
      if (next > stats.maxWorkers) {
        push({
          key: 'queue-saturation',
          kind: CONFIG,
          title: `Raise the worker limit to ${next}`,
          rationale: `${stats.queued} task(s) are queued with every slot busy.`,
          evidence: { queued: stats.queued, maxWorkers: stats.maxWorkers },
          patch: { patch: { maxWorkers: next } },
        })
      }
    }

    // 3. Reviews that nobody claims stall delivery; record the pattern.
    const staleAfter = settings.reviewStaleMs ?? 86_400_000
    const now = Date.now()
    for (const task of company.listTasks({ status: 'REVIEW_REQUIRED' }).slice(0, 5)) {
      const stamp = Date.parse(task.updatedAt ?? task.createdAt ?? '')
      if (!Number.isFinite(stamp) || now - stamp < staleAfter) continue
      push({
        key: `stale-review:${task.id}`,
        kind: LESSON,
        title: `Review stalled for "${task.subject}"`,
        rationale: 'A report waiting for review is unfinished work, not a finished task.',
        evidence: { taskId: task.id, updatedAt: task.updatedAt ?? null },
        patch: {
          scope: 'company',
          text: `Review "${task.subject}" has waited more than ${Math.round(staleAfter / 3_600_000)}h. The CEO must accept, rework or reject every report in the turn it arrives.`,
        },
      })
    }
    return created
  }

  function autoApply(record) {
    const settings = config().selfImprove ?? {}
    if (record.kind === LESSON && settings.autoApplyLessons !== false) return apply(record.id, 'director')
    const memoryOnly = record.kind === AGENT && Object.keys(record.patch).every(key => key === 'agentId' || key === 'memory')
    if (memoryOnly && settings.autoApplyAgentMemory !== false) return apply(record.id, 'director')
    return record
  }

  return { list, get, propose, apply, reject, revert, review, dir }
}
