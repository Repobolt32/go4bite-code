# Agent-config discipline — PLAN (implemented 2026-12-17)

Date: 2026-12-17
Status: Implemented in the working tree (staged, not committed). See §8 for the implementation log and remaining owner decisions.
Scope: Claude Code + cross-agent config of `go4bite-code` (working system only, no app source).
Reference studied: `E:\desktop\go4bite-saas` working system (config/docs only).

Canonical sources: official Claude Code docs (`code.claude.com/docs/en/{memory,skills,settings,settings-reference,sub-agents,mcp}.md`), `go4bite-code/.claude`, `.agents`, `.gitignore`, `package.json`, and `go4bite-saas/.claude`, `.gitignore`, `CLAUDE.md`, `docs/agents/`.

---

## 1. Audit — what is actually wrong in go4bite-code

### 1.1 Project skills are not loading (highest impact)

- `.agents/skills/` has 32 skills. `.claude/skills/` contains only one entry — a **real directory copy** of `playwright-best-practices` (not a junction), identical to the `.agents` copy.
- `.claude/skills/` is gitignored (`package.json` says run `npm run skills:link` once per clone; `.gitignore:150`).
- `scripts/link-agent-skills.mjs` skips any path that already exists as a real directory, so re-running `skills:link` will never replace that copy; and nothing runs it automatically (no `postinstall`/`prepare`).
- Result in a live session: 1 of 32 project skills loads from project scope. The ~18 Matt Pocock skills visible in-session come from **user scope** `~/.claude/skills`, not the repo.
- Drift confirmed between project and user copies: `.agents/skills/implement/SKILL.md` vs `~/.claude/skills/implement/SKILL.md` (user copy has the newer risk-classified review-gate paragraph); user `pr/` has an extra `agents/` folder. Third copy sits in the installed `mattpocock-skills` plugin cache.

### 1.2 Blanket `*.json` ignore blocks standard project files

- `.gitignore:59` is `*.json`, patched with per-file `!` exceptions (`.mcp.json`, `package.json`, `capacitor.config.json`, `tsconfig.json`).
- It silently ignores `.claude/settings.json` — the documented shared-project settings location.
- It ignores all **130 JSON assets** of `.agents/skills/design-taste-frontend` (0 tracked, 130 untracked-ignored).

### 1.3 No shared project settings; dead/half-landed config

- Project `.claude/` has only `agents/diff-reviewer.md` (valid, standard) and the ignored skills copy. No `.claude/settings.json`.
- `package.json` script `"stop-gate": "node scripts/stop-gate.mjs"` — `scripts/stop-gate.mjs` does not exist in HEAD.
- `docs/plans/2026-12-08-session-discipline-protocol-PLAN.md` says "Adopted", but its `Session discipline` block is not in current `CLAUDE.md` and the Stop-hook files were never committed.
- `.agents/memory/` is a third memory system Claude Code does not auto-load: `MEMORY-root.md` is a 120-byte tombstone; nothing in `CLAUDE.md` references the directory.
- `.agents/rules/GEMINI.md` contains `@CLAUDE.md`, which resolves relative to `.agents/rules/` where no `CLAUDE.md` exists (root `GEMINI.md → AGENTS.md → @CLAUDE.md` already covers it).
- `~/.claude/skills/video-edit` and `video-understand` are dangling symlinks (targets moved to `~/.agents/skills-disabled/`).

### 1.4 Machine-local clutter (user scope, affects every project)

- 14 `settings.json*.bak*` backups in `~/.claude/`.
- `~/.claude/settings.local.json` is not a documented settings location (user scope is `~/.claude/settings.json` only) — its allow rules likely do nothing.
- `~/.mcp.json` is an empty stub (`{"mcpServers":{}}`) and `~/.claude/mcpServers.json` is a non-standard stale copy of context7 containing a plaintext key that is also in `~/.claude.json`.
- Empty `~/.claude/agents/` and `~/.claude/rules/` dirs.
- Root sprawl in repo: 15 root `.md` files (`todo.md`, `todo2.md`, `manual_testing*.md`, `review-*.md`, `HANDOFF-E2E.md`, `aihero-tdd.md`, `v2-ui.md`, …), untracked `gsizes.html` / `gtest.html`, `CLAUDE-SECURITY-20261126-155750/`.

### 1.5 What is already correct — do not churn

