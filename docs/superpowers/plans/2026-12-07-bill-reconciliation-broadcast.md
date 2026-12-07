# Bill Reconciliation Broadcast Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish a bill allocation and enqueue one generic WhatsApp notification that lists every active car's kWh and amount, while updating the family/owner dropdown and bill labels to the approved wording.

**Architecture:** Add an optional JSON `payload` column to the existing `Notifications` outbox and a generic `enqueueNotification_` helper. `publishBillAction_` builds a bill payload, deduplicates by allocation fingerprint, and enqueues it after the publish gate succeeds. The send-only Baileys sender formats `start`, `end`, and `bill` through a formatter registry. The frontend drops the "all months" option and formats bill periods in Chinese.

**Tech Stack:** Google Apps Script (V8), Google Sheets, Node.js test runner, static ES modules, Baileys sender, Python relay tests.

**Spec:** `docs/superpowers/specs/2026-12-07-bill-reconciliation-broadcast-design.md`

## Global Constraints

- Do not push, merge, deploy Apps Script, or mutate live Sheets without explicit owner approval.
- Keep `waBot.enabled=false`; Phase 2 delivery is not enabled by this plan.
- No inbound WhatsApp handling, history sync, presence, receipts, extra JIDs, or AI bot.
- No payment link, AlipayHK URL, QR, secret, Sheet ID, Drive ID, or group JID in the payload or repo.
- Start/end message times use Asia/Hong_Kong 24-hour `HH:mm`; ASCII parentheses, colon, and comma.
- Bill message has no percentage, total, or payment link.
- Include every active car, including zero usage; omit inactive zero-usage cars.
- Use `npm ci` only when `node_modules` is missing. Do not add dependencies.
- Run from the repository root unless a command says otherwise.

---

### Task 1: Generic notification payload and requeue helper

**Files:**
- Modify: `apps-script/SheetRepo.gs` (`NOTIFICATIONS_COLUMNS`, `normalizeNotificationRow_`, `appendNotification_`)
- Modify: `apps-script/SheetRepo.gs` (add `enqueueNotification_` after `appendNotification_`)
- Modify: `test/fake-apps-script.mjs` (`Utilities`)
- Test: `test/apps-script-notifications.test.mjs`

**Interfaces:**
- Consumes: existing `appendNotification_`, `findNotificationByEventKey_`, `updateNotification_`.
- Produces: `enqueueNotification_(event) -> notification`; `notification.payload` is a parsed object or `null`.

- [ ] **Step 1: Write the failing payload tests**

Add to `test/apps-script-notifications.test.mjs`:

```js
test('appendNotification_ round-trips a JSON payload', () => {
  const env = setup();
  const payload = {
    periodStart: '2026-10-03',
    periodEnd: '2026-11-04',
    rows: [{ id: 'model3', name: 'Model 3', kWh: 0, amount: 0 }],
  };
  const created = env.call('appendNotification_', {
    id: 'n-bill',
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'pending',
    payload,
  });
  assert.deepEqual(plain(created.payload), payload);
  assert.deepEqual(plain(env.call('readNotifications_'))[0].payload, payload);
});

test('readNotifications_ ignores malformed payload JSON', () => {
  const env = createAppsScriptEnv({
    props: { SHEET_ID: 'fake-sheet' },
    sheets: {
      Notifications: [
        ['id', 'eventKey', 'type', 'status', 'payload'],
        ['n-bad', 'bad:key', 'bill', 'pending', '{not-json'],
      ],
    },
  });
  const rows = plain(env.call('readNotifications_'));
  assert.equal(rows[0].payload, null);
});

test('enqueueNotification_ requeues failed rows and does not duplicate sent rows', () => {
  const env = setup();
  env.call('appendNotification_', {
    id: 'n-1',
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'failed',
    attempts: 3,
    lastError: 'network',
    payload: { rows: [] },
  });
  const requeued = env.call('enqueueNotification_', {
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'pending',
    payload: { rows: [{ id: 'model3', kWh: 0, amount: 0 }] },
    requeueFailed: true,
  });
  assert.equal(requeued.id, 'n-1');
  assert.equal(requeued.status, 'pending');
  assert.equal(requeued.attempts, 0);
  assert.equal(requeued.lastError, '');
  assert.deepEqual(plain(requeued.payload), { rows: [{ id: 'model3', kWh: 0, amount: 0 }] });

  env.call('updateNotification_', 'n-1', { status: 'sent', attempts: 1 });
  const sent = env.call('enqueueNotification_', {
    eventKey: 'bill:2026-10-03:2026-11-04:fp-1',
    type: 'bill',
    status: 'pending',
    payload: { rows: [] },
    requeueFailed: true,
  });
  assert.equal(sent.status, 'sent');
  assert.equal(plain(env.call('readNotifications_')).length, 1);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test test/apps-script-notifications.test.mjs`

Expected: FAIL because `payload` is not stored/parsed and `enqueueNotification_` is not defined.

