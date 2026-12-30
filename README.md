# software-factory-workflow

A personal **AI-agent software factory**: one rulebook, one dispatcher, and a set of guard hooks that let multiple CLI coding agents (Claude Code, Codex, Devin, Grok, Antigravity, OpenCode, DSH) collaborate on the same engineering discipline instead of drifting apart.

> Snapshot of a working local setup. Machine-specific paths and account names are sanitized; adapt the paths to your own environment before use.

## What it does

- **Single dispatch entry** — `factory/scripts/dispatch-worker.mjs` is the only way to spawn worker agents. It enforces account rotation, per-agent shell selection (`agent-shells.json`), low `effort` by default, and spec-file handoff.
- **Usage ledger** — `settle-dispatch.mjs` + `factory-metrics.mjs` attribute token usage back to each dispatch (with ambiguity detection for concurrent sessions), feeding `weekly-retro.mjs` reports.
- **Skill governance** — `skills-manifest.json` declares which skills the model may auto-invoke; `config-sync.mjs` propagates rules, skills, hooks, and MCP manifests to every agent CLI and rewrites skill frontmatter to match the whitelist.
- **Context discipline** — `handoff.mjs` creates checkpointed handoffs when context grows (~120K tokens) or a phase ends; `auto-handoff-guard` enforces it via hooks.
- **Guard rails** — `hooks/pre-tool-guard.mjs` blocks destructive commands before they run; `factory-gates.mjs` runs deterministic repo checks.
- **Knowledge routing** — `AGENTS.md` is the single rulebook (synced to each agent's native rules file); `project-map.mjs` auto-generates per-project maps.

## Layout

```
AGENTS.md                  # the rulebook (Chinese; synced to all agent CLIs)
factory/
  agent-shells.json        # measured shell per agent (git-bash / pwsh / powershell)
  skills-manifest.json     # model-invocable skill whitelist (max budget enforced)
  lib/                     # shared io (atomic write + lock) and secret redaction
  plugins/                 # agent-specific rule plugins
  scripts/                 # dispatch / settle / metrics / sync / handoff / retro ...
hooks/                     # PreToolUse guards + auto-handoff enforcement
mcp/manifest.json          # per-agent MCP server manifest
profiles/                  # per-agent profile notes
```

Every script has a paired `*.checks.mjs` test file; run them with `node <script>.checks.mjs`.

## Design principles

- **Checks over gates** — lint-style checks surface problems; they never block the human's creative flow.
- **One task, one worker** — no session reuse; workers are released when done.
- **Cross-family verification** — after a change passes its own tests, a different model family does one read-only review.
- **Secrets stay local** — `factory/lib/redact.mjs` strips credentials from anything that leaves the machine.
