# Implementation Plan — Week 04: Portfolio Project 1 — EngOps AI Assistant

- **Trello Ticket:** `[AI Roadmap] Week 04: Portfolio Project 1: AI Assistant`
- **Branch:** `feat/week-04-portfolio-project-1-ai-assistant`
- **Target Directory:** `apps/week-04-portfolio-project-1-ai-assistant/`
- **Release Tag:** `project-1`
- **Stack:** Node.js (v22+ LTS), TypeScript, Express, PostgreSQL 16, Vercel AI SDK (`ai` + `@ai-sdk/google`), Zod, Pino, Commander, Vanilla HTML/CSS/JS Web UI

---

## 1. Objective & Scope

Synthesize Phase 1 (Weeks 1–3) into a production-style **Engineering Team AI Assistant ("EngOps Assistant")** that helps engineering teams summarize issues, extract typed action items, search issue records, and prepare draft stakeholder updates with human-in-the-loop confirmation before any write action.

### Core Requirements
- [x] Chat interface (Web UI) and CLI
- [x] Streaming SSE responses with cancellation support
- [x] Persisted PostgreSQL conversation history with user ownership isolation
- [x] Structured output workflow (`POST /api/workflows/triage-issue`) validated at runtime with Zod
- [x] Safe tools (`searchIssues`, `getIssueDetails`, `createDraftUpdate`) with strict Zod schemas and read/write trust boundaries
- [x] Input validation and typed error handling across all routes
- [x] Unit and integration tests covering happy paths, malformed outputs, denied tools, and auth boundaries
- [x] Structured logging (with secret redaction) and PostgreSQL token/latency usage tracking

### Stretch Goals (All 4 Included)
- [x] **User feedback:** thumbs up (`helpful`) / thumbs down (`not_helpful`) with optional comment, tied to message, model, and prompt version
- [x] **Prompt versioning:** immutable versioned prompt registry (`v1.0.0`, `v1.1.0`) with SHA-256 content hashes logged on every generation
- [x] **Regression test set:** 24 documented test cases (`eval/regression-dataset.json`) + repeatable evaluation runner (`eval/run-regression-eval.ts`) + measured report (`eval/regression-report.md`)
- [x] **Human confirmation step before write actions:** `createDraftUpdate` stages a `pending_actions` record (`pending_confirmation`) and only persists to `draft_updates` after explicit owner approval via `POST /api/actions/:actionId/confirm`

---

## 2. Architecture & Data Model

### PostgreSQL Schema (`sql/001_init.sql`)
1. `issues` — seeded engineering issues (`ENG-101` .. `ENG-106`) for safe read-only tool queries
2. `conversations` — `id`, `user_id`, `title`, `prompt_version`, `created_at`, `updated_at`
3. `messages` — `id`, `conversation_id`, `role`, `content`, `tool_calls_json`, `structured_output_json`, `status`, `model`, `prompt_version`, `prompt_hash`, `prompt_tokens`, `completion_tokens`, `latency_ms`, `created_at`
4. `pending_actions` — `id`, `conversation_id`, `message_id`, `user_id`, `tool_name`, `payload_json`, `status` (`pending_confirmation` | `approved` | `rejected`), `decision_reason`, `result_json`, `created_at`, `resolved_at`
5. `draft_updates` — `id`, `issue_key`, `pending_action_id`, `user_id`, `headline`, `body`, `severity`, `status`, `created_at`
6. `message_feedback` — `id`, `message_id`, `user_id`, `rating` (`helpful` | `not_helpful`), `comment`, `created_at` (unique on `message_id, user_id`)
7. `usage_logs` — `id`, `request_id`, `user_id`, `conversation_id`, `workflow_type` (`chat` | `triage`), `model`, `prompt_name`, `prompt_version`, `prompt_hash`, `prompt_tokens`, `completion_tokens`, `latency_ms`, `status`, `error_code`, `created_at`

### HTTP API Surface
- `GET /health` — liveness + PostgreSQL readiness check
- `GET /api/prompts` — list registered prompt versions & hashes
- `GET /api/issues` — list seeded engineering issues
- `POST /api/conversations` — create a conversation for `X-User-Id`
- `GET /api/conversations` — list conversations owned by `X-User-Id`
- `GET /api/conversations/:id` — get conversation + messages + pending actions + feedback (owner-only)
- `POST /api/conversations/:id/messages/stream` — SSE streaming chat with tool calling, context window policy, cancellation, usage logging, and HITL write staging
- `POST /api/workflows/triage-issue` — Zod-validated structured issue triage (summary, severity, category, actionItems, draftStatusUpdate, confidence, ambiguities)
- `GET /api/actions` — list pending/resolved HITL actions for `X-User-Id`
- `POST /api/actions/:actionId/confirm` — approve or reject a pending write action (owner-only, idempotent state transition)
- `GET /api/drafts` — list approved draft updates for `X-User-Id`
- `POST /api/messages/:messageId/feedback` — record `helpful` / `not_helpful` feedback (owner-only)
- `GET /api/analytics/usage` — aggregated usage, tokenomics, latency, and feedback metrics grouped by `promptVersion`

