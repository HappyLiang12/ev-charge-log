# Lock Scope, Read Caching, and Sender Observability Design

**Status:** Phase 0 implemented on `feat/perf-observability` (`b9f5b4e`..`a1ad86e`, with the final-review fixes on the same branch); Phases 1–4 approved but not started or deployed.
**Date:** 2026-12-12
**Scope:** Apps Script API lock contention, family/owner UI latency, WhatsApp sender connection observability.

## Expected outcome

The family and owner views render their data without waiting for CCTV image I/O, the sender no longer loses poll opportunities to long UI reads, repeated reads are cached, and the UI loads image content progressively. All lock/UI improvement directions below are approved fixes; they are sequenced by impact.

Phase 0 adds logs first so improvements can be measured. It must not change API responses, cache semantics, Sheet data, notification state, or sender retry behaviour. WhatsApp `428/503` is logging-only in this scope; no backoff change is approved yet.

## Problem statement

`doGet` serializes owner, family, latest, latest-image, and record-image reads behind one 30-second script lock. The image paths perform Drive or URL fetches while holding that lock:

- `latestImage` fetches the full Drive file on every request and has no cache.
- `recordImage` resolves metadata and fetches a thumbnail/cache miss while holding the lock.
- Header migration can write on every read, so reads cannot currently skip the lock.
- `outbox` shares the same POST lock. A slow read or sync can make the sender wait 30 seconds and log a lock timeout.

With one user this is noticeable; with several users the lock queue grows. The UI also waits for images before the page feels complete.

The WhatsApp `428/503` closes are a separate layer. They are not caused by the script lock. The sender currently exits on every close and the container restarts; this may amplify transient disconnects, but message loss has not been observed.

## Current flow

```mermaid
sequenceDiagram
  participant UI as Family/Owner UI
  participant API as Apps Script doGet
  participant Lock as Script lock (30s)
  participant Drive as Drive/UrlFetch
  participant Outbox as WhatsApp sender

  UI->>API: owner/family + latestImage + recordImage
  API->>Lock: waitLock(30000)
  Lock-->>API: acquired
  API->>Drive: read snapshot / thumbnails (still locked)
  Drive-->>API: image bytes
  API-->>UI: JSON/base64
  API->>Lock: release
  Outbox->>API: outbox poll
  API->>Lock: waitLock(30000)
  alt lock still held
    Lock-->>API: timeout
    API-->>Outbox: error, retry next poll
  end
```

## Goals

1. Make API timing and lock contention observable without adding Sheet writes or changing responses.
2. Keep heavy image I/O from blocking data reads and the outbox.
3. Support short-lived, safe server-side caching for repeated reads.
4. Render data first and load images progressively on the client.
5. Make WhatsApp reconnect behaviour measurable with logs; do not change retry/backoff policy in this scope.

## Non-goals

- No change to billing, notification semantics, or WhatsApp group scope.
- No new third-party dependency.
- No metrics tab or metrics writes in the Sheet; logging must not add lock pressure.
- No logging of record IDs, Tesla keys, group JIDs, phone numbers, plates, secrets, URLs, or message bodies.

## Design decisions

| Decision | Choice | Reason |
|---|---|---|
| Lock timeout handling | Do not increase `waitLock` as the primary fix | Longer waits increase tail latency and queueing |
| Phase 0 | Structured logs first, no behaviour change | Establish a baseline before and after the approved lock/UI fixes |
| Image path | Move Drive/URL I/O outside the script lock | Image fetch is the longest lock holder and blocks data/outbox |
| Read path | Take a short lock only for migration, then read lock-free | One writer migration, many readers |
| Caching | Short TTL cache for owner/family/latest; thumbnail cache for images | Reduces repeated Sheet and Drive work across users |
| Latest image | Use a bounded thumbnail or chunked cache | `CacheService` values are limited; the current full image is about 280 KB |
| UI | Render data first; load snapshot and thumbnails after | Improves perceived latency without hiding real errors |
| Sender closes | Log timestamp/status only; no backoff change | Establish reconnect evidence before touching retry behaviour |
| Metrics storage | Apps Script execution logs / Cloud Logging | Sheet metrics would create the same lock contention |

## Phased plan

### Phase 0: Monitoring only

Add structured, privacy-safe logs to:

- `doGet` and `doPost`: action, total ms, lock wait ms, lock hold ms, ok/error class.
- Image paths: Drive time, image bytes, cache hit.
- `outbox`: pending count only. The outbox lock wait and ok/error class come from the sibling `evt:"api"` event for the same request, and `sent` is not emitted because acks are a separate `ackNotification` action.
- Sender: connection open/close with timestamp and status code; no JID or content.

