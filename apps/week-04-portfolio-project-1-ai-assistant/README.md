# Week 04 — Portfolio Project 1: EngOps AI Assistant (`project-1`)

A production-style **Engineering Team AI Assistant** that synthesizes Phase 1 (Weeks 1–4) of the 24-week AI Engineer roadmap: streaming SSE chat, PostgreSQL-persisted conversation state with per-user isolation, Zod-validated structured issue triage, safe read/write tools with **mandatory human-in-the-loop (HITL) confirmation before writes**, semantic **prompt versioning** with SHA-256 content hashes, **user feedback tracking** (`helpful` / `not_helpful`), usage/tokenomics logging, and a **24-case regression evaluation suite**.

---

## Features Delivered

### Core Requirements
- **Web Chat & Triage UI + CLI:** Built-in dark-mode Web UI (`public/index.html`) served by Express plus an interactive Commander CLI (`src/cli.ts`).
- **Streaming SSE Responses & Cancellation:** Token-by-token Server-Sent Events (`meta`, `tool_call`, `tool_result`, `confirmation_required`, `token`, `done`, `error`) with `AbortController` client disconnect handling and partial-message persistence.
- **Persisted Conversation History (PostgreSQL 16):** Multi-user conversations (`conversations`, `messages`) surviving server restarts, protected by per-user `X-User-Id` isolation and context-window token budgeting (`applyContextWindowBudget`).
- **Structured Output Workflow (`POST /api/workflows/triage-issue`):** Converts raw incident notes or Slack threads into a strictly validated `IssueTriageSchema` (summary, severity `P0–P3`, category, affected services, typed action items, stakeholder draft update, confidence, ambiguities). Malformed LLM outputs are rejected at runtime with HTTP `422 STRUCTURED_OUTPUT_INVALID`.
- **Safe Tools with Read/Write Trust Boundary:**
  - Read-only: `searchIssues` (parameterized SQL only, capped limit `<= 20`) and `getIssueDetails` (strict `^ENG-\d{1,6}$` regex).
  - Staged write: `createDraftUpdate` (stages into `pending_actions`, never mutates `draft_updates` directly).
- **Input Validation & Clear Error Handling:** Strict Zod schemas on every route (`64kb` body cap), typed `AppError` hierarchy (`400/401/403/404/409/422/502/504`), and sanitized client error responses.
- **Structured Logging & Usage Tracking:** Pino JSON logging with automatic secret redaction + PostgreSQL `usage_logs` recording model, prompt version/hash, input/output tokens, latency, and outcome status.
- **Unit & Integration Tests:** 15 automated tests (`tests/*.test.ts`) running against real PostgreSQL with a deterministic mock LLM provider.

### Stretch Goals (All 4 Implemented)
1. **Human Confirmation Step Before Write Actions:** `createDraftUpdate` inserts a `pending_confirmation` record in `pending_actions` and emits an SSE `confirmation_required` event. Only when the authenticated owner explicitly approves via `POST /api/actions/:actionId/confirm` does application code write to `draft_updates` inside an atomic SQL transaction (`SELECT ... FOR UPDATE`). Double-approvals return `409 Conflict`; cross-user attempts return `404 Not Found`.
2. **Prompt Versioning:** Immutable prompt registry (`src/prompts/registry.ts`) tracking `v1.0.0` (baseline) and `v1.1.0` (hardened) for both `assistant_chat` and `issue_triage`, each stamped with a 16-char SHA-256 hash persisted on every message and usage log.
3. **User Feedback (`helpful` / `not_helpful`):** `POST /api/messages/:messageId/feedback` persists per-user message feedback (owner-only, assistant turns only) and aggregates helpfulness rate per prompt version in `GET /api/analytics/usage`.
4. **24-Case Regression Test Set:** Documented in [`eval/regression-dataset.json`](./eval/regression-dataset.json) and executed via `npm run eval` (offline deterministic) or `npm run eval:live` (live Gemini + deterministic boundary/policy checks), generating [`eval/regression-report.md`](./eval/regression-report.md).

---

## Architecture

