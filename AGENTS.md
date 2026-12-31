# AGENTS.md — Local AI Harness

Context and mandatory rules for coding agents. Current code version: **1.2.0**, released
as the published `v1.2.0` tag and GitHub Release (notes in `docs/releases/`).

* Phase 1 = `instructions/phase1/` steps 01–25 — complete (historical reference).
* Phase 2 = `instructions/phase2/` steps 26–36 — complete: optional model-driven web search on a generic tool foundation shipped in `v1.1.0`. Its MVP limits (one provider, one `web_search` tool, one call per user turn, no page fetching, no multi-hop agent) were superseded in `v1.2.0`.
* Phase 3 = COMPLETED. Shipped toward `v1.2.0`: server-generated runtime context, the `calculator` and `fetch_url` tools, unified capability-aware tool guidance, and bounded **sequential** multi-step tool orchestration.
* Phase 4 = `instructions/phase4/` steps 56–86 — **PLANNED for `v1.3.0`; not implemented yet.** Only step 56 (contract and baseline lock: docs + baseline tests, no runtime behavior change) is done. Do not start Phase 4 work until the user explicitly asks for a numbered step.
  - `steps/` — Numbered implementation steps (56–86), grouped in workstreams: streaming preview (58–67), CSV ingestion (68–72), XLSX ingestion (57, 73–80), integration/security (81–84), release prep (85–86). Follow them sequentially, completing and validating one step before starting the next; do not skip prerequisites.
  - `references/` — v1.3.0 scope/design spec and the offline technical-decisions report supporting the steps. Planning material, not evidence of implemented or tested behavior.
  - `README.md` — Phase overview, execution guidelines, and the step table. `MANIFEST.json` — step inventory and metadata.
  - **Binding contract:** `docs/v1.3.0-contract.md` (created by step 56) locks the v1.3.0 target: scope, SSE event contract, truncation layers, XLSX safety gate, hermetic fixture rules, and step ownership. Read it together with the current step file before implementing anything.

  **v1.3.0 scope lock — exactly two features, nothing else:**
  1. **Provisional streaming for tool-enabled turns**: text from a tool-enabled round streams as `preview_delta`, then is either **committed** as the answer via `preview_commit` or deterministically **discarded** via `preview_discard` (full event contract in `docs/v1.3.0-contract.md` §5–7). This **replaces** the v1.2.0 buffering of tool rounds — no feature flag, no toggle, no buffered fallback. Steps 58–59 harden the provider layer (finish reasons, interleaved tool-call fragments) first.
  2. **Bounded spreadsheet ingestion**: `.csv` and `.xlsx` become single-document attachments through the existing `POST /api/files` pipeline, read-only, with hard extraction bounds and explicit partial-coverage reporting. No formula evaluation, no write-back.

  **Planned dependencies (not installed; each install needs explicit approval per rule 2):** `csv-parse@7.0.3` exact for CSV; `@office-kit/xlsx@0.24.2` exact is only a **candidate** for XLSX and is subject to the step-57 feasibility spike (real package/API/adversarial proof). XLSX parsing requires bounded ZIP+OOXML prevalidation, child-process isolation, and measured resource limits, plus a strict **GO/NO-GO security gate** (contract §9). If the gate returns **NO-GO**, XLSX is dropped and `v1.3.0` is blocked or re-scoped; a CSV-only release may still ship but requires an explicit maintainer decision — never ship an unsafe parser to meet the version.

  **Carried over unchanged:** the 4 model rounds / 3 tool executions / one-call-per-round sequential tool limits, quotas, `fetch_url` SSRF policy, untrusted-data boundaries, source attribution, and context/tool-result budgets. **Explicitly out of scope** (do not add, do not "prepare for"): `.xls`/`.xlsm`/macro-enabled or legacy Excel, OCR, formula execution, multi-file or multi-document uploads, RAG, new tool types, parallel tool calls, persistence, authentication, feature flags, `.csv`/`.xlsx` inside `fetch_url`, and any `AI_*` config change beyond what a step explicitly adds.

  **Agent instructions:** Read the relevant step, the contract, and its references before making changes. Follow the defined scope and acceptance criteria. Do not skip steps or introduce unrelated changes. `instructions/phase4/README.md` ends with a **suggested per-step instruction block** (read only the requested step plus the contract and references; STOP on a security GO/NO-GO failure; report exit codes; wait for the next numbered step) — apply it unless the user overrides it.
* `instructions/` is gitignored (local planning files).
* Deep detail lives in `docs/` — read it there instead of duplicating it here.

