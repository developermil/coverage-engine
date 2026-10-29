# 04 — Spec (contracts only)

Stack per D12–D17: TypeScript on Node 24 LTS, pnpm workspace, Prisma + Postgres 16, node-cron + pg-boss, vitest, unpdf, fast-xml-parser, zod for every LLM output.

## §1 Architecture

```
            ┌──── scheduler (node-cron → pg-boss, Asia/Kolkata) ────┐
            │ poll 2h · bhavcopy 18:30 · sweep 05:30 · digest 07:30  │
            └───────────────────────────────────────────────────────┘
watchlist ─► [Discover] ─► [Fetch+Store] ─► [Extract] ─► [Analyse] ─► [Signals] ─► [Digest] ─► email / Slack
 (R1)        FilingSource   blob + docs      text/XBRL    LLMClient    rules +      ranked      (R9,R10)
             BSE│NSE        (R3,D10)         (U4,U7,U10)  + prompts    LLM signals  cards
             (R2,D1)                         audio→text   (R4,R5,D6)   (R6,R7,D5)   (R8,R11,R12)
                                             post-MVP
                                  │
                       Postgres 16 via Prisma (D3, D13) ── every stage writes a `job_run` row (R12)
```
Each stage is an idempotent function `runStage(since: Date): Promise<StageReport>`; stages communicate only through the database. node-cron fires on schedule and enqueues pg-boss jobs; pg-boss gives retries and `singletonKey` de-duplication (e.g. one digest send per date).

## §2 Interfaces

```ts
// apps/engine/src/sources/types.ts
export interface FilingSource {
  name: 'bse' | 'nse' | 'screener';               // screener disabled by default
  listFilings(stock: Stock, since: Date): Promise<FilingRef[]>;
  download(ref: FilingRef): Promise<Uint8Array>;
}

export type DocType = 'RESULTS' | 'ANNUAL_REPORT' | 'TRANSCRIPT' | 'CONCALL_AUDIO' | 'INVESTOR_PPT' | 'OTHER';

export interface FilingRef {
  readonly source: string; readonly sourceId: string; readonly stockId: number;
  readonly docType: DocType;
  readonly title: string; readonly url: string; readonly filedAt: Date;   // instant; displayed in IST
}

export interface Classifier {                     // announcement title/category -> DocType
  classify(title: string, category: string): DocType;   // rules first, LLM-triage fallback
}

export interface Extractor {
  extract(doc: Document): Promise<Extraction>;
  // Extraction: textByPage, sections, xbrlFacts, needsOcr (D22: ≥ 2 low-text pages and ≥ 25 % of pages), lowTextPages, ocrUsed (always false until B-06b), confidence
}

export interface LLMClient {                      // D4
  completeJson<T>(prompt: PromptSpec, inputs: Record<string, unknown>, schema: z.ZodType<T>): Promise<LLMResult<T>>;
  // LLMResult: data (zod-parsed), model, inputTokens, outputTokens, costInr, latencyMs
}

export interface SignalRule {                     // D5
  id: string;
  evaluate(stock: Stock, metrics: MetricSeries): Signal | null;
}

export interface Notifier {
  send(digest: Digest): Promise<DeliveryReceipt>;
}
```
String unions instead of TS `enum`, so Node 24 can strip types and run `.ts` directly.

## §3 Data model (Postgres)

Defined in `packages/db/prisma/schema.prisma`; window and time-series queries use TypedSQL / `$queryRaw` (D13).

