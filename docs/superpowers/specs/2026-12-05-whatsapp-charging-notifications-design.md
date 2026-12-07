# WhatsApp Charging Notifications and Automatic Start Claim Design

**Date:** 2026-12-05
**Status:** Approved for implementation
**Related:** `AGENTS.md`, `README.md`, CCTV evidence/identification design

## 1. Goal

Remove the manual "開始充電" action as the primary attribution path. When the Wall Connector starts charging, the Apps Script backend automatically identifies the car from the latest CCTV crop, creates a live claim, and sends a WhatsApp group notification:

- Start: `🚗 Vigo 開始充電（22:31）`
- End: `✅ Vigo 完成（15:59）：25.3 kWh，HK$35.88`

The family keeps using the existing app for history, claims, and corrections. WhatsApp is a notification surface, not a second record store.

## 2. Non-goals

- No inbound WhatsApp logging, receipt upload, `del`/`last` commands, or group commands.
- No parking-slot occupancy detection or pinned "who is parking" message.
- No WhatsApp Cloud API; group support requires the unofficial Baileys protocol.
- No manual start button, manual-start QR behavior, or new manual-start API.
- No automatic matching from plate/VLM without the existing confidence and policy gates.
- No notification for a session that was never identified at start and is only claimed after completion.

## 3. Current State and Constraints

| Area | Current state | Constraint |
| --- | --- | --- |
| Charger status | Apps Script calls Tesla `charger_live_status`; cache TTL is 600 seconds | Polling cannot detect a start faster than about 10–11 minutes |
| Identification | DeepSeek VLM directly against `CarPhotos`; no plate OCR for heartbeat | A VLM match without references stays a suggestion; this design uses evidence-backed matches only. `vision.engine=off` disables heartbeat identification. |
| Snapshots | Pi uploads a crop every 5 minutes | Heartbeat uses the latest available crop |
| Manual start | Family button, `append` API, QR `?car=<id>&start=1` | Removed by this design; historical `source=manual` rows remain readable |
| WhatsApp | No integration today | Group support requires a long-running Baileys session |
| Pi | Pi 3B runs the existing Python relay | Pi also hosts the WhatsApp sender; it does not trigger identification |

## 4. Architecture

```mermaid
flowchart LR
  WC[Tesla Wall Connector] --> AS[Apps Script]
  CAM[Pi relay / CCTV crop] --> AS
  AS -->|heartbeatTick| ID[DeepSeek VLM]
  ID -->|matched| CLAIM[live claim + Notifications start]
  AS -->|sync completed| END[Notifications end]
  CLAIM --> OUT[(Notifications tab)]
  END --> OUT
  OUT -->|poll 30-60s| BOT[Pi Baileys sender]
  BOT --> GROUP[WhatsApp family group]
```

| Component | Responsibility |
| --- | --- |
| Apps Script `heartbeatTick` | Time-driven start detection, identification, auto-claim, notification enqueue |
| Apps Script `scheduledSync` | Existing Tesla sync; enqueues end notification when a started record completes |
| `Notifications` Sheet tab | Durable outbox and audit trail |
| Pi `ev-wa-bot` | Baileys session, outbox polling, WhatsApp group delivery, retries |
| `AGENTS.md` / README | Operational rules and deployment/verification gates |

## 5. Start Detection and Adaptive Polling

`installHeartbeat()` installs one time-driven trigger:

```text
heartbeatTick() every 1 minute
```

Every tick:

1. Read the current HKT hour and `HEARTBEAT_PLAN`.
2. If the hour is high-frequency and the last status check was under 1 minute ago, return.
3. If the hour is low-frequency and the last status check was under 30 minutes ago, return.
4. Call `chargerLiveStatus_()`.
5. If not charging, reset the episode state and return.
6. If charging and this is a new charging episode, perform one identification attempt.
7. If identification fails, mark the episode attempted and send nothing.

The trigger is a poller, not an event listener. The 600-second status cache means high-frequency polling still makes at most one Tesla request about every 10 minutes.

### Plan calculation

`heartbeatPlan_()` uses `Log` rows from the last 90 days:

- Include all non-legacy start records, including archived rows and unassigned rows.
- Convert `startAt` to Asia/Hong_Kong.
- Count starts per HKT hour.
- `mean = totalStarts / 24`
- `threshold = max(3, mean * 1.5)`
- High hours are hours meeting the threshold, sorted by count, capped at six.
- If fewer than 20 starts exist, use the default high hours `09,21,22,23`.
- Store the result as JSON in Script Property `HEARTBEAT_PLAN`.
- Recalculate when the stored plan is missing or older than 24 hours (checked at the start of every tick, not on a separate daily job) and in `installHeartbeat()`. Sync does not refresh the plan.

Example plan:

```json
{
  "version": 1,
  "updatedAt": "2026-12-05T12:00:00.000Z",
  "sampleStarts": 68,
  "highHours": [9, 21, 22, 23],
  "highMinutes": 1,
  "lowMinutes": 30
}
```

The current 68 assigned records put 41 starts (60.3%) in hours 09, 21, 22, and 23. The production plan must use all `Log` rows, not only the owner payload.

### Episode and dedupe state

- `HEARTBEAT_EPISODE`: properties key for the current charging episode.
- `HEARTBEAT_LAST_CHECK_AT`: last status call time.
- `HEARTBEAT_ATTEMPTED`: whether identification was already attempted for the episode.
- Reset episode state when status is available and not charging.
- If status is unavailable, do not reset the episode.
- The tick uses the script lock only around state reads/writes and claim creation; provider calls stay outside the lock.

## 6. Automatic Start Claim

On the first eligible charging tick:

1. Read the latest snapshot.
2. If `vision.engine=off`, mark the episode attempted and send nothing.
3. Call DeepSeek VLM with all active cars and `CarPhotos`. Do not run plate OCR for heartbeat; the camera crop does not reliably contain a plate.
4. Accept only a VLM match that used reference photos, meets `vision.minConfidence`, and passes the feedback precision gate.
5. If accepted:
   - Create one `source=live` claim for the matched car, with `evidenceUrl` and the current HKT start time.
   - Write `Notifications` start event.
   - Return the claim and match metadata.
6. If not accepted:
   - Do not create a claim.
   - Do not write a notification.
   - Mark the episode attempted.

The existing `liveClaim` action remains as a UI-triggered fallback. Opening a family page while charging can still claim the requested car if the background tick missed or failed. It does not write a start notification; start notifications are owned by `heartbeatTick` so a fallback claim cannot create a second or late start message.

## 7. Notification Outbox

New Sheet tab: `Notifications`.

| Column | Meaning |
| --- | --- |
| `id` | Unique notification row id |
| `eventKey` | Unique key: `<recordId>:start` or `<recordId>:end` |
| `type` | `start` or `end` |
| `recordId` | Live claim or completed Log record id |
| `car` | Car id |
| `carName` | Display name snapshot |
| `startAt` | Session/claim start in ISO UTC |
| `kWh` | End event only |
| `cost` | End event only |
| `status` | `pending`, `sent`, `failed`, `skipped` |
| `attempts` | Delivery attempts |
| `lastError` | Last delivery error, truncated |
| `createdAt` | ISO UTC |
| `sentAt` | ISO UTC when delivered |
| `本地時間（HKT）` | Row creation timestamp in HKT |

Rules:

- `eventKey` is unique; enqueue is idempotent.
- Start event is written only after the live claim is created.
- End event is written only when a completed record has an existing start event.
- Late claim/assign of an already-completed unassigned session writes no end event.
- Sent and failed rows are retained for 30 days for audit; stale unsent rows older than 24 hours are marked `skipped`.

Pi cannot read the Sheet directly. Apps Script exposes two HMAC-signed actions using the existing `RELAY_HMAC_SECRET`:

- `outbox` signs `outbox\n<at>`, returns pending notifications (ordered by creation time) and `waBot.enabled`.
- `ackNotification` signs `ackNotification\n<id>\n<status>\n<at>\n<error>`, marks `sent` or records a failed attempt. The server keeps the row pending until `attempts` reaches 3, then marks it `failed`.

These actions are not family APIs. They reject a missing/invalid signature or a timestamp outside the existing 10-minute window.

## 8. Pi WhatsApp Sender

New systemd service on the Pi: `ev-wa-bot`.

- Node.js with Baileys v7.
- Auth state under `/var/lib/ev-wa-bot` with restrictive permissions.
- The bot joins the existing family WhatsApp group; group JID is local configuration, not frontend config.
- Polls the signed `outbox` action every 30–60 seconds, not the Sheet directly.
- Sends pending events in creation order.
- Marks `sent` or records a failed attempt through the signed `ackNotification` action.
- Retries at most three times with backoff; then the server marks `failed`.
- Kill switch: `waBot.enabled=false` in `Config` plus `systemctl stop ev-wa-bot`.
- If the bot is offline, rows remain pending; on restart it sends pending rows that are not stale.