- Root `CLAUDE.md` + `~/.claude/CLAUDE.md` are the documented standard locations.
- `.claude/agents/diff-reviewer.md` frontmatter (`name`, `description`, `tools`) is valid; project scope is right.
- `.mcp.json` at repo root is the documented project-scope MCP file; `chrome-devtools` + `playwright-persistent` in `~/.claude.json` project entry are documented local scope.
- `AGENTS.md` importing `@CLAUDE.md` is a good cross-agent arrangement (Claude Code 2.1.351 also reads `AGENTS.md` natively; root `CLAUDE.md` takes precedence so nothing double-loads).
- Symlinked skill folders are a documented Claude Code capability — the `.agents/skills` idea is valid, only the wiring is unfinished.

---

## 2. Lessons from `E:\desktop\go4bite-saas` (working system)

### 2.1 Practices worth adopting

1. **One canonical skill store, committed under `.claude/skills/`.**
   - 21 skills live as plain directories in `.claude/skills/`; there is no `.agents/skills` duplicate tree.
   - `.gitignore` tail replaces the ad-hoc ignores:
     ```
     # agent config: commit shared repo settings and skills, never personal state
     .claude/*
     !.claude/settings.json
     !.claude/skills/
     !.claude/skills/**
     # machine-local Claude settings (never commit)
     .claude/settings.local.json
     ```
     The later `!` negations override the earlier `*.json` rule for these paths (git check: `.claude/settings.json` is not ignored there).
2. **Project settings quiet global skill/plugin noise.**
   - `.claude/settings.json` carries `$schema`, `skillOverrides` (`"off"` for agent-reach, btw, find-skills, openmotion-*, video-*), and `enabledPlugins: false` for `mattpocock-skills@claude-plugins-official`, `claude-security@claude-plugins-official`, `lemo-opuscar@lemolab`.
   - `CLAUDE.md` adds a matching `### Disabled skills` section so the model does not try to invoke them.
   - `skillOverrides` is documented in official settings reference (`on` / `name-only` / `user-invocable-only` / `off`).
3. **Vendored skills carry provenance.**
   - `.claude/skills/MATTPOCOCK-SKILLS-SOURCE.txt` (upstream repo, v1.3.1, vendored date) + `MATTPOCOCK-SKILLS-LICENSE.txt` (MIT).
   - Saas copies carry the newer `implement` review-gate text matching the user's customized copy, plus newer `improve-codebase-architecture` and `pr` (`agents/` folder).
4. **`docs/agents/current-work.md` as durable session state.**
   - `CLAUDE.md` opens with: read `docs/agents/current-work.md` first; update at the end of each batch instead of re-deriving state from `git log` / `gh issue list`.
   - The file holds: current branch + HEAD, open PRs, ticket frontier, next step, per-slice landed table, residual obligations, gate commands.
   - This is the durable, repo-visible form of the 2026-12-08 session-discipline rules (R2 "settled findings → file immediately", fresh-session continuity).
5. **Per-slice verification/handoff docs in `docs/agents/`.**
   - `s1-verification.md`, `s2-verification.md`, `s4-verification.md`: gates-run table with exact commands and results, environment limitations, what remains for the next session (e.g. real-phone residual).
6. **Extra skills available for porting** (from saas `.claude/skills/`):
   - `handoff` — compresses the session into a handoff doc written to the OS temp dir (outside the workspace), includes "suggested skills" for the next agent, no duplication of existing artifacts, redacts secrets.
   - `implement-spec` — ticket-graph implementation with worktree-isolated implementer/merger subagents and risk-based review.
   - `git-guardrails-claude-code` — template for a `PreToolUse` Bash hook blocking `git push`, `reset --hard`, `clean -f`, `branch -D`, `checkout .`; includes `scripts/block-dangerous-git.sh`.
   - Updated `implement`, `improve-codebase-architecture`, `pr`.

### 2.2 Do not copy from saas

