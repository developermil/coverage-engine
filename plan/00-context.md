# 00 — Context handoff (as of 2026-10-19)
Use this file to start any new chat or Project. Plan files 01–08 are the source of truth; this summarises the reasoning that isn't in them.

**What we're building:** an equity research coverage engine for Indian listed equities. It watches BSE/NSE filings (results, transcripts, annual reports), runs LLM analysis + deterministic number rules, and sends a 7:30 IST digest with cards only for stocks showing an inflection. Goal: one analyst covers 5–10× more stocks without missing filings.

**Company direction:** VC-fundable startup, fund houses as priority clients. Founder: Milind (ex-Groww buy-side equity research, built a similar internal coverage system there).

**Key decisions (see 03-decisions.md):**
- D1: source = BSE (primary) / NSE public filings, not screener.in (Screener's ToS forbid automated or commercial use). Licensed feed needed once charging clients.
- D12–D14: TypeScript, Node 24 LTS, pnpm, Prisma, Postgres, pg-boss/node-cron; no frontend in MVP; later dashboard = Vite + React + TanStack (not Next.js). Python worker only after MVP (OCR, tables, audio).
- D15: MVP scope = BSE only, 4 quant rules, 3 prompts, email digest.
- D16: no BYOK. Moat = shared analysis cache (cost grows with filings, not clients) + two-layer prompts (fixed core + each fund house's checklist) + output renderers (email, Excel → later notes, PPT, Slack) + approved-model routing via the test set (eval set). Bring-your-own-cloud (client's Bedrock India / Azure) only when an enterprise asks.

**Timeline (08-mvp-schedule.md):** build Mon 19 – Sat 24 Oct; dry run 25–28 Oct; demo video 29 Oct; **send to fund houses Fri 30 Oct**; first tester digest Mon 2 Nov 07:30. Q2 FY27 results deadline ~14 Nov, transcripts to ~21 Nov. Diwali 8 Nov; market holiday 10 Nov. Go/no-go ~25 Nov.

**Cost stance:** ~₹0 infra (laptop/Docker, Gmail SMTP or Resend free tier, free libraries). Only LLM API spend, ~₹2–5k for the MVP, capped at ₹200/day in code. Apply for startup credits (Anthropic, AWS Activate, Google). Buy a domain (~₹800/yr).

**Open risks:** unofficial exchange endpoints (gate G0); data licensing before revenue; SEBI Research Analyst question on "price scenarios" (get a lawyer before paid launch); SEBI Feb 2025 amendments make regulated entities solely responsible for the output of AI tools they use, including third-party ones, so expect compliance questions; ex-employer (Groww) confidentiality/IP: build nothing from Groww code or data.

**Pilot feedback and post-MVP order (2026-10-23, D27–D29):** first tester replies say the number rules are hygiene (Screener and Bloomberg cover them) and the language layer is the selling point; analysts have no fixed results checklist, and investor decks carry company-specific KPIs that differ even within a sector. Post-pilot P1 order: (1) OCR, B-06b (D27); (2) language signals as the second source of truth, incl. Hindi/Hinglish commentary (D29); (3) company-specific KPIs from decks and results, quote-cited only, never quant signals under D5 (D28). Pilot scope (D15) unchanged.

**Testers:** founder's existing WhatsApp contacts (analysts and fund managers, incl. at Groww). Ask each for watchlist (20–40 stocks), results-season checklist, preferred format.
