# 07 — Adversarial review & freeze

## Round 1 findings → fixes
| # | finding | severity | fix applied |
|---|---|---|---|
| 1 | Requirement names screener.in as the source, but its ToS allows personal viewing only and forbids copying/commercial use | high | D1: exchanges are the source; Screener adapter personal-only, off by default |
| 2 | Rules compare against history, but only 2 quarters are backfilled before G2 — `rev_accel`, YoY and P/E band would be silent or wrong | high | B-20 backfills 8 quarters; B-13 requires "insufficient history ⇒ no fire"; A12 |
| 3 | Walking skeleton uses `pat_surprise` (YoY) with no prior-year data | medium | B-09 backfills 5 quarters for demo stock |
| 4 | XBRL format changed around quarter ended Mar 2025 (Integrated Filing) — parser tested on one format only | medium | B-07 tests both formats |
| 5 | Banks/NBFCs break EBITDA/debt rules | medium | A10; B-07 detects and routes to the BFSI parser; BFSI is P0 for the pilot (D49, B-07c/B-07b) |
| 6 | Consolidated vs standalone undefined → mixed metric series | medium | A11; B-07 test |
| 7 | Critical-path figure counted off-path beads | low | 05-plan recomputed: 18.8 h path, 29 h solo with overrun |

## Round 2 findings
| # | finding | decision |
|---|---|---|
| 8 | G2(d) "analyst finds useful" judged by the builder → optimistic bias | Accepted risk; mitigate by logging per-card verdicts before reading scores. Real-analyst review is P2 feedback buttons. |
| 9 | Unofficial exchange endpoints can change without notice | Accepted; mitigated by F1 cascade, G0, `ce doctor`, manual inbox. Paid feed stays a logged option. |
| 10 | Scenario text could read as investment advice if shared beyond one analyst | D9 disclaimer; no point targets (B-15 regex test). Any wider distribution needs a fresh compliance decision. |

No open high-severity findings. **Plan FROZEN 2026-10-03.** Any change from here needs a new row in 03-decisions.md.

**Next bead:** B-01 — repo scaffold.
