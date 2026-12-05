import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { matchCardSearch } from './search.js'
import * as workflowPlugin from './workflow/index.js'

/**
 * dsh-kanban: DSH bundle host plugin (standard Cordis function plugin).
 *
 * package.json points dsh.bundle.patch to cordis.patch.yml, which inserts this
 * plugin into the profile composition. The loader resolves its package entry.
 *
 * Responsibilities:
 * - Workspace isolation: boards are keyed by workspaceId, one board per workspace.
 * - Persistence: ctx.fs writes <workspace.path>/.dsh-kanban.json.
 * - Agent tools: ctx.tools.register exposes 20 kanban_* tools.
 * - Browser API: ctx.get('connection') registers the authenticated /api/kanban route.
 *
 * Per-workspace data model (disk files include schemaVersion):
 *   schemaVersion: 8
 *   completedColumnId: string | null
 *   columns: [{ id, title }]
 *   labels: [{ name, color }] // name is the unique key and binds the color
 *   cards:   [{ id, columnId, title, note, label, priority, dueDate, completedAt, createdAt, createdBy,
 *               startedAt, lastHeartbeatAt, finishedAt, agentId, workerId, maxRuntimeMs,
 *               claimOwner, claimExpiresAt, claimToken, legacyImported,
 *               comments: [{ id, content, source, createdAt }] }]
 *   activities: [{ id, ts, cardId, type, source, field?, from?, to?, meta? }] // append-only log
 *
 * Data safety:
 * - Files without schemaVersion are v0 and migrate on first access (see MIGRATIONS).
 * - Back up originals before migration or recovery: .bak-vN / .corrupt-<ts> / .unsupported-vN.
 * - Check all workspace boards at startup; back up corrupt files and keep boards usable.
 */
export const name = 'dsh-kanban'

export const inject = ['tools']

// ---------------------------------------------------------------------------
// Persistence format version and migrations.
//
// On-disk structure:
//   { schemaVersion, columns, labels, cards }
//
// Version conventions:
// v1: first versioned format, matching the unversioned columns/labels/cards arrays
// used in 1.0.x through 1.2.x, with normalized note/label/priority card fields.
// LEGACY_VERSION (0): files without schemaVersion.
//
// Adding or removing fields:
// 1) Increment SCHEMA_VERSION.
// 2) Register a v(n) -> v(n+1) function in MIGRATIONS, keyed by the old version.
// 3) Return schemaVersion: n+1 from the pure migration (checked by migrateBoard).
// Back up old files before following the migration chain on first access.
// ---------------------------------------------------------------------------

export const SCHEMA_VERSION = 8
export const LEGACY_VERSION = 0

// Append-only activity log persisted with the board; drop oldest events above the limit.
const ACTIVITY_LIMIT = 5000

// Input limits must match tool schemas and the CardDialog editor.
// clampText truncates oversized input before writing and emits a one-time board warning
// so both agents and users know when content was shortened.
export const TITLE_LIMIT = 120
export const NOTE_LIMIT = 2000
export const LABEL_LIMIT = 20
export const COLUMN_TITLE_LIMIT = 40
export const COMMENT_LIMIT = 2000
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_CARD_IMAGES = 10
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const imageRef = ({ attachmentId, mediaType, bytes, width, height }) => ({ attachmentId, mediaType, bytes, width, height })
const validImageRef = (image) => isObj(image)
  && /^sha256:[a-f0-9]{64}$/.test(image.attachmentId)
  && IMAGE_TYPES.includes(image.mediaType)
  && ['bytes', 'width', 'height'].every((field) => Number.isSafeInteger(image[field]) && image[field] > 0)
const imageType = (bytes) => {
  if (bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString() === 'RIFF' && Buffer.from(bytes.subarray(8, 12)).toString() === 'WEBP') return 'image/webp'
  throw new Error('Only PNG, JPEG and WebP images are supported')
}

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const strField = (v, fb) => (typeof v === 'string' && v ? v : fb)
const normColor = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : '#94a3b8')

