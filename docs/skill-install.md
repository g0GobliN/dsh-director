# Installing the Director skill on a machine

Director ships one skill at `skills/director/SKILL.md`. A package directory is
not scanned automatically: the host's `skill-filesystem` service reads project
roots, the user roots under `$DSH_HOME`, and every directory listed in
`customSkillDirs`. Register the directory once per machine and profile.

The profile patch is user state. Director's repository ships this procedure and
the copy-ready block below; it does not write your profile for you.

## 1. Install or link the plugin

From a DeepSeek Harness session:

```ts
plugin_manager({ action: 'install_bundle', target: '<absolute path to the dsh-director checkout>' })
```

`install_bundle` links the checkout into the active profile, so
`<profile>/node_modules/dsh-director` resolves to it and later updates in the
checkout are picked up without reinstalling. The skill directory the next step
registers is the one inside that linked checkout.

## 2. Add the skills directory to `customSkillDirs`

Open `$DSH_HOME/profiles/<profile>/cordis.patch.yml` and find every
`skill-filesystem` row that declares `customSkillDirs`. A profile normally has
one per agent preset that ships its own skill list — the desktop profile ships
two, one for the CEO preset and one for the standard preset — and the skill is
only discoverable in a session whose preset lists it. Add this entry to each
list, keeping the entries already there:

```yaml
      customSkillDirs:
        - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')
        - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('dsh-director')), 'skills')
```

Adjust the indentation to the list you are editing. `baseUrl` is the Loader
context URL that every `!!js` expression already sees; `createRequire(baseUrl)`
resolves `dsh-director` through the profile link, and `dirname(...)` plus
`skills` points at the package's own directory. Nothing is hardcoded to a
particular checkout path.

The two rows can be written as plain scalars (above) or, when the surrounding
lines use the shipped preset's single-quoted style, as:

```yaml
        - !!js 'process.getBuiltinModule(''node:path'').join(process.getBuiltinModule(''node:path'').dirname(process.getBuiltinModule(''node:module'').createRequire(baseUrl).resolve(''dsh-director'')),
          ''skills'')'
```

Resolve the package's main entry, not `dsh-director/package.json`: the package
declares an `exports` map that does not expose `package.json`.

## 3. Restart the host

Quit and reopen the app (or restart the `dsh` process) so the profile and its
skill roots are composed again. Reloading the page is not enough for a host-side
`customSkillDirs` change.

## Verify

Resolve the directory the expression produces, from the profile that should
discover the skill:

```bash
PROFILE="$DSH_HOME/profiles/<profile>"
node -e '
const { createRequire } = require("node:module")
const { existsSync } = require("node:fs")
const { dirname, join } = require("node:path")
const { pathToFileURL } = require("node:url")
const profile = process.argv[1]
const entry = createRequire(pathToFileURL(join(profile, "package.json"))).resolve("dsh-director")
const skills = join(dirname(entry), "skills")
console.log(`registered root: ${skills}`)
if (!existsSync(join(skills, "director", "SKILL.md"))) {
  console.error("director/SKILL.md is missing under that root")
  process.exit(1)
}
' "$PROFILE"
```

It prints `registered root: <checkout>/skills`; the check exits non-zero when the
skill file is not there. After the restart, the session's skill catalog lists
`director`, and loading it by name returns the frontmatter description that
starts with "Use when running the Director company flow".

The CEO prompt also carries the pointer line
`Director skill: skills/director/SKILL.md — read it before running a card`. That
pointer and the catalog registration are complementary: the pointer lets a
session read the file from a path, and the registration is what makes the skill
discoverable by name.
