# AGENTS.md

Repository-specific instructions for AI agents working on EV Charge Log.

## Scope

This repo is a static frontend plus a Google Apps Script backend, Google Sheet storage, and a Raspberry Pi CCTV relay. Read `README.md` before changing behavior. Phase 1 (automatic start claim and the `Notifications` outbox) is implemented. The Phase 2 sender code is merged under `tools/wa-bot/`, but it is not deployed or enabled; do not start production group delivery until the Windows and Pi sender checks pass. The files under `docs/superpowers/specs/` and `docs/superpowers/plans/` are design history; they are useful context but are not proof of the current deployed state.

## Source of truth

- Architecture, setup, API, billing, CCTV, heartbeat, notification outbox, and known limits: `README.md`.
- Design decisions and historical plans: `docs/superpowers/specs/`, `docs/superpowers/plans/`.
- Current runtime data: the live Apps Script API and the Sheet. Treat both as shared production data.

## Required checks

Run from the repository root:

```bash
npm test
npm run test:relay
```

Use `npm ci` only when `node_modules` is missing. Do not add dependencies or install global tools without approval.

For a local UI preview:

```bash
PORT=8787 node test/dev-server.mjs
```

Open `http://127.0.0.1:8787/?owner=1` and `http://127.0.0.1:8787/?car=model3`.

## Verification expectations

Unit tests and static inspection are not UI proof. If a change is user-visible, verify the actual browser flow and report what was actually exercised.

### Backend and data

For read-only live checks, query the deployed API without printing credentials or private identifiers:

- `?owner=1`
- `?car=<id>`
- `?status=1`
- `?latest=1`
- `?latestImage=1`
- `?recordImage=<recordId>` when the record is inside `snapshotCoverage`

Useful invariants:

- Response envelope is `ok: true`.
- Record IDs and Tesla keys are unique.
- Completed records have positive kWh/duration and peak + off-peak equals kWh.
- Tesla start/end order and duration are consistent; for a live claim detected more than an hour after Tesla's plug-in time, compare duration against `startAt` + effective end, not `teslaStartAt`.
- `日期` and `時間` match `startAt` in Asia/Hong_Kong.
- Family payloads omit `evidenceUrl`, `suggestionEngine`, and `suggestionSnapshotId`.
- Latest snapshot age, `snapshotCoverage`, and live charger status are plausible for the current time.
- Bill allocation uses only assigned records inside the bill period, and bills stay unpublished when the period has unassigned sessions.

### Heartbeat and notification outbox

`heartbeatTick` is internal Apps Script. It has no public endpoint and no HMAC surface; never expose it or call it from the frontend. Verify it through an editor run, the execution log, and the Sheet.

- `HEARTBEAT_PLAN` is a Script Property holding JSON with `highHours`, `highMinutes`, and `lowMinutes`. Confirm those keys exist and the hours are plausible for Asia/Hong_Kong. Never print the whole property bag or any secret.
- `HEARTBEAT_LAST_CHECK_AT`, `HEARTBEAT_EPISODE`, and `HEARTBEAT_ATTEMPTED` are episode state. A manual `heartbeatTick` run consumes the one attempt for the current episode; do not use a manual run to retry a failed identification in the same episode.
- When an active episode transitions to idle, `heartbeatTick` reads one forced fresh `charger_live_status` (bypassing the 600-second cache), runs one full sync immediately to enqueue the end notification, and then evaluates the `charge_stopped` provisional; the 30-minute `scheduledSync` remains the fallback. A failed end sync or fresh status read is logged and must not make the trigger throw, and a failed fresh read creates no `charge_stopped` row.
- `outbox` returns only fresh `status=pending` rows and the `waBot.enabled` flag; pending rows older than 24 hours are marked `skipped` and excluded. `ackNotification` accepts `sent` or `failed`; a failed ack keeps the row `pending` until `attempts` reaches 3, then marks it `failed`.
- Both actions are HMAC-SHA256 signed with `RELAY_HMAC_SECRET` and reject a missing/invalid signature or a timestamp outside ±10 minutes. They are Pi-only, not family APIs.
- Notification invariants: `eventKey` is unique; a `start` row exists only after a `source=live` claim; `liveClaim` may ensure that start row for an open live claim, and `heartbeatTick` remains the background owner; an `end` row exists only when the same record already has a `start` row; a `charge_stopped` row exists only when exactly one open live claim has an existing `<recordId>:start` row and no `<recordId>:end` row; a `charge_stopped` row is written only from the forced fresh `charger_live_status` read when `wall_connector_state` is 4 or 5, and state 2 (unplugged), state 1, unknown state, or a failed fresh read writes no row; `charge_stopped` uses `eventKey` `<recordId>:stopped` and repeated ticks do not duplicate it; a state 2 unplug produces no WhatsApp provisional; a failed identification writes neither a claim nor a row; a failed start append leaves the claim and is retried by a later `liveClaim`/heartbeat; a session claimed or assigned after completion writes no `end` row; a stale pending row is marked `skipped` and never delivered.
- `liveClaim` and `heartbeatTick` identify only from a snapshot captured within `SNAPSHOT_MAX_AGE_MS_` (10 minutes); a missing or stale snapshot returns `no_snapshot`, writes no claim or notification, and does not consume the heartbeat episode attempt.
- Family and owner payloads never include notification rows.
- `waBot.enabled` defaults to `false` and has no effect until the sender is deployed; keep it `false` and expect pending rows until the owner approves Phase 2 delivery.

