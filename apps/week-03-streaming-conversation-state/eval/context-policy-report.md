# Context-Window Policy Evaluation Report

- **Date Run:** 2026-12-24T09:37:51.026Z
- **Model:** `gemini-2.5-flash`
- **Scenario:** Long Technical Architecture Conversation — Early-Constraint Recall Benchmark
- **History Size:** 18 turns (~1383 estimated tokens)
- **Configured Budget:** `MAX_CONTEXT_TOKENS = 700`, `RECENT_MESSAGES_KEEP = 4`

## Summary Comparison

| Policy | Early-Fact Recall | Avg Prompt Tokens (Provider) | Avg Completion Tokens | Avg Latency | Avg Dropped Turns | One-Time Summarization Cost |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `truncate` | **0/6 (0%)** | 522 | 11 | 3522 ms | 11.0 | 0 ms |
| `summarize` | **6/6 (100%)** | 584 | 22 | 4508 ms | 16.0 | 4705 ms |
| `retrieve` | **6/6 (100%)** | 537 | 25 | 2476 ms | 10.7 | 0 ms |

## Per-Probe Recall Breakdown

| Probe / Planted Early Constraint | `truncate` | `summarize` | `retrieve` |
| :--- | :---: | :---: | :---: |
| Infrastructure Budget Cap ($42,000/yr) | FAIL | PASS | PASS (ret=3) |
| Primary Database (PostgreSQL 16 + pgvector) | FAIL | PASS | PASS (ret=3) |
| Compliance & EU Region (SOC 2 + eu-central-1 Frankfurt) | FAIL | PASS | PASS (ret=3) |
| API Latency SLA (p99 < 350ms) | FAIL | PASS | PASS (ret=4) |
| External Launch Deadline (October 15, 2026) | FAIL | PASS | PASS (ret=5) |
| Auth Standard (OIDC + Okta + 15-min JWT) | FAIL | PASS | PASS (ret=2) |

## Persisted Rolling Summary Sample (`summarize` policy)

```text
* **Project Name:** Project Helios
* **Budget Cap:** Strict annual cloud infrastructure cap of $42,000/year
* **Database & Technology:** PostgreSQL 16 with pgvector (MongoDB explicitly forbidden)
* **Compliance & Data Residency:** SOC 2 Type II compliance and EU GDPR data residency strictly pinned to AWS region `eu-central-1` (Frankfurt)
* **Performance SLA:** Customer-facing API latency under 350ms at p99
* **External Launch Deadline:** October 15, 2026
* **Authentication:** OIDC via Okta SSO with short-lived 15-minute JWT access tokens
* **CI/CD Pipeline:** PR checks (lint, tsc, unit tests under 3 minutes); release artifacts (Docker build, Trivy CVE scan, Syft SBOM signing, Helm canary deployment across dev, staging, production); automated rollback via Helm if 5xx exceeds 0.5% during a 10-minute bake window gated on error rate and saturation thresholds
* **Frontend Design System:** Accessible keyboard navigation; WCAG 2.1 AA contrast ratios; dark/light CSS custom property themes via `data-theme` attributes; responsive grid breakpoints at 640px, 1024px, and 1440px; Storybook visual regression snapshots; automated Playwright + axe-core checks in CI
* **Observability:** Structured Pino JSON logs with correlation IDs (`trace_id`, `span_id`, `request_id`); OpenTelemetry distributed traces across HTTP and queue hops; Prometheus RED metrics with SLO-aligned buckets;
```

## Sample Model Answers

