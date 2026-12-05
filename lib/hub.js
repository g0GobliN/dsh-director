/**
 * Workspace hub: one Company per workspace, one global agents directory.
 *
 * Execution state (tasks, workers, claims, sessions, memory, events, config)
 * lives under `<root>/workspaces/<workspaceId>/`. Specialist definitions stay
 * at `<root>/agents` so a new workspace never grows its own roster copy.
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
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

/** A session id is a filename here; keep it readable and collision-free. */
function safeFilePart(value) {
  const text = String(value)
  const safe = text.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
  return safe === text ? safe : `${safe}-${createHash('sha256').update(text).digest('hex').slice(0, 10)}`
}

function reportFileStem(sessionId, assignmentId) {
  return `${safeFilePart(sessionId)}__${safeFilePart(assignmentId)}`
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

/**
 * Two files hold the same bytes. A copy is only allowed to replace the source
 * when this is true, so a half-written destination can never cost a record.
 */
function sameBytes(left, right) {
  try {
    if (statSync(left).size !== statSync(right).size) return false
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
    return digest(left) === digest(right)
  } catch {
    return false
  }
}

function listJson(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.json'))
}

function listFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => !name.startsWith('.'))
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
    const firstOpen = !existsSync(join(home, 'workspace.json'))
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
    // Settings are per workspace, so the repo-root file may seed a workspace
    // once, when it is created, and must never overwrite what the owner set
    // later. A re-open only fills keys the workspace has never persisted.
    const seed = { ...seedKeys(readJsonFile(join(this.root, 'company.json'))), ...this.defaults }
    let patch = {}
    if (firstOpen) {
      patch = seed
    } else {
      const persisted = readJsonFile(join(home, 'company.json')) ?? {}
      patch = Object.fromEntries(Object.entries(seed).filter(([key]) => persisted[key] === undefined))
    }
    if (Object.keys(patch).length > 0) {
      try {
        company.updateConfig(patch, 'plugin')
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
      // A workspace is created with its own workspace.json; a directory without
      // one is leftover data, and adopting it would invent a workspace out of a
      // stray session file.
      if (!existsSync(join(base, entry.name, 'workspace.json'))) continue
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
        if (!existsSync(join(base, entry.name, 'workspace.json'))) continue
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
  // The roster is global, but the store behind it is not a workspace: giving it
  // its own id keeps record ownership scoped, so a legacy task cannot look local
  // to it (the plugin only ever asks it for agents).
  global() {
    if (this.globalCompany) return this.globalCompany
    this.globalCompany = new Company({
      home: join(this.root, '.global'),
      agentsHome: join(this.root, 'agents'),
      // A sentinel id, not a real workspace: record ownership stays scoped, so a
      // record that belongs to some workspace never looks local to the roster.
      workspace: { id: 'ws_global_roster', root: this.root, repositoryRoot: this.root },
      now: this.now,
    })
    this.globalCompany.init()
    return this.globalCompany
  }

  /**
   * Which workspace a child belongs to, kept outside any workspace store.
   *
   * A host event names a child and nothing else, and by the time the event
   * arrives the worker record may already be released. The mapping outlives
   * both, so a late `subagent/end` still lands in the workspace that started
   * the child instead of being parked on a guess.
   */
  rememberChild(childId, workspace) {
    if (typeof childId !== 'string' || childId.length === 0) return null
    const file = join(this.root, 'children.json')
    const known = readJsonFile(file) ?? {}
    const entry = {
      workspaceId: workspace.workspaceId ?? workspace.id ?? null,
      workspaceRoot: workspace.workspaceRoot ?? workspace.root ?? null,
      repositoryRoot: workspace.repositoryRoot ?? null,
      at: this.now().toISOString(),
    }
    known[childId] = entry
    const ids = Object.keys(known)
    // Bounded: a long-running install must not grow this file without limit.
    for (const stale of ids.slice(0, Math.max(0, ids.length - 500))) delete known[stale]
    writeJsonFile(file, known)
    return entry
  }

  /** The workspace that started `childId`, or null when it was never recorded. */
  workspaceForChild(childId) {
    if (typeof childId !== 'string' || childId.length === 0) return null
    const entry = (readJsonFile(join(this.root, 'children.json')) ?? {})[childId]
    if (!entry?.workspaceId) return null
    return {
      workspaceId: entry.workspaceId,
      workspaceRoot: entry.workspaceRoot ?? entry.workspaceId,
      repositoryRoot: entry.repositoryRoot ?? entry.workspaceRoot ?? entry.workspaceId,
      source: 'child',
    }
  }

  /**
   * Address one child report to the session that spawned the child.
   *
   * The report is written to `<root>/reports` before anyone is notified, so a
   * restart can prove it was already sent. A parent session this hub cannot
   * place is parked, never delivered into another workspace; a report whose
   * workspace disagrees with the session's is parked for the same reason.
   */
  deliverReport(report = {}) {
    const assignmentId = typeof report.assignmentId === 'string' ? report.assignmentId : ''
    const parentSessionId = typeof report.parentSessionId === 'string' ? report.parentSessionId : ''
    if (!assignmentId || !parentSessionId) {
      this.logEvent('report/rejected', { assignmentId, parentSessionId, reason: 'an assignment and a parent session are required' })
      return { ok: false, placed: false, parked: false, reason: 'invalid-report' }
    }
    const placement = this.findBySession(parentSessionId)
    if (!placement) {
      this.parkReport({ ...report, reason: 'parent-session-not-found' })
      this.logEvent('report/parked', { assignmentId, parentSessionId, reason: 'parent-session-not-found' })
      return { ok: false, placed: false, parked: true, reason: 'parent-session-not-found' }
    }
    if (report.workspaceId && placement.workspaceId !== report.workspaceId) {
      this.parkReport({ ...report, reason: 'workspace-mismatch', resolvedWorkspaceId: placement.workspaceId })
      this.logEvent('report/parked', { assignmentId, parentSessionId, reason: 'workspace-mismatch', workspaceId: report.workspaceId, resolvedWorkspaceId: placement.workspaceId })
      return { ok: false, placed: false, parked: true, reason: 'workspace-mismatch' }
    }
    const dir = join(this.root, 'reports')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${reportFileStem(parentSessionId, assignmentId)}.json`)
    if (existsSync(file)) {
      return { ok: true, placed: true, parked: false, duplicate: true, path: file, record: readJsonFile(file) }
    }
    const record = {
      version: 1,
      ...report,
      workspaceId: placement.workspaceId,
      workspaceRoot: placement.workspaceRoot,
      resolvedAt: this.now().toISOString(),
    }
    writeJsonFile(file, record)
    this.logEvent('report/delivered', {
      assignmentId,
      parentSessionId,
      workspaceId: placement.workspaceId,
      taskId: report.taskId ?? null,
      status: report.status ?? null,
    })
    return { ok: true, placed: true, parked: false, duplicate: false, path: file, record }
  }

  /** Every report addressed to one session, oldest first. */
  reportsFor(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return []
    const dir = join(this.root, 'reports')
    if (!existsSync(dir)) return []
    const prefix = `${safeFilePart(sessionId)}__`
    const reports = []
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue
      const record = readJsonFile(join(dir, name))
      if (record) reports.push(record)
    }
    return reports.sort((a, b) => String(a.settledAt ?? a.resolvedAt ?? '').localeCompare(String(b.settledAt ?? b.resolvedAt ?? '')))
  }

  /** Parked reports waiting for their parent session to be placed. */
  parkedReports() {
    const file = join(this.root, 'undelivered', 'events.jsonl')
    if (!existsSync(file)) return []
    const parked = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (entry?.event === 'child/report') parked.push(entry.payload)
      } catch {
        // A torn line is not a report; the rest of the file stays readable.
      }
    }
    return parked
  }

  /**
   * A report whose parent cannot be placed waits in one file per assignment.
   * Rewriting that file is what makes a retry idempotent: the parked copy is
   * replaced, never appended, so the waiting set cannot grow without bound.
   */
  parkReport(report = {}) {
    const assignmentId = String(report.assignmentId ?? '')
    if (!assignmentId) return false
    const dir = join(this.root, 'reports', 'parked')
    mkdirSync(dir, { recursive: true })
    writeJsonFile(join(dir, `${assignmentId}.json`), {
      version: 1,
      ...report,
      parkedAt: this.now().toISOString(),
    })
    return true
  }

  parkedReports() {
    const dir = join(this.root, 'reports', 'parked')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => readJsonFile(join(dir, name)))
      .filter(report => report && report.assignmentId)
  }

  dropParkedReport(assignmentId) {
    const id = String(assignmentId ?? '')
    if (!id) return false
    rmSync(join(this.root, 'reports', 'parked', `${id}.json`), { force: true })
    return true
  }

  /**
   * An event that names no workspace cannot be written anywhere without a
   * guess, so it is kept whole instead of discarded: the next dispatch can
   * replay it once the hub learns where it belongs.
   */
  parkUndelivered(event, payload) {
    const dir = join(this.root, 'undelivered')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ at: this.now().toISOString(), event, payload })}\n`, 'utf8')
    return true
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
  // A host that never names a folder still has exactly one answer while the hub
  // knows a single workspace, and refusing there would break a lone install for
  // no safety gain. The moment a second workspace exists this returns null and
  // the refusal is back, so nothing can be written across workspaces by accident.
  const sole = () => {
    if (!hub) return null
    try {
      const all = hub.list()
      return all.length === 1 ? all[0] : null
    } catch {
      return null
    }
  }
  const resolved = () => active() ?? sole()
  return new Proxy({}, {
    get(_target, property) {
      const company = resolved()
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
      const company = resolved()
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
      const company = resolved()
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
const SNAPSHOT_DIRS = ['tasks', 'claims', 'sessions', 'memory', 'events', 'assignments', 'reviews', 'history', 'goals']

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
    problems: [],
  }
  if (journal.completedAt) {
    return { alreadyComplete: true, migrated: Object.keys(journal.moved).length, quarantined: journal.quarantined.length, journal }
  }
  mkdirSync(root, { recursive: true })
  if (snapshot && !journal.snapshot) {
    const stamp = hub.now().toISOString().replace(/[:.]/g, '-')
    const target = join(root, 'backups', `legacy-${stamp}`)
    // Everything the legacy store owns is snapshotted, not just the records
    // this pass moves: memory and events are later seeded into workspaces and
    // must be recoverable if that seed is wrong.
    for (const dir of SNAPSHOT_DIRS) copyTree(join(root, dir), join(target, dir))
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

  // ------------------------------------------------------------- attribution
  //
  // A legacy record almost never names its workspace, and the dossier that
  // drove this migration measured every persisted session cwd as null. The
  // durable evidence left is the repository a record names in its own text: the
  // `Repo <path>` marker the company writes into a card note, then any absolute
  // path, then a workspace field the record already carries. Two different
  // repositories in one record is ambiguity, and ambiguity is quarantined
  // rather than guessed.
  const TEXT_FIELDS = ['description', 'subject', 'note', 'blocker', 'title', 'summary']
  const REPO_MARKER = /\bRepo:?\s+([^\s`'"()]+)/gi
  const ABSOLUTE_PATH = /(?:^|[\s(`'"])(\/(?:[\w.@+~-]+\/)*[\w.@+~-]+)/g
  const directoryOf = path => {
    try {
      const stat = statSync(String(path))
      if (stat.isDirectory()) return String(path)
      if (stat.isFile()) return dirname(String(path))
    } catch {
      // A path the disk cannot confirm is not evidence.
    }
    return null
  }
  const workspaceFromPath = (path, sessionId) => {
    const dir = directoryOf(path)
    if (!dir) return null
    try {
      return resolveWorkspace({ registry: hub.registry, cwd: dir, sessionId })
    } catch {
      return null
    }
  }
  const textsOf = record => TEXT_FIELDS.map(field => record?.[field]).filter(value => typeof value === 'string')
  // Strongest tier first: an explicit marker beats a bare path, and a recorded
  // workspace field beats both.
  const evidenceFor = (record, sessionId) => {
    const tiers = [
      [record?.workspaceRoot, record?.repositoryRoot, record?.cwd].filter(value => typeof value === 'string'),
      textsOf(record).flatMap(text => [...text.matchAll(REPO_MARKER)].map(match => match[1])),
      textsOf(record).flatMap(text => [...text.matchAll(ABSOLUTE_PATH)].map(match => match[1])),
    ]
    for (const tier of tiers) {
      const found = new Map()
      for (const candidate of tier) {
        const workspace = workspaceFromPath(candidate, sessionId)
        if (workspace) found.set(workspace.workspaceId, workspace)
      }
      if (found.size === 1) return { workspace: [...found.values()][0] }
      if (found.size > 1) return { ambiguous: [...found.keys()] }
    }
    return {}
  }

  // The weakest evidence tier, kept last: the legacy session record's cwd.
  // The dossier measured it as null in every file, so it rarely decides.
  const cwdBySession = new Map()
  for (const file of listJson(join(root, 'sessions'))) {
    const record = readJsonFile(join(root, 'sessions', file))
    if (record?.sessionId && typeof record.cwd === 'string') cwdBySession.set(record.sessionId, record.cwd)
  }

  const taskWorkspace = new Map()

  // `{ workspace }`, `{ ambiguous: [workspaceId…] }` or `{}` when the record
  // offers no evidence at all.
  const attribute = (record, { sessionId = null, taskId = null } = {}) => {
    if (record?.workspaceId && record?.workspaceRoot) {
      return {
        workspace: {
          workspaceId: record.workspaceId,
          workspaceRoot: record.workspaceRoot,
          repositoryRoot: record.repositoryRoot ?? repositoryRootOf(record.workspaceRoot),
        },
      }
    }
    // A claim or a worker belongs to the workspace that already owns its task.
    const owner = taskId ? taskWorkspace.get(taskId) : null
    if (owner) return { workspace: owner }
    const evidence = evidenceFor(record, sessionId)
    if (evidence.workspace || evidence.ambiguous) return evidence
    // Last resort: the legacy session record, which the dossier measured as
    // always null. Kept so a future harness that records it migrates correctly.
    const cwd = sessionId ? cwdBySession.get(sessionId) : null
    if (cwd) {
      try {
        return { workspace: resolveWorkspace({ registry: hub.registry, cwd, sessionId }) }
      } catch {
        return {}
      }
    }
    return {}
  }

  // Tasks.
  for (const file of listJson(join(root, 'tasks'))) {
    if (journal.moved[`tasks/${file}`]) continue
    const task = readJsonFile(join(root, 'tasks', file))
    if (!task || typeof task.id !== 'string') {
      quarantine('tasks', file, 'record has no task id')
      continue
    }
    const { workspace, ambiguous } = attribute(task, { sessionId: typeof task.sessionId === 'string' ? task.sessionId : null })
    if (ambiguous) {
      quarantine('tasks', file, `record names ${ambiguous.length} repositories: ${ambiguous.join(', ')}`)
      continue
    }
    if (!workspace) {
      quarantine('tasks', file, 'no repository path, workspace field or session cwd identifies a workspace')
      continue
    }
    const source = join(root, 'tasks', file)
    const destination = join(hub.homeOf(workspace.workspaceId), 'tasks', file)
    mkdirSync(join(destination, '..'), { recursive: true })
    if (!existsSync(destination)) copyFileSync(source, destination)
    if (!sameBytes(source, destination)) {
      // Something already sits there with different content. The original stays
      // where it is and the collision is reported instead of overwritten.
      journal.problems.push({ kind: 'tasks', file, destination, reason: 'destination already holds different content' })
      reports.push(`- tasks/${file} — kept in place: ${destination} already holds different content`)
      save()
      continue
    }
    // Journal first: a crash after this line leaves a record a re-run finishes
    // (the destination is already equal, so the copy step is skipped).
    journal.moved[`tasks/${file}`] = `workspaces/${workspace.workspaceId}/tasks/${file}`
    save()
    rmSync(source, { force: true })
    taskWorkspace.set(task.id, workspace)
  }
  // A re-run partitions tasks already recorded as moved; claims still need them.
  for (const file of listJson(join(root, 'tasks'))) {
    const task = readJsonFile(join(root, 'tasks', file))
    const { workspace } = task?.id ? attribute(task, { sessionId: typeof task.sessionId === 'string' ? task.sessionId : null }) : {}
    if (task?.id && workspace) taskWorkspace.set(task.id, workspace)
  }
  // Tasks already moved keep their map entry across a resumed run.
  for (const destination of Object.values(journal.moved)) {
    const match = /^workspaces\/([^/]+)\/tasks\/(.+)$/.exec(String(destination))
    if (!match) continue
    const moved = readJsonFile(join(root, 'workspaces', match[1], 'tasks', match[2]))
    if (!moved?.id) continue
    taskWorkspace.set(moved.id, {
      workspaceId: moved.workspaceId ?? match[1],
      workspaceRoot: moved.workspaceRoot ?? null,
      repositoryRoot: moved.repositoryRoot ?? null,
    })
  }

  // Workers: one registry per workspace, merged if the store already exists.
  if (existsSync(join(root, 'workers.json')) && !journal.moved['workers.json']) {
    const stored = readJsonFile(join(root, 'workers.json')) ?? {}
    const groups = new Map()
    const unresolved = []
    for (const worker of Array.isArray(stored.active) ? stored.active : []) {
      const { workspace } = attribute(worker ?? {}, {
        sessionId: typeof worker?.sessionId === 'string' ? worker.sessionId : null,
        taskId: typeof worker?.taskId === 'string' ? worker.taskId : null,
      })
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
  for (const file of listFiles(join(root, 'claims'))) {
    if (journal.moved[`claims/${file}`]) continue
    const claim = readJsonFile(join(root, 'claims', file)) ?? {}
    // A lease is named after its task (`<taskId>.lock`) and its body carries
    // only the holder and the expiry, so the file name is the evidence.
    const named = String(file).replace(/\.lock$/, '')
    const taskId = claim.taskId ?? claim.task?.id ?? (taskWorkspace.has(named) ? named : null)
    const { workspace } = attribute(claim, {
      taskId: typeof taskId === 'string' ? taskId : null,
      sessionId: typeof claim.sessionId === 'string' ? claim.sessionId : null,
    })
    if (!workspace) {
      quarantine('claims', file, 'claim names no known task, repository path or session cwd')
      continue
    }
    const source = join(root, 'claims', file)
    const destination = join(hub.homeOf(workspace.workspaceId), 'claims', file)
    mkdirSync(join(destination, '..'), { recursive: true })
    if (!existsSync(destination)) copyFileSync(source, destination)
    if (!sameBytes(source, destination)) {
      journal.problems.push({ kind: 'claims', file, destination, reason: 'destination already holds different content' })
      reports.push(`- claims/${file} — kept in place: ${destination} already holds different content`)
      save()
      continue
    }
    journal.moved[`claims/${file}`] = `workspaces/${workspace.workspaceId}/claims/${file}`
    save()
    rmSync(source, { force: true })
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
  // A run that left a record in the legacy store because its destination was
  // occupied is not finished: the operator clears the collision and the next
  // run finishes the move instead of the record being forgotten.
  // The stores that received records may already be cached from an earlier
  // call, and their in-memory maps were built before the copy; drop them so a
  // later read sees the migrated tasks instead of a stale empty board.
  if (journal.problems.length === 0) hub.companies.clear()
  if (journal.problems.length === 0) journal.completedAt = hub.now().toISOString()
  save()
  return summary
}
