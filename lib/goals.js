/**
 * Goal files: before the director executes or delegates, the workspace must show
 * what it is trying to achieve. A goal file is an ordinary Markdown file at the
 * repository root (`goal.md`, then `goal1.md`, `goal2.md` … when it fills up),
 * kept out of version control through `.git/info/exclude` — never `.gitignore`,
 * which would publish the name.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** How much text one goal file holds before the next one starts. */
export const GOAL_MAX_CHARS = 20_000
export const GOAL_NAME = /^goal(\d*)\.md$/i

const header = '# Goals\n\nWhat this workspace is trying to achieve, newest entry last.\n\n'

/** Every goal file present at the root, in file order. */
export function goalFiles(root) {
  if (!root || !existsSync(root)) return []
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return []
  }
  return names
    .filter(name => GOAL_NAME.test(name))
    .sort((a, b) => (Number(a.match(GOAL_NAME)[1] || 0)) - (Number(b.match(GOAL_NAME)[1] || 0)))
}

/** The file new entries belong in: the last existing one, or `goal.md`. */
export function goalFileFor(root) {
  const files = goalFiles(root)
  return files.length ? join(root, files[files.length - 1]) : join(root, 'goal.md')
}

/** Creates the first goal file when the workspace has none. */
export function ensureGoalFile(root) {
  if (!root) return null
  const existing = goalFiles(root)
  if (existing.length) return join(root, existing[existing.length - 1])
  const file = join(root, 'goal.md')
  try {
    mkdirSync(root, { recursive: true })
    writeFileSync(file, header, 'utf8')
  } catch {
    return null
  }
  return file
}

/**
 * Records one goal line, starting the next file when this one is full. The
 * append is the point: a task that is never written down is never tracked.
 */
export function recordGoal(root, { subject, objective, taskId, at = new Date().toISOString() }) {
  if (!root) return null
  let file = ensureGoalFile(root)
  if (!file) return null
  try {
    if (statSync(file).size >= GOAL_MAX_CHARS) {
      const index = Number(goalFileFor(root).match(GOAL_NAME)[1] || 0) + 1
      file = join(root, `goal${index}.md`)
      writeFileSync(file, header, 'utf8')
    }
    const line = `- ${at.slice(0, 10)} · ${taskId ?? 'task'} — ${subject ?? 'untitled'}${objective ? `: ${String(objective).replace(/\s+/g, ' ').slice(0, 300)}` : ''}\n`
    writeFileSync(file, line, { encoding: 'utf8', flag: 'a' })
  } catch {
    return null
  }
  return file.slice(root.length + 1)
}

/** The git exclude file this repository's worktrees share, if there is one. */
export function excludeFile(root) {
  const dot = join(root, '.git')
  if (!existsSync(dot)) return null
  let dir = dot
  try {
    if (statSync(dot).isFile()) {
      const text = readFileSync(dot, 'utf8')
      const match = text.match(/gitdir:\s*(.+)/)
      if (!match) return null
      dir = match[1].trim()
    }
    const common = join(dir, 'commondir')
    if (existsSync(common)) dir = join(dir, readFileSync(common, 'utf8').trim())
  } catch {
    return null
  }
  return join(dir, 'info', 'exclude')
}

/**
 * Keeps the goal files out of git, in the repository-local exclude file. Returns
 * true when the names are listed afterwards.
 */
export function excludeGoals(root) {
  const file = excludeFile(root)
  if (!file) return false
  try {
    mkdirSync(join(file, '..'), { recursive: true })
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const lines = text.split('\n').filter(Boolean)
    const missing = ['goal.md', 'goal*.md'].filter(name => !lines.includes(name))
    if (missing.length) writeFileSync(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`, 'utf8')
    return missing.length === 0 || true
  } catch {
    return false
  }
}