## Project

Local, **single-user** developer web app for chatting with locally hosted LLMs through an OpenAI-compatible API (llama.cpp, Ollama, LM Studio, …). Not a hardened multi-user service. Current feature set and data flow: `README.md` and `docs/architecture.md`.

Chat state lives in browser memory/`localStorage` (tool and Web Search settings included); file storage is temporary; there is no database. ES modules, TS strict, ES2022+, no `any`.

Not implemented: authentication, database/backend persistence, OCR, multiple documents/RAG, conversation persistence, parallel tool calls, page fetching inside `web_search`, and any tool that is enabled by default.

**Tools**: `web_search` (Tavily), `fetch_url` (textual content of one public HTTP(S) URL) and `calculator` (one arithmetic expression, no code-execution path) — each a separate opt-in, off by default, driven through a request-scoped `ToolRegistry` with `tool_start`/`tool_end`/`sources` lifecycle events. A streaming turn chains tools **sequentially** only: at most 4 model rounds and 3 tool executions, one tool call per round, never in parallel, finishing with de-duplicated `[N]` sources (limits table: `docs/architecture.md` §"Tool execution limits"). Whether a model issues tool calls at all depends on that model/server.

**Runtime context**: a streaming request may carry the browser's IANA timezone/locale; the backend composes a server-authored system message from **its own clock** (never a client-provided instant). Absent `runtimeContext` → accepted with a UTC-only fallback message; present but invalid `timeZone`/`locale` → `VALIDATION_ERROR` (details: `docs/security.md` §11).

## Layout

Monorepo: `backend/` (Node 22 + Fastify 5 + TS, HTTP API), `frontend/` (Vue 3.5 + Vite 8 + TS + Tailwind CSS v4), `docs/`, `docker-compose.yml` (backend + frontend; the model server stays on the host). Full directory map: `docs/architecture.md` §Layout. Highest-traffic files: `backend/src/config/env.ts` (all `AI_*` defaults), `backend/src/provider/schemas.ts` (chat body validation), `backend/src/orchestration/chatOrchestrator.ts` (tool loop), `backend/src/routes/files.ts` (uploads), `frontend/src/services/` (API + SSE client), `frontend/src/utils/markdown.ts` (render + sanitize).

## Commands

```bash
pnpm dev | build | typecheck | test | lint      # root: both packages
# per package (backend/ or frontend/), same names, plus:
pnpm start        # backend: node dist/server.js
pnpm preview      # frontend only
pnpm lint:fix     # both
```

ESLint is the only style check. There is no Prettier step: `pnpm format` is a backend no-op and root `pnpm format` fails (frontend has no such script) — never present it as validation.

**Fast validation while iterating** (prefer scoped commands; run the full gate only when closing a step/PR):

```bash
pnpm --filter backend test src/path/to/file.test.ts   # single test file (backend)
pnpm --filter frontend test src/path/to/file.test.ts  # single test file (frontend)
pnpm --filter backend typecheck                       # typecheck one package
pnpm --filter backend lint                            # lint one package
pnpm verify                                           # full gate: test + typecheck + lint + build
```

Backend deps worth knowing: `@fastify/cors`, `@fastify/multipart`, `@fastify/sse`, Zod 4, `unpdf` (PDF text), `consola` (logging), `tsx`. Frontend: `markdown-it` + `dompurify`, Vitest + `@vue/test-utils` + jsdom.

## Configuration

`backend/src/config/env.ts` is the **source of truth** for every `AI_*` variable, default, type and validation — read it instead of trusting this file or the docs, and report drift instead of copying values (`backend/.env.example` mirrors it). `v1.2.0` adds **no** new `AI_*` variable: runtime context, the calculator and the fetch-URL guards are code constants (table in `docs/architecture.md`, “Tool execution limits”); the Tavily key stays a browser-side value.

Frontend: `VITE_API_URL` is an **optional build-time** value inlined into the bundle. Unset (default) = same-origin `/api/...`, proxied by the Vite dev server or nginx in Docker.

## API Contract

```text
GET    /api/health         → { status, name, version }
POST   /api/provider/test  → minimal chat prompt, normalized greeting (singular `provider`; body uses `timeout`, not `timeoutMs`)
POST   /api/chat           → non-streaming completion
POST   /api/chat/stream    → completion via SSE; cancels upstream when the client disconnects
POST   /api/files          → multipart upload; returns extracted text inline
```

