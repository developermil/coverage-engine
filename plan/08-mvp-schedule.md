# 08 — MVP schedule (full-time, from Mon 19 Oct 2026)

Target: **MVP + demo video sent to fund houses on Fri 30 Oct 2026.** Latest acceptable: Tue 3 Nov.
Calendar: Tue 20 Oct is an NSE/BSE holiday (Dussehra; few filings). Diwali Laxmi Pujan Sun 8 Nov; market holiday Tue 10 Nov. Q2 FY27 results deadline ~14 Nov; transcripts through ~21 Nov.

| day | date | beads / work | exit check |
|---|---|---|---|
| 1 | Mon 19 Oct | B-01 scaffold (pnpm, Prisma schema, Docker Postgres), B-02 watchlist, B-03 BSE source. **Message 8–10 contacts now.** | live test lists filings for 3/3 stocks; G0 run #1 |
| 2 | Tue 20 Oct | B-04 classifier + discover, B-05 fetch/store/dedupe | G0 run #2 (second day) ≥ 95 % |
| 3 | Wed 21 Oct | B-06 PDF text (no OCR), B-07 XBRL → metrics | 76/80 metric match |
| 4 | Thu 22 Oct | B-08 prices + P/E, B-09 LLM client + results prompt + email | **G1**: `make demo` email ≤ 10 min |
| 5 | Fri 23 Oct | B-10-lite prompt registry, B-11 transcript + AR prompts, B-12 evidence match | 6/6 schema-valid, 30/30 quote test |
| 6 | Sat 24 Oct | B-13-lite 4 rules, B-15 scoring + scenarios, B-16 digest + footer, B-17 scheduler | digest renders end to end |
| 7–10 | Sun 25 – Wed 28 Oct | B-26 tenants + shared cache, B-27 client-layer prompts (we write each tester's checklist), B-28 Excel export, B-25 eval set v0; live dry run on own 50 stocks + Q2 backfill; fix whatever breaks | 4 clean 7:30 digests, 0 missed filings on 10-stock audit |
| 11 | Thu 29 Oct | Record 2–3 min demo, write tester onboarding note + outreach email, load testers' watchlists | video and 3+ tester watchlists loaded |
| 12 | **Fri 30 Oct** | **Send to fund houses**; first tester digest arrives Mon 2 Nov 7:30 | — |

Testing window: 2 Nov – ~21 Nov (results tail + transcripts). Feedback calls ~16–20 Nov, i.e. after the Diwali week (8–10 Nov). Go/no-go decision ~25 Nov.
Buffer: days 7–10 absorb overruns (1.2×). If G1 slips past Fri 23 Oct, cut scenarios (B-15) to template text.

**D16 load on the schedule:** B-25..B-28 add ~5 h raw (~6 h with overrun), absorbed in days 7–10, which were buffer. Cut order if late: B-28 Excel → B-27 becomes "questions appended to core prompt" → never cut B-26 (needed for >1 tester).
Ask each tester for their checklist/format when they share their watchlist (day 1 outreach) — their client layer is the demo's "it's built around your process" moment.