- **Skill/config mirrors inside the repo's `.scratch/`** (`.scratch/claude-sync/stage/skills/**`, `.scratch/vm-config-sync/stage/**`): saas's own `docs/agents/s1-verification.md` records 14 test-collection failures and 50 lint errors caused by vitest/eslint picking up those untracked mirrors. Keep sync snapshots outside the repo, or exclude `.scratch/` in vitest/eslint.
- **Unfinished commit state**: in saas, `.claude/settings.json` and 18 of 21 `.claude/skills/` dirs are untracked (`git status` `??`). The `.gitignore` pattern is right; the commit is not done. In go4bite-code, commit the settings + skills together.
- **`AGENTS.md` with only the Next.js auto block**: non-Claude harnesses reading `AGENTS.md` get no project rules. go4bite-code's `AGENTS.md` (`@CLAUDE.md`) is better — keep it.
- **Dormant `.githooks/pre-commit`**: exists in saas but `core.hooksPath` is unset in this clone, so it does nothing unless configured. Any hook we add must be wired or documented.
- **`.agents/environment.json` / `.agents/skills.json`**: appear to be non-Claude harness manifests (Antigravity-style skills include/exclude and an install command); no in-repo consumer found [unverified consumer]. Do not add these unless a harness needs them.
- Saas also has no `stop-gate`, no session hook, and no `.claude/agents/`; its discipline is docs + skills, not hooks. So the missing `stop-gate` in go4bite-code is not solved by copying saas — decide restore vs delete.

---

## 3. Proposed plan for go4bite-code (ordered)

### Phase A — canonical skills + shared settings (standard layout)

1. **Pick canonical skill home.** Recommended: commit skills directly under `.claude/skills/`.
   - Move/copy `.agents/skills/*` (32 skills) → `.claude/skills/`.
   - Replace the stray `playwright-best-practices` real copy with the canonical one.
   - Delete `scripts/link-agent-skills.mjs` + `package.json` `skills:link` script, and the `.claude/skills/` ignore comment, once `.claude/skills` is committed.
   - Reconcile drifted copies using the saas versions: `implement` (risk-classified review gate), `pr` (`agents/`), `improve-codebase-architecture`; compare `tdd`, `writing-for-agents` before overwriting.
   - Add `MATTPOCOCK-SKILLS-SOURCE.txt` + `MATTPOCOCK-SKILLS-LICENSE.txt` provenance.
   - Optionally port `handoff`, `implement-spec`, `git-guardrails-claude-code`.
   - Only keep `.agents/skills/` if another harness actually reads it [unverified]; if kept, `.agents/skills` should be reduced/removed to avoid a second copy, or symlinked.
2. **Fix `.gitignore`.**
   - Add the saas-style `.claude/*` / `!.claude/settings.json` / `!.claude/skills/` / `!.claude/skills/**` block (after `*.json` so negations win) and keep `.claude/settings.local.json` ignored.
   - Confirm `git check-ignore` on: `.claude/settings.json`, `.claude/skills/<name>/SKILL.md`, `.agents/skills/design-taste-frontend/assets/**/*.json` (the 130 JSONs).
   - If `.agents/skills` stays, un-ignore its JSON assets too; otherwise no action needed once moved to `.claude/skills` (the `!.claude/skills/**` negation covers them — verify).
3. **Create committed `.claude/settings.json`.**
   - `$schema`, `skillOverrides: "off"` for personal/global skills that should not run in this repo (candidate list: `agent-reach`, `btw`, `find-skills`, `stitch-*`, `video-*`, `openmotion-*`; confirm list), `enabledPlugins: false` for `mattpocock-skills@claude-plugins-official` (and unused plugins) so the vendored repo skills are the only copy.
   - Mirror the list in a short `### Disabled skills` section in `CLAUDE.md` (saas pattern).
   - No hooks/permissions unless the owner wants them.

### Phase B — session state discipline (from saas)

4. **Create `docs/agents/current-work.md`** for go4bite-code: current branch/PRs/ticket frontier/next step/residual verification items. Add a "Current work: read `docs/agents/current-work.md` first; update at end of each batch" line near the top of `CLAUDE.md`.
5. **Retire `.agents/memory/`.**
   - Fold durable gotchas from `.agents/memory/MEMORY.md` into `CLAUDE.md` or `.claude/rules/` (supported, path-scopable) and/or `docs/agents/`.
   - Delete `MEMORY-root.md` tombstone, stale `project-conventions.md` (or fold the still-valid rule), and `.agents/rules/GEMINI.md`.
   - Verify nothing imports `.agents/memory`.

### Phase C — repair / decide dead config

6. **`stop-gate`**: either delete the `package.json` script (recommended unless enforcement is wanted; saas relies on docs + skills, no hook) or restore `scripts/stop-gate.mjs` + register a hook in `.claude/settings.json`. Update the stale "Adopted" status line in `docs/plans/2026-12-08-session-discipline-protocol-PLAN.md` to match reality.
7. **User-scope cleanup (optional, ask first — affects all projects):**
   - remove duplicated project skills from `~/.claude/skills` once the repo copies are committed;
   - remove dangling `video-edit` / `video-understand` symlinks (or restore targets from `~/.agents/skills-disabled/`);
   - move `~/.claude/settings.local.json` allow rules into `~/.claude/settings.json` (or delete the file);
   - delete stale `~/.mcp.json` empty stub and `~/.claude/mcpServers.json` (contains a duplicated context7 key — consider rotating it);
   - archive/delete the 14 `settings.json*.bak*` files in `~/.claude/`.