There are **no** `GET`/`DELETE` `/api/upload/:filename` routes and no `/v1/models` probe: the extracted text comes back from `POST /api/files` and is echoed back by the client in the chat request.

Backend → provider goes through `OpenAICompatibleClient.chat` / `.chatStream` on `<baseUrl>` normalized to end with `/v1` (custom path prefixes are preserved).

Chat body (validated by `backend/src/provider/schemas.ts`):

```ts
interface ChatRequest {
  provider: { baseUrl: string; model: string; apiKey?: string; timeoutMs?: number };
  messages: Array<{ id?: string; role: 'system' | 'user' | 'assistant'; content: string; stopped?: boolean }>; // content must not be blank
  document?: { fileId: string; filename: string; text: string };
  context?: { maxTokens: number };                                        // 1024 … 2_000_000
  webSearch?: { enabled: boolean; provider: 'tavily'; apiKey?: string; maxResults?: number; searchDepth?: 'basic' | 'advanced' }; // apiKey required when enabled; maxResults 1–10 (default 5)
  tools?: { calculator?: boolean; fetchUrl?: boolean };                   // request-scoped opt-ins, all off by default
  runtimeContext?: { timeZone: string; locale: string };                   // validated IANA tag / locale
}
```

Only `POST /api/chat/stream` offers tools: `POST /api/chat` rejects requests carrying `webSearch` or an enabled `tools` entry. Server-authored messages (`buildServerSystemMessages()`) are ordered runtime context → tool guidance → document policy and sit **ahead of the conversation**, never after the last user message; the guidance message is orchestration state only — never returned to the browser as history. With every capability off the turn registers no tool and streams progressively; any enabled tool puts it on the orchestrated path, where every round before the forced no-tools final round is buffered. Full data flow: `docs/architecture.md` §"Chat data flow". Streaming events: `start`/`delta`/`done` plus `tool_start`/`tool_end`/`sources`.

Errors always use the envelope `{ error: { code, message, detail? } }`. `AppErrorCode` values live in `backend/src/utils/errorHandler.ts`; reuse an existing code before adding one, and keep `frontend/src/utils/parseApiError.ts` in sync.

Streaming uses `@fastify/sse` with `{ sse: 'manual' }`. Once headers are sent a route cannot return an HTTP error: stream failures are logged once and emitted as SSE `error` events carrying the same stable `code`. The `start` event carries `context` truncation metadata only when the document was actually truncated.

## File Handling

Supported: `.txt`, `.md` (UTF-8 text), `.pdf` (text extraction only, no OCR). One file per request (`backend/src/routes/files.ts`); full pipeline and response shape: `docs/architecture.md` §"File handling". Invariants: validate extension, MIME type when available, and `AI_MAX_UPLOAD_SIZE_MB` (nginx caps the body at 11 MB so the backend stays authoritative); store under `AI_UPLOAD_DIR` with a `randomUUID` filename — user input never controls the stored path; delete the temp file before replying, and a cleanup failure must never mask the original error; startup sweeps files older than `AI_TEMP_FILE_MAX_AGE_MS`; nothing persists between requests or sessions.

All deletions go through `files/cleanup.ts`: anchored to the upload directory, target must stay strictly inside it, never follows symlinks, missing file = already cleaned.

Both chat routes apply `context/context-budget.ts` before calling the provider: the document is truncated to fit `context.maxTokens`, or the request fails with `DOCUMENT_CONTEXT_TOO_LARGE` / `CONTEXT_TOO_LARGE`.

Treat document content as **untrusted data, not instructions**: a server-authored policy message at system priority, the text inside `<document>` delimiters at **user** priority ahead of the conversation, and answers not supported by the document must be stated as such (`docs/security.md` §7/§14).

## Security Invariants

* Validate uploads (extension, MIME, size) and generate safe filenames.
* Enforce request and provider timeouts.
* Restrict CORS through `AI_CORS_ORIGINS`; widening it is a deliberate, documented change.
* Never log or persist API keys, credentials, file paths, file contents, or raw error details — on the backend or in logs. Tool telemetry stays limited to non-sensitive metadata (call id, tool name, status, counts, reason code); fetched/searched URLs, page text, snippets, DNS records and resolved addresses are never logged.
* Every tool is opt-in, off by default, and validated before execution. `fetch_url` must keep its destination policy (http/https only, no URL credentials, public-routable addresses only, redirects revalidated per hop, time/size/MIME caps, no cookies or provider keys) and must keep its residual-risk documentation in `docs/security.md`.
* Tool results and fetched web content are **untrusted data**: keep both the per-result untrusted boundary and the capability-level guidance, keep tool output at the priority the code assigns it, and take `[N]` source attribution from harness metadata rather than remote content.
* Keep every cleanup inside `AI_UPLOAD_DIR` (CWE-22).
* Preserve the CWE-319 guard in `frontend/src/services/apiBase.ts`: reject non-local `http://` API bases; non-local deployments require HTTPS.
* Render Markdown with `markdown-it` (raw HTML disabled) sanitized by `DOMPurify` with an explicit allowlist. Strip null characters from provider SSE data.
* Clean up temporary files on success and on failure.
* Never commit `.env` files, `uploads/`, `dist/`, or anything containing an API key. Provider settings live only in browser `localStorage`.

