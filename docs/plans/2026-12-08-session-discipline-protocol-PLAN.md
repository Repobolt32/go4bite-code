# Session-Discipline Protocol — PLAN

**Date:** 2026-12-08
**Status:** Superseded 2026-12-17. Session state lives in `docs/agents/current-work.md`; the stop-hook/`stop-gate` script was never committed, and its dead `package.json` entry was removed. See `docs/plans/2026-12-17-agent-config-discipline-PLAN.md`.
**Supplements:** `docs/plans/2026-12-08-e2e-suite-migration-reconcile-PLAN.md` — that plan is *what* ships; this plan is *how* the work runs so the agent never degrades mid-task again.

---

## 1. Problem, measured (not remembered)

Forensics over the 12 most recent session transcripts (`C:\Users\iamku\.claude\projects\E--desktop-go4bite-go4bite-code\*.jsonl`, measured 2026-12-08):

| Session | Tool errors before 1st compaction | After | Compactions | Worst repeat |
|---|---|---|---|---|
| 2a132ec3 (19 MB) | 3 | 16 | 12 | same DB-probe script re-typed 23× |
| 5685bdf6 (20 MB) | 2 | 19 | 10 | — |
| a40528f8 | 2 | 11 | 6 | same migration-sandbox command 7× |
| 2dd27a3e (today) | 1 | 11 | 8 | `gh run view --log` re-pulled 7×; 40 MB CI log 5+ pulls |

