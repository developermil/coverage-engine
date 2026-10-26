#!/usr/bin/env bash
# Night runner, Mon 26 Oct 2026 (UTC times; IST = UTC + 5:30). Milind starts it before bed; it needs no Claude session.
# Steps: B-31 BSE cross-check, B-31 5-stock compare, non-life insurer XBRL probe, B-20 backfill runs 1-5, summary.
# Every exchange step: --db ce_nse26, --no-cooldown (the first 403 stops that step). After any 403/block no further BSE
# step runs and .review/night-summary.md says STOPPED. Each step logs to .review/night-<step>.log.
#
# Test hooks (scripts only): CE = the ce command, LOGDIR = where logs go, SKIP_WAIT=1 = do not wait for start times.
set -u
cd "$(dirname "$0")/.."

CE=${CE:-node apps/engine/src/cli.ts}
LOGDIR=${LOGDIR:-.review}
SKIP_WAIT=${SKIP_WAIT:-0}
DB=ce_nse26
SUMMARY="$LOGDIR/night-summary.md"
SAMPLE=HDFCBANK,BAJFINANCE,SBILIFE,ANGELONE,CANFINHOME
# Printed by: ce --db ce_nse26 backfill-history --quarters 8 --max-api 10 --max-www 130 --dry-run --groups 5 (26 Oct 11:32 UTC)
G1=AUBANK,BANKINDIA,HDFCBANK,IDFCFIRSTB,MUTHOOTFIN,SBIN,YESBANK,ICICIGI,MCX,SBILIFE
G2=AXISBANK,MAHABANK,IOB,INDIANB,PFC,SBICARD,ABCAPITAL,GICRE,ICICILIFE,NAM-INDIA
G3=BAJFINANCE,CANBK,IRFC,INDUSINDBK,PNB,SHRIRAMFIN,BAJAJFINSV,HDFCAMC,JIOFIN,PAYTM
G4=BAJAJHFL,CHOLAFIN,ICICIBANK,KOTAKBANK,RBLBANK,TATACAP,BAJAJHLDNG,HDFCLIFE,LICI,POLICYBZR
G5=BANKBARODA,FEDERALBNK,IDBI,LTF,RECLTD,UNIONBANK,GROWW,ICICIAMC,MOTILALOFS,SBIFUNDS
PILOT50="$G1,$G2,$G3,$G4,$G5"

mkdir -p "$LOGDIR"
STEPS_RUN=()
STOPPED=""

wait_until() { # HH:MM UTC on 26 Oct 2026
  [ "$SKIP_WAIT" = 1 ] && return
  local target
  target=$(date -u -d "2026-10-26 $1" +%s)
  while [ "$(date -u +%s)" -lt "$target" ]; do sleep 30; done
}

# step <name> <HH:MM> <ce args...>: waits, runs, logs; sets STOPPED on a 403/block.
step() {
  local name=$1 at=$2
  shift 2
  if [ -n "$STOPPED" ]; then
    echo "$(date -u +%FT%TZ) $name: not run (STOPPED earlier)" >> "$LOGDIR/night-runner.log"
    return
  fi
  wait_until "$at"
  local log="$LOGDIR/night-$name.log"
  { echo "$(date -u +%FT%TZ)"; echo "\$ ce --db $DB $*"; } > "$log"
  $CE --db "$DB" "$@" >> "$log" 2>&1
  local code=$?
  echo "$(date -u +%FT%TZ) exit=$code" >> "$log"
  echo "$(date -u +%FT%TZ) $name: exit $code" >> "$LOGDIR/night-runner.log"
  STEPS_RUN+=("$name")
  if grep -qE '403 blocked by|source blocked|run stopped after the first 403' "$log"; then
    STOPPED="$name"
  fi
}

step bse-crosscheck 16:50 discover --source bse --max-api 10 --no-cooldown
step bse-compare 17:50 discover --compare "$SAMPLE" --compare-day 2026-10-26 --max-api 10 --no-cooldown
step insurer-probe 18:50 xbrl probe --stocks ICICIGI,GICRE --max-api 2 --max-www 2 --no-cooldown
step backfill-1 19:50 backfill-history --quarters 8 --stocks "$G1" --max-api 10 --max-www 130 --no-cooldown
step backfill-2 20:50 backfill-history --quarters 8 --stocks "$G2" --max-api 10 --max-www 130 --no-cooldown
step backfill-3 21:50 backfill-history --quarters 8 --stocks "$G3" --max-api 10 --max-www 130 --no-cooldown
step backfill-4 22:50 backfill-history --quarters 8 --stocks "$G4" --max-api 10 --max-www 130 --no-cooldown
step backfill-5 23:50 backfill-history --quarters 8 --stocks "$G5" --max-api 10 --max-www 130 --no-cooldown

# Coverage after the night: a dry run sends no request (lists cached today count as listed).
COVER="$LOGDIR/night-coverage.log"
$CE --db "$DB" backfill-history --quarters 8 --stocks "$PILOT50" --dry-run > "$COVER" 2>&1

{
  echo "# Night runner summary ($(date -u +%FT%TZ))"
  echo
  if [ -n "$STOPPED" ]; then
    echo "**STOPPED** after a 403/block in step \`$STOPPED\`; no later BSE step ran. Steps run: ${#STEPS_RUN[@]} of 8."
  else
    echo "Completed: ${#STEPS_RUN[@]} of 8 steps, 0 blocks."
  fi
  echo
  echo "## Requests per host, per step"
  for s in "${STEPS_RUN[@]}"; do
    echo "- $s: $(grep -hE 'requests[^:]*: [0-9]+' "$LOGDIR/night-$s.log" | tr '\n' ' ' | sed 's/ *$//')"
  done
  echo
  echo "## Blocks"
  for s in "${STEPS_RUN[@]}"; do grep -hE '403 blocked by|source blocked|run stopped after the first 403' "$LOGDIR/night-$s.log" | sed "s/^/- $s: /"; done
  [ -z "$STOPPED" ] && echo "- none"
  echo
  echo "## B-31"
  grep -hE '^discover bse|^\| |missed|window ' "$LOGDIR/night-bse-crosscheck.log" "$LOGDIR/night-bse-compare.log" 2>/dev/null
  echo
  echo "## Insurer probe"
  grep -hE '^  (ICICIGI|GICRE):' "$LOGDIR/night-insurer-probe.log" 2>/dev/null
  echo
  echo "## B-20 backfill"
  grep -hE '^backfill-history: job_run|^stocks with' "$LOGDIR"/night-backfill-*.log 2>/dev/null
  echo "- stocks complete (>= 8 quarters) of the 50: $(grep -oE 'complete [0-9]+' "$COVER" | head -1 | grep -oE '[0-9]+') / 50"
  echo "- parser skips this night: $(cat "$LOGDIR"/night-backfill-*.log 2>/dev/null | grep -cE ': skipped')"
  echo "- needs_ocr: n/a (XBRL only)"
} > "$SUMMARY"
cat "$SUMMARY"
