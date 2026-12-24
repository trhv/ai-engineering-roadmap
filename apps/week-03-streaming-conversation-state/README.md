# Week 03 — Streaming, Conversation State, and UX

> **Phase 1: LLM Engineering Foundations**  
> A production-oriented TypeScript streaming chat service backed by **PostgreSQL 16** and **Server-Sent Events (SSE)**, demonstrating real-time token streaming, durable multi-user conversation state, strict ownership isolation, configurable context-window policies (`truncate`, `summarize`, `retrieve`), cooperative mid-stream cancellation, and atomic database-backed idempotency.

---

## Architecture Overview

```mermaid
flowchart TD
    Client["Web UI (public/index.html) / CLI / API Client"] -->|POST /api/conversations/:id/messages\nX-User-Id + Idempotency-Key| Express["Express API + Auth & Zod Validation"]
    Express --> Ownership["Ownership Gate\n(WHERE id = $1 AND user_id = $2)"]
    Ownership -->|Not Owned -> 404| Client
    Ownership --> Idem["Idempotency Service\n(PostgreSQL idempotency_keys)"]
    Idem -->|Completed + Same Hash -> SSE Replay| Client
    Idem -->|In-Flight -> 409 / Hash Mismatch -> 422| Client
    Idem -->|Acquired| Context["Context Policy Engine\n(truncate | summarize | retrieve)"]
    Context <--> PG[("PostgreSQL 16\nconversations, messages,\nconversation_summaries,\nidempotency_keys")]
    Context -->|Budgeted Window| LLM["Vercel AI SDK streamText\n(Google Gemini 2.5 Flash)"]
    Client -.->|Disconnect / Stop| Abort["AbortController\n(res.on('close') + timeout)"]
    Abort -.-> LLM
    LLM -->|Incremental Token Deltas| SSE["SSE Writer\n(meta, delta, done, cancelled, error)"]
    SSE --> Client
    SSE -->|Persist Final or Partial Output\n+ Finalize Idempotency| PG
```

---

## Quick Start

### 1. Prerequisites
- **Node.js v22+ LTS**
- **Docker & Docker Compose** (for PostgreSQL 16)
- A **Google Gemini API Key** (`GOOGLE_GENERATIVE_AI_API_KEY`)

### 2. Configure Environment & Start PostgreSQL

```bash
cd apps/week-03-streaming-conversation-state
cp .env.example .env
# Edit .env and set GOOGLE_GENERATIVE_AI_API_KEY=<your_key>

npm install
docker compose up -d --wait
npm run migrate
```

### 3. Run the Server & Open the Web UX

```bash
npm run dev
```

Open **`http://localhost:3003`** in your browser to interact with the built-in streaming UI:
- Switch users (`alice`, `bob`, `charlie`) to test strict multi-tenant conversation isolation.
- Create conversations with `truncate`, `summarize`, or `retrieve` policies and adjust the token budget live.
- Watch incremental token streaming, click **Stop** mid-stream to trigger cooperative `AbortController` cancellation (saving partial output with `status = 'cancelled'`), and click **Retry Last (Same Idempotency-Key)** to verify instant cached SSE replay with zero duplicate messages or extra LLM calls.

### 4. Interactive Streaming CLI

```bash
# Start an interactive streaming chat (Ctrl+C cancels only the active stream)
npm run cli -- chat --user alice --policy summarize --budget 1200

# List a user's persisted conversations
npm run cli -- list --user alice

# Inspect persisted messages and rolling summary
npm run cli -- history <conversation-uuid> --user alice
```

---

## API Reference & SSE Protocol

All `/api/*` routes require `X-User-Id: <userId>` (alphanumeric, `.`, `_`, `-`).

| Method & Path | Description | Headers |
| :--- | :--- | :--- |
| `GET /health` | Database connectivity & default model/context config | None |
| `POST /api/conversations` | Create a persisted conversation | `X-User-Id`, optional `Idempotency-Key` |
| `GET /api/conversations` | List conversations owned by the caller | `X-User-Id` |
| `GET /api/conversations/:id` | Fetch owned conversation, messages, and rolling summary | `X-User-Id` |
| `DELETE /api/conversations/:id` | Delete an owned conversation (cascades messages/summary) | `X-User-Id` |
| `POST /api/conversations/:id/messages` | Stream an assistant turn via SSE | `X-User-Id`, optional `Idempotency-Key` |

### SSE Event Contract (`text/event-stream`)

| Event | When Emitted | Payload Fields |
| :--- | :--- | :--- |
| `meta` | Stream open | `conversationId`, `userMessageId`, `model`, `replayed`, `context` (telemetry) |
| `delta` | Per streamed text chunk | `text` |
| `done` | Normal completion (or idempotent replay) | `conversationId`, `userMessageId`, `assistantMessageId`, `status`, `replayed`, `model`, `usage`, `ttftMs`, `latencyMs`, `context` |
| `cancelled` | Client disconnect / abort | `conversationId`, `assistantMessageId`, `partialLength` |
| `error` | Timeout (`LLM_TIMEOUT`) or provider failure (`LLM_UPSTREAM_ERROR`) | `code`, `message` |

