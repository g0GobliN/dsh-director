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

/** The number in a goal file's name: `goal.md` is 0, `goal7.md` is 7. */
export function goalIndex(name) {
  const match = String(name ?? '').match(GOAL_NAME)
  return match ? Number(match[1] || 0) : -1
}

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
    .sort((a, b) => goalIndex(a) - goalIndex(b))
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
 * Records one goal line in the highest-numbered file, starting the next file
 * when the current one is full. The append is the point: a task that is never
 * written down is never tracked. The cap counts characters, not bytes, so a
 * multi-byte subject does not rotate early.
 */
export function recordGoal(root, { subject, objective, taskId, at = new Date().toISOString() }, maxChars = GOAL_MAX_CHARS) {
  if (!root) return null
  let file = ensureGoalFile(root)
  if (!file) return null
  try {
    const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const line = `- ${at.slice(0, 10)} · ${taskId ?? 'task'} — ${subject ?? 'untitled'}${objective ? `: ${String(objective).replace(/\s+/g, ' ').slice(0, 300)}` : ''}\n`
    // The line about to be written counts against the cap: checking only the
    // current size would let the file overshoot by a line every rotation.
    if (text.length + line.length > maxChars) {
      // Two spawns can see the same full file: an exclusive create means the
      // loser picks the next free index instead of overwriting the winner.
      let index = goalIndex(file.slice(root.length + 1)) + 1
      for (;;) {
        const next = join(root, `goal${index}.md`)
        try {
          writeFileSync(next, header, { encoding: 'utf8', flag: 'wx' })
          file = next
          break
        } catch (error) {
          if (error?.code !== 'EEXIST' || index > 1_000) return null
          index += 1
        }
      }
    }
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
    // The caller has to know whether the names are really there: a silently
    // failed exclude writes the goal files into the published repository.
    const after = readFileSync(file, 'utf8').split('\n')
    return ['goal.md', 'goal*.md'].every(name => after.includes(name))
  } catch {
    return false
  }
}