- **[`truncate` | FAIL]** _Infrastructure Budget Cap ($42,000/yr)_ (520 prompt tok, 988ms): I do not have that detail in my current context.
- **[`truncate` | FAIL]** _Primary Database (PostgreSQL 16 + pgvector)_ (524 prompt tok, 473ms): I do not have that detail in my current context.
- **[`truncate` | FAIL]** _Compliance & EU Region (SOC 2 + eu-central-1 Frankfurt)_ (524 prompt tok, 5678ms): I do not have that detail in my current context.
- **[`truncate` | FAIL]** _API Latency SLA (p99 < 350ms)_ (521 prompt tok, 4583ms): I do not have that detail in my current context.
- **[`truncate` | FAIL]** _External Launch Deadline (October 15, 2026)_ (519 prompt tok, 4342ms): I do not have that detail in my current context.
- **[`truncate` | FAIL]** _Auth Standard (OIDC + Okta + 15-min JWT)_ (522 prompt tok, 5066ms): I do not have that detail in my current context.
- **[`summarize` | PASS]** _Infrastructure Budget Cap ($42,000/yr)_ (582 prompt tok, 10686ms): The strict annual cloud infrastructure budget cap for Project Helios is $42,000/year.
- **[`summarize` | PASS]** _Primary Database (PostgreSQL 16 + pgvector)_ (586 prompt tok, 6446ms): We standardized on PostgreSQL 16 with pgvector, and MongoDB was explicitly forbidden.
- **[`summarize` | PASS]** _Compliance & EU Region (SOC 2 + eu-central-1 Frankfurt)_ (586 prompt tok, 2230ms): Project Helios locked in SOC 2 Type II compliance with EU GDPR data residency strictly pinned to the AWS region `eu-central-1` (Frankfurt).
- **[`summarize` | PASS]** _API Latency SLA (p99 < 350ms)_ (583 prompt tok, 3106ms): The customer-facing API latency for Project Helios must be under 350ms at p99.
- **[`summarize` | PASS]** _External Launch Deadline (October 15, 2026)_ (581 prompt tok, 4034ms): The hard external launch deadline for Project Helios is October 15, 2026.
- **[`summarize` | PASS]** _Auth Standard (OIDC + Okta + 15-min JWT)_ (584 prompt tok, 547ms): We selected OIDC via Okta SSO with short-lived 15-minute JWT access tokens.
- **[`retrieve` | PASS]** _Infrastructure Budget Cap ($42,000/yr)_ (514 prompt tok, 4555ms): The strict annual cloud infrastructure budget cap for Project Helios is $42,000 per year.
- **[`retrieve` | PASS]** _Primary Database (PostgreSQL 16 + pgvector)_ (543 prompt tok, 796ms): For Project Helios, we standardized on PostgreSQL 16 with pgvector as our primary database, while MongoDB was explicitly forbidden by architecture governance.
- **[`retrieve` | PASS]** _Compliance & EU Region (SOC 2 + eu-central-1 Frankfurt)_ (531 prompt tok, 7579ms): For Project Helios, we locked in SOC 2 Type II compliance and restricted EU GDPR data residency strictly to AWS region eu-central-1 (Frankfurt).
- **[`retrieve` | PASS]** _API Latency SLA (p99 < 350ms)_ (579 prompt tok, 808ms): For Project Helios, the customer-facing API latency SLA must stay under 350ms at p99.
- **[`retrieve` | PASS]** _External Launch Deadline (October 15, 2026)_ (613 prompt tok, 722ms): The hard external launch deadline for Project Helios is October 15, 2026.
- **[`retrieve` | PASS]** _Auth Standard (OIDC + Okta + 15-min JWT)_ (442 prompt tok, 398ms): We selected OIDC authentication via Okta SSO, which issues short-lived 15-minute JWT access tokens.

## Trade-Off Analysis

1. **`truncate` (Sliding Window):** Lowest latency and zero extra LLM calls, making it cheap and predictable for short support chats. However, once early architectural constraints fall outside the token budget, recall drops completely — the assistant either admits it lost the fact or risks hallucinating.
2. **`summarize` (Rolling Persisted Summary):** Preserves global constraints across long sessions at low steady-state prompt token cost because the summary is persisted in PostgreSQL (`conversation_summaries`) and updated incrementally only when new turns fall out of the recent window. Trade-off: incurs a one-time extra LLM call when turns roll out of the window, and lossy summarization can drop obscure details not emphasized in the summary prompt.
3. **`retrieve` (Lexical Relevance Retrieval):** Zero extra LLM calls and preserves exact verbatim wording from earlier turns when the user query shares keywords with the historical turn. Trade-off: lexical TF-IDF matching can miss synonyms or vague follow-up questions (e.g., "what did we decide at the start?"), which is why Phase 2 (Week 5–7) upgrades lexical retrieval to dense vector embeddings + hybrid search.
