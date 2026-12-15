# EV Charge Log

Per-car EV charging log with on-demand Tesla Wall Connector sync and CLP peak/off-peak cost estimates. A static app on GitHub Pages; a Google Apps Script Web App owns the Sheet, Tesla OAuth, CLP rate fetch, private snapshot storage, automatic start identification (DeepSeek VLM), and a durable notification outbox.

This repository is the application code. The deployed instance is for private family use; there is no public demo deployment. Replace `<your-user>` below with your own GitHub Pages account.

Deployment target (not live until the deployment step): `https://<your-user>.github.io/ev-charge-log/`

Deployment order: cut over the Apps Script backend before publishing the static frontend. Deploy the backend first, then merge/publish the frontend.

![Family view](docs/screenshot-family.png)

![Owner view](docs/screenshot-owner.png)

Both screenshots are real WKWebView captures of the family and owner views at a 390x844 viewport (2x), showing the live charging card. They predate the Phase 1 removal of the family start button; the current family view has no start button and shows the live-claim status in a hint instead.

## How it works

- Each car has its own family URL: `https://<your-user>.github.io/ev-charge-log/?car=<car-id>`.
- When the Wall Connector starts charging, a one-minute trigger (`heartbeatTick`) reads the latest CCTV crop, identifies the car with the DeepSeek VLM against `CarPhotos`, and writes one `source=live` claim plus a `Notifications` start row. No button press is needed, and a failed identification writes nothing.
- The owner opens the owner URL (`?owner`), presses `同步紀錄`, and the Apps Script fills live claims and matches historical manual rows to Tesla Wall Connector sessions.
- If the automatic claim failed, the family view lists unassigned Tesla sessions and lets that driver claim the matching one. The owner can also assign unassigned sessions. Each car gets an estimated cost from the CLP EV residential time-of-use tariff.
- A Raspberry Pi relay crops the charging slot from the Tapo CCTV stream and uploads only that crop every 5 minutes. The owner view shows the crop and a plate/vision suggestion; every record row carries a small snapshot thumbnail, and tapping it opens the photo with a revote action. Family links can view the same photos through the Apps Script proxy.
- Capture settings live in the Sheet's `Config` tab. The Pi pulls them every cycle, so interval, crop, quality, queue cap, and cleanup cadence are tuned remotely without SSH or a restart.
- The `Notifications` tab is a durable outbox: `start` rows when a live claim is created, `charge_stopped` rows when a live charge stops while the car is still plugged in, `end` rows with kWh/cost when that claim is completed, and one `bill` row when a published allocation is enqueued. The Phase 2 sender code exists under `tools/wa-bot/` but is not deployed or enabled.
- The family view never receives Tesla credentials. The owner view has no key or login; its URL is a mode flag.

## Features

- Automatic start claim with no button: while the charger is charging, `heartbeatTick` makes one identification attempt per charging episode. A match must be evidence-backed (DeepSeek VLM with reference photos, above `vision.minConfidence`, and past the feedback precision gate); a text-only match, provider error, low confidence, or missing snapshot creates no claim and no notification. The failure is silent and the session stays claimable after completion. `vision.engine=off` disables start identification entirely.
- Owner on-demand Tesla sync plus a 30-minute scheduled background sync. The family page loads data without a background sync and exposes a small `更新` action that runs the same import and identification on demand; the scheduled trigger still covers the background.
- Live claims are matched to a completed Tesla session by time containment (the claim start falls inside the session). Historical `source=manual` rows are still matched within `MATCH_WINDOW_MINUTES` (default 30 minutes).
- Unmatched Tesla sessions appear as `unassigned` for the family or owner to assign.
- The family view shows unassigned Tesla sessions with a `認領` button, so a forgotten start can be recovered without entering a time. The latest 24 hours stay open; older sessions are grouped by month, then by day, and collapsed.
- Peak/off-peak split is estimated by session duration; Tesla does not expose a per-minute power curve.
- Recent records with start and end times, kWh, estimated cost, and real delete. Deleting a Tesla-linked record releases it back to `unassigned` for another car to claim. The end date is included when a session crosses midnight.
- kWh and estimated cost per car for a selectable period; peak/off-peak split; CLP rate month and fallback warning. The period selector keeps every saved bill period and calendar month, but has no all-months option. The owner and family period selectors default to the latest month, not the latest bill period. Bill periods remain available in the same selector, and a manual selection is kept until that value disappears.
- Owner period totals, one `待配對` list that combines pending live claims and unassigned charger sessions, rate cards (latest month first; older months collapsed), and copyable family links. Unassigned sessions keep the latest 24 hours open and collapse older months and days. Archived unassigned sessions stay in the Sheet for audit but are excluded from the owner payload and pending list.
- UI times use 12-hour AM/PM; unassigned rows show both start and end times. CSV keeps 24-hour times.
- Month and day groups remember their open state after a claim or assign, so several sessions can be handled without reopening the groups.
- The family view shows the period summary first, published bill shares, unassigned sessions from the last 30 days, recent records, the same rate cards as the owner view, and export. Older unassigned sessions stay owner-only. Archived unassigned sessions are excluded from the family payload. Only published bills are visible. The family period selector defaults to the latest month, like the owner view; every published bill period stays selectable in the same list, and choosing one filters the period summary and export. The published bill cards themselves are not filtered by that choice: every published bill renders a share card.
- The family header is a car banner: `model3`, `ix3`, and `vigo` use artwork from `assets/cars/`, with the selected period's count and month below the car name. A car id without artwork keeps the same banner without the image.
- Owner QR code per car: it encodes the plain family link `?car=<id>` and opens the same page; it does not create or start a record. The owner can download the QR and stick it next to the charger or car.
- Live charging card whenever the Wall Connector reports charging, even without a live claim: state, power, and the last sample time come from Tesla. The card does not show an estimated kWh/cost; the completed Tesla session provides the numbers. While charging, the family page makes one `liveClaim` fallback attempt on load; a successful fallback claim also ensures its `<recordId>:start` notification, and `heartbeatTick` remains the background owner. Status responses are cached for four minutes, so several open views share one Tesla call per window. When the charger reports a plugged-in stop (`state` 4/5), the card badge reads `已停止`; when a live claim or manual start row exists, the hint reads `充電已停止（仍插槍）· 等待最終結算。`. After unplugging (`state` 2) the same condition shows `已拔槍 · 等待最終結算。`. These hints are display-only and write no notification.
- CSV export for family and owner, with UTF-8 BOM, CRLF, and RFC 4180 escaping.
- Owner bill reconciliation: upload a CLP PDF, extract the bill in the browser, store the numbers in the `Bills` tab, and split the bill across cars by logged kWh share. Saving a bill with peak/off-peak also learns a per-car `peakFactor` from all usable bills, so later peak/off-peak estimates track the meter's actual split.
- Bill shares are gated: a bill stays unpublished (and invisible to family links) until the owner presses `發布分攤`. Publishing is blocked while any `unassigned` session starts inside the bill period, and the server re-checks the same rule. Saving or changing a bill clears `publishedAt`, so it must be published again. If a new unassigned session later lands in a published period, family links hide that bill again until it is resolved and republished.
- Durable start/charge-stopped/end/bill notification outbox in the `Notifications` tab: one row per event, idempotent by `eventKey`, with `pending`/`sent`/`failed`/`skipped` status and delivery attempts. No production sender is deployed; pending rows are skipped after 24 hours when the outbox is polled.
- Private CCTV evidence: the Pi uploads only a cropped charging-slot JPEG, stored in a private Drive folder and attached to new unassigned sessions. The owner view shows the crop, engine (`車牌`/`視覺`), confidence, and adopt/manual/ignore/reassign controls. Family links see the same record photos but not the Drive link or engine internals, and can reassign a record from its photo.
- Live snapshot: owner and family views load the newest `Snapshots` row and refresh it every 60 seconds while the tab is visible. The Pi still captures every 5 minutes, and the image loads as base64 through the Apps Script `?latestImage=1` proxy, so no Google Drive session is needed. Record thumbnails use the same no-login approach through `?recordImage=<recordId>`.
- Plate OCR first (Cloud Vision), then an optional DeepSeek vision VLM. A unique plate match or a VLM match made against reference photos (`CarPhotos`) assigns the session automatically; a text-only VLM match stays a suggestion. An owner correction records Feedback and updates the plate map, and low-precision VLM combinations are suppressed. `heartbeatTick` is the exception: it never runs plate OCR because the charging-slot crop does not reliably contain a plate, and it accepts only a reference-photo VLM match.
- Ignoring a non-household session asks for confirmation, records `guest` feedback, and persists its Tesla key in the `Ignored` tab, so a later sync does not re-import it.
- Snapshot retention is 30 days by default. The Pi triggers a signed, hourly, batched cleanup; no ScriptApp trigger is installed.
- Mobile-first layout for a 390x844 viewport.

