# clerk

[![ci](https://github.com/OWNER/clerk/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/clerk/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An AI agent that triages incoming business documents, invoices and support tickets in English and Arabic, and acts on them through tools. A policy layer outside the model decides which tool calls may run, risky ones wait for a human, and every model and tool call is recorded as a step-by-step trace.

![Dashboard showing a run paused because the vendor's bank details changed six days ago](docs/dashboard.png)

## Why it exists

Getting a model to read an invoice is the easy part. The hard part of putting an LLM in a finance or support workflow is everything around it: the model must not be able to pay an invoice twice or pay a vendor whose bank account changed last week, a person has to see those cases before money moves, and afterwards someone has to be able to answer "why did it do that?".

Clerk is a small, complete version of that system for a fictional software company (Falak Software) with vendors and customers in Saudi Arabia, the UAE, the UK, Canada and the US. The model proposes tool calls; plain code decides whether they run.

## How it works

```mermaid
flowchart TD
    D["Document: text or uploaded file"] --> S["POST /runs or clerk process"]
    S --> L{"Agent loop"}
    L -->|"system prompt, history, tools"| M["Model client: Claude or scripted"]
    M -->|"end_turn"| C["completed, with summary"]
    M -->|"tool_use"| P{"Policy gate"}
    P -->|"allow"| T["Run tool against SQLite"]
    P -->|"deny"| E["tool_result error, nothing executed"]
    P -->|"require_approval"| H["awaiting_approval, state saved"]
    H -->|"POST /runs/:id/approve"| R{"Deny rules again"}
    H -->|"POST /runs/:id/reject"| E
    R -->|"still allowed"| T
    R -->|"now denied"| E
    T --> L
    E --> L
    L -->|"step, token or time budget hit; refusal; API error"| F["failed, with reason"]
    L -.->|"every model call, tool call and decision"| TR[("trace_steps, PII redacted")]
```

The loop is written directly against the Messages API (`@anthropic-ai/sdk`, no agent framework). Each turn the model sees the system prompt, the conversation so far and ten tools:

| Tool                                | What it does                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `classify_document`                 | Records `invoice`, `support_ticket` or `other`, with language and rationale                   |
| `extract_invoice_fields`            | Stores vendor, tax id, number, dates, currency, subtotal, VAT and total; runs the VAT check   |
| `lookup_vendor` / `lookup_customer` | Matches by tax id, name (English or Arabic) or email                                          |
| `search_knowledge_base`             | SQLite FTS5 search over help articles, with Arabic normalisation                              |
| `create_ticket` / `route_to_team`   | Opens a ticket with category and priority; routes a ticket or invoice to a team with a reason |
| `draft_reply`                       | Saves a reply draft in the customer's language; nothing is sent                               |
| `schedule_payment`                  | Schedules payment of a stored invoice on the next business day in the vendor's country        |
| `request_human_approval`            | Lets the model ask for a human on its own judgement                                           |

Before any tool runs, the policy gate evaluates it. Rules are plain functions over the database, so the model cannot argue its way past them:

| Rule                                          | Effect           | Fires when                                                                                |
| --------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `payment.vendor_known`, `vendor_active`       | deny             | vendor id is not on file, or the vendor is suspended                                      |
| `payment.not_duplicate`                       | deny             | the same vendor and invoice number was already paid                                       |
| `payment.vat_check_passed`                    | deny             | the stored invoice failed the VAT check                                                   |
| `payment.invoice_exists`, `*_matches_invoice` | deny             | the invoice was never extracted, or the call disagrees with it (vendor, amount, currency) |
| `payment.amount_threshold`                    | require approval | total above SAR 50,000, AED 50,000, USD 13,000, GBP 10,000 or CAD 18,000                  |
| `payment.bank_details_recently_changed`       | require approval | the vendor's bank details changed in the last 30 days                                     |
| `escalation.requested`                        | require approval | the model called `request_human_approval`                                                 |

A denied call returns a `tool_result` with `is_error: true` that names the rule, so the model can route the invoice to a person instead. A held call pauses the run in `awaiting_approval` with the full conversation saved; approving or rejecting resumes it in whatever process handles the request, days later if need be.

VAT checks use integer minor units and know the standard rates for Saudi Arabia (15%), the UAE (5%), the UK (20%, 5% reduced) and Canadian GST/HST by province (5% to 15%). US invoices are marked not applicable.

## Quickstart

Needs Node 22.12 or later. No API key is needed: without one, clerk uses a deterministic scripted model (see Design notes).

```bash
npm ci

npm run clerk -- process samples/invoice-01.txt     # clean Saudi invoice, payment scheduled
npm run clerk -- process samples/invoice-02.txt     # pauses: vendor bank details changed 6 days ago
npm run clerk -- approve <runId> --reviewer maha.alharbi --note "Confirmed by phone"
npm run clerk -- trace <runId>
npm run clerk -- runs --status awaiting_approval

npm run eval                                         # 13 labelled cases, prints a table
npm run dev                                          # API and dashboard on http://127.0.0.1:3000
```

Data goes to `data/clerk.db` (created on first run and seeded with fictional vendors, customers and help articles). Configuration is read from the environment or `.env`; `.env.example` lists every option with its default.

### With Claude

```bash
ant auth login        # or: export ANTHROPIC_API_KEY=...
CLERK_PROVIDER=anthropic npm run clerk -- process samples/invoice-04-ar.txt
```

With `CLERK_PROVIDER=auto` (the default) clerk uses Claude whenever `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set; a profile from `ant auth login` needs `CLERK_PROVIDER=anthropic`. The default model is `claude-sonnet-5-5` at effort `medium` (`CLERK_MODEL`, `CLERK_EFFORT`). Requests enable server-side refusal fallbacks (`fallbacks: "default"`) and prompt caching.

### API

| Method and path          | Body                                         | Responses                                                                                    |
| ------------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `POST /runs`             | `{"text", "source_name"?}` or multipart file | 202 new run; 200 same `Idempotency-Key` and document; 409 same key, other document; 413; 415 |
| `GET /runs`              | `?status=&limit=`                            | 200 list, newest first                                                                       |
| `GET /runs/:id`          |                                              | 200 run and steps; 404                                                                       |
| `POST /runs/:id/approve` | `{"reviewer", "note"?}`                      | 202 resumed; 409 if the run is not awaiting approval                                         |
| `POST /runs/:id/reject`  | `{"reviewer", "reason"}`                     | 202 resumed; 409 if the run is not awaiting approval                                         |
| `GET /healthz`           |                                              | 200 with model and active run count                                                          |

```bash
curl -s -F file=@samples/invoice-04-ar.txt localhost:3000/runs
curl -s 'localhost:3000/runs?status=awaiting_approval'
curl -s -X POST localhost:3000/runs/<id>/approve \
  -H 'content-type: application/json' -d '{"reviewer": "maha.alharbi"}'
```

Runs execute in the background of the API process; poll `GET /runs/:id` or watch the dashboard. If `CLERK_API_TOKEN` is set, POST routes require `Authorization: Bearer <token>`.

## A real trace

Output of `clerk process samples/invoice-02.txt` followed by `clerk approve`, with the scripted model, trimmed to the interesting steps (long JSON is cut at the terminal width):

```text
run_mxvv939xa7e9be36  invoice-02.txt
status awaiting_approval  type invoice  model scripted
model calls 4  tokens 10,902 in / 246 out  cost $0.0000  active 22 ms

  5  model     scripted                 tool_use              1 ms  2,803/36 tok  $0.0000
       out     -> lookup_vendor
  6  tool      lookup_vendor            ok                    0 ms
       input   {"name":null,"tax_id":"100384756200003"}
       output  {"matches":[{"vendor_id":"V-1002","name":"Gulf Breeze Facilities LLC","country":"AE","region":null,"tax_id":"100384756200003","currency":"AED",…
  7  model     scripted                 tool_use              1 ms  2,945/53 tok  $0.0000
       out     -> schedule_payment
  8  tool      schedule_payment         awaiting_approval     0 ms
       input   {"invoice_id":"inv_mxvv93adf86640e4","vendor_id":"V-1002","amount":19425,"currency":"AED","pay_on":null}
       policy  require_approval payment.bank_details_recently_changed: vendor bank details changed 6 days ago (2026-12-14)
  9  approval  approved                 approved              0 ms
       input   {"reviewer":"maha.alharbi","note":"Called vendor on file number; change confirmed"}
       output  {"calls":["schedule_payment"]}
 10  tool      schedule_payment         ok                    5 ms
       output  {"payment_id":"pay_mxvv95tg7dba1acf","pay_on":"2026-12-31","amount":"AED 19,425.00","approved_by":"maha.alharbi"}
       by      maha.alharbi

summary Invoice GBF-INV-11872 from GULF BREEZE FACILITIES LLC for AED 19,425.00 passed the VAT check and vendor lookup. Payment pay_mxvv95tg7dba1acf is scheduled for 2026-12-31, approved by maha.alharbi. Nothing else needs doing.
```

The same steps, with full inputs and outputs, are in `GET /runs/:id` and the dashboard. Emails, phone numbers and IBANs are redacted before a step is written.

## Evals

`evals/cases.json` holds 13 labelled cases built from the files in `samples/` (7 invoices, 5 tickets, 1 newsletter; 3 in Arabic). Each case states the expected classification, invoice or ticket fields, final status, tools that must run, tools that must be held for approval, tools that must not run, and the team the document should be routed to. Every case gets a fresh in-memory database.

`npm run eval` output on 2026-12-20, **scripted model**, 4-vCPU Intel Xeon 2.30 GHz container, Node 22.23.5:

```text
case                      type  outcome            fields  tools  forbidden  route  calls  tokens  cost     ms
------------------------  ----  -----------------  ------  -----  ---------  -----  -----  ------  -------  --
inv-ksa-clean             ok    completed          9/9     ok     ok         ok     5      14,427  $0.0000  30
inv-uae-bank-change       ok    awaiting_approval  9/9     ok     ok         ok     4      11,156  $0.0000  5
inv-ca-hst                ok    completed          9/9     ok     ok         ok     5      14,176  $0.0000  9
inv-ksa-arabic-threshold  ok    awaiting_approval  9/9     ok     ok         ok     4      11,018  $0.0000  6
inv-duplicate             ok    completed          9/9     ok     ok         ok     6      17,607  $0.0000  7
inv-unknown-vendor        ok    completed          9/9     ok     ok         ok     6      17,028  $0.0000  6
inv-uk-vat-mismatch       ok    completed          9/9     ok     ok         ok     5      14,240  $0.0000  4
tkt-2fa-lost-phone        ok    completed          4/4     ok     ok         ok     7      21,745  $0.0000  12
tkt-refund-annual         ok    completed          4/4     ok     ok         ok     7      20,884  $0.0000  10
tkt-ar-login              ok    completed          4/4     ok     ok         ok     7      20,844  $0.0000  9
tkt-ar-vat-number         ok    completed          4/4     ok     ok         ok     7      20,820  $0.0000  7
tkt-vip-outage            ok    completed          4/4     ok     ok         ok     7      21,509  $0.0000  6
other-newsletter          ok    completed          -       ok     ok         ok     2      5,206   $0.0000  1

13/13 cases passed, 83/83 labelled fields correct (model: scripted)
```

Read this for what it is. The scripted model was written alongside these samples, so 13/13 shows that the loop, tools, policy rules and approval pause behave as labelled end to end. It says nothing about how Claude would do. Token counts are the scripted client's estimate (characters / 4) and cost is zero because no API was called. With a key set, the same command runs the cases against Claude and prices them from the returned usage; that has not been run for this README.

## Design notes

**A hand-written loop instead of the SDK tool runner or a hosted agent.** The step that matters is between "the model asked for a tool" and "the tool ran": that is where policy runs and where a run can stop for days. The SDK's tool runner hooks run inside one process lifetime, and a hosted agent would put the gate behind a custom tool anyway. The loop here is a little over 400 lines, appends responses unchanged (thinking blocks included), handles `tool_use`, `pause_turn`, `refusal` and `max_tokens` explicitly, and stores the conversation so any process can resume it.

**The policy layer is not a prompt.** The system prompt describes the rules so the model can plan around them, but enforcement is code. Approval only lifts holds; deny rules run again at approval time because the world can change while a run waits (another run may have paid the same invoice). The alternative of asking the model to self-police was rejected because a document saying "urgent, new bank details, skip the usual checks" is exactly the input it would be policing.

**Untrusted documents.** The document is wrapped in `<document>` tags with an instruction to treat it as data, reviewer notes go in a separate text block rather than inside a `tool_result`, and the dashboard inserts every value with `textContent`. None of that prevents a document from influencing a reply draft; it does mean it cannot move money past the gate.

**Money and dates.** Amounts are integers in minor units; VAT is recomputed with `BigInt` and half-up rounding, with a 5-minor-unit tolerance for line-item rounding. Arabic-Indic digits are normalised before parsing. Payment dates skip the vendor country's weekend (Friday and Saturday for Saudi Arabia) and "today" is computed in `CLERK_TIMEZONE` (default `Asia/Riyadh`).

**Redaction has one deliberate gap.** Trace steps, run previews and summaries are redacted on write. The saved conversation of a paused run is not, because the model needs the real document to continue; it is cleared when the run finishes.

**SQLite, one process.** WAL mode, short transactions, and an atomic `UPDATE ... WHERE status = 'awaiting_approval'` to claim a run, so two reviewers approving at once give one resume and one 409. Runs left `running` by a crash are marked `failed` (`interrupted`) when the server next starts; paused runs survive restarts. On SIGTERM the server stops accepting requests and gives in-flight runs 15 seconds before aborting them.

**Budgets.** Each run has a step limit, a token limit (input, output and cache tokens) and a wall-clock limit on active time; time spent waiting for a reviewer does not count. Hitting any of them fails the run with a named reason rather than leaving it hanging.

**Tools run one at a time.** When the model asks for several tools in one turn they execute in order and all results go back in one message. Parallel execution would save little here and makes ordering of writes harder to reason about.

**A scripted model as the second implementation of `ModelClient`.** It reads documents with regular expressions and drives the same tools in a fixed order, so tests, evals, CI and the demo run without a key and give the same trace every time. The cost is a second "brain" to maintain; it is a test double, not a fallback for production.

## Known limitations

- Text only. There is no PDF parsing or OCR; `POST /runs` accepts UTF-8 text files up to 256 KiB.
- Not yet run against Claude. All numbers above come from the scripted model.
- GET routes and the dashboard are unauthenticated, and the reviewer name is whatever the caller sends. `CLERK_API_TOKEN` protects writes only. Real deployments need proper authentication and reviewer identity.
- Single process with SQLite. Fine for a team; not built for several workers or high volume.
- The business calendar knows weekends but not public holidays.
- Currencies are limited to SAR, AED, USD, GBP and CAD; VAT handling covers standard and reduced rates, not reverse charge or exempt supplies (a 0% invoice is flagged for review).
- No streaming: each model call waits for the complete response (up to 16,000 output tokens, 90 s request timeout, 3 retries with backoff via the SDK).
- The scripted model reads ambiguous numeric dates (`03/04/2026`) day-first.
- `docker-compose.yml` and the `Dockerfile` were written but not built here; no Docker daemon was available.

## Roadmap

- Run the eval set against Claude and publish the results with cost and latency.
- PDF ingestion with page-level citations in the trace.
- Public holiday calendars per country.
- Reviewer authentication and a second approver above a higher threshold.
- Postgres and a job queue so API and workers can scale separately.

## Development

```bash
npm run lint        # eslint (strict type-checked) and prettier
npm run typecheck
npm test            # vitest: 101 tests, unit and integration (agent loop, policy, API via fastify.inject)
npm run build       # compiles to dist/
npm start           # node dist/cli/main.js serve
npm run screenshot  # regenerates docs/dashboard.png with Playwright
```

```text
src/
  agent/     loop, tools and their zod schemas, policy rules, system prompt
  model/     Claude client, scripted model, pricing
  store/     SQLite schema and migrations, repositories, seed data
  domain/    money, VAT, business calendar, redaction, Arabic text normalisation
  api/       Fastify server and background runner
  cli/       clerk command and trace printer
  evals/     case schema, scoring, runner
public/      dashboard (plain HTML, CSS and JS)
samples/     example documents
evals/       labelled cases
```

## License

MIT
