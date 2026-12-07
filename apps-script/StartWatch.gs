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
  if (status !== 'sent' && status !== 'failed') throw new Error('Invalid notification status');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Ack timestamp outside window');
  // The Pi signs the raw error string, so the signature must cover it untruncated.
  // Only the stored lastError is bounded.
  var rawError = String(data.error || '');
  var expected = hmacHex_('ackNotification\n' + id + '\n' + status + '\n' + at + '\n' + rawError, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var error = rawError.slice(0, 200);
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

// One attempt per charging episode: the flags are cleared only when a status
// read shows the charger is idle, so a failed identification is never retried
// inside the same session and later manual claims stay possible.
function startWatchResetEpisode_() {
  var props = PropertiesService.getScriptProperties();
  props.deleteProperty('START_WATCH_EPISODE');
  props.deleteProperty('START_WATCH_ATTEMPTED');
}

// StartWatch identifies with the DeepSeek VLM directly: the charger-slot crop
// does not reliably contain a plate, so plate OCR is intentionally skipped.
// Only an evidence-backed VLM match counts: the result must have attached
// reference photos and pass the feedback precision gate.
function startWatchMatch_(image, plan) {
  var vlm = vlmIdentify_(image, plan.cars, plan.minConfidence, plan.vlmModel, plan.photos, plan.lighting);
  if (vlm.status !== 'matched' || !vlm.car) return vlm;
  if (!vlm.usedReferences) {
    return { engine: 'vlm', car: '', confidence: vlm.confidence, plate: '', status: 'unknown', reason: 'no reference match' };
  }
  if (!policyAllowsRows_(plan.feedback, plan.policy.minSamples, plan.policy.minPrecision, 'vlm', vlm.car, plan.lighting)) {
    return { engine: 'vlm', car: '', confidence: vlm.confidence, plate: '', status: 'unknown', reason: 'policy gate' };
  }
  return vlm;
}

function startWatchClaim_(match, snapshot, nowMs) {
  var car = findCar_(match.car);
  if (!car || !car.active) return null;
  var records = readLog_();
  for (var i = 0; i < records.length; i += 1) {
    var record = records[i];
    if (record.source === 'live' && record.car === car.id && record.kWh === null && !record.teslaKey) return record;
  }
  var nowIso = new Date(nowMs).toISOString();
  var claim = {
    id: 'live-' + nowMs + '-' + Math.floor(Math.random() * 100000),
    car: car.id,
    startAt: nowIso,
    date: hkDateString_(nowIso),
    time: hkTimeString_(nowIso),
    kWh: null,
    durationSec: null,
    teslaStartAt: null,
    teslaEndAt: null,
    peakKWh: null,
    offPeakKWh: null,
    teslaKey: null,
    source: 'live',
    evidenceUrl: snapshot.driveUrl || '',
  };
  appendLog_(claim);
  return claim;
}

// End notifications are only queued for records that already announced a start,
// so a session assigned after completion never produces an end-only message.
function notificationCost_(record, rates) {
  if (!record || record.kWh === null || record.kWh === undefined) return null;
  var rate = selectRateRow_(hkMonth_(record.teslaStartAt || record.startAt), rates);
  if (!rate) return null;
  var offRate = Number(rate.basicOffPeak) + Number(rate.fuelAdjustment) - Number(rate.rebate);
  var peakRate = Number(rate.basicPeak) + Number(rate.fuelAdjustment) - Number(rate.rebate);
  return (Number(record.offPeakKWh || 0) * offRate + Number(record.peakKWh || 0) * peakRate) / 100;
}

function enqueueEndNotification_(record) {
  if (!record || !record.id || record.kWh === null || record.kWh === undefined) return null;
  if (!findNotificationByEventKey_(record.id + ':start')) return null;
  var existing = findNotificationByEventKey_(record.id + ':end');
  if (existing) return existing;
  var car = findCar_(record.car);
  return appendNotification_({
    eventKey: record.id + ':end',
    type: 'end',
    recordId: record.id,
    car: record.car,
    carName: (car && car.name) || record.car,
    startAt: record.teslaStartAt || record.startAt,
    endAt: record.teslaEndAt || record.endAt || '',
    kWh: record.kWh,
    cost: notificationCost_(record, readRates_()),
    status: 'pending',
  });
}

// The time-driven trigger passes an event object, not a number. Any non-number
// argument falls back to the current time so the event object never reaches
// `new Date(...)` (which would throw "Invalid time value" on every tick).
function startWatchTick(event) {
  var now = typeof event === 'number' ? event : Date.now();
  var props = PropertiesService.getScriptProperties();
  var plan = null;
  try { plan = JSON.parse(props.getProperty('START_WATCH_PLAN') || 'null'); } catch (error) { plan = null; }
  if (!plan || !plan.updatedAt || now - Date.parse(plan.updatedAt) > 86400000) {
    plan = refreshStartWatchPlan_(now);
  }
  var lastCheck = Date.parse(props.getProperty('START_WATCH_LAST_CHECK_AT') || '');
  if (!startWatchDue_(plan, now, lastCheck)) return { ok: true, skipped: 'not_due', claimed: false };
  props.setProperty('START_WATCH_LAST_CHECK_AT', new Date(now).toISOString());

  var status = chargerLiveStatus_();
  if (!status.available) return { ok: true, skipped: 'status_unavailable', claimed: false };
  if (!status.charging) {
    var endedEpisode = props.getProperty('START_WATCH_EPISODE');
    startWatchResetEpisode_();
    if (!endedEpisode) return { ok: true, skipped: 'not_charging', claimed: false };
    // The scheduled sync is only every 30 minutes. A completed live episode
    // should enqueue its end notification promptly, so run one full sync now.
    var endSync = null;
    var endSyncError = '';
    try {
      endSync = syncAction_({});
    } catch (error) {
      endSyncError = String(error.message || error);
      cleanupWarn_('start watch end sync failed: ' + endSyncError);
    }
    return {
      ok: true,
      skipped: 'not_charging',
      claimed: false,
      endSync: endSync && {
        matched: endSync.matched,
        fetched: endSync.fetched,
        skipped: endSync.skipped,
      },
      endSyncError: endSyncError || undefined,
    };
  }
  var episode = props.getProperty('START_WATCH_EPISODE');
  if (!episode) {
    props.setProperty('START_WATCH_EPISODE', new Date(now).toISOString());
    props.deleteProperty('START_WATCH_ATTEMPTED');
  }
  if (props.getProperty('START_WATCH_ATTEMPTED') === 'true') return { ok: true, skipped: 'attempted', claimed: false };

  // vision.engine=off is the only disable: no image read, no VLM, no claim, no
  // notification. Any other value drives the VLM directly (never plate OCR).
  var config = readConfigMap_().values;
  var engine = String(configRaw_(config, 'vision.engine', 'plate') || 'plate').toLowerCase();
  if (engine === 'off') {
    props.setProperty('START_WATCH_ATTEMPTED', 'true');
    return { ok: true, skipped: 'vision_off', claimed: false };
  }
  var snapshot = readLatestSnapshot_();
  if (!snapshot) {
    props.setProperty('START_WATCH_ATTEMPTED', 'true');
    return { ok: true, skipped: 'no_snapshot', claimed: false };
  }
  var image = readDriveImageBase64_(snapshot.driveFileId);
  var planForMatch = {
    cars: readCars_(),
    photos: readCarPhotos_(),
    feedback: readFeedback_(),
    lighting: lightingFor_(snapshot.capturedAt),
    minConfidence: configNumber_(config, 'vision.minConfidence', 0.8, 0.5, 0.99),
    vlmModel: String(configRaw_(config, 'vision.vlmModel', '') || ''),
    policy: {
      minSamples: configInt_(config, 'policy.minSamples', 5),
      minPrecision: configNumber_(config, 'policy.minPrecision', 0.9, 0.5, 0.99),
    },
  };
  var match = startWatchMatch_(image, planForMatch);
  props.setProperty('START_WATCH_ATTEMPTED', 'true');
  if (match.status !== 'matched' || !match.car) {
    return { ok: true, skipped: 'unknown', status: match.status, claimed: false };
  }
  var claim = withScriptLock_(function () {
    var created = startWatchClaim_(match, snapshot, now);
    if (!created) return null;
    var notification;
    try {
      notification = appendNotification_({
        eventKey: created.id + ':start',
        type: 'start',
        recordId: created.id,
        car: created.car,
        carName: (findCar_(created.car) || {}).name || created.car,
        startAt: created.startAt,
        status: 'pending',
      });
    } catch (error) {
      // The live claim is already written, so retry the start row on the next
      // tick instead of losing it (and with it the end row): clearing the
      // attempt lets the existing-claim path recreate it, and the eventKey
      // dedupe keeps a partially written row from duplicating.
      props.deleteProperty('START_WATCH_ATTEMPTED');
      throw error;
    }
    return { claim: created, notification: notification };
  });
  if (!claim) return { ok: true, skipped: 'existing_claim', claimed: false };
  return { ok: true, claimed: true, claim: claim.claim, notification: claim.notification, status: match.status };
}