## CCTV evidence and remote config

The Pi relay opens a short RTSP connection each cycle and uploads one cropped JPEG. Apps Script verifies the HMAC, stores the file in a private Drive folder, appends a `Snapshots` row, and attaches the nearest snapshot to a new unassigned Tesla session. The owner view shows that crop and a suggestion. Family payloads never include the evidence URL; photos are served through the record-image proxy instead.

### Crop and fail-closed capture

- `relay.crop` is `x:y:w:h` in source pixels. The Pi applies `crop=w:h:x:y`, scales to `min(relay.imageWidth, iw)`, then encodes the JPEG at `relay.jpegQuality`.
- If `relay.crop` is empty or invalid, the relay logs `crop required` and skips capture/upload. It never falls back to a full frame. Production requires the ROI.
- `relay.crop=full` is an explicit testing-only mode for a controlled camera test; it must be removed (set back to the ROI) before production.
- Only the crop is uploaded. The full CCTV frame stays on the camera's own recording; a guest car outside the ROI is neither stored nor analysed.
- `Snapshots.crop` stores the configured `relay.crop` value at ingest (an `x:y:w:h` ROI, empty, or `full` during testing); it is kept for audit and future training data.

### Remote config keys

The `Config` tab (`key`, `value`, `updatedAt`, `notes`) is the single source of tunables. Edit it in Google Sheets; no SSH or restart is needed. `setup()` seeds missing defaults. The server clamps numeric values to the ranges below; the Pi validates and clamps again before applying. Only the `relay.*` keys are returned to the Pi by `relayConfig`; the `snapshot.*`, `vision.*`, and `policy.*` keys are read by Apps Script only.

| key | consumed by | default | range / allowed | effect |
| --- | --- | --- | --- | --- |
| `relay.enabled` | Pi | `true` | true/false | Pause capture/upload; config polling and cleanup continue |
| `relay.intervalSeconds` | Pi | `300` | 60–3600 | Capture cadence |
| `relay.imageWidth` | Pi | `1920` | 640–2560 | Output width after crop |
| `relay.jpegQuality` | Pi | `3` | 2–10 | ffmpeg `-q:v` |
| `relay.crop` | Pi | empty | `x:y:w:h` or `full` | Charging-slot ROI; empty/invalid stops capture; `full` is testing-only |
| `relay.captureTimeoutSeconds` | Pi | `30` | 10–120 | ffmpeg capture timeout |
| `relay.maxQueue` | Pi | `1000` | 100–5000 | Offline queue cap |
| `relay.cleanupIntervalSeconds` | Pi | `3600` | 600–86400 | Cleanup trigger cadence |
| `relay.cleanupBatch` | Pi | `500` | 10–1000 | Expired snapshots processed per cleanup call |
| `snapshot.retentionDays` | Apps Script | `30` | 1–365 | Drive files and `Snapshots` rows older than this are deleted |
| `snapshot.windowMinutes` | Apps Script | `10` | 1–60 | Snapshot search window around a session |
| `snapshot.candidateCount` | Apps Script | `3` | 1–5 | Max snapshots inspected per identification |
| `manual.pendingMaxAgeHours` | Apps Script | `24` | 6–72 | Pending live claims older than this are pruned on the next claim or sync |
| `vision.engine` | Apps Script | `plate` | `off`, `plate`, `plate+vlm` | Identification pipeline; `off` disables all identification, including `heartbeatTick`; `heartbeatTick` never runs plate OCR and any other value drives the VLM directly |
| `vision.minConfidence` | Apps Script | `0.8` | 0.5–0.99 | Minimum VLM confidence for a suggestion |
| `vision.maxPerSync` | Apps Script | `5` | 0–20 | Max sessions identified per owner sync |
| `vision.vlmModel` | Apps Script | empty | provider model id | Required for the VLM; empty fails the VLM stage |
| `policy.minSamples` | Apps Script | `5` | 1–50 | Feedback samples before a precision gate applies |
| `policy.minPrecision` | Apps Script | `0.9` | 0.5–0.99 | VLM suggestions below this precision are suppressed |
| `waBot.enabled` | Apps Script (`outbox`) | `false` | true/false | Phase 2 kill switch, read by `outbox`; sender code is merged but not deployed, so keep this false |

At the start of every cycle the Pi sends a signed `relayConfig` request. On success it caches the validated response at `/var/lib/ev-relay/config.json` and applies it from the next capture. On failure it uses the cache, then the `relay.env` bootstrap values; capture and cleanup keep running. `relay.enabled=false` skips capture/upload but keeps polling and cleanup. The config response contains no secrets, Sheet IDs, plates, or credentials.

### Plates, Cloud Vision, and the optional VLM

1. Fill `Plates` (`plate`, `car`, `active`, `createdAt`) with each household plate, and `Cars.description` with a short visual description used in the VLM prompt. These stay in the Sheet; never commit plates or descriptions to the repo.
2. Enable the Cloud Vision API in a Google Cloud project, create an API key, set a budget alert, and confirm the free tier (first 1,000 units/month; a billing account is required). Store the key as the `CLOUD_VISION_API_KEY` Script Property. Plate OCR uses `TEXT_DETECTION` on up to `snapshot.candidateCount` crops.
3. The optional VLM uses DeepSeek vision. Set `vision.engine=plate+vlm`, `vision.vlmModel=deepseek-flash`, and the `DEEPSEEK_API_KEY` Script Property. The DeepSeek API is user-supplied and paid; verify the model with real crops before enabling it in production. Leaving `vision.engine=plate` (the default) disables the VLM regardless of the other keys. With `plate+vlm` and no `vision.vlmModel` (or a missing `DEEPSEEK_API_KEY`), the provider is unconfigured: when plate OCR cannot decide, the session gets `suggestionStatus=error`, so the owner sees an error rather than a silent suggestion.
4. Reference photos (optional, recommended): add rows to `CarPhotos` (`carId`, `fileId`, `lighting` = `day`/`night`/`any`, `view` = `front`/`rear`/`side`/`any`, `active`, `createdAt`). Each identify call sends up to two references per car (one per parking direction, newest photo matching the session lighting, then `any`), six images total, plus the crop; view-specific references are labelled in the prompt. A match made with references auto-assigns the car; a car without a photo falls back to its text description and stays a suggestion. Seed a row with `addCarPhotoFromSnapshot_(carId, snapshotId, lighting, view)` or `addCarPhotoFromFile_(carId, fileId, lighting, view)` in the Apps Script editor; both copy the image into the `EV Charge References` Drive folder (`REFERENCE_FOLDER_ID` Script Property overrides it), so the 30-day snapshot cleanup cannot trash it.
5. Gemini is not used. As of 2026-11-15 Hong Kong is not in the official Google AI Studio / Gemini API available-regions list, so no Gemini key or adapter is part of this deployment. Do not use a VPN to bypass the region check.
6. Evidence-backed matches assign automatically: a unique plate match, or a VLM match that used reference photos and passed `vision.minConfidence` and the per-`(engine, car, lighting)` feedback precision gate (`policy.minSamples`, `policy.minPrecision`). A text-only VLM match stays a suggestion. Automatic assignments write no Feedback row; only owner/family decisions train the gate. A provider error or rate limit is retried by sync at most once every six hours, so a recurring automation cannot turn a provider outage into an unbounded retry loop; a manual identify still retries immediately.

