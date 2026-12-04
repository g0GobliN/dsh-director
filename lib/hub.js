/**
 * Workspace hub: one Company per workspace, one global agents directory.
 *
 * Execution state (tasks, workers, claims, sessions, memory, events, config)
 * lives under `<root>/workspaces/<workspaceId>/`. Specialist definitions stay
 * at `<root>/agents` so a new workspace never grows its own roster copy.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { Company, DEFAULT_CONFIG, resolveHome } from './core.js'
import {
  canonicalRoot,
  repositoryRootOf,
  resolveWorkspace,
  WORKSPACE_IDENTITY_ERROR,
  WorkspaceIdentityError,
} from './workspace.js'

const MIGRATION_VERSION = 1

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function writeJsonFile(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
}

function copyTree(from, to) {
  if (!existsSync(from)) return
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) copyTree(source, target)
    else if (entry.isFile()) copyFileSync(source, target)
  }
}

function listJson(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.json'))
}

/** The subset of the legacy root config a new workspace may inherit. */
function seedKeys(value) {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(DEFAULT_CONFIG, key)))
}

export class WorkspaceHub {
  constructor({ root = resolveHome(), defaults = {}, registry = null, now = () => new Date() } = {}) {
    this.root = canonicalRoot(root)
    this.globalRoot = this.root
    this.defaults = { ...(defaults ?? {}) }
    this.registry = registry
    this.now = now
    this.companies = new Map()
    this.globalCompany = null
  }

  homeOf(id) {
    return join(this.root, 'workspaces', id)
  }

  /** Cached, initialized Company for one resolved workspace. */
  get(workspace) {
    const id = workspace?.workspaceId ?? workspace?.id
    if (typeof id !== 'string' || id.length === 0) {
      throw new WorkspaceIdentityError('a workspace is required to open a company store', { workspace })
    }
    const cached = this.companies.get(id)
    if (cached) return cached
    const home = this.homeOf(id)
    const company = new Company({
      home,
      agentsHome: join(this.root, 'agents'),
      workspace: {
        id,
        root: workspace.workspaceRoot ?? workspace.root ?? home,
        repositoryRoot: workspace.repositoryRoot ?? repositoryRootOf(workspace.workspaceRoot ?? workspace.root ?? home),
      },
      now: this.now,
    })
    mkdirSync(home, { recursive: true })
    writeJsonFile(join(home, 'workspace.json'), {
      id,
      root: company.workspace.root,
      repositoryRoot: company.workspace.repositoryRoot,
    })
    company.init()
    const seed = { ...seedKeys(readJsonFile(join(this.root, 'company.json'))), ...this.defaults }
    if (Object.keys(seed).length > 0) {
      try {
        company.updateConfig(seed, 'plugin')
      } catch {
        // A stale pinned value must not stop a workspace from opening; the
        // persisted per-workspace config stays authoritative.
      }
    }
    this.companies.set(id, company)
    return company
  }

  /** Resolve a workspace from a live agent's cwd, or from a known session. */
  resolve({ cwd = null, sessionId = null } = {}) {
    if ((cwd === null || cwd === undefined) && sessionId) {
      const known = this.findBySession(sessionId)
      if (known) return known
    }
    return resolveWorkspace({ registry: this.registry, cwd, sessionId })
  }

