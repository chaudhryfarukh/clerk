import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

// Append-only. Each entry runs once, in order, tracked by PRAGMA user_version.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE vendors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '',
    country TEXT NOT NULL,
    region TEXT,
    tax_id TEXT,
    currency TEXT NOT NULL,
    iban TEXT,
    bank_account TEXT,
    bank_details_changed_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
    payment_terms_days INTEGER NOT NULL DEFAULT 30
  );

  CREATE TABLE customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    phone TEXT,
    company TEXT NOT NULL,
    country TEXT NOT NULL,
    plan TEXT NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN ('standard', 'vip')),
    language TEXT NOT NULL
  );

  CREATE TABLE kb_articles (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    language TEXT NOT NULL,
    team TEXT NOT NULL
  );

  CREATE VIRTUAL TABLE kb_index USING fts5(
    id UNINDEXED,
    content,
    tokenize = 'porter unicode61 remove_diacritics 2'
  );

  CREATE TABLE invoices (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    vendor_name TEXT NOT NULL,
    vendor_tax_id TEXT,
    invoice_number TEXT NOT NULL,
    issue_date TEXT NOT NULL,
    due_date TEXT,
    currency TEXT NOT NULL,
    jurisdiction TEXT NOT NULL,
    subtotal_minor INTEGER NOT NULL,
    vat_rate REAL NOT NULL,
    vat_minor INTEGER NOT NULL,
    total_minor INTEGER NOT NULL,
    vat_ok INTEGER NOT NULL,
    vat_issues TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX invoices_by_number ON invoices (invoice_number);

  CREATE TABLE payments (
    id TEXT PRIMARY KEY,
    invoice_id TEXT REFERENCES invoices (id),
    vendor_id TEXT NOT NULL REFERENCES vendors (id),
    invoice_number TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    currency TEXT NOT NULL,
    pay_on TEXT NOT NULL,
    run_id TEXT,
    approved_by TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (vendor_id, invoice_number)
  );

  CREATE TABLE tickets (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    customer_id TEXT REFERENCES customers (id),
    subject TEXT NOT NULL,
    summary TEXT NOT NULL,
    category TEXT NOT NULL,
    priority TEXT NOT NULL,
    language TEXT NOT NULL,
    team TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE routings (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT,
    team TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets (id),
    language TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL
      CHECK (status IN ('running', 'awaiting_approval', 'completed', 'failed')),
    source_name TEXT,
    document_sha256 TEXT NOT NULL,
    document_preview TEXT NOT NULL,
    idempotency_key TEXT UNIQUE,
    model TEXT NOT NULL,
    stand_in_for TEXT,
    document_type TEXT,
    summary TEXT,
    failure_reason TEXT,
    failure_detail TEXT,
    model_calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    active_ms INTEGER NOT NULL DEFAULT 0,
    state TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX runs_by_created ON runs (created_at DESC);

  CREATE TABLE trace_steps (
    id INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (id),
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('model', 'tool', 'approval')),
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    input TEXT NOT NULL,
    output TEXT NOT NULL,
    policy TEXT,
    latency_ms REAL NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost_usd REAL,
    started_at TEXT NOT NULL,
    UNIQUE (run_id, seq)
  );
  `,
  `
  -- What each tool call returned to the model. A run picked up again after a crash
  -- answers a repeated call from here instead of executing it a second time.
  CREATE TABLE tool_executions (
    run_id TEXT NOT NULL REFERENCES runs (id),
    tool_use_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    content TEXT NOT NULL,
    is_error INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, tool_use_id)
  );
  `,
  `
  CREATE TABLE reviewers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role TEXT NOT NULL CHECK (role IN ('reviewer', 'admin')),
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    disabled_at TEXT
  );
  `,
  `
  ALTER TABLE runs ADD COLUMN requested_by TEXT REFERENCES reviewers (id);
  `,
  `
  -- An outbox: events are written in the same transaction as the change they describe
  -- and delivered afterwards, so a crash cannot lose one or announce one that never happened.
  CREATE TABLE webhook_deliveries (
    id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    run_id TEXT REFERENCES runs (id),
    payload TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE INDEX webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);
  `,
  `
  ALTER TABLE runs ADD COLUMN paused_at TEXT;
  UPDATE runs SET paused_at = updated_at WHERE status = 'awaiting_approval';
  `,
  `
  CREATE TABLE batches (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT UNIQUE,
    documents_sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    requested_by TEXT REFERENCES reviewers (id),
    created_at TEXT NOT NULL
  );
  ALTER TABLE runs ADD COLUMN batch_id TEXT REFERENCES batches (id);
  CREATE INDEX runs_batch ON runs (batch_id);
  `,
  `
  ALTER TABLE invoices ADD COLUMN kind TEXT NOT NULL DEFAULT 'invoice'
    CHECK (kind IN ('invoice', 'credit_note'));
  ALTER TABLE invoices ADD COLUMN amount_paid_minor INTEGER NOT NULL DEFAULT 0;
  `,
];

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.pragma("synchronous = NORMAL");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let version = current; version < MIGRATIONS.length; version++) {
    const sql = MIGRATIONS[version];
    if (sql === undefined) break;
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
}