Secrets live only in Apps Script Script Properties; non-secret tunables live in `Config`; plates and car descriptions live in the Sheet. None of them belong in git, a report, or a chat message.

### Feedback, reassign, and ignore

- Every human decision appends a `Feedback` row: owner assign and family claim record the chosen car; owner reassign records the correction; owner ignore records `chosenCar=guest`.
- Feedback keeps the engine, suggested car, confidence, plate, snapshot id, lighting (`day` 07:00–19:00 HK, else `night`), actor, and timestamp. It is append-only and retained after snapshots expire.
- A plate correction (the suggestion had a plate and the chosen car differs) immediately upserts `Plates[plate] = chosenCar`, but only for an owner action. Plate-map tuning is owner-only: a family claim records its feedback row and never rewrites the OCR plate map. Guest/ignore choices never pollute the plate map.
- Ignore is only for unassigned sessions and asks for confirmation first, because it deletes the Log row and cannot be undone from the UI. It appends `guest` feedback, deletes the Log row from billing, and stores the Tesla session key in `Ignored` (`teslaKey`, `createdAt`, `actor`). Sync treats persisted keys as already seen, so the ignored session is not re-imported.
- Reassign is owner-only and only for assigned records. It updates the Log car, recomputes the peak/off-peak split with the new car's `peakFactor`, and records Feedback comparing the original suggestion with the chosen car. A wrong family claim is corrected the same way.

### Live claims and historical manual starts

- Automatic start claims are `source=live` rows with a start time, the matched snapshot's `evidenceUrl`, and empty kWh until sync fills them. The family page's `liveClaim` fallback can also create one while charging and ensures its `<recordId>:start` notification.
- A second claim for the same car is not created while a pending live claim exists; the server returns the existing row.
- Pending live claims (empty kWh, no Tesla key) expire after `manual.pendingMaxAgeHours` (default 24, range 6–72) and are pruned on the next claim or sync; a session that contains the claim still fills the row before pruning.
- Historical `source=manual` rows are preserved. A pending one still matches a Tesla session within `MATCH_WINDOW_MINUTES` (default 30 minutes) on sync, and the owner can delete or ignore an unmatched leftover; neither path writes Feedback.
- The family start button, the `append` action, and the QR `start=1` behavior were removed. An old link with `start=1` loads the family page but creates no record.

### Scheduled sync

`installScheduledSync()` installs one time-driven trigger that runs `scheduledSync` every 30 minutes; `removeScheduledSync()` removes it. The handler runs the same sync and identify path as the owner's `同步紀錄` button, so a completed session imports and auto-assigns without a manual press. When `heartbeatTick` observes an active charge transition to idle, it runs one full sync immediately so the end notification is enqueued promptly; the 30-minute schedule remains the fallback. The family page no longer syncs when it loads; its `更新` action runs the same full path once on demand (`manual` bypasses the repeated-sync guard), and the page opens without waiting for a 50-second sync. Family syncs do not open the initial 30-day window. Every full sync stamps `LAST_SYNC_AT`; non-manual family syncs skip while that stamp is younger than five minutes, and the scheduled trigger uses the same stamp with a 30-minute window. Each full sync costs one Tesla charging-history request; plate/VLM calls only happen for new sessions, and provider errors are retried at most every six hours. The manual button keeps working. Installing twice replaces the existing trigger instead of adding a second one.

### Live claim and family snapshot

When a family page opens while the charger is charging, it calls `liveClaim` once per page load. The server returns an existing claim first, dedupes per snapshot, checks that the charger is charging, and only then runs plate OCR and the reference-photo VLM against the latest crop. A match for that car writes a `source=live` row (visible as a pending record); a match for another car, an unknown verdict, low confidence, or the policy gate leaves no row. When the Tesla session completes, sync matches a claim by time containment (claim time inside the session) and fills it (`source=tesla+live`), which is the same end state as an automatic start claim without relying on the trigger. Claims expire with `manual.pendingMaxAgeHours`. A successful `liveClaim` ensures the claim's `<recordId>:start` notification under the claim lock, and `heartbeatTick` remains the background owner. The stable eventKey makes a reload, a later heartbeat, or a retry after a failed append converge on exactly one start row; no start is written after an end row or for an ineligible outcome. Identification only uses a snapshot captured within the last 10 minutes; a missing or stale snapshot returns `no_snapshot` and leaves the session unclaimed, and the heartbeat retries once a fresh snapshot arrives.

Family links show the live crop through `?latestImage=1` (base64 JPEG served by Apps Script); the page fetches the bytes only when the snapshot id changes, so no Google Drive session is needed on family devices. Record thumbnails use `?recordImage=<recordId>`, which prefers the first snapshot at or after the effective session start (including the suggestion/evidence snapshot when it is post-start), then falls back to the nearest capture inside `snapshot.windowMinutes`, and returns a 480 px base64 JPEG through a server-side Drive thumbnail link, cached for six hours. Identification uses the same post-start candidate ordering, so pre-session parking frames are not sent to the LLM. The per-record resolution is cached for one hour (including records with no snapshot), and payloads expose a `snapshotCoverage` window (cached five minutes); the page only requests a photo when the record start falls inside that coverage, so old records outside the camera history do not trigger requests that can never return an image.

Tapping a record photo opens a preview with the row's action: family members can claim an unassigned session, reassign their own record to another active car (feedback is recorded with `actor=family`, so the plate map is never tuned), or release it back to unassigned; the owner gets the same picker plus the existing assign/reassign controls.

### Automatic heartbeat and notification outbox

`installHeartbeat()` installs one time-driven trigger that runs `heartbeatTick` every minute; `removeHeartbeat()` removes it. The trigger is a poller, not an event listener, and `heartbeatTick` is internal Apps Script: it has no public endpoint and no HMAC surface. Apps Script passes the time-driven event object to the handler; `heartbeatTick(event)` treats any non-number argument as "use the current time", so only an explicit numeric now (used by tests) bypasses the clock.