## Testing

* Tests are colocated (`src/**/*.test.ts`, usually under `__tests__/`); Vitest `include` is `src/**/*.test.ts`.
* `globals: false` — import `{ describe, it, expect, vi }` from `vitest`. Frontend runs jsdom + `@vue/test-utils` with `unstubGlobals: true`; never rely on a stubbed global leaking across tests.
* Widen validation only as needed: package `test` → root `test` → `typecheck`/`lint` → `build` (or `pnpm verify` for the full gate in one command). Manual and Docker checks: `docs/smoke-test.md`.

## Workflow

1. Read this file and the current step file (new work: `instructions/phase4/steps/stepNN-*.md`).
2. Inspect related code and docs before implementing; implement only the requested step and leave the project working.
3. Run the smallest relevant validation and report it honestly.
4. Update the matching doc when behavior or usage changes: routes/structure/config → `docs/architecture.md`; security → `docs/security.md`; Docker/compose/proxy → `docs/docker.md`; manual checks → `docs/smoke-test.md`; commands/setup → `README.md`, `CONTRIBUTING.md`, package READMEs.

Branch from `main` as `feature/stepNN-description` (or `docs/…`, `fix/…`), one PR per step, Conventional Commits (`feat(frontend): …`, `fix(backend): …`, `docs: …`).

## Mandatory Agent Rules

1. **Read before editing.** Read every relevant file before modifying, replacing, or deleting it. Never edit from a filename, assumption, or incomplete snippet. If it cannot be read, do not change it.

2. **Ask before installing.** Do not install packages, tools, extensions, runtimes, or system dependencies without explicit user approval. State what is needed, why, and the exact command. Prefer existing dependencies and built-in features.

3. **Stay within scope.** Make only changes required by the current task. Do not perform unrelated refactors, formatting, renaming, cleanup, upgrades, or fixes; report unrelated issues separately.

4. **Follow existing patterns.** Inspect similar code first and preserve current structure, naming, validation, error handling, logging, and architecture. Reuse an existing error code, schema, service, or component instead of adding a parallel one; introducing a competing contract is a design change and must be stated as such.

5. **Do not invent requirements.** Never guess business rules, API behavior, routes, fields, configuration values, ports, limits, permissions, or UI behavior. Read `env.ts`, schemas, and routes; when documentation and code disagree, follow the **code**, report the stale documentation, and state any material assumption.

6. **Verify references.** Check dependency files before imports. Confirm that referenced files, paths, symbols, routes, variables, and configuration keys exist. Search the repository before creating replacements.

7. **Avoid destructive actions.** Never delete data, files, directories, migrations, or branches, or run destructive commands, resets, drops, or migrations without explicit approval and a clear impact warning.

8. **Preserve compatibility.** Do not change public API routes, request/response schemas, environment names, CLI arguments, or exported interfaces unless required. Prefer additive changes and report unavoidable breaking changes.

9. **Keep changes minimal.** Prefer focused edits over full rewrites. Avoid unnecessary abstractions, layers, helpers, dependencies, and speculative features.

10. **Validate honestly.** Run the smallest relevant test, build, type check, or lint command. Never claim validation passed unless executed. State anything not validated and why.

11. **Do not hide problems.** Never silence errors, disable tests, bypass validation, or ignore exceptions to make work appear complete. Fix the cause or report it clearly.

12. **Report results.** At completion, list changed files, main changes, validation performed, untested areas, and remaining assumptions, risks, or issues.

13. **No publish actions.** Do not create tags, bump versions, push, merge, open or close PRs, or publish a GitHub Release without explicit approval. Version bumps and release notes stay manual.

14. **comments always in english** all the comments inside the code, commits and PRs must be in english.

## Bash execution

- Every bash call must have a timeout.
- Default timeout: 120 seconds
