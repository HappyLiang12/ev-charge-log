# Charge-Stopped Provisional Notification and Period Default Design

**Status:** Approved design, 2026-12-08

**Scope:** EV Charge Log WhatsApp notifications and owner/family period selector.

## Summary

The current `end` notification is enqueued only when a live claim is matched to a completed Tesla `telemetry_history` session. For the iX3, that session can remain unavailable for hours after charging stops, so a message that says "completed at 02:31" can arrive at 07:44.

The sender is not the problem: it sends within its poll interval after the row exists. The delay is upstream, in session finalization.

This design adds a neutral provisional message when the charger is still plugged but no longer delivering power. It does **not** claim the car is full, because the Tesla Wall Connector cannot distinguish "reached charge limit" from "scheduled or load-management pause". The final settlement message remains the accurate kWh/cost message. Unplugging does not produce a WhatsApp message.

The design also changes the owner and family period selector default from the latest bill period to the latest month.

## Evidence

- 2026-12-08 iX3 session: Tesla start `21:20:44 HKT`, Tesla end `02:31:16 HKT`, 34.132 kWh, 18,632 seconds.
- End notification row was created at `07:43:46 HKT`; the sender acked it at `07:44:21 HKT` (35 seconds). The five-hour delay is enqueue/detection, not sender delivery.
- Raw charger status at charge start (19:03 HKT): `wall_connector_state=1`, `ocpp_status=1`, `power=6695.6 W`, `wall_connector_fault_state=8`.
- Charger status during the later stop (22:12:42 HKT): `charging=false`, `power=0`, `state=4`. The normalized `state` is derived from `wall_connector_state`.
- Prior unplugged observation: normalized `state=2`, `power=0`.
- Tesla's public Energy Endpoints documentation describes the endpoints and units but does not define the values of `wall_connector_state`, `ocpp_status`, `powershare_session_state`, `wall_connector_fault_state`, or `dry_contact_control_state`, and does not document when a `telemetry_history?kind=charge` session becomes available.
- Community reports map state `1` to charging, `2` to unplugged, and `4/5` to plugged but no power. State `5` was not observed on this site; the design treats `4` and `5` the same.
- The iX3 is a BMW. Tesla Fleet Telemetry and `vehicle_data` charge states apply to Tesla vehicles and cannot be used to detect full charge for the iX3.

## Goals

- Tell the user promptly that charging has stopped, without pretending the car is full.
- Keep the final kWh/cost message accurate and separate from the provisional message.
- Do not send a WhatsApp message when the user unplugs the car.
- Default owner and family period selectors to the latest month.
- Preserve the existing notification outbox, HMAC, family-privacy, and single-group rules.

## Non-goals

- Detecting a true 100% state of charge for the iX3.
- Integrating BMW APIs, Tesla Fleet Telemetry, or `vehicle_data` polling.
- Notifying on unplug.
- Changing the WhatsApp group, bill calculation, or bill message.
- Changing the existing start notification.

## UX

### WhatsApp messages

| Event | Condition | Message |
| --- | --- | --- |
| `charge_stopped` (new) | Active charge episode has ended; charger is still plugged; `wall_connector_state` is `4` or `5`; power is `0`; no final `end` row exists | `⚡ iX3 充電已停止\n仍插住槍 · 結算中，最終 kWh / 費用稍後補上` |
| `end` (existing, final) | Tesla session is finalized and the live claim is filled | `✅ iX3 結算完成（02:31 完成）\n34.1 kWh — HK$XX.XX` |
| none | Charger state is `2` (unplugged) | No WhatsApp message |

The provisional message intentionally omits a precise completion time and kWh/cost. The final message carries the exact Tesla end time and amounts. If the final is delayed, the user has already been told that charging stopped.

### Owner and family UI

When an active live claim exists and the charger is not charging:

- state `4/5`: show `充電已停止（仍插槍）· 等待最終結算`
- state `2`: show `已拔槍 · 等待最終結算` (display only; no WhatsApp)
- after the final row: show the normal kWh/cost result

### Period selector default

Current behavior defaults to the latest bill period when bills exist:

- `family.js`: `fallback = billOptions[0]`
- `owner.js`: `selected = billOptions[0]`

New behavior:

- Default to the latest month option, `monthOptions[0]` (the first month in the reverse-sorted month list; normally the current month, even when it has no records).
- Keep bill options in the selector; users can still choose a bill period.
- Respect a user-selected value (`monthTouched`) across refreshes.
- Apply the same default in owner and family views.
- A "latest month with records" rule is a separate product change and is not part of this design.

## Architecture

### Notification model

Add a `charge_stopped` notification type.

- `eventKey`: `<recordId>:stopped`
- `type`: `charge_stopped`
- `recordId`, `car`, `carName`, `startAt`: copied from the open live claim
- `endAt`: the charger status `sampledAt` at detection (approximate stop observation, not the exact Tesla end)
- `kWh`, `cost`: empty
- Prerequisite: the `<recordId>:start` notification row exists.
- Skip if `<recordId>:end` already exists.
- Deduplicate on `eventKey`; repeated heartbeat ticks must not create another row.
- The row remains server-side; owner and family payloads do not include notification rows.