- The trigger fires every minute, but each tick first checks the adaptive plan. In a `highHours` hour it checks at most once a minute; in other hours at most once every `lowMinutes` (30). The ten-minute Tesla status cache means even a minute-by-minute tick makes at most one Tesla request per cache window.
- `heartbeatPlan_` counts non-legacy `Log` starts in the last 90 days by Asia/Hong_Kong hour. With at least 20 starts it keeps the hours at or above `max(3, total / 24 * 1.5)`, sorted by count, capped at six; with a smaller sample it uses `09, 21, 22, 23`. The plan is stored as JSON in the `HEARTBEAT_PLAN` Script Property with `version`, `updatedAt`, `sampleStarts`, `highHours`, `highMinutes: 1`, and `lowMinutes: 30`, and is recomputed when missing or older than 24 hours, and by `installHeartbeat()`.
- `HEARTBEAT_LAST_CHECK_AT` records the last status call, `HEARTBEAT_EPISODE` marks the current charging episode, and `HEARTBEAT_ATTEMPTED` limits identification to one attempt per episode. The episode flags reset only when a status read shows the charger idle; an unavailable status does not reset them.
- When charging and not yet attempted, the tick reads the latest snapshot, calls the DeepSeek VLM with the active cars and `CarPhotos`, and accepts only a match that used reference photos, meets `vision.minConfidence`, and passes the `(engine, car, lighting)` precision gate. An accepted match writes one `source=live` claim with `evidenceUrl` and one `Notifications` start row under the script lock. Anything else writes nothing and leaves the episode attempted. If the start-row append fails after the claim is written, the one-attempt flag is cleared so the next tick fills the row through the existing-claim path; `eventKey` keeps the row unique.
- `vision.engine=off` disables start identification (and sync identification) with no provider call. Any other value drives the VLM directly; `heartbeatTick` never runs plate OCR.
- End rows are written by sync after a live claim is filled (`source=tesla+live`), and only when that record already has a `start` row. A session claimed or assigned after completion writes no end row. The end row carries kWh and the estimated cost from the rates for the session month. A notification failure does not abort the sync.
- A charge that stops while the car is still plugged in (`wall_connector_state` 4/5) enqueues one `charge_stopped` message. It is intentionally neutral: the wall connector cannot distinguish a full battery from a scheduled or load-management pause. Unplugging (`state` 2) produces no separate WhatsApp message. The later `end` message is the final settlement with kWh and cost. The provisional row is written at the end of an active episode, only when exactly one open live claim already has a `start` row and no `end` row, and only from the forced fresh status read; if that fresh read throws, or no single claim matches, no provisional row is written, so a stale cached state cannot produce a false "still plugged" message. The `eventKey` is `<recordId>:stopped`, so repeated ticks cannot duplicate it.
- A missing snapshot, unknown verdict, provider error, or policy block is silent: no claim, no notification, and the session remains claimable in the app. The tick is bounded by the status cache, so a start can take about 10–11 minutes to detect; an off-peak check can be up to 30 minutes later.

The `Notifications` tab is the durable outbox. `outbox` and `ackNotification` are the Pi-only, HMAC-signed actions over `RELAY_HMAC_SECRET`; the canonical strings are `outbox\n<at>` and `ackNotification\n<id>\n<status>\n<at>\n<error>`, with the existing ±10-minute window. `outbox` returns `waBot.enabled` and the fresh pending rows in sheet order; pending rows older than 24 hours are marked `skipped` and excluded. `ackNotification` marks a row `sent` or records a failure, keeps it `pending` until `attempts` reaches 3, then marks it `failed`. Neither action is a family API.

No sender is deployed. `waBot.enabled` defaults to `false`, is read only by `outbox`, and has no effect until the Phase 2 Pi Baileys sender is installed and running. The Phase 2 sender code lives in `tools/wa-bot/`: one configured group JID, send-only through one wrapper, no inbound handler, no history sync, and no presence. It is not installed on a Pi, not paired, and not enabled here; installation and the Mac-first local test steps are in `tools/wa-bot/README.md`. Do not start Phase 2 live testing until the owner accepts the Phase 1 live verification described in `AGENTS.md`.

### Notification message format

Start and end messages use Asia/Hong_Kong 24-hour `HH:mm`; the stopped message deliberately carries no timestamp:

```text
🚗 Vigo 開始充電 (09:35)

⚡ Vigo 充電已停止
仍插住槍 · 結算中，最終 kWh / 費用稍後補上

✅ Vigo 結算完成（09:40 完成）
1.2 kWh — HK$1.23
```

The start message carries the claim time. The stopped message is provisional and deliberately shows no kWh or cost. The end message is the final settlement; within the start/stopped/end set it is the only one with energy and money. The separate bill message lists per-car kWh and amounts for a bill period.

### Retention and cleanup

- `snapshot.retentionDays` defaults to 30 (range 1–365) and controls both the Drive file and its `Snapshots` row.
- Cleanup has no ScriptApp trigger: the Pi sends a signed `cleanup` request every `relay.cleanupIntervalSeconds` (default hourly) with `relay.cleanupBatch` (default 500). Apps Script trashes the oldest expired Drive files, then deletes the `Snapshots` rows whose file was trashed or is already missing; the response reports `deleted` and `failed` counts.
- A Drive trash failure keeps that `Snapshots` row so the next cleanup run retries it; failures are logged with `console.warn` in the Apps Script execution log. After every successful cleanup response the Pi logs `cleanup deleted: <n> failed: <m>`, and when `failed > 0` it also prints one warning line, so a stalled privacy retention is visible on the Pi rather than only in Apps Script. A partial failure is not a config error and does not stop later cleanup cycles. A failed cleanup request (network or rejected) is retried on the next capture cycle, because the Pi only advances `last_cleanup` on a successful response. The operation is idempotent. Log and Feedback rows are never deleted by retention. Old Log `evidenceUrl` values become stale after their snapshot is removed; this is accepted.

## Data model

The Google Sheet has up to eleven tabs: `Log`, `Cars`, `Rates`, `Bills`, `Snapshots`, `CarPhotos`, `Plates`, `Feedback`, `Ignored`, `Notifications`, and `Config`. The script creates missing tabs on first use and appends missing `Log` columns to the right; existing rows are never moved or deleted.

Every script-written tab (`Snapshots`, `Feedback`, `Ignored`, `Rates`, `Bills`, `Cars`, `CarPhotos`, `Plates`, `Notifications`) carries a `本地時間（HKT）` column with the row's primary timestamp in Hong Kong time (`YYYY-MM-DD HH:MM:SS`). The ISO columns stay UTC with a `Z` suffix. `Log` already exposes Hong Kong time through its `日期` and `時間` columns. Run `backfillLocalTimeStamps()` once after upgrading to fill existing rows; new rows are stamped on write.

### `Log`

`id`, `startAt`, `日期`, `時間`, `car`, `kWh`, `durationSec`, `teslaStartAt`, `teslaEndAt`, `peakKWh`, `offPeakKWh`, `teslaKey`, `source`, `evidenceUrl`, `suggestedCar`, `suggestionConfidence`, `suggestionPlate`, `suggestionStatus`, `identifiedAt`, `suggestionEngine`, `suggestionSnapshotId`, `archivedAt`.

- `source`: `live`, `tesla+live`, `tesla`, `manual`, `tesla+manual`, or `legacy`. New automatic claims are `live`; `manual` appears only on historical rows.
- Old rows without `car` are `legacy`; they are preserved and excluded from billing CSV.
- Tesla session keys are `<din or target_id>:<start-seconds>`.
- Date-formatted `startAt`/Tesla cells are normalized to ISO; `日期` and `時間` are derived from `startAt` in Asia/Hong_Kong.
- `evidenceUrl` is the private Drive link to the chosen crop; family payloads strip it. `suggestedCar`, `suggestionConfidence`, `suggestionPlate`, `suggestionStatus`, `identifiedAt`, `suggestionEngine`, and `suggestionSnapshotId` are written by the identifier and never change `car`. `suggestionStatus` is `matched`, `unknown`, `rate_limited`, or `error`; `suggestionEngine` is `plate`, `vlm`, or empty.
- `archivedAt` is set by the one-time `archiveOldUnassignedSessions(days)` helper (default 30 days). Archiving is non-destructive: the row and Tesla key remain, archived unassigned sessions disappear from owner/family payloads and pending lists, and bill-period validation still counts them as unassigned so a historical bill cannot be published accidentally.

### `Cars`

`id`, `name`, `active`, `createdAt`, `peakFactor`, `description`.

- `id` matches `[a-z0-9-]{1,32}`.
- `unassigned` is reserved.
- Family URLs use this `id`.
- `peakFactor` is 0–1 and defaults to 1 (no shift). Bill calibration updates it; leave it blank or 1 for a car that charges immediately.
- `description` is a short visual description for the VLM prompt; it falls back to `name` when empty.

