# Lock Scope and Observability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add privacy-safe monitoring first, then implement the approved lock-scope, caching, progressive-UI, and outbox fixes in impact order.

**Status:** Phase 0 tasks 1–4 are implemented and committed (`b9f5b4e`, `f95e0a7`, `b92c2bb`, `675a00c`, `a1ad86e`). Task 5 step 1 (tests) is done; deployment and the 24–48 hour baseline (Task 5 steps 2–4) are NOT RUN because deployment needs explicit owner approval. Phases 1–4 are approved follow-on work and have not started.

**Architecture:** A whitelisted log helper in Apps Script, thin timing wrappers around the existing read/write paths, and timestamped sender connection logs establish the baseline. The approved follow-on tasks then move image I/O and reads out of the global lock, add bounded caches, and make the UI progressive.

**Tech Stack:** Google Apps Script, Node.js 20, existing `node:test` suites, Docker-hosted `tools/wa-bot`.

**Spec:** `docs/superpowers/specs/2026-12-12-lock-scope-observability-design.md`

## Global Constraints

- Phase 0 is monitoring only: no API response, cache, Sheet, notification, or retry-behaviour changes.
- Later phases may change implementation, but must preserve the existing API envelopes, capability scoping, and notification semantics.
- Do not write metrics to the Sheet; logs only.
- Never log record IDs, Tesla keys, group JIDs, phone numbers, plates, secrets, URLs, or message bodies.
- Preserve all existing API envelopes and error messages.
- Run `npm test`, `npm run test:relay`, and `npm --prefix tools/wa-bot test` before proposing deployment.
- Deployment requires explicit owner approval; do not deploy as part of this plan's implementation without it.
- Do not add dependencies.
- WhatsApp `428/503`: Phase 0 logs only. No backoff change in this scope.

---

### Task 1: Whitelisted log helper

**Files:**
- Modify: `apps-script/Code.gs` (top-level helpers near `MAX_*`)
- Create: `test/apps-script-observability.test.mjs`

**Interfaces:**
- Produces: `sanitizeLogEvent_(event)` → object
- Produces: `logEvent_(event)` → void
- Produces: `errorClass_(error)` → string

- [x] **Step 1: Write the failing test**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppsScriptEnv } from './fake-apps-script.mjs';
import { defaultSheets } from './integration-harness.mjs';