- [ ] **Step 3: Add the payload schema and parsing**

In `apps-script/SheetRepo.gs`, change `NOTIFICATIONS_COLUMNS` to:

```js
var NOTIFICATIONS_COLUMNS = [
  'id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt',
  'kWh', 'cost', 'status', 'attempts', 'lastError', 'createdAt', 'sentAt',
  'payload', LOCAL_STAMP_COLUMN,
];
```

In `normalizeNotificationRow_`, add after `sentAt`:

```js
payload: (function () {
  if (!row.payload) return null;
  try {
    return JSON.parse(row.payload);
  } catch (error) {
    return null;
  }
})(),
```

- [ ] **Step 4: Store the payload and add the generic requeue helper**

In `appendNotification_`, add to the `row` object:

```js
payload: event.payload === undefined || event.payload === null
  ? ''
  : JSON.stringify(event.payload),
```

After `appendNotification_`, add:

```js
function enqueueNotification_(event) {
  var existing = event.eventKey ? findNotificationByEventKey_(event.eventKey) : null;
  if (existing) {
    if (event.requeueFailed && (existing.status === 'failed' || existing.status === 'skipped')) {
      var patch = {
        status: 'pending',
        attempts: 0,
        lastError: '',
        sentAt: '',
      };
      if (event.payload !== undefined && event.payload !== null) {
        patch.payload = JSON.stringify(event.payload);
      }
      return updateNotification_(existing.id, patch);
    }
    return existing;
  }
  return appendNotification_(event);
}
```

- [ ] **Step 5: Add computeDigest to the fake Apps Script VM**

In `test/fake-apps-script.mjs`, inside the `Utilities` object, add:

```js
DigestAlgorithm: { SHA_256: 'SHA_256' },
computeDigest: (algorithm, value) => [
  ...crypto.createHash('sha256').update(String(value)).digest(),
],
```

- [ ] **Step 6: Run the notification tests**

Run: `node --test test/apps-script-notifications.test.mjs`

Expected: PASS, 4 tests.

- [ ] **Step 7: Commit**

```bash
git add apps-script/SheetRepo.gs test/fake-apps-script.mjs test/apps-script-notifications.test.mjs
git commit -m "feat: add generic notification payload envelope"
```

---

### Task 2: Bill publish payload and allocation fingerprint

**Files:**
- Modify: `apps-script/Code.gs` (`publishBillAction_`, add `sha256Hex_`, add bill payload helpers)
- Test: `test/apps-script-api.test.mjs`

**Interfaces:**
- Consumes: `enqueueNotification_` from Task 1; `billAllocation_`, `readCars_`, `readLog_`.
- Produces: `publishBill` response includes `notificationQueued: boolean`; bill notifications have `type='bill'` and payload `{ periodStart, periodEnd, rows }`.

- [ ] **Step 1: Write the failing publish/notification test**

Add after the existing `publishBill` test in `test/apps-script-api.test.mjs`:

```js
test('publishBill enqueues one bill notification with active zero cars', () => {
  const env = setup({
    props: { RELAY_HMAC_SECRET: SNAPSHOT_SECRET },
    sheets: {
      Cars: [
        CARS_HEADER,
        ['vigo', 'Vigo', 'TRUE', 'x'],
        ['ix3', 'iX3', 'TRUE', 'x'],
        ['model3', 'Model 3', 'TRUE', 'x'],
        ['leaf', 'Leaf', 'FALSE', 'x'],
      ],
      Log: [
        LOG_HEADER,
        ['vigo-1', '2026-10-10T10:00:00.000Z', '2026-10-10', '18:00', 'vigo', 60, 3600,
          '2026-10-10T10:00:00.000Z', '2026-10-10T11:00:00.000Z', 0, 60, 'din:vigo-1', 'tesla'],
        ['ix3-1', '2026-10-11T10:00:00.000Z', '2026-10-11', '18:00', 'ix3', 40, 3600,
          '2026-10-11T10:00:00.000Z', '2026-10-11T11:00:00.000Z', 0, 40, 'din:ix3-1', 'tesla'],
      ],
      Rates: [RATES_HEADER, rateRowFor('2026-10-10T10:00:00.000Z')],
      Snapshots: [SNAPSHOTS_HEADER],
    },
  });
  const bill = {
    periodStart: '2026-10-03',
    periodEnd: '2026-11-04',
    cutoff: '2026-11-04T22:59:27+08:00',
    units: 100,
    peakKWh: 0,
    offPeakKWh: 100,
    total: 100,
  };
  assert.equal(send(env, { action: 'bill', bill }).ok, true);
  const published = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(published.ok, true);
  assert.equal(published.notificationQueued, true);

  const notes = plain(env.call('readNotifications_')).filter((row) => row.type === 'bill');
  assert.equal(notes.length, 1);
  assert.match(notes[0].eventKey, /^bill:2026-10-03:2026-11-04:[0-9a-f]{64}$/);
  assert.deepEqual(notes[0].payload.rows.map((row) => [row.id, row.kWh, row.amount]), [
    ['vigo', 60, 60],
    ['ix3', 40, 40],
    ['model3', 0, 0],
  ]);

  const again = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(again.ok, true);
  assert.equal(plain(env.call('readNotifications_')).filter((row) => row.type === 'bill').length, 1);

  env.call('updateNotification_', notes[0].id, {
    status: 'failed', attempts: 3, lastError: 'network',
  });
  const retried = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(retried.ok, true);
  const retriedNotes = plain(env.call('readNotifications_')).filter((row) => row.type === 'bill');
  assert.equal(retriedNotes.length, 1);
  assert.equal(retriedNotes[0].status, 'pending');
  assert.equal(retriedNotes[0].attempts, 0);
  assert.equal(retriedNotes[0].lastError, '');

  assert.equal(send(env, { action: 'bill', bill: { ...bill, total: 200 } }).ok, true);
  const changed = send(env, {
    action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd,
  });
  assert.equal(changed.ok, true);
  const changedNotes = plain(env.call('readNotifications_')).filter((row) => row.type === 'bill');
  assert.equal(changedNotes.length, 2);
  assert.notEqual(changedNotes[1].eventKey, notes[0].eventKey);
  assert.deepEqual(changedNotes[1].payload.rows.map((row) => [row.id, row.amount]), [
    ['vigo', 120],
    ['ix3', 80],
    ['model3', 0],
  ]);
});
```