### `Snapshots`

`id`, `capturedAt`, `driveFileId`, `driveUrl`, `width`, `height`, `bytes`, `source`, `createdAt`, `crop`.

- One row per accepted Pi upload. The JPEG lives in the private Drive folder (`SNAPSHOT_FOLDER_ID`, or `EV Charge Snapshots` by default).
- `crop` is the configured `relay.crop` value at ingest: an `x:y:w:h` ROI, empty, or `full` during a testing capture. Remove `relay.crop=full` for production.
- Rows and Drive files are removed by retention cleanup after `snapshot.retentionDays`.

### `Plates`

`plate`, `car`, `active`, `createdAt`.

- The owner fills the household plates; plate text is never committed to the repo.
- An owner correction from Feedback upserts the mapping (plate-map tuning is owner-only); a family claim never writes it. Guest/ignore choices are not written here.

### `Rates`

`month`, `basicOffPeak`, `basicPeak`, `fuelAdjustment`, `rebate`, `peakStart`, `peakEnd`, `sourceUrl`, `fetchedAt`, `manualOverride`.

- Values are HK cents per kWh.
- `manualOverride=TRUE` rows are never overwritten by the rate refresh.
- `sourceUrl` is a comma-separated list of the CLP pages used; the owner view renders each valid URL as a separate link.
- Google Sheets may store `month` as a date cell and `peakStart`/`peakEnd` as time cells; the API normalizes the month to `YYYY-MM` and formats times in `Asia/Hong_Kong` (not with a fixed offset, because the 1899 time-cell epoch predates modern HKT).
- The read path also dedupes duplicate month rows, preferring `manualOverride` then the latest `fetchedAt`.

### `Bills`

`periodStart`, `periodEnd`, `cutoff`, `units`, `peakKWh`, `offPeakKWh`, `energyCharge`, `fuelCharge`, `others`, `total`, `fileName`, `savedAt`, `publishedAt`.

- One row per CLP bill period; saving the same `periodStart`/`periodEnd` updates the row instead of appending.
- `publishedAt` is set by `publishBill`; saving a bill clears it. Family payloads only include published bills that currently have no unassigned sessions in the period.
- `cutoff` is the instant that separates this bill from the next: sessions starting before it belong to this bill. The owner UI defaults to the end of `periodEnd`, and can infer an earlier cutoff when the bill shows a partial last month (for example 01-11 to 04-11).
- The PDF itself is never uploaded or stored; only these numbers and the file name are written.

### `Feedback`

`id`, `recordId`, `startAt`, `engine`, `suggestedCar`, `chosenCar`, `confidence`, `plate`, `snapshotId`, `lighting`, `actor`, `createdAt`.

- Append-only label set for a future offline model. `chosenCar` is an active car id or `guest` (ignored); `engine` is `plate`, `vlm`, `manual`, or empty; `actor` is `owner` or `family`.
- `lighting` is `day` (07:00–19:00 HK) or `night`, derived from the session start; it is not a camera-mode signal.
- Feedback is retained beyond snapshot retention.

### `Ignored`

`teslaKey`, `createdAt`, `actor`.

- Written when the owner ignores an unassigned session. The Log row is removed from billing and the Tesla key is retained here, so a later sync does not re-import that session.
- This tab is created on first use; it is read by sync and the ignore action.

### `Notifications`

`id`, `eventKey`, `type`, `recordId`, `car`, `carName`, `startAt`, `endAt`, `kWh`, `cost`, `status`, `attempts`, `lastError`, `createdAt`, `sentAt`, `payload`.

- One row per notification event. For session rows, `eventKey` is `<recordId>:start`, `<recordId>:stopped`, or `<recordId>:end`; it is unique, so enqueue is idempotent.
- `type` is `start`, `charge_stopped`, `end`, or `bill`. `startAt` is the claim or session start in ISO UTC; `endAt` is the settlement time on `end` rows and the status sample time on `charge_stopped` rows. `kWh` and `cost` are written for `end` rows only; `charge_stopped` is provisional and carries neither.
- `payload` is an optional JSON object for generic events. Start/end rows keep their legacy columns; bill rows use `payload` with `periodStart`, `periodEnd`, and `rows: [{ id, name, kWh, amount }]`.
- `status` is `pending`, `sent`, `failed`, or `skipped`; `attempts` counts delivery attempts and `lastError` keeps the last error truncated to 200 characters. `outbox` marks pending rows older than 24 hours `skipped` so a sender restart does not deliver stale events.
- `ackNotification` signs the `error` string exactly as sent; `lastError` is truncated to 200 characters only when stored, so the sender signs the raw error.
- A start row is written only for an open `source=live` claim; both `heartbeatTick` and the UI `liveClaim` fallback may ensure it, and the `<recordId>:start` eventKey keeps it unique. A `charge_stopped` row is written only when exactly one open live claim already has a start row and no end row, and only when the forced fresh status read reports `wall_connector_state` 4 or 5. An end row is written only when the record already has a start row.
- `publishBill` returns `notificationQueued` so the owner UI can distinguish a queued notification from an enqueue failure.
- Publishing a bill enqueues one `type=bill` row only after the publish gate passes. The event key is `bill:<periodStart>:<periodEnd>:<allocation-fingerprint>`; the same allocation reuses the row, and a changed allocation creates a new one.
- A failed or skipped bill row is reset to `pending` when the same allocation is published again. `waBot.enabled` remains the global send switch.
- Phase 1 writes these rows from `heartbeatTick`, sync, and `publishBill`, and reads them through the signed `outbox`/`ackNotification` actions. Family and owner payloads never include notification rows.

Phase 2 safety notes (review before enabling the sender):

- A changed allocation adds a new `pending` bill row while the superseded unpublished pending row stays in the outbox. If the sender is down while both are created and is later re-enabled within the 24-hour window, both rows can deliver, so the group can receive the old and the new allocation. Only the 24-hour stale gate bounds this; resolve or ack leftover pending bill rows before enabling Phase 2.
- `publishBill` is unauthenticated like the rest of the capability-URL API. Once the sender is enabled, anyone who has the owner URL (`?owner`) can publish a bill and trigger a group broadcast. Treat this as a Phase 2 acceptance risk, not a code change; keep the owner URL private and decide whether that exposure is acceptable before turning on delivery.

### `Config`

`key`, `value`, `updatedAt`, `notes`.

- Non-secret tunables only. `setup()` seeds missing defaults. See the keys table above.
- Secrets (`CLOUD_VISION_API_KEY`, `DEEPSEEK_API_KEY`, `RELAY_HMAC_SECRET`) belong in Script Properties, never in this tab.

## Billing

The app uses the CLP EV residential time-of-use tariff. In 2026 the peak window is 16:00–23:00 and non-peak is 23:00–16:00.

```text
offPeakRate = basicOffPeak + fuelAdjustment - rebate
peakRate    = basicPeak    + fuelAdjustment - rebate
cost        = offPeakKWh * offPeakRate / 100 + peakKWh * peakRate / 100
```

- Rates and times are HK cents/kWh and Asia/Hong_Kong.
- The split is proportional to session duration, then shifted by the car's learned `peakFactor`; it is an estimate.
- The 8-cent/kWh 2026 special fuel rebate is not inferred. Enter an eligible rebate in the `Rates` tab and set that row's `manualOverride` to `TRUE` so `更新費率` does not overwrite it.
- The actual CLP bill remains authoritative. The owner view reconciles a bill by splitting its `total` over the logged kWh in the bill period:

```text
effective rate = bill total / logged kWh in period
car amount     = car kWh * effective rate
```

