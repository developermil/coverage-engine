# Running the engine on the GCP VM (D97)

Runtime only: development stays on the PC. **Only one engine runs at a time**: if serve runs on the VM, it does not run on
the PC, and the reverse.

| item | value |
|---|---|
| project | prebell-pilot-7781 |
| VM | `ce-vm`, e2-medium, asia-south1-a (Mumbai), Debian 12, 30 GB pd-balanced, tag `ce` |
| inbound | SSH via IAP only (`ce-allow-iap-ssh` 35.235.240.0/20 tcp:22 at priority 900; `ce-deny-ingress` denies the rest at 1000) |
| outbound | ephemeral external IP (NSE, Gmail SMTP on 587; GCP blocks 25) |
| code | `/opt/ce/app` (a tarball of the repo, no `.env`, no `data/`) |
| secrets | `/opt/ce/.env`, chmod 600, copied by scp only; never in git, the image, the bucket or a log |
| data | named volumes `ce_pgdata` (Postgres 16) and `ce_cedata` (`/app/data`: blobs, NSE session, digests) |
| backup | `deploy/backup.sh`, root cron 02:00 IST, to `gs://prebell-pilot-7781-ce-backup` (db/ kept 7 days) |

Every command below runs from the PC in Git Bash unless it says "on the VM". `VM` is shorthand for
`gcloud compute ssh ce-vm --zone asia-south1-a --tunnel-through-iap`.

## 1. Create (once; each create is a cost, OK it first)

```bash
gcloud compute firewall-rules create ce-allow-iap-ssh --network default --direction INGRESS --priority 900 \
  --action ALLOW --rules tcp:22 --source-ranges 35.235.240.0/20 --target-tags ce
gcloud compute firewall-rules create ce-deny-ingress --network default --direction INGRESS --priority 1000 \
  --action DENY --rules all --source-ranges 0.0.0.0/0 --target-tags ce
gcloud compute instances create ce-vm --zone asia-south1-a --machine-type e2-medium \
  --image-family debian-12 --image-project debian-cloud --boot-disk-size 30GB --boot-disk-type pd-balanced \
  --tags ce --scopes storage-rw,logging-write,monitoring-write --metadata enable-oslogin=TRUE --shielded-secure-boot
```

