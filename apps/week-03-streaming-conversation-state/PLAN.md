# Implementation Plan: Week 03 — Streaming, Conversation State, and UX

**Target Directory:** [`apps/week-03-streaming-conversation-state/`](file:///home/arye/Documents/private/repos/ai-engineering-roadmap/apps/week-03-streaming-conversation-state)  
**Parent Roadmap:** [24-week-ai-engineer-transition-plan.md](file:///home/arye/Documents/private/repos/ai-engineering-roadmap/24-week-ai-engineer-transition-plan.md#L226-L266)  
**Trello Card:** [[AI Roadmap] Week 03: Streaming, conversation state, and UX](https://trello.com/c/PBZ1MeaC/22-ai-roadmap-week-03-streaming-conversation-state-and-ux)  
**Git Branch:** `feat/week-03-streaming-conversation-state`

---

## 1. Objectives & Scope

Build a production-grade TypeScript streaming chat service backed by PostgreSQL that demonstrates **real-time token streaming (SSE)**, **durable multi-user conversation state**, **configurable context-window management**, **graceful mid-stream cancellation**, and **database-backed idempotency**:

- **End-to-End Streaming (SSE):** Stream assistant tokens incrementally using Vercel AI SDK `streamText` over Server-Sent Events (`text/event-stream`) with typed lifecycle events (`meta`, `delta`, `done`, `cancelled`, `error`).
- **Durable PostgreSQL Persistence:** Store conversations, messages (with completion status, token counts, and model metadata), rolling summaries, and idempotency records in PostgreSQL 16 (provisioned via `docker-compose.yml` with idempotent SQL migrations).
- **Strict Ownership & Access Control:** Enforce user identity (`X-User-Id` header validated by auth middleware) on every conversation query and mutation so users can never view, stream into, or delete another user's conversations.
- **Pluggable Context-Window Policies:** Enforce a configurable token budget with three comparable policies (`truncate`, `summarize`, and `retrieve`) so long conversations never overflow context limits silently.
- **Graceful Cancellation & Disconnect Handling:** Propagate client disconnects (`req`/`res` `close`) and server timeouts via `AbortController` directly into `streamText({ abortSignal })`, persisting partial assistant output with `status = 'cancelled'` to keep history consistent.
- **Idempotency for State-Changing Operations:** Require/support `Idempotency-Key` on conversation creation and message submission with SHA-256 request-body fingerprinting, returning cached results on safe retries, `409 Conflict` for concurrent in-flight duplicates, and `422 Unprocessable Entity` on key reuse with a mismatched payload.
- **Interactive Web UI & CLI:** Provide a clean browser UI (`public/index.html`) and terminal CLI (`src/cli.ts`) demonstrating loading states, token streaming, Cancel/Stop buttons, user switching, context-budget telemetry, and idempotent retry UX.

```mermaid
flowchart TD
    Client["Web UI / CLI / API Client"] -->|POST /api/conversations/:id/messages\nX-User-Id + Idempotency-Key| Express["Express API + Auth & Validation"]
    Express --> Idem["Idempotency Service\n(PostgreSQL idempotency_keys)"]
    Idem -->|Cache Hit: Replay| Client
    Idem -->|In-Flight Conflict 409 / Hash Mismatch 422| Client
    Idem -->|New Key: Lock & Proceed| Ownership["Ownership Check\n(user_id scoped query)"]
    Ownership -->|Not Owned -> 404/403| Client
    Ownership --> ContextMgr["Context Policy Engine\n(truncate | summarize | retrieve)"]
    ContextMgr --> PG[("PostgreSQL 16\nconversations, messages,\nconversation_summaries")]
    ContextMgr -->|Budgeted Message Window| LLM["Vercel AI SDK streamText\n(Gemini 2.5 Flash)"]
    Client -.->|Disconnect / Abort| AbortCtrl["AbortController\n(abortSignal + timeout)"]
    AbortCtrl -.-> LLM
    LLM -->|Token Deltas| SSE["SSE Stream Writer\n(meta, delta, done, cancelled, error)"]
    SSE --> Client
    SSE -->|Persist Final or Partial Message\n+ Complete Idempotency Record| PG
```

---

## 2. Tech Stack & Dependencies

| Layer | Technology | Purpose |
| :--- | :--- | :--- |
| **Runtime & Language** | Node.js (v22+ LTS) + TypeScript 5.8 (ESM) | Native `AbortSignal`, `fetch`, `node:test`, strict typing |
| **AI SDK & Provider** | Vercel AI SDK (`ai` + `@ai-sdk/google`) | `streamText` and `generateText` with Google Gemini (`gemini-2.5-flash`) |
| **Database** | PostgreSQL 16 (Docker Compose) + `pg` (`node-postgres`) | Durable ACID storage for conversations, messages, summaries, and idempotency keys |
| **HTTP & Streaming** | Express 4.21 + Server-Sent Events (SSE) | REST endpoints + chunked SSE responses with explicit flush & disconnect hooks |
| **Validation & Logging** | Zod 3.24 + Pino / Pino-Pretty | Boundary schema validation, structured logs with correlation IDs |
| **CLI & Web UX** | Commander + Vanilla HTML/CSS/JS (`public/index.html`) | Zero-build interactive UX showcasing streaming, cancel, retry, and multi-user isolation |
| **Testing** | `node:test` + `node:assert` + Supertest / native `fetch` | Unit tests (policies, idempotency, schemas) + live PostgreSQL/HTTP integration tests |

---

## 3. Directory Layout

```text
apps/week-03-streaming-conversation-state/
├── .env.example
├── .gitignore
├── docker-compose.yml                         # Local PostgreSQL 16 service with persistent volume
├── package.json
├── tsconfig.json
├── PLAN.md                                    # This implementation plan
├── README.md                                  # Setup, architecture, context policy notes, curl & UX guide
├── public/
│   └── index.html                             # Interactive SSE streaming chat UI (cancel, retry, user switcher, context meter)
├── sql/
│   └── 001_init.sql                           # Idempotent PostgreSQL schema migration
├── src/
│   ├── index.ts                               # Server bootstrapper, DB migration runner & graceful shutdown
│   ├── server.ts                              # Express app, routes, static UI, middleware, error handlers
│   ├── cli.ts                                 # Interactive streaming CLI with Ctrl+C cancellation
│   ├── config/
│   │   └── env.ts                             # Zod-validated environment configuration
│   ├── db/
│   │   ├── pool.ts                            # PostgreSQL connection pool & health check
│   │   ├── migrate.ts                         # SQL migration runner
│   │   └── repositories/
│   │       ├── conversation.repository.ts     # Scoped CRUD for conversations & messages
│   │       └── idempotency.repository.ts      # Atomic lock/complete/replay for idempotency keys
│   ├── errors/
│   │   └── app-errors.ts                      # Typed HTTP/domain errors (NotFound, Forbidden, IdempotencyConflict, etc.)
│   ├── middleware/
│   │   ├── auth.middleware.ts                 # X-User-Id extraction & validation
│   │   └── error-handler.middleware.ts        # Safe JSON error mapping (no internal leaks)
│   ├── schemas/
│   │   └── chat.schema.ts                     # Zod request schemas (create conversation, send message, query params)
│   ├── services/
│   │   ├── context-policy.service.ts          # Token estimator + truncate / summarize / retrieve policies
│   │   ├── idempotency.service.ts             # SHA-256 request hashing, locking, replay, and failure recovery
│   │   ├── llm.service.ts                     # Vercel AI SDK streamText / generateText wrapper with AbortSignal
│   │   ├── chat.service.ts                    # End-to-end streaming chat orchestration & partial-save on cancel
│   │   └── logger.service.ts                  # Structured Pino logger
│   └── utils/
│       └── sse.ts                             # SSE formatting helpers (headers, event framing, safe writes)
├── tests/
│   ├── context-policy.test.ts                 # Unit tests for token budgeting, truncate, summarize, retrieve
│   ├── idempotency.test.ts                    # Replay, concurrent 409 conflict, payload mismatch 422, retry after error
│   ├── ownership-and-persistence.test.ts      # Cross-user isolation & history persistence across server restarts
│   └── streaming-and-cancellation.test.ts     # End-to-end SSE token delivery, client abort, partial persistence
└── eval/
    ├── long-conversation-scenario.json        # 18-turn long conversation + 6 early-fact recall probes
    ├── run-context-eval.ts                    # Automated benchmark comparing truncate vs summarize vs retrieve
    └── context-policy-report.md               # Recorded metrics: recall accuracy, token count, latency, trade-offs
```

---

## 4. Implementation Phases

### Phase 1: Project Scaffolding, Docker PostgreSQL & Database Schema
- [ ] Initialize `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, and `docker-compose.yml` (PostgreSQL 16 on configurable port with named volume).
- [ ] Design and create `sql/001_init.sql`:
  - `conversations` (`id`, `user_id`, `title`, `context_policy`, `system_prompt`, `created_at`, `updated_at`)
  - `messages` (`id`, `conversation_id`, `role`, `content`, `status` [`completed` | `cancelled` | `error`], `prompt_tokens`, `completion_tokens`, `model`, `idempotency_key`, `created_at`)
  - `conversation_summaries` (`conversation_id`, `summary_text`, `covered_until_message_id`, `updated_at`)
  - `idempotency_keys` (`user_id`, `key`, `endpoint`, `request_hash`, `status` [`in_progress` | `completed` | `failed`], `response_status`, `response_body`, `created_at`, `updated_at`, primary key `(user_id, key, endpoint)`)
- [ ] Implement `src/config/env.ts`, `src/db/pool.ts`, `src/db/migrate.ts`, and `src/services/logger.service.ts`.
- [ ] Start PostgreSQL via Docker Compose and verify migrations run cleanly and idempotently.

### Phase 2: Ownership-Scoped Repositories & Idempotency Engine
- [ ] Implement `ConversationRepository`:
  - All read/write methods require `userId` and enforce ownership in SQL (`WHERE id = $1 AND user_id = $2`), distinguishing non-existent vs forbidden or returning clean ownership denial without leaking conversation metadata.
  - Persist user message, assistant message (complete or partial), and rolling summary updates cleanly.
- [ ] Implement `IdempotencyRepository` and `IdempotencyService`:
  - Atomic `INSERT ... ON CONFLICT DO NOTHING` acquisition for `(user_id, key, endpoint)`.
  - Compute SHA-256 hash of canonicalized request payload.
  - Handle all 4 states:
    1. New key -> acquire lock (`in_progress`) and execute.
    2. Existing `completed` with matching hash -> replay saved response immediately without re-calling the LLM.
    3. Existing `in_progress` -> reject with `409 Conflict`.
    4. Existing key with mismatched hash -> reject with `422 Unprocessable Entity`.
    5. Existing `failed` -> allow safe retry by resetting lock atomically (or configurable retry rule).

### Phase 3: Context-Window Management Policies
- [ ] Implement deterministic token estimation helper (`estimateTokens`) and `ContextPolicyService` enforcing `MAX_CONTEXT_TOKENS`:
  - **`truncate` (Sliding Window):** Always retain the system prompt and newest turn, packing prior messages newest-first until the token budget is reached; drops oldest messages cleanly.
  - **`summarize` (Rolling Summary):** Keep the most recent `N` turns verbatim and compress older dropped messages into a concise persisted summary stored in `conversation_summaries`, injected as a structured system/context preamble.
  - **`retrieve` (Relevance Retrieval):** Keep the most recent `N` turns verbatim and score older out-of-window turns against the current user query using normalized BM25/TF-IDF lexical overlap, injecting the top-k relevant historical snippets within the remaining token budget.
- [ ] Return rich context telemetry (`policy`, `totalMessages`, `includedMessages`, `droppedMessages`, `estimatedPromptTokens`, `budgetTokens`, `summaryUsed`, `retrievedCount`) emitted in the SSE `meta` event.

### Phase 4: Streaming LLM Service, Graceful Cancellation & REST API
- [ ] Implement `LlmService` using Vercel AI SDK `streamText` (and `generateText` for summarization), wiring `AbortSignal` and configurable request timeouts (`REQUEST_TIMEOUT_MS`), with injectable mock provider support for deterministic tests.
- [ ] Implement `ChatService` and SSE streaming writer (`src/utils/sse.ts`):
  - Disable buffering (`Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`).
  - Listen for client disconnect (`res.on('close')` before response finishes) -> call `abortController.abort('client_disconnected')`.
  - When cancelled mid-stream, stop upstream LLM generation immediately, persist any non-empty partial assistant response with `status = 'cancelled'` (so conversation state remains coherent and auditable), and release/mark idempotency record appropriately.
  - Emit structured SSE events: `event: meta`, `event: delta`, `event: done`, `event: cancelled`, `event: error`.
  - On idempotent replay of a completed streaming turn, immediately replay the persisted assistant message as an SSE stream (`replayed: true` in `meta`) without re-invoking the LLM!
- [ ] Implement Express routes in `src/server.ts`:
  - `GET /health` (checks PostgreSQL connectivity + active model)
  - `POST /api/conversations` (idempotent conversation creation)
  - `GET /api/conversations` (list current user's conversations only)
  - `GET /api/conversations/:id` (get conversation + message history, ownership-enforced)
  - `DELETE /api/conversations/:id` (delete owned conversation)
  - `POST /api/conversations/:id/messages` (SSE streaming turn with `Idempotency-Key`, context policy, and cancellation)

### Phase 5: Interactive Web UX & Streaming CLI
- [ ] Build `public/index.html` served by Express at `/`:
  - User profile switcher (`alice`, `bob`, custom) to test multi-tenant isolation live.
  - Persisted conversation sidebar (survives page reload & server restart).
  - Real-time SSE token rendering, loading indicator, **Stop Generation** button (`AbortController`), partial-response badge, context-policy dropdown (`truncate` / `summarize` / `retrieve`), live token budget meter, and **Retry Last Request (Same Idempotency-Key)** button.
- [ ] Build `src/cli.ts`:
  - Interactive streaming chat in the terminal with `Ctrl+C` cancelling only the active stream cleanly (without killing the CLI session), conversation switching, and policy flags.

### Phase 6: Automated Tests & Long-Conversation Context Policy Exercise
- [ ] Write automated tests (`npm test`) covering:
  - `tests/context-policy.test.ts`: Budget enforcement, `truncate` vs `summarize` vs `retrieve` behavior, edge cases (oversized single message).
  - `tests/idempotency.test.ts`: Duplicate replay without second LLM call, concurrent in-flight `409`, payload mismatch `422`, safe retry after failure.
  - `tests/ownership-and-persistence.test.ts`: User A cannot read/stream/delete User B's conversations; restarting the Express server preserves full conversation history in PostgreSQL.
  - `tests/streaming-and-cancellation.test.ts`: End-to-end SSE chunk ordering, mid-stream client abort stops upstream stream and persists partial response with `status: 'cancelled'`, upstream timeout/error handling.
- [ ] Execute the **Week 03 Exercise** (`eval/long-conversation-scenario.json` + `eval/run-context-eval.ts`):
  - Simulate an 18-turn technical architecture conversation containing 6 specific early constraints (budget cap, compliance standard, primary database, target SLA, deployment region, launch date) that exceed a tight context budget.
  - Run all 3 policies (`truncate`, `summarize`, `retrieve`) against the live Gemini model and measure factual recall score, input tokens, latency, and estimated cost.
  - Save findings and trade-off analysis in `eval/context-policy-report.md`.

### Phase 7: Verification & Documentation
- [ ] Run `npm run typecheck`, `npm run build`, `npm test`, and `npm run eval` with 100% pass rate.
- [ ] Author comprehensive `README.md` with architecture diagram, Docker/PostgreSQL setup, API & SSE protocol reference, context policy documentation, and troubleshooting.
- [ ] Verify every Definition of Done item from the Trello card.

---

### Final Phase: Post-Ticket AI Concept Synthesis & Knowledge Base Update
- [ ] **Execute Post-Ticket Synthesis:** Run the instructions in [`POST_TICKET_PROMPT.md`](file:///home/arye/Documents/private/repos/ai-engineering-roadmap/POST_TICKET_PROMPT.md).
- [ ] **Extract AI Engineering Concepts:** Identify and document applied concepts (System Architecture, Reliability, Security, Tokenomics, Observability, Evals).
- [ ] **Update Knowledge Base Artifact & Repo Docs:**
  - Update persistent artifact `ai-concepts-knowledge-base.md`.
  - Sync repository file `docs/AI_CONCEPTS_KNOWLEDGE_BASE.md`.
- [ ] **Update Interactive Web Portal:**
  - Update `docs/index.html` with the new week section, live-rendered Mermaid diagrams, code snippets, copy buttons, search index, and collapsible interview prep accordions.
  - Ensure all file references use GitHub repository blob links (`https://github.com/trhv/ai-engineering-roadmap/blob/main/...`) so they work seamlessly on GitHub Pages.
- [ ] **Trello Card Finalization:** Move the ticket's Trello card to the `Done` list and mark as complete, push the feature branch, and open a Pull Request targeting `main`.
