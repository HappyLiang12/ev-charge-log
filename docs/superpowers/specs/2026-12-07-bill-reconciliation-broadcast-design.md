# Bill Reconciliation Broadcast and Family Billing UI Design

**Date:** 2026-12-07
**Status:** Approved for implementation
**Related:** `AGENTS.md`, `README.md`, `docs/superpowers/specs/2026-12-05-whatsapp-charging-notifications-design.md`

## 1. Goal

When the owner publishes a bill allocation, enqueue one WhatsApp group message that states how much each car owes. The family app shows the published bill after its next load or sync. The month selector keeps both bill-period and calendar-month options, but drops the misleading "all months" option. Charging start/end messages use the new ASCII punctuation and 24-hour time format.

## 2. Non-goals

- No payment link or AlipayHK QR in the message. AlipayHK does not document a permanent text collection URL; this can be added later after the owner tests link stability.
- No inbound WhatsApp handling, history sync, presence, receipts, or AI bot integration. The sender remains send-only and group-only.
- No backfill or re-broadcast of bills published before this feature is deployed.
- No removal of duplicate calendar-month options when a bill period overlaps a month.
- No automatic family polling or websocket. Family updates on the next page load or manual sync.
- No configurable message templates or per-event enable switches. The notification envelope and sender formatter registry are generic, but the current event set stays explicit in code.

## 3. Decisions

| Topic | Decision |
| --- | --- |
| Broadcast trigger | After a successful `publishBill`; no message when publish fails |
| Re-publish | Broadcast again only when the allocation changes (option C) |
| Message content | Car name, kWh, amount; no percentage, no total, no payment link |
| Zero-usage cars | Include every active car; inactive cars with no usage are omitted |
| Payment | No AlipayHK link for now |
| Family refresh | Next page load or manual sync only |
| Dropdown | Keep bill and month options; remove "all months" |
| Month label | `2026 年 10 月` |
| Bill label | `帳單：2026 年 10 月 3 日 – 11 月 4 日` |
| Notification model | Thin generic envelope: open `type`, JSON `payload`, sender formatter registry |
| Time format | 24-hour `HH:mm`, Asia/Hong_Kong |

## 4. Architecture

```mermaid
flowchart LR
  OWNER[Owner publishes bill] --> PUB[publishBill]
  PUB --> ALLOC[billAllocation_]
  ALLOC --> ENQ[enqueueNotification_ type=bill]
  ENQ --> OUT[(Notifications.payload)]
  OUT -->|HMAC outbox poll| BOT[Send-only Baileys sender]
  BOT --> GROUP[WhatsApp family group]
  PUB --> FAM[Family API]
  FAM --> UI[Family page load/sync]
```

| Component | Responsibility |
| --- | --- |
| `Code.gs` `publishBillAction_` | Publish gate, allocation, bill notification enqueue |
| `SheetRepo.gs` | Generic `payload` column, generic enqueue/dedupe/requeue |
| `Heartbeat.gs` `outboxAction_` | Return pending rows including parsed payload |
| `tools/wa-bot` | Format and send start, end, and bill messages |
| `family.js` / `owner.js` | Dropdown labels, bill cards, publish feedback |

## 5. Generic Notification Envelope

### 5.1 Schema

Add one optional column to `NOTIFICATIONS_COLUMNS`:

```text
payload
```

`ensureHeader_` appends missing columns automatically, so existing rows need no migration and keep an empty payload. `normalizeNotificationRow_` parses `payload` as JSON and returns an object or `null`; invalid JSON must not make the outbox fail.

Existing start/end rows keep using `recordId`, `car`, `carName`, `startAt`, `endAt`, `kWh`, and `cost`. They are not migrated.

### 5.2 Generic enqueue

Add:

```text
enqueueNotification_(event)
```

The helper wraps `appendNotification_` and supports:

- any `type`
- a JSON-serializable `payload`
- the existing legacy fields
- `requeueFailed` for an existing `failed` or `skipped` row

It does not interpret the notification type. New event types are added by choosing a `type`, writing a payload, and adding a sender formatter.

### 5.3 Sender formatter registry

`tools/wa-bot/src/messages.mjs` exports one formatter per type. `poller.mjs` uses a registry:

```text
{ start, end, bill }
```

An unknown type is a delivery error, never a fallback that sends raw payload text.

## 6. Bill Publish Flow

`publishBillAction_` already rejects unassigned sessions and periods with no assigned kWh. After `updateBillPublished_` succeeds:

1. Reuse the allocation computed by the publish gate.
2. Build payload rows from the allocated cars. Start with allocation rows sorted by kWh descending. Append every active car that has no allocation row with `kWh: 0`, `amount: 0`, in `Cars` sheet order.
3. Inactive cars appear only when they have usage in the period.
4. Build the event key:

```text
bill:<periodStart>:<periodEnd>:<fingerprint>
```

The fingerprint is a SHA-256 hex digest of a canonical, car-id-sorted JSON array of `[carId, kWh, amount]` using the allocation's own rounded values. Car names are not part of the fingerprint. A name-only correction does not re-broadcast; a car set, kWh, or amount change does.

5. Enqueue `type: "bill"` with the payload in a `try` block.

If enqueue fails, publish still succeeds. Log a warning and return `notificationQueued: false`; do not roll back `publishedAt` and do not fail the publish response.

### 6.1 Re-publish behavior

| Existing event key | Action |
| --- | --- |
| `pending` | Reuse it; no new row |
| `sent` | Reuse it; no new row |
| `failed` or `skipped` | Reset it to `pending`, clear `lastError` and `sentAt`, then let the sender retry |

