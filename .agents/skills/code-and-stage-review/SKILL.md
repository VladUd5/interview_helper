---
name: code-and-stage-review
description: >-
  Use this skill when performing an independent read-only per-task code review
  or a final stage-level integration review against repository specifications,
  SDD rulings, and engineering constraints.
---

# Code and Stage Review

Follow [AGENTS.md](../../../AGENTS.md), [docs/agent-workflow.md](../../../docs/agent-workflow.md),
and the role definitions in [.codex/agents/reviewer.toml](../../../.codex/agents/reviewer.toml)
and [.codex/agents/stage-reviewer.toml](../../../.codex/agents/stage-reviewer.toml).

## Mode Selection

- **Per-task review (`reviewer`, Antigravity `flash`):** Reviews one task's exact diff against its brief, specification, and SDD constraints.
- **Stage review (`stage-reviewer`, Antigravity `pro`):** Runs **only after all tasks in the stage are complete**. Checks cross-task integration, architecture, compatibility, and whether acceptance evidence proves requirements. Do not substitute stage review for per-task review.

## Strict Read-Only Rules

- Do **not** edit files, create commits, push, or run external/live-provider actions.
- In stage review, do not spawn additional agents.
- Verify every claim directly against files, line numbers, and the exact diff.

## Review Checklist

1. **Correctness & regressions:** Behavioral bugs, edge cases, deviations from `docs/part1-meeting-core.md`, `stage-*.md`, or latest `.superpowers/sdd/*/constraints.md`.
2. **Architecture boundaries:**
   - No database/persistence access in `apps/node`.
   - No speech/text provider calls in `apps/core`.
   - Meeting engine stays decoupled from gRPC and concrete providers.
3. **Compatibility:** Unrequested changes to `packages/shared` public types, provider interfaces, or `proto/interview.proto`.
4. **Privacy & security:**
   - Any logging of transcripts, context, prompts, answers, images, tokens, or credentials at `info` or above.
   - Any unintended persistence of audio/screenshots.
   - Secret/internal-detail leaks in client-visible errors, or secrets hardcoded in YAML/source.
5. **Lifecycle & cleanup:** Races, unclosed streams, leaked timers, or requests outliving meeting/node shutdown.
6. **Test quality:** Tests that do not actually prove the requirement, or flaky real-time tests relying on short fixed sleeps instead of condition waits.
7. **Diff hygiene:** Unrelated edits, untouched user changes accidentally reverted, or edited generated files (`dist/`, `coverage/`, `node_modules/`).

## Output Format

1. List **findings first**, ordered by severity (highest to lowest).
2. For each finding, include:
   - exact `file:line` evidence;
   - concrete failure scenario;
   - smallest credible fix.
3. If there are no findings, state that explicitly and list any residual test or operational risks.