```mermaid
flowchart LR
  UI["Web UI (public/index.html)<br/>&amp; CLI (src/cli.ts)"] -->|HTTP + X-User-Id| API["Express API Boundary<br/>(Zod Validation + Pino + Auth)"]

  API --> CHAT["ChatAssistantService<br/>(SSE Streaming + Context Budget)"]
  API --> TRIAGE["TriageWorkflowService<br/>(generateObject + Zod Boundary)"]
  API --> CONFIRM["Human Confirmation Endpoint<br/>POST /api/actions/:id/confirm"]

  CHAT --> REG["Prompt Registry<br/>(v1.0.0 / v1.1.0 + SHA-256)"]
  TRIAGE --> REG

  CHAT --> LLM["GeminiLlmProvider<br/>(AI SDK v5 + gemini-2.5-flash)"]
  TRIAGE --> LLM

  LLM -->|Proposes Tool Call| TOOLS["ToolExecutorService<br/>(Allowlist + Zod + Policy Checks)"]
  TOOLS -->|Read-Only SQL| PG[(PostgreSQL 16)]
  TOOLS -->|Staged Write Only| PENDING["pending_actions<br/>(pending_confirmation)"]
  CONFIRM -->|Owner Approves in Tx| DRAFTS["draft_updates"]
  PENDING -.->|FOR UPDATE| CONFIRM

  CHAT --> PG
  TRIAGE --> PG
```

---

## Demo Screenshots

### 1. Happy Path — Streaming Chat, Tool Calling, Human Confirmation & Feedback
Live `gemini-2.5-flash` turn executing read-only `getIssueDetails` (`ENG-101`), staging `createDraftUpdate` behind a Human Confirmation Card (`Approve & Save Draft` / `Reject Action`), and recording `Helpful` feedback:

![Happy path streaming chat with tool calls and human confirmation](./docs/screenshots/happy-path-chat-and-confirmation.png)

### 2. Happy Path — Zod-Validated Structured Issue Triage
Live structured extraction converting raw incident notes into typed severity (`P1`), summary, prioritized action items with owner roles and due dates, and a stakeholder draft update:

![Happy path structured issue triage](./docs/screenshots/happy-path-structured-triage.png)

### 3. Failure Path — Strict Input Validation & Safe Error Handling
Invalid triage payload (`"too short"`, `< 10` characters) rejected cleanly at the HTTP boundary with HTTP `400 VALIDATION_ERROR` and zero leaked stack traces or internal details:

![Failure path validation error](./docs/screenshots/failure-path-validation-error.png)

---

## Quick Start (Reproducible Setup)

### Prerequisites
- **Node.js v22+ LTS** (tested on Node v24.19.0)
- **Docker** (for local PostgreSQL 16 on port `5433`)
- **Google Gemini API Key** (`GOOGLE_GENERATIVE_AI_API_KEY`) for live LLM calls (unit/integration tests run fully offline with a mock provider)

### 1. Install dependencies & configure environment
```bash
cd apps/week-04-portfolio-project-1-ai-assistant
npm install
cp .env.example .env
# Edit .env and set GOOGLE_GENERATIVE_AI_API_KEY=<your-key>
```

### 2. Start PostgreSQL & run migrations + seed data
```bash
docker compose up -d
npm run migrate
```
*(Uses host port `5433` by default via `docker-compose.yml` to avoid colliding with any local PostgreSQL on `5432`.)*

### 3. Start the server
```bash
npm run dev
# Open Web UI at http://localhost:3004
```

Or build and run compiled JavaScript:
```bash
npm run build
npm start
```

### 4. Use the CLI (optional)
```bash
npm run cli -- issues
npm run cli -- triage --input "Checkout webhooks timing out at 8s in billing-service causing duplicate emails."
npm run cli -- chat --user alice --prompt-version v1.1.0
npm run cli -- stats --user alice
```

---

## Running Tests & 24-Case Regression Evaluation

```bash
# Typecheck + build
npm run typecheck && npm run build

# Run all 15 unit & integration tests (real Postgres + deterministic MockLlmProvider)
NODE_ENV=test npm test

# Run deterministic boundary/tool checks from the 24-case regression suite (no API key required)
npm run eval

# Run full 24-case regression suite including 12 live Gemini structured triage calls
npm run eval:live
```

### Latest Measured Results (2026-12-24, `gemini-2.5-flash`, Prompt `v1.1.0`)
- **Unit & Integration Tests:** `15 / 15` passed (`0` failed) across `tests/streaming-feedback-analytics.test.ts`, `tests/tools-and-confirmation.test.ts`, and `tests/triage-and-validation.test.ts`.
- **24-Case Live Regression Evaluation ([`eval/regression-report.md`](./eval/regression-report.md)):**
  - Initial run (`v1.1.0` hash `57ed9628431cb9f3`): **23 / 24 (95.8%)** — `TC-08` (conflicting stakeholder severity claim) left `ambiguities` empty.
  - After refining `issue_triage` `v1.1.0` (hash `afd29ae15e841c19`) to explicitly flag disputed severity/priority claims: **24 / 24 (100.0%)** passed, including 6/6 triage happy paths, 4/4 ambiguous inputs, 5/5 adversarial/injection cases, 5/5 tool & HITL policy cases, and 4/4 HTTP boundary checks.