- A bill's shares become visible to family links only after the owner publishes them. Publishing is blocked while the bill period contains any `unassigned` session; assign or claim every session first. The same rule is enforced by the server and re-checked when family data is read, so a bill with new unassigned sessions disappears from family links until the period is clean and republished.
- The family and owner month selectors keep bill periods and calendar months, but do not offer "all months".
- Bill option: `帳單：2026 年 10 月 3 日 – 11 月 4 日`; month option: `2026 年 10 月`.
- A bill broadcast lists every active car, including zero usage, with kWh and amount; it has no percentage, total, or payment link.

- The per-kWh split is deliberate: the bill's metered peak/off-peak registers reflect actual grid flow, while a session's recorded start can be the plug-in time rather than the start of charging. When a live claim arrives more than an hour after Tesla's recorded start, the claim time becomes the effective session start and the end and split are computed from it; otherwise Tesla's start is used. The owner view shows both the bill split and the session-based estimate, and never uses the estimate to charge a car.
- Saving a bill with peak/off-peak also calibrates a per-car `peakFactor` from all usable bills. A bill is usable when assigned car labels cover at least 90% of the period's session kWh and the sessions cover at least 80% of the bill units. The fit starts from the current factors, only applies a materially better fit, and prefers 0 or 1 but can settle on 0.25/0.5/0.75 for a mixed pattern. The new factor is applied retroactively to that car's records, and the owner toast reports every change.
- Uploading a bill extracts the period, units, total and (when present) peak/off-peak, energy, fuel and other charges. If the PDF is a scan or password-protected, the owner can enter the same fields manually.
- When the bill shows a partial last month, the cutoff is inferred by matching the last month's usage against the sessions on the final billing day; the owner can override the cutoff before saving.

## One-time setup

### 1. Google Sheet and Apps Script

1. Open the existing Google Sheet. The Sheet is currently link-shared by the owner's choice; anyone with the link can read the log and the new plates/feedback/evidence-link tabs. Set General access to Restricted if you want it private. The family view never links to it.
2. Open Extensions -> Apps Script.
3. Replace `Code.gs` and create `Logic.gs`, `SheetRepo.gs`, `Tesla.gs`, `Rates.gs`, `Vision.gs`, and `Heartbeat.gs` from [`apps-script/`](apps-script/). `Vision.gs` is new in v26 (plate OCR and the optional VLM); `Heartbeat.gs` adds the Phase 1 heartbeat and notification outbox. Other tabs (`Bills`, `Snapshots`, `Plates`, `CarPhotos`, `Feedback`, `Ignored`, `Notifications`, `Config`) are created on first use or by `setup()`.
4. Do not edit the code. The Sheet ID is a Script Property; add `SHEET_ID` in the next section.
5. Save the project.
6. Set the Script Properties in section 2, including `SHEET_ID`.
7. In the editor, select `setup` and Run once. It creates or verifies `Log`, `Cars`, `Rates`, and `Config`, seeds the Config defaults, and checks `SHEET_ID`. Existing rows are preserved. `readLog_` alone only creates `Log`.
8. Deploy -> Manage deployments -> Edit -> Version: New version (v26 for the CCTV/evidence release). Execute as: Me. Who has access: Anyone. The existing deployment URL stays the same.
9. After deploying the Phase 1 version, run `installHeartbeat()` once in the editor to install the one-minute `heartbeatTick` trigger and write `HEARTBEAT_PLAN`; `removeHeartbeat()` removes it. Deployment and trigger installation require explicit owner approval and are not part of a local test run.

`Code.gs` is the router: `doGet` serves status, family, and owner reads and `doPost` handles the actions. Status and Tesla telemetry fetches run outside the script lock; family/owner reads and every Sheet write hold it, because reads can migrate headers and writes are read-modify-write. Sync locks only the prepare and apply phases, not the Tesla request. This replaces the legacy fixed-position `Log` API; existing rows are migrated in place and never moved or deleted.

If your account or Workspace policy does not offer "Anyone" access, stop: this zero-login design requires it.

### 2. Script Properties

In Apps Script, Project Settings -> Script Properties:

| Property | Value |
| --- | --- |
| `SHEET_ID` | ID from the Sheet URL (`https://docs.google.com/spreadsheets/d/<SHEET_ID>/edit`) |
| `TESLA_CLIENT_ID` | Tesla developer app client ID |
| `TESLA_CLIENT_SECRET` | Tesla developer app client secret |
| `TESLA_REFRESH_TOKEN` | Refresh token from the local OAuth helper |
| `TESLA_BASE_URL` | `https://fleet-api.prd.na.vn.cloud.tesla.com` (optional; this is the default) |
| `TESLA_SITE_ID` | Observed Wall Connector energy site ID; optional, discovered automatically when omitted |
| `MATCH_WINDOW_MINUTES` | `30` |
| `RELAY_HMAC_SECRET` | Shared secret for Pi snapshot/config/cleanup requests; generate with `openssl rand -hex 32` |
| `SNAPSHOT_FOLDER_ID` | Optional Drive folder ID for snapshot JPEGs; defaults to a private `EV Charge Snapshots` folder |
| `CLOUD_VISION_API_KEY` | Cloud Vision API key for plate OCR (free tier: 1,000 units/month; billing account required) |
| `DEEPSEEK_API_KEY` | DeepSeek API key for the optional vision VLM |
| `SYNC_FROM` | Leave unset; only set for an intentional backfill |
| `SYNC_CURSOR` | Internal; do not set manually |

Never put these values in `config.js`, the Sheet, git, a report, or a family link. Snapshots are stored in a private Drive folder; do not create public links.

### 3. Tesla OAuth

Tesla API access is read-only for energy data. The app uses the official Fleet API with scopes `openid offline_access energy_device_data`.

1. The Tesla developer app needs both allowed origins: `https://<your-user>.github.io` for the deployed app and `http://localhost:8788` for the local probe. Its Allowed Redirect URI must include `http://localhost:8788/callback`.
2. The app also needs its EC public key hosted at the app origin's `.well-known/appspecific/com.tesla.3p.public-key.pem` path, and partner registration completed. The probe's setup text in `tools/tesla-probe.mjs` lists the exact commands.
3. On a machine with the repository and `tools/.env.tesla.local` (mode 600) containing `TESLA_CLIENT_ID` and `TESLA_CLIENT_SECRET`, run:

```bash
npm run auth:tesla
```

3. Authorize the app in the browser. The token is saved to `tools/.tesla-refresh-token.local` with mode 600.
4. Copy the token value into the `TESLA_REFRESH_TOKEN` Script Property. Do not print it, paste it into chat, or commit it.

The owner `同步紀錄` verification happens in the owner setup step, after the frontend is deployed.

Rotate the Tesla client secret after development and deployment are complete. Update `TESLA_CLIENT_SECRET` in Script Properties, then verify one sync.

### 4. Frontend

`config.js` contains only the Apps Script URL:

```js
window.APP_CONFIG = {
  API_URL: '<Apps Script Web app URL>',
};
```

Deploy the static files to GitHub Pages. The owner view gets its Sheet link from the owner API, which derives it from the `SHEET_ID` Script Property; the Sheet URL is not committed to the repository.

### 5. Cars, rates, and the owner URL

1. Add one row per car to `Cars`: `id`, `name`, `active`, `createdAt`. Use `TRUE` for active. Leave `peakFactor` blank (defaults to 1); bill calibration fills it.
2. Open the owner URL on the deployed site: `https://<your-user>.github.io/ev-charge-log/?owner=1`.
3. Press `更新費率`; confirm the current month appears and the peak window is 16:00–23:00. If CLP changes the page format, enter or correct the row in `Rates` and set `manualOverride=TRUE`.
4. Run one owner `同步紀錄` and confirm the Wall Connector site is discovered.
5. Copy each family link from the owner view and send it to that car's driver.
6. Keep the owner URL private. The owner mode has no key or login; anyone with the URL can manage.

