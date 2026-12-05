# Codex setup for this repository

This repository is configured so Codex behaves close to the established Claude Code workflow while keeping Codex's sandbox and approval protections.

## Mapping

| Claude Code concept | Codex equivalent used here |
|---|---|
| `CLAUDE.md` project memory | `AGENTS.md`; `CLAUDE.md` imports it for dual-client compatibility |
| Auto permission mode | `workspace-write` plus `on-request` with automatic approval review |
| Sonnet with high effort | `gpt-6.1-sol` with high reasoning effort |
| Concise terminal-agent style | low response verbosity, no built-in personality, and durable developer instructions |
| Auto memory | Codex Memories enabled in the user config |
| Explore/implement/review subagents | built-in explorer plus project `implementer` and `reviewer` agents |
| Web search | live search enabled; results remain untrusted input |
| Claude project/plugin context | repository SDD files referenced from `AGENTS.md` |

The shared project settings live in `.codex/config.toml`. Personal defaults and memory settings live in `~/.codex/config.toml`, because project config cannot own account state or all host-level behavior.

## Context strategy

`AGENTS.md` stays compact and points to the authoritative documents instead of copying the whole specification into every thread. For a task, Codex should load the relevant specification, stage plan, and newest SDD ledger/rules. This preserves context budget and prevents stale stage decisions from becoming permanent instructions.

The project agents are intentionally narrow:

- `implementer` follows the active brief and SDD constraints, edits only the task scope, and verifies the change.
- `reviewer` does not edit; it reports correctness, compatibility, security, and test findings with file/line evidence.

## Services and MCP

No project-scoped MCP server was found for this repository in the Claude configuration. The only Claude MCP discovered was PixelLab under a different `games` project, so it was not copied here. Codex account connectors are also separate from repository configuration; the GitHub connector is available but currently not installed, and this repository currently has no Git remote.

Do not store bearer tokens or API keys in `.codex/config.toml`. Add a real project service only when it has a clear use here, then pass credentials through environment variables or OAuth.

Useful checks:

```bash
codex mcp list
codex plugin list
codex doctor --summary
```

The local `~/bin/codex` launcher is intentionally fail-closed and requires the Privoxy/VPN setup to be active. Run the existing `setproxy` workflow before starting Codex; do not bypass that launcher for normal use.

## Safety boundary

The configuration deliberately does not use `danger-full-access`, `approval_policy = "never"`, or blanket network access for shell commands. Codex can edit the current workspace autonomously, while destructive, outside-workspace, or externally consequential actions still require an approval or explicit instruction.
