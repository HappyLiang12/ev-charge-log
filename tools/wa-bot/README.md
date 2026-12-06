# EV Charge Log WhatsApp Sender

This service sends notifications from the `Notifications` outbox to exactly one
WhatsApp group. It does not read chats, register inbound handlers, sync history,
or send to any other JID.

## Install

1. `sudo useradd --system --home /var/lib/ev-wa-bot --shell /usr/sbin/nologin evwabot`
2. `sudo install -d -o evwabot -g evwabot /var/lib/ev-wa-bot/auth`
3. `sudo install -d /opt/ev-wa-bot`
4. Copy `package.json`, `package-lock.json`, `src/`, and `node_modules/` from `tools/wa-bot/` to `/opt/ev-wa-bot/`.
5. `sudo install -m 600 /dev/null /etc/ev-wa-bot.env`
6. Fill `WA_API_URL`, `RELAY_HMAC_SECRET`, and `WA_GROUP_JID` in `/etc/ev-wa-bot.env`.
7. `sudo install -m 644 ev-wa-bot.service /etc/systemd/system/ev-wa-bot.service`
8. `sudo systemctl daemon-reload && sudo systemctl enable --now ev-wa-bot`
9. Watch `journalctl -u ev-wa-bot -f` for the pairing QR.
10. Scan the QR with the main WhatsApp account.
11. Add the account to the temporary test group.
12. Set `WA_GROUP_JID` to that group's JID and restart the service.

## Safety

- `WA_GROUP_JID` must end in `@g.us`.
- The service has no inbound handler and disables history sync.
- Logs must not contain message bodies or other JIDs.
- Stop delivery with `sudo systemctl stop ev-wa-bot` or `waBot.enabled=false`.

## Local testing on a Mac

Phase 2 is verified on a Mac before anything touches the Pi. Auth state is never
copied between machines: each host pairs on its own.

1. Install dependencies once: `npm --prefix tools/wa-bot ci`.
2. Run the tests (they need no network, credentials, or group JID):
   `npm --prefix tools/wa-bot test`.
3. Export the environment locally. Use a throwaway auth directory so nothing is
   written outside the git-ignored paths:

   ```bash
   export WA_API_URL='<deployed web app URL>'
   export RELAY_HMAC_SECRET='<relay secret>'
   export WA_GROUP_JID='<temporary test group JID, ends in @g.us>'
   export WA_AUTH_DIR="$(mktemp -d)"
   npm --prefix tools/wa-bot start
   ```

   `WA_AUTH_DIR` is optional and exists for local runs only; when unset the
   service uses the Pi default `/var/lib/ev-wa-bot/auth` and creates it if
   missing. Keep a throwaway directory under `tools/wa-bot/auth/` or
   `tools/wa-bot/.auth/` if you prefer a stable path; both are git-ignored.
4. Leave `waBot.enabled=false` in the Sheet until pairing and the group check are
   done. With the flag off the poller fetches pending rows and sends nothing, so
   a Mac run is inert.
5. Only after the local run is clean, set `waBot.enabled=true` and test against a
   temporary test group you control. Never point a Mac run at the real family
   group, and never commit or paste a JID, secret, or auth file.

`npm --prefix tools/wa-bot test` also contains the isolation gate: it fails if
`src/index.mjs` gains an inbound handler, enables history sync or presence, adds a
second `sendMessage` call site, or stops passing `config.groupJid` to the poller.