The Pi does not trigger identification and does not hold DeepSeek or Cloud Vision keys. It only sends notifications.

### WhatsApp isolation

The bot is a send-only notifier for one group:

- `WA_GROUP_JID` is a single configured group JID and must end in `@g.us`.
- Every send goes through `sendToConfiguredGroup()`; it throws before sending when the target JID differs from `WA_GROUP_JID`.
- No other `sendMessage` target is allowed.
- The bot does not register an inbound message handler, does not process commands, and does not read or store message content from any chat.
- History sync is disabled: `syncFullHistory: false` and `shouldSyncHistoryMessage: () => false`.
- Presence is not marked online: `markOnlineOnConnect: false`.
- No group metadata changes, contact queries, profile reads, status reads, or reactions.
- Logs contain only notification id, type, status, and error class; never chat content or other JIDs.

Residual risk: Baileys is a linked device on the main WhatsApp account. Disabling history sync and inbound handlers prevents this service from reading/storing other chats, but it cannot guarantee the protocol delivers no account metadata to the linked device. Strict account-level isolation requires a secondary WhatsApp number; that is not the selected MVP and must remain documented.

## 9. Manual Start Removal

Remove:

- Family "開始充電" button and its start-specific hint/queue behavior.
- `append` POST action and new manual-start creation.
- QR `start=1` behavior; QR links become plain `?car=<id>` links.
- Manual-start-specific tests and copy.

Keep:

- Historical `source=manual` rows as read-only records.
- `liveClaim` and live-claim pending expiry.
- Existing unassigned claim/assign/reassign flows.
- The family page's automatic liveClaim attempt on load while charging.

The owner QR generator remains only as a convenience link to the family page.

## 10. Message Format

Start:

```text
🚗 Vigo 開始充電（22:31）
```

End:

```text
✅ Vigo 完成（15:59）：25.3 kWh，HK$35.88
```

Formatting rules:

- HKT 24-hour time; start uses the session start, end uses the Tesla session end.
- kWh to one decimal place.
- Cost with two decimals and `HK$`.
- No plate, Drive link, confidence, or engine internals in group messages.

## 11. Cost and Quotas

Assumptions:

- Tesla Fleet API data request: US$0.002 per request.
- Status cache: 600 seconds.
- Cost table assumes six high-frequency hours and 18 low-frequency hours per day.
- VLM call cost is negligible for this flow (about US$0.0004 per call).

| Plan | Tesla calls/day | Approx. cost/30 days | Max start delay |
| --- | ---: | ---: | --- |
| All 1-minute | 144 | US$8.64 | 10–11 min |
| All 5-minute | 144 | US$8.64 | 10–15 min |
| 1-min peak + 10-min off-peak | 144 | US$8.64 | 10–11 min peak / 10 min off-peak |
| 1-min peak + 15-min off-peak | 108 | US$6.48 | 10–11 min peak / 15 min off-peak |
| 1-min peak + 30-min off-peak | 72 | US$4.32 | 10–11 min peak / 30 min off-peak |

Selected MVP: **1-minute peak + 30-minute off-peak**, about US$4.32/month for charger status plus US$2.88/month for the 30-minute scheduled sync, or about US$7.20/month background cost at the current assumption.

The 1-minute trigger runs 1,440 times/day, but most ticks exit after reading the plan. Apps Script execution time remains small compared with the 90-minute/day trigger runtime quota.

## 12. Failure Handling

| Failure | Behavior |
| --- | --- |
| Status unavailable | Skip tick; keep episode state; retry next due tick |
| No snapshot | No claim, no notification; mark attempted |
| Plate/VLM unknown or low confidence | No claim, no notification; later claim is possible |
| VLM/provider error | No claim, no notification; later claim is possible |
| Existing live claim | Skip; no duplicate start event |
| WhatsApp send failure | Retry up to three times; then mark failed |
| WhatsApp bot offline | Pending rows remain; send on restart unless stale |
| Manual start request | Rejected; manual start API removed |
| Late claim of completed unassigned session | No end notification |

## 13. Security and Privacy