- [ ] **Step 2: Add tests for blocked publish and enqueue failure**

Add after the previous test:

```js
test('publishBill does not enqueue when blocked or when enqueue throws', () => {
  const env = setup({
    sheets: {
      Cars: [CARS_HEADER, ['vigo', 'Vigo', 'TRUE', 'x']],
      Log: [
        LOG_HEADER,
        ['u-1', '2026-10-12T10:00:00.000Z', '2026-10-12', '18:00', 'unassigned', 20, 3600,
          '2026-10-12T10:00:00.000Z', '2026-10-12T11:00:00.000Z', 0, 20, 'din:u-1', 'tesla'],
      ],
      Rates: [RATES_HEADER, rateRowFor('2026-10-12T10:00:00.000Z')],
      Snapshots: [SNAPSHOTS_HEADER],
    },
  });
  const bill = {
    periodStart: '2026-10-03', periodEnd: '2026-11-04', cutoff: '2026-11-04T22:59:27+08:00',
    units: 100, peakKWh: 0, offPeakKWh: 100, total: 100,
  };
  send(env, { action: 'bill', bill });
  const blocked = send(env, { action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd });
  assert.equal(blocked.ok, false);
  assert.equal(plain(env.call('readNotifications_')).filter((row) => row.type === 'bill').length, 0);

  send(env, { action: 'claim', car: 'vigo', id: 'u-1' });
  env.run("enqueueNotification_ = function () { throw new Error('notification down'); };");
  const published = send(env, { action: 'publishBill', periodStart: bill.periodStart, periodEnd: bill.periodEnd });
  assert.equal(published.ok, true);
  assert.equal(published.notificationQueued, false);
  assert.equal(plain(env.call('readNotifications_')).filter((row) => row.type === 'bill').length, 0);
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `node --test test/apps-script-api.test.mjs`

Expected: FAIL because `publishBill` returns no `notificationQueued` and writes no bill notification.

- [ ] **Step 4: Add the SHA-256 helper**

In `apps-script/Code.gs`, after `hmacHex_`, add:

```js
function sha256Hex_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text));
  var out = '';
  for (var i = 0; i < bytes.length; i += 1) {
    var value = (bytes[i] + 256) % 256;
    out += (value < 16 ? '0' : '') + value.toString(16);
  }
  return out;
}
```

- [ ] **Step 5: Add bill payload helpers**

Before `publishBillAction_`, add:

```js
function billNotificationRows_(allocation, cars) {
  var rows = (allocation.rows || []).map(function (row) {
    return { id: row.id, name: row.name, kWh: row.kWh, amount: row.amount };
  });
  var seen = {};
  for (var i = 0; i < rows.length; i += 1) seen[rows[i].id] = true;
  for (var c = 0; c < (cars || []).length; c += 1) {
    var car = cars[c];
    if (!car || !car.active || seen[car.id]) continue;
    rows.push({ id: car.id, name: car.name || car.id, kWh: 0, amount: 0 });
  }
  return rows;
}

