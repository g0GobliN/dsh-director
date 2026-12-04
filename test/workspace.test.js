import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  canonicalRoot,
  repositoryRootOf,
  resolveWorkspace,
  WORKSPACE_IDENTITY_ERROR,
  WorkspaceIdentityError,
  workspaceId,
} from '../lib/workspace.js'

const roots = []
const tempRoot = label => {
  const dir = mkdtempSync(join(tmpdir(), `director-${label}-`))
  roots.push(dir)
  return dir
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

test('one folder keeps one identity whatever path shape names it', () => {
  const root = tempRoot('identity')
  const variants = [root, `${root}/`, join(root, '.'), join(root, 'nested', '..')]
  const ids = variants.map(path => workspaceId(path))
  assert.equal(new Set(ids).size, 1, 'every spelling of one folder is one workspace')
  assert.match(ids[0], /^ws_[0-9a-f]{16}$/)
})

test('a symlinked checkout and its target are the same workspace', () => {
  const root = tempRoot('symlink')
  const link = `${root}-link`
  symlinkSync(root, link)
  roots.push(link)
  assert.equal(workspaceId(link), workspaceId(root))
})

test('two folders are two workspaces', () => {
  const first = tempRoot('one')
  const second = tempRoot('two')
  assert.notEqual(workspaceId(first), workspaceId(second))
})

test('a relative path is refused rather than resolved against process.cwd()', () => {
  assert.throws(() => canonicalRoot('relative/folder'), error => {
    assert.ok(error instanceof WorkspaceIdentityError)
    assert.equal(error.code, WORKSPACE_IDENTITY_ERROR)
    return true
  })
})

test('the repository root is the nearest ancestor holding .git', () => {
  const repo = tempRoot('repo')
  mkdirSync(join(repo, '.git'))
  const nested = join(repo, 'lib', 'deep', 'module')
  mkdirSync(nested, { recursive: true })
  assert.equal(repositoryRootOf(nested), canonicalRoot(repo))
  // A folder with no repository above it is its own repository root.
  const plain = tempRoot('plain')
  assert.equal(repositoryRootOf(plain), canonicalRoot(plain))
})

test('the registry names the workspace root when it answers', () => {
  const root = tempRoot('registry')
  const registry = { resolveByPath: () => ({ path: root }) }
  const resolved = resolveWorkspace({ registry, cwd: root, sessionId: 'session-1' })
  assert.equal(resolved.workspaceRoot, canonicalRoot(root))
  assert.equal(resolved.workspaceId, workspaceId(root))
  assert.equal(resolved.source, 'registry')
  assert.equal(resolved.repositoryRoot, repositoryRootOf(root))
})

test('the cwd is the workspace when the registry does not know the path', () => {
  const root = tempRoot('unregistered')
  const registry = { resolveByPath: () => null }
  const resolved = resolveWorkspace({ registry, cwd: root })
  assert.equal(resolved.workspaceId, workspaceId(root))
  assert.equal(resolved.source, 'cwd')
})

test('a session id alone resolves nothing and fails closed', () => {
  assert.throws(() => resolveWorkspace({ sessionId: 'session-1' }), error => {
    assert.equal(error.code, WORKSPACE_IDENTITY_ERROR)
    assert.match(error.message, /session-1/)
    return true
  })
})

test('the error code is what callers branch on', () => {
  const error = new WorkspaceIdentityError('no workspace', { sessionId: 's' })
  assert.equal(error.code, WORKSPACE_IDENTITY_ERROR)
  assert.equal(error.name, 'WorkspaceIdentityError')
  assert.deepEqual(error.details, { sessionId: 's' })
})

test('a file is not a workspace: the root must be a folder', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'director-file-root-')), 'notes.txt')
  writeFileSync(file, 'not a folder\n')
  assert.throws(() => canonicalRoot(file), error => error.code === 'workspace-unresolved' && /must be a folder/.test(error.message))
})
