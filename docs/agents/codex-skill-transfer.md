# Codex: transfer repo skills (no plugin)

Goal: Codex loads this repo's skills from committed skill directories. No marketplace plugin.

## What exists

- `.claude/skills/` — canonical skill home, committed project scope. 35 skill dirs, each with `SKILL.md`. Provenance/license files sit beside them (`MATTPOCOCK-SKILLS-SOURCE.txt`, `MATTPOCOCK-SKILLS-LICENSE.txt`).
- `mattpocock-skills@claude-plugins-official` is installed at user scope in `~/.claude/plugins/cache/`, but `.claude/settings.json` sets it to `false` for this repo.
- `.claude/settings.json` also turns off personal/global skills via `skillOverrides: "off"`; the same list is documented in `CLAUDE.md` → "Disabled skills".

## What to do

1. Source: `.claude/skills/`. Transfer every skill dir to Codex's repo skill location `.agents/skills/<name>/` — same dir name, `SKILL.md` and sibling files intact.
2. Do not copy from `~/.claude/skills/`, `~/.agents/skills/`, or `~/.claude/plugins/cache/` — those are duplicate/drifting copies.
3. Exclude these disabled skills (do not transfer or load):
   `agent-reach`, `brandkit`, `btw`, `find-skills`, `openmotion`, `openmotion-*`, `video-edit`, `video-shotcraft`, `video-talkcraft`, `video-understand`.
4. Do not install or enable any plugin. Do not edit anything under `.claude/`.
5. Touch nothing outside `.agents/skills/`.

## Why we did it this way

- Repo-committed skills travel with the clone; no marketplace or plugin-cache dependency.
- Plugin cache + user-scope copies drift from the repo copy (duplicates under different names in the skill list). One canonical copy avoids ambiguity.
- Disabled list is deliberate: same exclusions in Claude settings, CLAUDE.md, and Codex.
- `CLAUDE.md` and root `AGENTS.md` are identical; project rules are already reachable from `AGENTS.md`.

## Verify before done

- Skill dir count under `.agents/skills/` == non-disabled skill dirs in `.claude/skills/` (currently 35).
- Each transferred dir has `SKILL.md`; none of the disabled skills present.
- Refresh/restart Codex; skills appear once each from project scope, no duplicates.
- `git status`: new files only under `.agents/skills/`; no modifications elsewhere.

## References

- `.claude/skills/` — canonical skills
- `.claude/settings.json` — `skillOverrides` off-list, `enabledPlugins: false`
- `CLAUDE.md` (`AGENTS.md`) — "Agent skills" / "Disabled skills"
- `docs/plans/2026-12-17-agent-config-discipline-PLAN.md` — decision record (canonical skill home `.claude/skills/`, no duplicate plugin copies)