// Calendar dates stay date-only; parsing them as timestamps can shift the day by timezone.
const isDueDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  return day <= [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

// Card timing uses canonical ISO strings so elapsed time and the heartbeat window
// compare without parsing. A card carries a start while it is being worked on and a
// finish once it reaches the completion column; Director writes both through the tools.
const TIMING_FIELDS = ['startedAt', 'lastHeartbeatAt', 'finishedAt']

// A column ends a card's clock when it means the work is over: the board's own
// completion column, plus the Director columns that end a card without
// finishing it. Without this a cancelled card kept counting time forever.
const TERMINAL_COLUMN_TITLE = /^(cancelled|failed)$/i
const isTerminalColumn = (board, column) => Boolean(column) && (column.id === board.completedColumnId || TERMINAL_COLUMN_TITLE.test(String(column.title)))
const WORKER_FIELDS = ['agentId', 'workerId']
const isCanonicalIso = (value) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
// Director names the working column "In Progress" and the intake column "Todo";
// timing follows those titles the same way the Director's own sync does.
const ACTIVE_COLUMN_TITLE = 'In Progress'
const OPEN_COLUMN_TITLE = 'Todo'
// A claim is a short lease on a card: the holder proves ownership with its token,
// and an unrenewed lease expires so a dead worker cannot block the card forever.
const DEFAULT_CLAIM_TTL_MS = 60_000
const timingInputError = (args) => {
  for (const field of TIMING_FIELDS) {
    const value = args[field]
    if (value === undefined || value === null) continue
    if (!isCanonicalIso(value)) return 'Card ' + field + ' must be an ISO timestamp'
  }
  for (const field of WORKER_FIELDS) {
    const value = args[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !value) return 'Card ' + field + ' must be a non-empty string'
  }
  return null
}
// Apply only the timing fields the caller supplied, so a patch cannot erase history by omission.
const applyTiming = (args, card) => {
  for (const field of [...TIMING_FIELDS, ...WORKER_FIELDS]) {
    if (args[field] === null) card[field] = null
    else if (args[field] !== undefined) card[field] = args[field]
  }
}
const timingSnapshot = (card) => ({
  startedAt: card.startedAt ?? null,
  lastHeartbeatAt: card.lastHeartbeatAt ?? null,
  finishedAt: card.finishedAt ?? null,
  agentId: card.agentId ?? null,
  workerId: card.workerId ?? null,
})

// A claim is live while its holder is set and its expiry has not passed; an
// expired claim is reclaimable and a missing one is simply free.
const claimIsLive = (card, now) => Boolean(card) && Boolean(card.claimOwner)
  && Number.isFinite(card.claimExpiresAt) && card.claimExpiresAt > now

// A card overruns when it is meant to be running, carries a start, declares a
// positive budget, and has been running for longer than that budget. The
// boundary is exclusive: exactly at the budget is not yet an overrun.
const cardOverrun = (board, card, now) => {
  if (!isObj(card) || !card.startedAt) return false
  const column = Array.isArray(board?.columns) ? board.columns.find((c) => c.id === card.columnId) : null
  if (!column || String(column.title) !== ACTIVE_COLUMN_TITLE) return false
  const budget = card.maxRuntimeMs
  if (!Number.isSafeInteger(budget) || budget <= 0) return false
  const started = Date.parse(card.startedAt)
  return Number.isFinite(started) && now - started > budget
}

// Canonical v1 entity shapes: fill missing defaults without changing valid data.
const normColumn = (c) =>
  isObj(c) ? { id: strField(c.id, ''), title: strField(c.title, 'Untitled') } : null
const normLabel = (l) =>
  isObj(l) ? { name: strField(l.name, ''), color: normColor(l.color) } : null
const normCard = (c) =>
  isObj(c)
    ? {
        id: strField(c.id, ''),
        columnId: strField(c.columnId, ''),
        title: strField(c.title, 'Untitled'),
        note: typeof c.note === 'string' ? c.note : '',
        label: typeof c.label === 'string' && c.label ? c.label : null,
        priority: typeof c.priority === 'string' ? c.priority : null,
        startedAt: null,
        lastHeartbeatAt: null,
        finishedAt: null,
        agentId: null,
        workerId: null,
        maxRuntimeMs: null,
        claimOwner: null,
        claimExpiresAt: null,
        claimToken: null,
      }
    : null

/**
 * Migration registry: key = old version, value = (old data) => new data.
 * Each result must set schemaVersion = key + 1; migrateBoard validates every step.
 */
export const MIGRATIONS = {
  0: (data) => {
    // v0 -> v1: declare the version and normalize legacy entity fields.
    const src = isObj(data) ? data : {}
    const pick = (arr) => (Array.isArray(arr) ? arr : [])
    return {
      schemaVersion: 1,
      columns: pick(src.columns).map(normColumn).filter(Boolean),
      labels: pick(src.labels).map(normLabel).filter(Boolean),
      cards: pick(src.cards).map(normCard).filter(Boolean),
    }
  },
  1: (data) => {
    // v1 -> v2: add activities and card createdAt/createdBy (null for legacy cards).
    const src = isObj(data) ? data : {}
    const pick = (arr) => (Array.isArray(arr) ? arr : [])
    return {
      schemaVersion: 2,
      columns: pick(src.columns).map(normColumn).filter(Boolean),
      labels: pick(src.labels).map(normLabel).filter(Boolean),
      cards: pick(src.cards)
        .map((c) => {
          const card = normCard(c)
          return card ? { ...card, createdAt: null, createdBy: null } : null
        })
        .filter(Boolean),
      activities: [],
    }
  },
  2: (data) => {
    // v2 -> v3: add comments; legacy cards start with an empty array.
    const src = isObj(data) ? data : {}
    const pick = (arr) => (Array.isArray(arr) ? arr : [])
    return {
      schemaVersion: 3,
      columns: pick(src.columns),
      labels: pick(src.labels),
      cards: pick(src.cards)
        .map((c) => (isObj(c) ? { ...c, comments: [] } : null))
        .filter(Boolean),
      activities: pick(src.activities),
    }
  },
  3: (data) => ({
    ...data,
    schemaVersion: 4,
    // Existing boards choose completion explicitly; titles and positions are customizable.
    completedColumnId: null,
    cards: Array.isArray(data.cards) ? data.cards.map((card) => isObj(card) ? { ...card, dueDate: null } : card) : data.cards,
  }),
  5: (data) => ({
    ...data,
    schemaVersion: 6,
    cards: Array.isArray(data.cards) ? data.cards.map((card) => isObj(card) ? { ...card, images: [] } : card) : data.cards,
  }),
  4: (data) => ({
    ...data,
    schemaVersion: 5,
    // Truncated, title-based activity history cannot reliably recover completion times.
    cards: Array.isArray(data.cards) ? data.cards.map((card) => isObj(card) ? { ...card, completedAt: null } : card) : data.cards,
  }),
  6: (data) => ({
    ...data,
    schemaVersion: 7,
    // v6 -> v7: add the Director timing fields. An older board carries no runtime
    // history, so every card starts without a start, heartbeat or finish time.
    cards: Array.isArray(data.cards)
      ? data.cards.map((card) => isObj(card)
        ? { ...card, startedAt: null, lastHeartbeatAt: null, finishedAt: null, agentId: null, workerId: null }
        : card)
      : data.cards,
  }),
  7: (data) => ({
    ...data,
    schemaVersion: 8,
    // v7 -> v8: add the claim lease and the runtime budget. A card that predates
    // them has no holder, no expiry, no token and no runtime limit.
    cards: Array.isArray(data.cards)
      ? data.cards.map((card) => isObj(card)
        ? { ...card, maxRuntimeMs: null, claimOwner: null, claimExpiresAt: null, claimToken: null }
        : card)
      : data.cards,
  }),
}

/**
 * Migrate from fromVersion to SCHEMA_VERSION one step at a time.
 * Throw for missing steps or invalid output; the caller handles backup and fallback.
 */
export function migrateBoard(data, fromVersion) {
  let out = data
  let v = fromVersion
  while (v < SCHEMA_VERSION) {
    const step = MIGRATIONS[v]
    if (typeof step !== 'function') {
      throw new Error('missing migration v' + v + ' -> v' + (v + 1))
    }
    out = step(out)
    v += 1
    if (!isObj(out) || out.schemaVersion !== v) {
      throw new Error('migration v' + (v - 1) + ' -> v' + v + ' produced invalid data')
    }
  }
  return out
}

/**
 * Validate the final migrated structure.
 * Return { ok, errors }; nonempty errors mark the file as invalid.
 */
export function validateBoard(data) {
  const errors = []
  if (!isObj(data)) {
    errors.push('board is not an object')
    return { ok: false, errors }
  }
  if (data.schemaVersion !== SCHEMA_VERSION) {
    errors.push('expected schemaVersion ' + SCHEMA_VERSION + ', got ' + String(data.schemaVersion))
  }
  if (!Array.isArray(data.columns)) errors.push('columns must be an array')
  if (!Array.isArray(data.labels)) errors.push('labels must be an array')
  if (!Array.isArray(data.cards)) errors.push('cards must be an array')
  if (!Array.isArray(data.activities)) errors.push('activities must be an array')

  const columnIds = new Set()
  if (Array.isArray(data.columns)) {
    for (const c of data.columns) {
      if (!isObj(c) || typeof c.id !== 'string' || !c.id || typeof c.title !== 'string' || !c.title) {
        errors.push('columns contain an invalid entry')
        break
      }
      if (columnIds.has(c.id)) {
        errors.push('duplicate column id: ' + c.id)
        break
      }
      columnIds.add(c.id)
    }
  }

  if (data.completedColumnId !== null && !columnIds.has(data.completedColumnId)) {
    errors.push('completedColumnId must be null or reference an existing column')
  }

  const labelNames = new Set()
  if (Array.isArray(data.labels)) {
    for (const l of data.labels) {
      if (!isObj(l) || typeof l.name !== 'string' || !l.name || typeof l.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(l.color)) {
        errors.push('labels contain an invalid entry')
        break
      }
      if (labelNames.has(l.name)) {
        errors.push('duplicate label name: ' + l.name)
        break
      }
      labelNames.add(l.name)
    }
  }

  if (Array.isArray(data.cards)) {
    const seen = new Set()
    const commentIds = new Set()
    for (const c of data.cards) {
      if (!isObj(c) || typeof c.id !== 'string' || !c.id || typeof c.columnId !== 'string' || typeof c.title !== 'string' || !Array.isArray(c.comments)) {
        errors.push('cards contain an invalid entry')
        break
      }
      if (seen.has(c.id)) {
        errors.push('duplicate card id: ' + c.id)
        break
      }
      if (!Array.isArray(c.images) || c.images.length > MAX_CARD_IMAGES || c.images.some((image) => !validImageRef(image)) || new Set(c.images.map((image) => image.attachmentId)).size !== c.images.length) errors.push('card images contain invalid or duplicate references: ' + c.id)
      if (!columnIds.has(c.columnId)) errors.push('card references missing column: ' + c.id)
      if (c.label != null && !labelNames.has(c.label)) errors.push('card references missing label: ' + c.id)
      if (c.dueDate !== null && !isDueDate(c.dueDate)) errors.push('card has invalid due date: ' + c.id)
      if (c.completedAt !== null && (typeof c.completedAt !== 'string' || !Number.isFinite(Date.parse(c.completedAt)) || new Date(c.completedAt).toISOString() !== c.completedAt)) errors.push('card has invalid completion time: ' + c.id)
      if (c.completedAt !== null && c.columnId !== data.completedColumnId) errors.push('incomplete card has a completion time: ' + c.id)
      if (c.priority != null && !['high', 'medium', 'low'].includes(c.priority)) errors.push('card has invalid priority: ' + c.id)
      for (const field of TIMING_FIELDS) {
        if (c[field] != null && !isCanonicalIso(c[field])) errors.push('card has invalid ' + field + ': ' + c.id)
      }
      for (const field of WORKER_FIELDS) {
        if (c[field] != null && (typeof c[field] !== 'string' || !c[field])) errors.push('card has invalid ' + field + ': ' + c.id)
      }
      for (const comment of c.comments) {
        if (!isObj(comment) || typeof comment.id !== 'string' || !comment.id || typeof comment.content !== 'string' || !comment.content.trim() || comment.content.length > 2000 || !['human', 'agent'].includes(comment.source) || typeof comment.createdAt !== 'string' || !comment.createdAt) {
          errors.push('card comments contain an invalid entry: ' + c.id)
          break
        }
        if (commentIds.has(comment.id)) {
          errors.push('duplicate comment id: ' + comment.id)
          break
        }
        commentIds.add(comment.id)
      }
      seen.add(c.id)
    }
  }

  if (Array.isArray(data.activities)) {
    for (const a of data.activities) {
      if (!isObj(a) || typeof a.id !== 'string' || !a.id || typeof a.ts !== 'string' || typeof a.type !== 'string' || !['human', 'agent'].includes(a.source)) {
        errors.push('activities contain an invalid entry')
        break
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Parse and migrate board JSON without accessing disk.
 *
 * Results:
 *   { ok: true, kind: 'ok', data, migrated, fromVersion, warnings }: usable current data
 *   { ok: false, kind: 'corrupt'|'invalid'|'unsupported', warnings }: back up the original
 *
 * Failure kinds:
 *   corrupt: JSON parsing failed
 *   invalid: validation or migration failed
 *   unsupported: schemaVersion exceeds this plugin version
 */
export function parseBoardText(text) {
  const warnings = []
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return {
      ok: false,
      kind: 'corrupt',
      warnings: [
        'Board data file could not be parsed as JSON; the original file has been backed up and the board opened empty.',
      ],
    }
  }

  const version =
    isObj(data) && typeof data.schemaVersion === 'number' ? data.schemaVersion : LEGACY_VERSION

  if (version > SCHEMA_VERSION) {
    return {
      ok: false,
      kind: 'unsupported',
      version,
      warnings: [
        'Board data file was written by a newer plugin version (schemaVersion ' +
          version +
          '); this plugin supports up to ' +
          SCHEMA_VERSION +
          '. The original file has been backed up and the board opened empty — please upgrade the plugin to read the original data.',
      ],
    }
  }

  let migrated = false
  if (version < SCHEMA_VERSION) {
    try {
      data = migrateBoard(data, version)
      migrated = true
      warnings.push(
        'Board data was automatically upgraded from schemaVersion ' +
          version +
          ' to ' +
          SCHEMA_VERSION +
          '; the pre-upgrade file has been backed up.',
      )
    } catch (err) {
      return {
        ok: false,
        kind: 'invalid',
        version,
        warnings: [
          'Board data upgrade failed (' +
            ((err && err.message) || err) +
            '); the original file has been backed up and the board opened empty.',
        ],
      }
    }
  }

  const check = validateBoard(data)
  if (!check.ok) {
    return {
      ok: false,
      kind: 'invalid',
      version: isObj(data) ? data.schemaVersion : undefined,
      warnings: [
        'Board data file structure is invalid (' +
          check.errors.join('; ') +
          '); the original file has been backed up and the board opened empty.',
      ],
    }
  }

  return { ok: true, kind: 'ok', data, migrated, fromVersion: version, warnings }
}

export function apply(ctx) {
  // The workflow half used to be a second Loader entry for this same package,
  // which made the client module registry compose the same client bundle twice
  // and throw "duplicate factory registration". Mount it as a child plugin of
  // this single entry instead.
  if (typeof ctx.plugin === 'function') ctx.plugin({ name: workflowPlugin.name, inject: workflowPlugin.inject, apply: workflowPlugin.apply })
  const getFs = () => ctx.get('fs')
  const getPolicy = () => ctx.get('sandboxPolicy')
  // Every board read goes through one guard: an empty, truncated or hand-edited
  // file yields the fallback instead of throwing out of the whole tool.
  const parseJson = (text, fallback) => {
    try {
      return JSON.parse(text)
    } catch {
      return fallback
    }
  }
  const getWorkspaceRegistry = () => ctx.get('workspaceRegistry')
  const getAttachments = () => ctx.get('attachments')
  const imageLimits = () => {
    const store = getAttachments()
    const limits = store?.imageLimits
    if (!limits || typeof store.saveImage !== 'function' || typeof store.readImage !== 'function') return null
    const mediaTypes = IMAGE_TYPES.filter((type) => limits.mediaTypes.includes(type))
    const maxImageBytes = Math.min(MAX_IMAGE_BYTES, limits.maxImageBytes)
    return mediaTypes.length && maxImageBytes > 0 ? { maxImageBytes, maxImagesPerCard: MAX_CARD_IMAGES, mediaTypes } : null
  }

  const boards = new Map() // workspaceId -> { columns, labels, cards }
  const boardLoads = new Map() // workspaceId -> Promise<board>; publish only fully initialized boards
  const workspaceQueues = new Map() // workspaceId -> Promise; serialize the entire mutation
  const fileTargets = new Map() // workspaceId -> FsTarget; retry failed resolution instead of caching it
  let seq = 0 // Global sequence for unique cN (column) and kN (card) ids.

  // ---- ID generation ----
  const nextId = (prefix) => prefix + (++seq)
  const bumpSeq = (id) => {
    if (typeof id !== 'string') return
    const n = Number(id.slice(1))
    if (Number.isFinite(n) && n > seq) seq = n
  }

  // ---- Default board ----
  const DEFAULT_COLUMNS = ['Todo', 'In Progress', 'Review', 'Done']
  const DEFAULT_LABELS = [
    { name: 'New Feature', color: '#38bdf8' },
    { name: 'bug', color: '#f87171' },
    { name: 'Feedback', color: '#34d399' },
  ]

  // ---- Persistence target resolution ----
  const BOARD_FILE = '.dsh-kanban.json'
  // Lists are shared by every workspace; cards are not. The list set lives once
  // under the DSH home, and every workspace keeps its own card store below it:
  // boards/<workspaceKey>/.dsh-kanban.json. A card written by one workspace is
  // never in another workspace's file, cache entry or mutation queue.
  const LANES_FILE = 'lanes.json'
  const BOARDS_DIR = 'boards'
  const QUARANTINE_DIR = 'quarantine'
  const QUARANTINE_FILE = 'legacy-cards.json'
  const QUARANTINE_REPORT = 'REPORT.md'
  const LEGACY_JOURNAL = 'legacy-board-journal.json'
  const globalBoardDir = () => process.env.DSH_KANBAN_HOME || join(homedir(), '.dsh', 'sutra-orchestra')
  const boardsRoot = () => join(globalBoardDir(), BOARDS_DIR)
  const digestOf = (value) => createHash('sha256').update(String(value)).digest('hex')
  // 'quarantine' is a reserved directory under boards/, so a workspace whose id
  // sanitizes to it gets a suffix instead of sharing the quarantine folder.
  const RESERVED_KEYS = new Set([QUARANTINE_DIR])
  const sanitizeSegment = (value) =>
    String(value).trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64)
  // The key is the workspace's canonical identity: its id when it has one,
  // otherwise a digest of its path. It names the card store and is also the
  // board-cache and mutation-queue key, so two workspaces can never share a
  // board or write the same file from two cached copies.
  const workspaceKey = (workspace) => {
    const id = workspace && typeof workspace.id === 'string' ? workspace.id.trim() : ''
    if (id) {
      const safe = sanitizeSegment(id)
      if (safe === id && !RESERVED_KEYS.has(safe)) return safe
      // Sanitizing is lossy, so the digest keeps two different ids apart.
      const base = safe && !RESERVED_KEYS.has(safe) ? safe : 'ws'
      return base + '-' + digestOf(id).slice(0, 8)
    }
    const raw = String((workspace && workspace.path) || '').replace(/[\\/]+$/, '')
    let canonical = raw
    try {
      canonical = realpathSync(resolve(raw))
    } catch {
      canonical = resolve(raw)
    }
    return 'path-' + digestOf(canonical).slice(0, 16)
  }
  const storeRootForKey = (key) => join(boardsRoot(), key)
  const storageRoot = (workspace) => storeRootForKey(workspaceKey(workspace))
  const writePolicyFor = (workspace, session) => {
    const policy = getPolicy()
    const resolved =
      policy && typeof policy.resolve === 'function'
        ? policy.resolve(session ? { session } : {})
        : { mode: (policy && policy.defaultMode) || 'workspace-write' }
    return { ...resolved, workspaceRoot: storageRoot(workspace) }
  }
  // The store lives in a directory this plugin creates itself, so create it
  // before a write rather than relying on the host's fs to create parents.
  const ensureDir = (target) => {
    if (!target) return
    try {
      mkdirSync(dirname(target), { recursive: true })
    } catch {
      // A read-only root fails the later write with its own error.
    }
  }
  const resolveFile = async (workspace) => {
    const fs = getFs()
    if (!fs) return null
    try {
      const target = await fs.resolve(BOARD_FILE, { cwd: storageRoot(workspace) })
      ensureDir(target)
      // First use adopts the board this folder already kept beside it. The store
      // belongs to the same workspace, so this carries the folder's own cards
      // and can never pull in another folder's.
      let exists = true
      try {
        await fs.readText(target)
      } catch (err) {
        if (!isNotFound(err)) throw err
        exists = false
      }
      if (!exists && workspace && workspace.path) {
        try {
          const local = await fs.resolve(BOARD_FILE, { cwd: workspace.path })
          if (String(local) !== String(target)) {
            const text = await fs.readText(local)
            if (typeof text === 'string' && text.trim()) {
              // Re-check right before writing: another process can create the
              // store between the check and this write.
              let stillMissing = true
              try {
                await fs.readText(target)
                stillMissing = false
              } catch (err2) {
                if (!isNotFound(err2)) throw err2
              }
              if (stillMissing) {
                await fs.writeText(target, text, undefined, undefined, writePolicyFor(workspace))
              }
            }
          }
        } catch {
          // Nothing to adopt; the first save creates the store.
        }
      }
      return target
    } catch (err) {
      console.log(
        'dsh-kanban: Failed to resolve workspace board file ' + workspaceKey(workspace) + ': ' + ((err && err.message) || err),
      )
      return null
    }
  }
  const targetOf = async (workspace) => {
    const key = workspaceKey(workspace)
    if (fileTargets.has(key)) return fileTargets.get(key)
    const target = await resolveFile(workspace)
    if (target) fileTargets.set(key, target)
    return target
  }
  const persistedFlag = (workspace) => fileTargets.has(workspaceKey(workspace))

  // ---- Shared lists ----
  // The lane set lives once under the DSH home so a folder that never opened
  // this board still shows In PR and Cancelled; no card ever crosses folders.
  // Labels are described here too, because they are a shared vocabulary as
  // well; only the cards and their activity are per workspace.
  const lanesTarget = async () => {
    const fs = getFs()
    if (!fs) return null
    try {
      return await fs.resolve(LANES_FILE, { cwd: globalBoardDir() })
    } catch (err) {
      return null
    }
  }
  const laneKey = (column) => String((column && column.title) || '').trim().toLowerCase()
  const validLane = (column) => column && typeof column.title === 'string' && column.title.trim()
  const validLabel = (label) => label && typeof label.name === 'string' && label.name.trim()
  const readSharedLanes = async () => {
    const fs = getFs()
    const target = await lanesTarget()
    if (!fs || !target) return null
    try {
      const text = await fs.readText(target)
      if (typeof text !== 'string' || !text.trim()) return null
      const parsed = parseJson(text, null)
      if (!parsed || typeof parsed !== 'object') return null
      const columns = Array.isArray(parsed.columns) ? parsed.columns.filter(validLane) : []
      const labels = Array.isArray(parsed.labels) ? parsed.labels.filter(validLabel) : []
      if (!columns.length && !labels.length) return null
      return { columns, labels }
    } catch (err) {
      return null
    }
  }
  const mergeSharedLanes = (board, shared) => {
    if (!shared) return
    const columns = Array.isArray(shared.columns) ? shared.columns : []
    const have = new Set(board.columns.map(laneKey))
    for (const column of columns) {
      if (!validLane(column) || have.has(laneKey(column))) continue
      board.columns.push({ id: column.id && !board.columns.some((c) => c.id === column.id) ? column.id : nextId('c'), title: column.title })
      have.add(laneKey(column))
    }
    const labels = Array.isArray(shared.labels) ? shared.labels : []
    const names = new Set(board.labels.map((label) => String((label && label.name) || '').toLowerCase()))
    for (const label of labels) {
      const name = String(label.name).toLowerCase()
      if (!validLabel(label) || names.has(name)) continue
      board.labels.push({ name: label.name, color: normColor(label.color) })
      names.add(name)
    }
  }
  let sharedLanesWrites = Promise.resolve()
  const enqueueSharedLanes = (work) => {
    const run = sharedLanesWrites.then(work)
    sharedLanesWrites = run.then(() => {}, () => {})
    return run
  }
  const syncSharedLanes = async (session, board) => {
    const fs = getFs()
    const target = await lanesTarget()
    if (!fs || !target || !Array.isArray(board.columns)) return
    try {
      const stored = (await readSharedLanes()) || { columns: [], labels: [] }
      const byTitle = new Map(stored.columns.map((c) => [laneKey(c), { id: c.id, title: c.title }]))
      for (const column of board.columns) {
        if (!byTitle.has(laneKey(column))) byTitle.set(laneKey(column), { id: column.id, title: column.title })
      }
      const byName = new Map(stored.labels.map((l) => [String(l.name).toLowerCase(), { name: l.name, color: normColor(l.color) }]))
      for (const label of board.labels) {
        const name = String((label && label.name) || '').toLowerCase()
        if (!name || byName.has(name)) continue
        byName.set(name, { name: label.name, color: normColor(label.color) })
      }
      await fs.writeText(
        target,
        JSON.stringify({ columns: [...byTitle.values()], labels: [...byName.values()], updatedAt: new Date().toISOString() }, null, 2),
        undefined,
        undefined,
        // lanes.json sits in the shared root, so its write policy must be
        // resolved against that root, not against the folder being saved.
        writePolicyFor({ id: 'shared-lists', path: globalBoardDir() }, session),
      )
    } catch {
      // A shared-list write is best-effort: the board save must not fail with it.
    }
  }
  // ---- Board reads and writes ----

  // Copy to .dsh-kanban.json.<suffix>, keeping the original until the replacement is written.
  const backupFile = async (workspace, suffix, session) => {
    const fs = getFs()
    const target = await targetOf(workspace)
    if (!fs || !target) return null
    const key = workspaceKey(workspace)
    try {
      const text = await fs.readText(target)
      const backupTarget = await fs.resolve(BOARD_FILE + '.' + suffix, { cwd: storageRoot(workspace) })
      await fs.writeText(backupTarget, text, undefined, undefined, writePolicyFor(workspace, session))
      return backupTarget
    } catch (err) {
      console.log('dsh-kanban: Backup failed ' + key + ' (' + suffix + '): ' + ((err && err.message) || err))
      return null
    }
  }

  // Queue a one-time board warning and write it to the host log.
  const warn = (board, message) => {
    if (Array.isArray(board.warnings)) board.warnings.push(message)
    console.log('dsh-kanban: ' + message)
  }
  const takeWarnings = (board) => {
    const w = Array.isArray(board.warnings) ? board.warnings : []
    board.warnings = []
    return w
  }
  const timestamp = () => new Date().toISOString().replace(/[:.]/g, '-')

  const isNotFound = (err) => err && (err.code === 'ENOENT' || err.code === 'FS_NOT_FOUND' || err.message === 'ENOENT')

  // ---- One-time legacy board import ----
  // Older installs kept a board beside the workspace. Import it once, keep only
  // cards that are still open, and mark each one so a repeated scan cannot
  // duplicate it.
  // The active board is persisted as `.dsh-kanban.json`; treating that name as a
  // legacy source would re-import this board's own cards into itself.
  const LEGACY_BOARD_FILES = ['kanban.json']
  const legacyBoardText = async (workspace) => {
    const fs = getFs()
    if (!fs) return null
    for (const name of LEGACY_BOARD_FILES) {
      let target
      try {
        target = await fs.resolve(name, { cwd: workspace.path })
      } catch {
        continue
      }
      try {
        return { name, text: await fs.readText(target) }
      } catch (err) {
        // A read that fails for any reason other than "absent" means there is no
        // usable legacy source; the caller falls back to a fresh board.
        if (!isNotFound(err)) return null
      }
    }
    return null
  }
  const legacyTerminal = (columns, completedColumnId, columnId) => {
    const column = columns.find((c) => isObj(c) && String(c.id) === String(columnId))
    const title = column && typeof column.title === 'string' ? column.title.trim() : ''
    if (title && /^(done|cancelled|canceled|failed|completed)$/i.test(title)) return true
    return completedColumnId != null && String(columnId) === String(completedColumnId)
  }
  const importLegacyBoard = async (workspace, board, session) => {
    const found = await legacyBoardText(workspace)
    if (!found) return { ran: false, migrated: 0, skipped: 0 }
    let data
    try {
      data = JSON.parse(found.text)
    } catch {
      warn(board, 'Legacy board ' + found.name + ' is not valid JSON; nothing was imported')
      return { ran: true, migrated: 0, skipped: 0 }
    }
    const root = isObj(data) ? data : {}
    const legacyCards = Array.isArray(data) ? data : Array.isArray(root.cards) ? root.cards : []
    const legacyColumns = Array.isArray(root.columns) ? root.columns : []
    const legacyCompleted = typeof root.completedColumnId === 'string' ? root.completedColumnId : null
    const now = new Date().toISOString()
    // Labels survive the import; an existing name keeps the board colour.
    for (const label of Array.isArray(root.labels) ? root.labels : []) {
      const name = typeof label === 'string' ? label : isObj(label) ? label.name : null
      if (typeof name !== 'string' || !name || findLabel(board, name)) continue
      const color = isObj(label) && typeof label.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(label.color) ? label.color.toLowerCase() : '#94a3b8'
      board.labels.push({ name: name.slice(0, LABEL_LIMIT), color })
    }
    // Keep a card in its own lane when that lane still exists; otherwise dock it
    // in the first open column so it cannot land in a finished list.
    const laneFor = (columnId) => {
      const column = legacyColumns.find((c) => isObj(c) && String(c.id) === String(columnId))
      const title = column && typeof column.title === 'string' ? column.title.trim() : ''
      if (title) {
        const match = board.columns.find((c) => c.title.toLowerCase() === title.toLowerCase())
        if (match) return match
        if (!/^(done|cancelled|canceled|failed|completed)$/i.test(title)) {
          const created = { id: nextId('c'), title: title.slice(0, COLUMN_TITLE_LIMIT) }
          board.columns.push(created)
          return created
        }
        return null
      }
      return board.columns.find((c) => !isTerminalColumn(board, c)) || board.columns[0] || null
    }
    const commentsFor = (raw) => {
      const list = Array.isArray(raw) ? raw : []
      return list.map((comment) => {
        if (typeof comment === 'string') {
          const content = comment.trim()
          return content ? { id: nextId('m'), content: content.slice(0, COMMENT_LIMIT), source: 'legacy', createdAt: now } : null
        }
        if (!isObj(comment) || typeof comment.content !== 'string' || !comment.content.trim()) return null
        return {
          id: nextId('m'),
          content: comment.content.slice(0, COMMENT_LIMIT),
          source: typeof comment.source === 'string' && comment.source ? comment.source : 'legacy',
          createdAt: isCanonicalIso(comment.createdAt) ? comment.createdAt : now,
        }
      }).filter(Boolean)
    }
    const seen = new Set()
    let migrated = 0
    let skipped = 0
    for (const raw of legacyCards) {
      if (!isObj(raw)) { skipped += 1; continue }
      const legacyId = typeof raw.id === 'string' && raw.id ? raw.id : null
      const lane = laneFor(raw.columnId)
      if (!lane || legacyTerminal(legacyColumns, legacyCompleted, raw.columnId) || raw.legacyImported === true) {
        skipped += 1
        continue
      }
      if (legacyId && (seen.has(legacyId) || board.cards.some((card) => card.legacyId === legacyId))) {
        skipped += 1
        continue
      }
      if (legacyId) seen.add(legacyId)
      let id = legacyId && !board.cards.some((card) => card.id === legacyId) ? legacyId : nextId('k')
      while (board.cards.some((card) => card.id === id)) id = nextId('k')
      const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, TITLE_LIMIT) : 'Untitled card'
      const running = lane.title === ACTIVE_COLUMN_TITLE
      const card = {
        id,
        columnId: lane.id,
        title,
        note: typeof raw.note === 'string' ? raw.note.slice(0, NOTE_LIMIT) : '',
        label: typeof raw.label === 'string' && raw.label && findLabel(board, raw.label) ? raw.label : null,
        priority: normPriority(raw.priority) ?? null,
        dueDate: isDueDate(raw.dueDate) ? raw.dueDate : null,
        completedAt: null,
        createdAt: isCanonicalIso(raw.createdAt) ? raw.createdAt : now,
        createdBy: 'legacy',
        startedAt: running ? (isCanonicalIso(raw.startedAt) ? raw.startedAt : now) : null,
        lastHeartbeatAt: running ? (isCanonicalIso(raw.lastHeartbeatAt) ? raw.lastHeartbeatAt : now) : null,
        finishedAt: null,
        agentId: null,
        workerId: null,
        maxRuntimeMs: null,
        claimOwner: null,
        claimExpiresAt: null,
        claimToken: null,
        comments: commentsFor(raw.comments),
        images: [],
        legacyImported: true,
        legacyId,
      }
      board.cards.push(card)
      migrated += 1
    }
    for (const card of board.cards) {
      if (card.legacyImported !== true) continue
      bumpSeq(card.id)
      for (const comment of card.comments) bumpSeq(comment.id)
    }
    if (migrated > 0 || skipped > 0) {
      record(board, { cardId: null, type: 'board_migrated', source: 'system', meta: { file: found.name, migrated, skipped } })
    }
    return { ran: true, migrated, skipped }
  }

  // ---- Legacy shared-board migration ----
  // Older plugins kept one board for every folder. That file is partitioned
  // once, by evidence only: a card that names its repository goes to that
  // workspace's store, anything else is quarantined with a report. Nothing is
  // ever copied into every workspace, and nothing is ever deleted.
  let legacyMigration = null
  const readJsonSync = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }
  const writeJsonSync = (file, value) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
  }
  // The migration runs on the host fs so it can yield between records: a large
  // legacy board is read, partitioned and written without owning the loop.
  const readJsonAsync = async (file) => {
    try {
      const text = await getFs().readText(file)
      if (!text || !String(text).trim()) return null
      return JSON.parse(text)
    } catch {
      return null
    }
  }
  const writeJsonAsync = async (file, value, workspace) => {
    await getFs().writeText(
      file,
      JSON.stringify(value, null, 2) + '\n',
      undefined,
      undefined,
      writePolicyFor(workspace),
    )
  }
  // A trailing comma or period travels with a path written inside prose, so a
  // marker is cut at whitespace and then stripped of closing punctuation.
  const MARKER_TRAILING = /[,;:.)\]}"'>]+$/
  const REPO_MARKER = /\bRepo[ \t]+(\S+)/g
  const normalizedRoot = (value) => {
    const text = String(value == null ? '' : value).trim()
    if (!text || !isAbsolute(text)) return null
    let out = resolve(text)
    while (out.length > 1 && /[\\/]$/.test(out)) out = out.slice(0, -1)
    return out
  }
  // A path is "inside" a root when the relative path neither climbs out nor
  // reaches another drive; comparing path.relative keeps this separator-aware.
  const withinRoot = (candidate, root) => {
    if (candidate === root) return true
    const rel = relative(root, candidate)
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
  }
  const repoMarkers = (card) => {
    const text = [card && card.title, card && card.note, card && card.description]
      .filter((value) => typeof value === 'string')
      .join('\n')
    const found = []
    for (const match of text.matchAll(REPO_MARKER)) {
      const value = match[1].replace(MARKER_TRAILING, '')
      if (isAbsolute(value) && !found.includes(value)) found.push(value)
    }
    return found
  }
  const firstRoot = (record) => {
    for (const key of ['workspaceRoot', 'root', 'path', 'repositoryRoot']) {
      const value = record && typeof record[key] === 'string' ? record[key].trim() : ''
      if (value) return value
    }
    return ''
  }
  // Every root the board can learn about: the live registry, plus the records
  // this plugin wrote under workspaces/ in the shared root.
  const knownWorkspaceRoots = async () => {
    const roots = new Map()
    const add = (root, id) => {
      const normalized = normalizedRoot(root)
      if (!normalized || roots.has(normalized)) return
      const identity = typeof id === 'string' && id.trim() ? id.trim() : null
      roots.set(normalized, { root: normalized, id: identity })
    }
    const registry = getWorkspaceRegistry()
    let listed = []
    try {
      if (registry && typeof registry.list === 'function') listed = (await registry.list()) || []
    } catch {
      listed = []
    }
    for (const record of Array.isArray(listed) ? listed : []) add(firstRoot(record), record && record.id)
    try {
      const base = join(globalBoardDir(), 'workspaces')
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const record = readJsonSync(join(base, entry.name, 'workspace.json'))
        if (!record || typeof record !== 'object') continue
        add(firstRoot(record), record.id || entry.name)
      }
    } catch {
      // No recorded workspaces yet; the registry above is the whole evidence.
    }
    return roots
  }
  // One destination and one reason per card, or a null destination meaning the
  // evidence is not decisive and the card must be quarantined instead.
  const routeLegacyCard = (card, roots) => {
    const workspaceId = card && typeof card.workspaceId === 'string' ? card.workspaceId.trim() : ''
    const knownIds = new Set([...roots.values()].map((entry) => entry.id).filter(Boolean))
    if (workspaceId && knownIds.has(workspaceId)) {
      return { destination: workspaceKey({ id: workspaceId }), reason: 'workspace-id' }
    }
    const markers = repoMarkers(card)
    if (workspaceId && markers.length === 0) {
      // A stale id names no workspace here, and no repository backs it up.
      return { destination: null, reason: 'unknown-workspace-id:' + workspaceId }
    }
    if (markers.length === 0) return { destination: null, reason: 'no-repository' }
    const resolved = []
    for (const marker of markers) {
      const candidate = normalizedRoot(marker)
      if (candidate && !resolved.includes(candidate)) resolved.push(candidate)
    }
    if (resolved.length === 0) return { destination: null, reason: 'repository-path-unreadable:' + markers.join(',') }
    if (resolved.length > 1) return { destination: null, reason: 'multiple-repositories:' + resolved.join(',') }
    const candidate = resolved[0]
    const matches = [...roots.values()].filter((entry) => withinRoot(candidate, entry.root))
    if (matches.length === 0) return { destination: null, reason: 'repository-not-known:' + candidate }
    // The longest matching root wins, so a workspace nested inside another
    // keeps its own cards; only a tie between two identities is ambiguous.
    matches.sort((a, b) => b.root.length - a.root.length)
    const deepest = matches.filter((entry) => entry.root.length === matches[0].root.length)
    const identities = [...new Set(deepest.map((entry) => entry.id).filter(Boolean))]
    if (identities.length > 1) return { destination: null, reason: 'repository-ambiguous:' + candidate }
    if (!identities.length) {
      // A root recorded without an id still identifies the folder it names, so
      // it routes there instead of quarantining a card the evidence placed.
      return deepest[0].root
        ? { destination: workspaceKey({ path: deepest[0].root }), reason: 'repository-path:' + candidate }
        : { destination: null, reason: 'workspace-identity-unknown:' + candidate }
    }
    return { destination: workspaceKey({ id: identities[0] }), reason: 'repository:' + candidate }
  }
  const mergeLanesFrom = async (source) => {
    if (!source) return
    const columns = Array.isArray(source.columns) ? source.columns.filter((c) => c && typeof c.title === 'string' && c.title.trim()) : []
    const labels = Array.isArray(source.labels) ? source.labels.filter((l) => l && typeof l.name === 'string' && l.name.trim()) : []
    if (!columns.length && !labels.length) return
    const fs = getFs()
    const target = await lanesTarget()
    if (!fs || !target) return
    // Read and write through the host fs and the same policy as syncSharedLanes:
    // lanes.json sits in the shared root, so an unconditional writeJsonSync here
    // could clobber a list another workspace had just added.
    const stored = (await readSharedLanes()) || { columns: [], labels: [] }
    const byTitle = new Map()
    for (const column of Array.isArray(stored.columns) ? stored.columns : []) {
      if (column && typeof column.title === 'string') byTitle.set(laneKey(column), { id: column.id, title: column.title })
    }
    for (const column of columns) {
      const key = laneKey(column)
      if (byTitle.has(key)) continue
      const taken = new Set([...byTitle.values()].map((c) => c.id))
      byTitle.set(key, { id: column.id && !taken.has(column.id) ? column.id : nextId('c'), title: column.title })
    }
    const byName = new Map()
    for (const label of Array.isArray(stored.labels) ? stored.labels : []) {
      if (label && typeof label.name === 'string') byName.set(label.name.toLowerCase(), { name: label.name, color: normColor(label.color) })
    }
    for (const label of labels) {
      const name = label.name.toLowerCase()
      if (byName.has(name)) continue
      byName.set(name, { name: label.name, color: normColor(label.color) })
    }
    await fs.writeText(
      target,
      JSON.stringify({ columns: [...byTitle.values()], labels: [...byName.values()], updatedAt: new Date().toISOString() }, null, 2),
      undefined,
      undefined,
      writePolicyFor({ id: 'shared-lists', path: globalBoardDir() }),
    )
  }
  // One pass over a large legacy board must not stall the event loop: the
  // partition yields to the loop every so many cards.
  const yieldToLoop = () => new Promise((done) => setImmediate(done))
  const mergeCardsInto = async (file, cards, legacy, key) => {
    const fs = getFs()
    const stored = await readJsonAsync(file)
    const base = stored && typeof stored === 'object' ? stored : null
    const board = {
      schemaVersion: SCHEMA_VERSION,
      completedColumnId: base ? base.completedColumnId : legacy.completedColumnId,
      columns: Array.isArray(base && base.columns) ? base.columns : [],
      labels: Array.isArray(base && base.labels) ? base.labels : [],
      cards: Array.isArray(base && base.cards) ? base.cards : [],
      activities: Array.isArray(base && base.activities) ? base.activities : [],
      settings: base && base.settings ? base.settings : { retentionHours: normRetention(legacy.settings && legacy.settings.retentionHours) },
    }
    const columnIds = new Set(board.columns.map((column) => column.id))
    for (const column of legacy.columns) {
      if (columnIds.has(column.id) || board.columns.some((c) => laneKey(c) === laneKey(column))) continue
      board.columns.push({ id: column.id, title: column.title })
      columnIds.add(column.id)
    }
    const labelNames = new Set(board.labels.map((label) => String((label && label.name) || '').toLowerCase()))
    for (const label of legacy.labels) {
      const name = String(label.name).toLowerCase()
      if (labelNames.has(name)) continue
      board.labels.push({ name: label.name, color: normColor(label.color) })
      labelNames.add(name)
    }
    const completed = [base && base.completedColumnId, legacy.completedColumnId].find(
      (id) => id && columnIds.has(id),
    )
    if (completed) board.completedColumnId = completed
    const cardIds = new Set(board.cards.map((card) => card.id))
    let added = 0
    for (const [index, card] of cards.entries()) {
      if (index && index % 50 === 0) await yieldToLoop()
      if (cardIds.has(card.id)) continue
      board.cards.push(card)
      cardIds.add(card.id)
      added += 1
    }
    // An activity describes one card, so it belongs to the store that received
    // that card. Unioning the whole legacy log into every destination would put
    // another workspace's history in this store.
    const received = new Set(cards.map((card) => card && card.id))
    const activityIds = new Set(board.activities.map((activity) => activity.id))
    for (const activity of legacy.activities) {
      if (!received.has(activity && activity.cardId)) continue
      if (activityIds.has(activity.id)) continue
      board.activities.push(activity)
      activityIds.add(activity.id)
    }
    // Write through the host fs and the same policy every other board save
    // uses: a plain writeFileSync here could interleave with a save running
    // for the same store and drop the cards that save just added.
    await fs.writeText(
      file,
      JSON.stringify(board, null, 2),
      undefined,
      undefined,
      writePolicyFor({ id: key, path: dirname(file) }),
    )
    return added
  }
  const appendQuarantineReport = async (entries) => {
    if (!entries.length) return
    const file = join(boardsRoot(), QUARANTINE_DIR, QUARANTINE_REPORT)
    mkdirSync(dirname(file), { recursive: true })
    let existing = ''
    try {
      existing = readFileSync(file, 'utf8')
    } catch {
      existing = '# Legacy card quarantine\n\nCards recovered from a shared board whose repository could not be established with evidence.\nEach card is kept exactly as it was; resolve it by hand and move it into the right workspace store.\n\n'
    }
    const reported = new Set()
    for (const match of existing.matchAll(/^- (\S+) — /gm)) reported.add(match[1])
    const lines = []
    for (const entry of entries) {
      // Dedupe by card id, not by the whole line: a resumed pass may reach the
      // same card with a different reason, and the report must not grow a second
      // line for a card it already lists.
      if (reported.has(entry.id)) continue
      reported.add(entry.id)
      lines.push('- ' + entry.id + ' — ' + entry.reason)
    }
    if (!lines.length) return
    await getFs().writeText(
      file,
      existing.replace(/\n*$/, '\n') + lines.join('\n') + '\n',
      undefined,
      undefined,
      writePolicyFor({ id: 'quarantine', path: dirname(file) }),
    )
  }
  // The archive is written and verified before the journal says the pass is
  // complete; only then is the source removed. A crash anywhere leaves either
  // the source or a complete journal, never neither.
  const sameText = async (file, text) => {
    try {
      return (await getFs().readText(file)) === text
    } catch {
      return false
    }
  }
  const archiveLegacySource = async (source, archive, text) => {
    if (existsSync(archive)) {
      return (await sameText(archive, text))
        ? { ok: true, reason: 'legacy-board-already-archived' }
        : { ok: false, reason: 'archive-conflict' }
    }
    try {
      renameSync(source, archive)
      return { ok: true, reason: 'migrated' }
    } catch {
      // A rename across a boundary fails; the bytes are copied and verified,
      // and the caller drops the original only after the journal is complete.
      try {
        writeFileSync(archive, text)
      } catch {
        return { ok: false, reason: 'archive-failed' }
      }
      return (await sameText(archive, text))
        ? { ok: true, reason: 'migrated' }
        : { ok: false, reason: 'archive-mismatch' }
    }
  }
  const removeLegacySource = async (source, archive, text) => {
    // The archive is the record now; a leftover source is retried next run.
    if (!(await sameText(archive, text))) return false
    try {
      unlinkSync(source)
      return true
    } catch {
      return false
    }
  }
  const migrateLegacyBoard = async () => {
    const source = join(globalBoardDir(), BOARD_FILE)
    let text = ''
    try {
      text = await getFs().readText(source)
    } catch (err) {
      if (isNotFound(err)) return { ran: false, reason: 'no-legacy-board' }
      void err
      return { ran: false, reason: 'legacy-board-unreadable' }
    }
    if (!text.trim()) return { ran: false, reason: 'legacy-board-empty' }
    const parsed = parseBoardText(text)
    if (!parsed.ok) return { ran: false, reason: 'legacy-board-' + parsed.kind }
    const legacy = parsed.data
    const journalFile = join(boardsRoot(), LEGACY_JOURNAL)
    let journal = await readJsonAsync(journalFile)
    if (journal && journal.completedAt) {
      // The pass is already complete: finish the one step a crash can leave
      // behind (removing an archived source) instead of partitioning again.
      const archive = journal.archive || source + '.migrated-' + journal.stamp
      if (existsSync(source)) await removeLegacySource(source, archive, text)
      return { ran: true, moved: 0, quarantined: 0, archive, reason: 'already-complete' }
    }
    const stamp = journal && journal.source === source && journal.stamp ? journal.stamp : timestamp()
    // Decisions are journalled only after their destination accepted the cards
    // (see the merge loop below): a provisional entry written here would tell a
    // resumed pass that a card is routed while it is still missing from its store.
    const roots = await knownWorkspaceRoots()
    if (!roots.size) {
      // Partitioning without any evidence would quarantine every card, so the
      // pass is postponed until a workspace is known.
      return { ran: false, reason: 'no-workspace-roots' }
    }
    const recorded = journal && journal.source === source && journal.routed ? journal.routed : {}
    // A card is only settled in the quarantine when that store already holds it:
    // a crash between the decision and the write must route the card again.
    const heldQuarantine = new Set(
      ((await readJsonAsync(join(boardsRoot(), QUARANTINE_DIR, QUARANTINE_FILE)))?.cards ?? []).map(
        (card) => card && card.id,
      ),
    )
    const routed = { ...recorded }
    const byDestination = new Map()
    const quarantine = []
    for (const [index, card] of legacy.cards.entries()) {
      if (index && index % 50 === 0) await yieldToLoop()
      // A resumed pass trusts the decision it journalled last time and skips a
      // card that already reached its destination, so a crash between the
      // merge and the rename cannot re-route or re-merge anything.
      const prior = recorded[card.id]
      // A decision is trusted only once its merge is recorded: a crash between
      // the decision and the merge must route the card from evidence again.
      const priorSettled = prior && (prior.merged === true || (prior.destination === null && heldQuarantine.has(card.id)))
      // The journal stores the key of the store that took the card, so that key
      // is used as written. A raw workspace id (a journal edited by hand, or an
      // earlier build) is normalised only when no store exists under that name.
      const priorDestination = priorSettled && typeof prior.destination === 'string' && prior.destination
        ? existsSync(storeRootForKey(prior.destination))
          ? prior.destination
          : workspaceKey({ id: prior.destination })
        : priorSettled && prior.destination === null ? null : undefined
      const decision = priorDestination !== undefined
        ? { destination: priorDestination, reason: prior.reason }
        : routeLegacyCard(card, roots)
      routed[card.id] = { destination: decision.destination, reason: decision.reason }
      if (!decision.destination) {
        quarantine.push({ id: card.id, reason: decision.reason })
        continue
      }
      // The card is always grouped: a resumed pass must still hand the store the
      // activity log of the cards it already holds, and the merge dedupes cards.
      if (!byDestination.has(decision.destination)) byDestination.set(decision.destination, [])
      byDestination.get(decision.destination).push(card)
    }
    let moved = 0
    // Journal the whole plan before the first merge: a crash then still knows
    // every card's destination, and `merged` says which of them landed. The
    // source is only removed after every merge and the archive, so a resume
    // always has both the plan and the records it points at.
    const planned = { ...recorded }
    for (const [key, cards] of byDestination) {
      for (const card of cards) planned[card.id] = { destination: key, reason: routed[card.id].reason, merged: false }
    }
    await writeJsonAsync(journalFile, { version: 1, source, stamp, routed: planned }, { id: 'legacy-journal', path: boardsRoot() })
    for (const [key, cards] of byDestination) {
      moved += await mergeCardsInto(join(storeRootForKey(key), BOARD_FILE), cards, legacy, key)
      // A board this migration changed must not answer from a copy loaded before
      // the merge; the next read builds it from the store on disk.
      boards.delete(key)
      boardLoads.delete(key)
      for (const card of cards) planned[card.id] = { ...planned[card.id], merged: true }
      await writeJsonAsync(journalFile, { version: 1, source, stamp, routed: planned }, { id: 'legacy-journal', path: boardsRoot() })
    }
    if (quarantine.length) {
      const file = join(boardsRoot(), QUARANTINE_DIR, QUARANTINE_FILE)
      const kept = await readJsonAsync(file)
      // A resumed pass (or a second legacy board) must not replace the lists and
      // labels the quarantine store already holds: it only adds what is missing.
      const keptColumns = Array.isArray(kept && kept.columns) ? kept.columns : []
      const keptLabels = Array.isArray(kept && kept.labels) ? kept.labels : []
      const columns = keptColumns.length ? keptColumns : legacy.columns
      const labels = keptLabels.length ? keptLabels : legacy.labels
      const board = {
        schemaVersion: SCHEMA_VERSION,
        completedColumnId: kept && kept.completedColumnId ? kept.completedColumnId : legacy.completedColumnId,
        columns,
        labels,
        cards: Array.isArray(kept && kept.cards) ? kept.cards : [],
        activities: Array.isArray(kept && kept.activities) ? kept.activities : [],
        settings: { retentionHours: normRetention(legacy.settings && legacy.settings.retentionHours) },
      }
      const ids = new Set(board.cards.map((card) => card.id))
      const held = new Set()
      for (const card of legacy.cards) {
        if (!quarantine.some((entry) => entry.id === card.id)) continue
        held.add(card.id)
        if (ids.has(card.id)) continue
        board.cards.push(card)
        ids.add(card.id)
      }
      // The quarantine store holds these cards, so it also holds their history;
      // otherwise the evidence of what happened to them is lost with the source.
      const activityIds = new Set(board.activities.map((activity) => activity.id))
      for (const activity of legacy.activities) {
        if (!held.has(activity && activity.cardId) || activityIds.has(activity.id)) continue
        board.activities.push(activity)
        activityIds.add(activity.id)
      }
      await getFs().writeText(
        file,
        JSON.stringify(board, null, 2),
        undefined,
        undefined,
        writePolicyFor({ id: 'quarantine', path: join(boardsRoot(), QUARANTINE_DIR) }),
      )
      await appendQuarantineReport(quarantine)
    }
    await enqueueSharedLanes(async () => mergeLanesFrom(legacy))
    const archive = source + '.migrated-' + stamp
    const archived = await archiveLegacySource(source, archive, text)
    if (!archived.ok) {
      // The cards are safe in their stores, but the source is the only record of
      // the pass and must not be removed on a guess. The journal is left
      // unfinished so the next run retries the archive step and nothing else.
      return { ran: false, reason: archived.reason, moved, quarantined: quarantine.length }
    }
    await writeJsonAsync(
      journalFile,
      { version: 1, source, stamp, archive, completedAt: new Date().toISOString(), routed: planned },
      { id: 'legacy-journal', path: boardsRoot() },
    )
    await removeLegacySource(source, archive, text)
    return { ran: true, moved, quarantined: quarantine.length, archive, reason: archived.reason }
  }
  let legacyRun = null
  let legacyOutcome = null
  const ensureLegacyMigration = async () => {
    const settled = legacyOutcome
    const terminal = settled && (settled.ran === true
      || settled.reason === 'no-legacy-board' || settled.reason === 'legacy-board-empty')
    if (terminal) return settled
    if (settled) {
      // A deferred or failed pass may run again, but only when the evidence it
      // was missing could now exist: the root list is cheap to read, the board
      // is not.
      const roots = await knownWorkspaceRoots()
      if (!roots.size) return settled
    }
    if (!legacyRun) {
      legacyRun = migrateLegacyBoard()
        .catch((err) => {
          // The outcome is enough: a caller sees the reason, and a failure is not
          // a startup banner for every session in the company.
          legacyOutcome = { ran: false, reason: 'failed', error: String((err && err.message) || err) }
          return { ran: false, reason: 'failed' }
        })
        .then((outcome) => {
          legacyOutcome = outcome || { ran: false, reason: 'failed' }
          legacyRun = null
          return legacyOutcome
        })
    }
    return legacyRun
  }

  // Cache initialization promises; publish only after reads, migrations and defaults finish.
  const boardOf = async (workspace, session) => {
    const key = workspaceKey(workspace)
    const existing = boards.get(key)
    if (existing) return existing
    if (boardLoads.has(key)) return boardLoads.get(key)

    const load = (async () => {
      const board = {
        schemaVersion: SCHEMA_VERSION,
        completedColumnId: null,
        columns: [],
        labels: [],
        cards: [],
        activities: [],
        warnings: [],
        migration: { migrated: 0, skipped: 0 },
        settings: { retentionHours: 48 },
        readOnlyReason: null,
      }
      // One partition pass for a store written by an older plugin, before this
      // workspace reads anything, so no board can load half-migrated data. An
      // install that never had the shared board skips the check entirely.
      const shared = existsSync(join(globalBoardDir(), BOARD_FILE)) ? await ensureLegacyMigration() : null
      const fs = getFs()
      const target = await targetOf(workspace)
      let migrated = false
      let loadedBoard = false
      if (fs && target) {
        try {
          const text = await fs.readText(target)
          const parsed = parseBoardText(text)
          for (const w of parsed.warnings) warn(board, w)
          if (parsed.ok) {
            loadedBoard = true
            board.completedColumnId = parsed.data.completedColumnId
            board.columns = parsed.data.columns
            board.labels = parsed.data.labels
            board.cards = parsed.data.cards
            board.activities = parsed.data.activities
            // Retention is read from one normalized place, so a file written
            // before the setting existed and a live setRetention agree.
            board.settings = {
              retentionHours: normRetention(parsed.data.settings && parsed.data.settings.retentionHours),
            }
            migrated = parsed.migrated
            if (parsed.migrated) {
              const backup = await backupFile(workspace, 'bak-v' + parsed.fromVersion, session)
              if (!backup) {
                migrated = false
                board.readOnlyReason = 'Board migration backup failed; changes are disabled to protect the original file.'
                warn(board, board.readOnlyReason)
              }
            }
          } else {
            const suffix = parsed.kind === 'unsupported'
              ? 'unsupported-v' + parsed.version
              : 'corrupt-' + timestamp()
            const backup = await backupFile(workspace, suffix, session)
            if (parsed.kind === 'unsupported' || !backup) {
              board.readOnlyReason = parsed.kind === 'unsupported'
                ? 'Board was created by a newer plugin version; changes are disabled until the plugin is upgraded.'
                : 'Board backup failed; changes are disabled to protect the original file.'
              warn(board, board.readOnlyReason)
            }
          }
        } catch (err) {
          console.log('dsh-kanban: Failed to read board ' + key + ': ' + ((err && err.message) || err))
          if (!isNotFound(err)) {
            board.readOnlyReason = 'Board could not be read; changes are disabled to protect the existing file.'
            warn(board, board.readOnlyReason)
          }
        }
      }
      for (const col of board.columns) bumpSeq(col.id)
      for (const card of board.cards) {
        bumpSeq(card.id)
        for (const comment of card.comments) bumpSeq(comment.id)
      }
      for (const act of board.activities) bumpSeq(act.id)
      if (board.columns.length === 0) {
        for (const title of DEFAULT_COLUMNS) {
          const column = { id: nextId('c'), title }
          board.columns.push(column)
          if (!loadedBoard && title === 'Done') board.completedColumnId = column.id
        }
      }
      if (board.labels.length === 0) board.labels = DEFAULT_LABELS.map((l) => ({ ...l }))
      if (loadedBoard) {
        // A receipt belongs to the import moment; a persisted one would be
        // handed out again after every restart.
        board.migration = { migrated: 0, skipped: 0 }
        board.migrationPersisted = true
      }
      // A shared board partitioned on this load is reported to the caller, so a
      // migration does not look like an empty board.
      if (shared && shared.ran) {
        board.sharedBoard = {
          migrated: shared.moved ?? 0,
          quarantined: shared.quarantined ?? 0,
          archive: shared.archive ?? null,
        }
      }
      if (!loadedBoard && !board.readOnlyReason && fs && target) {
        const legacy = await importLegacyBoard(workspace, board, session)
        if (legacy.ran) {
          board.migration = { migrated: legacy.migrated, skipped: legacy.skipped }
          board.migrationPersisted = false
          // Writing the board is the marker that the scan happened, even when
          // nothing was imported: without it the next load has no file again
          // and repeats the import forever.
          migrated = true
        }
      }
      // Columns and labels are the shared vocabulary: every workspace shows the
      // same list set, loaded from the one lanes.json on every read.
      mergeSharedLanes(board, await readSharedLanes())
      seedBeatClock(board)
      boards.set(key, board)
      if (migrated && fs && target) {
        try {
          await save(workspace, session)
        } catch (err) {
          board.readOnlyReason = 'Migrated board could not be saved; changes are disabled to protect the original file.'
          warn(board, board.readOnlyReason)
        }
      }
      return board
    })()
    boardLoads.set(key, load)
    try {
      return await load
    } finally {
      boardLoads.delete(key)
    }
  }
  const save = async (workspace, session) => {
    const fs = getFs()
    const target = await targetOf(workspace)
    const key = workspaceKey(workspace)
    const board = boards.get(key)
    if (!fs || !target || !board) return false
    try {
      await fs.writeText(
        target,
        JSON.stringify({
          schemaVersion: SCHEMA_VERSION,
          completedColumnId: board.completedColumnId,
          columns: board.columns,
          labels: board.labels,
          cards: board.cards,
          activities: Array.isArray(board.activities) ? board.activities : [],
          settings: { retentionHours: retentionHoursOf(board) },
        }),
        undefined,
        undefined,
        writePolicyFor(workspace, session),
      )
      // The file now carries this board, including a pending migration receipt,
      // so the next load recognises the import as done.
      board.migrationPersisted = true
      await enqueueSharedLanes(() => syncSharedLanes(session, board))
      return true
    } catch (err) {
      console.log('dsh-kanban: Save failed ' + key + ': ' + ((err && err.message) || err))
      throw err
    }
  }

  // ---- Validation, lookup and serialization ----
  const str = (v, fb) => (typeof v === 'string' ? v : fb)

  // Clamp input to its limit and warn through the board warnings queue and host log
  // whenever truncation occurs, so content is never silently discarded.
  const clampText = (value, limit, field, board) => {
    const s = str(value, '')
    if (s.length <= limit) return s
    warn(board, field + ' truncated to ' + limit + ' characters')
    return s.slice(0, limit)
  }

  const PRIORITIES = ['high', 'medium', 'low']
  const normPriority = (v) => (typeof v === 'string' && PRIORITIES.includes(v) ? v : undefined)
  const normColor = (v) => (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : undefined)
  const findCard = (b, id) => b.cards.find((c) => c.id === id)
  const findColumn = (b, id) => b.columns.find((c) => c.id === id)
  const findLabel = (b, name) => b.labels.find((l) => l.name === name)

  const cloneBoard = (b) => {
    const now = Date.now()
    return {
    completedColumnId: b.completedColumnId,
    columns: b.columns.map((c) => ({ id: c.id, title: c.title })),
    labels: b.labels.map((l) => ({ name: l.name, color: l.color })),
    cards: b.cards.map((c) => ({
      id: c.id,
      columnId: c.columnId,
      title: c.title,
      note: c.note ?? '',
      label: c.label ?? null,
      priority: c.priority ?? null,
      dueDate: c.dueDate,
      completedAt: c.completedAt,
      createdAt: typeof c.createdAt === 'string' ? c.createdAt : null,
      createdBy: typeof c.createdBy === 'string' ? c.createdBy : null,
      startedAt: c.startedAt ?? null,
      lastHeartbeatAt: c.lastHeartbeatAt ?? null,
      finishedAt: c.finishedAt ?? null,
      agentId: c.agentId ?? null,
      workerId: c.workerId ?? null,
      maxRuntimeMs: c.maxRuntimeMs ?? null,
      claimOwner: c.claimOwner ?? null,
      claimExpiresAt: c.claimExpiresAt ?? null,
      claimToken: c.claimToken ?? null,
      legacyImported: c.legacyImported === true,
      // The runtime budget only means something for a card that is running.
      overrun: cardOverrun(b, c, now),
      images: c.images.map(imageRef),
      comments: Array.isArray(c.comments)
        ? c.comments.map((comment) => ({
            id: comment.id,
            content: comment.content,
            source: comment.source,
            createdAt: comment.createdAt,
          }))
        : [],
    })),
    activities: Array.isArray(b.activities) ? b.activities.map((a) => ({ ...a })) : [],
    settings: { retentionHours: retentionHoursOf(b) },
    retentionHours: retentionHoursOf(b),
    }
  }
  const summaryOfClone = (clone, at = Date.now()) => ({
    completedColumnId: clone.completedColumnId,
    columns: clone.columns.map((c) => ({
      id: c.id,
      title: c.title,
      count: clone.cards.filter((k) => k.columnId === c.id).length,
    })),
    labels: clone.labels.map((l) => ({ name: l.name, color: l.color })),
    retentionHours: normRetention(clone.retentionHours),
    cards: clone.cards.map((c) => ({
      id: c.id,
      columnId: c.columnId,
      title: c.title,
      label: c.label ?? null,
      priority: c.priority ?? null,
      dueDate: c.dueDate,
      completedAt: c.completedAt,
      startedAt: c.startedAt,
      lastHeartbeatAt: c.lastHeartbeatAt,
      finishedAt: c.finishedAt,
      agentId: c.agentId,
      workerId: c.workerId,
      maxRuntimeMs: c.maxRuntimeMs ?? null,
      claimOwner: c.claimOwner ?? null,
      claimExpiresAt: c.claimExpiresAt ?? null,
      claimToken: c.claimToken ?? null,
      legacyImported: c.legacyImported === true,
      overrun: cardOverrun(clone, c, at),
      commentCount: c.comments.length,
      imageCount: c.images.length,
      comments: c.comments.map((comment) => ({ content: comment.content, createdAt: comment.createdAt })),
    })),
  })

  // Append a read-only activity event, persisted with the board.
  const record = (board, ev) => {
    if (!Array.isArray(board.activities)) board.activities = []
    board.activities.push({
      id: nextId('e'),
      ts: new Date().toISOString(),
      ...ev,
    })
    if (board.activities.length > ACTIVITY_LIMIT) {
      board.activities.splice(0, board.activities.length - ACTIVITY_LIMIT)
    }
  }

  // A heartbeat is the visible sign that someone is still working the card;
  // one per card per minute keeps the drawer readable without losing freshness.
  // The last heartbeat per card is kept in a map seeded from the activity log:
  // both the heartbeat path and noteHeartbeat used to scan and copy the whole
  // 5000-entry log on every mutation just to find the newest line for one card.
  const beatClock = new WeakMap()
  const beatsOf = (board) => {
    let map = beatClock.get(board)
    if (!map) {
      map = new Map()
      beatClock.set(board, map)
    }
    return map
  }
  const lastBeatMs = (board, cardId) => beatsOf(board).get(cardId)
  const setLastBeat = (board, cardId, ms) => beatsOf(board).set(cardId, ms)
  const seedBeatClock = (board) => {
    for (const ev of Array.isArray(board.activities) ? board.activities : []) {
      if (!ev || ev.type !== 'heartbeat' || !ev.cardId) continue
      const at = Date.parse(ev.meta && ev.meta.at ? ev.meta.at : ev.ts)
      if (!Number.isFinite(at)) continue
      const known = beatsOf(board).get(ev.cardId)
      if (!Number.isFinite(known) || at > known) beatsOf(board).set(ev.cardId, at)
    }
  }
  const noteHeartbeat = (board, card, actor, action) => {
    const now = Date.now()
    const lastAt = lastBeatMs(board, card.id)
    if (Number.isFinite(lastAt) && now - lastAt < 60000) return
    setLastBeat(board, card.id, now)
    record(board, { cardId: card.id, type: 'heartbeat', source: actor, meta: { at: new Date(now).toISOString(), action } })
  }

  // Finished cards are the ones that pile up; the owner chooses how long they
  // stay. A card in a terminal lane is dropped once it is older than the
  // configured window, and a card that cannot be dated is always kept.
  const RETENTION_DEFAULT_HOURS = 48
  const TERMINAL_LANE = /^(done|completed|cancelled|canceled|failed|blocked)$/i
  const normRetention = (value) => (Number.isInteger(value) && value >= 1 && value <= 24 * 30 ? value : RETENTION_DEFAULT_HOURS)
  // settings is the stored field; retentionHours is the clone's flat copy. Read
  // either, so a loaded board, a clone and a default all agree.
  const retentionHoursOf = (board) =>
    normRetention(board ? (board.settings ? board.settings.retentionHours : board.retentionHours) : RETENTION_DEFAULT_HOURS)
  const cardAgeMs = (card) => {
    for (const stamp of [card.completedAt, card.finishedAt, card.updatedAt, card.createdAt]) {
      const at = Date.parse(stamp || '')
      if (Number.isFinite(at)) return at
    }
    return null
  }
  const retainCard = (board, card, cutoff) => {
    const lane = board.columns.find((column) => column.id === card.columnId)
    if (!lane || !TERMINAL_LANE.test(lane.title)) return true
    const age = cardAgeMs(card)
    return age === null || age > cutoff
  }
  // A sweep must be recoverable: the removed cards go into an archive next to
  // the board before the board file loses them.
  const archiveCards = async (workspace, cards, hours) => {
    const fs = getFs()
    const target = await targetOf(workspace)
    if (!fs || !target || !cards.length) return false
    const path = join(dirname(target), 'board-archive.json')
    try {
      let entries = []
      try {
        const text = await fs.readText(path)
        const parsed = typeof text === 'string' && text.trim() ? parseJson(text, []) : []
        if (Array.isArray(parsed)) entries = parsed
      } catch {
        entries = []
      }
      const removedAt = new Date().toISOString()
      for (const card of cards) entries.push({ removedAt, hours, card })
      // Bounded: the newest 500 removed cards are enough to recover a mistake
      // without turning the archive into a second board.
      await fs.writeText(path, JSON.stringify(entries.slice(-500)), undefined, undefined, writePolicyFor({ id: 'shared-board', path: globalBoardDir() }))
      return true
    } catch {
      return false
    }
  }

  const pruneFinishedCards = (board) => {
    const hours = retentionHoursOf(board)
    const cutoff = Date.now() - hours * 60 * 60 * 1000
    const before = board.cards.length
    board.cards = board.cards.filter((card) => retainCard(board, card, cutoff))
    const removed = before - board.cards.length
    if (removed > 0) record(board, { cardId: null, type: 'board_retention', source: 'system', meta: { removed, hours } })
    return removed
  }

  // ---- Core operations shared by agent tools and browser HTTP ----
  const READ_METHODS = new Set(['get', 'getCard', '_getImage'])
  const dispatchUnlocked = async (workspace, method, args, source, session) => {
    const board = await boardOf(workspace, session)
    const a = args || {}
    const actor = source === 'agent' ? 'agent' : 'human'
    const persisted = () => persistedFlag(workspace)
    const result = (extra) => ({ board: cloneBoard(board), persisted: persisted(), imageLimits: imageLimits(), warnings: takeWarnings(board), ...extra })
    if (!READ_METHODS.has(method) && board.readOnlyReason) {
      return result({ error: board.readOnlyReason })
    }

    switch (method) {
      case 'get': {
        if (a.query !== undefined && (typeof a.query !== 'string' || a.query.length > 200)) return result({ error: 'Search query must be at most 200 characters' })
        // Retention is applied to the returned clone only: a read must never
        // drop a card from the shared board (the write paths sweep and save).
        const copy = cloneBoard(board)
        copy.cards = copy.cards.filter((card) => matchCardSearch(card, a.query))
        // The import receipt belongs to the read that triggered it; later reads
        // of the same cached board report nothing left to migrate.
        const migration = board.migration ?? { migrated: 0, skipped: 0 }
        // Hand the receipt out once, and only clear it when the marker that it
        // came from reached the disk; otherwise the import would re-run.
        if (board.migrationPersisted) board.migration = { migrated: 0, skipped: 0 }
        return result({ board: copy, message: 'Board loaded', migrated: migration.migrated, skipped: migration.skipped })
      }

      case '_getImage': {
        const card = findCard(board, a.id)
        const image = card?.images.find((item) => item.attachmentId === a.attachmentId)
        return image ? { image: imageRef(image) } : { error: 'Image not found on this card' }
      }

      case '_addImage': {
        const card = findCard(board, a.id)
        if (!card) return result({ error: 'Card not found: ' + str(a.id, '') })
        if (!persisted()) return result({ error: 'Images require persistent workspace storage' })
        if (!validImageRef(a.image)) return result({ error: 'Invalid image reference' })
        if (card.images.some((image) => image.attachmentId === a.image.attachmentId)) return result({ message: 'Image already added' })
        if (card.images.length >= MAX_CARD_IMAGES) return result({ error: 'A card can contain at most ' + MAX_CARD_IMAGES + ' images' })
        card.images.push(imageRef(a.image))
        record(board, { cardId: card.id, type: 'card_image_added', source: actor })
        if (!await save(workspace, session)) throw new Error('Image association could not be persisted')
        return result({ message: 'Image added' })
      }

      case 'removeImage': {
        const card = findCard(board, a.id)
        if (!card) return result({ error: 'Card not found: ' + str(a.id, '') })
        if (!persisted()) return result({ error: 'Images require persistent workspace storage' })
        const index = card.images.findIndex((image) => image.attachmentId === a.attachmentId)
        if (index < 0) return result({ error: 'Image not found on this card' })
        card.images.splice(index, 1)
        // DSH objects may be shared by other cards and conversations.
        record(board, { cardId: card.id, type: 'card_image_removed', source: actor })
        if (!await save(workspace, session)) throw new Error('Image removal could not be persisted')
        return result({ message: 'Image removed' })
      }

      case 'getCard': {
        const card = cloneBoard(board).cards.find((c) => c.id === str(a.id, ''))
        if (!card) return { warnings: takeWarnings(board), error: 'Card not found: ' + str(a.id, '') }
        return { card, completedColumnId: board.completedColumnId, warnings: takeWarnings(board) }
      }

      case 'addCard': {
        if (a.dueDate !== undefined && a.dueDate !== null && a.dueDate !== '' && !isDueDate(a.dueDate)) return result({ error: 'Due date must be a real calendar date in YYYY-MM-DD format' })
        const timingError = timingInputError(a)
        if (timingError) return result({ error: timingError })
        const col = findColumn(board, str(a.columnId, '')) || board.columns[0]
        if (!col) return result({ error: 'No list available' })
        const label = typeof a.label === 'string' ? clampText(a.label, LABEL_LIMIT, 'Label', board) : undefined
        if (label && !findLabel(board, label)) return result({ error: 'Label not found: ' + label })
        const createdAt = new Date().toISOString()
        const card = {
          id: nextId('k'),
          columnId: col.id,
          title: clampText(a.title, TITLE_LIMIT, 'Title', board) || 'Untitled card',
          note: clampText(a.note, NOTE_LIMIT, 'Note', board),
          label,
          priority: normPriority(a.priority),
          dueDate: a.dueDate || null,
          createdAt,
          createdBy: actor,
          startedAt: null,
          lastHeartbeatAt: null,
          finishedAt: null,
          agentId: null,
          workerId: null,
          comments: [],
          maxRuntimeMs: null,
          claimOwner: null,
          claimExpiresAt: null,
          claimToken: null,
          images: [],
        }
        applyTiming(a, card)
        // A card created straight into the working column starts now; one created
        // already finished carries the same instant as its completion time.
        if (col.title === ACTIVE_COLUMN_TITLE) {
          if (!card.startedAt) card.startedAt = createdAt
          if (!card.lastHeartbeatAt) card.lastHeartbeatAt = createdAt
        }
        card.completedAt = col.id === board.completedColumnId ? card.createdAt : null
        if (col.id === board.completedColumnId) card.finishedAt = card.finishedAt || card.completedAt
        board.cards.push(card)
        record(board, {
          cardId: card.id,
          type: 'card_created',
          source: actor,
          meta: {
            title: card.title,
            column: col.title,
            label: card.label ?? null,
            priority: card.priority ?? null,
            dueDate: card.dueDate,
          },
        })
        await save(workspace, session)
        return result({ cardId: card.id, message: 'Card added to "' + col.title + '"' })
      }

      case 'updateCard': {
        if (a.dueDate !== undefined && a.dueDate !== null && a.dueDate !== '' && !isDueDate(a.dueDate)) return result({ error: 'Due date must be a real calendar date in YYYY-MM-DD format' })
        const timingError = timingInputError(a)
        if (timingError) return result({ error: timingError })
        const card = findCard(board, str(a.id, ''))
        if (card) {
          const nextLabel = typeof a.label === 'string' ? clampText(a.label, LABEL_LIMIT, 'Label', board) : undefined
          if (nextLabel && !findLabel(board, nextLabel)) return result({ error: 'Label not found: ' + nextLabel })
          // A runtime budget is a positive number of milliseconds, or null to clear it.
          if (a.maxRuntimeMs !== undefined && a.maxRuntimeMs !== null
            && (!Number.isSafeInteger(a.maxRuntimeMs) || a.maxRuntimeMs <= 0)) {
            return result({ error: 'Card maxRuntimeMs must be a positive integer' })
          }
          // Timing fields follow the column, not the caller: a start only belongs
          // to a working card and a finish only to a completed one, or the elapsed
          // and stale values the board route reads would describe a false state.
          if (a.startedAt !== undefined && a.startedAt !== null) {
            const col = findColumn(board, card.columnId)
            if (!col || col.title !== ACTIVE_COLUMN_TITLE) return result({ error: 'startedAt can only be set on a card in "' + ACTIVE_COLUMN_TITLE + '"' })
          }
          if (a.finishedAt !== undefined && a.finishedAt !== null) {
            if (!isTerminalColumn(board, findColumn(board, card.columnId))) return result({ error: 'finishedAt can only be set on a card in a terminal list' })
          }
          const before = {
            title: card.title,
            note: card.note,
            label: card.label ?? null,
            priority: card.priority ?? null,
            dueDate: card.dueDate,
            maxRuntimeMs: card.maxRuntimeMs ?? null,
            timing: timingSnapshot(card),
          }
          if (typeof a.title === 'string') card.title = clampText(a.title, TITLE_LIMIT, 'Title', board) || card.title
          if (typeof a.note === 'string') card.note = clampText(a.note, NOTE_LIMIT, 'Note', board)
          if (typeof a.label === 'string') card.label = nextLabel || undefined
          if (typeof a.priority === 'string') card.priority = normPriority(a.priority)
          if (a.dueDate !== undefined) card.dueDate = a.dueDate || null
          if (a.maxRuntimeMs !== undefined) card.maxRuntimeMs = a.maxRuntimeMs
          applyTiming(a, card)
          const after = {
            title: card.title,
            note: card.note,
            label: card.label ?? null,
            priority: card.priority ?? null,
            dueDate: card.dueDate,
            maxRuntimeMs: card.maxRuntimeMs ?? null,
            timing: timingSnapshot(card),
          }
          if (after.title !== before.title) {
            record(board, { cardId: card.id, type: 'card_title_changed', source: actor, field: 'title', from: before.title, to: after.title })
          }
          if (after.note !== before.note) {
            record(board, { cardId: card.id, type: 'card_note_changed', source: actor, field: 'note' })
          }
          if (after.label !== before.label) {
            record(board, { cardId: card.id, type: 'card_label_changed', source: actor, field: 'label', from: before.label, to: after.label })
          }
          if (after.dueDate !== before.dueDate) {
            record(board, { cardId: card.id, type: 'card_due_date_changed', source: actor, field: 'dueDate', from: before.dueDate, to: after.dueDate })
          }
          if (after.priority !== before.priority) {
            record(board, { cardId: card.id, type: 'card_priority_changed', source: actor, field: 'priority', from: before.priority, to: after.priority })
          }
          if (after.maxRuntimeMs !== before.maxRuntimeMs) {
            record(board, { cardId: card.id, type: 'card_runtime_budget_changed', source: actor, field: 'maxRuntimeMs', from: before.maxRuntimeMs, to: after.maxRuntimeMs })
          }
          const changedTiming = Object.keys(after.timing).filter((field) => after.timing[field] !== before.timing[field])
          if (changedTiming.length > 0) {
            record(board, { cardId: card.id, type: 'card_timing_changed', source: actor, meta: { fields: changedTiming } })
          }
          noteHeartbeat(board, card, actor, 'update')
          await save(workspace, session)
        }
        return card
          ? result({ message: 'Card updated' })
          : result({ error: 'Card not found: ' + str(a.id, '') })
      }

      case 'addComment': {
        const card = findCard(board, str(a.id, ''))
        if (!card) return result({ error: 'Card not found: ' + str(a.id, '') })
        const content = str(a.content, '').trim()
        if (!content) return result({ error: 'Comment content required' })
        if (content.length > COMMENT_LIMIT) return result({ error: 'Comment exceeds ' + COMMENT_LIMIT + ' characters' })
        const comment = {
          id: nextId('m'),
          content,
          source: actor,
          createdAt: new Date().toISOString(),
        }
        card.comments.push(comment)
        record(board, { cardId: card.id, type: 'card_comment_added', source: actor, meta: { title: card.title } })
        await save(workspace, session)
        return result({ message: 'Comment added' })
      }

      case 'deleteCard': {
        const id = str(a.id, '')
        const card = findCard(board, id)
        if (!card) return result({ error: 'Card not found: ' + id })
        board.cards = board.cards.filter((c) => c.id !== id)
        record(board, { cardId: id, type: 'card_deleted', source: actor, meta: { title: card.title } })
        await save(workspace, session)
        return result({ message: 'Card deleted' })
      }

      case 'moveCard': {
        const card = findCard(board, str(a.id, ''))
        const target = findColumn(board, str(a.columnId, ''))
        if (!card || !target) return result({ error: 'Card or list not found' })
        const fromCol = findColumn(board, card.columnId)
        const fromTitle = fromCol ? fromCol.title : String(card.columnId)
        const changedColumn = card.columnId !== target.id
        const terminal = isTerminalColumn(board, target)
        board.cards = board.cards.filter((c) => c.id !== card.id)
        const at = new Date().toISOString()
        const entering = changedColumn ? target.title : null
        if (changedColumn) card.completedAt = target.id === board.completedColumnId ? at : null
        card.columnId = target.id
        if (entering === ACTIVE_COLUMN_TITLE) {
          if (!card.startedAt) card.startedAt = at
          card.lastHeartbeatAt = at
        } else if (entering === OPEN_COLUMN_TITLE) {
          card.startedAt = null
          card.lastHeartbeatAt = null
        } else if (entering && !terminal) {
          // A card parked in Review or Blocked is not running, so its clock stops
          // here; it restarts only when work resumes in the active column.
          card.startedAt = null
          card.lastHeartbeatAt = null
        }
        if (changedColumn) {
          // `completedAt` is the completion column's own field and validation
          // keeps it there; `finishedAt` is what stops the clock for any column
          // that ends a card.
          card.finishedAt = terminal ? card.completedAt ?? at : null
        }
        if (terminal) {
          const hadClaim = card.claimOwner != null || card.claimExpiresAt != null || card.claimToken != null
          card.claimOwner = null
          card.claimExpiresAt = null
          card.claimToken = null
          if (hadClaim) record(board, { cardId: card.id, type: 'card_claim_cleared', source: actor })
        }
        const inCol = board.cards.filter((c) => c.columnId === target.id)
        const toIndex = typeof a.toIndex === 'number' && Number.isFinite(a.toIndex)
          ? Math.max(0, Math.min(Math.floor(a.toIndex), inCol.length))
          : inCol.length
        const anchor = inCol[toIndex]
        if (anchor) board.cards.splice(board.cards.indexOf(anchor), 0, card)
        else board.cards.push(card)
        if (changedColumn) {
          record(board, { cardId: card.id, type: 'card_moved', source: actor, field: 'columnId', from: fromTitle, to: target.title, meta: { title: card.title } })
          // A move is work on the card even when no clock was running yet; the
          // one-line-per-minute window keeps the log readable.
          noteHeartbeat(board, card, actor, 'move')
        }
        await save(workspace, session)
        return result({ message: 'Moved to "' + target.title + '"' })
      }

      case 'claim': {
        const id = str(a.cardId ?? a.id, '')
        const card = findCard(board, id)
        if (!card) return result({ error: 'Card not found: ' + id })
        const owner = typeof a.owner === 'string' ? a.owner.trim() : ''
        if (!owner) return result({ error: 'Claim owner required' })
        const ttl = a.ttlMs === undefined || a.ttlMs === null ? DEFAULT_CLAIM_TTL_MS : a.ttlMs
        if (!Number.isSafeInteger(ttl) || ttl <= 0) return result({ error: 'Claim ttlMs must be a positive integer' })
        if (isTerminalColumn(board, findColumn(board, card.columnId))) return result({ error: 'Card is finished; a claim is refused' })
        const now = Date.now()
        if (claimIsLive(card, now) && card.claimOwner !== owner) {
          return result({
            error: 'Card is claimed by ' + card.claimOwner + ' until ' + new Date(card.claimExpiresAt).toISOString(),
            card: cloneBoard(board).cards.find((c) => c.id === card.id),
          })
        }
        if (claimIsLive(card, now) && card.claimOwner === owner) {
          // The holder asking again keeps the lease it already has: a rotated
          // token would invalidate the heartbeat a live worker is holding.
          return result({
            cardId: card.id,
            card: cloneBoard(board).cards.find((c) => c.id === card.id),
            claimToken: card.claimToken,
            claimExpiresAt: card.claimExpiresAt,
            message: 'Card is already claimed by ' + owner + '; the existing lease stands',
          })
        }
        card.claimOwner = owner
        card.claimToken = randomUUID()
        card.claimExpiresAt = now + ttl
        record(board, { cardId: card.id, type: 'card_claimed', source: actor, meta: { owner, expiresAt: new Date(card.claimExpiresAt).toISOString() } })
        if (!(await save(workspace, session))) {
          return result({ error: 'Claim could not be saved; the card keeps its previous lease' })
        }
        return result({
          cardId: card.id,
          card: cloneBoard(board).cards.find((c) => c.id === card.id),
          claimToken: card.claimToken,
          claimExpiresAt: card.claimExpiresAt,
          message: 'Card claimed by ' + owner,
        })
      }

      case 'heartbeat': {
        const id = str(a.cardId ?? a.id, '')
        const card = findCard(board, id)
        if (!card) return result({ error: 'Card not found: ' + id })
        if (card.completedAt !== null || card.columnId === board.completedColumnId) {
          return result({
            cardId: card.id,
            card: cloneBoard(board).cards.find((c) => c.id === card.id),
            message: 'Card is finished; heartbeat ignored',
          })
        }
        // Only a card that is actually running has a clock to move: a parked card
        // would otherwise report a heartbeat with no start behind it.
        const heartbeatColumn = findColumn(board, card.columnId)
        if (!heartbeatColumn || heartbeatColumn.title !== ACTIVE_COLUMN_TITLE) {
          return result({ error: 'Card is not in "' + ACTIVE_COLUMN_TITLE + '"; heartbeat ignored' })
        }
        const at = a.at === undefined || a.at === null ? new Date().toISOString() : a.at
        if (!isCanonicalIso(at)) return result({ error: 'Card lastHeartbeatAt must be an ISO timestamp' })
        // A refused heartbeat must leave the card untouched: validate the lease
        // first, then move the clock.
        if (a.claimToken !== undefined && a.claimToken !== null && card.claimToken !== a.claimToken) {
          return result({ error: 'Heartbeat claim token does not match the current holder' })
        }
        // A claim lives only as long as its holder keeps proving it: a
        // heartbeat carrying the token renews the lease, and any other
        // token is refused rather than silently taking the card over. The
        // lease is validated before the clock moves, so a refusal is inert.
        const renewing = a.claimToken !== undefined && a.claimToken !== null
        const ttl = a.ttlMs === undefined || a.ttlMs === null ? DEFAULT_CLAIM_TTL_MS : a.ttlMs
        if (renewing && (!Number.isSafeInteger(ttl) || ttl <= 0)) {
          return result({ error: 'Claim ttlMs must be a positive integer' })
        }
        const previousHeartbeatAt = card.lastHeartbeatAt
        const previousClaimExpiresAt = card.claimExpiresAt
        card.lastHeartbeatAt = at
        if (renewing) card.claimExpiresAt = Date.now() + ttl
        // A heartbeat is the card's own log line: the drawer shows the last 20.
        // Rapid beats collapse into one line per minute so the log stays readable.
        // A missing or unreadable stamp means "no beat yet", not "a beat just now":
        // record it, otherwise a card whose last line cannot be dated never beats.
        const previousBeat = lastBeatMs(board, card.id)
        const beatDelta = Number.isFinite(previousBeat) ? Date.now() - previousBeat : NaN
        const beatNow = !Number.isFinite(beatDelta) || beatDelta >= 60000
        // Only the line this heartbeat wrote is rolled back: activities added
        // by another caller while the save was in flight must survive a refusal.
        let beatId = null
        if (beatNow) {
          record(board, { cardId: card.id, type: 'heartbeat', source: actor, meta: { at, claimRenewed: renewing } })
          beatId = board.activities[board.activities.length - 1]?.id ?? null
          setLastBeat(board, card.id, Date.now())
        }
        // A save that throws is a refused heartbeat too: the card must go back
        // to what the caller had rather than keep a clock the file never saw.
        let saved = false
        try {
          saved = await save(workspace, session)
        } catch {
          saved = false
        }
        if (!saved) {
          // The file is the truth after a refused write, so read it back instead
          // of writing a rollback: a second write can itself fail, and then the
          // drawer, this call and the next load would each believe something
          // different. Nothing this call wrote survives the reload.
          try {
            const fs = getFs()
            const target = await targetOf(workspace)
            if (!fs || !target) throw new Error('no board file to read back')
            const fresh = parseJson(await fs.readText(target), null)
        if (!fresh || typeof fresh !== 'object') throw new Error('board file is not readable JSON')
            if (Array.isArray(fresh.cards)) board.cards = fresh.cards
            if (Array.isArray(fresh.columns)) board.columns = fresh.columns
            if (fresh.labels && typeof fresh.labels === 'object') board.labels = fresh.labels
            if (Array.isArray(fresh.activities)) board.activities = fresh.activities
            if (fresh.settings && typeof fresh.settings === 'object') board.settings = fresh.settings
          } catch {
            card.lastHeartbeatAt = previousHeartbeatAt
            card.claimExpiresAt = previousClaimExpiresAt
            setLastBeat(board, card.id, previousBeat)
          }
          return result({ error: 'Heartbeat could not be saved; the card was not changed' })
        }
        return result({
          cardId: card.id,
          card: cloneBoard(board).cards.find((c) => c.id === card.id),
          message: 'Heartbeat recorded',
        })
      }

      case 'sweepCards': {
        const hours = retentionHoursOf(board)
        const cutoff = Date.now() - hours * 60 * 60 * 1000
        const doomed = board.cards.filter((card) => !retainCard(board, card, cutoff))
        if (doomed.length > 0 && !(await archiveCards(workspace, doomed, hours))) {
          return result({ error: 'Could not archive the finished cards; nothing was removed' })
        }
        const before = board.cards.length
        pruneFinishedCards(board)
        const removed = before - board.cards.length
        if (removed > 0) await save(workspace, session)
        return result({
          removed,
          message: removed
            ? 'Removed ' + removed + ' finished card(s) older than the retention window'
            : 'No finished card was old enough to remove',
        })
      }

      case 'setRetention': {
        const hours = a.hours
        if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 30) {
          return result({ error: 'Retention must be a whole number of hours between 1 and 720' })
        }
        board.settings = { ...(board.settings || {}), retentionHours: hours }
        await save(workspace, session)
        return result({ message: 'Finished cards are now kept for ' + hours + ' hours' })
      }

      case 'addColumn': {
        const title = clampText(a.title, COLUMN_TITLE_LIMIT, 'List title', board) || 'New list'
        board.columns.push({ id: nextId('c'), title })
        record(board, { cardId: null, type: 'column_added', source: actor, meta: { column: title } })
        await save(workspace, session)
        return result({ message: 'List added: "' + title + '"' })
      }

      case 'renameColumn': {
        const col = findColumn(board, str(a.id, ''))
        if (col && typeof a.title === 'string') {
          const before = col.title
          col.title = clampText(a.title, COLUMN_TITLE_LIMIT, 'List title', board) || col.title
          if (col.title !== before) {
            record(board, { cardId: null, type: 'column_renamed', source: actor, field: 'title', from: before, to: col.title, meta: { column: col.title } })
          }
          await save(workspace, session)
        }
        return col ? result({ message: 'List renamed' }) : result({ error: 'List not found' })
      }

      case 'setCompletedColumn': {
        if (a.columnId !== null && (typeof a.columnId !== 'string' || !findColumn(board, a.columnId))) return result({ error: 'Completion column must be null or an existing list id' })
        const previousId = board.completedColumnId
        if (previousId !== a.columnId) {
          board.completedColumnId = a.columnId
          // Changing the definition of done does not establish when existing cards finished.
          for (const card of board.cards) card.completedAt = null
          record(board, { cardId: null, type: 'board_completed_column_changed', source: actor, field: 'completedColumnId', from: previousId, to: a.columnId, meta: { fromColumn: findColumn(board, previousId)?.title ?? null, toColumn: findColumn(board, a.columnId)?.title ?? null } })
          await save(workspace, session)
        }
        return result({ message: a.columnId === null ? 'Completion column cleared' : 'Completion column updated' })
      }

      case 'deleteColumn': {
        const id = str(a.id, '')
        if (board.columns.length <= 1) return result({ error: 'At least one list must remain' })
        const idx = board.columns.findIndex((c) => c.id === id)
        if (idx < 0) return result({ error: 'List not found' })
        const deleted = board.columns[idx]
        board.columns.splice(idx, 1)
        if (board.completedColumnId === id) {
          board.completedColumnId = null
          record(board, { cardId: null, type: 'board_completed_column_changed', source: actor, field: 'completedColumnId', from: id, to: null, meta: { fromColumn: deleted.title, toColumn: null } })
        }
        const fallback = board.columns[0].id
        for (const card of board.cards) {
          if (card.columnId === id) {
            card.columnId = fallback
            card.completedAt = fallback === board.completedColumnId ? new Date().toISOString() : null
            record(board, { cardId: card.id, type: 'card_moved', source: actor, field: 'columnId', from: deleted.title, to: board.columns[0].title, meta: { title: card.title } })
          }
        }
        record(board, { cardId: null, type: 'column_deleted', source: actor, meta: { column: deleted.title } })
        await save(workspace, session)
        return result({ message: 'List deleted, cards moved to "' + board.columns[0].title + '"' })
      }

      case 'moveColumn': {
        const id = str(a.id, '')
        const idx = board.columns.findIndex((c) => c.id === id)
        if (idx < 0) return result({ error: 'List not found' })
        const [col] = board.columns.splice(idx, 1)
        const toIndex = typeof a.toIndex === 'number' && Number.isFinite(a.toIndex)
          ? Math.max(0, Math.min(Math.floor(a.toIndex), board.columns.length))
          : board.columns.length
        board.columns.splice(toIndex, 0, col)
        await save(workspace, session)
        return result({ message: 'List order updated' })
      }

      case 'addLabel': {
        const name = clampText(a.name, LABEL_LIMIT, 'Label name', board)
        if (!name) return result({ error: 'Label name required' })
        if (findLabel(board, name)) return result({ error: 'Label already exists' })
        board.labels.push({ name, color: normColor(a.color) || '#94a3b8' })
        record(board, { cardId: null, type: 'label_added', source: actor, meta: { label: name } })
        await save(workspace, session)
        return result({ message: 'Label added: "' + name + '"' })
      }

      case 'updateLabel': {
        const name = str(a.name, '')
        const label = findLabel(board, name)
        if (!label) return result({ error: 'Label not found' })
        const newName = clampText(a.newName, LABEL_LIMIT, 'Label name', board)
        if (newName && newName !== name) {
          if (findLabel(board, newName)) return result({ error: 'Label name already exists' })
          label.name = newName
          for (const card of board.cards) {
            if (card.label === name) {
              card.label = newName
              record(board, { cardId: card.id, type: 'card_label_changed', source: actor, field: 'label', from: name, to: newName, meta: { title: card.title } })
            }
          }
          record(board, { cardId: null, type: 'label_renamed', source: actor, field: 'name', from: name, to: newName, meta: { label: newName } })
        }
        if (typeof a.color === 'string') {
          const beforeColor = label.color
          label.color = normColor(a.color) || label.color
          if (label.color !== beforeColor) {
            record(board, { cardId: null, type: 'label_color_changed', source: actor, field: 'color', from: beforeColor, to: label.color, meta: { label: label.name } })
          }
        }
        await save(workspace, session)
        return result({ message: 'Label updated' })
      }

      case 'deleteLabel': {
        const name = str(a.name, '')
        const idx = board.labels.findIndex((l) => l.name === name)
        if (idx < 0) return result({ error: 'Label not found' })
        board.labels.splice(idx, 1)
        for (const card of board.cards) {
          if (card.label === name) {
            card.label = undefined
            record(board, { cardId: card.id, type: 'card_label_changed', source: actor, field: 'label', from: name, to: null, meta: { title: card.title } })
          }
        }
        record(board, { cardId: null, type: 'label_deleted', source: actor, meta: { label: name } })
        await save(workspace, session)
        return result({ message: 'Label deleted' })
      }

      default:
        return result({ error: 'Unknown kanban method: ' + method })
    }
  }

  const enqueueBoard = (key, work) => {
    const previous = workspaceQueues.get(key) || Promise.resolve()
    const run = previous.catch(() => {}).then(work)
    const settled = run.then(() => undefined, () => undefined)
    workspaceQueues.set(key, settled)
    settled.finally(() => {
      if (workspaceQueues.get(key) === settled) workspaceQueues.delete(key)
    })
    return run
  }

  const dispatch = (workspace, method, args, source, session) => {
    const key = workspaceKey(workspace)
    // The upgrade pass writes other workspaces' stores, so no board operation
    // starts while it is running, and it never runs inside a board queue (that
    // would wait for itself).
    return ensureLegacyMigration().then(() => enqueueBoard(key, async () => {
      const board = await boardOf(workspace, session)
      const snapshot = READ_METHODS.has(method) ? null : JSON.parse(JSON.stringify(board))
      try {
        return await dispatchUnlocked(workspace, method, args, source, session)
      } catch (err) {
        if (snapshot) boards.set(key, snapshot)
        throw err
      }
    }))
  }

  const requireImages = () => {
    const limits = imageLimits()
    if (!limits) throw new Error('Image attachments require a DSH image storage service')
    return limits
  }
  const checkImageTarget = async (workspace, id, session) => {
    const board = await boardOf(workspace, session)
    if (board.readOnlyReason) throw new Error(board.readOnlyReason)
    if (!await targetOf(workspace)) throw new Error('Images require persistent workspace storage')
    if (writePolicyFor(workspace, session).mode === 'read-only') throw new Error('Workspace is read-only')
    const card = findCard(board, id)
    if (!card) throw new Error('Card not found: ' + str(id, ''))
    return card
  }
  const storeImage = async (workspace, id, data, mediaType, source, session) => {
    const limits = requireImages()
    await checkImageTarget(workspace, id, session)
    if (!limits.mediaTypes.includes(mediaType)) throw new Error('Only PNG, JPEG and WebP images are supported')
    if (!data.byteLength || data.byteLength > limits.maxImageBytes) throw new Error('Image exceeds the allowed byte limit or is empty')
    // The DSH store fully decodes and validates bytes before publishing an image reference.
    const image = await getAttachments().saveImage({ data, mediaType })
    return dispatch(workspace, '_addImage', { id, image }, source, session)
  }
  const importImage = async (workspace, args, exec) => {
    const session = exec?.agent?.session
    const limits = requireImages()
    await checkImageTarget(workspace, args.id, session)
    const source = args.source
    if (source?.kind === 'workspace_file') {
      if (typeof source.path !== 'string' || !source.path || source.path.includes('\0') || /^(?:[\\/]|[a-zA-Z]:)/.test(source.path)) throw new Error('Image path must be relative to the current workspace')
      const fs = getFs()
      if (typeof fs?.readBytes !== 'function' || typeof fs.contains !== 'function') throw new Error('This DSH filesystem cannot import images')
      const root = await fs.resolve(workspace.path)
      const target = await fs.resolve(source.path, { cwd: workspace.path })
      if (!fs.contains(root, target)) throw new Error('Image must be inside the current workspace')
      const data = await fs.readBytes(target, exec?.signal, limits.maxImageBytes)
      return storeImage(workspace, args.id, data, imageType(data), 'agent', session)
    }
    if (source?.kind === 'session_attachment') {
      const controller = ctx.get('sessionController')
      if (!session?.id || typeof controller?.attachment !== 'function') throw new Error('Current session image access is unavailable')
      // Only the current execution session can authorize an existing image reference.
      const stored = await controller.attachment({ sessionId: session.id, attachmentId: source.attachmentId })
      const image = stored.attachment
      if (!validImageRef(image) || image.bytes > limits.maxImageBytes || !limits.mediaTypes.includes(image.mediaType)) throw new Error('Session image exceeds the supported type or size limits')
      return dispatch(workspace, '_addImage', { id: args.id, image }, 'agent', session)
    }
    throw new Error('Expected a workspace_file or session_attachment image source')
  }
  const readCardImage = async (workspace, args, session, signal) => {
    requireImages()
    const result = await dispatch(workspace, '_getImage', args, 'agent', session)
    if (result.error) throw new Error(result.error)
    return getAttachments().readImage(result.image, signal)
  }

  // ---- Tool execution context and browser workspaceId resolution ----
  const workspaceOfExec = async (exec) => {
    const agent = exec && exec.agent
    const session = agent && agent.session
    const cwd = session && session.header && session.header.cwd
    if (typeof cwd !== 'string' || !cwd) return null
    const registry = getWorkspaceRegistry()
    if (registry) {
      try {
        const workspace = await registry.resolveByPath(cwd)
        if (workspace) return workspace
      } catch (err) {
        console.log('dsh-kanban: Failed to resolve workspace: ' + ((err && err.message) || err))
      }
    }
    // Unregistered sessions use their own cwd as the workspace root.
    return { id: 'cwd:' + cwd, path: cwd, title: cwd }
  }
  const workspaceOfId = (id) => {
    const registry = getWorkspaceRegistry()
    return registry && typeof registry.get === 'function' ? registry.get(id) : undefined
  }
  const emptyBoardSummary = { completedColumnId: null, columns: [], labels: [], cards: [] }

  const runTool = async (method, args, exec) => {
    const workspace = await workspaceOfExec(exec)
    if (!workspace) {
      return {
        ok: false,
        message: 'Cannot determine the current workspace from the tool execution context',
        board: emptyBoardSummary,
        warnings: [],
      }
    }
    const session = exec && exec.agent && exec.agent.session
    try {
      const r = await dispatch(workspace, method, args, 'agent', session)
      return {
        ok: !r.error,
        ...(r.cardId ? { cardId: r.cardId } : {}),
        ...(isObj(r.card) ? { card: r.card } : {}),
        message: r.error || r.message || 'Done',
        board: summaryOfClone(r.board),
        warnings: Array.isArray(r.warnings) ? r.warnings : [],
        ...(Number.isFinite(r.migrated) ? { migrated: r.migrated } : {}),
        ...(Number.isFinite(r.skipped) ? { skipped: r.skipped } : {}),
      }
    } catch (err) {
      return {
        ok: false,
        message: 'Board change could not be persisted: ' + ((err && err.message) || err),
        board: summaryOfClone(cloneBoard(await boardOf(workspace, session))),
        warnings: [],
      }
    }
  }

  // ---- Browser API through the authenticated Connection extension ----
  const MAX_HTTP_BODY = 1024 * 1024
  const sendJson = (status, value) => Response.json(value, { status })
  const httpHandler = async (req) => {
    try {
      if (req.method !== 'POST') return sendJson(405, { error: 'Method not allowed' })
      const chunks = []
      let size = 0
      for await (const chunk of req.body || []) {
        size += chunk.length
        // Drain rejected uploads without buffering them so Connection can send the error response.
        if (size <= MAX_HTTP_BODY) chunks.push(chunk)
      }
      if (size > MAX_HTTP_BODY) return sendJson(413, { error: 'Request body too large' })
      const contentType = (req.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase()
      if (contentType !== 'application/json') return sendJson(415, { error: 'Expected application/json' })
      const origin = req.headers.get('origin')
      const host = req.headers.get('host') || new URL(req.url).host
      if (origin && host) {
        let originHost = ''
        try { originHost = new URL(origin).host } catch {}
        if (originHost !== host) return sendJson(403, { error: 'Cross-origin request denied' })
      }

      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      if (!isObj(body)) return sendJson(400, { error: 'Expected a JSON object' })
      const method = typeof body.method === 'string' ? body.method : 'get'
      if (method.startsWith('_')) return sendJson(400, { error: 'Unknown kanban method' })
      const args = isObj(body.args) ? body.args : {}
      const workspaceId = typeof args.workspaceId === 'string' ? args.workspaceId : ''
      const workspace = workspaceId ? workspaceOfId(workspaceId) : undefined
      if (!workspace) return sendJson(400, { error: 'Unknown workspace: ' + (workspaceId || '(missing)') })
      const result = await dispatch(workspace, method, args, 'human')
      return sendJson(result.error ? 400 : 200, result)
    } catch (err) {
      const status = err instanceof SyntaxError ? 400 : 500
      return sendJson(status, { error: String((err && err.message) || err) })
    }
  }

  // Connection may arrive after tools during desktop boot; follow its lifecycle.
  ctx.inject(['connection'], (routeCtx) => routeCtx.connection.fetch.register({
    path: '/api/kanban',
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: httpHandler,
  }))

  const imageHttpHandler = async (req) => {
    try {
      if (!['GET', 'POST'].includes(req.method)) return sendJson(405, { error: 'Method not allowed' })
      const chunks = []
      let oversized = false
      if (req.method === 'POST' && req.body) {
        const maxBytes = imageLimits()?.maxImageBytes ?? MAX_IMAGE_BYTES
        const reader = req.body.getReader()
        let size = 0
        let timedOut = false
        const timeout = setTimeout(() => {
          timedOut = true
          void reader.cancel().catch(() => {})
        }, 30_000)
        try {
          // Connection destroys unread requests before its error response can flush; drain without buffering excess bytes.
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!oversized) {
              size += value.byteLength
              oversized = size > maxBytes
              if (oversized) chunks.length = 0
              else chunks.push(value)
            }
          }
        } finally {
          clearTimeout(timeout)
          reader.releaseLock()
        }
        // shortcut: Connection may close timed-out uploads without a JSON response; revisit when its streaming bridge flushes before destroying requests.
        if (timedOut) return sendJson(408, { error: 'Image upload timed out' })
      }
      const url = new URL(req.url)
      const origin = req.headers.get('origin')
      const host = req.headers.get('host') || url.host
      if (origin) {
        let originHost = ''
        try { originHost = new URL(origin).host } catch {}
        if (originHost !== host) return sendJson(403, { error: 'Cross-origin request denied' })
      }
      const workspace = workspaceOfId(url.searchParams.get('workspaceId') || '')
      if (!workspace) return sendJson(400, { error: 'Unknown workspace' })
      const id = url.searchParams.get('cardId') || ''
      if (req.method === 'GET') {
        const attachmentId = url.searchParams.get('attachmentId') || ''
        const ref = await dispatch(workspace, '_getImage', { id, attachmentId }, 'human')
        if (ref.error) return sendJson(404, { error: ref.error })
        requireImages()
        const stored = await getAttachments().readImage(ref.image, req.signal)
        return new Response(stored.data.slice(), { headers: {
          'Content-Type': stored.ref.mediaType,
          'Content-Length': String(stored.data.byteLength),
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "sandbox; default-src 'none'",
        } })
      }
      const limits = requireImages()
      const mediaType = (req.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase()
      if (!limits.mediaTypes.includes(mediaType)) return sendJson(415, { error: 'Only PNG, JPEG and WebP images are supported' })
      if (oversized) return sendJson(413, { error: 'Image exceeds the allowed byte limit' })
      await checkImageTarget(workspace, id)
      const result = await storeImage(workspace, id, Buffer.concat(chunks), mediaType, 'human')
      return sendJson(result.error ? 400 : 200, result)
    } catch (err) {
      return sendJson(400, { error: String(err?.message || err) })
    }
  }
  // Connection's streaming bridge always supplies a body, which Fetch forbids on GET.
  ctx.inject(['connection'], (routeCtx) => routeCtx.connection.fetch.register({
    path: '/api/kanban/image',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: imageHttpHandler,
  }))
  ctx.inject(['connection'], (routeCtx) => routeCtx.connection.fetch.register({
    path: '/api/kanban/image/upload',
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: imageHttpHandler,
  }))

  // ---- Startup checks: read each workspace board and back up corrupt files ----
  const runStartupCheck = async () => {
    const fs = getFs()
    const registry = getWorkspaceRegistry()
    if (!fs || !registry || typeof registry.list !== 'function') return
    try {
      const workspaces = registry.list()
      // The one-time partition runs before the check so the first scan sees
      // the stores it created instead of the shared file it replaced.
      await ensureLegacyMigration()
      let found = 0
      let corrupt = 0
      let pendingUpgrade = 0
      let unsupported = 0
      let ok = 0
      const seenTargets = new Set()
      for (const workspace of workspaces) {
        const key = workspaceKey(workspace)
        try {
          const target = await fs.resolve(BOARD_FILE, { cwd: storageRoot(workspace) })
          // Two records that name the same workspace share one store: read it once.
          if (seenTargets.has(String(target))) continue
          seenTargets.add(String(target))
          const text = await fs.readText(target)
          found++
          const parsed = parseBoardText(text)
          if (parsed.ok) {
            if (parsed.migrated) {
              pendingUpgrade++
              console.log('dsh-kanban: Startup check ' + key + ': schemaVersion ' + parsed.fromVersion + '; will migrate on first access')
            } else {
              ok++
            }
          } else if (parsed.kind === 'unsupported') {
            unsupported++
            console.log('dsh-kanban: Startup check ' + key + ': file written by a newer plugin (schemaVersion ' + parsed.version + ')')
          } else {
            corrupt++
            const suffix = 'corrupt-' + timestamp()
            const backupTarget = await fs.resolve(BOARD_FILE + '.' + suffix, { cwd: storageRoot(workspace) })
            await fs.writeText(backupTarget, text, undefined, undefined, writePolicyFor(workspace))
            console.log('dsh-kanban: Startup check ' + key + ': corrupt data file (' + parsed.kind + '); backed up to ' + BOARD_FILE + '.' + suffix)
          }
        } catch (err) {
          if (!err || (err.code !== 'ENOENT' && err.message !== 'ENOENT')) {
            console.log('dsh-kanban: Startup check ' + key + ': check failed ' + ((err && err.message) || err))
          }
        }
      }
      if (found === 0) {
        console.log('dsh-kanban: Startup check complete: no board data files found')
        return
      }
      console.log(
        'dsh-kanban: Startup check complete: total ' +
          found +
          ' board files, valid ' +
          ok +
          ', corrupt and backed up ' +
          corrupt +
          ', pending migration ' +
          pendingUpgrade +
          ', unsupported version ' +
          unsupported,
      )
    } catch (err) {
      console.log('dsh-kanban: Startup check failed: ' + ((err && err.message) || err))
    }
  }
  ctx.inject(['fs', 'workspaceRegistry'], () => { void runStartupCheck() })

  // ---- Tool registration ----
  const resultSchema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      message: { type: 'string' },
      board: { type: 'object' },
      cardId: { type: 'string' },
      card: { type: 'object' },
      migrated: { type: 'number' },
      skipped: { type: 'number' },
      warnings: { type: 'array', items: { type: 'string' } },
    },
    required: ['ok', 'message'],
    additionalProperties: false,
  }
  const cardElapsedMs = (card, now = Date.now()) => {
    if (!card || !card.startedAt) return null
    const start = Date.parse(card.startedAt)
    if (!Number.isFinite(start)) return null
    const end = card.finishedAt ? Date.parse(card.finishedAt) : now
    return Number.isFinite(end) && end >= start ? end - start : null
  }
  const formatDuration = (ms) => {
    const totalSeconds = Math.floor(ms / 1000)
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    if (hours > 0) return hours + 'h ' + minutes + 'm'
    if (minutes > 0) return minutes + 'm'
    return totalSeconds + 's'
  }
  const renderBoard = (value) => {
    const b = value && value.board
    const lines = []
    if (Array.isArray(value && value.warnings)) {
      for (const w of value.warnings) lines.push('⚠ ' + w)
    }
    lines.push(String((value && value.message) || ''))
    if (b && Array.isArray(b.columns)) {
      lines.push('Board state:')
      lines.push('Completion column: ' + (b.completedColumnId || 'not set'))
      for (const col of b.columns) {
        lines.push('· [' + col.id + '] ' + col.title + ' (' + col.count + ')' + (col.id === b.completedColumnId ? ' [completed]' : ''))
      }
      if (Array.isArray(b.labels) && b.labels.length > 0) {
        lines.push('Labels: ' + b.labels.map((l) => l.name).join(' / '))
      }
      if (Array.isArray(b.cards)) {
        for (const card of b.cards) {
          lines.push(
            '  - [' + card.id + '] ' +
            (card.priority ? '[' + card.priority + '] ' : '') +
            (card.label ? '[' + card.label + '] ' : '') +
            card.title +
            (card.dueDate ? ' (due ' + card.dueDate + ')' : '') +
            (card.columnId === b.completedColumnId ? ' [completed; completedAt: ' + (card.completedAt || 'unknown') + ']' : '') +
            (card.startedAt ? ' (started ' + card.startedAt + ')' : '') +
            (cardElapsedMs(card) !== null ? ' (elapsed ' + formatDuration(cardElapsedMs(card)) + ')' : '') +
            (card.commentCount ? ' (' + card.commentCount + ' comments)' : '') +
            (card.imageCount ? ' (' + card.imageCount + ' images)' : ''),
          )
        }
      }
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const output = (render) => ({ schema: resultSchema, render: (args, value) => render(value) })

  const tools = [
    {
      name: 'kanban_add_image',
      description: 'Add a PNG, JPEG or WebP image to an existing card. Supply a workspace-relative file path or an attachmentId actually present in the current session. Never send base64 or a URL. Use the cardId returned by kanban_add_card. Retries of the same image do not add duplicates.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id' },
          source: {
            oneOf: [
              { type: 'object', properties: { kind: { type: 'string', const: 'workspace_file' }, path: { type: 'string' } }, required: ['kind', 'path'], additionalProperties: false },
              { type: 'object', properties: { kind: { type: 'string', const: 'session_attachment' }, attachmentId: { type: 'string' } }, required: ['kind', 'attachmentId'], additionalProperties: false },
            ],
          },
        },
        required: ['id', 'source'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        try {
          const workspace = await workspaceOfExec(exec)
          if (!workspace) throw new Error('Cannot determine current workspace')
          const result = await importImage(workspace, args, exec)
          return { ok: !result.error, message: result.error || result.message, board: summaryOfClone(result.board), warnings: result.warnings || [] }
        } catch (err) {
          return { ok: false, message: String(err?.message || err), warnings: [] }
        }
      },
    },
    {
      name: 'kanban_read_image',
      description: 'Read the actual image attached to a card for visual inspection. Use an attachmentId from kanban_get_card. Only images associated with the card in the current workspace can be read.',
      parameters: { type: 'object', properties: { id: { type: 'string' }, attachmentId: { type: 'string' } }, required: ['id', 'attachmentId'] },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' }, image: { type: 'object' } }, required: ['ok', 'message'], additionalProperties: false },
        render: (_args, value) => value.ok && value.image
          ? [{ type: 'text', text: value.message }, { type: 'image', attachment: value.image }]
          : [{ type: 'text', text: value.message }],
      },
      async execute(args, exec) {
        try {
          const workspace = await workspaceOfExec(exec)
          if (!workspace) throw new Error('Cannot determine current workspace')
          const stored = await readCardImage(workspace, args, exec?.agent?.session, exec?.signal)
          return { ok: true, message: 'Card image', image: imageRef(stored.ref) }
        } catch (err) {
          return { ok: false, message: String(err?.message || err) }
        }
      },
    },
    {
      name: 'kanban_remove_image',
      description: 'Remove an image association from a card. The DSH object may still be used by other cards or conversations and is not physically deleted.',
      parameters: { type: 'object', properties: { id: { type: 'string' }, attachmentId: { type: 'string' } }, required: ['id', 'attachmentId'] },
      output: output(renderBoard),
      execute(args, exec) { return runTool('removeImage', args, exec) },
    },

    {
      name: 'kanban_get',
      description: 'Read the current state of the current project (workspace) kanban board (all lists, labels, cards optionally filtered by query, with dueDate and completedAt, and completedColumnId). Due dates are local calendar dates, not UTC timestamps; a date becomes overdue the following day. Cards in completedColumnId are finished and excluded from due-today/overdue checks. completedAt is the latest completion UTC timestamp; null on a completed card means unknown. Resolve relative dates using the user local date and confirm the concrete YYYY-MM-DD date. Call it before planning to understand existing content and avoid duplicate cards.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Optional text, at most 200 characters. Literal text search across card ids, titles, descriptions and comments; ignores case and surrounding whitespace.' } } },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('get', args, exec)
      },
    },
    {
      name: 'kanban_get_card',
      description: "Read one card's full details (title, raw Markdown description in note, label, priority, dueDate, completedAt and comments), plus the board completion column ID from the current project (workspace) board by card id. completedAt is a system-managed UTC timestamp, cleared on reopening; null on a completed card means unknown. Use kanban_get first to discover card ids; its summary omits note. Read this tool before editing an existing description to preserve its content and Markdown formatting.",
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id (see kanban_get output)' },
        },
        required: ['id'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            card: { type: 'object' },
            completedColumnId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            warnings: { type: 'array', items: { type: 'string' } },
          },
          required: ['ok', 'message'],
          additionalProperties: false,
        },
        render: (args, value) => {
          const c = value && value.card
          const lines = []
          if (Array.isArray(value && value.warnings)) {
            for (const w of value.warnings) lines.push('⚠ ' + w)
          }
          lines.push(String((value && value.message) || ''))
          if (c) {
            lines.push('[' + c.id + '] ' + c.title)
            if (c.priority) lines.push('Priority: ' + c.priority)
            if (c.label) lines.push('Label: ' + c.label)
            if (c.dueDate) lines.push('Due date: ' + c.dueDate + ' (local calendar date)')
            lines.push('Completed: ' + (c.columnId === value.completedColumnId ? 'yes' : 'no'))
            if (c.columnId === value.completedColumnId) lines.push('Completed at: ' + (c.completedAt || 'unknown'))
            if (c.note) lines.push('Note: ' + c.note)
            for (const image of c.images || []) lines.push('Image: ' + image.attachmentId + ' (' + image.width + '×' + image.height + '); use kanban_read_image to view it')
            if (Array.isArray(c.comments) && c.comments.length > 0) {
              lines.push('Comments:')
              for (const comment of c.comments) {
                lines.push('  - [' + comment.createdAt + '] ' + comment.source + ': ' + comment.content)
              }
            }
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args, exec) {
        const workspace = await workspaceOfExec(exec)
        if (!workspace) return { ok: false, message: 'Cannot determine the current workspace from the tool execution context', warnings: [] }
        const session = exec && exec.agent && exec.agent.session
        const r = await dispatch(workspace, 'getCard', args, 'agent', session)
        if (r.error) return { ok: false, message: r.error, warnings: Array.isArray(r.warnings) ? r.warnings : [] }
        return { ok: true, message: 'Card ' + String(args.id || '') + ' details', card: r.card, completedColumnId: r.completedColumnId, warnings: Array.isArray(r.warnings) ? r.warnings : [] }
      },
    },
    {
      name: 'kanban_add_comment',
      description: 'Add a comment to a card in the current project (workspace). Use it to leave progress updates, decisions, questions, or review feedback.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id' },
          content: { type: 'string', description: 'Comment text (1-2000 characters)' },
        },
        required: ['id', 'content'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('addComment', args, exec)
      },
    },
    {
      name: 'kanban_add_card',
      description: 'Add a card to the current project (workspace) kanban board. Write feature breakdowns and plans to the board: one card per task step. Put the task description in note as raw Markdown; the task details drawer renders it.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: `Card title (task name, concise and actionable; max ${TITLE_LIMIT} chars)` },
          columnId: { type: 'string', description: 'Target list id; defaults to the first list (Todo)' },
          note: { type: 'string', description: `Task description as raw Markdown source, not HTML: background, acceptance criteria or breakdown details. Supports headings, lists, tables and fenced code blocks; preserve line breaks. Optional; max ${NOTE_LIMIT} chars including Markdown syntax and newlines. Longer input is truncated with a warning.` },
          label: { type: 'string', description: `Label name (optional; max ${LABEL_LIMIT} chars): e.g. New Feature, bug, Feedback` },
          priority: { type: 'string', enum: ['high', 'medium', 'low'], description: 'Priority (optional): high=P0 / medium=P1 / low=P2' },
          dueDate: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional local calendar date in YYYY-MM-DD format, without time or timezone. Resolve relative dates such as Friday using the user local date and confirm the concrete date. Omit to keep unchanged (new cards default to no date); null or empty string clears it. Due today is not overdue until the next local day; completed-column cards are excluded.' },
          startedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional ISO timestamp when work on the card started; a card created in the In Progress column is stamped with its createdAt.' },
          lastHeartbeatAt: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional ISO timestamp of the last worker heartbeat; null clears it.' },
          finishedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional ISO timestamp when the card finished; a card created in the completed column is stamped with its completedAt.' },
          agentId: { type: 'string', description: 'Optional Director agent id that owns the card' },
          workerId: { type: 'string', description: 'Optional Director worker id that owns the card' },
        },
        required: ['title'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('addCard', args, exec)
      },
    },
    {
      name: 'kanban_update_card',
      description: "Update a card's title, Markdown description (note), label, priority or dueDate on the board. Read kanban_get_card before editing an existing description; note replaces the whole description, not a patch.",
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id' },
          title: { type: 'string', description: `New title (optional; max ${TITLE_LIMIT} chars)` },
          note: { type: 'string', description: `Complete replacement description as raw Markdown source, not HTML; preserve line breaks. Omit to keep the description unchanged; pass an empty string to clear it. Max ${NOTE_LIMIT} chars including Markdown syntax and newlines. Longer input is truncated with a warning.` },
          label: { type: 'string', description: `New label name (optional; max ${LABEL_LIMIT} chars); pass empty string to clear` },
          priority: { type: 'string', enum: ['high', 'medium', 'low', ''], description: 'New priority (optional): high=P0 / medium=P1 / low=P2; pass empty string to clear' },
          dueDate: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional local calendar date in YYYY-MM-DD format, without time or timezone. Resolve relative dates such as Friday using the user local date and confirm the concrete date. Omit to keep unchanged (new cards default to no date); null or empty string clears it. Due today is not overdue until the next local day; completed-column cards are excluded.' },
          startedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional ISO timestamp when work on the card started; null clears it.' },
          lastHeartbeatAt: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional ISO timestamp of the last worker heartbeat; null clears it.' },
          finishedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional ISO timestamp when the card finished; null clears it.' },
          agentId: { type: 'string', description: 'Optional Director agent id that owns the card; empty string clears it' },
          maxRuntimeMs: { oneOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }], description: 'Runtime budget in milliseconds (optional); null clears it. A running card past its budget reports overrun.' },
          workerId: { type: 'string', description: 'Optional Director worker id that owns the card; empty string clears it' },
        },
        required: ['id'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('updateCard', args, exec)
      },
    },
    {
      name: 'kanban_delete_card',
      description: 'Delete a card from the board (permanent, not recoverable).',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Card id' } },
        required: ['id'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('deleteCard', args, exec)
      },
    },
    {
      name: 'kanban_move_card',
      description: 'Move a card to the specified list (e.g. from Todo to In Progress). Use when a task status changes.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Card id' },
          columnId: { type: 'string', description: 'Target list id' },
          toIndex: { type: 'integer', description: 'Position within the target list (optional); takes effect when reordering within the same list, 0 = top' },
        },
        required: ['id', 'columnId'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('moveCard', args, exec)
      },
    },
    {
      name: 'kanban_claim',
      description: 'Take a short lease on a card so two workers cannot claim the same work. The returned card carries claimToken, which kanban_heartbeat must present to extend the lease. A live claim held by another owner is refused; an expired claim is reclaimed.',
      parameters: {
        type: 'object',
        properties: {
          cardId: { type: 'string', description: 'Card id' },
          owner: { type: 'string', description: 'Name of the worker taking the claim' },
          ttlMs: { type: 'integer', minimum: 1, description: 'Lease length in milliseconds (optional; defaults to 60000)' },
        },
        required: ['cardId', 'owner'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('claim', args, exec)
      },
    },
    {
      name: 'kanban_heartbeat',
      description: 'Stamp a card with a fresh heartbeat to show its worker is still alive. Use it while a card sits in In Progress and its worker keeps making progress; a card that already finished ignores the heartbeat.',
      parameters: {
        type: 'object',
        properties: {
          cardId: { type: 'string', description: 'Card id' },
          at: { type: 'string', description: 'Optional ISO timestamp to record instead of the current time' },
          claimToken: { type: 'string', description: 'Token from kanban_claim; when supplied the claim lease is extended' },
          ttlMs: { type: 'integer', minimum: 1, description: 'New lease length in milliseconds when claimToken is supplied' },
        },
        required: ['cardId'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('heartbeat', args, exec)
      },
    },
    {
      name: 'kanban_add_column',
      description: 'Add a list (column) to the board. Use when a new workflow stage (e.g. Review, Blocked) is needed.',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string', description: `List name (max ${COLUMN_TITLE_LIMIT} chars)` } },
        required: ['title'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('addColumn', args, exec)
      },
    },
    {
      name: 'kanban_rename_column',
      description: 'Rename a list on the board.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'List id' },
          title: { type: 'string', description: `New name (max ${COLUMN_TITLE_LIMIT} chars)` },
        },
        required: ['id', 'title'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('renameColumn', args, exec)
      },
    },
    {
      name: 'kanban_set_completed_column',
      description: 'Choose the one list that means completed for this board by its stable column id, or clear the setting with null. Cards in this list are excluded from due-today and overdue checks. Existing boards require an explicit choice; never infer completion from a list name or position. New boards default to Done. Changing this setting clears completion timestamps; cards already in the new completion list have unknown completion times.',
      parameters: {
        type: 'object',
        properties: { columnId: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Existing list id from kanban_get, or null to clear the completion column' } },
        required: ['columnId'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('setCompletedColumn', args, exec)
      },
    },
    {
      name: 'kanban_set_retention',
      description: 'Choose how long finished cards (Done, Cancelled, Failed, Blocked lists) stay on the board before the next read sweeps them away. Whole hours from 1 to 720; the default is 48. The value travels with the board file, so every folder follows the same window.',
      parameters: {
        type: 'object',
        properties: { hours: { type: 'number', description: 'Whole hours finished cards are kept, e.g. 24, 48, 72 or 96' } },
        required: ['hours'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('setRetention', args, exec)
      },
    },
    {
      name: 'kanban_sweep_cards',
      description: 'Drop finished cards (Done, Cancelled, Failed, Blocked lists) older than the board retention window (default 48 hours) and report how many went. The orchestra runs this on its own schedule; call it directly when the board should be lean now.',
      parameters: { type: 'object', properties: {} },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('sweepCards', args, exec)
      },
    },
    {
      name: 'kanban_delete_column',
      description: 'Delete a list from the board; its cards are moved into the first list. At least one list must remain.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'List id' } },
        required: ['id'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('deleteColumn', args, exec)
      },
    },
    {
      name: 'kanban_move_column',
      description: 'Reorder a list (column) on the board, moving it to the specified position.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'List id to move' },
          toIndex: { type: 'integer', description: 'Target position (0 = first list)' },
        },
        required: ['id', 'toIndex'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('moveColumn', args, exec)
      },
    },
    {
      name: 'kanban_add_label',
      description: 'Create a new label on the board (name bound to a color). Use to categorize cards.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: `Label name (unique, max ${LABEL_LIMIT} chars; e.g. Urgent, Refactor)` },
          color: { type: 'string', description: 'Label color (optional): #rrggbb hex; defaults to gray' },
        },
        required: ['name'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('addLabel', args, exec)
      },
    },
    {
      name: 'kanban_update_label',
      description: 'Modify a label on the board (rename or recolor). Renaming automatically updates cards referencing it.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Current label name' },
          newName: { type: 'string', description: `New name (optional; max ${LABEL_LIMIT} chars)` },
          color: { type: 'string', description: 'New color (optional): #rrggbb hex' },
        },
        required: ['name'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('updateLabel', args, exec)
      },
    },
    {
      name: 'kanban_delete_label',
      description: 'Delete a label from the board. Cards referencing it will have their label cleared.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Label name' } },
        required: ['name'],
      },
      output: output(renderBoard),
      async execute(args, exec) {
        return runTool('deleteLabel', args, exec)
      },
    },
    {
      name: 'kanban_get_label',
      description: 'Read the label list (names and colors) of the current project (workspace) board. Check available labels before tagging cards.',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            labels: { type: 'array', items: { type: 'object' } },
            warnings: { type: 'array', items: { type: 'string' } },
          },
          required: ['ok', 'message'],
          additionalProperties: false,
        },
        render: (args, value) => {
          const labels = value && value.labels
          const lines = []
          if (Array.isArray(value && value.warnings)) {
            for (const w of value.warnings) lines.push('⚠ ' + w)
          }
          lines.push(String((value && value.message) || ''))
          if (Array.isArray(labels)) {
            for (const l of labels) lines.push('- ' + l.name + ' (' + l.color + ')')
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args, exec) {
        const workspace = await workspaceOfExec(exec)
        if (!workspace) return { ok: false, message: 'Cannot determine the current workspace from the tool execution context', labels: [], warnings: [] }
        const session = exec && exec.agent && exec.agent.session
        const r = await dispatch(workspace, 'get', args, 'agent', session)
        const labels = (r.board && r.board.labels) || []
        return {
          ok: true,
          message: 'Labels (workspace ' + workspaceKey(workspace) + ')',
          labels,
          warnings: Array.isArray(r.warnings) ? r.warnings : [],
        }
      },
    },
  ]

  for (const tool of tools) ctx.tools.register(tool)

  return async () => {
    boards.clear()
    boardLoads.clear()
    workspaceQueues.clear()
    fileTargets.clear()
  }
}
