# Renaming the product to Sutra Orchestra

The product is **Sutra Orchestra**. The GitHub repository is renamed by the owner;
until then this document is the checklist that keeps the rename honest instead of
half-applied.

## Renamed now

| Surface | Before | After |
| --- | --- | --- |
| README, CHANGELOG, docs prose | "Director" | "Sutra Orchestra" |
| Skill id and directory | `skills/director/`, `name: director` | `skills/sutra-orchestra/`, `name: sutra-orchestra` |
| Pointer injected into a CEO turn | `Director skill: skills/director/SKILL.md …` | `Sutra Orchestra skill: skills/sutra-orchestra/SKILL.md …` |

Renaming the skill directory is what makes `sutra-orchestra` appear in the skill
catalog; the catalog is rebuilt by the host, so a running session keeps the old id
until it reloads.

## Deliberately not renamed yet

| Surface | Value | Why it waits |
| --- | --- | --- |
| DSH package id | `dsh-director` | The profile links it by name (`~/.dsh/profiles/desktop/package.json`, `"dsh-director": "link:…"`). Renaming it silently breaks an installed profile until the link is rewritten in the same breath. |
| Tool ids | `director_spawn`, `director_task`, `director_kanban`, … | Every prompt, skill, operator habit and the host's own permission surface names them. A rename needs one release that accepts both. |
| Bundled board package | `dsh-director-board` | An installed profile links the board by name in `node_modules`; renaming it in the same breath as the branding would make the board vanish from a running installation. |
| Board composition ids | `dsh-director-board*` | Same reason: the profile composition names them. |
| State directory | `~/.dsh/director` | Live state: tasks, workers, events, memory, merge allowances. Moving it needs a migration that copies once and keeps a fallback path. |
| Agent names in a live team | `coder-ab`, `coder-board`, … | A name is bound to the session that created it; renaming mid-run loses the binding. |

## Order for the rename release

1. Add `sutra-orchestra` as the package name and keep `dsh-director` as a published
   alias for one release, so an installed profile keeps loading.
2. Register both tool prefixes: `director_*` forwards to the same implementation as
   `orchestra_*`, with `director_*` marked deprecated in its description.
3. Migrate state: if `~/.dsh/director` exists and `~/.dsh/sutra-orchestra` does not,
   copy the tree once, write a `migrated-from` marker, and read the new path first.
4. Rewrite the profile link and the board composition ids in one release with an
   alias for both old names, so neither a link nor a composition entry breaks.
5. Only then delete the aliases, and say in the release note that `director_*` is
   gone.

## What a session sees before the rename release

- The plugin, the tools and the state directory still say `director`.
- Everything a person reads — the README, the changelog, the skill, the board — says
  **Sutra Orchestra**.
