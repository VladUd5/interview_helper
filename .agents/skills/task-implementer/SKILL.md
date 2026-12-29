---
name: task-implementer
description: >-
  Use this skill when implementing a scoped repository task from a specification
  or SDD brief, enforcing workspace boundaries, privacy/lifecycle constraints,
  and focused-to-full verification.
---

# Task Implementer

Use this procedure for scoped implementation work defined by [AGENTS.md](../../../AGENTS.md)
and [.codex/agents/implementer.toml](../../../.codex/agents/implementer.toml).

## 1. Pre-Edit Checks

1. Verify exact workspace-relative file paths with `test -f` or file listing before editing or rereading; never guess Cyrillic/Latin path variants.
2. Run `git status` before editing. Keep the diff strictly scoped to assigned files and preserve all unrelated user changes.
3. Read the task specification, relevant `stage-*.md`, latest `.superpowers/sdd/*/progress.md` and `constraints.md`, and inspect actual current code (do not assume the brief matches the code).
4. Edit source files directly with workspace tools. Do not use `aider`. Never edit generated artifacts under `dist/`, `coverage/`, or `node_modules/`.

## 2. Architecture and Safety Constraints

- **Module boundaries:**
  - `apps/node`: in-memory meeting engine, gRPC/HTTP boundaries, speech/text providers. **Must not access the database.**
  - `apps/core`: auth, catalog, settings, contexts, events, files, PostgreSQL persistence, admin CLI. **Must not call model or speech providers.**
  - Keep the meeting engine independent of gRPC and concrete providers; translate at compatibility boundaries.
- **Compatibility:** Do not change shared public types (`packages/shared`), provider interfaces, or protobuf compatibility (`proto/interview.proto`) unless the specification or task explicitly requires it.
- **TypeScript & Config:** Preserve TypeScript `strict` and ESM conventions. Put tunable values in the existing configuration layer; use named constants for fixed protocol/task values. Keep secrets in environment variables, never in YAML or source.
- **Privacy & Security:**
  - Never log transcript, context, prompt, answer, image, token, or credential contents at `info` or above.
  - Do not persist audio or screenshots unless the active specification explicitly changes that rule.
  - Client-visible error text must not leak secrets or internal details.
- **Lifecycle & Tests:**
  - Streams and timers must close cleanly; no timer or request may outlive meeting/node shutdown.
  - Real-time tests must wait for conditions with a generous timeout rather than short fixed sleeps.
  - Follow red-green-refactor when acceptance tests are provided.

## 3. Verification and Reporting

1. Iterate with focused tests: `npx vitest run <path/to/test.ts>`.
2. Before reporting completion, run the required full checks (`npm test` and `npm run typecheck`) proportionate to the task.
3. Do not commit, push, deploy, or run live-provider tests unless explicitly required.
4. Return a concise summary with:
   - changed files;
   - commands executed and their results;
   - any remaining risks or external steps.
