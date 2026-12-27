# Skills

Coral skills are instruction packs the model can load on demand. They are not a
plugin loader: a skill cannot add tools or permissions, and Coral never
auto-executes files under `scripts/`.

## Prompt and loading

Coral reads personal standing rules from `AGENTS_HOME/AGENTS.md` (default
`~/.agents/AGENTS.md`). In the TUI, `coral exec`, ACP and durable tasks,
Ollama uses `AGENTS_HOME/AGENTS.local.md` in place of that file when available.
If the local file is missing, Coral silently uses `AGENTS.md`. If it is blank
or unreadable, Coral falls back to `AGENTS.md`. Warnings appear in the TUI
and `/status`, on exec stderr, in ACP updates or in the job's event log.
This choice leaves project instructions and skill lookup
unchanged. Each personal instruction file has a 32 KiB read limit.

Hosted models (`anthropic/`, `openai/`, and `google/` refs) always use
`AGENTS.md` as loaded, plus a skill catalog of up to 6 KiB. For Ollama models,
standing rules and the discovered skill catalog (`name` and bounded `description`) share a
prompt allowance of one eighth of the
context window, between 4 KiB and 10 KiB. While skills are available, standing
rules take at most half of it (and never more than 4 KiB); the catalog gets the
rest, up to 6 KiB. When the selected file is cut, the TUI and `/status` say how
much was loaded. Catalog entries from project roots are marked `(project)` so
the model can tell repository-supplied packages from personal ones. Personal
skills come first. A catalog that does not fit ends with an omitted-count line,
and calling `skill` with an unknown name lists every winner, by name only when
the full list passes 16 KiB.

Catalog descriptions are capped at 80 characters for Ollama and 120 for hosted
models. To limit which skills appear in Ollama's catalog, set
`skills.localAllowlist` in your user `~/.coral.json`:

```json
{
  "skills": {
    "localAllowlist": ["code-review", "simplification-review"]
  }
}
```

Names match case-insensitively. An empty array hides the local catalog; missing
or malformed values keep all discovered names eligible for the prompt budget.
Unknown names are ignored. Hosted catalogs are unaffected, and project
`.coral.json` cannot set this preference. This filters only the prompt catalog:
the `skill` tool can still load any installed skill by name, and `/skills`,
`coral skills`, and slash commands still expose the full discovery index.

Interactive, exec, and ACP sessions all load skills and standing rules. With no
skills installed, the `skill` tool is not offered. Skills are discovered once
per Agent, so new packages appear after a restart or session switch.
`coral exec --permission-profile none` exposes no tools, so no catalog is
shown, but standing rules are still included.

The model calls the built-in `skill` tool to load `SKILL.md` or a confined file
under `references/`. Loads are capped at 1 MiB and reject `..`, absolute paths,
symlink escape, non-regular files, and every other package directory. Skill
scripts are never read or executed by this tool.

## Discovery and precedence

Each package directory needs a `SKILL.md` with YAML-like `name` and
`description` frontmatter. A value may wrap onto indented lines, and `description` may be a `>` or `|` block scalar. Names start with an ASCII letter or digit, continue with ASCII letters, digits, `.`, `_`, or `-`, are at most 128 characters long, and have ASCII case-insensitive identity while authored casing remains visible.

Precedence is:

1. `AGENTS_HOME/skills/<package>` (personal)
2. `<cwd>/.coral/skills/<package>`
3. `<cwd>/.agents/skills/<package>`

Personal package symlinks are allowed because `AGENTS_HOME` is user-owned; all
subsequent file loads remain confined to the resolved package. Project skill
roots must resolve inside the checkout, and project packages must resolve inside
their corresponding resolved skill root. A project root or package symlink that
escapes is skipped. `coral skills` and `/skills` list each skipped package with
the reason; a folder without a `SKILL.md` is ignored.

For a case-folded collision, the higher-precedence package wins. Packages in
the same source use code-point lexical package-path order as a deterministic
tie-breaker. The winning catalog is immutable, and both `coral skills` and
`/skills` show the winner plus every rejected package's authored name, source,
and resolved root. Only the winner reaches the model catalog or slash registry.

## Commands

```bash
coral skills             # list winners, rejected collisions, and skipped packages
coral -C repo skills     # list for another workspace
coral skills path        # print AGENTS_HOME/skills
```

Coral never copies packages into or scans `CORAL_HOME/skills`.

`/skills` is observational. Each winning skill is also a slash command, such as
`/simplification-review`. Only the full name (case-insensitive) runs a skill;
completion fills in partial names. Built-ins win exact collisions. Optional text after the skill
name becomes additional user instruction. The typed command is retained in the
transcript, input history, session title, and restored sessions; the model sees
a semantic instruction to call `skill` for the resolved winner.

All skill results in the active turn are protected from tool-result pruning.
After the turn completes, the newest completed skill result remains protected
for follow-up context; earlier skill results return to ordinary pruning rules.

## Related

[CLI](cli.md) · [TUI](tui.md) · [Tools](tools.md) ·
[Configuration](configuration.md) · [Context](context.md)