Add `formatChargeStopped` to the sender formatter registry. `formatEnd` changes to the settlement wording shown above, so the final message does not repeat "completed" after a provisional message.

### Detection flow

In `heartbeatTick`, when an active charging episode transitions to not charging:

1. Capture `endedEpisode` before resetting episode state.
2. Read a fresh `charger_live_status` (bypass the 600-second cache) to classify the state.
3. Run the existing end sync. If it creates an `end` row, stop; do not create a provisional row.
4. If the sync fails, continue with provisional handling; a failed Tesla sync must not suppress the "stopped" message.
5. Find open live claims (`source=live`, `kWh=null`, no `teslaKey`) that have a `<recordId>:start` row.
6. Require exactly one candidate; if zero or multiple, skip the provisional row to avoid naming the wrong car.
7. If charger state is `4` or `5`, enqueue `charge_stopped`.
8. If charger state is `2`, do nothing.
9. If charger state is unknown, do nothing.

```mermaid
sequenceDiagram
  participant H as heartbeatTick
  participant C as charger_live_status
  participant S as Tesla sync
  participant N as Notifications
  participant W as WhatsApp sender
  H->>H: active episode ends
  H->>C: fresh status
  H->>S: end sync
  alt final end exists
    S-->>N: no provisional
  else no final
    alt state 4/5 and exactly one live claim
      H->>N: charge_stopped (pending)
      N->>W: 已停止 provisional
    else state 2 or ambiguous
      H-->>N: no provisional
    end
  end
  S-->>N: end (pending, later)
  N->>W: 結算完成 final
```

### State mapping

| Charger state | Meaning for this design | Action |
| --- | --- | --- |
| `1` | Charging | No provisional |
| `2` | Unplugged | No WhatsApp |
| `4` | Plugged, no power (observed 2026-12-08) | Provisional `charge_stopped` |
| `5` | Plugged, no power (community mapping; not observed here) | Treat as `4` |
| other/unknown | Unknown | No provisional |

`ocpp_status`, `powershare_session_state`, `dry_contact_control_state`, and `wall_connector_fault_state` are not used. `wall_connector_fault_state=8` was observed during normal charging and is not treated as a fault.

### Fresh-read cost

The fresh read is one extra `charger_live_status` request per charge episode, not a new polling loop. It is needed because the 600-second cache may still show the previous state and could misclassify `4/5` versus `2`.

Current background usage is approximately 72 status and 48 sync requests per day. One or two extra requests per day is negligible relative to the 60 requests/minute Fleet API limit and existing usage. The frontend keeps its 600-second cache; the heartbeat remains on the existing high/low plan.

### Period selector implementation

`family.js` and `owner.js` keep the existing option construction. Only the fallback changes:

- Family: use `monthOptions[0]` as the fallback instead of `billOptions[0]`.
- Owner: use `monthOptions[0]` instead of the first bill option.
- Keep the `monthTouched` guard so a manual selection survives refreshes.
- Keep bill options in the selector.
- Add UI tests for: bills exist and no user selection; user selects a bill and refreshes; latest month changes after new records.

## Edge cases

- **Scheduled or load-management pause**: state `4/5` can produce a "stopped" provisional even though charging may resume. The message says "stopped", not "full". A later final settlement remains accurate.
- **Unplug before or after a charging episode**: state `2` produces no WhatsApp provisional. The final still arrives when Tesla finalizes.
- **No start row**: no provisional. This preserves the rule that a session assigned after completion never produces an end-only announcement.
- **Final arrives first**: no provisional.
- **Multiple open live claims**: no provisional; the charger cannot safely identify the car.
- **Status unavailable**: no provisional.
- **Duplicate heartbeat**: `eventKey` dedupe prevents duplicate rows.
- **Stale cache**: the one fresh read at episode end avoids sending "still plugged" after unplug.

## Testing

Unit tests:

- `charge_stopped` event key, start prerequisite, final precedence, and dedupe.
- State mapping: `1`, `2`, `4`, `5`, unknown.
- No provisional for zero or multiple open claims.
- No provisional when final `end` already exists.
- `formatChargeStopped` and revised `formatEnd` copy.
- Fresh status called once per episode, not per heartbeat.

UI tests:

- Owner and family default to the latest month when bills exist.
- Manual bill selection is preserved across refresh.
- New records update the latest month default only when the user has not touched the selector.

Live verification (after implementation and deployment approval):

- Start a charge; confirm no provisional.
- Stop while plugged; confirm one `charge_stopped` row and one message.
- Run another heartbeat; confirm no duplicate.
- Unplug; confirm no provisional message.
- Let Tesla finalize; confirm one `end` row and one final message.
- Confirm owner/family live hints and period default.

## Risks and open points

- State `5` has not been observed on this site; it is treated as `4` per community mapping.
- The EVSE cannot distinguish full charge from a pause; the neutral wording is intentional.
- The final settlement can still arrive after unplug. The provisional message improves perceived latency but does not make the final data earlier.
- The latest-month default is the first month option, normally the current month, including a zero-record current month. A latest-month-with-records variant is out of scope.
- This spec does not authorize implementation, deployment, or any shared-state write.