| table | key columns |
|---|---|
| `stock` | id, nse_symbol, bse_code, isin, name, sector, active |
| `document` | id, stock_id, source, source_id, doc_type, url, filed_at, sha256 (indexed; one blob per sha256, D21), blob_path, pages, status (`discovered/fetched/extracted/analysed/failed`), error, dup_of_id (→ document; the copy that is analysed, D33) |
| `extraction` | document_id, text_ref, sections JSONB, xbrl_facts JSONB, needs_ocr, ocr_used, confidence, ocr JSONB (D112: method, recovered, reason, per-page source + confidence; null = not OCR-tried) |
| `metric` | stock_id, period_end, metric_name, value, unit, source_doc_id, method (`xbrl/llm/computed`) — UNIQUE(stock_id, period_end, metric_name) |
| `price_daily` | stock_id, date, close, volume |
| `analysis` | id, document_id, doc_sha256, prompt_id, prompt_version, model, layer (`core/client`), scope (`'core'` or tenant id, NOT NULL), output JSONB, tokens_in, tokens_out, cost_inr — UNIQUE(doc_sha256, prompt_id, prompt_version, model, scope) |
| `signal` | id, stock_id, rule_id, kind (`quant/qual`), severity 1–5, score, payload JSONB, evidence JSONB (doc_id, page, quote≤40 words), detected_at, digest_id, dedupe_key UNIQUE (D43, qual key D44) |
| `digest` | id, for_date UNIQUE, html_ref, sent_email_at, sent_slack_at, n_cards, footer JSONB |
| `job_run` | id, stage, started_at, ended_at, ok, n_in, n_out, error |
| `llm_spend_daily` | date, cost_inr |
| `job_lock` | name (PK, 'exchange'), job, pid, host, started_at, heartbeat_at — one row while a job that sends exchange requests runs (D36) |
| `discover_mark` | source, day (YYYYMMDD IST), newest_at, newest_id, completed_at — PK(source, day); market-wide discover high-water mark (D32) |

`scope` is NOT NULL so the D10/D16 key is a real Prisma `@@unique` (upsertable) and Postgres NULL-distinct semantics can't create duplicate core rows. Tenant tables are in §8 (created by B-26).

## §4 Prompt file format (R5, D6)

```yaml
# prompts/core/results_summary.yaml
id: results_summary
version: 3
applies_to: [RESULTS, INVESTOR_PPT]
model_tier: analysis          # analysis | triage
max_input_pages: 40
max_output_tokens: 4000       # optional, ≤ 16000; default llm.max_output_tokens (D40)
system: |
  You are an Indian equity research associate...
user: |
  Company: {{stock.name}} ({{stock.nse_symbol}})
  Prior quarter metrics: {{metrics.prev | json}}
  Document text: {{doc.text}}
output_schema:                # JSON Schema sent to the model; converted to zod at load
  type: object
  required: [headline, drivers, guidance, red_flags, qual_signals]
  properties:
    qual_signals:
      type: array
      items: {type: object, required: [type, direction, severity, evidence_page, evidence_quote]}
```
The loader converts `output_schema` to a zod schema; `qual_signals` is always also checked by the fixed `CoreSignalsSchema` (zod, in code). Invalid output gets 1 repair retry with the zod error, then fails (F3).
Seed prompts (P0): `results_summary`, `transcript_analysis` (guidance, tone shift, capex, demand commentary, Q&A evasions), `annual_report_flags` (auditor qualifications, RPTs, contingent liabilities, borrowings notes), `scenario_writer` (bull/base/bear per D9). Analyst adds a YAML file → picked up next run.

## §5 Signals (R6, R7)

Quantitative rules (deterministic, from `metric` + `price_daily`), thresholds in `config/signals.yaml`:

| rule_id | fires when | default |
|---|---|---|
| `rev_accel` | YoY revenue growth changes by ≥ X pp vs. trailing-4Q average | 10 pp |
| `pat_surprise` | YoY PAT growth ≥ +25 % or ≤ −20 % | — |
| `margin_shift` | EBITDA margin moves ≥ X bps QoQ and YoY | 200 bps |
| `debt_change` | net debt changes ≥ 20 % half-on-half, or D/E crosses 1.0 | — |
| `pe_rerating` | P/E moves ≥ 1.5 σ vs. own 3-yr range **or** crosses own 3-yr median | — |
| `promoter_change` | promoter holding Δ ≥ 1 pp QoQ, or any new pledge | — |
| `cfo_divergence` | CFO/PAT < 0.5 for 2 consecutive halves | — |
| `nii_shift` (BFSI, D45) | YoY NII growth differs from last quarter's YoY growth by ≥ X pp | 5 pp |
| `asset_quality_shift` (BFSI, D45) | GNPA ratio moves ≥ X bps QoQ, or NNPA ratio ≥ Y bps QoQ | 25 / 15 bps |

