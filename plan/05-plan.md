# 05 — Plan

## Tiers
- **P0 (MVP, must ship):** R1–R9, R11–R13 for 200 stocks; email delivery; results + transcripts + annual-report flags; quant + qual signals.
- **P1:** R2a audio transcription, R10 Slack, 1,000-stock scale, NSE as second source with dedupe, backfill of 12 quarters.
- **Stretch (P2):** web dashboard, analyst feedback buttons ("useful / noise") feeding threshold tuning, peer-relative signals, screener.in personal-use adapter, prompt admin UI.
- Cut order if late: P2 entirely → P1 Slack → P1 audio → P1 scale.

## Gates (numeric)

| gate | after bead | measure | PASS | ADJUST | ABORT |
|---|---|---|---|---|---|
| **G0 Source** | B-04 | % of 20 seed stocks for which BSE source lists ≥ 1 RESULTS filing in last 120 days, 3 runs on 2 different days | ≥ 95 % | 70–95 % → add NSE source (B-19 pulled into P0), lower rate to 0.2 rps | < 70 % → stop; decision log: paid feed or manual-upload inbox |
| **G1 Skeleton** | B-09 | 1 stock: discover → fetch → extract → analyse → signal → email, from a fresh clone via `pnpm demo --stock <seed>` | email received, ≤ 10 min wall, 0 manual steps | manual step needed → fix before G2 | n/a |
| **G2 Quality & cost** | B-16 | (a) XBRL metric accuracy vs 40 hand-checked values; (b) qual evidence string-match rate; (c) cost per stock-quarter; (d) analyst marks cards useful on 20 stocks × 2 quarters backfill | a ≥ 95 %, b ≥ 90 %, c ≤ ₹15, d ≥ 60 % | a 85–95 % → add validation rules; b 75–90 % → prompt v+1; c ₹15–30 → triage tier for transcripts; d 40–60 % → raise thresholds | a < 85 % or d < 40 % → re-plan signal layer (logged decision) |
| **G3 Scale & no-miss** | B-21 | 200 stocks, 5-day shadow run: daily cycle wall time; missed filings vs. manual check of 20 random stocks on BSE site; cards/day | ≤ 60 min, **0 misses**, 3–15 cards/day | 60–120 min → parallel fetch; 16–30 cards → raise threshold; 1 miss → root-cause + test | ≥ 2 misses after fix → hold release |

## Invariants (checked by `ce doctor` and a test each)
| id | invariant | check |
|---|---|---|
| I1 | Every `document` reaches `analysed` or `failed` within 24 h; `failed` ones appear in the next digest footer | SQL: count(status not terminal and discovered_at < now−24h) = 0 |
| I2 | Every `analysis` row has prompt_id, prompt_version, model | NOT NULL constraints |
| I3 | No qualitative signal without evidence quote found in extracted text | unit test + `signal.evidence.matched = true` constraint |
| I4 | LLM spend for a date never exceeds `budget_inr_daily` | client refuses calls when `llm_spend_daily ≥ cap`; test |
| I5 | At most one digest sent per date | UNIQUE(for_date) + `sent_email_at` checked before send |
| I6 | Quant signals use only `metric.method in (xbrl, computed)`; LLM-extracted metrics shown but marked "unverified" and cannot trigger severity ≥ 4 | rule test |
| I7 | Same file never analysed twice with same prompt version + model | UNIQUE key D10 |

## Failure scenarios & recovery cascades
- **F1 BSE endpoint changes / blocks (HTTP 403/429, schema drift)** → 1) exponential back-off 3 tries; 2) mark source `degraded`, show in footer; 3) switch to NSE source for that run; 4) if both down 24 h, email a "data outage" digest; 5) manual-upload inbox folder `inbox/` watched by Discover.
- **F2 XBRL missing / unparseable** → 1) try other exchange's XBRL; 2) LLM table extraction from results PDF, `method=llm`; 3) I6 caps severity; 4) list in footer "numbers unverified".
- **F3 LLM invalid JSON / hallucinated evidence** → 1) schema-validate, 1 repair retry with validator error; 2) drop unmatched evidence signals (I3); 3) after 2 failures mark analysis `failed` (footer); 4) prompt flagged if failure rate > 10 %/day.
- **F4 Budget overrun in results season (100+ filings/day)** → 1) priority queue: RESULTS > TRANSCRIPT > AR > other; 2) triage-tier model for first pass, analysis tier only if triage finds a candidate signal; 3) defer remainder to next day (footer shows backlog); 4) hard stop at cap (I4).
- **F5 Email not delivered** → 1) SMTP retry ×3; 2) fallback provider if configured; 3) write HTML to `out/digests/YYYY-MM-DD.html`; 4) `ce doctor` alerts on missing `sent_email_at` by 08:00.
- **F6 Alert flood or silence** → flood: auto-raise threshold to keep ≤ `max_cards`, overflow rows; silence on a results-heavy day (≥ 10 RESULTS docs but 0 cards) → footer warning + log for threshold review.
- **F7 Scanned PDF** → scanned PDF → needs_ocr=true, listed in the digest footer, OCR deferred to B-06b (P1).
- **F8 Duplicate docs from BSE + NSE** → sha256 dedupe (D10); near-dup (different bytes, same stock+doc_type+period within 3 days) → keep first, link second. *(D33: window 1 day, other exchange only, BSE copy kept.)*

## Critical path & schedule
Critical path (beads, minutes): B-01 60 → B-02 60 → B-03 90 → B-04 60 → **G0** → B-05 90 → B-07 90 → B-08 60 → B-09 75 → **G1** → B-10 90 → B-11 90 → B-15 60 → B-16 90 → **G2** → B-17 60 → B-20 90 → B-21 60 → **G3**
= 1,125 min ≈ 18.8 h; × 1.2 ≈ **22.5 h** if off-path beads (B-06, B-12, B-13, B-14, B-18) run in parallel with disjoint file ownership.
**Solo build reality:** all P0 beads sum to 1,455 min ≈ 24.3 h; × 1.2 ≈ **29 h** (≈ 7 evenings of 4 h) + 5 elapsed days for the G3 shadow run. P1 adds ≈ 5.5 h × 1.2 ≈ 6.6 h.

## Handoff
Write ≤ 15-line `handoffs/G<n>.md` at each gate: measured numbers, decisions taken, open risks, next bead.