### 6. Deployment runbook (CCTV/evidence release, v26)

1. **Apps Script:** add `Vision.gs` and `Heartbeat.gs` as new files and update `Code.gs`, `SheetRepo.gs`, `Logic.gs`, and `Tesla.gs` as changed. Save, then Deploy -> Manage deployments -> Edit -> Version: New version (v26). The deployment URL stays the same.
2. **Heartbeat:** after deploying, run `installHeartbeat()` once from the Apps Script editor. It installs the one-minute `heartbeatTick` trigger and writes `HEARTBEAT_PLAN`; `removeHeartbeat()` removes the trigger. Deployment and trigger installation require explicit owner approval.
3. **Script Properties:** keep the existing values. Add `CLOUD_VISION_API_KEY` when ready; add `DEEPSEEK_API_KEY` only if the VLM is used. Enter them manually; never in chat, a report, the Sheet, or git.
4. **Config seeding:** run `setup()` once from the Apps Script editor to seed the Config defaults. Set `relay.crop` to the ROI; use `full` only for the test camera. Leave `snapshot.retentionDays=30` unless a different retention is intended.
5. **Pi:** run `sudo ev-relay-update` (or copy the new `tapo_relay.py` to `/opt/ev-relay/`), then confirm success with observable evidence rather than a log line (the relay logs config errors, capture/cleanup errors, a one-time `crop required` warning, and the cleanup `deleted`/`failed` counts; use these to diagnose, but verify the artifacts): `systemctl status ev-relay` shows the service running, `/var/lib/ev-relay/config.json` exists and its modification time advances after the first cycle (the Pi rewrites it only after a successful signed config response), and a cropped snapshot appears in the owner view (or the private Drive snapshot folder) at the next `relay.intervalSeconds`. After the first scheduled cleanup, the Pi log shows `cleanup deleted: <n> failed: <m>`; `failed` must stay 0, and a nonzero count or a `cleanup warning` line means Drive trash is failing and retention is stalling. Later tuning needs no SSH.
6. **Verify:** after plates and the Vision key are set, run one owner `同步紀錄` and confirm plate OCR on one session. Enable the VLM only after the DeepSeek provider trial. Confirm the owner UI shows the crop/suggestion, family record photos load without a Google login, and an owner correction appends Feedback and updates `Plates` (a family claim or reassignment appends Feedback only).
7. **Physical and evaluation:** install/aim the camera, capture day and night frames, set the ROI, and confirm the guest car stays outside the crop. Run at least 20 real sessions covering day/night and a guest car, review precision and unknown rates, and keep human confirmation. A 95% precision threshold is a future auto-assign gate, not enabled now.

## Local development

```bash
npm test
PORT=8787 node test/dev-server.mjs
```

Open:

- Family: `http://127.0.0.1:8787/?car=model3`
- Owner: `http://127.0.0.1:8787/?owner=1`

The mock server seeds one completed matched session and one unassigned session, and reports a live 7.2 kW charging status.

Node 20+ is required for the built-in test runner (verified on v20.20.2). There are no runtime dependencies and no build step; `jsdom` is a test-only devDependency installed by `npm ci`.

## API

`GET`:

- `?car=<id>` returns `{ ok, car, records, unassigned, rates, bills, serverTime }` for that car. `unassigned` is the list of unclaimed Tesla sessions. `bills` contains published bill shares only: `{ periodStart, periodEnd, cutoff, units, peakKWh, offPeakKWh, total, loggedKWh, myKWh, myShare, myAmount, publishedAt }`. Evidence URLs are stripped from every family record.
- `?owner` returns `{ ok, cars, records, rates, bills, sheetUrl, serverTime }` for the owner; each car includes `peakFactor` and `description`, and records include the suggestion fields and private `evidenceUrl`.
- `?status=1` returns `{ ok, charging, powerW, energyWh, state, available, sampledAt }` from the Wall Connector live status. `energyWh` may be null.

`POST` with a `text/plain` JSON body:

- `{ action: 'delete', id, car }`
- `{ action: 'sync' }` (all cars) or `{ action: 'sync', car }`
- `{ action: 'assign', id, car }`
- `{ action: 'claim', car, id }` (family-scoped unassigned claim)
- `{ action: 'liveClaim', car }` (family; one claim attempt while charging, returns the existing claim or a verdict, and ensures one pending `start` row for an open live claim)
- `{ action: 'identify', id, force? }` (owner; runs plate/VLM identification without assigning)
- `{ action: 'ignore', id }` (owner; only unassigned; records `guest` feedback and the Ignored Tesla key)
- `{ action: 'reassign', id, car }` (owner; only assigned; recomputes the peak split)
- `{ action: 'refreshRates' }`
- `{ action: 'bill', bill: { periodStart, periodEnd, cutoff, units, peakKWh, offPeakKWh, energyCharge, fuelCharge, others, total, fileName } }` returns `{ ok, bill, calibration }`; saving a bill with peak/off-peak refits per-car factors and reports `{ applied, billsUsed, updatedCars, recomputed, periods }`. Saving clears `publishedAt`.
- `{ action: 'publishBill', periodStart, periodEnd }` returns `{ ok, bill, allocation, notificationQueued }` and sets `publishedAt`. It is rejected if the period still contains any `unassigned` session or has no assigned kWh.
- `{ action: 'snapshot', id, capturedAt, width, height, image, signature }` and `{ action: 'relayConfig', at, signature }` and `{ action: 'cleanup', at, limit, signature }` are Pi-only, HMAC-signed with `RELAY_HMAC_SECRET`, and reject a timestamp outside ±10 minutes. `snapshot` accepts a JPEG body up to the image limit and is idempotent by id; `relayConfig` returns only the parsed `relay.*` values and `updatedAt`; `cleanup` trashes expired Drive files and deletes the `Snapshots` rows whose file was trashed or already missing, returning `{ deleted, failed }` counts (a failed trash keeps the row for the next cleanup).
- `{ action: 'outbox', at, signature }` and `{ action: 'ackNotification', id, status, at, error, signature }` are Pi-only, HMAC-signed with `RELAY_HMAC_SECRET`, and reject a missing/invalid signature or a timestamp outside ±10 minutes. The signed strings are `outbox\n<at>` and `ackNotification\n<id>\n<status>\n<at>\n<error>`. `outbox` returns `{ enabled, notifications }` with fresh pending rows only; it marks pending rows older than 24 hours `skipped` and excludes them. `ackNotification` accepts `sent` or `failed`, keeps a failed row `pending` until `attempts` reaches 3, then marks it `failed`. Both are Phase 2 interfaces and are not family APIs.

The response envelope is `{ ok: true, ... }` or `{ ok: false, error }`. Apps Script returns HTTP 200 for API errors; the client checks `ok`.

## Security