function billNotificationEventKey_(bill, rows) {
  var canonical = rows.slice().sort(function (a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }).map(function (row) {
    return [row.id, row.kWh, row.amount];
  });
  return 'bill:' + bill.periodStart + ':' + bill.periodEnd + ':' + sha256Hex_(JSON.stringify(canonical));
}
```

- [ ] **Step 6: Enqueue after a successful publish**

Replace the body of `publishBillAction_` with:

```js
function publishBillAction_(data) {
  var periodStart = dateOnlyValue_(data && data.periodStart);
  var periodEnd = dateOnlyValue_(data && data.periodEnd);
  if (!periodStart || !periodEnd) throw new Error('Invalid bill period reference');
  var bills = readBills_();
  var bill = null;
  for (var i = 0; i < bills.length; i += 1) {
    if (bills[i].periodStart === periodStart && bills[i].periodEnd === periodEnd) {
      bill = bills[i];
      break;
    }
  }
  if (!bill) throw new Error('Unknown bill period');
  var cars = readCars_();
  var allocation = billAllocation_(bill, readLog_(), cars);
  if (allocation.unassignedCount > 0) {
    throw new Error('Cannot publish: ' + allocation.unassignedCount + ' unassigned session(s) in this bill period');
  }
  if (!(allocation.loggedKWh > 0)) throw new Error('Cannot publish: no assigned sessions in this bill period');
  var publishedBill = updateBillPublished_(periodStart, periodEnd, new Date().toISOString());
  var notificationQueued = false;
  try {
    var rows = billNotificationRows_(allocation, cars);
    enqueueNotification_({
      type: 'bill',
      eventKey: billNotificationEventKey_(bill, rows),
      payload: { periodStart: bill.periodStart, periodEnd: bill.periodEnd, rows: rows },
      status: 'pending',
      requeueFailed: true,
    });
    notificationQueued = true;
  } catch (notificationError) {
    cleanupWarn_('bill notification enqueue failed for ' + periodStart + '..' + periodEnd + ': '
      + String((notificationError && notificationError.message) || notificationError));
  }
  return {
    bill: publishedBill,
    allocation: { loggedKWh: allocation.loggedKWh, unassignedCount: 0 },
    notificationQueued: notificationQueued,
  };
}
```

- [ ] **Step 7: Add the outbox payload assertion**

At the end of the first publish test, add:

```js
  const at = new Date().toISOString();
  const signature = crypto.createHmac('sha256', SNAPSHOT_SECRET)
    .update(`outbox\n${at}`).digest('hex');
  const outbox = send(env, { action: 'outbox', at, signature });
  assert.deepEqual(plain(outbox.notifications[0].payload.rows.map((row) => row.id)), [
    'vigo', 'ix3', 'model3',
  ]);
```

- [ ] **Step 8: Run the API tests**

Run: `node --test test/apps-script-api.test.mjs`

Expected: PASS, including the new bill notification tests.

- [ ] **Step 9: Commit**

```bash
git add apps-script/Code.gs test/apps-script-api.test.mjs
git commit -m "feat: broadcast bill allocation through the outbox"
```

---

### Task 3: Sender bill formatter and ASCII start/end copy

**Files:**
- Modify: `tools/wa-bot/src/messages.mjs`
- Modify: `tools/wa-bot/src/poller.mjs`
- Test: `tools/wa-bot/test/messages.test.mjs`
- Test: `tools/wa-bot/test/poller.test.mjs`

**Interfaces:**
- Consumes: `notification.type`, `notification.payload`, legacy start/end fields.
- Produces: `formatBill(notification) -> string`; poller registry `{ start, end, bill }`.

- [ ] **Step 1: Update the message tests**

Replace `tools/wa-bot/test/messages.test.mjs` with:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatStart, formatEnd, formatBill } from '../src/messages.mjs';

test('formatStart uses ASCII punctuation and HKT 24-hour time', () => {
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z' }), '🚗 Vigo 開始充電 (10:31)');
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T14:31:39.555Z' }), '🚗 Vigo 開始充電 (22:31)');
});

test('formatEnd uses ASCII punctuation, one decimal kWh, two decimal cost, and HKT time', () => {
  assert.equal(
    formatEnd({ carName: 'Vigo', endAt: '2026-12-05T07:59:00.000Z', kWh: 25.288, cost: 35.875 }),
    '✅ Vigo 完成充電 (15:59): 25.3 kWh, HK$35.88',
  );
  assert.equal(
    formatEnd({ carName: 'Vigo', kWh: 25.288, cost: 35.875 }),
    '✅ Vigo 完成充電: 25.3 kWh, HK$35.88',
  );
});

test('formatBill lists kWh and amount without percentage or total', () => {
  const text = formatBill({
    payload: {
      periodStart: '2026-10-03',
      periodEnd: '2026-11-04',
      rows: [
        { name: 'Vigo', kWh: 39.658, amount: 56.71 },
        { name: 'iX3', kWh: 15, amount: 23.45 },
        { name: 'Model3', kWh: 0, amount: 0 },
      ],
    },
  });
  assert.equal(text, [
    '🧾 帳單：2026 年 10 月 3 日 – 11 月 4 日',
    'Vigo 39.7 kWh — HK$56.71',
    'iX3 15.0 kWh — HK$23.45',
    'Model3 0.0 kWh — HK$0.00',
  ].join('\n'));
  assert.doesNotMatch(text, /%|合共|合計/);
});

test('formatBill shows both years when the period crosses a year', () => {
  const text = formatBill({
    payload: {
      periodStart: '2026-12-28',
      periodEnd: '2027-01-04',
      rows: [{ name: 'Vigo', kWh: 1, amount: 1 }],
    },
  });
  assert.match(text, /^🧾 帳單：2026 年 12 月 28 日 – 2027 年 1 月 4 日\n/);
});

test('formatBill rejects a missing payload', () => {
  assert.throws(() => formatBill({}), /Invalid bill payload/);
});
```

