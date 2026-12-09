# EV Charge Log WhatsApp Sender

This service sends notifications from the `Notifications` outbox to exactly one
WhatsApp group. It does not read chats, register inbound handlers, sync history,
or send to any other JID.

## Install

1. `sudo useradd --system --home /var/lib/ev-wa-bot --shell /usr/sbin/nologin evwabot`
2. `sudo install -d -o evwabot -g evwabot /var/lib/ev-wa-bot/auth`
3. `sudo install -d -o evwabot -g evwabot /opt/ev-wa-bot`
4. Copy `package.json`, `package-lock.json`, and `src/` from `tools/wa-bot/` to
   `/opt/ev-wa-bot/`, then install dependencies on the Pi as the service user:

   ```bash
   sudo chown -R evwabot:evwabot /opt/ev-wa-bot
   sudo -u evwabot sh -c 'cd /opt/ev-wa-bot && npm ci --omit=dev'
   ```

   Do not copy `node_modules/` from a macOS checkout: its native binaries target
   the wrong OS and CPU, and a root-owned tree is not readable by `evwabot`.
5. `sudo install -m 600 /dev/null /etc/ev-wa-bot.env`
6. Fill `WA_API_URL`, `RELAY_HMAC_SECRET`, and `WA_GROUP_JID` in `/etc/ev-wa-bot.env`.
7. `sudo install -m 644 ev-wa-bot.service /etc/systemd/system/ev-wa-bot.service`
8. `sudo systemctl daemon-reload && sudo systemctl enable --now ev-wa-bot`
9. Watch `journalctl -u ev-wa-bot -f` for the pairing QR.
10. Scan the QR with the main WhatsApp account.
11. Add the account to the temporary test group.
12. Set `WA_GROUP_JID` to that group's JID and restart the service.

### Pairing code (optional)

If a QR is hard to scan, set `WA_PAIR_PHONE` in the environment to the
international phone digits (country code, no `+`). On the first unregistered
start the service prints an 8-digit pairing code instead of a QR. Enter it from
WhatsApp → Linked Devices → Link with phone number. Remove `WA_PAIR_PHONE` and
restart after pairing; a registered auth directory ignores it.

The outbox has no lease: **exactly one sender may be paired and running at a
time**. Stop the Mac sender before starting the Pi sender (and vice versa);
two live senders would both post the same pending rows and duplicate every
message in the group.

The unit sets `UMask=0077`; `index.mjs` creates the auth directory with mode
`0700` and re-applies `0700` on every start, so a pre-existing directory is
hardened too and the Baileys auth files are never group- or world-readable.

The poller starts only after the socket reports `connection === 'open'`, so a
row is never sent or acked while offline. On close the service waits for the
latest creds write (Baileys emits status 515 right after pairing), logs only the
numeric status code, and exits so systemd restarts it.

## Safety

- `WA_GROUP_JID` must end in `@g.us`.
- The service has no inbound handler and disables history sync.
- Logs must not contain message bodies or other JIDs. The Baileys logger is
  silent, so only this service's own sanitized `console.error` lines reach the
  journal.
- Stop delivery with `sudo systemctl stop ev-wa-bot` or `waBot.enabled=false`.
- Residual risk: Baileys on the main number is a linked device and cannot
  guarantee account-level metadata isolation. WhatsApp can ban the personal
  account; strict isolation would need a secondary number, which this MVP does
  not use.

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
6. Stop the Mac sender (Ctrl-C) before pairing or starting the Pi sender. Only
   one sender may run at a time; the outbox has no lease and two senders would
   duplicate messages.

`npm --prefix tools/wa-bot test` also contains the isolation gate. It reads
every `src/*.mjs` module and fails if any module registers an inbound handler,
enables history sync or presence, adds a non-send WhatsApp operation (group
metadata, profile/picture, receipts, reactions, `chatModify`, `logout`, ...),
adds a second `sendMessage` call site, registers any `ev.on` event other than
`creds.update` and `connection.update`, starts the poller before the connection
opens, exits on close without awaiting the saved creds, uses a non-silent
Baileys logger, or stops passing `config.groupJid` to the poller.

## Container image and homelab Tier 1

`Dockerfile` builds the sender for a 24/7 Tier 1 stack. The image sets
`WA_AUTH_DIR=/data/auth` and its entrypoint sources `/data/.env` when present,
so secrets and Baileys auth stay outside the image.

1. Build the image through homelab Path A:
   `local_app_build(name="ev-wa-bot", repo_url="https://github.com/HappyLiang12/ev-charge-log.git", ref="<ref>", dockerfile_path="tools/wa-bot/Dockerfile", context_dir="tools/wa-bot", tag="dev")`.
   `local_app_build` normalizes Docker build-context text files to LF and
   fails before Docker if CRLF remains.
2. On HAPPY, keep the mounted data at `C:\homelab\data\ev-wa-bot`:
   - `.env` with `WA_API_URL`, `RELAY_HMAC_SECRET`, and `WA_GROUP_JID`
   - `auth/` copied from the existing sender, or a fresh pairing
3. Deploy with homelab `local_app_deploy(name="ev-wa-bot", image="homelab/ev-wa-bot:dev", pull_policy="never", volumes=["C:\\homelab\\data\\ev-wa-bot:/data"])`.
4. Stop the old Windows/Mac/Pi sender before starting the container; only one
   sender may run. Watch `local_app_logs(name="ev-wa-bot")` for the pairing QR.
5. Keep `waBot.enabled=false` until the owner approves Phase 2 delivery.