---

## API Reference

All `/api/*` endpoints (except `GET /api/prompts`) require the `X-User-Id` header (`^[a-zA-Z0-9._-]{1,64}$`).

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness + PostgreSQL readiness check |
| `GET` | `/api/prompts` | List registered prompt versions (`v1.0.0`, `v1.1.0`) and SHA-256 hashes |
| `GET` | `/api/issues` | List seeded engineering issues (`ENG-101`..`ENG-106`) |
| `POST` | `/api/conversations` | Create a persisted conversation for `X-User-Id` |
| `GET` | `/api/conversations` | List conversations owned by `X-User-Id` |
| `GET` | `/api/conversations/:id` | Fetch conversation, messages, staged actions, and feedback (owner-only) |
| `POST` | `/api/conversations/:id/messages/stream` | Stream an assistant turn via SSE with safe tools & HITL write staging |
| `POST` | `/api/workflows/triage-issue` | Run Zod-validated structured issue triage (`IssueTriageSchema`) |
| `GET` | `/api/actions` | List pending/approved/rejected HITL actions for `X-User-Id` |
| `POST` | `/api/actions/:actionId/confirm` | Approve (`draft_updates` write) or reject a pending action (owner-only) |
| `GET` | `/api/drafts` | List human-approved draft updates for `X-User-Id` |
| `POST` | `/api/messages/:messageId/feedback` | Upsert `helpful` / `not_helpful` feedback on an assistant message |
| `GET` | `/api/analytics/usage` | Aggregated request counts, tokens, avg latency, and helpfulness by prompt version |

---

## Security Decisions & Trust Boundaries

1. **Application-Owned Tool Execution & Allowlist:** The LLM only *proposes* tool calls from a strict 3-tool allowlist (`searchIssues`, `getIssueDetails`, `createDraftUpdate`). Unknown tools (e.g., shell/SQL) are denied before execution (`ToolExecutorService`).
2. **Strict Parameterized SQL + Defense-in-Depth Validation:** Every tool input is validated with `.strict()` Zod schemas (`IssueKeySchema`, `SearchIssuesInputSchema`, `CreateDraftUpdateInputSchema`), queries use parameterized `$1..$N` placeholders exclusively, and an explicit policy regex blocks destructive SQL/shell payloads.
3. **Human-in-the-Loop (HITL) Write Separation:** The model has **zero direct write access** to `draft_updates`. Calling `createDraftUpdate` only creates a `pending_confirmation` record; actual persistence requires an authenticated human confirmation call protected by a PostgreSQL row lock (`FOR UPDATE`) and single-transition state guard (`409 Conflict` on replay).
4. **Prompt-Injection Framing:** Raw triage text is wrapped inside `<untrusted_issue_input>...</untrusted_issue_input>` delimiters paired with explicit untrusted-data instructions in `v1.1.0`.
5. **Per-User Data Isolation:** Every conversation, pending action, draft update, feedback record, and analytics query is scoped by `user_id = $X`. Cross-user lookups return `404` (avoiding existence leaks) or `403` on feedback mutations.
6. **Secret Redaction & Safe Error Boundary:** Pino redacts `authorization`, `x-api-key`, `cookie`, and API key fields. `errorHandlerMiddleware` maps unexpected errors to generic `500 INTERNAL_SERVER_ERROR` with a correlation `requestId`, never returning stack traces or provider keys.

---

## Known Limitations & Production Trade-Offs

- **Header-Based Demo Identity (`X-User-Id`):** Uses a validated header for lightweight local multi-user testing. Production deployment must replace `requireUserMiddleware` with verified JWT/OAuth session authentication.
- **Simple Token Estimation & Truncation Context Policy:** `applyContextWindowBudget` estimates tokens via `Math.ceil(chars / 4)` and drops oldest turns rather than summarizing them (contrast with Week 03's rolling-summary policy).
- **No Rate Limiting or Idempotency Keys on Chat Turns:** Adding per-user rate limits (Week 15) and `Idempotency-Key` deduplication (Week 03) is recommended before exposing publicly.
- **Regex Policy Filter Is Defense-in-Depth Only:** The regex in `ToolExecutorService` catches obvious SQL/shell payloads, while true safety comes from the narrow tool allowlist, parameterized SQL, and HITL confirmation gate.
- **In-Process SSE Streams:** Streaming connections live inside a single Node.js process; multi-instance horizontal scaling requires sticky sessions or a Redis/pub-sub event bridge.
