# Pharmacy WhatsApp Desk

A self-hosted WhatsApp team inbox for a pharmacy. Staff share one board of customer conversations as tickets, with
tasks, saved replies, shortage follow-up, several WhatsApp numbers and device notifications. The interface is Arabic,
right to left. It runs on one PC with an embedded database, or on a server with Docker and PostgreSQL.

> **Before you use it.** This project is not affiliated with or endorsed by WhatsApp or Meta. It connects through
> [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial library that acts as a linked device. WhatsApp
> may restrict or ban numbers that use unofficial clients. Test with a spare number first, and do not use it for bulk
> or unsolicited messages. Customer conversations are private data: you are responsible for protecting them and for
> following the laws that apply to you.

Licensed under the [MIT License](LICENSE). Bundled third-party files keep their own licences: see
`web/heroui-LICENSE.txt`, `web/icons-LICENSE.txt` and `web/plex-arabic-OFL.txt`.

## Staff board

Set `API_TOKEN` to a random token. When starting with a database that has no admin, set `ADMIN_USERNAME` and
`ADMIN_PASSWORD` in the environment or your local `.env`. Usernames are case-insensitive and accept letters,
numbers, underscores, and hyphens. Run `npm ci`, `npm run build`, and `npm start`, then open
`http://127.0.0.1:3000/`. Sign in as the new admin and use **إدارة الفريق** to add staff accounts and manage saved
replies. The bootstrap settings can be removed after the admin is created. Changing them does not change an
existing account. `APP_PASSWORD` has been removed. Existing tickets and messages migrate on startup, and staff
sessions last 12 hours and survive a restart.

To serve staff on the LAN directly, set `HOST=0.0.0.0` and use the server address on their browsers. For HTTPS
termination, set `APP_TRUST_PROXY` to the immediate reverse proxy's address or CIDR. Forward the original
`Host` and set `X-Forwarded-Proto` to the external scheme. Allow streaming on `/api/events` through the proxy.

`CHANNEL_LABEL` controls the name shown on cards and in the connection banner. The Done column uses the pharmacy's Cairo calendar day.

## Pair WhatsApp and test the script API

1. Install Node.js 24 or later on the server or a current Windows PC. Run `npm ci`. Copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell or `cp .env.example .env` in Bash). Generate a token with `node -p "require('node:crypto').randomBytes(32).toString('hex')"` and paste it into `API_TOKEN`. Leave `DATABASE_URL` empty to use local PGlite.
2. Follow the startup instructions above. Log in to the board, then open [the local QR endpoint](http://127.0.0.1:3000/qr) on the server. The QR endpoint also accepts the API token and the terminal prints the current QR.
3. On the spare test phone, open **WhatsApp → Linked devices → Link a device** and scan the QR. Restarting the service reuses the login in `AUTH_DIR`. If WhatsApp unlinks the device, stop the service, move the old auth directory aside, and restart to get a fresh QR.
4. From another phone, send a text to the linked test number. Paste your token below and check for an incoming row. The latest messages appear first. The same token works for `GET /health`, which reports the connection state.
5. Reply using the `customer_wa_id` from that row. It can be an international phone number or an identifier ending in `@lid`. A successful reply returns HTTP 201 and the stored outgoing row.

### Bash or Git Bash

```bash
TOKEN='paste-your-api-token'
curl -fsS -H "Authorization: Bearer $TOKEN" 'http://127.0.0.1:3000/messages?limit=50'
curl -fsS -X POST 'http://127.0.0.1:3000/send' \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data '{"to":"15550100123","text":"Reply from the test desk"}'
```

### PowerShell

```powershell
$headers = @{ Authorization = 'Bearer paste-your-api-token' }
Invoke-RestMethod -Uri 'http://127.0.0.1:3000/messages?limit=50' -Headers $headers
$body = @{ to = '15550100123'; text = 'Reply from the test desk' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3000/send' -Headers $headers -ContentType 'application/json' -Body $body
```

Run `npm test` for automated checks with the fake adapter and PGlite. The phone steps verify the live link.

Use one service instance per auth directory and keep `CHANNEL_ID` stable so existing rows stay visible. Staff send through the ticket reply box and scripts send through `POST /send`. If WhatsApp accepts a send and the database write fails, the script API returns the WhatsApp message ID with the storage error. Check delivery before retrying.

## Deploy to a server

1. Rent a Linux server with a public IPv4 address. Open inbound TCP ports 80 and 443 in the provider's firewall and on the server. Point your hostname's DNS at the server. For a free hostname, append `.sslip.io` to the server's public IP. For example, use `203.0.113.10.sslip.io` for a server at `203.0.113.10`. [sslip.io DNS and TLS](https://sslip.io/)
2. Install Docker Engine and the Docker Compose plugin for your Linux distribution. [Docker installation guide](https://docs.docker.com/engine/install/)
3. Copy this repository to the server and open a terminal in that folder. Run `cp .env.example .env` and fill in the settings below. Generate each random secret separately with `openssl rand -hex 32`.
4. Generate Web Push keys. On the server, first fill in `DOMAIN`, `API_TOKEN`, and `POSTGRES_PASSWORD`. Then run the following commands and paste the printed public and private keys into `.env`. Keep the same keys across restarts.

   ```bash
   docker compose build app
   docker compose run --rm --no-deps app ./node_modules/.bin/web-push generate-vapid-keys
   ```

   On a PC that already ran `npm ci`, the command is `npx --no-install web-push generate-vapid-keys`.

5. If moving existing PC data, follow **Move existing PC data** below before starting the app. Then run `docker compose up -d`. Caddy obtains and renews the HTTPS certificate through Let's Encrypt. Give it a moment and open `https://DOMAIN`, replacing `DOMAIN` with your hostname. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)
6. Sign in as the admin and open `https://DOMAIN/qr`. Scan once in **WhatsApp → Linked devices → Link a device**. After pairing, the app reuses the login in the WhatsApp volume.
7. On Android, open `https://DOMAIN` in Chrome, then choose **⋮ → Add to Home screen** (some versions say **Install app**). Open the app, sign in, turn on **التنبيهات على الجهاز ده**, and allow notifications when asked. Repeat on each device that should receive alerts. The switch also works in supported desktop browsers over HTTPS. Signing out turns off push for that browser.

### Settings in `.env`

| Variable | Value |
| --- | --- |
| `DOMAIN` | Public hostname such as `desk.example.com` or your `IP.sslip.io`. Enter the hostname without `https://` or a trailing slash. |
| `API_TOKEN` | Random hex secret for the script API. |
| `POSTGRES_PASSWORD` | A different random hex secret for PostgreSQL. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | First admin's credentials for a fresh database. When moving existing data, sign in with the existing admin. Single-quote values containing literal dollar signs in `.env`. |
| `CHANNEL_ID`, `CHANNEL_LABEL` | The channel's stable ID and its label on the board. Copy the PC's existing ID when moving data. The default ID is `wa-test`. |
| `VAPID_SUBJECT` | Contact address such as `mailto:helper@example.com`. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | The generated key pair. Leave both blank to disable device push. |
| `CADDY_SUBNET`, `CADDY_IP` | Optional pair for an overlapping Docker network. Use an unused private subnet and an address in it. Defaults are `172.30.237.0/29` and `172.30.237.2`. |
| `HOST`, `PORT`, `APP_TRUST_PROXY`, `AUTH_DIR`, `DATA_DIR`, `DATABASE_URL` | Local `npm start` settings. Compose sets its own bind, proxy, auth volume, and database. Leave the example values for a Compose deployment. |

### Move existing PC data

1. Stop the old app on the PC before exporting. In a copy of this repository there, run `npm ci`. Then run `npm run move-data -- "F:/path/to/old/data/pglite" pharmacy-move.sql`. Replace the source path with the old app's `DATA_DIR` (usually `data/pglite` inside its old folder).
2. Copy `pharmacy-move.sql` privately to the server's repo folder. In a fresh deployment, start PostgreSQL and import the file before starting the app. The import is one transaction and stops on an error. It expects an empty database.

   ```bash
   docker compose up -d --wait postgres
   docker compose exec -T postgres psql -U whatsapp -d whatsapp -X -1 -v ON_ERROR_STOP=1 -f - < pharmacy-move.sql
   ```

3. Run `docker compose up -d`, sign in with the existing admin, and verify the tickets, users, tasks, and shortages. Pair WhatsApp on the server as above. Keep the old data directory until you've checked the move. The export contains private data and account credentials in hashed form. Keep it outside shared folders and version control.

### Backups and restore

After startup, the backup container makes a dated backup once per UTC day and retains 14 days in the `backups` volume. Every backup includes a PostgreSQL dump and the WhatsApp login files. The volume is on the server. To keep a copy elsewhere, run `docker compose cp backup:/backups/YYYY-MM-DD ./backups/` after creating the local `backups` folder. Keep exported backups private.

To restore a dated backup on the same Compose deployment, run these commands from the repo folder. Replace `YYYY-MM-DD` with the date to restore. This replaces the current database contents and WhatsApp login with the selected backup.

```bash
docker compose stop backup app
docker compose run --rm --no-deps backup restore YYYY-MM-DD
docker compose up -d
```
