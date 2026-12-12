# Family-Triggered Start Claim and Notification Design

**Status:** Backlog / Proposed (not implemented)
**Date:** 2026-12-12
**Scope:** Make a family-page load promptly claim a charging session and enqueue the start notification without exposing `heartbeatTick`.

## Observed case

At 2026-12-12 around 11:39 HKT:

- The charger was charging Model3 at about 7.0 kW (`state 1`).
- No Model3 live claim or open record existed; owner pending was 0.
- No Model3 start notification existed; the Notifications outbox was empty.
- The last heartbeat was 11:29 HKT. Hour 11 is a low hour with a 30-minute interval, so the next heartbeat was due around 11:59.
- Loading the family page runs `liveClaim`; it can create a claim but never writes a start notification. `heartbeatTick` owns start notifications.

The user expects a family-page load while charging to claim the session and send the start message promptly, instead of waiting up to 30 minutes for the background heartbeat. Claim, start notification, sender delivery, and owner/family data must stay consistent, with no duplicate claims or start rows.

## Expected outcome

Opening a family page while the charger is charging and the car matches the captured image creates one live claim and one pending `start` notification, then the existing sender delivers it. Reloading the page, running a later heartbeat, or loading another family page does not create a second claim or a second start row.

`heartbeatTick` remains internal. No public heartbeat endpoint is added.

## Current behavior

```mermaid
sequenceDiagram
  participant Family as Family page
  participant API as Apps Script
  participant HB as heartbeatTick
  participant Outbox as Notifications

  Family->>API: liveClaim(car)
  API->>API: identify + append live claim
  API-->>Family: claimed
  Note over API,Outbox: no start row from liveClaim
  HB->>API: scheduled low-hour tick (up to 30 min later)
  HB->>Outbox: append start row
  Outbox-->>HB: pending; sender delivers
```

The claim is prompt, but the start message is bounded by the heartbeat interval. During low hours this can be 30 minutes.

## Options

| Option | Approach | Trade-off |
|---|---|---|
| **A — Extend `liveClaim` (recommended)** | After creating/returning an open live claim, ensure a `start` row exists under the same script lock. The family page needs no change. | Revises the current `liveClaim`-never-writes-start invariant; requires dedupe and retry tests |
| B — New family `startCheck` action | Add a family-capability action that runs heartbeat-equivalent claim/start logic. | Duplicates the live-claim/VLM path or wraps it; another public action |
| C — `liveClaim` then separate `startNotification` call | Family page calls two actions when a claim is created. | Race window, two round trips, more frontend states |
| D — Expose a heartbeat action | Family page triggers the internal heartbeat directly. | Rejected: exposes internal episode state and the "one attempt per episode" machine |

## Recommended design: Option A

`liveClaim` remains the only family action. It already performs one attempt per page load, returns an existing open claim without a new claim, and creates a claim only after a matching image. Extend it to ensure the start notification for that claim.

### Rules

- A start row is written only for an open `source=live` record with `kWh=null` and no Tesla key.
- The row uses the existing `eventKey = <recordId>:start`; `findNotificationByEventKey_` makes it idempotent.
- The start row is written under the same `withScriptLock_` as the claim write so the claim and notification cannot observe a half-written state.
- If the start append fails after the claim is written, the claim remains; the next `liveClaim` or heartbeat retries the start row. No duplicate can be created because the eventKey is stable.
- The heartbeat remains the background owner. Its existing claim path must also be able to ensure the start row for an open claim, so a failed append is not stranded.
- No start row for `not_charging`, `no_snapshot`, `other_car`, `policy_blocked`, an inactive car, or a completed/assigned record.
- `liveClaim` keeps its existing one-attempt-per-page-load behavior; it does not consume or reset heartbeat's `ATTEMPTED` episode state.
- No new public endpoint. `liveClaim` is already a family capability action.

### Invariant revision

The previous contract "`liveClaim` never writes a start notification" is explicitly replaced with:

> `liveClaim` may ensure the start notification for an open `source=live` claim. The start row still exists only after that live claim, is unique per record, and may also be ensured by `heartbeatTick`. The background heartbeat remains the primary owner of start detection.

This keeps the original reason for the rule—no duplicate or late start from a fallback claim—by using one stable eventKey and a bounded open-claim check.

### Flow

```mermaid
sequenceDiagram
  participant Family as Family page
  participant API as liveClaim
  participant Lock as Script lock
  participant Outbox as Notifications

  Family->>API: liveClaim(car)
  API->>Lock: identify + find open claim
  alt no open claim and image matches
    API->>Lock: append live claim
  end
  API->>Lock: ensure start row (<recordId>:start)
  Lock-->>API: existing or new pending start row
  API-->>Family: claimed
  Outbox-->>Outbox: sender polls within 45s
```

### Retry and bounds

- `liveClaim` already prunes pending starts older than `manual.pendingMaxAgeHours` (default 24 h), so an existing open claim is recent.
- Use the claim's record ID for the event key; do not use the snapshot ID, which changes every capture.
- A start append failure returns a normal claimed result if the claim is already written; the start row is retried on the next `liveClaim` or heartbeat. Do not delete the claim to "roll back" a notification failure.
- A `start` row is not created for a record that already has an `end` row.

## Acceptance

- Family page load while charging creates one claim and one pending `start` row.
- Reloading the family page returns the existing claim and does not add a second start row.
- A heartbeat after the live claim creates no duplicate start row.
- A heartbeat-created start followed by a family load creates no duplicate start row.
- If the first start append fails, the claim remains and the next live load/heartbeat retries exactly one start row.
- Not charging, no snapshot, other car, policy-blocked, inactive car, and completed sessions produce no claim/start.
- Owner pending and family data show the claim; family payloads still omit Notifications.
- Sender delivers the start message through the existing one-sender outbox; no new endpoint, no heartbeat exposure.
- Root tests, relay tests, and sender tests pass; a controlled live charging check is recorded or marked NOT RUN.

## Risks and decisions

- **Capability scope:** any holder of a family link can trigger the VLM/claim path by opening the page while charging. They can already do that today; the new part is the start message. The message is the intended behavior.
- **VLM cost:** no additional VLM call; `liveClaim` already performs one identify attempt per page load. The new work is a notification read/append under the existing lock.
- **Duplicate starts:** the stable eventKey and existing start lookup are the gate. Tests must cover both heartbeat-first and liveClaim-first ordering.
- **Late starts:** the existing pending-start pruning bounds open claims to 24 h; do not create a start for a record with an end row.
- **No new endpoint:** do not add a public heartbeat or a signed family heartbeat action. Option D is rejected.

## Backlog status

This is a product case for the main chat, not part of the Phase 0 observability implementation. The implementation plan is separate and should not be executed without approval.
