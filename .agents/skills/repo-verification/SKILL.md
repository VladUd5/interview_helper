---
name: repo-verification
description: >-
  Use this skill when running repository test, typecheck, or local service
  commands, or when executing the final Definition of Done checklist before
  handing off completed work.
---

# Repository Verification and Ops

Standard command matrix and handoff checklist from [AGENTS.md](../../../AGENTS.md).
The repository expects Node.js 24 (`.nvmrc`), npm workspaces, strict TypeScript ESM, and Vitest.

## Commands

| Purpose | Command |
| :--- | :--- |
| Install dependencies (only when needed) | `npm ci` |
| Focused test (preferred while iterating) | `npx vitest run path/to/test.ts` |
| Full test suite | `npm test` |
| Typecheck all workspaces | `npm run typecheck` |
| Start local dev dependencies (DB) | `npm run db:up` |
| Start meeting node | `npm run dev:node` |
| Start core service | `npm run dev:core` |
| Run administrative CLI | `npm run admin -- <args>` |

## Restricted Actions (Require Explicit Authorization)

Do **not** execute any of the following unless the user or active task plan explicitly requires it:

- `git commit`, `git push`, or deployment scripts;
- live Deepgram / OpenRouter or other external/paid provider tests;
- long load tests or contacting external services.

## Definition of Done Checklist

Before delivering the final handoff:

1. Requested behavior and acceptance criteria are implemented.
2. Focused tests pass, followed by required full `npm test` and `npm run typecheck` (proportionate to the change).
3. Final `git status` and `git diff` are reviewed for:
   - no unrelated edits or discarded user work;
   - no edits in `dist/`, `coverage/`, or `node_modules/`;
   - no leaked secrets or leftover temporary files.
4. Handoff summary clearly lists:
   - changed files;
   - verification commands run and their outcomes;
   - any remaining risks or external steps.