### Quick `curl` Walkthrough

```bash
# 1. Create conversation (idempotent)
CONV_ID=$(curl -s -X POST http://localhost:3003/api/conversations \
  -H "Content-Type: application/json" \
  -H "X-User-Id: alice" \
  -H "Idempotency-Key: create-demo-1" \
  -d '{"title":"Architecture Chat","contextPolicy":"summarize"}' | jq -r '.conversation.id')

# 2. Stream a turn via SSE (-N disables curl buffering)
curl -N -X POST "http://localhost:3003/api/conversations/$CONV_ID/messages" \
  -H "Content-Type: application/json" \
  -H "X-User-Id: alice" \
  -H "Idempotency-Key: turn-demo-1" \
  -d '{"content":"Explain Server-Sent Events vs WebSockets for LLM streaming in 3 bullet points."}'

# 3. Verify ownership isolation (bob gets 404, not alice's messages)
curl -i -H "X-User-Id: bob" "http://localhost:3003/api/conversations/$CONV_ID"
```

---

## Context-Window Policies & Long-Conversation Evaluation

When a conversation exceeds `MAX_CONTEXT_TOKENS`, [`ContextPolicyService`](src/services/context-policy.service.ts) applies one of three configurable strategies:

1. **`truncate` (Sliding Window):** Reserves budget for the system prompt and newest user message, then packs contiguous recent turns newest-first until the token budget is filled.
2. **`summarize` (Rolling Persisted Summary):** Keeps the newest `RECENT_MESSAGES_KEEP` turns verbatim and folds newly dropped older turns incrementally into a rolling summary stored in PostgreSQL (`conversation_summaries`), avoiding redundant re-summarization on subsequent turns.
3. **`retrieve` (Lexical Relevance Retrieval):** Keeps the recent tail verbatim and scores older out-of-window turns against the current user query using TF-IDF weighted term overlap, injecting the highest-scoring historical turns into `<retrieved_relevant_history>`.

### Measured Live Benchmark (`gemini-2.5-flash`, 18-turn conversation, 700-token budget)

Run locally via `npm run eval`. Full measured details in [`eval/context-policy-report.md`](eval/context-policy-report.md):

| Policy | Early-Fact Recall (6 Planted Constraints) | Avg Prompt Tokens (Provider) | Avg Latency | Avg Dropped Turns | One-Time Summarization Cost |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `truncate` | **0/6 (0%)** | 522 | 3522 ms | 11.0 | 0 ms |
| `summarize` | **6/6 (100%)** | 584 | 4508 ms | 16.0 | 4705 ms |
| `retrieve` | **6/6 (100%)** | 537 | 2476 ms | 10.7 | 0 ms |

---

## Testing & Verification

```bash
npm run typecheck   # Strict TypeScript check
npm run build       # Compile ESM output to dist/
npm test            # 13 unit + live PostgreSQL/HTTP integration tests
npm run eval        # Live Gemini 18-turn context policy benchmark
```

Covered integration behaviors:
- Context budgeting fast path, `truncate`, incremental `summarize`, and TF-IDF `retrieve`.
- Idempotent replay on `POST /api/conversations` & `POST /api/conversations/:id/messages` (0 extra LLM calls, 0 duplicate rows), `409 Conflict` on concurrent in-flight duplicates, `422 Unprocessable Entity` on payload mismatch, and safe retry after failure without duplicating user messages.
- Ownership isolation across `GET`, `POST`, and `DELETE` (`404` anti-enumeration BOLA defense) and full history persistence across Express server restarts.
- End-to-end SSE token streaming, client mid-stream abort propagating to `AbortSignal` and persisting partial output (`status = 'cancelled'`), and server-side timeout (`LLM_TIMEOUT`).

---

## Known Gaps & Production Hardening Notes

- **Authentication:** `X-User-Id` is a lightweight identity header for local development and automated isolation testing; production deployments should replace [`requireUserMiddleware`](src/middleware/auth.middleware.ts) with cryptographically verified JWT/OIDC session validation.
- **Token Estimation:** `estimateTokens()` uses a deterministic `Math.ceil(chars / 4)` approximation to stay fast and provider-agnostic without extra RPCs; multilingual or dense code inputs can deviate from English ~4 chars/token.
- **Summary Output Cap:** `GeminiLlmProvider.summarize()` caps output at `maxTokens: 350`; as observed in our live eval run, very dense 18-turn technical transcripts can clip the tail of the rolling summary unless bumped or re-compressed hierarchically.
- **Lexical vs. Semantic Retrieval:** `retrieve` uses deterministic TF-IDF keyword scoring (zero extra latency/cost), which misses pure paraphrases without shared vocabulary — addressed in Phase 2 (Weeks 5–7) with `pgvector` embeddings and hybrid search.
