# 04 — Spec (contracts only)

## §1 Architecture

```
            ┌──────────── scheduler (APScheduler, IST) ─────────────┐
            │ poll 2h · bhavcopy 18:30 · sweep 05:30 · digest 07:30  │
            └───────────────────────────────────────────────────────┘
watchlist ─► [Discover] ─► [Fetch+Store] ─► [Extract] ─► [Analyse] ─► [Signals] ─► [Digest] ─► email / Slack
 (R1)        FilingSource   blob + docs      text/XBRL/   LLMClient    rules +      ranked      (R9,R10)
             BSE│NSE        (R3,D10)         audio→text   + prompts    LLM signals  cards
             (R2,D1)                         (U4,U7,U10)  (R4,R5,D6)   (R6,R7,D5)   (R8,R11,R12)
                                  │
                              Postgres (D3) ── every stage writes a `job_run` row (R12)
```
Each stage is an idempotent function `run_<stage>(since: datetime) -> StageReport`; stages communicate only through the database.

## §2 Interfaces

```python
class FilingSource(Protocol):                      # src/sources/base.py
    name: str                                      # "bse" | "nse" | "screener" (disabled by default)
    def list_filings(self, stock: Stock, since: datetime) -> list[FilingRef]: ...
    def download(self, ref: FilingRef) -> bytes: ...

@dataclass(frozen=True)
class FilingRef:
    source: str; source_id: str; stock_id: int
    doc_type: DocType          # RESULTS | ANNUAL_REPORT | TRANSCRIPT | CONCALL_AUDIO | INVESTOR_PPT | OTHER
    title: str; url: str; filed_at: datetime  # IST-aware

class Classifier(Protocol):                        # announcement title/category -> DocType
    def classify(self, title: str, category: str) -> DocType: ...   # rules first, LLM-triage fallback

class Extractor(Protocol):
    def extract(self, doc: Document) -> Extraction  # text_by_page, sections, xbrl_facts, ocr_used, confidence

class LLMClient(Protocol):                         # D4
    def complete_json(self, prompt: PromptSpec, inputs: dict, schema: dict) -> LLMResult
        # LLMResult: data (schema-valid), model, input_tokens, output_tokens, cost_inr, latency_ms

class SignalRule(Protocol):                        # D5
    id: str
    def evaluate(self, stock: Stock, metrics: MetricSeries) -> Signal | None

class Notifier(Protocol):
    def send(self, digest: Digest) -> DeliveryReceipt
```

## §3 Data model (Postgres)

| table | key columns |
|---|---|
| `stock` | id, nse_symbol, bse_code, isin, name, sector, active |
| `document` | id, stock_id, source, source_id, doc_type, url, filed_at, sha256 UNIQUE, blob_path, pages, status (`discovered/fetched/extracted/analysed/failed`), error |
| `extraction` | document_id, text_ref, sections JSONB, xbrl_facts JSONB, ocr_used, confidence |
| `metric` | stock_id, period_end, metric_name, value, unit, source_doc_id, method (`xbrl/llm/computed`) — UNIQUE(stock_id, period_end, metric_name) |
| `price_daily` | stock_id, date, close, volume |
| `analysis` | id, document_id, prompt_id, prompt_version, model, output JSONB, tokens_in, tokens_out, cost_inr — UNIQUE(doc sha, prompt_id@version, model) |
| `signal` | id, stock_id, rule_id, kind (`quant/qual`), severity 1–5, score, payload JSONB, evidence JSONB (doc_id, page, quote≤40 words), detected_at, digest_id |
| `digest` | id, for_date UNIQUE, html_ref, sent_email_at, sent_slack_at, n_cards, footer JSONB |
| `job_run` | id, stage, started_at, ended_at, ok, n_in, n_out, error |
| `llm_spend_daily` | date, cost_inr |

## §4 Prompt file format (R5, D6)

