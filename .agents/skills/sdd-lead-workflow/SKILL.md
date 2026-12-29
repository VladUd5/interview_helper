---
name: sdd-lead-workflow
description: >-
  Use this skill when acting as the lead agent to decompose a stage, read
  specifications and SDD ledgers in the required order, brief subagents with
  exclusive file ownership, and drive tasks through review and integration.
---

# SDD Lead Workflow

Follow the role policy in [docs/agent-workflow.md](../../../docs/agent-workflow.md)
and repository rules in [AGENTS.md](../../../AGENTS.md).

## 1. Confirm Repository State and Sources of Truth

1. Check the active branch, recent commits, and working tree (`git status`) before planning or delegating. Preserve all existing user changes.
2. Read only the context needed for the task, strictly in this order:
   1. `docs/part1-meeting-core.md` — accepted product and protocol specification.
   2. `docs/plans/part1/README.md` — repository structure, cross-cutting constraints, and task map.
   3. Relevant `docs/plans/part1/stage-*.md` — task acceptance criteria.
   4. Newest applicable `.superpowers/sdd/stage-*/progress.md`, `constraints.md`, and role rules — current rulings and task state. Do not rely on a remembered stage number.
   5. `docs/architecture.md` — longer-term architecture beyond part 1.

## 2. Antigravity Subagent Role Mapping

Policy source: [docs/agent-workflow.md](../../../docs/agent-workflow.md). Do not assume a role name proves the runtime model; respect any explicit user override.

| Role | Policy Reference (`docs/agent-workflow.md`) | Antigravity `invoke_subagent` Level | Responsibilities |
| :--- | :--- | :--- | :--- |
| Lead (main session) | `gpt-6-astra` (`medium`) | Main session (`inherit`) | Spec decomposition, task briefs, integration, verification |
| Researcher (`research`) | `gpt-6.1-sol` (`high`) | `pro` | Read-only codebase/spec exploration for complex tracks |
| Codewriter (`implementer`) | `gpt-6.2-sol` (`medium`) | `inherit` | Scoped implementation on exclusively owned files |
| Per-task Reviewer (`reviewer`) | `gpt-6.2-sol` (`low`) | `flash` | Independent read-only diff review per task |
| Stage Reviewer (`stage-reviewer`) | `gpt-6-astra` (`medium`) | `pro` | Read-only cross-task review after all stage tasks finish |

## 3. Task State Lifecycle

Track each task through:

`planned → ready → implementing → task_review → fixing → approved → integrated`

- **Approval invalidation:** An approval binds only to the exact reviewed diff. Any subsequent code edit requires re-evaluating or re-running review before moving to `approved`.
- **Stage review:** Run `stage-reviewer` only once all tasks in the stage are complete; never substitute it for per-task review.

## 4. Prepare a Task Brief

Before spawning an implementer, prepare a concise, isolated brief (do not dump the entire conversation):

- **Goal & requirements:** Exact links to specification sections, stage plan, and active SDD rulings.
- **File ownership:** Explicit list of files/directories owned exclusively by this agent. Use separate workspaces (`workspace: "branch"` or `"share"`) for large independent tasks, or disjoint file ownership for smaller tasks.
- **Constraints & boundaries:** Architecture boundaries, compatibility constraints, privacy/lifecycle rules, and forbidden actions.
- **Acceptance criteria & verification:** Expected behavior, focused tests, and full checks required before handoff.

## 5. Integration and Handoff

1. Send reviewer findings back to the implementer (`fixing`) until resolved.
2. Verify integration, diff hygiene, and test/typecheck evidence as lead.
3. Keep progress updates short and deliver an outcome-first final summary in Russian (unless the user switches languages).