---

## 3. Execution Phases

### Phase 1: Project Scaffolding & Database Layer
- [x] Initialize `package.json`, `tsconfig.json`, `.env.example`, `.gitignore`, `docker-compose.yml`
- [x] Write `sql/001_init.sql` (schema + deterministic seed data for engineering issues)
- [x] Implement `src/config/env.ts`, `src/errors/app-errors.ts`, `src/services/logger.service.ts`
- [x] Implement `src/db/pool.ts`, `src/db/migrate.ts`, and repositories (`conversation.repository.ts`, `issue.repository.ts`, `action.repository.ts`, `feedback.repository.ts`, `usage.repository.ts`)

### Phase 2: Prompts, Structured Workflow, Safe Tools & LLM Provider
- [x] Implement versioned prompt registry (`src/prompts/registry.ts`) with SHA-256 hashes
- [x] Define Zod schemas (`src/schemas/assistant.schema.ts`) for HTTP requests, tool inputs, and structured triage output
- [x] Implement safe tool executor (`src/services/tool-executor.service.ts`) with read/write separation, policy checks, and HITL staging
- [x] Implement `GeminiLlmProvider` (`src/services/llm.service.ts`) behind a mockable `LlmProvider` interface for deterministic tests
- [x] Implement `TriageWorkflowService` (`src/services/triage.service.ts`) and `ChatAssistantService` (`src/services/chat.service.ts`)

### Phase 3: Express API, Web Chat UI, and CLI
- [x] Implement auth, validation, and centralized error middleware (`src/middleware/`)
- [x] Wire Express server (`src/server.ts`) and entrypoint (`src/index.ts`)
- [x] Build Web UI (`public/index.html`) supporting streaming chat, cancel, tool traces, Approve/Reject HITL cards, thumbs feedback, prompt version selector, structured triage workbench, and usage analytics
- [x] Build CLI (`src/cli.ts`) for streaming chat, structured triage, pending action confirmation, and analytics

### Phase 4: Automated Tests, 24-Case Regression Suite & Demo Verification
- [x] Write unit and integration tests in `tests/` (validation, structured output, tool trust boundaries, HITL confirmation, ownership isolation, streaming/cancellation, prompt versioning, feedback & usage analytics)
- [x] Create 24-case documented regression dataset (`eval/regression-dataset.json`), evaluation runner (`eval/run-regression-eval.ts`), and measured report (`eval/regression-report.md`)
- [x] Start Postgres + server, verify live endpoints, and capture happy-path and failure-path screenshots in `docs/screenshots/`
- [x] Write comprehensive `README.md` covering setup, architecture diagram, API docs, limitations, security decisions, and demo screenshots

### Final Phase: Post-Ticket AI Concept Synthesis & Knowledge Base Update
- [x] **Execute Post-Ticket Synthesis:** Run the instructions in [`POST_TICKET_PROMPT.md`](../../POST_TICKET_PROMPT.md).
- [x] **Extract AI Engineering Concepts:** Identify and document applied concepts (System Architecture, Reliability, Security, Tokenomics, Observability, Evals, Human-in-the-Loop, Prompt Versioning, Feedback Loops).
- [x] **Update Knowledge Base Artifact & Repo Docs:**
  - Update persistent artifact `ai-concepts-knowledge-base.md`.
  - Sync repository file `docs/AI_CONCEPTS_KNOWLEDGE_BASE.md`.
- [x] **Update Interactive Web Portal:**
  - Update `docs/index.html` with the new Week 04 section, live-rendered Mermaid diagrams, code snippets, copy buttons, search index, and collapsible interview prep accordions.
  - Ensure all file references use GitHub repository blob links (`https://github.com/trhv/ai-engineering-roadmap/blob/main/...`) so they work seamlessly on GitHub Pages.
- [x] **Trello Card Finalization & Tagging:** Tag the project as `project-1`, push branch, open PR targeting `main`, and move the ticket's Trello card to the `Done` list and mark as complete.
