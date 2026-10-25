# 01 — Requirements

Project: **Equity Research Coverage Engine** (working name `coverage-engine`)
Logged: 2026-10-03

## Verbatim log (as given by Milind)

> starting a new project to automate equity ressearch workflow. primary goal: increase coverage (no. of stocks one equity research analyst can follow along and keep track of).
> workflow: 1. take in a set of stocks,
> 2. constantly monitor screener.com to fetch any new annual report, quarterly report, earnings call transcript updates
> 3. take these data points/reports/audio /pdf and put it in an LLM to analyse and summarise (according to some pre-defined prompts + option to add new set of prompts)
> 4. identify inflection points (if any) and send a summarised e-mail/slack document for each stock (showing some inflection signal) containing critical inflection signals and the core possible reasons/possible market price scenarios everyday in the morning so that analyst can do targeted further research (without wasting time on non high signal stocks - inactive cuurently) and not missing on some stocks due to human limitation to track a large universe of stocks all the time (missing essential high value signals - PE change, earnings, debt reconciliation, etc)

## Goal metric
- **G1** Coverage: number of stocks one analyst can actively track. Proxy targets: system tracks **≥ 200 stocks** at P0 and **≥ 1,000** at P1 with the analyst reading **≤ 15 alert cards/day** on a normal day.

## Requirements
| id | requirement | tier |
|---|---|---|
| R1 | Accept a watchlist of stocks (add/remove; NSE/BSE identifiers) | P0 |
| R2 | Detect new documents per stock: annual report, quarterly results, earnings-call transcript | P0 |
| R2a | Detect earnings-call **audio** and transcribe when no transcript exists | P1 |
| R3 | Fetch and store each new document once (PDF/HTML/audio), with source URL and timestamp | P0 |
| R4 | Run LLM analysis per document using a library of pre-defined prompts | P0 |
| R5 | Analyst can add/edit prompt sets without code changes | P0 |
| R6 | Track quantitative metrics per stock over time (P/E, revenue, EBITDA margin, PAT, debt, D/E, CFO, promoter holding, etc.) | P0 |
| R7 | Detect inflection signals (quantitative deltas + qualitative LLM signals) and score them | P0 |
| R8 | Morning digest: one card per stock *with a signal*; signals, likely reasons, price scenarios; silent stocks excluded | P0 |
| R9 | Deliver digest by email | P0 |
| R10 | Deliver digest to Slack | P1 |
| R11 | Every claim in a card links back to the source document/page | P0 |
| R12 | Never silently miss a filing: unprocessed or failed documents surface in the digest footer | P0 |
| R13 | Run unattended daily (scheduler) | P0 |

## Ambiguities — default we proceed on
| id | ambiguity | default |
|---|---|---|
| A1 | "screener.com" — the Indian fundamentals site is **screener.in** | Treat as screener.in; Indian listed equities only |
| A2 | "constantly monitor" — how often? | Poll every **2 h, 07:00–23:00 IST** + one full sweep at 05:30 before digest |
| A3 | Digest time | **07:30 IST**, weekdays + Saturday after results season days |
| A4 | Single analyst or team? | Single analyst, single tenant; config-file users |
| A5 | "Possible market price scenarios" — numeric targets? | Qualitative bull/base/bear with drivers and a rough valuation-multiple band; **no point price targets**, labelled "not investment advice" |
| A6 | What is an "inflection"? | A rule-based or LLM signal crossing a threshold vs. the stock's own history (see spec §Signals) |
| A7 | Universe size at launch | 200 stocks (Nifty 200-like list supplied by analyst) |
| A8 | Hosting | Single VM / laptop via Docker; Postgres + local object store |
| A9 | Budget | LLM spend cap **₹500/day** (~$6) at P0, configurable |
| A10 | Banks / NBFCs / insurers (different statements; EBITDA meaningless) | P0: qualitative signals only for financials; quant rules for them are P1. **Superseded for the pilot by D49: BFSI coverage (XBRL metrics + BFSI quant rules) is P0.** |
| A11 | Consolidated vs standalone | Consolidated when filed, else standalone; card states which |
| A12 | Rules need history (YoY, 3-yr P/E band) | Rule returns nothing until enough history exists; P/E band uses available history ≥ 1 yr |

## Questions for Milind (we do not wait on these)
1. Is this for your own use / a portfolio project, or for a real analyst/firm? (Decides whether we may rely on screener.in scraping or must use licensed/primary data — see D1.)
2. Do you have a paid screener.in account? Its export features may require one.
3. Preferred LLM provider and monthly budget?
4. Email via Gmail SMTP / SES / Resend — any preference? Slack workspace available?
5. Which signals matter most to you? Seed list assumed: P/E re-rating, revenue/PAT growth acceleration or decel, margin shift, debt change, promoter pledge/holding change, guidance change, management tone shift, auditor/related-party flags.