8. **Root docs/scratch relocation** (needs explicit keep/move/delete list; repo rule requires confirmation before deletes/moves): `gsizes.html`, `gtest.html`, `review-*.md`, `todo*.md`, `HANDOFF-E2E.md`, `manual_testing*.md`, `aihero-tdd.md`, `v2-ui.md`, `CLAUDE-SECURITY-20261126-155750/`.

---

## 4. Verification for Phase A/B (when approved)

- `git check-ignore -v` on `.claude/settings.json` (must not ignore), `.claude/settings.local.json` (must ignore), `.claude/skills/<name>/SKILL.md`, skill JSON assets.
- `git ls-files .claude/skills | wc -l` matches filesystem count (no missing/untracked files).
- Restart session / check `/skills`: project skills appear once each from project scope, no duplicate user-scope copies, disabled skills absent.
- `npm run verify:static`, `npm run lint` (config-only; no unit/E2E impact expected).
- Fresh-clone check: no `skills:link` step needed.

## 5. Open decisions for owner

1. Canonical skill home: **(A, recommended)** commit directly to `.claude/skills/` and drop `.agents/skills` + link script, or **(B)** keep `.agents/skills` + junction and fix `skills:link` wiring + auto-run.
2. `stop-gate`: delete dead script entry, or restore script + hook.
3. `skillOverrides` off-list: confirm which global skills/plugins to disable in this repo.
4. Port extra saas skills (`handoff`, `implement-spec`, `git-guardrails-claude-code`) — yes/no.
5. User-scope cleanup items in Phase C.7 — approve individually.
6. Root clutter relocation list.

---

## 6. Review of `go4bite-saas` CLAUDE.md (2026-12-17)

Verdict: useful and leaner than go4bite-code's 129-line `CLAUDE.md`, but not flawless.

### Strengths

- 44 lines / ~3 KB, no bloat, no contradiction-prone command tables.
- Safety core is concrete: tenant identity from proxy path only; all tenant tables via `tenantDb(tenantId)`; approval-gated file list; migrations neutral/non-destructive; never delete/move without confirmation; proof-before-done commands; Server Action `{ success, data?, error? }`; no `any`; server-side validation.
- Top of file points to `docs/agents/current-work.md` — fresh sessions read live state instead of re-deriving from `git log` / `gh issue list`.
- Matches `.claude/settings.json` (`skillOverrides: "off"` + `enabledPlugins: false`) with a `### Disabled skills` section.
- Skill setup actually matches the Matt Pocock skills layout: `docs/agents/{issue-tracker,triage-labels,domain}.md`, repo `.claude/skills/`, vendored provenance files (`MATTPOCOCK-SKILLS-SOURCE.txt` / `-LICENSE.txt`).

### Flaws found