On the VM, install Docker + the compose plugin (Docker's Debian repo):

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt-get update && sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo mkdir -p /opt/ce/app && sudo usermod -aG docker "$USER"
```

## 2. Ship code and secrets

```bash
git ls-files -co --exclude-standard -z | tar --null -czf /tmp/ce-app.tgz -T -    # no .env, no data/
gcloud compute scp /tmp/ce-app.tgz ce-vm:/tmp/ --zone asia-south1-a --tunnel-through-iap
gcloud compute scp .env ce-vm:/tmp/ce.env --zone asia-south1-a --tunnel-through-iap
VM --command 'sudo tar -xzf /tmp/ce-app.tgz -C /opt/ce/app && rm /tmp/ce-app.tgz &&
  sudo install -m 600 -o root -g root /tmp/ce.env /opt/ce/.env && rm /tmp/ce.env &&
  cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml build'
```

Docker reads `env_file` as root, so `/opt/ce/.env` stays root-only (600). The engine overrides `DATABASE_URL` (the
compose `postgres` service) and `BLOB_DIR`, so the PC's `.env` works unchanged.

## 3. Move the data (PC → VM)

```bash
docker compose exec -T postgres pg_dump -U ce -d ce_nse26 -Fc > /tmp/ce_nse26.dump        # PC, serve stopped
tar -C data -czf /tmp/blobs.tgz blobs
gcloud compute scp /tmp/ce_nse26.dump /tmp/blobs.tgz ce-vm:/tmp/ --zone asia-south1-a --tunnel-through-iap
# on the VM, from /opt/ce/app:
sudo docker compose -f deploy/docker-compose.yml up -d --wait postgres
sudo docker compose -f deploy/docker-compose.yml exec -T postgres createdb -U ce ce_nse26
sudo docker compose -f deploy/docker-compose.yml exec -T postgres pg_restore -U ce -d ce_nse26 --no-owner < /tmp/ce_nse26.dump
sudo docker compose -f deploy/docker-compose.yml run --rm --no-deps --entrypoint sh engine -c 'tar -xzf - -C /app/data' < /tmp/blobs.tgz
sudo docker compose -f deploy/docker-compose.yml run --rm engine --db ce_nse26 doctor
```

## 4. Start, stop, logs

```bash
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml up -d'            # start serve
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml stop engine'      # stop (a running job finishes, up to 15 min)
VM --command 'sudo docker logs --since 12h ce-engine-1'                                            # logs
VM --command 'sudo docker logs -f ce-engine-1'                                                     # follow (Ctrl+C)
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml ps'               # status + health
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml run --rm engine --db ce_nse26 shadow-report'
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml run --rm engine --db ce_nse26 digest --routing --no-scenarios'
```

`digest --routing` without `--no-scenarios` runs the LLM scenario writer for the card stocks (under the daily budget).

From a phone: the Cloud Console → Compute Engine → ce-vm → SSH (browser SSH goes through IAP), then the same
`sudo docker logs` command. One-off `ce` commands on the VM use `run --rm engine …`; during the shadow run only the
read-only ones (`doctor`, `shadow-report`).

Schema migrations (a new Prisma migration after a code update): ship the code (step 2), then
`sudo docker compose -f deploy/docker-compose.yml --profile tools run --rm migrate`.

## 4a. Code update on the VM (tarball + rebuild, D102)

Only when no slot (05:30, 07:30, 12:30, 18:30 IST) is within 60 min. The `.env` stays as it is (no scp). From the PC, on master:

```bash
git status --short                                                                   # clean; no scratch files (they would ship)
git ls-files -co --exclude-standard -z | tar --null -czf /tmp/ce-app.tgz -T -
gcloud compute scp /tmp/ce-app.tgz ce-vm:/tmp/ --zone asia-south1-a --tunnel-through-iap
VM --command 'sudo docker tag ce-engine:latest ce-engine:prev && { sudo docker tag ce-engine-tools:latest ce-engine-tools:prev || true; } &&
  sudo tar -xzf /tmp/ce-app.tgz -C /opt/ce/app && rm /tmp/ce-app.tgz &&
  cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml build engine &&
  sudo docker compose -f deploy/docker-compose.yml --profile tools build migrate'
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml stop engine'          # postgres keeps running
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml --profile tools run --rm migrate'
VM --command 'cd /opt/ce/app && C="sudo docker compose -f deploy/docker-compose.yml run --rm engine --db ce_nse26" &&
  $C doctor && $C run signals && $C digest --date <tomorrow IST> --no-scenarios --out /app/data/digests/preview.html && $C digest --routing --no-scenarios'
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml up -d engine && sudo docker compose -f deploy/docker-compose.yml ps'
```

**Rollback** (the image keeps code and config; the D101 migration only adds the nullable `signal.retired_at`, which the old
code does not read, so no down-migration is needed):

```bash
VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml stop engine &&
  sudo docker tag ce-engine:prev ce-engine:latest &&
  sudo docker compose -f deploy/docker-compose.yml run --rm engine --db ce_nse26 run signals &&
  sudo docker compose -f deploy/docker-compose.yml up -d --no-build engine && sudo docker compose -f deploy/docker-compose.yml ps'
```

After a rollback the old code ignores `retired_at`, so rows retired by R1 / R3 count again, as they did before the update.
`/opt/ce/app` then holds the newer source; a later `build` would rebuild it, so re-extract the old tarball first if one is needed.

## 5. Backup

```bash
gcloud storage buckets create gs://prebell-pilot-7781-ce-backup --location asia-south1 --uniform-bucket-level-access \
  --public-access-prevention
# lifecycle: delete db/ objects older than 7 days
echo '{"rule":[{"action":{"type":"Delete"},"condition":{"age":7,"matchesPrefix":["db/"]}}]}' > /tmp/lc.json
gcloud storage buckets update gs://prebell-pilot-7781-ce-backup --lifecycle-file /tmp/lc.json
# on the VM: root cron, VM clock is UTC, 20:30 UTC = 02:00 IST
echo '30 20 * * * root CE_BUCKET=prebell-pilot-7781-ce-backup /opt/ce/app/deploy/backup.sh >> /var/log/ce-backup.log 2>&1' \
  | sudo tee /etc/cron.d/ce-backup
```

## 6. Roll back to the PC

1. Stop the VM engine: `VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml stop engine'`.
2. Bring the data back if the VM ran jobs: `VM --command 'cd /opt/ce/app && sudo docker compose -f deploy/docker-compose.yml exec -T postgres pg_dump -U ce -d ce_nse26 -Fc' > /tmp/ce_nse26.dump`,
   then on the PC `docker compose exec -T postgres dropdb -U ce ce_nse26 && docker compose exec -T postgres createdb -U ce ce_nse26 && docker compose exec -T postgres pg_restore -U ce -d ce_nse26 --no-owner < /tmp/ce_nse26.dump`,
   and `gcloud storage rsync --recursive gs://prebell-pilot-7781-ce-backup/blobs data/blobs` after a backup ran (blobs only grow).
3. On the PC: `pnpm db:up && pnpm ce --db ce_nse26 serve`.
4. Optional, to stop paying for compute: `gcloud compute instances stop ce-vm --zone asia-south1-a` (the disk is kept and still billed).
