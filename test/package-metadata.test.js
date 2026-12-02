/**
 * Package metadata contract. The host resolves a plugin's display metadata
 * (title, description, icon) through the package it was inserted under: it
 * reads `<packageName>/package.json` only when the patch entry names that same
 * package, and otherwise looks for `<specifier>/icon` and refuses an icon whose
 * file is not owned by a package of that name. An entry that pointed at an
 * alias name therefore lost its icon while the package itself was healthy, so
 * these tests pin the entry name to the package name and keep the icon inside
 * the package.
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function packageJson(directory) {
  return JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'))
}

function firstInsert(directory) {
  const patch = readFileSync(resolve(directory, 'cordis.patch.yml'), 'utf8')
  const inserted = patch.match(/^\s*-\s+id:\s*(\S+)\s*\n\s*name:\s*['"]?([^'"\n]+)['"]?\s*$/m)
  assert.ok(inserted, `${directory}/cordis.patch.yml declares an inserted entry`)
  return { id: inserted[1], name: inserted[2] }
}

test('the plugin entry names its own package so the host can read the manifest', () => {
  const manifest = packageJson(root)
  const entry = firstInsert(root)

  assert.equal(entry.name, manifest.name)
  assert.equal(entry.id, 'dsh-director', 'the entry id stays for settings written before the rename')
})

test('the icon the manifest declares is a regular file inside the package', () => {
  const manifest = packageJson(root)
  assert.equal(typeof manifest.icon, 'string')
  assert.equal(isAbsolute(manifest.icon), false, 'the host rejects an absolute icon path')

  const icon = resolve(root, manifest.icon)
  assert.ok(icon.startsWith(root + '/'), 'the host rejects an icon outside the package directory')
  assert.ok(statSync(icon).isFile())
  assert.ok(statSync(icon).size <= 256 * 1024, 'the host rejects an icon above 256 KiB')
})

test('the board entry names the board package as well', () => {
  const board = resolve(root, 'board')
  const entry = firstInsert(board)

  assert.equal(entry.name, packageJson(board).name)
})

test('the control-centre client bundle registers under the package name', () => {
  const source = readFileSync(resolve(root, 'client.js'), 'utf8')
  const registered = source.match(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/)
  assert.ok(registered, 'client.js registers a module')
  assert.equal(registered[1], packageJson(root).name, 'the host creates the module by the inserted entry name')
})

test('the board client bundle registers under the board package name', () => {
  const board = resolve(root, 'board')
  const source = readFileSync(resolve(board, 'lib/client.js'), 'utf8')
  const registered = source.match(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/)
  assert.ok(registered, 'board/lib/client.js registers a module')
  assert.equal(registered[1], packageJson(board).name, 'the host creates the module by the inserted entry name')
})

test('the host inserts the entry under the name the client bundle registers', () => {
  const manifest = packageJson(root)
  const entry = firstInsert(root)
  const source = readFileSync(resolve(root, 'client.js'), 'utf8')
  const registered = source.match(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/)
  assert.ok(registered, 'client.js registers a module')
  assert.equal(entry.name, registered[1], 'the client module lookup uses the inserted entry name')
  assert.equal(registered[1], manifest.name)
})

test('the package metadata points at the canonical repository', () => {
  const manifest = packageJson(root)
  const canonical = 'https://github.com/g0GobliN/sutra-orchestra'

  assert.match(manifest.repository.url, /github\.com\/g0GobliN\/sutra-orchestra\.git$/)
  assert.equal(manifest.homepage, `${canonical}#readme`)
  assert.equal(manifest.bugs.url, `${canonical}/issues`)
})