Do not treat the family UI filter as backend scope. Family unassigned payloads exclude archived records, but the server still returns unarchived unassigned rows to family clients and the UI applies the 30-day display window.

Historical unassigned records older than 30 days are expected to be archived, not deleted. Use `archiveOldUnassignedSessions(days)` from the Apps Script editor after explicit approval; it sets `archivedAt`, keeps the Log row and Tesla key, and removes the row from owner/family payloads and pending lists. Archived rows still count in bill-period validation.

### UI

Check the owner and family views with a real browser where possible:

- Page loads without console errors.
- Owner sync/rate/bill actions are disabled or enabled in the expected state.
- Family claim, live card, snapshot panel, and record thumbnails render correctly.
- The family view has no start button, and the owner QR encodes only `?car=<id>`.
- While charging, the family page makes at most one `liveClaim` attempt per load and shows the claim verdict in the hint.
- Network requests share one status/latest/snapshot call where expected and do not loop.
- Mobile layout has no horizontal scroll at the intended viewport.

If the UI could not be exercised, say so explicitly. Do not claim a visual check from tests alone.

## High-risk operations

These mutate shared state and require explicit user approval before running:

- Apps Script deployment or version changes.
- `installHeartbeat`, `removeHeartbeat`, and any manual `heartbeatTick` run (trigger changes and episode state).
- `sync`, `claim`, `liveClaim`, `assign`, `reassign`, `delete`, `ignore`, bill save, bill publish, `archiveOldUnassignedSessions`.
- `ackNotification`, and any direct `Notifications`, `Config` (`waBot.enabled`), or heartbeat Script Property write.
- Any direct Sheet, Drive, or Script Property write.
- Pushing, merging, force-pushing, or changing shared CI/CD configuration.

When authorized, verify the actual result afterward: API response, Sheet row, Drive artifact, and UI state as applicable. Do not use a failed response as evidence that nothing was written; re-read the state first.

## Apps Script deployment

Deployment is separate from saving code and from merging the frontend PR. Saving Apps Script code does not update the deployed web app.

Before deploying:

1. Pull `main` and run the required tests.
2. Compare the live project file list with `apps-script/*.gs`: `Code.gs`, `Logic.gs`, `Rates.gs`, `SheetRepo.gs`, `Tesla.gs`, `Vision.gs`. The live project currently uses `Rate.gs`; do not assume file names, contents, or topology match the repo.
3. Confirm every global called by the changed code exists in the live project. In particular, `plateIdentify_` and `vlmIdentify_` live in `Vision.gs`.
4. If the live project lacks `Vision.gs`, add it before deploying `Code.gs`. Never replace `Code.gs` with the repo copy while the live file contains extra inline functions that are not available in another live file.
5. A live `Code.gs` size or content mismatch is a stop signal. Reconcile the extra code before overwriting.
6. Save, then use Deploy -> Manage deployments -> Edit the active deployment -> Version: New version. Keep the same deployment URL.

Apps Script does not fail deployment when a global function is missing; it fails only when that code path runs. A deploy can therefore look healthy while `liveClaim` or `identify` is broken.

After deploying:

- Verify the new version number and that the deployment URL is unchanged.
- Read `?owner=1`, `?car=<id>`, `?status=1`, `?latest=1` with a cache-buster, and `?latestImage=1`.
- POST `liveClaim` while the charger is charging and inspect the response body. `{ ok: false, ... }` is a failure even when the UI looks connected.
- Run `identify` where authorized.
- Run `archiveOldUnassignedSessions(days)` idempotently where authorized.
- Reload the owner and family UI, then check console errors, live card, snapshot panel, and claim hint.

If any post-deploy path was not exercised, mark it NOT RUN with the reason.

## Phase 1 deployment and live verification

Do not deploy or install triggers without explicit owner approval. The Phase 1 procedure is:

1. Verify the live Apps Script file list includes `Heartbeat.gs`, `Vision.gs`, `Rates.gs`, `Code.gs`, `Logic.gs`, `SheetRepo.gs`, and `Tesla.gs`.
2. Deploy a new version on the active deployment and keep the URL.
3. Run `installHeartbeat()` once from the editor and confirm `HEARTBEAT_PLAN` has `highHours`, `highMinutes`, and `lowMinutes`.
4. Deploy the frontend.

Live verification (record actual results, not expectations):

- The family page has no start button, and the QR encodes only `?car=<id>`.
- While charging, one `heartbeatTick` creates one live claim and one `start` Notifications row; a second tick in the same episode creates no duplicate.
- While plugged with charging stopped (`wall_connector_state` 4/5) and one open live claim, one `heartbeatTick` creates one `charge_stopped` Notifications row for exactly one WhatsApp provisional (delivery still requires an enabled sender); a second tick in the same episode creates no duplicate.
- Unplugging (state 2) creates no `charge_stopped` row and no WhatsApp provisional.
- `outbox` with a valid signature returns the pending row; an invalid signature is rejected.
- Completing and syncing the session creates one `end` row with kWh and cost; after a `charge_stopped` provisional this remains one final settlement row, not a second provisional.
- A failed identification creates no claim and no notification.
- `vision.engine=off` creates no claim and calls no provider.

Freeze the plan after verification. Do not deploy or enable the Phase 2 sender until the owner accepts the Phase 1 results and the Windows/Pi sender checks. Phase 1 does not install Baileys, set a group JID, or enable `waBot.enabled`.

## WhatsApp isolation (Phase 2)

Phase 2 is a send-only notifier for exactly one WhatsApp group. These rules are binding when that work starts:

- One group JID in `WA_GROUP_JID`, ending in `@g.us`, validated at startup. Every send goes through `sendToConfiguredGroup()`, which rejects any other JID; no other `sendMessage` call site is allowed.
- No inbound handler: no `messages.upsert`, no `messages.update`, no commands, and no reading or storing chat content from any chat.
- No history sync: `syncFullHistory: false` and `shouldSyncHistoryMessage: () => false`. Presence stays offline (`markOnlineOnConnect: false`).
- No other WhatsApp operations: no group metadata or participant changes, no contact/profile/status reads, no receipts, no reactions, and no other JIDs.
- Logs contain only notification id, type, status, and error class; never chat content, message bodies, or group/JID values.
- Kill switch: `waBot.enabled=false` plus `systemctl stop ev-wa-bot`.
- The group JID, Baileys auth state, and HMAC secret stay on the Pi; never commit or print them.
- Residual risk: Baileys on the main number is a linked device and cannot guarantee account-level metadata isolation; a ban can affect the personal account. Strict isolation needs a secondary number, which is not the selected MVP.
- Superseded bill rows: when an allocation changes, `publishBill` adds a new pending `bill` row and the older pending row stays. If the sender is down and is re-enabled within the 24-hour window, both rows can deliver until the stale gate marks one `skipped`. Before enabling Phase 2, inspect and resolve leftover pending rows; a disabled sender does not cancel them.
- Unauthenticated broadcast trigger: `publishBill` has no authentication beyond the capability URL, like the rest of the API. Once the sender is enabled, anyone with the owner URL can publish a bill and trigger a group broadcast. Treat this as a Phase 2 acceptance risk, not a code change; decide whether the exposure is acceptable and keep the owner URL private before delivery starts.

## Adding a reference photo

Official helpers live in `apps-script/Code.gs`:

- `addCarPhotoFromSnapshot_(carId, snapshotId, lighting, view)`
- `addCarPhotoFromFile_(carId, fileId, lighting, view)`