A failed delivery is not a successful broadcast, so requeueing it does not violate the "only changed allocations re-broadcast" rule.

## 7. Message Formats

### 7.1 Start and end

```text
🚗 Vigo 開始充電 (09:35)
✅ Vigo 完成充電 (09:40): 1.2 kWh, HK$1.23
```

Rules:

- ASCII parentheses, colon, and comma.
- 24-hour `HH:mm` in Asia/Hong_Kong.
- kWh to one decimal; cost to two decimals.
- End time is omitted only when `endAt` is empty.

### 7.2 Bill

```text
🧾 帳單：2026 年 10 月 3 日 – 11 月 4 日
Vigo 39.7 kWh — HK$56.71
iX3 15.0 kWh — HK$23.45
Model3 0.0 kWh — HK$0.00
```

Rules:

- No percentage, total, or payment link.
- Active zero-usage cars are included as `0.0 kWh — HK$0.00`.
- Car order follows allocation order (kWh descending), then active zero-usage cars in `Cars` order.
- Amounts use two decimals; kWh uses one decimal.

## 8. UI Changes

### 8.1 Dropdown

Both family and owner dropdowns:

- Remove the `all` option.
- Keep bill-period options and calendar-month options, even when they overlap.
- Default to the newest bill when one exists; otherwise the newest month with records; otherwise the current month.
- `filterByPeriod('all')` may remain internally for tests and legacy callers, but the UI never offers it.

Labels:

| Option | Label |
| --- | --- |
| Month | `2026 年 10 月` |
| Bill | `帳單：2026 年 10 月 3 日 – 11 月 4 日` |

Date formatting:

- Same year: `YYYY 年 M 月 D 日 – M 月 D 日`
- Different years: `YYYY 年 M 月 D 日 – YYYY 年 M 月 D 日`
- No leading zero in month or day.

### 8.2 Bill cards

Family and owner bill-card titles use the same date label without the `帳單：` prefix:

```text
2026 年 10 月 3 日 – 11 月 4 日
```

Amounts, kWh, and share text stay unchanged.

### 8.3 Publish feedback

After a successful publish, the owner toast reflects the backend result:

- queued: `已發布分攤；WhatsApp 通知已排隊。`
- enqueue failed: `已發布分攤；WhatsApp 通知排隊失敗，請重新發布。`

Family has no new polling. The next load or sync shows the published bill.

## 9. Reliability and Error Handling

- Publish gate failures enqueue nothing.
- Enqueue failure never rolls back a published bill.
- The outbox 24-hour stale gate still applies. If the sender is disabled, pending bill rows become `skipped` after 24 hours; re-publishing can requeue them.
- `waBot.enabled` stays `false` until Phase 2 delivery is separately approved.
- Sender retry behavior is unchanged: three failed attempts mark a row `failed`.

## 10. Security and Privacy

- `payload` contains only bill dates, car display names, kWh, and amounts.
- No Drive file IDs, Sheet IDs, HMAC secrets, group JIDs, or payment links enter the payload.
- Family and owner payloads still exclude Notifications rows.
- `outbox` and `ackNotification` remain HMAC-signed Pi interfaces.
- No inbound WhatsApp handler, history sync, presence, receipts, or extra JIDs.
- A future AI bot is a separate Phase 3 design and must not be added under this change.

## 11. Testing

### Apps Script

- Successful publish enqueues one `bill` row with parsed payload.
- Failed publish enqueues nothing.
- Same allocation reuses the event key and does not add a row.
- Changed allocation adds a row with a new event key.
- Active zero-usage car appears with 0 kWh / 0 amount; inactive zero-usage car does not.
- Inactive car with usage appears.
- Enqueue failure keeps the publish successful and returns `notificationQueued: false`.
- `failed` / `skipped` rows requeue to `pending` without creating a duplicate.
- Outbox returns `payload`; stale pending rows still become `skipped`.
- Existing start/end notifications remain readable.

### Sender

- Start and end output matches the exact ASCII template.
- Bill output matches the exact Chinese date and per-car template.
- Formatter registry dispatches `bill`; unknown type does not send a fallback.
- Existing HMAC outbox and ack tests remain green.

### UI

- Family and owner dropdowns contain no `all` option.
- Bill and month labels match the formats above.
- Default selection is newest bill, then newest month, then current month.
- Bill-card titles use the Chinese date label.
- Family reload/sync shows a newly published bill.
- No horizontal scroll regression on the family mobile viewport.

## 12. Rollout

1. Merge the implementation PR.
2. Deploy a new Apps Script version; the first `Notifications` read appends the `payload` header automatically.
3. Deploy the updated sender to the Windows host and, when ready, the Pi.
4. Keep `waBot.enabled=false` until Phase 2 delivery is separately approved.
5. Do not backfill or re-broadcast existing published bills; only new publish actions produce messages.

Live publish verification mutates shared state and requires explicit owner approval. If it is not run, record it as NOT RUN with the reason.

## 13. Acceptance Criteria

- Publishing a bill creates exactly one WhatsApp notification for that allocation.
- Re-publishing the same allocation creates no second message.
- Re-publishing a changed allocation creates a new message.
- The message lists every active car, including zero-usage Model3, with kWh and amount, and no total or percentage.
- Start and end messages match the ASCII, 24-hour templates.
- Family and owner dropdowns have no "all months" option and use the approved labels.
- Family sees the published bill on the next load or sync.
- All existing tests pass, and new tests cover the cases in Section 11.
- No inbound WhatsApp behavior or payment link is introduced.