- [ ] **Step 2: Update the poller tests**

Add to `tools/wa-bot/test/poller.test.mjs`:

```js
test('poller dispatches bill notifications through the registry', async () => {
  const events = [{
    id: 'n-bill', type: 'bill', status: 'pending',
    payload: { periodStart: '2026-10-03', periodEnd: '2026-11-04', rows: [] },
  }];
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: events }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
  const poller = createPoller({
    client, sock, groupJid: '120363000000000000@g.us',
    formatBill: (notification) => `bill:${notification.id}`,
  });
  await poller.pollOnce();
  assert.deepEqual(sent, [{ jid: '120363000000000000@g.us', text: 'bill:n-bill' }]);
  assert.deepEqual(acks, [{ id: 'n-bill', status: 'sent', error: '' }]);
});

test('poller never sends an unknown notification type as raw text', async () => {
  const event = { id: 'n-x', type: 'mystery', status: 'pending' };
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async () => { sent.push('bad'); } };
  const poller = createPoller({
    client, sock, groupJid: '120363000000000000@g.us',
    now: () => 0,
    formatStart: () => 'start',
    formatEnd: () => 'end',
    formatBill: () => 'bill',
  });
  await poller.pollOnce();
  assert.deepEqual(sent, []);
  assert.equal(acks[0].status, 'failed');
  assert.match(acks[0].error, /Unknown notification type: mystery/);
});
```

- [ ] **Step 3: Run sender tests to verify they fail**

Run: `npm --prefix tools/wa-bot test`

Expected: FAIL because `formatBill` is not exported and the poller has no bill formatter.

- [ ] **Step 4: Implement the message formatters**

Replace `tools/wa-bot/src/messages.mjs` with:

```js
function hkTime(iso) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

function dateLabel(value) {
  const [year, month, day] = String(value || '').split('-').map(Number);
  if (![year, month, day].every(Number.isFinite)) return '';
  return `${year} 年 ${month} 月 ${day} 日`;
}

function periodLabel(start, end) {
  const startLabel = dateLabel(start);
  const endLabel = dateLabel(end);
  if (!startLabel || !endLabel) return `${start || ''} – ${end || ''}`;
  const startYear = Number(String(start).split('-')[0]);
  const endYear = Number(String(end).split('-')[0]);
  const endParts = String(end).split('-').map(Number);
  const shortEnd = `${endParts[1]} 月 ${endParts[2]} 日`;
  return startYear === endYear ? `${startLabel} – ${shortEnd}` : `${startLabel} – ${endLabel}`;
}

export function formatStart(notification) {
  return `🚗 ${notification.carName} 開始充電 (${hkTime(notification.startAt)})`;
}

export function formatEnd(notification) {
  const kwh = Number(notification.kWh).toFixed(1);
  const cost = Number(notification.cost || 0).toFixed(2);
  const time = notification.endAt ? ` (${hkTime(notification.endAt)})` : '';
  return `✅ ${notification.carName} 完成充電${time}: ${kwh} kWh, HK$${cost}`;
}

export function formatBill(notification) {
  const payload = notification && notification.payload;
  if (!payload || !payload.periodStart || !payload.periodEnd || !Array.isArray(payload.rows)) {
    throw new Error('Invalid bill payload');
  }
  const lines = [`🧾 帳單：${periodLabel(payload.periodStart, payload.periodEnd)}`];
  for (const row of payload.rows) {
    lines.push(`${row.name} ${Number(row.kWh).toFixed(1)} kWh — HK$${Number(row.amount).toFixed(2)}`);
  }
  return lines.join('\n');
}
```

- [ ] **Step 5: Implement the formatter registry**

In `tools/wa-bot/src/poller.mjs`:

Change the import to:

```js
import {
  formatStart as defaultFormatStart,
  formatEnd as defaultFormatEnd,
  formatBill as defaultFormatBill,
} from './messages.mjs';
```

Add the `formatBill` parameter:

```js
  formatBill = defaultFormatBill,
```

Replace the formatter line inside `pollOnce` with:

```js
        const formatters = { start: formatStart, end: formatEnd, bill: formatBill };
        const format = formatters[notification.type];
        if (!format) throw new Error(`Unknown notification type: ${notification.type}`);
        const text = format(notification);
```

- [ ] **Step 6: Run sender tests**

Run: `npm --prefix tools/wa-bot test`

Expected: PASS, including the new bill and unknown-type tests.

- [ ] **Step 7: Commit**

