/**
 * Canonical workspace identity.
 *
 * The plugin used to run one company store for the whole process, keyed off
 * nothing but the plugin home. A workspace is now identified by the canonical
 * path of its root, hashed once, so two sessions in one folder share a store
 * and two folders never share one. Everything here is pure: realpath and stat
 * are the only I/O, which keeps the identity unit-testable.
 */
import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'

export const WORKSPACE_IDENTITY_ERROR = 'workspace-unresolved'

/** A workspace could not be established. Never silently replaced by process.cwd(). */
export class WorkspaceIdentityError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'WorkspaceIdentityError'
    this.code = WORKSPACE_IDENTITY_ERROR
    this.details = { ...details }
  }
}

export function isWorkspaceIdentityError(error) {
  return error?.code === WORKSPACE_IDENTITY_ERROR
}

/**
 * Absolute, normalized path. An existing path is resolved through realpath so a
 * symlinked checkout and its target are one workspace; a missing path keeps the
 * resolved form (`realpath` would throw, and identity must still be computable
 * for a folder created later).
 */
export function canonicalRoot(path) {
  const text = typeof path === 'string' ? path.trim() : ''
  if (text.length === 0 || !isAbsolute(text)) {
    throw new WorkspaceIdentityError(`workspace root must be an absolute path, got "${text}"`, { path: text })
  }
  const absolute = normalize(text)
  // A file is not a folder to schedule work in; accepting one would mint an
  // identity that no later call can use. Checked outside the realpath guard so
  // the refusal is not swallowed by it.
  if (existsSync(absolute) && statSync(absolute).isFile()) {
    throw new WorkspaceIdentityError(`workspace root must be a folder, got a file at "${absolute}"`, { path: absolute })
  }
  try {
    if (existsSync(absolute)) return realpathSync(absolute)
  } catch {
    // A path that vanished between the check and the call keeps the resolved
    // form: identity is stable for the string the caller supplied.
  }
  return absolute
}

/** Stable across sessions: sha256 of the canonical root, never a session or project id. */
export function workspaceId(root) {
  const digest = createHash('sha256').update(canonicalRoot(root)).digest('hex')
  return `ws_${digest.slice(0, 16)}`
}

/** Nearest ancestor containing `.git`, else the workspace root itself. */
export function repositoryRootOf(root) {
  const canonical = canonicalRoot(root)
  let current = canonical
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return canonical
    current = parent
  }
}

function rootOfEntry(entry) {
  if (typeof entry === 'string' && entry.length > 0) return entry
  if (!entry || typeof entry !== 'object') return null
  for (const key of ['path', 'root', 'cwd', 'workspaceRoot', 'directory']) {
    if (typeof entry[key] === 'string' && entry[key].length > 0) return entry[key]
  }
  return null
}

/**
 * Resolve the workspace a session belongs to.
 *
 * `registry` is the DSH workspace registry (`resolveByPath`, `get`, `list`).
 * When it answers, its path is canonical. When it cannot and a cwd was given,
 * the cwd itself is the workspace. With neither there is nothing to resolve:
 * throwing is the whole point — falling back to process.cwd() would file one
 * repository's work under another.
 */
export function resolveWorkspace({ registry = null, cwd = null, sessionId = null } = {}) {
  let root = null
  let source = 'cwd'
  if (typeof cwd === 'string' && cwd.trim().length > 0) root = cwd.trim()
  if (root !== null && registry && typeof registry.resolveByPath === 'function') {
    try {
      const entry = registry.resolveByPath(root)
      const registered = rootOfEntry(entry)
      if (registered !== null) {
        root = registered
        source = 'registry'
      }
    } catch {
      // A registry that refuses this path is not an error: the caller's cwd is
      // still a workspace root, and the registry is only ever an authority on
      // which root, not on whether one exists.
    }
  }
  if (root === null) {
    throw new WorkspaceIdentityError(
      `no workspace could be resolved${sessionId ? ` for session "${sessionId}"` : ''}: the agent carries no cwd and the workspace registry did not resolve one`,
      { sessionId },
    )
  }
  const workspaceRoot = canonicalRoot(root)
  return {
    workspaceId: workspaceId(workspaceRoot),
    workspaceRoot,
    repositoryRoot: repositoryRootOf(workspaceRoot),
    source,
  }
}