- Baileys with the main WhatsApp number carries a ban risk that can affect the owner's personal account; this is accepted for the MVP.
- Auth state, credentials, and group JID stay on the Pi; no secrets in the Sheet, repo, or frontend.
- `heartbeatTick` is internal Apps Script, so it has no public endpoint and no HMAC surface.
- The Pi outbox reads/acks use HMAC with the existing `RELAY_HMAC_SECRET`; family clients cannot read notification rows.
- The existing unauthenticated Apps Script API remains an accepted capability-URL trade-off.
- Group messages contain only car name, time, kWh, and cost.
- The kill switch must be documented and tested before enabling the bot.

## 14. Testing

### Apps Script unit tests

- Plan calculation: insufficient sample, default plan, threshold, cap, all-day flat distribution.
- Tick gating: high vs low frequency, last-check cache, status unavailable.
- Start detection: idle → charging, already charging, not charging reset.
- Identification: VLM reference match, low confidence, text-only VLM rejection, provider error, and no Cloud Vision call.
- Auto-claim: one live claim, no duplicate on repeated tick, existing claim skip.
- Outbox: start event after claim, no start on failure, no end without start, unique eventKey.
- Outbox API: valid signature returns pending rows; invalid/expired signature is rejected; ack marks sent or increments attempts; third failure marks failed.
- Manual start removal: `append` rejected, QR has no `start=1`, legacy manual rows still read.

### Pi tests

- Outbox polling and ordering.
- Message formatting.
- Retry/backoff and `failed` transition.
- Kill switch.
- Restart recovery and stale-row skipping.
- Group isolation: `sendToConfiguredGroup()` rejects any JID other than `WA_GROUP_JID`; non-`@g.us` config is rejected.
- No inbound handler is registered; history sync and online presence flags are disabled.
- Logger output contains no chat content or non-allowlisted JIDs.

### Live verification

1. Deploy Apps Script version.
2. Install `heartbeatTick` trigger and confirm `HEARTBEAT_PLAN`.
3. Pair the Pi bot with the main WhatsApp number and join the temporary test group.
4. Send a dry-run notification and verify only the test group receives it.
5. Verify sending to a second group JID is rejected by the wrapper.
6. Park a known car and start charging.
7. Verify exactly one live claim, one start message, and no duplicate on repeated trigger ticks.
8. Complete the charge, sync, and verify one end message with kWh/cost.
9. Verify a failed identification produces no message and remains claimable later.
10. Verify `waBot.enabled=false` and `systemctl stop ev-wa-bot` stop delivery without affecting charge records.

## 15. Rollout

### Phase 1 — Non-WhatsApp changes

1. Implement the backend `heartbeatTick`, adaptive plan, auto-claim, `Notifications` outbox, and manual-start removal with tests.
2. Deploy Apps Script and install the start trigger.
3. Deploy the frontend without the start button or `start=1` behavior.
4. Verify for a stable observation window: auto-claim accuracy, duplicate prevention, missed starts, outbox rows, Tesla status cost, and trigger runtime.
5. Do not add Baileys, group JID, or WhatsApp sender in Phase 1.

### Phase 2 — WhatsApp integration

1. Start only after the user explicitly accepts the Phase 1 verification.
2. Install the Pi `ev-wa-bot` service and Baileys dependency.
3. Pair with a temporary test group; set `WA_GROUP_JID` only to that group.
4. Verify send-only isolation before enabling real notifications:
   - no inbound handler
   - no history sync
   - no other JID sends
   - no chat content in logs
5. Enable `waBot.enabled` only after a dry-run message reaches the test group.
6. Observe for one week: delivery success, duplicate messages, retries, Pi resource use, and group isolation.
7. Recompute the plan and adjust off-peak interval only if cost or latency is unacceptable.

## 16. Risks

- VLM false positive can auto-claim the wrong car; existing confidence/policy gates and owner correction remain the mitigation.
- Main WhatsApp number may be banned by the unofficial protocol; the app continues to log charges, but group notifications stop.
- Main-number Baileys cannot guarantee account-level metadata isolation; code-level isolation is send-only to one group, but a secondary number is required for stronger isolation.
- Status polling cost may exceed the estimate if Tesla pricing changes or the cache is disabled.
- Pi 3B may be resource-constrained with relay and Baileys on the same host; systemd resource limits and monitoring are required.
- A missed start identification is intentionally silent; the session remains claimable after completion.