Use the Apps Script editor to run one of these helpers. Both copy the image into the private `EV Charge References` Drive folder, so snapshot retention cannot remove it. Do not point `CarPhotos.fileId` at a file in `EV Charge Snapshots`; that file expires.

`CarPhotos` values:

- `lighting`: `day`, `night`, or `any`
- `view`: `front`, `rear`, `side`, or `any`
- `active`: true
- `createdAt`: ISO timestamp

Always write by header name, not by fixed column position. The live sheet order can differ from the README's prose order, and `appendCarPhoto_` is header-driven.

Verification after adding a reference:

- The file exists in `EV Charge References` with a stable name such as `ref-<car>-<lighting>-<view>-<snapshotId>.jpg`.
- The `CarPhotos` row has the correct car, file ID, lighting, view, and active state.
- `readCarPhotos_()` returns the active row.
- No temporary Apps Script file, helper function, or unsaved edit remains.
- The deployed Apps Script version did not change unless deployment was explicitly approved.

## Secrets and privacy

- Never commit, print, or paste Sheet IDs, Script Property values, Tesla credentials, API keys, HMAC secrets, WhatsApp group JIDs, Baileys auth state, or private Drive file IDs.
- Keep the owner URL private. The app has capability URLs, not accounts.
- Family links must not receive private Drive metadata or engine internals.
- Snapshot images stay in the private Drive folder and are served through the Apps Script proxy.

## Current known traps

- `?latest=1` must not return `driveUrl` or `driveFileId`; family clients receive only id, capture time, dimensions, and crop.
- Family and owner payloads must not include `Notifications` rows; `outbox`/`ackNotification` are signed Pi interfaces, not family APIs.
- `waBot.enabled` defaults to `false` and has no effect until the sender is deployed; keep it `false` and expect pending rows until the owner approves Phase 2 delivery.
- `heartbeatTick` makes one identification attempt per charging episode. Running it by hand sets `HEARTBEAT_ATTEMPTED`, so it cannot be used to retry a failure in the same episode.
- `heartbeatTick` never runs plate OCR; only a reference-photo VLM match can auto-claim. `vision.engine=off` disables both heartbeat and sync identification.
- Tesla `charge_start_time` can be the plug-in time. A live claim detected more than an hour later is used as the effective start; the end and peak split are computed from that start, while `teslaStartAt` keeps the Tesla plug-in time.
- Record images and identification candidates prefer the first snapshot at or after the effective session start; pre-session frames are only a fallback when no post-start frame exists. The LLM receives the same post-start candidate ordering.
- The Sheet is link-shared by owner choice; it contains plates, feedback, and private evidence links.
- Saving Apps Script code does not deploy a new version.
- The live Apps Script project can drift from the repo. A missing `Vision.gs` or an inline copy of its functions in `Code.gs` does not fail deployment; it fails at runtime when `liveClaim` or `identify` runs.
- A temporary helper used in the Apps Script editor must be deleted and verified absent before finishing.
- Old unassigned records and camera coverage are separate concepts; a record can be old but still have snapshot coverage, or recent but outside camera history.
- `publishBill` enqueues a bill notification only after the publish gate passes. Re-publishing the same allocation does not create a second row; failed or skipped rows are reset to pending for retry.
- The bill message includes every active car, including zero usage, and has no percentage, total, or payment link. `waBot.enabled` must stay `false` until Phase 2 delivery is approved.
- The family and owner month selectors no longer offer "all months". Do not reintroduce it: it double-counts bill and month options.
- Bill periods use `YYYY 年 M 月 D 日 – M 月 D 日` with both years shown on a year boundary.
- The notification payload is not a place for Drive IDs, Sheet IDs, HMAC secrets, group JIDs, or payment links. Family payloads still exclude all Notifications rows.
- A future AI bot is a separate Phase 3 design; this sender remains send-only with no inbound handlers.

## Definition of done

- Relevant tests pass, with output actually inspected.
- The repository has no unintended changes or scratch files.
- Required read-only live checks and UI checks are completed, or explicitly marked NOT RUN with the reason.
- Phase 1 live checks are completed and recorded, or explicitly marked NOT RUN with the reason; Phase 2 is not started without owner acceptance.
- No shared-state mutation was performed without approval.
- The final report separates measured facts from assumptions.
