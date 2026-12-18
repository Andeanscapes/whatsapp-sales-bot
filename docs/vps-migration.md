# Production on a VPS (Vultr) — setup, migration and operations

Production moved off the Raspberry Pi on 2026-11-30 after its SD card failed
(`mmc0: Card stuck being busy`, root filesystem hung, bot stopped writing at
2026-11-29 13:02Z). The deploy is the same Docker setup (`compose.yml`,
`scripts/docker-up.sh`, SQLite in the `andean-whatsapp-bot-data` volume, Cloudflare
Tunnel container). No code changes are needed to run it on a VPS.

| Item | Value |
|---|---|
| Provider / plan | Vultr Cloud Compute `vc2-1c-1gb` (1 vCPU, 1 GB, 25 GB), Mexico City |
| OS | Ubuntu 24.04 LTS |
| Cost | ~USD 6/month (USD 5 + 20% automatic daily backups) |
| Repo path | `/opt/andean-whatsapp-bot/whatsapp-sales-bot` |
| Access | SSH keys only, over Tailscale (`andean-bot`) |
| Off-server backups | Private R2 bucket `andean-bot-backups`, daily, 30 days |

## 1. Server setup (once)

1. Vultr: account with 2FA, add `~/.ssh/id_ed25519.pub`, deploy the plan above with
   **Auto Backups: daily** and hostname `andean-bot`.
2. Read-only deploy key (the repo is private), as root on the server:
   ```bash
   ssh-keygen -t ed25519 -N "" -f /root/.ssh/github_deploy -C andean-bot-deploy
   cat /root/.ssh/github_deploy.pub   # GitHub → repo Settings → Deploy keys → Add (read-only)
   printf 'Host github.com\n  IdentityFile /root/.ssh/github_deploy\n  IdentitiesOnly yes\n' >> /root/.ssh/config
   git clone git@github.com:Andeanscapes/whatsapp-sales-bot.git /opt/andean-whatsapp-bot/whatsapp-sales-bot
   ```
3. Install:
   ```bash
   cd /opt/andean-whatsapp-bot/whatsapp-sales-bot && git checkout master
   bash deploy/install-vps.sh <user>
   tailscale up --hostname=andean-bot      # open the printed link
   ```
   Then move the deploy key to the admin user so `git pull` works without root:
   ```bash
   install -m 600 -o <user> -g <user> /root/.ssh/github_deploy /home/<user>/.ssh/github_deploy
   printf 'Host github.com\n  IdentityFile ~/.ssh/github_deploy\n  IdentitiesOnly yes\n' >> /home/<user>/.ssh/config
   chown <user>:<user> /home/<user>/.ssh/config
   ```
   From now on: `ssh <user>@andean-bot`. Root and password logins are disabled.
4. Config (from the Mac):
   ```bash
   scp .env.prod <user>@andean-bot:/opt/andean-whatsapp-bot/whatsapp-sales-bot/.env.prod
   ```
   On the server: `chmod 600 .env.prod`, set `APP_VERSION`. Create `.env.backup`
   (`chmod 600`) with the `BACKUP_R2_*` values described in `deploy/backup-to-r2.sh`.
   The token must be an R2 *Object Read & Write* token scoped to the private bucket
   only. Never use the public CDN bucket (`andean-app-dev`): backups contain PII.
5. Build without starting: `bash scripts/docker-up.sh --build-only`.

## 2. Data migration (cutover)

Never run two bots at once: both would share the tunnel and Telegram token, split
webhooks, fight over `getUpdates` and could double-send follow-ups.

1. Old host — final copy, stop, disable Docker:
   ```bash
   cd /opt/andean-whatsapp-bot/whatsapp-sales-bot
   dc() { docker compose -p andean-whatsapp-bot --env-file .env.prod "$@"; }
   dc exec -T app sqlite3 /data/bot.sqlite ".backup /data/final.sqlite"
   dc cp app:/data/final.sqlite ~/final.sqlite
   dc down
   sudo systemctl disable --now docker docker.socket
   ```
2. Mac — copy and verify (`ok` required):
   ```bash
   scp <user>@<old-host>:~/final.sqlite ~/andean-rescue/
   sqlite3 ~/andean-rescue/final.sqlite "pragma quick_check;"
   scp ~/andean-rescue/final.sqlite <user>@andean-bot:/tmp/bot.sqlite
   ```
3. New server — load the volume, then start. The app runs as uid 1000 (`node`).
   ```bash
   docker volume create andean-whatsapp-bot-data
   docker run --rm -v andean-whatsapp-bot-data:/data -v /tmp:/in alpine:3.24 \
     sh -c "cp /in/bot.sqlite /data/bot.sqlite && chown -R 1000:1000 /data && chmod 700 /data && chmod 600 /data/bot.sqlite"
   rm /tmp/bot.sqlite
   cd /opt/andean-whatsapp-bot/whatsapp-sales-bot && bash scripts/docker-up.sh --no-logs
   ```
   `/data` itself must be owned by uid 1000: a volume created by hand and first
   mounted by another image stays root-owned, and the app then crash-loops on
   `EPERM: operation not permitted, chmod '/data'` (`migrate.ts`). The `chown -R`
   above covers it.
   `migrate()` adds new tables on first boot; existing rows are untouched. Same
   tunnel token, so the public webhook URL and the Meta config do not change.

## 3. Verify

- Telegram: green startup notice, `/status`, `/errors` (empty), `/lead <recent
  customer>` shows history and photos, `/followupdigest`.
- A WhatsApp message from a test phone gets a reply.
- `bash deploy/backup-to-r2.sh` succeeds and the object appears in R2, then
  `bash deploy/backup-to-r2.sh --install-cron` and `crontab -l`.

## 4. Rollback (only before the old host is powered off)

New server: `docker compose -p andean-whatsapp-bot --env-file .env.prod down`.
Old host: `sudo systemctl enable --now docker` then `dc up -d`. It resumes with the
data it had at the final copy; anything received on the new server since then is
only in the new volume.

## 5. Operations

- Update: `cd /opt/andean-whatsapp-bot/whatsapp-sales-bot && git pull && bash scripts/docker-up.sh --no-logs`
- New env keys are never pulled: `.env.prod` lives only on the server. Before the update
  that ships a new key, compare it with `.env.example` and edit the server file. For the
  LLM routing release: `OPENAI_API_KEY` (optional: only for `/llmuse` or an experiment),
  `LLM_PRIMARY_MODEL`, `LLM_ANALYZER_MODEL`, `LLM_FOLLOWUP_MODEL`, `LLM_FALLBACK_MODEL` = `deepseek`,
  `OPENAI_DAILY_BUDGET_USD=3.00`, `OPENAI_MONTHLY_BUDGET_USD=85.00`,
  `DAILY_AI_BUDGET_USD=5.00`, `MONTHLY_AI_BUDGET_USD=110.00`, the `LLM_*` timeout and
  experiment keys. DeepSeek is the default; the bot never needs an OpenAI key to run.
  Then `/llmhealth` and `/llmstatus` in Telegram.
  (takes a local backup before restarting).
- Logs: `docker compose -p andean-whatsapp-bot --env-file .env.prod logs --tail 200 app`.
- Restore a backup: download the `.gz` from R2 (or `/var/backups/andean-whatsapp-bot`),
  `gunzip`, `pragma quick_check`, then load it as in §2.3 with the bot stopped.
- 1 GB RAM is tight only while building; the 2 GB swap covers it. If builds still
  fail, resize the plan to 2 GB in the Vultr console.
