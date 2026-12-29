# Codex repository guidance

## Working style

- Before editing or rereading a file, verify its exact workspace-relative path
  with `glob` or `test -f` in the current repository; never guess alternate
  Cyrillic/Latin path spellings or apply patches to unconfirmed paths.

- Implementation: Codex edits source files directly with workspace tools. Do
  not use `aider` for source-code changes; its model or provider configuration
  is not a prerequisite. Codex owns specification review, implementation,
  diff review, and verification. Keep credentials in environment variables.
- Agent workflow: follow `docs/agent-workflow.md`. Строгий конвейер работы с кодом через субагентов / `swarm`:
  1. Сначала запускается субагент определения места проблемы (`research`, read-only) — находит точные файлы, строки и причину.
  2. Затем запускается субагент-кодер — реализует правки и фокусные проверки.
  3. Затем запускается субагент-ревьювер (по умолчанию на модели текущего чата `Model: "inherit"`, в `swarm` — `neon` или `carbon` по сложности).
  4. **Выбор модели и effort субагентов зависит от сложности задачи**:
     - В `swarm`: анализ кода / `research` — **Hydrogen** (`gemini-4-hydrogen-*`); написание кода (кодер) и проверка (ревьювер) — **Neon** (`gemini-4-neon-*`) или **Carbon** (`gemini-4-carbon-*`) в зависимости от сложности задачи (простые/точечные — легче, сложные/архитектурные — мощнее).
     - **Если ведущая (main) модель не уверена, какую модель и effort выбрать — она обязана спросить у пользователя перед запуском субагентов.**
  5. **Кодер не завершается и не пересоздаётся**, пока ревьювер не подтвердит, что всё ок: замечания отправляются в тот же чат кодера (`send_message` / упоминание в `swarm`), чтобы он исправлял их в своём контексте.
  6. **То же касается ревьювера**: после правок кодера повторная проверка отправляется в тот же чат ревьювера (`send_message` / упоминание в `swarm`), пока он не выдаст финальное «всё ок».
  Ведущий отвечает за декомпозицию, передачу контекста между агентами, интеграцию и финальную верификацию.

- Communicate in Russian unless the user switches languages. Keep progress updates short and make the final answer outcome-first.
- For implementation requests, inspect the relevant code and specifications, make the change, verify it, and report the result. Do not stop at a proposal when the requested work is safe and well scoped.
- Ask a question only when a missing choice would materially change the result or requires new authority. Otherwise make a reasonable, stated assumption and continue.
- Preserve user changes and unrelated work. Check `git status` before editing, keep the diff scoped, and never discard work you did not create.
- For large tasks with independent investigation, implementation, or review tracks, use focused subagents in parallel when policy permits. Give each writing agent exclusive file ownership and keep the primary agent responsible for integration and verification.
- Do not commit, push, deploy, contact external services, or run live-provider tests unless the user or the active task plan explicitly requires it.

## Sources of truth

Read only the context needed for the task, in this order:

1. `docs/part1-meeting-core.md` for the accepted product and protocol specification.
2. `docs/plans/part1/README.md` for repository structure, cross-cutting constraints, and the task map.
3. The relevant `docs/plans/part1/stage-*.md` for task acceptance criteria.
4. The newest applicable `.superpowers/sdd/stage-*/progress.md`, `constraints.md`, and role rules for current rulings and task state.
5. `docs/architecture.md` for the longer-term architecture beyond part 1.

The SDD ledger changes over time. Confirm the current branch, recent commits, working tree, and latest progress file instead of relying on a remembered stage number.

## Repository map

- `apps/node`: latency-sensitive meeting node, GhostGPT-compatible gRPC/HTTP entry points, in-memory meeting engine, speech/text providers. It must not access the database.
- `apps/core`: authentication, catalog, settings, contexts, events, files, PostgreSQL persistence, and administrative CLI. It must not call model or speech providers.
- `packages/shared`: cross-service contracts, IDs, tokens, events, and test contracts. Treat shared shapes as compatibility-sensitive.
- `tools/testclient`: real-protocol test client and end-to-end harness.
- `tools/bundle`: protobuf loader and compatibility tooling.
- `proto/interview.proto`: external GhostGPT-compatible contract.
- `config`: model catalog and quick actions. Secrets belong in environment variables, never in YAML or source.
- `deploy`: local/production composition and operational scripts.

Do not edit generated artifacts under `dist`, `coverage`, or `node_modules`.

## Commands

The repository expects Node.js 24 from `.nvmrc`, npm workspaces, strict TypeScript ESM, and Vitest.

- Install dependencies only when needed: `npm ci`
- Full tests: `npm test`
- Typecheck all workspaces: `npm run typecheck`
- Focused test: `npx vitest run path/to/test.ts`
- Start development dependencies: `npm run db:up`
- Start the meeting node: `npm run dev:node`
- Start the core: `npm run dev:core`
- Administrative CLI: `npm run admin -- <args>`

Prefer focused tests while iterating. Before completion, run the full checks required by the task and proportionate to the change. Live Deepgram/OpenRouter, paid traffic, production deployment, and long load tests require explicit authorization and credentials.

## Engineering constraints

- Preserve TypeScript `strict` and ESM conventions. Follow the nearby file's naming and error-handling patterns.
- Keep the meeting engine independent of gRPC and concrete providers; compatibility handlers translate at the boundary.
- Keep provider access out of `apps/core` and persistence access out of `apps/node`.
- Do not change shared public types, provider interfaces, or protobuf compatibility unless the specification or task explicitly calls for it.
- Never log transcript, context, prompt, answer, image, token, or credential contents at `info` or above. Do not persist audio or screenshots unless the active specification explicitly changes that rule.
- Client-visible error text must not leak secrets or internal details. Streams and timers must close cleanly; no timer or request may outlive meeting/node shutdown.
- Real-time tests should wait for conditions with a generous timeout instead of depending on short fixed sleeps.
- Put tunable values in the existing configuration layer; use named constants for fixed protocol/task values.

## Definition of done

- The requested behavior and acceptance criteria are implemented.
- Relevant focused tests pass, followed by required full tests and typecheck.
- The final diff is reviewed for unrelated edits, generated files, secrets, and missing cleanup.
- The handoff names changed files, verification performed, and any remaining risk or external step.