```yaml
# prompts/results_summary.yaml
id: results_summary
version: 3
applies_to: [RESULTS, INVESTOR_PPT]
model_tier: analysis          # analysis | triage
max_input_pages: 40
system: |
  You are an Indian equity research associate...
user: |
  Company: {{stock.name}} ({{stock.nse_symbol}})
  Prior quarter metrics: {{metrics.prev | json}}
  Document text: {{doc.text}}
output_schema:                # JSON Schema; output rejected if invalid
  type: object
  required: [headline, drivers, guidance, red_flags, qual_signals]
  properties:
    qual_signals:
      type: array
      items: {type: object, required: [type, direction, severity, evidence_page, evidence_quote]}
```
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

Qualitative signals come from prompt `qual_signals[]`; types: `guidance_up/down`, `tone_shift`, `capex_cycle`, `new_segment`, `auditor_flag`, `rpt_flag`, `mgmt_change`, `demand_inflection`. Every qual signal must cite `evidence_page` + `evidence_quote` that is **string-matched** against the extracted text; unmatched ⇒ signal dropped and logged.

**Stock score** = Σ severity × recency weight (1.0 today → 0.5 at 7 days). A stock gets a digest card if score ≥ `card_threshold` (default 4) **or** any severity-5 signal.

## §6 Digest (R8, R11, R12)

- Sorted by score desc; max `max_cards` (default 20); overflow listed as one-line rows.
- Card: stock, score, top ≤ 5 signals (each with source link + page), 3-line "why it might be happening", bull/base/bear table, "what to check next" (≤ 3 items), disclaimer.
- Footer (always present, R12): documents discovered / analysed / **failed (with links)**, sources unreachable, LLM spend vs. cap, stocks with stale data > 100 days.
- Rendered once to HTML (Jinja2); email = same HTML; Slack = Block Kit summary + link to HTML.

## §7 Config

```
config/
  settings.toml   # timezone, schedule, db/blob URLs, budget_inr_daily, max_cards, card_threshold
  watchlist.csv   # nse_symbol,bse_code,isin  (R1)
  signals.yaml    # rule thresholds
  sources.toml    # enabled sources, rate limits (bse: 0.5 rps), user-agent
.env              # LLM_API_KEY, SMTP_*, SLACK_WEBHOOK_URL
```

CLI: `ce watchlist add|rm|list`, `ce run <stage>|all [--since]`, `ce digest --date --dry-run`, `ce backfill --quarters 8`, `ce doctor` (checks sources reachable, DB, keys, budget).

## §8 Modularity (D16)

**Tenancy (MVP: config file).** `tenant` (id, name, delivery: {email[], slack_webhook?}, formats[], model_policy) · `tenant_watchlist` (tenant_id, stock_id) · `tenant_prompt` (tenant_id, prompt_id, version, layer=`client`, yaml).

**Cache.** `analysis` for `layer=core` has no tenant column and is shared; `layer=client` rows carry tenant_id. Both keyed by (doc_sha256, prompt_id@version, model). A new tenant following an already-covered stock costs ₹0 for the core analysis.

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
Client-layer output can never create or delete core signals; it may add `client_flags` shown in their digest only. `ce prompt test --tenant acme --prompt acme_checklist --last-quarter` runs a prompt on past filings without activating it.

**Canonical digest → renderers.**
```ts
interface DigestRenderer { format: 'email_html'|'xlsx'|'markdown'|'pptx'|'slack'; render(d: DigestJSON, t: Tenant): Promise<Output> }
```
DigestJSON is the single source of truth (cards, signals, evidence links, scenarios, client sections, footer). MVP: `email_html` + `xlsx` attachment (signals table). P1: `slack`, `markdown` (notes). P2: `pptx` (one slide per card, fund-house template).

**Model routing.** `config/models.yaml`: approved models, with eval score and cost per model; `model_policy` per tenant chooses from the approved list only. Core layer always uses our default model, so the shared cache stays valid.

**Eval set.** `eval/` holds ~50 past filings with hand-labelled expected signals and metric values. `ce eval --model X` reports signal recall/precision, evidence-match rate and cost. A model is approved only if recall ≥ 85 % and evidence match ≥ 90 %.