Collect a 24-48 hour baseline. No thresholds are set until the baseline exists.

### Phase 1: Image I/O outside the lock

- Resolve snapshot/record metadata under a short lock.
- Release the lock before Drive/URL fetching and base64 encoding.
- Cache latest images by snapshot id using a bounded thumbnail or chunked value.
- Keep the existing response envelopes unchanged.
- Verify that owner/family data and outbox no longer queue behind image fetches.

### Phase 2: Lock-free read fast path and caching

- Run header migration once at setup/deploy and record a schema version.
- Add a read-only header check that falls back to a locked migration when needed.
- Make owner/family/latest reads lock-free in steady state.
- Add 10-30 second server caches for owner/family/latest, with write invalidation.
- Keep the cache key scoped by capability/car; never cache private image bytes in a shared key.

### Phase 3: UI progressive loading

- Render family/owner data and a skeleton before the snapshot loads.
- Lazy-load record thumbnails through the existing list rendering.
- Keep image failures visible as hints; do not silently hide them.

### Phase 4: Outbox lock isolation

- Make the signed `outbox` read use a short or lock-free path after header migration.
- Keep `ackNotification` writes on a short lock.
- Preserve the one-sender rule, HMAC checks, and outbox 24-hour stale gate.
- Verify that pending rows drain and that a UI read cannot make the sender miss a poll.

WhatsApp `408/428/503` remains log-only in this scope. Reconnect backoff is a separate decision after the logs establish whether the closes are network-driven or restart-driven.

## Logging contract

Allowed fields only:

| Field | Meaning |
|---|---|
| `evt` | `api`, `image`, `outbox`, or `wa` |
| `action` | API action or endpoint name |
| `ms` | Total duration |
| `lockWaitMs` | Time spent waiting for the script lock on the `evt:"api"` event for the request; recorded even when `waitLock` throws its timeout error |
| `lockHoldMs` | Time the lock was held |
| `ok` | Boolean outcome |
| `errorClass` | Sanitized class (`lock_timeout`, `validation`, `network`, etc.) |
| `records` | Count only |
| `bytes` | Response/image size only |
| `cacheHit` | Boolean |
| `driveMs` | Drive/URL fetch duration |
| `imageBytes` | Image byte count (raw bytes, not base64 characters) |
| `pending` | Outbox pending row count; emitted by `evt:"outbox"` only |
| `sent` | Whitelisted but not emitted in Phase 0: the outbox read reports no ack count, and `ackNotification` is a separate action |
| `waStatus` | Numeric WhatsApp close status |
| `at` | ISO timestamp |

The helper must whitelist these keys. Any extra key, including IDs or JIDs, is dropped.

`lock_timeout` matches wait/acquire wording next to `lock` as a whole word (for example `lock timeout`, `could not acquire lock`, `waitLock timed out`); messages such as `blocked` or `clock skew` stay in the generic `error` class.

## Acceptance

- Phase 0: every exercised API action emits one summary log with the allowed fields; no Sheet writes; no response changes; no private identifiers.
- Phase 1: image fetch happens outside the lock; lock wait and sender lock-timeout rate drop against baseline; no notification loss.
- Phase 2: steady-state reads do not wait on the lock; cache invalidation leaves no stale read beyond the TTL; sender pending stays at zero.
- Phase 3: data renders before images; image failures remain visible.
- Phase 4: outbox reads no longer queue behind UI/image work; pending rows drain without duplicates; `428/503` logs remain observation-only.

## Risks and rollback

- Header migration is the gating risk for lock-free reads. Keep the locked fallback until schema is confirmed.
- Cache invalidation must cover sync, claim, assign, delete, bill save, bill publish, and archive.
- Latest-image caching must stay below the cache value limit; prefer a 480 px thumbnail or chunked values.
- Logs add volume; use a small key whitelist and no payloads. Do not add Sheet metrics.
- Any phase can be rolled back by deploying the previous Apps Script version or reverting the sender image; Phase 0 logs are harmless.

## Follow-up planning

Phase 0 is implemented first so the approved fixes can be measured. Phases 1–4 are all approved implementation work and are sequenced by impact: image I/O and caching first, then lock-free reads/cache, progressive UI, and outbox lock isolation. WhatsApp `428/503` is log-only in this scope; backoff is deferred until the logs are reviewed.
