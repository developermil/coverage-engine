#!/usr/bin/env bash
# Nightly backup on the GCP VM (D97): pg_dump of ce_nse26 + the blob store, to gs://$CE_BUCKET (asia-south1).
# db/ dumps older than 7 days are deleted by the bucket's lifecycle rule; blobs are content-addressed and only added.
# Cron (root, VM clock is UTC): 30 20 * * * = 02:00 IST. See deploy/README.md. Never copies .env.
set -euo pipefail
BUCKET="${CE_BUCKET:?set CE_BUCKET (bucket name without gs://)}"
APP="${CE_APP:-/opt/ce/app}"
compose() { docker compose -f "$APP/deploy/docker-compose.yml" "$@"; }

stamp=$(TZ=Asia/Kolkata date +%Y-%m-%d-%H%M)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

compose exec -T postgres pg_dump -U ce -d ce_nse26 -Fc > "$tmp/ce_nse26-$stamp.dump"
gcloud storage cp --quiet "$tmp/ce_nse26-$stamp.dump" "gs://$BUCKET/db/"

blobs="$(docker volume inspect ce_cedata -f '{{.Mountpoint}}')/blobs"
gcloud storage rsync --recursive --quiet "$blobs" "gs://$BUCKET/blobs"

echo "backup $stamp IST: db/ce_nse26-$stamp.dump ($(stat -c %s "$tmp/ce_nse26-$stamp.dump") bytes) + blobs synced"