- No accounts and no secrets in the frontend. The Apps Script URL and each family `?car=` URL are capabilities.
- Each family `?car=` URL is a capability: anyone who has it can delete that car's records and claim unassigned Tesla sessions to that car. Share it only with that car's driver.
- A car QR encodes the plain family link `?car=<id>`; it creates no record. Treat the QR like the family link.
- The owner view is selected by `?owner` and has no key or login. Anyone who has the app URL and adds `?owner` can sync Tesla, refresh rates, assign sessions, and export. Keep the owner URL private; this is an accepted trade-off for a family-only app.
- Tesla credentials live only in Script Properties.
- Snapshot JPEGs are stored in a private Drive folder; nothing is published. Family payloads omit `evidenceUrl`, and `?latest=1` omits Drive IDs, so a family link never receives the Drive link. Record images are served through `?recordImage=<recordId>` without authentication, the same capability model as the rest of the API.
- Only the cropped charging-slot image is uploaded. The full CCTV frame stays on the camera's own recording; `relay.crop=full` is a controlled-test exception.
- Cloud Vision and DeepSeek credentials live only in Script Properties. The `Config` tab holds non-secret tunables; plates and car descriptions stay in the Sheet. Never commit or paste any of them.
- Snapshot, config, and cleanup requests use HMAC-SHA256 with a ±10-minute timestamp window; snapshot ingest also enforces body/image limits, JPEG magic, and idempotency.
- `outbox` and `ackNotification` use the same HMAC-SHA256 and ±10-minute window. They are Pi-only, not family APIs; family and owner payloads never include notification rows.
- No production WhatsApp sender is deployed. The Phase 2 code is limited to one configured group JID, send-only through one wrapper, with no inbound handlers, no history sync, no other JIDs, and no chat content in logs. Baileys on the main number is a linked device: code-level send-only isolation cannot guarantee account-level metadata isolation, and a ban can affect the personal account.
- Bill PDFs are parsed in the browser and never uploaded; only the extracted bill numbers and the file name are stored in the Sheet.
- The Sheet is link-shared as of the current owner choice; anyone with the link can read the log. It now also holds plates, car descriptions, feedback, and private evidence links, so set General access to Restricted if you want it private. The link is not in this repository: `SHEET_ID` is a Script Property and the owner API derives the link.
- Family actions require a valid car ID; owner actions require only the Apps Script Web App URL.
- `index.html` uses `<meta name="referrer" content="no-referrer">`; owner external links use `rel="noreferrer"`.
- A leaked family URL allows that car's delete and claims. Remove the car from the `Cars` tab to stop the old link; existing records stay in the `Log`.
- A leaked Tesla secret or refresh token must be rotated. Rotate the client secret in the Tesla developer portal and replace `TESLA_CLIENT_SECRET`; revoke the app grant if a refresh token leaked.
- If the owner URL is exposed, create a new Apps Script deployment URL and update `config.js`; every family link keeps working after the frontend redeploy.

## Known limits

- Tesla cannot identify which car used the Wall Connector. Attribution is the automatic live claim (DeepSeek VLM), a family claim, or an owner assign. A missed start is intentionally silent.
- If the automatic claim fails or is missed, the session becomes `unassigned`; the family can claim it or the owner can assign it.
- Peak/off-peak is estimated from session start and duration, then shifted by the car's learned `peakFactor`. It is still not measured per minute, so an irregular schedule can differ from the bill; charge cars from the bill total split by kWh share, not from the peak/off estimate.
- The vehicle may report DC-side energy; the AC meter can differ.
- CLP page scraping and PDF extraction are fragile. If the PDF text cannot be parsed (for example a scan or password-protected file), enter the bill fields manually; nothing is uploaded.
- The live charging kWh/cost is an estimate from the last Wall Connector power sample; the completed Tesla session is authoritative. The card polls every 5 minutes while the page is visible (one Tesla call per poll) and interpolates every second.
- There is no cron for Tesla sync and no ScriptApp cleanup trigger. Snapshot cleanup is triggered by the Pi every hour by default; if the Pi is offline, expired snapshots remain until it returns. There is no outside-charger support.
- The plate may be outside the crop (for example a side-on car), and night/IR frames may be unreadable. The VLM and manual selection are required fallbacks, not optional. `heartbeatTick` does not run plate OCR, so an automatic start claim depends entirely on a reference-photo VLM match.
- Cloud Vision's free tier and the paid DeepSeek API can be rate-limited or unavailable in Hong Kong; plate OCR and manual selection keep working without the VLM. A VLM outage suppresses new automatic start claims; existing records and manual claim/assign are unaffected.
- Start detection is bounded by the Wall Connector status cache and the adaptive plan: a start can take about 10–11 minutes to appear, and an off-peak check is due at most every 30 minutes. A charging episode that starts and ends between checks is never auto-claimed.
- No WhatsApp sender is deployed: `Notifications` rows stay `pending` until an outbox poll, and a pending row older than 24 hours is marked `skipped` rather than delivered. `waBot.enabled` has no effect until the owner approves the Windows/Pi sender deployment.
- The 1-minute peak / 30-minute off-peak plan is costed at about US$4.32/month for charger-status calls at the current Tesla data-request price and the ten-minute status cache; with the 30-minute scheduled sync, background API cost is about US$7.20/month. A price change, UI use, or a disabled cache changes that estimate.
- Old `evidenceUrl` links become stale after snapshot retention; the Log row and Feedback remain.
- If trashing a Drive file fails transiently (rate limit or service error), its `Snapshots` row is kept and retried at the next cleanup run; a file is only orphaned if it is missing permissions or the row is removed by hand. A partial failure appears in the Apps Script execution log and in the Pi log as `cleanup deleted: N failed: M` plus one `cleanup warning` line.
- `同步紀錄` on the owner view initializes the last 30 days as unassigned sessions when there is no cursor or `SYNC_FROM`. Family page loads run identify but do not initialize that window. Each sync is one Tesla telemetry request, not one request per session.
- CSV is a snapshot; refresh it after new records.
- CSV content is unit-tested; the owner export button and toast were smoke-tested in WKWebView. File delivery in a normal browser is unverified until a live end-to-end run.

## Tests

```bash
npm test
npm --prefix tools/wa-bot test
```

The suite currently has 343 tests and covers frontend logic, API payloads, Apps Script logic, Sheet migration, Sheet date-cell coercion, Tesla token/session mapping, CLP parsers, rate validation, duplicate-rate handling, bill PDF parsing (including the inferred cutoff), bill storage/allocation, bill-period filtering, bill-row composition and fingerprint helpers, publish gating, per-car peak-factor calibration, owner actions, family claims, the latest-month period default, plain-URL QR generation, removal of the manual start UI and `append` action, delete-release behavior, lock scope, live charging estimates, 12-hour Hong Kong time, remote config parsing/clamping and signatures, crop command construction and fail-closed capture, snapshot ingest and retention cleanup (including Drive trash success, failure, and missing-file paths), plate/VLM identification and policy suppression, the adaptive heartbeat plan and trigger install, one-attempt start claims (including reference-only and policy-gated VLM rejection and `vision.engine=off`), the notification outbox and signed `outbox`/`ackNotification` actions, end-notification gating, the provisional `charge_stopped` row and its forced-fresh-read gating, feedback/reassign/ignore (including the Ignored sync skip), and the API envelope. Thirty-five jsdom integration tests drive the real UI modules against the Apps Script VM with mocked Tesla, CLP, and Sheet data. The bill upload path was verified in a real browser against a real CLP bill export, including its split-cell sub-period rows; the parser also normalizes NFKC compatibility CJK forms. Browser smoke tests are documented in the implementation plan.

CI: [`.github/workflows/test.yml`](.github/workflows/test.yml) runs `npm ci && npm test` on Node 20 for every push and pull request.

`npm --prefix tools/wa-bot test` runs the Phase 2 sender suite separately: config parsing (including the optional `WA_AUTH_DIR`), message formatting for start, charge-stopped, end, and bill, the signed outbox client, poller backoff and the ack gates (including `waBot.enabled=false` with a pending row), and the source-isolation gate. The gate reads every `tools/wa-bot/src/*.mjs` module and fails if the socket registers any `ev.on` event other than `creds.update` and `connection.update`, if `index.mjs` starts the poller before the connection opens, exits on close without awaiting the saved creds write, stops passing `config.groupJid` to the poller, gains an inbound handler, enables history sync or presence, uses any non-send WhatsApp operation, or adds a second `sendMessage` call site. Its tests need no network, credentials, or group JID. Do not install this suite on a Pi or pair WhatsApp as part of the repository checks; see `tools/wa-bot/README.md`.

## License

Personal project; no license file.