1. **Stale DB-test rule — real contradiction.** `CLAUDE.md:14` says "Test against localhost + throwaway Supabase + Razorpay test keys; never probe a live deployment." The repo's standing policy says the opposite: `docs/agents/current-work.md:162-166` — "no Docker, no `supabase start`, no separate/throwaway Supabase ... live two-tenant suite runs against the env-configured DB"; `docs/agents/s4-verification.md:12-19` records that throwaway-DB evidence was rejected against criterion 1; commit `bf1fb8cc` retired Docker bootstrap. This is the exact contradiction class official docs warn about. `CLAUDE.md` should say "env-configured test Supabase", not "throwaway Supabase".
2. **The "proper skill setup" is not committed.** `git status` (2026-12-17): `.claude/settings.json` untracked, `AGENTS.md` untracked, 16 of 19 `.claude/skills/` dirs untracked (only `implement`, `tdd`, `writing-for-agents` tracked). A fresh clone gets no project settings, no `AGENTS.md`, and misses most skills.
3. **Skill mirrors inside `.scratch/` pollute the toolchain.** `.scratch/claude-sync/stage/skills/**` and `.scratch/vm-config-sync/stage/**` are untracked full skill copies inside the repo; saas's own `docs/agents/s1-verification.md` records 14 vitest collection failures and 50 lint errors from those mirrors.
4. **`.githooks/pre-commit` is dormant.** `core.hooksPath` is unset in this clone (`git config --get core.hooksPath` → empty), so the AWS-block scrubber never runs.
5. **Stale cross-reference.** `docs/TESTING.md:3` says counts marked *estimate* come from `AGENTS.md`, but `AGENTS.md` is a 9-line Next.js-only block (and untracked). No counts exist there.
6. **`current-work.md` is heavy.** 278 lines / 21.4 KB read first every session, mixing live state with S1–S4 history; needs a live-state head + archived history split to avoid drift and context cost. `CLAUDE.md` also gives no pointer to `docs/TESTING.md` / `docs/ARCHITECTURE.md` or a project map (code repo has one; that part of code's `CLAUDE.md` is better).
7. **Non-Claude harness gap.** Saas `AGENTS.md` carries only the Next.js auto block, so Codex/other `AGENTS.md` readers get none of the rules (`GEMINI.md` maps to `CLAUDE.md`). go4bite-code's `AGENTS.md` (`@CLAUDE.md`) is better.

Not a flaw: saas has no `GLOSSARY.md` / `docs/adr/` yet — `docs/agents/domain.md` says proceed silently when absent and `CLAUDE.md` says "When present".

---

## 7. Why go4bite-code "does things on its own" — verified automation difference

go4bite-code still ships **three active autonomous workflows** that saas deleted:

| Workflow | Trigger | What it does |
|---|---|---|
| `.github/workflows/claude.yml` ("Claude Agent") | `issues: labeled` with `ready-for-agent`; `@claude` comments; PR review comments | Runs `node scripts/link-agent-skills.mjs`, then `claude-code-action` with `--effort max --max-turns 200`, allowed `gh issue *`, `gh pr *`, `git push`, `npm run *`; prompt: "implementing the GitHub issue ... autonomously, in CI"; creates branch, pushes, opens PR. |
| `.github/workflows/factory-retro.yml` ("Factory Retro") | cron `0 4 * * 1` (Mondays) + `workflow_dispatch` | Runs `.agents/skills/retro/SKILL.md` and creates a `gh issue create --label factory-retro` issue. |
| `.github/workflows/agent-review.yml` ("Agent Review") | PRs by `claude[bot]` or label `agent:review` | Cold-context review comment; read-only (brake, never merges). |

Evidence:
- `gh workflow list` shows Agent Review, Claude Agent, Factory Retro **active**.
- `gh run list` on 2026-12-17 shows **7 Claude Agent runs fired 15:04–15:05 UTC** (`event: issues`) for issues #133–#139 seconds after they were created with label `ready-for-agent` (several still `in_progress`).
- Factory-retro issues #94 (2026-12-10) and #130 (2026-12-14) are authored by `app/claude` with label `factory-retro`.
- `CLAUDE.md` "CI Gates" section (lines 79-87) documents only `ci.yml` and never mentions these three workflows — agents reading `CLAUDE.md` cannot see the automation their actions trigger.

Saas: commit `8a654372` (2026-12-15, "chore(agent): remove CI agent pipeline and auto-merge") deleted `.github/workflows/{claude-agent,agent-supervisor,approve-agent-runs}.yml`, `scripts/ci/*`, `.github/CODEOWNERS`; `.github/workflows/` has only `build-apk.yml`, `ci.yml`, `security.yml`. `docs/agents/current-work.md` records: "Implementation follows the Matt Pocock skills locally (`/implement`, `/tdd`, `/code-review`); PRs go through normal CI and are merged by a human," and the user-level `setup-github-action` skill was deleted (absent from `~/.claude/skills`).

Caveat on the research → GitHub issue claim: the `research` skill (user scope, present in both repos) writes only a Markdown file, and both repos share identical `docs/agents/issue-tracker.md`; no repo instruction was found that tells an agent to file issues during research. So the issue-creation step itself came from session/agent judgment, not from a config difference. What the config *does* explain is the autonomous follow-up: creating an issue with `ready-for-agent` in go4bite-code launches CI implementer runs; saas removed that pipeline.

### Added decisions / plan items

- **Decide the workflows:** mirror saas by deleting `claude.yml`, `agent-review.yml`, `factory-retro.yml` (recommended if PRs should be human-driven), or keep them and (a) add them to `CLAUDE.md` "CI Gates" so agents know labeling triggers automation, and (b) drop the `ready-for-agent` auto-trigger if undesired.
- **Add an explicit boundary rule to `CLAUDE.md`:** external writes (create/comment/close issues, open PRs, push) only when the user explicitly asks; research findings stay in `docs/research/`. This is not currently stated in either repo.
- **Consider trimming `CLAUDE.md`:** saas's 44-line version shows the safety/pointer core is enough; keep go4bite-code's Project Map / Commands / Verification / Test Integrity sections while moving session state to `docs/agents/current-work.md`.
- **Note for saas (not edited):** fix `CLAUDE.md:14` ("throwaway Supabase") to match the env-DB policy; commit `.claude/settings.json`, `AGENTS.md`, and the 16 untracked skill dirs; move `.scratch` skill mirrors out of the repo or exclude them in lint/vitest; set `core.hooksPath` or delete `.githooks`; fix `docs/TESTING.md:3` AGENTS.md reference; fold `CLAUDE.md` counts/rules into `AGENTS.md` for non-Claude tools; split `current-work.md` live state from history.

---

## 8. Implementation log (2026-12-17)

Applied in `go4bite-code` (staged in git, not committed):

- **Canonical skill home — Option A.** `git mv .agents/skills .claude/skills` (32 skills, history preserved); deleted the stray gitignored `playwright-best-practices` copy (verified identical to the canonical one); dropped the `.claude/skills/` ignore rule; deleted `scripts/link-agent-skills.mjs` and the `skills:link` package script.
- **Skill reconciliation.** Took saas's newer `implement/SKILL.md` (risk-classified review gate), `improve-codebase-architecture/{SKILL,HTML-REPORT}.md` (references `codebase-design`, `grilling`, `domain-modeling`), and `pr/agents/openai.yaml`. Ported `handoff`, `implement-spec`, `git-guardrails-claude-code`; added `MATTPOCOCK-SKILLS-SOURCE.txt` and `MATTPOCOCK-SKILLS-LICENSE.txt`. Project copy is now 35 skills + 2 provenance files.
- **Gitignore + lint scope.** Replaced the old skill-link ignore block with the saas-style block (`.claude/*`; negations for `settings.json`, `agents/`, `rules/`, `skills/` and their contents; explicit `.claude/settings.local.json` ignore). The later negations override `*.json`, so all 130 `design-taste-frontend` JSON assets are tracked. Added `.claude/**` to ESLint `globalIgnores` so skill `.mjs`/asset files are not linted.
- **Project settings.** Created `.claude/settings.json` with `$schema`, `skillOverrides: "off"` for `agent-reach`, `brandkit`, `btw`, `find-skills`, `openmotion*`, `video-*`; `enabledPlugins: false` for `mattpocock-skills@claude-plugins-official`, `claude-security@claude-plugins-official`, `lemo-opuscar@lemolab`. Mirrored the disabled list under `CLAUDE.md` → Agent skills → Disabled skills.
- **Session state.** Created `docs/agents/current-work.md` (live state verified 2026-12-17 via `git` + `gh`); added the "Current work" pointer at the top of `CLAUDE.md`. Retired `.agents/memory/` + `.agents/rules/`: folded the 8 verified gotchas and critical entry points into `CLAUDE.md`, folded "reproduce before claiming a bug" into How to Work, deleted the tombstone/stale files.
- **Dead config.** Removed the dead `stop-gate` script entry from `package.json`; marked `docs/plans/2026-12-08-session-discipline-protocol-PLAN.md` superseded.
- **Autonomous workflows — removed.** Deleted `.github/workflows/{claude.yml,agent-review.yml,factory-retro.yml}` (mirrors saas commit `8a654372`); `.github/workflows/` now holds `ci.yml`, `security.yml`, `build-apk.yml`. Added the CI-Gates note and the explicit external-write boundary rule in `CLAUDE.md` ("external writes only when the user explicitly asks; research findings stay in `docs/research/`"). The deletions only take effect on GitHub after commit + push.
- **CLAUDE.md.** Filled the empty Verification tiers with the saas proof-command pattern; kept all existing repo-specific rules.

Left for separate owner approval (not touched):
- User-scope cleanup (duplicate `~/.claude/skills` copies, dangling `video-*` symlinks, `settings.local.json`, `.mcp.json`/`mcpServers.json`, `.bak` files) — affects every project.
- Root clutter relocation (`gsizes.html`, `gtest.html`, root review/todo/manual docs, `CLAUDE-SECURITY-*`).
- Saas fixes in §6.7 (not this repo).
