-- Week 04: Portfolio Project 1 — EngOps AI Assistant Schema

CREATE TABLE IF NOT EXISTS issues (
  issue_key VARCHAR(32) PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL,
  severity VARCHAR(8) NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
  status VARCHAR(32) NOT NULL CHECK (status IN ('open', 'investigating', 'mitigated', 'resolved')),
  service VARCHAR(64) NOT NULL,
  owner_team VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY,
  user_id VARCHAR(128) NOT NULL,
  title VARCHAR(255) NOT NULL,
  prompt_version VARCHAR(32) NOT NULL DEFAULT 'v1.1.0',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role VARCHAR(32) NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  tool_calls_json JSONB,
  structured_output_json JSONB,
  status VARCHAR(32) NOT NULL DEFAULT 'completed'
    CHECK (status IN ('completed', 'partial', 'failed')),
  model VARCHAR(64),
  prompt_version VARCHAR(32),
  prompt_hash VARCHAR(64),
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  latency_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages (conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS pending_actions (
  id UUID PRIMARY KEY,
  conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
  message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  user_id VARCHAR(128) NOT NULL,
  tool_name VARCHAR(64) NOT NULL,
  payload_json JSONB NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending_confirmation'
    CHECK (status IN ('pending_confirmation', 'approved', 'rejected')),
  decision_reason TEXT,
  result_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pending_actions_user_created
  ON pending_actions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS draft_updates (
  id UUID PRIMARY KEY,
  issue_key VARCHAR(32) NOT NULL REFERENCES issues(issue_key) ON DELETE RESTRICT,
  pending_action_id UUID UNIQUE REFERENCES pending_actions(id) ON DELETE SET NULL,
  user_id VARCHAR(128) NOT NULL,
  headline VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  severity VARCHAR(8) NOT NULL CHECK (severity IN ('P0', 'P1', 'P2', 'P3')),
  status VARCHAR(32) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ready')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_draft_updates_user_created
  ON draft_updates (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS message_feedback (
  id UUID PRIMARY KEY,
  message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id VARCHAR(128) NOT NULL,
  rating VARCHAR(32) NOT NULL CHECK (rating IN ('helpful', 'not_helpful')),
  comment TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_id, user_id)
);

CREATE TABLE IF NOT EXISTS usage_logs (
  id UUID PRIMARY KEY,
  request_id VARCHAR(128) NOT NULL,
  user_id VARCHAR(128) NOT NULL,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  workflow_type VARCHAR(32) NOT NULL CHECK (workflow_type IN ('chat', 'triage')),
  model VARCHAR(64) NOT NULL,
  prompt_name VARCHAR(64) NOT NULL,
  prompt_version VARCHAR(32) NOT NULL,
  prompt_hash VARCHAR(64) NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  latency_ms INTEGER NOT NULL,
  status VARCHAR(32) NOT NULL CHECK (status IN ('completed', 'cancelled', 'failed')),
  error_code VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_usage_logs_user_created
  ON usage_logs (user_id, created_at DESC);

-- Deterministic seed engineering issues (idempotent via ON CONFLICT DO NOTHING)
INSERT INTO issues (issue_key, title, description, severity, status, service, owner_team)
VALUES
  (
    'ENG-101',
    'Checkout webhook retries causing duplicate invoice emails',
    'Stripe invoice.paid webhooks are timing out at 8s during peak traffic because PDF generation runs synchronously inside the webhook handler. Retries trigger duplicate customer emails because webhook_event_id lacks a unique index.',
    'P1',
    'investigating',
    'billing-service',
    'payments-platform'
  ),
  (
    'ENG-102',
    'EU-West read replica lag exceeds 45 seconds after nightly ETL',
    'The analytics ETL job executes unbatched bulk upserts at 02:00 UTC, saturating WAL replication to eu-west-1 read replicas and causing stale order status reads for 18% of EU users.',
    'P1',
    'open',
    'orders-db',
    'data-infra'
  ),
  (
    'ENG-103',
    'OAuth refresh token rotation fails on concurrent mobile requests',
    'iOS clients firing 3 parallel API calls immediately after token expiry trigger race conditions in refresh token rotation, revoking valid sessions and forcing users back to login.',
    'P2',
    'investigating',
    'auth-gateway',
    'identity'
  ),
  (
    'ENG-104',
    'Memory leak in streaming SSE proxy under abrupt client disconnects',
    'Node.js heap usage grows by ~150MB/hour when mobile browsers drop connections mid-stream because AbortController listeners remain attached to upstream fetch handles.',
    'P0',
    'mitigated',
    'edge-proxy',
    'core-platform'
  ),
  (
    'ENG-105',
    'Migrate search indexer from Node 20 to Node 22 LTS',
    'Routine runtime upgrade for search-indexer containers before Node 20 EOL. Requires verifying native fetch keep-alive settings and updating Dockerfile base image.',
    'P3',
    'open',
    'search-indexer',
    'search'
  ),
  (
    'ENG-106',
    'Rate limiter bypass via missing X-Forwarded-For trust boundary',
    'Security audit found that spoofed X-Forwarded-For headers from untrusted clients can reset per-IP rate-limit buckets on public password-reset endpoints.',
    'P0',
    'open',
    'api-gateway',
    'security-eng'
  )
ON CONFLICT (issue_key) DO NOTHING;
