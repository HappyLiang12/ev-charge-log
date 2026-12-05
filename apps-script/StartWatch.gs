// Signed notification outbox API used by the Phase 2 WhatsApp sender. The sender
// polls pending rows and acknowledges delivery; both calls are HMAC signed with
// RELAY_HMAC_SECRET and bounded by SNAPSHOT_MAX_AGE_MS_ like the other relay calls.

function outboxAction_(data) {
  var at = String(data.at || '');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Outbox timestamp outside window');
  var expected = hmacHex_('outbox\n' + at, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var config = readConfigMap_().values;
  return {
    enabled: configBool_(config, 'waBot.enabled', false),
    notifications: readNotifications_().filter(function (row) { return row.status === 'pending'; }),
  };
}

function ackNotificationAction_(data) {
  var id = String(data.id || '');
  var status = String(data.status || '');
  var at = String(data.at || '');
  var error = String(data.error || '').slice(0, 200);
  if (status !== 'sent' && status !== 'failed') throw new Error('Invalid notification status');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Ack timestamp outside window');
  var expected = hmacHex_('ackNotification\n' + id + '\n' + status + '\n' + at + '\n' + error, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var current = findNotificationById_(id);
  if (!current) throw new Error('Unknown notification');
  if (status === 'sent') {
    return { notification: updateNotification_(id, { status: 'sent', attempts: current.attempts + 1, sentAt: at, lastError: '' }) };
  }
  var attempts = current.attempts + 1;
  return {
    notification: updateNotification_(id, {
      status: attempts >= 3 ? 'failed' : 'pending',
      attempts: attempts,
      lastError: error,
    }),
  };
}

// Adaptive start watch. The plan derives high-probability charging hours from the
// last 90 days of Log starts so the one-minute trigger only does the expensive
// status call when charging actually tends to begin.

var START_WATCH_DEFAULT_HIGH_HOURS_ = [9, 21, 22, 23];
var START_WATCH_HIGH_MINUTES_ = 1;
var START_WATCH_LOW_MINUTES_ = 15;
var START_WATCH_PLAN_VERSION_ = 1;

function startWatchPlan_(records, nowMs) {
  var now = new Date(nowMs || Date.now());
  var cutoff = now.getTime() - 90 * 86400000;
  var counts = {};
  var total = 0;
  for (var i = 0; i < (records || []).length; i += 1) {
    var record = records[i];
    if (!record || record.source === 'legacy' || !validIso_(record.startAt)) continue;
    var at = Date.parse(record.startAt);
    if (!isFinite(at) || at < cutoff) continue;
    var hour = Number(Utilities.formatDate(new Date(at), 'Asia/Hong_Kong', 'H'));
    counts[hour] = (counts[hour] || 0) + 1;
    total += 1;
  }
  var highHours = START_WATCH_DEFAULT_HIGH_HOURS_.slice();
  if (total >= 20) {
    var mean = total / 24;
    var threshold = Math.max(3, mean * 1.5);
    highHours = Object.keys(counts)
      .map(Number)
      .filter(function (hour) { return counts[hour] >= threshold; })
      .sort(function (a, b) { return counts[b] - counts[a] || a - b; })
      .slice(0, 6);
  }
  return {
    version: START_WATCH_PLAN_VERSION_,
    highHours: highHours,
    highMinutes: START_WATCH_HIGH_MINUTES_,
    lowMinutes: START_WATCH_LOW_MINUTES_,
    sampleStarts: total,
    updatedAt: new Date(nowMs || Date.now()).toISOString(),
  };
}

function startWatchHour_(nowMs) {
  return Number(Utilities.formatDate(new Date(nowMs), 'Asia/Hong_Kong', 'H'));
}

function startWatchDue_(plan, nowMs, lastCheckAt) {
  var interval = (plan.highHours || []).indexOf(startWatchHour_(nowMs)) !== -1
    ? Number(plan.highMinutes || 1)
    : Number(plan.lowMinutes || 15);
  return !lastCheckAt || nowMs - lastCheckAt >= interval * 60000;
}

function refreshStartWatchPlan_(nowMs) {
  var plan = startWatchPlan_(readLog_(), nowMs);
  PropertiesService.getScriptProperties().setProperty('START_WATCH_PLAN', JSON.stringify(plan));
  return plan;
}

function installStartWatch() {
  var existing = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === 'startWatchTick';
  });
  existing.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  refreshStartWatchPlan_(Date.now());
  ScriptApp.newTrigger('startWatchTick').timeBased().everyMinutes(1).create();
  return { ok: true, minutes: 1, replaced: existing.length };
}

function removeStartWatch() {
  var existing = ScriptApp.getProjectTriggers().filter(function (trigger) {
    return trigger.getHandlerFunction() === 'startWatchTick';
  });
  existing.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  return { ok: true, removed: existing.length };
}