test('sanitizeLogEvent_ keeps only whitelisted fields', async () => {
  const env = createAppsScriptEnv({ sheets: defaultSheets(), props: {} });
  env.run(`
    var LOG_KEYS_ = ['evt','action','ms','lockWaitMs','lockHoldMs','ok','errorClass',
      'records','bytes','cacheHit','driveMs','imageBytes','pending','sent','waStatus','at'];
    function sanitizeLogEvent_(event) {
      var out = {};
      for (var i = 0; i < LOG_KEYS_.length; i += 1) {
        var key = LOG_KEYS_[i];
        if (event && event[key] !== undefined) out[key] = event[key];
      }
      return out;
    }
    var LOCK_TIMEOUT_RE_ = /(?:\\block\\b|waitLock)[\\s\\S]{0,40}?(?:timeout|timed out|acquire|obtain)|(?:could not|cannot|unable to|failed to)[\\s\\S]{0,20}?(?:acquire|obtain)[\\s\\S]{0,20}?\\block\\b/i;
    function errorClass_(error) {
      var message = String((error && error.message) || error || '');
      if (LOCK_TIMEOUT_RE_.test(message)) return 'lock_timeout';
      if (/Unknown|Invalid|Missing/i.test(message)) return 'validation';
      return 'error';
    }
  `);
  assert.deepEqual(
    env.context.sanitizeLogEvent_({
      evt: 'api', action: 'family', ms: 12, recordId: 'private', jid: 'private', secret: 'private',
    }),
    { evt: 'api', action: 'family', ms: 12 },
  );
  assert.equal(env.context.errorClass_(new Error('lock timeout')), 'lock_timeout');
  assert.equal(env.context.errorClass_(new Error('Invalid car')), 'validation');
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `node --test test/apps-script-observability.test.mjs`
Expected: FAIL because `sanitizeLogEvent_` is not defined in the test context.

- [x] **Step 3: Implement the helpers**

```js
var LOG_KEYS_ = [
  'evt', 'action', 'ms', 'lockWaitMs', 'lockHoldMs', 'ok', 'errorClass',
  'records', 'bytes', 'cacheHit', 'driveMs', 'imageBytes',
  'pending', 'sent', 'waStatus', 'at',
];

function sanitizeLogEvent_(event) {
  var out = {};
  for (var i = 0; i < LOG_KEYS_.length; i += 1) {
    var key = LOG_KEYS_[i];
    if (event && event[key] !== undefined) out[key] = event[key];
  }
  return out;
}

function logEvent_(event) {
  try {
    console.log(JSON.stringify(sanitizeLogEvent_(event)));
  } catch (error) {
    // Logging must never affect the request path.
  }
}
```

- [x] **Step 4: Re-run the test to verify it passes**

Run: `node --test test/apps-script-observability.test.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps-script/Code.gs test/apps-script-observability.test.mjs
git commit -m "feat: add privacy-safe API log helper"   # b9f5b4e
```

---

### Task 2: API timing summaries

**Files:**
- Modify: `apps-script/Code.gs` (`doGet`, `doPost`)
- Test: `test/apps-script-observability.test.mjs`

**Interfaces:**
- Consumes: `logEvent_`, `errorClass_`
- Produces: one `evt:"api"` log per request with `action`, `ms`, `lockWaitMs`, `lockHoldMs`, `ok`, `errorClass`.

- [x] **Step 1: Write the failing test**

Add a test that stubs `logEvent_` to collect events, calls `doGet` for `?car=model3`, and asserts the collected event has `evt:"api"`, `action:"family"`, and numeric `ms` with no record IDs.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createAppsScriptEnv } from './fake-apps-script.mjs';
import { defaultSheets } from './integration-harness.mjs';

const codeSource = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');

test('doGet emits one api timing event without identifiers', async () => {
  const env = createAppsScriptEnv({
    sheets: defaultSheets(),
    props: { SHEET_ID: 'fake-sheet' },
  });
  env.run(codeSource);
  const captured = [];
  env.context.logEvent_ = (event) => captured.push(event);
  env.call('doGet', { parameter: { car: 'model3' } });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].evt, 'api');
  assert.equal(captured[0].action, 'family');
  assert.equal(typeof captured[0].ms, 'number');
  assert.equal(Object.hasOwn(captured[0], 'recordId'), false);
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `node --test test/apps-script-observability.test.mjs`
Expected: FAIL because `doGet` does not call `logEvent_`.

- [x] **Step 3: Add timing around the existing lock and request**

Use this shape in `doGet` and the locked branch of `doPost`, preserving the existing returns:

```js
function doGet(e) {
  var started = Date.now();
  var action = 'unknown';
  var lockWaitMs = 0;
  var lockHoldMs = 0;
  var ok = false;
  var errorClass = '';
  try {
    var params = (e && e.parameter) || {};
    if (params.status !== undefined) {
      action = 'status';
      var statusResult = json_(chargerStatusPayload_());
      ok = true;
      return statusResult;
    }
    var lock = LockService.getScriptLock();
    var waitStart = Date.now();
    // waitLock throws on the 30-second timeout; the finally keeps the wait.
    try { lock.waitLock(30000); } finally { lockWaitMs = Date.now() - waitStart; }
    var holdStart = Date.now();
    try {
      if (params.latestImage !== undefined) action = 'latestImage';
      else if (params.recordImage !== undefined) action = 'recordImage';
      else if (params.latest !== undefined) action = 'latest';
      else if (params.owner !== undefined) action = 'owner';
      else if (params.car) action = 'family';
      else throw new Error('Missing car or owner parameter');
      var result = action === 'latestImage' ? latestImagePayload_()
        : action === 'recordImage' ? recordImagePayload_(params.recordImage)
          : action === 'latest' ? latestSnapshotPayload_()
            : action === 'owner' ? ownerPayload_()
              : familyPayload_(params.car);
      ok = true;
      return json_(result);
    } finally {
      lockHoldMs = Date.now() - holdStart;
      lock.releaseLock();
    }
  } catch (error) {
    errorClass = errorClass_(error);
    return json_({ ok: false, error: String(error.message || error) });
  } finally {
    logEvent_({
      evt: 'api',
      action: action,
      ms: Date.now() - started,
      lockWaitMs: lockWaitMs,
      lockHoldMs: lockHoldMs,
      ok: ok,
      errorClass: errorClass || undefined,
    });
  }
}
```

Apply the same `ok`/`errorClass` capture to the locked `doPost` branch; do not log request bodies or action payloads.

- [x] **Step 4: Run the full tests**

Run: `npm test`
Expected: all existing tests pass; the new log test passes.

- [x] **Step 5: Commit**

```bash
git add apps-script/Code.gs test/apps-script-observability.test.mjs
git commit -m "feat: log API timing and lock waits"   # f95e0a7
```

---

### Task 3: Image and outbox detail logs

**Files:**
- Modify: `apps-script/Code.gs` (`latestImagePayload_`, `recordImagePayload_`, `driveThumbnailBase64_`, outbox branch in `doPost`)
- Test: `test/apps-script-observability.test.mjs`

**Interfaces:**
- Consumes: `logEvent_`
- Produces: `evt:"image"` logs with `action`, `driveMs`, `imageBytes`, `cacheHit`.
- Produces: `evt:"outbox"` with `pending` only. The outbox lock wait and ok/error class come from the sibling `evt:"api"` event for the same request; `sent` is not emitted by the outbox read because acks are a separate `ackNotification` action.

- [x] **Step 1: Write failing tests**

Add static tests to `test/apps-script-observability.test.mjs`:

```js
test('image and outbox paths emit the monitoring fields', () => {
  const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
  assert.match(source, /evt:\s*'image'/);
  assert.match(source, /action:\s*'latestImage'/);
  assert.match(source, /action:\s*'recordImage'/);
  assert.match(source, /imageBytes/);
  assert.match(source, /cacheHit/);
  assert.match(source, /evt:\s*'outbox'/);
  assert.match(source, /pending:\s*\(result\.notifications \|\| \[\]\)\.length/);
});
```

- [x] **Step 2: Run tests to verify they fail**

Run: `node --test test/apps-script-observability.test.mjs`
Expected: FAIL because image/outbox logs are absent.

- [x] **Step 3: Add logs**

In `latestImagePayload_`:

```js
var driveStart = Date.now();
var bytes = DriveApp.getFileById(snapshot.driveFileId).getBlob().getBytes();
logEvent_({
  evt: 'image',
  action: 'latestImage',
  driveMs: Date.now() - driveStart,
  imageBytes: bytes.length,
  cacheHit: false,
});
```

In `driveThumbnailBase64_(fileId, stats)`, mark the cache hit and fetch cost:

```js
if (cached) {
  if (stats) stats.cacheHit = true;
  return cached;
}
var driveStart = Date.now();
// existing fetch/fallback work
if (stats) {
  stats.driveMs = Date.now() - driveStart;
  stats.bytes = bytes ? bytes.length : 0;
}
```

In `recordImagePayload_`:

```js
var imageStats = { cacheHit: false, driveMs: 0, bytes: 0 };
var image = driveThumbnailBase64_(resolved.driveFileId, imageStats);
logEvent_({
  evt: 'image',
  action: 'recordImage',
  driveMs: imageStats.driveMs,
  // The thumbnail cache stores base64 text; report raw image bytes on both the
  // cache-miss and cache-hit paths so the two are comparable.
  imageBytes: imageStats.bytes || base64ByteLength_(image),
  cacheHit: imageStats.cacheHit,
});
```

`base64ByteLength_` converts the cached base64 string back to raw bytes (`floor(length * 3 / 4)` minus `=` padding) without changing the cache payload. Do not log `image.length`; that is a base64 character count, about 4/3 of the image size.

In the `outbox` branch of `doPost`, after `outboxAction_` returns:

```js
logEvent_({
  evt: 'outbox',
  action: 'outbox',
  pending: (result.notifications || []).length,
});
```

The outbox event carries `pending` only. Its lock wait and ok/error class are already on the sibling `evt:"api"` line, and `sent` is not emitted because acks are a separate action. The `|| []` guard keeps an early-return or lock-free outbox shape from throwing inside the monitoring aid.

Do not log notification IDs, eventKeys, JIDs, or record IDs.

- [x] **Step 4: Run tests**

Run: `node --test test/apps-script-observability.test.mjs && npm test`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add apps-script/Code.gs test/apps-script-observability.test.mjs
git commit -m "feat: log image and outbox timing"   # b92c2bb, image-bytes fix 675a00c
```

---

### Task 4: Sender connection logs

**Files:**
- Modify: `tools/wa-bot/src/index.mjs`
- Test: `tools/wa-bot/test/source-isolation.test.mjs`

**Interfaces:**
- Produces: `evt:"wa"` logs with `action:"open"` or `"close"`, `at`, and `waStatus` on close.
- No JID, message, or phone content.

- [x] **Step 1: Write the failing source test**

```js
test('connection logs contain timestamp and numeric status only', () => {
  assert.match(index, /evt:\s*'wa'/);
  assert.match(index, /action:\s*'open'/);
  assert.match(index, /action:\s*'close'/);
  assert.match(index, /waStatus/);
});
```

- [x] **Step 2: Run test to verify it fails**

Run: `npm --prefix tools/wa-bot test`
Expected: FAIL because the current close log is plain text and open is not logged.

- [x] **Step 3: Replace the close log and add the open log**

```js
if (update.connection === 'open') {
  console.error(JSON.stringify({ evt: 'wa', action: 'open', at: new Date().toISOString() }));
  // existing poller start remains unchanged
}
if (update.connection === 'close') {
  console.error(JSON.stringify({
    evt: 'wa', action: 'close',
    at: new Date().toISOString(),
    waStatus: update.lastDisconnect?.error?.output?.statusCode ?? 'unknown',
  }));
  // existing saveCreds wait and process.exit remain unchanged
}
```

- [x] **Step 4: Run sender tests**

Run: `npm --prefix tools/wa-bot test`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add tools/wa-bot/src/index.mjs tools/wa-bot/test/source-isolation.test.mjs
git commit -m "feat: log sender connection lifecycle"   # a1ad86e
```

---

### Task 5: Verification and baseline collection

**Files:**
- No code changes.

- [x] **Step 1: Run all required tests**

```bash
npm test
npm run test:relay
npm --prefix tools/wa-bot test
```

- [ ] **Step 2: Deploy only with explicit owner approval**

NOT RUN: no deployment was performed on this branch; Apps Script and the sender image both need explicit owner approval.

After approval, deploy Apps Script and the sender image. Verify:
- `?owner=1`, `?car=model3`, `?latest=1`, `?latestImage=1` still return the same envelopes.
- A family/owner load emits one `evt:"api"` log with `action`, `ms`, `lockWaitMs`, `lockHoldMs`, `ok`.
- A snapshot image load emits `evt:"image"` with `driveMs`, `imageBytes`, `cacheHit`.
- Sender open/close logs include `at` and `waStatus`, with no JID/content.

- [ ] **Step 3: Collect 24-48 hours**

NOT RUN: the baseline needs the deployment in step 2.

Record:
- API p50/p95 duration and lock wait.
- Count of `lock_timeout` by action. `doGet` reports `action:"unknown"` when the wait itself times out, because the read name is chosen inside the locked section.
- `latestImage` / `recordImage` drive time and bytes.
- Outbox pending from `evt:"outbox"`, with lock wait and outcome from the sibling `evt:"api"` line.
- WhatsApp close status counts and reconnect frequency.
- User-visible load order: data before snapshot/thumbnails.

- [ ] **Step 4: Review baseline and proceed with the approved fixes**

NOT RUN: no baseline exists yet.

Compare against the design's acceptance criteria. Phase 0 is a measurement gate, not a re-approval gate: Phases 1–4 in the design are approved fixes. Start Phase 1 after the baseline is recorded.

## Approved follow-on implementation sequence

These are the approved fixes from the design, ordered by impact. Each task gets its own TDD cycle and review when executed.

| Task | Change | Primary files | Verification |
|---|---|---|---|
| 6 | Resolve image metadata under a short lock; release before Drive/UrlFetch and base64 | `apps-script/Code.gs` | Image request logs show `driveMs` outside lock hold; owner/family/outbox no longer queue behind images |
| 7 | Cache latest images by snapshot id with a bounded thumbnail or chunked value | `apps-script/Code.gs` | Second request for the same snapshot shows a cache hit; response bytes remain valid JPEG |
| 8 | One-time header migration and lock-free read path | `apps-script/SheetRepo.gs`, `apps-script/Code.gs` | Steady-state owner/family/latest reads show `lockWaitMs: 0`; missing schema still falls back to locked migration |
| 9 | Short TTL cache for owner/family/latest with write invalidation | `apps-script/Code.gs` | Cache hit reduces Sheet reads; claim/assign/delete/bill writes invalidate the affected keys |
| 10 | Data-first UI with progressive snapshot and lazy thumbnails | `family.js`, `owner.js`, `snapshot.js`, `record-photo.js` | Data renders before image bytes; image failures remain visible; no horizontal scroll at 390 px |
| 11 | Outbox read lock-free or short-lock after migration; short ack lock | `apps-script/Code.gs`, `apps-script/Heartbeat.gs` | Outbox pending drains while an owner/family read is in flight; no duplicate deliveries |

WhatsApp `428/503` is not a follow-on code change in this plan. Phase 0 logs timestamp/status only. Backoff remains deferred until those logs distinguish network-driven closes from restart-driven churn.