```bash
git add tools/wa-bot/src/messages.mjs tools/wa-bot/src/poller.mjs tools/wa-bot/test/messages.test.mjs tools/wa-bot/test/poller.test.mjs
git commit -m "feat: format bill notifications and update charging copy"
```

---

### Task 4: Chinese bill labels and dropdown cleanup

**Files:**
- Modify: `logic.js` (add `formatBillPeriodLabel`, change `defaultMonth` fallback)
- Modify: `family.js`
- Modify: `owner.js`
- Test: `test/logic.test.mjs`
- Test: `test/integration-ui.test.mjs`

**Interfaces:**
- Consumes: `billPeriodValue`, `filterByPeriod`, `monthsWithRecords`.
- Produces: `formatBillPeriodLabel(start, end) -> string`; dropdowns contain no `all` option; bill labels use Chinese dates.

- [ ] **Step 1: Write the failing date-label test**

In `test/logic.test.mjs`, import `formatBillPeriodLabel` and add:

```js
test('formatBillPeriodLabel uses Chinese dates and omits a repeated year', () => {
  assert.equal(
    formatBillPeriodLabel('2026-10-03', '2026-11-04'),
    '2026 年 10 月 3 日 – 11 月 4 日',
  );
  assert.equal(
    formatBillPeriodLabel('2026-12-28', '2027-01-04'),
    '2026 年 12 月 28 日 – 2027 年 1 月 4 日',
  );
});
```

Update the empty `defaultMonth` assertion:

```js
assert.equal(defaultMonth([], new Date('2026-12-14T00:00:00.000Z')), '2026-12');
```

- [ ] **Step 2: Run the logic tests to verify they fail**

Run: `node --test test/logic.test.mjs`

Expected: FAIL because `formatBillPeriodLabel` is not exported and `defaultMonth([])` returns `all`.

- [ ] **Step 3: Add the shared date label and current-month fallback**

In `logic.js`, after `billPeriodValue`, add:

```js
export function formatBillPeriodLabel(start, end) {
  const startParts = String(start || '').split('-').map(Number);
  const endParts = String(end || '').split('-').map(Number);
  if (![...startParts, ...endParts].every(Number.isFinite)) {
    return `${start || ''} – ${end || ''}`;
  }
  const [startYear, startMonth, startDay] = startParts;
  const [endYear, endMonth, endDay] = endParts;
  const startLabel = `${startYear} 年 ${startMonth} 月 ${startDay} 日`;
  const endLabel = `${endYear} 年 ${endMonth} 月 ${endDay} 日`;
  return startYear === endYear
    ? `${startLabel} – ${endMonth} 月 ${endDay} 日`
    : `${startLabel} – ${endLabel}`;
}
```

Change `defaultMonth` to:

```js
export function defaultMonth(records, now = new Date()) {
  const months = monthsWithRecords(records);
  const current = monthKey(now.toISOString());
  if (months.includes(current)) return current;
  return months[0] || current;
}
```

- [ ] **Step 4: Update family labels and options**

In `family.js`, add `formatBillPeriodLabel` to the `logic.js` import.

Replace the local `periodLabel` with:

```js
function periodLabel(value, bills) {
  if (String(value).startsWith('bill:')) {
    const bill = (bills || []).find((item) => billPeriodValue(item) === value);
    return bill ? `帳單：${formatBillPeriodLabel(bill.periodStart, bill.periodEnd)}` : '帳單期';
  }
  const [year, month] = value.split('-');
  return `${year} 年 ${Number(month)} 月`;
}
```

Replace the dropdown option setup with:

```js
    const bills = state.bills;
    const currentMonth = monthKey(new Date().toISOString());
    const months = monthsWithRecords(records);
    const monthOptions = [...new Set([...months, currentMonth])].sort().reverse();
    const billOptions = bills.map((bill) => billPeriodValue(bill));
    const options = [...billOptions, ...monthOptions];
    const fallback = billOptions.length > 0 ? billOptions[0] : defaultMonth(records, new Date());
    const selected = state.monthTouched && options.includes(state.selectedMonth)
      ? state.selectedMonth
      : fallback;
    els.monthSelect.replaceChildren();
    for (const value of options) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = periodLabel(value, bills);
      els.monthSelect.append(option);
    }
    els.monthSelect.value = options.includes(selected) ? selected : (options[0] || '');
```

In `family.js` `makeBillCard`, change:

```js
    title.textContent = `${bill.periodStart} – ${bill.periodEnd}`;
```

to:

```js
    title.textContent = formatBillPeriodLabel(bill.periodStart, bill.periodEnd);
```

In `onExport`, replace the start with:

```js
  function onExport() {
    const records = state.server;
    const value = els.monthSelect.value;
    if (!value) return;
    const selected = filterByPeriod(records, value, state.bills);
    if (selected.length === 0) return;
    const suffix = value.startsWith('bill:')
      ? `-bill-${value.slice(5).replace(':', '_')}`
      : `-${value}`;
```