  findBySession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    const check = company => existsSync(join(company.dir.sessions, `${sessionId}.json`))
    for (const company of this.companies.values()) {
      if (check(company)) {
        return {
          workspaceId: company.workspace.id,
          workspaceRoot: company.workspace.root,
          repositoryRoot: company.workspace.repositoryRoot,
          source: 'session',
        }
      }
    }
    const base = join(this.root, 'workspaces')
    if (!existsSync(base)) return null
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'quarantine') continue
      if (!existsSync(join(base, entry.name, 'sessions', `${sessionId}.json`))) continue
      const meta = readJsonFile(join(base, entry.name, 'workspace.json')) ?? {}
      const workspace = {
        workspaceId: entry.name,
        workspaceRoot: meta.root ?? entry.name,
        repositoryRoot: meta.repositoryRoot ?? meta.root ?? entry.name,
        source: 'session',
      }
      this.get(workspace)
      return workspace
    }
    return null
  }

  /** Every workspace known on disk; loads each store once. */
  list() {
    const base = join(this.root, 'workspaces')
    if (existsSync(base)) {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === 'quarantine' || this.companies.has(entry.name)) continue
        const meta = readJsonFile(join(base, entry.name, 'workspace.json')) ?? {}
        this.get({
          workspaceId: entry.name,
          workspaceRoot: meta.root ?? join(base, entry.name),
          repositoryRoot: meta.repositoryRoot ?? meta.root ?? join(base, entry.name),
        })
      }
    }
    return [...this.companies.values()]
  }

  each(fn) {
    return this.list().map(fn)
  }

  /** Global agent roster store. Never carries tasks or workers. */
  global() {
    if (this.globalCompany) return this.globalCompany
    this.globalCompany = new Company({
      home: join(this.root, '.global'),
      agentsHome: join(this.root, 'agents'),
      now: this.now,
    })
    this.globalCompany.init()
    return this.globalCompany
  }

  logEvent(type, data = {}, actor = 'plugin') {
    mkdirSync(this.root, { recursive: true })
    const line = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2, 10)}`, type, at: this.now().toISOString(), actor, data })
    try {
      writeFileSync(join(this.root, 'events.jsonl'), `${line}\n`, { encoding: 'utf8', flag: 'a' })
    } catch {
      // An event log that cannot be written must not stop plugin start.
    }
  }

  migrate(options = {}) {
    return migrateLegacyStore(this, options)
  }
}

/**
 * Facade used by the ~200 existing `company.*` call sites.
 *
 * Inside `storage.run(workspace, fn)` every property is the workspace's own
 * Company. Outside a workspace, only agent access is allowed (the roster is
 * global, and plugin init needs it); every scoped access throws instead of
 * silently reading the legacy global store.
 */
const AGENT_METHODS = new Set([
  'getAgent',
  'listAgents',
  'createAgent',
  'updateAgent',
  'cloneAgent',
  'deleteAgent',
  'setAgentEnabled',
  'requireAgent',
  'saveAgents',
])

export function createCompanyFacade({ hub, storage }) {
  const active = () => storage.getStore()?.company ?? null
  return new Proxy({}, {
    get(_target, property) {
      const company = active()
      if (company) {
        const value = company[property]
        return typeof value === 'function' ? value.bind(company) : value
      }
      if (AGENT_METHODS.has(property)) {
        const global = hub.global()
        const value = global[property]
        return typeof value === 'function' ? value.bind(global) : value
      }
      throw new WorkspaceIdentityError(
        `"company.${String(property)}" needs a workspace context; no workspace is active for this call (code ${WORKSPACE_IDENTITY_ERROR})`,
        { property: String(property) },
      )
    },
    set(_target, property, value) {
      const company = active()
      if (!company) {
        throw new WorkspaceIdentityError(
          `"company.${String(property)}" cannot be written without a workspace context`,
          { property: String(property) },
        )
      }
      company[property] = value
      return true
    },
    has(_target, property) {
      const company = active()
      if (company) return property in company
      return AGENT_METHODS.has(property)
    },
  })
}

/**
 * One-time, idempotent, resumable partition of the legacy root store.
 *
 * Every record is filed by `task.sessionId` → `sessions/<id>.json` cwd →
 * workspace. Nothing is guessed: a record with no resolvable workspace is
 * copied to `workspaces/quarantine/` and listed in REPORT.md. A snapshot is
 * taken first, the journal is written after each record, and originals are
 * removed only after their destination exists.
 */
export function migrateLegacyStore(hub, { snapshot = true } = {}) {
  const root = hub.root
  const journalPath = join(root, 'migration.json')
  const journal = readJsonFile(journalPath) ?? {
    version: MIGRATION_VERSION,
    startedAt: hub.now().toISOString(),
    completedAt: null,
    snapshot: null,
    moved: {},
    quarantined: [],
  }
  if (journal.completedAt) {
    return { alreadyComplete: true, migrated: Object.keys(journal.moved).length, quarantined: journal.quarantined.length, journal }
  }
  mkdirSync(root, { recursive: true })
  if (snapshot && !journal.snapshot) {
    const stamp = hub.now().toISOString().replace(/[:.]/g, '-')
    const target = join(root, 'backups', `legacy-${stamp}`)
    copyTree(join(root, 'tasks'), join(target, 'tasks'))
    copyTree(join(root, 'claims'), join(target, 'claims'))
    copyTree(join(root, 'sessions'), join(target, 'sessions'))
    if (existsSync(join(root, 'workers.json'))) copyFileSync(join(root, 'workers.json'), join(target, 'workers.json'))
    if (existsSync(join(root, 'company.json'))) copyFileSync(join(root, 'company.json'), join(target, 'company.json'))
    journal.snapshot = target
    writeJsonFile(journalPath, journal)
  }

  const save = () => writeJsonFile(journalPath, journal)
  const quarantineDir = join(root, 'workspaces', 'quarantine')
  const reports = []
  const quarantine = (kind, file, reason) => {
    const target = join(quarantineDir, kind)
    mkdirSync(target, { recursive: true })
    const destination = join(target, file)
    if (!existsSync(destination)) copyFileSync(join(root, kind === 'workers' ? 'workers.json' : kind, file), destination)
    journal.quarantined.push({ kind, file, reason })
    reports.push(`- ${kind}/${file} — ${reason}`)
    save()
  }

  // sessionId → cwd, from both the session records and the legacy tasks.
  const cwdBySession = new Map()
  for (const file of listJson(join(root, 'sessions'))) {
    const record = readJsonFile(join(root, 'sessions', file))
    if (record?.sessionId && typeof record.cwd === 'string') cwdBySession.set(record.sessionId, record.cwd)
  }

  const workspaceFor = task => {
    if (task?.workspaceId && task?.workspaceRoot) {
      return { workspaceId: task.workspaceId, workspaceRoot: task.workspaceRoot, repositoryRoot: task.repositoryRoot ?? repositoryRootOf(task.workspaceRoot) }
    }
    const sessionId = typeof task?.sessionId === 'string' ? task.sessionId : null
    const cwd = sessionId ? cwdBySession.get(sessionId) : null
    if (!cwd) return null
    try {
      return resolveWorkspace({ registry: hub.registry, cwd, sessionId })
    } catch {
      return null
    }
  }

  // Tasks.
  const taskWorkspace = new Map()
  for (const file of listJson(join(root, 'tasks'))) {
    if (journal.moved[`tasks/${file}`]) continue
    const task = readJsonFile(join(root, 'tasks', file))
    if (!task || typeof task.id !== 'string') {
      quarantine('tasks', file, 'record has no task id')
      continue
    }
    const workspace = workspaceFor(task)
    if (!workspace) {
      quarantine('tasks', file, 'no session cwd resolves to a workspace')
      continue
    }
    const destination = join(hub.homeOf(workspace.workspaceId), 'tasks', file)
    mkdirSync(join(destination, '..'), { recursive: true })
    if (!existsSync(destination)) copyFileSync(join(root, 'tasks', file), destination)
    rmSync(join(root, 'tasks', file), { force: true })
    journal.moved[`tasks/${file}`] = `workspaces/${workspace.workspaceId}/tasks/${file}`
    taskWorkspace.set(task.id, workspace)
    save()
  }
  // A re-run partitions tasks already recorded as moved; claims still need them.
  for (const file of listJson(join(root, 'tasks'))) {
    const task = readJsonFile(join(root, 'tasks', file))
    if (task?.id) taskWorkspace.set(task.id, workspaceFor(task))
  }
  for (const file of listJson(join(hub.homeOf('__none__'), '..'))) void file

  // Workers: one registry per workspace, merged if the store already exists.
  if (existsSync(join(root, 'workers.json')) && !journal.moved['workers.json']) {
    const stored = readJsonFile(join(root, 'workers.json')) ?? {}
    const groups = new Map()
    const unresolved = []
    for (const worker of Array.isArray(stored.active) ? stored.active : []) {
      const workspace = worker?.sessionId ? workspaceFor({ sessionId: worker.sessionId }) : workspaceFor(worker ?? {})
      if (!workspace) {
        unresolved.push(worker)
        continue
      }
      if (!groups.has(workspace.workspaceId)) groups.set(workspace.workspaceId, { workspace, workers: [] })
      groups.get(workspace.workspaceId).workers.push(worker)
    }
    for (const { workspace, workers } of groups.values()) {
      const file = join(hub.homeOf(workspace.workspaceId), 'workers.json')
      const existing = readJsonFile(file) ?? { version: 1, active: [], queue: [] }
      const known = new Set((existing.active ?? []).map(worker => worker?.id))
      for (const worker of workers) {
        if (!known.has(worker?.id)) existing.active.push({ ...worker, workspaceId: workspace.workspaceId })
      }
      writeJsonFile(file, existing)
    }
    if (unresolved.length > 0) {
      const target = join(quarantineDir, 'workers.json')
      mkdirSync(quarantineDir, { recursive: true })
      writeJsonFile(target, { version: 1, active: unresolved, queue: [] })
      journal.quarantined.push({ kind: 'workers', file: 'workers.json', reason: 'worker has no resolvable session cwd' })
      reports.push(`- workers.json — ${unresolved.length} worker(s) have no resolvable session cwd`)
    }
    journal.moved['workers.json'] = 'partitioned'
    save()
  }

  // Claims.
  for (const file of listJson(join(root, 'claims'))) {
    if (journal.moved[`claims/${file}`]) continue
    const claim = readJsonFile(join(root, 'claims', file)) ?? {}
    const taskId = claim.taskId ?? claim.task?.id ?? null
    const workspace = (taskId && taskWorkspace.get(taskId)) || (claim.sessionId ? workspaceFor({ sessionId: claim.sessionId }) : null)
    if (!workspace) {
      quarantine('claims', file, 'claim names no task and no session cwd')
      continue
    }
    const destination = join(hub.homeOf(workspace.workspaceId), 'claims', file)
    mkdirSync(join(destination, '..'), { recursive: true })
    if (!existsSync(destination)) copyFileSync(join(root, 'claims', file), destination)
    rmSync(join(root, 'claims', file), { force: true })
    journal.moved[`claims/${file}`] = `workspaces/${workspace.workspaceId}/claims/${file}`
    save()
  }

  // Global side: roster and lanes stay at the root; the legacy config seeds
  // new workspaces (hub.get reads root/company.json).
  for (const name of ['lanes.json', 'agents']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    if (journal.moved[name]) continue
    journal.moved[name] = name
    save()
  }
  const report = join(quarantineDir, 'REPORT.md')
  if (reports.length > 0) {
    mkdirSync(quarantineDir, { recursive: true })
    const body = `# Quarantined legacy records\n\nThese records could not be attributed to a workspace. They were copied here unchanged; nothing was dropped.\n\n${reports.join('\n')}\n`
    writeFileSync(report, body, 'utf8')
  }
  mkdirSync(quarantineDir, { recursive: true })
  const summary = {
    alreadyComplete: false,
    migrated: Object.keys(journal.moved).length,
    quarantined: journal.quarantined.length,
    snapshot: journal.snapshot,
    report: reports.length > 0 ? report : null,
    journal,
  }
  journal.completedAt = hub.now().toISOString()
  save()
  return summary
}
