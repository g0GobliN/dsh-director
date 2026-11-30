/**
 * The Director skill is doctrine that ships with the plugin: the package carries
 * the file, the frontmatter is what a skill loader needs, and the CEO prompt
 * points at it exactly once instead of copying it.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createCompany } from '../lib/core.js'
import { ceoSection } from '../lib/prompt.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillFile = join(root, 'skills', 'director', 'SKILL.md')
const POINTER = 'Director skill: skills/director/SKILL.md — read it before running a card'

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  assert.ok(match, 'the skill starts with a frontmatter block')
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
    if (field) fields[field[1]] = field[2].trim()
  }
  return fields
}

function workspace() {
  const home = mkdtempSync(join(tmpdir(), 'director-skill-'))
  return { home, company: createCompany({ home }), dispose: () => rmSync(home, { recursive: true, force: true }) }
}

test('the skill file ships inside the package', () => {
  assert.equal(existsSync(skillFile), true, `missing ${skillFile}`)
  let pkg
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  } catch (error) {
    assert.fail(`package.json is not readable as JSON: ${error.message}`)
  }
  assert.equal(pkg.files.includes('skills/'), true, 'package.json files must ship skills/')
})

test('the frontmatter names the skill and says when to use it', () => {
  const fields = frontmatter(readFileSync(skillFile, 'utf8'))
  assert.equal(fields.name, 'director')
  assert.ok(fields.description.length > 0, 'the description is required')
  assert.match(fields.description, /card, its plan, its stages and gates/i)
  assert.match(fields.description, /give the bots this task/)
  assert.match(fields.description, /run the company/)
  assert.match(fields.description, /advance this card/)
})

test('the body carries the vocabulary, the loop, the dependencies and the invariants', () => {
  const text = readFileSync(skillFile, 'utf8')
  for (const heading of ['## Vocabulary', '## The loop', '## Dependencies', '## Invariants you never try to bypass']) {
    assert.ok(text.includes(heading), `missing ${heading}`)
  }
  for (const term of ['**Card**', '**Plan**', '**Stage**', '**Gate**', '**Evidence**']) {
    assert.ok(text.includes(term), `missing ${term}`)
  }
  assert.match(text, /`debug-bug`/)
  assert.match(text, /`pr-check <n> --comment` is the repository's CLI gate, not a skill/)
  assert.match(text, /worker cap/i)
  assert.match(text, /One worker per card/)
  assert.match(text, /Done requires evidence/)
  assert.match(text, /exact head commit/)
  assert.match(text, /goal file is read, never edited/)
})

test('the CEO prompt carries exactly one pointer and no copy of the skill body', () => {
  const { company, dispose } = workspace()
  try {
    const text = ceoSection(company, 'session-1')
    assert.equal(text.split(POINTER).length - 1, 1, 'the pointer must appear exactly once')
    assert.equal(text.includes('## Vocabulary'), false, 'the skill body must not be duplicated in the prompt')
    assert.equal(text.includes('The plugin holds the invariants'), false, 'the skill body must not be duplicated in the prompt')
  } finally {
    dispose()
  }
})

test('the pointer names the file that ships', () => {
  const { company, dispose } = workspace()
  try {
    const text = ceoSection(company, 'session-1')
    const line = text.split('\n').find(item => item.startsWith('Director skill:'))
    assert.ok(line, 'the CEO prompt carries the pointer line')
    const relative = line.replace(/^Director skill:\s*/, '').replace(/\s+—.*$/, '')
    assert.equal(relative, 'skills/director/SKILL.md')
    assert.equal(existsSync(join(root, relative)), true, `the pointer names ${relative}, which must exist`)
  } finally {
    dispose()
  }
})