- [ ] **Step 5: Update owner labels, default, and bill card title**

In `owner.js`, add `formatBillPeriodLabel` to the `logic.js` import.

Change the bill options and option values to:

```js
    const billOptions = bills.map((bill) => ({
      value: billPeriodValue(bill),
      label: `帳單：${formatBillPeriodLabel(bill.periodStart, bill.periodEnd)}`,
    }));
    const monthOptions = [...new Set([...months, currentMonth])].sort().reverse();
    const optionValues = [...billOptions.map((option) => option.value), ...monthOptions];
    const selected = state.monthTouched && optionValues.includes(state.selectedMonth)
      ? state.selectedMonth
      : (billOptions[0] && billOptions[0].value) || months[0] || currentMonth;
```

Change the option label loop to:

```js
      option.textContent = labels.get(value)
        || `${value.slice(0, 4)} 年 ${Number(value.slice(5))} 月`;
```

Change the selected value line to:

```js
    els.month.value = optionValues.includes(selected) ? selected : (optionValues[0] || '');
```

Change the bill card title to:

```js
    title.textContent = formatBillPeriodLabel(bill.periodStart, bill.periodEnd);
```

- [ ] **Step 6: Update the UI tests**

In `test/integration-ui.test.mjs`:

- Rename `owner UI: latest month is the default summary and publishing is blocked by unassigned sessions` to `owner UI: newest bill is the default summary and publishing is blocked by unassigned sessions`.
- Owner bill-card assertion becomes:
  ```js
  assert.match(card.textContent, /2026 年 10 月 3 日 – 11 月 4 日/);
  ```
- Owner dropdown assertions become:
  ```js
  assert.equal(month.value, 'bill:2026-10-03:2026-11-04');
  assert.match(month.selectedOptions[0].textContent, /帳單：2026 年 10 月 3 日 – 11 月 4 日/);
  assert.ok(![...month.options].some((option) => option.value === 'all'));
  ```
- Family dropdown assertions become:
  ```js
  assert.equal(month.value, 'bill:2026-10-03:2026-11-04');
  assert.match(month.selectedOptions[0].textContent, /帳單：2026 年 10 月 3 日 – 11 月 4 日/);
  assert.ok(![...month.options].some((option) => option.value === 'all'));
  ```
- Family bill card text adds:
  ```js
  assert.match(text, /2026 年 10 月 3 日 – 11 月 4 日/);
  ```

- [ ] **Step 7: Run the logic and UI tests**

Run: `node --test test/logic.test.mjs test/integration-ui.test.mjs`

Expected: PASS with the new labels and no `all` option.

- [ ] **Step 8: Commit**

```bash
git add logic.js family.js owner.js test/logic.test.mjs test/integration-ui.test.mjs
git commit -m "feat: align bill periods with the month selector"
```

---

### Task 5: Publish feedback for queued notifications

**Files:**
- Modify: `owner.js` (`onPublishBill`)
- Test: `test/integration-ui.test.mjs`

**Interfaces:**
- Consumes: `publishBill` response `notificationQueued`.
- Produces: owner toast reports queued or enqueue failure without claiming delivery.

- [ ] **Step 1: Update the failing UI assertion**

In the owner publish test, after the publish click, replace the toast wait with:

```js
    await waitFor(() => ui.document.getElementById('ownerToast').textContent.includes('WhatsApp 通知已排隊'));
```

Add the import for `createAppsScriptEnv`? No; this test uses the existing harness. No new import.

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test test/integration-ui.test.mjs`

Expected: FAIL because the toast still only says the family link will see the amount.

- [ ] **Step 3: Update the publish handler**

In `owner.js` `onPublishBill`, replace:

```js
      await publishBill(apiUrl, bill.periodStart, bill.periodEnd);
      await refreshData();
      showToast(els.toast, '已發布分攤；家人連結會見到應付金額。');
```

with:

```js
      const result = await publishBill(apiUrl, bill.periodStart, bill.periodEnd);
      await refreshData();
      showToast(els.toast, result.notificationQueued === false
        ? '已發布分攤；WhatsApp 通知排隊失敗，請重新發布。'
        : '已發布分攤；WhatsApp 通知已排隊。');
```

- [ ] **Step 4: Run the UI tests**

Run: `node --test test/integration-ui.test.mjs`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add owner.js test/integration-ui.test.mjs
git commit -m "feat: report queued bill notifications after publish"
```

---

### Task 6: Documentation and operational traps