D45: YoY bases are the figures filed a year ago (results XBRL carries no prior-year quarter), so every YoY payload says "as filed a year ago (not restated)". `debt_change` uses gross borrowings until a cash line is read. A rule fires only on XBRL/computed metrics (D5) and returns no signal when its history is missing.

D68: `rev_accel` compares this quarter's YoY growth with the average of the previous 4 quarters' YoY growth (needs 9 quarters); `promoter_change` counts any QoQ rise in the pledged share of promoter holding as a new pledge; `cfo_divergence` uses half-years from Sep/Mar year-to-date cash flow (H2 = Mar YTD − Sep YTD), PAT = the half's two quarters.

Qualitative signals come from prompt `qual_signals[]`; types: `guidance_up/down`, `tone_shift`, `capex_cycle`, `new_segment`, `auditor_flag`, `rpt_flag`, `mgmt_change`, `demand_inflection`. Every qual signal must cite `evidence_page` + `evidence_quote` that is **string-matched** against the extracted text; unmatched ⇒ signal dropped and logged.

**Stock score** (D102, D104) = Σ severity × recency weight (1.0 today → 0.5 at 7 days, age from the signal's document `filed_at`, else `detected_at`; 0 for a filing older than 7 days) over the stock's **top 3 signals, at most one per signal type** (strongest of each type by severity × weight). A stock gets a digest card if score ≥ `card_threshold` (default 5, D110: a quality bar, not a count) **or** any severity-5 signal.

## §6 Digest (R8, R11, R12)

- Sorted by score desc; max `max_cards` (default 20, D110: a safety ceiling only); overflow listed as one-line rows, by score desc.
- Card: stock, score, top ≤ 5 signals in card order (D102: strongest of each type first, then the rest, by severity × weight; each with source link + page), 3-line "why it might be happening", bull/base/bear table, "what to check next" (≤ 3 items), disclaimer.
- D67: for a tenant with client prompts, every filing in the window with checklist output shows it: on the stock's card, else as a compact block in "Checklist updates" below the cards (watchlist order, one line per answer + page link, not addressed in one line). Rendered from stored client output only.
- Footer (always present, R12): documents discovered / analysed / **failed (with links)**, documents with `needs_ocr=true` (scanned and not recovered by OCR, D112), sources unreachable, LLM spend vs. cap, stocks with stale data > 100 days.
- Rendered once from DigestJSON to HTML with react-email (D14); email = same HTML, sent via SMTP (nodemailer); Slack = Block Kit summary + link to HTML.
- D111: the sent email is short (date, card count, each card stock with score + top signal type + page link, checklist-update count, footer counts in one line, disclaimer; no quotes) and carries `prebell-digest-<date>-<tenant>.pdf`: the full HTML printed with print CSS (A4, a page break between cards, clickable links) by headless Chromium. A render that fails or takes > 60 s sends the full HTML email instead (logged).

## §7 Config

```
config/
  settings.yaml   # timezone, schedule, blob dir, budget_inr_daily, max_cards, card_threshold
  watchlist.csv   # nse_symbol,bse_code,isin,name  (R1; name = NSE company name, needed by stock.name)
  signals.yaml    # rule thresholds
  sources.yaml    # enabled sources, rate limits (bse: 0.5 rps), user-agent
  tenants.yaml    # §8 tenancy
  models.yaml     # §8 approved models
.env              # DATABASE_URL, ANTHROPIC_API_KEY, SMTP_*, SLACK_WEBHOOK_URL (gitignored)
```
All YAML is parsed with `yaml` and validated with zod at load; a bad file fails startup with a message.

**Workspace.** `pnpm-workspace.yaml` lists `apps/*`, `packages/*`. `apps/engine`: stages, `ce` CLI, worker (`src/sources/`, `src/extract/`, `src/signals/rules/`, `src/render/`). `packages/db`: Prisma schema, migrations, client. Root `package.json` pins `"packageManager": "pnpm@12.14.0"` and `"engines": {"node": ">=24 <25"}`; `.nvmrc` = 24.

**pnpm scripts (root)**

| script | runs |
|---|---|
| `pnpm check` | `lint` + `typecheck` + `test` |
| `pnpm lint` | ESLint (typescript-eslint) |
| `pnpm typecheck` | `tsc --noEmit` across the workspace |
| `pnpm test` | vitest, offline (live project excluded) |
| `pnpm test:live [filter]` | vitest project `live` (`*.live.test.ts`, needs network) |
| `pnpm test:db` | vitest project `db` (`*.db.test.ts`) on database `ce_test` in the docker Postgres; not in `check` (D40) |
| `pnpm db:up` / `pnpm db:down` | `docker compose up -d` / `docker compose down` |
| `pnpm db:migrate` | `prisma migrate deploy` |
| `pnpm ce <cmd>` | the CLI |
| `pnpm demo --stock <X>` | B-09 walking skeleton for one stock |

(`pnpm up` is pnpm's built-in alias for `update`, so the compose script is `db:up`.)

**Docker (Docker Desktop, Hyper-V backend).** Data lives in named volumes, never bind-mounted into the project folder:
```yaml
# docker-compose.yml
services:
  postgres:
    image: postgres:16
    environment: {POSTGRES_USER: ce, POSTGRES_PASSWORD: ce, POSTGRES_DB: ce}
    ports: ["5432:5432"]
    volumes: [ce_pgdata:/var/lib/postgresql/data]
volumes:
  ce_pgdata: {}
```

**Blob store (D18).** `BlobStore` interface (`put(sha256, bytes)`, `get(path)`, `exists(sha256)`); MVP implementation = local filesystem under `BLOB_DIR` (default `data/blobs/`, gitignored), content-addressed by sha256. S3/MinIO implementation later behind the same interface.

CLI: `pnpm ce watchlist add|rm|list`, `pnpm ce run <stage>|all [--since]`, `pnpm ce digest --date --dry-run`, `pnpm ce backfill --quarters 8`, `pnpm ce doctor` (checks sources reachable, DB, keys, budget), `pnpm ce serve` (scheduler + worker).

## §8 Modularity (D16)

**Tenancy (MVP: config file).** `config/tenants.yaml` is loaded into Prisma models created by B-26's migration: `tenant` (id, name, delivery: {email[], slack_webhook?}, formats[], model_policy) · `tenant_watchlist` (tenant_id, stock_id) · `tenant_prompt` (tenant_id, prompt_id, version, layer=`client`, yaml).

**Cache.** `analysis` rows with `layer=core` have `scope='core'` and are shared by every tenant; `layer=client` rows have `scope=<tenant_id>`. Both keyed by (doc_sha256, prompt_id, prompt_version, model, scope). A new tenant following an already-covered stock costs ₹0 for the core analysis.

**Two-layer prompts.**
```yaml
# prompts/core/results_summary.yaml   — owned by us, fixed output schema (signals, evidence, severity)
# tenants/<id>/prompts/checklist.yaml — owned by client
id: acme_checklist
layer: client
extends: results_summary        # receives core output + doc text as inputs
version: 2
questions:                      # fund-house checklist
  - "Any change in working-capital days vs last 4 quarters?"
  - "Management commentary on export demand?"
output_sections: [checklist_answers, house_view_fit]   # free-form, rendered as-is, never parsed by pipeline
```
Client-layer output can never create or delete core signals; it may add `client_flags` shown in their digest only. `pnpm ce prompt test --tenant acme --prompt acme_checklist --last-quarter` runs a prompt on past filings without activating it.

**Canonical digest → renderers.**
```ts
interface DigestRenderer { format: 'email_html'|'xlsx'|'markdown'|'pptx'|'slack'; render(d: DigestJSON, t: Tenant): Promise<Output> }
```
DigestJSON (zod schema) is the single source of truth (cards, signals, evidence links, scenarios, client sections, footer). MVP: `email_html` (react-email) + `xlsx` attachment via exceljs (signals table). P1: `slack`, `markdown` (notes). P2: `pptx` via pptxgenjs (one slide per card, fund-house template).

**Model routing.** `config/models.yaml`: approved models, with eval score and cost per model; `model_policy` per tenant chooses from the approved list only. Core layer always uses our default model, so the shared cache stays valid.

**Eval set.** `eval/` holds ~50 past filings with hand-labelled expected signals and metric values. `pnpm ce eval --model X` reports signal recall/precision, evidence-match rate and cost. A model is approved only if recall ≥ 85 % and evidence match ≥ 90 %.