Signature: **errors multiply 5–9× after the first auto-compact** in every long session. Settled findings evaporate at compaction (the owner had to paste the session's own diagnosis back into the session). User-visible cost: hours of churn, burned usage, interrupted turns.

## 2. Root causes (ranked)

1. **Unbounded briefs** ("fix anything, make it ready") with no stopping rule → the loop is ground silently; its cost was priced out loud only after ~75 min.
2. **State kept in context instead of on disk** — compaction is lossy by design; anything not written to a file is gone.
3. **Procedural skills decay to background text after compaction** — their hard gates (e.g. tdd's "confirm seams before writing tests") are never re-consulted mid-loop.
4. **Flash-class model chain on open-ended diagnosis** — CodeRouter benchmark: GLM-5.3 14/30 tasks at 31 median requests/task, DeepSeek V4.1 Flash 9/30 vs Sonnet 16/30 [verified: coderouter.io 30-task benchmark]. Turn explosion → faster context fill → earlier rot. **Stays (owner decision, out of scope here).**

## 3. Solution sources (researched 2026-12-08)

**Official Anthropic — "Effective context engineering for AI agents"** [verified: anthropic.com/engineering/effective-context-engineering-for-ai-agents]:
- Persist notes outside the window: *"agent regularly writes notes persisted to memory outside of the context window... a NOTES.md file."*
- Sub-agents with clean windows that *"return only a condensed, distilled summary."*
- Fresh restart beats grinding: *"summarizing its contents... reinitiating a new context window with the summary"*; *"context windows of all sizes will be subject to context pollution."*
- Just-in-time retrieval: keep identifiers, load data on demand (`head`/`tail`), never pre-load everything.

**Official Claude Code best practices** [verified: code.claude.com/docs/en/best-practices]:
- *"Once SPEC.md exists, **start a fresh session to build from it**, so the build begins with a clean context and a written definition of done."*
- *"the sentence can get lost when the conversation compacts, so anything that matters belongs in a durable rule,"* not conversation.
- Subagent cost hygiene: short summaries back; `model: haiku` for simple collection jobs.

**Installed Matt Pocock skills (the designed standard we never ran):**
- `wayfinder`: tickets *"sized to one 100K token agent session"*; map lives on the issue tracker; *"every session orients to it before choosing a ticket."*
- `implement`: fetch ticket → state its title → tdd at pre-agreed seams → typecheck regularly → full suite once at end → code-review → commit.
- Verdict: not misconfigured — **never actually run as designed**. One unbounded session did the work of many.

**Community evidence:**
- r/ClaudeCode: *"After compaction most of the context is lost — the agent does the same mistake you corrected earlier"* (thread 1x7pa1q); *"Claude Code does not review your active plan after compaction"* (1qzo3xj) [verified via Tavily 2026-12-08].
- Context rot cliff for coding agents ≈ 80–150K accumulated tokens [verified: morphllm.com context-rot guide; vendor claim].

**External tools:**
- `eyaltoledano/claude-task-master` — 28,607★ [verified: `gh repo view` 2026-12-08]. **Decision: not adopted** — the installed wayfinder/to-tickets already do ticket-per-session on this repo's GitHub tracker; stacking a second system adds overhead without new capability. Revisit only if the tracker flow proves too heavy.

## 4. The protocol (rules that govern every session)

| # | Rule | Trigger it exists for |
|---|------|----------------------|
| R1 | **One ticket/task per session.** Brief format: "implement ticket #N per its Agent Brief." Never accept "fix everything." | Unbounded spirals |
| R2 | **Settled finding → file immediately.** Every diagnosis, decision, verified fact goes to `todo.md` / `docs/plans/` the moment it is confirmed. If it exists only in chat, assume it will be deleted. | Compaction loss |
| R3 | **2nd auto-compact in a session = stop signal.** Write state to disk, report, end the session; the owner starts a fresh one. Never grind past two compactions. | Post-compact error multiplication (5–9×) |
| R4 | **Price any long loop before starting it.** Before a CI dispatch / full-suite run: "this iteration is ~40 min; grind or ship with residuals documented?" — owner decides once, up front. | Silent 40-min loops |
| R5 | **Broad exploration via subagents** (Explore agent), asking for short summaries back. Never grep-sweep the main context. | Context pollution |
| R6 | **Big artifacts to disk once, then grep locally.** One download per CI log/artifact per session; never stream the same blob through context twice. | Re-pull churn (7×/65×) |
| R7 | **Route work by shape:** foggy big work → `wayfinder`; clear work → `to-tickets` → `implement` per ticket; every session orients from the tracker, not from memory. | Skills-as-decoration |

## 5. Implementation steps

- **Step 1 — CLAUDE.md (on approval).** Append to project `CLAUDE.md`:

  ```markdown
  ## Session discipline
  - One ticket/task per session. Never accept "fix everything" briefs.
  - Settled findings go to todo.md/docs immediately — context is not storage.
  - 2nd auto-compact in a session = write state and stop; owner starts fresh.
  - Price long loops (CI dispatches, full test runs) out loud before starting.
  - Broad exploration → Explore subagent with short summaries, never main-context grinding.
  - Big logs/artifacts: download once to disk, grep locally, never re-pull.
  ```

- **Step 2 — apply to the live work (PR #65).** The 4 diagnosed E2E fixes (exact-text locator; E2E reset endpoint clearing DB throttle keys; two-statement rider-location backdate via `db_now()`; poll `batch_id` null before loading owner page) are currently only in chat/summary — write them into `todo.md` as tickets before the next session touches code, then one ticket per session.
- **Step 3 (optional, settings).** `precomputeCompactionEnabled: true` in user settings — compaction summary is precomputed in the background, removing the stall at compaction time. Low risk; only if compaction stalls annoy.
- **Step 4 — verification.** After ~3 sessions, re-run the forensics script (Appendix A). Targets: ≤1 compaction per session; duplicate-command count ≈ 0; tool errors not concentrated after the first compaction. Report honestly against targets.

## 6. Out of scope (owner decisions recorded)

- Model chain stays as-is (OpenCode Go flash models; owner's cost decision, 2026-12-08).
- No new plugins/repos (task-master et al.) unless Step-4 verification shows the tracker flow is too heavy.
- opencode-console hooks/settings unchanged.

---

## Appendix A — forensics script (re-run for Step-4 verification)

```js
node -e "
const fs = require('fs');
const dir = 'C:/Users/iamku/.claude/projects/E--desktop-go4bite-go4bite-code';
const all = fs.readdirSync(dir, {withFileTypes: true}).filter(e => e.isFile() && e.name.endsWith('.jsonl')).map(e => e.name);
for (const f of all.slice(-6)) {
  const lines = fs.readFileSync(dir + '/' + f, 'utf8').split('\n').filter(Boolean);
  let events = [], bashCmds = {}, compactionIdx = [], idx = 0;
  for (const line of lines) { idx++;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.isCompactSummary) compactionIdx.push(idx);
    const content = (o.message||{}).content;
    if (Array.isArray(content)) for (const c of content) {
      if (c.type === 'tool_use' && c.name === 'Bash') { const cmd = (c.input&&c.input.command||'').slice(0,100); bashCmds[cmd] = (bashCmds[cmd]||0)+1; }
      if (c.type === 'tool_result' && c.is_error) events.push({idx});
    } }
  const fc = compactionIdx[0];
  const post = events.filter(e => fc && e.idx > fc).length;
  const dup = Object.values(bashCmds).reduce((a,n)=>a+Math.max(0,n-1),0);
  console.log(f.slice(0,8), '| compact:', compactionIdx.length, '| toolErr pre/post:', (events.length-post)+'/'+post, '| dupBash:', dup);
}"
```

**Pass criteria:** `compact ≤ 1–2` per session, `dupBash ≈ 0`, `post ≤ pre` (errors not concentrated after compaction).
