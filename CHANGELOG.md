# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html); while it is below 1.0, a minor version can break the API.

## [0.2.0] - 2026-12-20

### Added

- Reviewer accounts with roles (`reviewer`, `admin`) and random API tokens stored as SHA-256 hashes: `clerk reviewers add|list|rotate|disable`, `GET /reviewers`, `POST /reviewers`, `POST /reviewers/:name/disable` and `GET /reviewers/me`.
- Separation of duties: a run submitted with a reviewer's token records that reviewer as its requester, who cannot approve it.
- `payment.admin_threshold`: payments above ten times the approval threshold need an admin to approve.
- Signed webhooks (`CLERK_WEBHOOK_URL`, `CLERK_WEBHOOK_SECRET`) for `run.awaiting_approval` and `run.decided`, sent from a transactional outbox with HMAC-SHA256 signatures and exponential backoff.
- Approval expiry: held calls are rejected as `system:expiry` after `CLERK_APPROVAL_TTL_HOURS` (default 72), by `clerk serve` once a minute or by `clerk expire`.
- Per-turn checkpoints and a `tool_executions` ledger keyed by run and `tool_use` id, so a resumed run replays recorded tool results instead of running a call (a payment, say) twice.
- `clerk retry` and `POST /runs/:id/retry` continue runs that failed as `interrupted` or `model_unavailable` from their checkpoint.
- Batches: `POST /batches` (JSON or multipart, up to 100 documents, idempotent), `GET /batches/:id` with a summary, `GET /runs?batch=`, and `clerk batch <file|dir>... [--concurrency n]`.
- `CLERK_MAX_CONCURRENT_RUNS` (default 4) limits how many runs the API executes at once; `GET /healthz` reports queued runs.
- Credit notes and part-paid invoices: `extract_invoice_fields` records the document kind and any amount already paid, and the new `payment.not_credit_note` rule denies paying a credit note.
- `payment.currency_matches_vendor` holds payments in a currency other than the vendor's usual one; the scripted reader infers the jurisdiction from the tax id.
- Nine new samples and eval cases (23 in total, 8 in Arabic), including credit notes, a retainer, a currency change, a suspended vendor, a double charge and a phishing report, plus an Arabic refunds help article.
- Per-tool precision and recall in the eval report and in `npm run eval -- --json`.
- Run filters by document type and day: `GET /runs?type=&from=&to=`, `clerk runs --type --from --to`, and a filter form on the dashboard.
- Dashboard sign-in with a reviewer token, and approve and reject forms that follow the API's rules.
- OpenTelemetry export: `GET /runs/:id/otel`, `clerk trace <id> --otel`, and `CLERK_OTLP_ENDPOINT` / `CLERK_OTLP_HEADERS` to POST each finished run's trace as OTLP/JSON with GenAI semantic convention attributes.

### Changed

- **Breaking:** approving and rejecting need a reviewer token (`Authorization: Bearer` on the API, `CLERK_REVIEWER_TOKEN` for the CLI). The `reviewer` body field and the CLI's `--reviewer` flag are gone; the authenticated reviewer is recorded instead.
- **Breaking:** `extract_invoice_fields` requires `document_kind` and `amount_paid`, and `payment.amount_matches_invoice` compares the payment with the balance due rather than the total.
- Model errors that remain after the SDK's retries (429, 5xx, overloaded, connection) fail the run as `model_unavailable` with its checkpoint kept, instead of `model_error`.
- Runs left `running` by a crash keep their checkpoint and can be retried.
- Scripted `tool_use` ids are unique across processes, so a run resumed elsewhere cannot reuse an id.
- The database gains migrations for the execution ledger, reviewers, requesters, the webhook outbox, `paused_at`, batches and invoice kinds; they run automatically on start.

## [0.1.0] - 2026-12-20

First release: an agent loop over the Messages API with ten tools, a policy gate that allows, denies or holds tool calls for approval, a scripted model for keyless runs, a SQLite store with redacted traces, a Fastify API and dashboard, a CLI and 14 labelled eval cases.

[0.2.0]: https://github.com/chaudhryfarukh/clerk/compare/5180d4fe2ee6a396db9be21e4e3a64b7e4e73c9b...v0.2.0
[0.1.0]: https://github.com/chaudhryfarukh/clerk/tree/5180d4fe2ee6a396db9be21e4e3a64b7e4e73c9b
