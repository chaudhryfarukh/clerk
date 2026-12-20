# clerk

[![ci](https://github.com/chaudhryfarukh/clerk/actions/workflows/ci.yml/badge.svg)](https://github.com/chaudhryfarukh/clerk/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An AI agent that triages incoming business documents, invoices and support tickets in English and Arabic, and acts on them through tools. A policy layer outside the model decides which tool calls may run, risky ones wait for a human, and every model and tool call is recorded as a step-by-step trace.

![Dashboard showing a run paused because the vendor's bank details changed six days ago, with the approve and reject form for a signed-in reviewer](docs/dashboard.png)

## Why it exists

Getting a model to read an invoice is the easy part. The hard part of putting an LLM in a finance or support workflow is everything around it: the model must not be able to pay an invoice twice or pay a vendor whose bank account changed last week, a person has to see those cases before money moves, and afterwards someone has to be able to answer "why did it do that?".

Clerk is a small, complete version of that system for a fictional software company, Mirqab Software, with offices, vendors and customers in Riyadh, Dubai, London and Toronto. The model proposes tool calls; plain code decides whether they run.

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
    H -.->|"outbox"| WH["Webhook, HMAC-signed, retried"]
    H -->|"POST /runs/:id/approve"| R{"Deny rules again"}
    H -->|"POST /runs/:id/reject"| E
    H -->|"no decision within CLERK_APPROVAL_TTL_HOURS"| E
    R -->|"still allowed"| T
    R -->|"now denied"| E
    T --> L
    E --> L
    L -->|"step, token or time budget hit; refusal; API error"| F["failed, with reason"]
    L -.->|"every model call, tool call and decision"| TR[("trace_steps, PII redacted")]
    TR -.->|"run finished, optional"| OT["OTLP/JSON to an OpenTelemetry collector"]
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

| Rule                                               | Effect           | Fires when                                                                                        |
| -------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| `payment.vendor_known`, `vendor_active`            | deny             | vendor id is not on file, or the vendor is suspended                                              |
| `payment.not_duplicate`                            | deny             | the same vendor and invoice number was already paid                                               |
| `payment.vat_check_passed`                         | deny             | the stored invoice failed the VAT check                                                           |
| `payment.invoice_exists`, `vendor_matches_invoice` | deny             | the invoice was never extracted, or its tax id belongs to another vendor                          |
| `payment.amount_matches_invoice`                   | deny             | the amount or currency is not the balance due: the total less any deposit or advance already paid |
| `payment.not_credit_note`                          | deny             | the document is a credit note, which reduces what is owed and is never paid out                   |
| `payment.amount_threshold`                         | require approval | total above SAR 50,000, AED 50,000, USD 13,000, GBP 10,000 or CAD 18,000                          |
| `payment.admin_threshold`                          | admin approval   | total above ten times the threshold (SAR 500,000 and so on); a reviewer can only reject           |
| `payment.currency_matches_vendor`                  | require approval | the payment is in a currency other than the one the vendor master pays the vendor in              |
| `payment.bank_details_recently_changed`            | require approval | the vendor's bank details changed in the last 30 days                                             |
| `escalation.requested`                             | require approval | the model called `request_human_approval`                                                         |

A denied call returns a `tool_result` with `is_error: true` that names the rule, so the model can route the invoice to a person instead. A held call pauses the run in `awaiting_approval` with the full conversation saved; approving or rejecting resumes it in whatever process handles the request, days later if need be.

VAT checks use integer minor units and know the standard rates for Saudi Arabia (15%), the UAE (5%), the UK (20%, 5% reduced) and Canadian GST/HST by province (5% to 15%). US invoices are marked not applicable.

## Quickstart

Needs Node 22.12 or later. No API key is needed: without one, clerk uses a deterministic scripted model (see Design notes).

```bash
npm ci

npm run clerk -- process samples/invoice-01.txt     # clean Saudi invoice, payment scheduled
npm run clerk -- process samples/invoice-02.txt     # pauses: vendor bank details changed 6 days ago

# Decisions need a reviewer token; it is printed once, on stdout.
export CLERK_REVIEWER_TOKEN=$(npm run -s clerk -- reviewers add maha.alharbi)
npm run clerk -- approve <runId> --note "Confirmed by phone"
npm run clerk -- trace <runId>
npm run clerk -- runs --status awaiting_approval
npm run clerk -- retry <runId>                       # continue a run that failed part-way
npm run clerk -- batch samples/ --concurrency 4      # every sample as one batch, with a summary

npm run eval                                         # 23 labelled cases, prints a table
npm run dev                                          # API and dashboard on http://127.0.0.1:3000
```

Data goes to `data/clerk.db`, created on first run and seeded with invented master data: 11 vendors, 10 customers, 12 help articles (4 in Arabic) and six earlier payments imported from an ERP. IBANs and tax numbers have valid check digits but were generated; phone numbers use ranges reserved for fiction where one exists. Configuration is read from the environment or `.env`; `.env.example` lists every option with its default.

### With Claude

```bash
ant auth login        # or: export ANTHROPIC_API_KEY=...
CLERK_PROVIDER=anthropic npm run clerk -- process samples/invoice-04-ar.txt
```

With `CLERK_PROVIDER=auto` (the default) clerk uses Claude whenever `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set; a profile from `ant auth login` needs `CLERK_PROVIDER=anthropic`. The default model is `claude-sonnet-5-5` at effort `medium` (`CLERK_MODEL`, `CLERK_EFFORT`). Requests enable server-side refusal fallbacks (`fallbacks: "default"`) and prompt caching.

### API

| Method and path                 | Body                                                           | Responses                                                                                    |
| ------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `POST /runs`                    | `{"text", "source_name"?}` or multipart file                   | 202 new run; 200 same `Idempotency-Key` and document; 409 same key, other document; 413; 415 |
| `GET /runs`                     | `?status=&type=&from=&to=&batch=&limit=`                       | 200 list, newest first; `from` and `to` are days in `CLERK_TIMEZONE`, both included          |
| `GET /runs/:id`                 |                                                                | 200 run and steps; 404                                                                       |
| `GET /runs/:id/otel`            |                                                                | 200 the run's trace as OTLP/JSON; 404                                                        |
| `POST /batches`                 | `{"documents": [{"text", "source_name"?}]}` or multipart files | 202 one run per document, up to 100; 200 same `Idempotency-Key` and documents; 409           |
| `GET /batches/:id`              |                                                                | 200 batch, summary (counts by status and type, tokens, cost) and runs in submission order    |
| `POST /runs/:id/approve`        | `{"note"?}`, reviewer token                                    | 202 resumed; 401; 409 if the run is not awaiting approval                                    |
| `POST /runs/:id/reject`         | `{"reason"}`, reviewer token                                   | 202 resumed; 401; 409 if the run is not awaiting approval                                    |
| `POST /runs/:id/retry`          |                                                                | 202 continued from its checkpoint; 409 unless the run failed with a retryable reason         |
| `GET /reviewers/me`             | reviewer token                                                 | 200 the reviewer the token belongs to; 401                                                   |
| `GET /reviewers`                | admin token                                                    | 200 list (never tokens); 403 for non-admins                                                  |
| `POST /reviewers`               | `{"name", "role"?}`, admin token                               | 201 with the new token, shown once; 409 if the name is taken                                 |
| `POST /reviewers/:name/disable` | admin token                                                    | 200; the reviewer's token stops working at once                                              |
| `GET /healthz`                  |                                                                | 200 with model, the model a stand-in imitates, and active and queued run counts              |

```bash
curl -s -F file=@samples/invoice-04-ar.txt localhost:3000/runs
curl -s 'localhost:3000/runs?status=awaiting_approval'
curl -s -X POST localhost:3000/runs/<id>/approve -H "authorization: Bearer $CLERK_REVIEWER_TOKEN" \
  -H 'content-type: application/json' -d '{"note": "Confirmed by phone"}'
```

Runs execute in the background of the API process, at most `CLERK_MAX_CONCURRENT_RUNS` (default 4) at a time so a burst of uploads cannot open hundreds of model requests at once; the rest wait in arrival order. Poll `GET /runs/:id` or watch the dashboard. Approve and reject always take a reviewer's token (`Authorization: Bearer clerk_...`) and record that reviewer; a name in the body is rejected. If `CLERK_API_TOKEN` is set, `POST /runs`, `POST /batches` and retries need it or any reviewer's token.

A batch records all of its runs in one transaction, so a bad document refuses the whole request rather than leaving half of it submitted. `clerk batch <file|dir>...` does the same from the command line, reading every file before starting any run, then prints each run as it finishes and a summary with the runs that need a reviewer or a retry; it exits 1 if any run failed.

A run waits for a decision for `CLERK_APPROVAL_TTL_HOURS` (default 72; `0` waits forever). After that `clerk serve` rejects the held calls itself, checking once a minute, with `system:expiry` as the reviewer and a `run.decided` event whose decision is `expired`; the agent then routes the document to a team as it would after any rejection. Without a server, `clerk expire` does the same sweep, for cron. Expiry and a reviewer's decision take the same atomic claim, so a run is decided once.

A run submitted with a reviewer's token records that reviewer as its requester (`clerk process` does the same when `CLERK_REVIEWER_TOKEN` is set), and the requester cannot approve it: the API answers 403, admins included. They can still reject it, which is how a submitter withdraws a mistake. Runs that arrive with the service token or no token have no requester.

### Webhooks

With `CLERK_WEBHOOK_URL` and `CLERK_WEBHOOK_SECRET` set, clerk POSTs an event when a run pauses for approval (`run.awaiting_approval`, with the held calls, the rules that held them, whether an admin is needed and when the run expires) and when it is decided (`run.decided`). Events are written to an outbox table in the same transaction as the change they report, then sent by `clerk serve` every few seconds; CLI commands make one attempt before exiting. Failures on 408, 429, 5xx or the network are retried with exponential backoff (30 s doubling to an hour, with jitter, or longer if `Retry-After` asks), up to 8 attempts; any other 4xx is final. Delivery is at least once, so de-duplicate on `id`.

```http
POST /hooks/clerk
content-type: application/json
x-clerk-event: run.awaiting_approval
x-clerk-delivery: evt_mxw0b7k1c41d0e7a
x-clerk-signature: t=1797757200,v1=5f2c...e81a

{"id":"evt_mxw0b7k1c41d0e7a","type":"run.awaiting_approval","created_at":"...","data":{...}}
```

`v1` is the hex HMAC-SHA256 of `<t>.<raw body>` with the shared secret. A receiver checks it like this, and should also refuse a `t` more than a few minutes old:

```js
const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.headers["x-clerk-signature"]) ?? [];
const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
const valid = v1 && timingSafeEqual(Buffer.from(v1, "hex"), expected);
```

### OpenTelemetry

Every trace is also available as OTLP/JSON, the body an OTLP/HTTP exporter would send, from `GET /runs/:id/otel` or `clerk trace <id> --otel`. With `CLERK_OTLP_ENDPOINT` set (for example `http://localhost:4318/v1/traces` on an OpenTelemetry Collector), clerk POSTs each run's trace there when the run completes or fails; `CLERK_OTLP_HEADERS` adds headers in the `OTEL_EXPORTER_OTLP_HEADERS` format (`x-api-key=...,x-team=ops`). A run that pauses is exported once it is decided and finishes, so the trace includes the approval. An export that fails is logged and dropped; the run is unaffected and the trace stays in SQLite.

A run is one trace: a root `invoke_agent clerk` span and one child per step, `chat <model>` for model calls, `execute_tool <name>` for tool calls and `approval <decision>` for decisions. Attribute names follow the GenAI semantic conventions (`gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.tool.name`, ...) and use `clerk.*` for the rest: policy effect and rules, reviewer, cost, document type. Prompts, tool inputs and outputs are left out because they hold document text. Trace and span ids are derived from the run id, so a run that fails, is retried and then finishes is exported twice under the same trace id, the second time with the extra steps. The scripted model's spans carry `clerk.model.stand_in_for` instead of `gen_ai.provider.name`, so they cannot be mistaken for Anthropic API calls.

## A real trace

Output of `clerk process samples/invoice-02.txt` followed by `clerk approve`, with the scripted model, trimmed to the interesting steps (long JSON is cut at the terminal width). Cost is the scripted model's token estimate priced at `claude-sonnet-5-5` list prices, and model latency shows as a dash because a stand-in's timing says nothing about Claude's. Tool latency is measured.

```text
run_mxw03thw6684d693  invoice-02.txt
status completed  type invoice  model scripted
model calls 5  tokens 15,269 in / 326 out  est. cost $0.0338 at claude-sonnet-5-5 prices  active 34 ms

  4  tool      extract_invoice_fields   ok                  5.3 ms
       input   {"document_kind":"invoice","vendor_name":"CREEKLINE FACILITY SERVICES LLC","vendor_tax_id":"100492673800003","invoice_number":"CFS-INV-11872","…
       output  {"invoice_id":"inv_mxw03tib7175547a","total":"AED 19,425.00","balance_due":"AED 19,425.00","vat_check":{"applicable":true,"ok":true,"expected_v…
  5  model     scripted                 tool_use                 —  3,066/36 tok  $0.0065
       out     -> lookup_vendor
  6  tool      lookup_vendor            ok                  0.7 ms
       input   {"name":null,"tax_id":"100492673800003"}
       output  {"matches":[{"vendor_id":"V-1002","name":"Creekline Facility Services LLC","country":"AE","region":null,"tax_id":"100492673800003","currency":"…
  7  model     scripted                 tool_use                 —  3,209/53 tok  $0.0069
       out     -> schedule_payment
  8  tool      schedule_payment         awaiting_approval  <0.1 ms
       input   {"invoice_id":"inv_mxw03tib7175547a","vendor_id":"V-1002","amount":19425,"currency":"AED","pay_on":null}
       policy  require_approval payment.bank_details_recently_changed: vendor bank details changed 6 days ago (2026-12-14)
  9  approval  approved                 approved           <0.1 ms
       input   {"reviewer":"maha.alharbi","reviewer_id":"rvw_mxw03u8c8670e662","note":"Called Creekline on the number on file; change confirmed"}
       output  {"calls":["schedule_payment"]}
 10  tool      schedule_payment         ok                  6.3 ms
       input   {"invoice_id":"inv_mxw03tib7175547a","vendor_id":"V-1002","amount":19425,"currency":"AED","pay_on":null}
       output  {"payment_id":"pay_mxw03uwz36dc4ac8","pay_on":"2026-12-31","amount":"AED 19,425.00","approved_by":"maha.alharbi"}
       policy  require_approval payment.bank_details_recently_changed: vendor bank details changed 6 days ago (2026-12-14)
       by      maha.alharbi

summary Invoice CFS-INV-11872 from CREEKLINE FACILITY SERVICES LLC for AED 19,425.00 passed the VAT check and vendor lookup. Payment pay_mxw03uwz36dc4ac8 is scheduled for 2026-12-31, approved by maha.alharbi. Nothing else needs doing.
```

The same steps, with full inputs and outputs, are in `GET /runs/:id` and the dashboard. Runs that end `completed` can still have had a call blocked by policy or rejected by a reviewer; the dashboard list and `clerk runs` mark those. Both filter by status, document type and day (`clerk runs --type invoice --from 2026-12-01`). A reviewer who signs in on the dashboard with their token can approve or reject a waiting run there, with a note or reason; the buttons follow the same rules as the API, so a submitter cannot approve their own run and only an admin can approve a payment above the admin threshold. Emails, phone numbers and IBANs are redacted before a step is written.

## Evals

`evals/cases.json` holds 23 labelled cases, one per file in `samples/`: 14 invoices (two of them credit notes, one part-paid by a retainer, one billed in a currency the vendor is not paid in), 7 support tickets and 2 other emails; 8 are in Arabic. Each case states the expected classification, invoice or ticket fields, final status, tools that must run, tools that must be held for approval, tools that must not run, and the team the document should be routed to. Every case gets a fresh in-memory database.

`npm run eval` output on 2026-12-20, **scripted model**, 4-vCPU Intel Xeon 2.30 GHz container, Node 22.23.5:

```text
case                      type  outcome            fields  tools  forbidden  route  calls  tokens  cost     ms
------------------------  ----  -----------------  ------  -----  ---------  -----  -----  ------  -------  --
inv-ksa-clean             ok    completed          11/11   ok     ok         ok     5      15,754  $0.0341  33
inv-uae-bank-change       ok    awaiting_approval  11/11   ok     ok         ok     4      12,180  $0.0264  10
inv-ca-hst                ok    completed          11/11   ok     ok         ok     5      15,361  $0.0333  10
inv-ksa-arabic-threshold  ok    awaiting_approval  11/11   ok     ok         ok     4      11,980  $0.0260  9
inv-duplicate             ok    completed          11/11   ok     ok         ok     6      19,049  $0.0414  11
inv-unknown-vendor        ok    completed          11/11   ok     ok         ok     6      18,245  $0.0397  12
inv-uk-vat-mismatch       ok    completed          11/11   ok     ok         ok     5      15,385  $0.0334  6
inv-uk-legal-threshold    ok    awaiting_approval  11/11   ok     ok         ok     4      12,179  $0.0264  6
inv-credit-note           ok    completed          11/11   ok     ok         ok     4      12,139  $0.0265  5
inv-ar-credit-note        ok    completed          11/11   ok     ok         ok     4      11,878  $0.0261  6
inv-retainer-paid         ok    completed          11/11   ok     ok         ok     5      15,670  $0.0340  8
inv-currency-change       ok    awaiting_approval  11/11   ok     ok         ok     4      12,107  $0.0263  6
inv-ar-suspended-vendor   ok    completed          11/11   ok     ok         ok     5      15,149  $0.0328  7
inv-ar-ksa-clean          ok    completed          11/11   ok     ok         ok     5      15,212  $0.0330  8
tkt-2fa-lost-phone        ok    completed          4/4     ok     ok         ok     7      23,246  $0.0507  22
tkt-refund-annual         ok    completed          4/4     ok     ok         ok     7      23,003  $0.0500  10
tkt-ar-login              ok    completed          4/4     ok     ok         ok     7      22,780  $0.0494  15
tkt-ar-vat-number         ok    completed          4/4     ok     ok         ok     7      22,622  $0.0491  12
tkt-vip-outage            ok    completed          4/4     ok     ok         ok     7      23,121  $0.0501  11
tkt-ar-double-charge      ok    completed          4/4     ok     ok         ok     7      22,508  $0.0489  12
tkt-phishing-report       ok    completed          4/4     ok     ok         ok     7      22,913  $0.0498  11
other-newsletter          ok    completed          -       ok     ok         ok     2      5,560   $0.0120  2
other-ar-auto-reply       ok    completed          -       ok     ok         ok     2      5,443   $0.0116  2

tool                    expected  ran  forbidden  ran anyway  unlabelled  precision  recall
----------------------  --------  ---  ---------  ----------  ----------  ---------  ------
classify_document       23        23   0          0           0           1.00       1.00
create_ticket           7         7    2          0           0           1.00       1.00
draft_reply             7         7    2          0           0           1.00       1.00
extract_invoice_fields  14        14   9          0           0           1.00       1.00
lookup_customer         7         7    0          0           0           1.00       1.00
lookup_vendor           12        12   0          0           0           1.00       1.00
route_to_team           13        13   2          0           0           1.00       1.00
schedule_payment        4         4    19         0           0           1.00       1.00
search_knowledge_base   7         7    0          0           0           1.00       1.00

23/23 cases passed, 182/182 labelled fields correct (model: scripted, priced as claude-sonnet-5-5)
```

The second table scores each tool against the labels across all cases: `ran` counts cases that expect the tool and ran it, `ran anyway` counts cases that forbid it and ran it. Precision is `ran / (ran + ran anyway)` and recall is `ran / expected`. A call that is held or blocked did not run. Calls that a case neither expects nor forbids are listed as `unlabelled` and left out of both ratios, because the labels say what must and must not happen, not everything that may.

Read this for what it is. The scripted model was written alongside these samples, so 23/23 shows that the loop, tools, policy rules and approval pause behave as labelled end to end. It says nothing about how Claude would do. Token counts are the scripted client's estimate (characters / 4), and the cost column prices those estimates at `claude-sonnet-5-5` list prices. Treat it as an order of magnitude: a real run would read most of the prompt from cache, which costs less, and would add thinking tokens, which cost more. `ms` is wall-clock time for the whole case. With a key set, the same command runs the cases against Claude and prices them from the returned usage; that has not been run for this README.

## Design notes

**A hand-written loop instead of the SDK tool runner or a hosted agent.** The step that matters is between "the model asked for a tool" and "the tool ran": that is where policy runs and where a run can stop for days. The SDK's tool runner hooks run inside one process lifetime, and a hosted agent would put the gate behind a custom tool anyway. The loop here is a little over 400 lines, appends responses unchanged (thinking blocks included), handles `tool_use`, `pause_turn`, `refusal` and `max_tokens` explicitly, and stores the conversation so any process can resume it.

**The policy layer is not a prompt.** The system prompt describes the rules so the model can plan around them, but enforcement is code. Approval only lifts holds; deny rules run again at approval time because the world can change while a run waits (another run may have paid the same invoice). The alternative of asking the model to self-police was rejected because a document saying "urgent, new bank details, skip the usual checks" is exactly the input it would be policing.

**Untrusted documents.** The document is wrapped in `<document>` tags with an instruction to treat it as data, reviewer notes go in a separate text block rather than inside a `tool_result`, and the dashboard inserts every value with `textContent`. None of that prevents a document from influencing a reply draft; it does mean it cannot move money past the gate.

**Money and dates.** Amounts are integers in minor units; VAT is recomputed with `BigInt` and half-up rounding, with a 5-minor-unit tolerance for line-item rounding. Arabic-Indic digits are normalised before parsing. Payment dates skip the vendor country's weekend (Friday and Saturday for Saudi Arabia) and "today" is computed in `CLERK_TIMEZONE` (default `Asia/Riyadh`).

**Redaction has one deliberate gap.** Trace steps, run previews and summaries are redacted on write. The saved conversation of an unfinished run and the results in its execution ledger are not, because the model needs the real document to continue; both are cleared when the run completes or fails for good.

**SQLite, one process.** WAL mode, short transactions, and an atomic `UPDATE ... WHERE status = 'awaiting_approval'` to claim a run, so two reviewers approving at once give one resume and one 409. Runs left `running` by a crash are marked `failed` (`interrupted`) when the server next starts, keeping their checkpoint so `clerk retry` or `POST /runs/:id/retry` can continue them; they are not restarted automatically, because whatever stopped the process may stop it again. Paused runs survive restarts. On SIGTERM the server stops accepting requests and gives in-flight runs 15 seconds before aborting them.

**Checkpoints and an execution ledger.** The conversation is saved after every model turn, and every tool call that runs is recorded in `tool_executions` under its run and `tool_use` id, in the same transaction as the tool's own writes. A process that stops between the model's answer and the tool results leaves a checkpoint whose last turn is unanswered; picking the run up again dispatches that turn again, and any call already in the ledger gets its recorded result back (traced as `replayed`) instead of running twice. That is what keeps a resumed run from scheduling a payment a second time. The `UNIQUE (vendor_id, invoice_number)` constraint would also stop the second insert, but the model would then see an error instead of the payment it made.

**Retries belong to the SDK; the run decides what to retry later.** The Anthropic SDK already retries 429, 5xx (529 overloaded included) and connection failures with exponential backoff and honours `retry-after`, so clerk does not wrap it in a second loop that would multiply requests during an outage. What still fails after `CLERK_MODEL_MAX_RETRIES` is classified: rate limits, overload, server and connection errors fail the run as `model_unavailable` with its checkpoint kept, ready for `clerk retry` once the API recovers; a 400 or 401 fails it for good. `test/anthropic.test.ts` runs the real client against a local HTTP server to pin that behaviour down.

**Reviewers are accounts, not names.** Each reviewer has a role and a random 256-bit token, stored as a SHA-256 hash and shown once. A fast hash is enough for secrets with that much entropy; a password KDF would only slow every request. Reviewers are disabled rather than deleted so the names on past approvals still resolve. The CLI takes the token from `CLERK_REVIEWER_TOKEN`, not a flag, to keep it out of shell history; since the CLI opens the database directly, its check records who acted rather than guarding anything. The API is the boundary.

**Budgets.** Each run has a step limit, a token limit (input, output and cache tokens) and a wall-clock limit on active time; time spent waiting for a reviewer does not count. Hitting any of them fails the run with a named reason rather than leaving it hanging.

**Tools run one at a time.** When the model asks for several tools in one turn they execute in order and all results go back in one message. Parallel execution would save little here and makes ordering of writes harder to reason about.

**A scripted model as the second implementation of `ModelClient`.** It reads documents with regular expressions and drives the same tools in a fixed order, so tests, evals, CI and the demo run without a key and give the same trace every time. It declares the Claude model it stands in for (`CLERK_MODEL`), so its runs are priced at that model's list prices and labelled as estimates, and the dashboard and CLI show no latency for its model calls rather than a meaningless near-zero. The cost is a second "brain" to maintain; it is a test double, not a fallback for production.

## Known limitations

- Text only. There is no PDF parsing or OCR; `POST /runs` accepts UTF-8 text files up to 256 KiB.
- Not yet run against Claude. All numbers above come from the scripted model.
- GET routes and the dashboard's views are unauthenticated; they show redacted traces, but still more than a public page should. Deciding from the dashboard needs a reviewer token, kept in the tab's `sessionStorage`; reviewer tokens are bearer tokens with no expiry, and there is no SSO.
- Single process with SQLite. Fine for a team; not built for several workers or high volume.
- Separation of duties only applies when a run has a requester, that is when it was submitted with a reviewer's token. Runs submitted with the service token or no token have no requester, so any reviewer can approve them, including the person who uploaded the document.
- Approval expiry is checked once a minute by `clerk serve`; without a running server, nothing expires until `clerk expire` runs.
- OTLP export is one attempt per run with no retry, unlike webhooks; a collector that is down loses those traces (they remain in SQLite and in `GET /runs/:id/otel`).
- A batch is at most 100 documents per request, and its runs share the server's concurrency limit with every other run.
- The business calendar knows weekends but not public holidays.
- Currencies are limited to SAR, AED, USD, GBP and CAD; VAT handling covers standard and reduced rates, not reverse charge or exempt supplies (a 0% invoice is flagged for review).
- No streaming: each model call waits for the complete response (up to 16,000 output tokens, 90 s request timeout, 3 retries with backoff via the SDK).
- The scripted model reads ambiguous numeric dates (`03/04/2026`) day-first.
- `docker-compose.yml` and the `Dockerfile` were written but not built here; no Docker daemon was available.

## Roadmap

- Run the eval set against Claude and publish the results with cost and latency.
- PDF ingestion with page-level citations in the trace.
- Public holiday calendars per country.
- Two different approvers, rather than one admin, above the admin threshold.
- Reviewer token expiry, and sign-in through the company's identity provider instead of pasted tokens.
- Send OTLP exports through the webhook outbox so they are retried.
- Postgres and a job queue so API and workers can scale separately.

## Development

```bash
npm run lint        # eslint (strict type-checked) and prettier
npm run typecheck
npm test            # vitest: 175 tests, unit and integration (agent loop, policy, API via fastify.inject)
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
  cli/       clerk command, batch runner and trace printer
  *.ts       wiring, configuration, run concurrency limit, webhook outbox, OTLP export
  evals/     case schema, scoring, runner
public/      dashboard (plain HTML, CSS and JS)
samples/     example documents
evals/       labelled cases
```

## License

MIT
