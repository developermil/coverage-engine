# coverage-engine

Equity research coverage engine for Indian equities. Read plan/00-context.md first, then the plan files it points to.

## Source of truth
- plan/03-decisions.md: D12–D16 override anything older. Stack: TypeScript, Node 24 LTS, pnpm workspace, Prisma + Postgres, pg-boss/node-cron, vitest, unpdf, fast-xml-parser, zod for every LLM output. No frontend in MVP.
- plan/04-spec.md: contracts (interfaces, data model, prompt format, signals, digest, §8 modularity).
- plan/06-beads.yaml: work items. plan/08-mvp-schedule.md: what is due today.

## How to work
- One bead per turn: write a failing test → smallest change → prove `done_when` with a command and paste the numeric output → commit `B-xx: <title>`.
- Never loosen a `done_when`. After 3 failed attempts, split the bead and ask me.
- Run `pnpm check` (lint + typecheck + test) after every edit.
- Any change to the plan needs a new row in plan/03-decisions.md.
- Never claim something was live-tested without a real run. Live tests are tagged and need network.

## Rules
- Exchange requests: ≤ 0.5 req/s per source, retries with backoff, honest User-Agent.
- Numbers that trigger quant signals come only from XBRL or computed values, never from the LLM.
- Every qualitative signal must carry a page + quote that matches the extracted text.
- Secrets live in .env (gitignored). Never log API keys.
- No Groww code, data or internal material, ever.
- Never send ad-hoc requests (curl, fetch) to bseindia.com / nseindia.com. Every exchange request goes through the app's PoliteClient with the configured UA. Never put Milind's email or any personal data in a UA or a request.

## LLM / API key
- Until B-09, use a fake LLMClient in tests and code. Make no real API calls.
- Before starting B-09 (or anything that needs a real LLM call), STOP and tell me:
  "Time to buy $25 API credits and add ANTHROPIC_API_KEY to .env." Wait for my OK.
- Before the B-20/B-26 backfill, STOP and tell me to top up $50 and to raise the daily budget for that run.
- If the API returns a credit/billing error, stop the run, show the error, and do not retry in a loop.
- Load the key only from .env via the app. Never `export` it in the shell.

## Environment
- Windows + Git Bash, VS Code, Docker Desktop on the Hyper-V backend.
- Postgres data in a named Docker volume (no bind mounts into the project folder).
- pnpm pinned via "packageManager" in the root package.json.