**Files:**
- Modify: `README.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: the implemented behavior from Tasks 1-5.
- Produces: operator documentation for the generic payload, bill broadcast, dropdown labels, and disabled delivery.

- [ ] **Step 1: Update README**

In the `Notifications`/outbox section, add:

```markdown
- `payload` is an optional JSON object for generic events. Start/end rows keep their legacy columns; bill rows use `payload` with `periodStart`, `periodEnd`, and `rows: [{ id, name, kWh, amount }]`.
- `publishBill` returns `notificationQueued` so the owner UI can distinguish a queued notification from an enqueue failure.
- Publishing a bill enqueues one `type=bill` row only after the publish gate passes. The event key is `bill:<periodStart>:<periodEnd>:<allocation-fingerprint>`; the same allocation reuses the row, and a changed allocation creates a new one.
- A failed or skipped bill row is reset to `pending` when the same allocation is published again. `waBot.enabled` remains the global send switch.
```

In the bill/UI section, add:

```markdown
- The family and owner month selectors keep published bill periods and calendar months, but do not offer "all months".
- Bill option: `帳單：2026 年 10 月 3 日 – 11 月 4 日`; month option: `2026 年 10 月`.
- A bill broadcast lists every active car, including zero usage, with kWh and amount; it has no percentage, total, or payment link.
```

In the message-format section, replace the start/end examples with:

```text
🚗 Vigo 開始充電 (09:35)
✅ Vigo 完成充電 (09:40): 1.2 kWh, HK$1.23
```

State that times are Asia/Hong_Kong 24-hour `HH:mm`.

- [ ] **Step 2: Update AGENTS.md known traps**

Add to “Current known traps”:

```markdown
- `publishBill` enqueues a bill notification only after the publish gate passes. Re-publishing the same allocation does not create a second row; failed or skipped rows are reset to pending for retry.
- The bill message includes every active car, including zero usage, and has no percentage, total, or payment link. `waBot.enabled` must stay `false` until Phase 2 delivery is approved.
- The family and owner month selectors no longer offer "all months". Do not reintroduce it: it double-counts bill and month options.
- Bill periods use `YYYY 年 M 月 D 日 – M 月 D 日` with both years shown on a year boundary.
- The notification payload is not a place for Drive IDs, Sheet IDs, HMAC secrets, group JIDs, or payment links. Family payloads still exclude all Notifications rows.
- A future AI bot is a separate Phase 3 design; this sender remains send-only with no inbound handlers.
```

- [ ] **Step 3: Run the required checks**

Run:

```bash
npm test
npm run test:relay
npm --prefix tools/wa-bot test
```

Expected: root suite passes, relay suite passes, sender suite passes.

Update any test-count wording in `README.md`/`AGENTS.md` to the actual counts printed by these commands.

- [ ] **Step 4: Commit**

```bash
git add README.md AGENTS.md
git commit -m "docs: document bill broadcast and notification payload"
```

---

### Task 7: Full verification and deployment handoff

**Files:**
- No code changes expected.

**Interfaces:**
- Consumes: all previous tasks.
- Produces: measured verification report and explicit NOT RUN items.

- [ ] **Step 1: Run all required tests**

Run:

```bash
npm test
npm run test:relay
npm --prefix tools/wa-bot test
```

Expected: all three commands exit 0.

- [ ] **Step 2: Exercise the local UI**

Run:

```bash
PORT=8787 node test/dev-server.mjs
```

Open `http://127.0.0.1:8787/?owner=1` and `http://127.0.0.1:8787/?car=model3`.

The dev-server fixture has no bill row. It can verify:

- Owner and family dropdowns have no “全部月份”.
- Month options use the `YYYY 年 M 月` label.
- No console errors and no horizontal scroll at the mobile viewport.

Bill labels, bill cards, and the publish toast are asserted by `node --test test/integration-ui.test.mjs`. If a visual bill check is required, add a temporary local-only bill fixture to `test/dev-server.mjs`, exercise it, then remove the fixture before committing.

If a UI check cannot be exercised, record it as NOT RUN with the reason.

- [ ] **Step 3: Record deployment gates**

Do not deploy or mutate live Sheets. Hand off this checklist:

1. Pull `main` and run the required tests.
2. Deploy a new Apps Script version on the active deployment.
3. Confirm the `Notifications` header now includes `payload`.
4. Deploy the updated sender to Windows; update the Pi when approved.
5. Keep `waBot.enabled=false` until Phase 2 delivery is separately approved.
6. Publish a bill only with explicit approval, then verify the API response, the `Notifications` row, and the WhatsApp message.
7. Record any unexercised live path as NOT RUN.

- [ ] **Step 4: Final report**

Report measured facts separately from assumptions:

- test commands and results
- UI paths actually exercised
- live/deployment paths NOT RUN
- confirmation that no push, deploy, or shared-state mutation happened

No commit is required for this task.

---

## Self-Review

- Spec coverage: generic payload (Task 1), publish/fingerprint/requeue (Task 2), sender/ASCII/24-hour (Task 3), dropdown/labels/bill cards (Task 4), publish toast (Task 5), docs (Task 6), verification (Task 7).
- Placeholder scan: no TBD/TODO; every code step contains the exact snippet.
- Type consistency: `notification.payload.rows` uses `{ id, name, kWh, amount }` in Tasks 1-3; `formatBillPeriodLabel` is shared by frontend and tested in Task 4; `notificationQueued` is produced in Task 2 and consumed in Task 5.
