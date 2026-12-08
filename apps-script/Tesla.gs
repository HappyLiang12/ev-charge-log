var TESLA_TOKEN_URL_ = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
var DEFAULT_TESLA_BASE_URL_ = 'https://fleet-api.prd.na.vn.cloud.tesla.com';
var TESLA_SCOPE_ = 'openid offline_access energy_device_data';
var TESLA_MAX_LOOKBACK_DAYS_ = 90;
var TESLA_INIT_LOOKBACK_DAYS_ = 30;
// Tesla charge_start_time can be the plug-in time, not the charge start. A
// heartbeat detection arrives within the 30-minute off-peak interval, so a
// larger gap means the live claim is the better effective start.
var LIVE_CLAIM_PLUGIN_GAP_MS_ = 60 * 60 * 1000;

function scriptProperty_(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

function teslaBaseUrl_() {
  return (scriptProperty_('TESLA_BASE_URL') || DEFAULT_TESLA_BASE_URL_).replace(/\/+$/, '');
}

function refreshAccessToken_() {
  var props = PropertiesService.getScriptProperties();
  var cached = props.getProperty('TESLA_ACCESS_TOKEN');
  var expiry = Number(props.getProperty('TESLA_TOKEN_EXPIRY') || 0);
  if (cached && expiry > Date.now() + 5 * 60 * 1000) return cached;
  var response = UrlFetchApp.fetch(TESLA_TOKEN_URL_, {
    method: 'post',
    payload: {
      grant_type: 'refresh_token',
      client_id: props.getProperty('TESLA_CLIENT_ID'),
      client_secret: props.getProperty('TESLA_CLIENT_SECRET'),
      refresh_token: props.getProperty('TESLA_REFRESH_TOKEN'),
      audience: teslaBaseUrl_(),
      scope: TESLA_SCOPE_,
    },
    muteHttpExceptions: true,
  });
  var status = response.getResponseCode();
  var body = response.getContentText();
  if (status < 200 || status >= 300) {
    var error = '';
    try { error = JSON.parse(body).error || ''; } catch (ignored) { error = ''; }
    throw new Error('Tesla token refresh failed (' + status + ')' + (error ? ': ' + error : ''));
  }
  var data = JSON.parse(body);
  if (!data.access_token) throw new Error('Tesla token refresh returned no access_token');
  props.setProperty('TESLA_ACCESS_TOKEN', data.access_token);
  props.setProperty('TESLA_TOKEN_EXPIRY', String(Date.now() + (Number(data.expires_in) || 3600) * 1000));
  if (data.refresh_token) props.setProperty('TESLA_REFRESH_TOKEN', data.refresh_token);
  return data.access_token;
}

function teslaGet_(path, params, retried) {
  var url = teslaBaseUrl_() + path;
  var query = [];
  for (var key in params || {}) {
    if (Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined && params[key] !== null) {
      query.push(encodeURIComponent(key) + '=' + encodeURIComponent(params[key]));
    }
  }
  if (query.length) url += '?' + query.join('&');
  var response = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + refreshAccessToken_() },
    muteHttpExceptions: true,
  });
  var status = response.getResponseCode();
  if (status === 401 && !retried) {
    PropertiesService.getScriptProperties().deleteProperty('TESLA_ACCESS_TOKEN');
    return teslaGet_(path, params, true);
  }
  if (status === 401 || status === 403) {
    throw new Error('Tesla authorization expired; re-run the local setup tool');
  }
  if (status < 200 || status >= 300) {
    throw new Error('Tesla API ' + status + ' for ' + path);
  }
  return JSON.parse(response.getContentText());
}

function wallConnectorSiteIds_(node, found) {
  if (Array.isArray(node)) {
    for (var i = 0; i < node.length; i += 1) wallConnectorSiteIds_(node[i], found);
    return found;
  }
  if (!node || typeof node !== 'object') return found;
  if (node.energy_site_id !== undefined && node.energy_site_id !== null
      && node.resource_type === 'wall_connector') {
    found[node.energy_site_id] = true;
  }
  var keys = Object.keys(node);
  for (var k = 0; k < keys.length; k += 1) wallConnectorSiteIds_(node[keys[k]], found);
  return found;
}

function discoverSiteId_() {
  var props = PropertiesService.getScriptProperties();
  var configured = props.getProperty('TESLA_SITE_ID');
  if (configured) return configured;
  var payload = teslaGet_('/api/1/products', {});
  var found = wallConnectorSiteIds_(payload.response || payload, {});
  var siteIds = Object.keys(found);
  if (siteIds.length === 1) {
    props.setProperty('TESLA_SITE_ID', siteIds[0]);
    return siteIds[0];
  }
  throw new Error(
    'Expected exactly one Tesla Wall Connector energy site (resource_type=wall_connector)'
    + ' in /api/1/products, found ' + siteIds.length + '; set the TESLA_SITE_ID Script Property',
  );
}

function looksLikeSession_(item) {
  var keys = Object.keys(item);
  for (var i = 0; i < keys.length; i += 1) {
    if (/(^|_)(start|end|energy|session|charge)/i.test(keys[i])) return true;
  }
  return false;
}

function collectChargeSessions_(payload) {
  var arrays = [];

  function visit(node) {
    if (Array.isArray(node)) {
      var allObjects = node.length > 0;
      for (var i = 0; i < node.length && allObjects; i += 1) {
        if (!node[i] || typeof node[i] !== 'object' || Array.isArray(node[i])) allObjects = false;
      }
      if (allObjects) {
        for (var j = 0; j < node.length; j += 1) {
          if (looksLikeSession_(node[j])) {
            arrays.push(node);
            break;
          }
        }
      }
      for (var m = 0; m < node.length; m += 1) visit(node[m]);
      return;
    }
    if (node && typeof node === 'object') {
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k += 1) visit(node[keys[k]]);
    }
  }

  visit(payload);
  if (!arrays.length) return [];
  arrays.sort(function (a, b) { return b.length - a.length; });
  return arrays[0];
}

function scalarText_(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'object') {
    var keys = ['text', 'value', 'id', 'uuid', 'name'];
    for (var i = 0; i < keys.length; i += 1) {
      if (value[keys[i]] !== undefined && value[keys[i]] !== null) return scalarText_(value[keys[i]]);
    }
    try {
      return JSON.stringify(value);
    } catch (ignored) {
      return '';
    }
  }
  return String(value);
}

function secondsOf_(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    var parsed = Number(value);
    return isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'object') {
    var keys = ['seconds', 'value'];
    for (var i = 0; i < keys.length; i += 1) {
      var nested = secondsOf_(value[keys[i]]);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function energyWhOf_(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'number') return isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    var parsed = Number(value);
    return isFinite(parsed) ? parsed : 0;
  }
  if (typeof value === 'object') {
    var keys = ['value', 'wh', 'energy_added_wh', 'watt_hours'];
    for (var i = 0; i < keys.length; i += 1) {
      if (value[keys[i]] !== undefined && value[keys[i]] !== null) return energyWhOf_(value[keys[i]]);
    }
  }
  return 0;
}

function fetchSessions_(siteId, startIso, endIso) {
  var payload = teslaGet_(
    '/api/1/energy_sites/' + encodeURIComponent(siteId) + '/telemetry_history',
    {
      kind: 'charge',
      start_date: startIso,
      end_date: endIso,
      time_zone: 'Asia/Hong_Kong',
    },
  );
  var rows = collectChargeSessions_(payload);
  var sessions = [];
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i];
    var startSeconds = secondsOf_(row.charge_start_time);
    var durationSec = secondsOf_(row.charge_duration);
    var energyWh = energyWhOf_(row.energy_added_wh);
    if (startSeconds === null || !isFinite(startSeconds)) continue;
    if (durationSec === null || !(durationSec > 0)) continue;
    if (!(energyWh > 0)) continue;
    var startMs = startSeconds * 1000;
    var targetId = scalarText_(row.target_id);
    var din = scalarText_(row.din);
    sessions.push({
      teslaKey: (din || targetId) + ':' + Math.floor(startSeconds),
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(startMs + durationSec * 1000).toISOString(),
      durationSec: durationSec,
      kWh: round6_(energyWh / 1000),
      targetId: targetId,
      din: din,
    });
  }
  return sessions;
}

function selectRateRow_(month, rates) {
  var best = null;
  for (var i = 0; i < rates.length; i += 1) {
    var rate = rates[i];
    if (rate.month === month) return rate;
    if (rate.month < month && (!best || rate.month > best.month)) best = rate;
  }
  return best;
}

function tinyHash_(text) {
  var hash = 5381;
  for (var i = 0; i < text.length; i += 1) {
    hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function teslaRecordId_(session) {
  return 'tesla-' + Math.floor(Date.parse(session.startAt) / 1000) + '-' + tinyHash_(session.teslaKey);
}

function normalizeChargerLive_(payload) {
  var root = payload && payload.response ? payload.response : (payload || {});
  var connectors = root.wall_connectors || root.wallConnectors || [];
  var boxes = root.wall_boxes || root.wallBoxes || [];
  var list = connectors.length ? connectors : boxes;
  var item = list[0] || {};
  var powerW = numberOrNull_(item.wall_connector_power);
  if (powerW === null) powerW = numberOrNull_(item.charger_power_watts);
  if (powerW === null) powerW = numberOrNull_(item.charger_power);
  if (powerW === null) powerW = numberOrNull_(item.power);
  var energyWh = numberOrNull_(item.session_energy_wh);
  if (energyWh === null) energyWh = numberOrNull_(item.charge_energy_added_wh);
  if (energyWh === null) energyWh = numberOrNull_(item.energy_added_wh);
  if (energyWh === null) energyWh = numberOrNull_(item.wall_connector_energy_wh);
  if (energyWh === null) energyWh = numberOrNull_(item.energy_wh);
  var state = item.wall_connector_state;
  if (state === undefined || state === null) state = item.charger_state;
  if (state === undefined || state === null) state = '';
  var power = powerW === null ? 0 : Math.max(0, powerW);
  return {
    charging: power > 50 || /charg/i.test(String(state)),
    powerW: power,
    energyWh: energyWh === null ? null : Math.max(0, energyWh),
    state: String(state),
    available: list.length > 0,
    keys: Object.keys(item),
    sampledAt: new Date().toISOString(),
  };
}

function chargerLiveStatus_(forceFresh) {
  var cache = typeof CacheService !== 'undefined' ? CacheService.getScriptCache() : null;
  var cached = cache ? cache.get('chargerLiveStatus') : null;
  if (!forceFresh && cached) {
    try {
      return JSON.parse(cached);
    } catch (error) {
      // fall through to a fresh read
    }
  }
  var siteId = discoverSiteId_();
  var payload = teslaGet_(
    '/api/1/energy_sites/' + encodeURIComponent(siteId) + '/charger_live_status',
    {},
  );
  var status = normalizeChargerLive_(payload);
  if (cache) cache.put('chargerLiveStatus', JSON.stringify(status), 600);
  return status;
}

function withScriptLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function manualSyncRows_(records) {
  return records.filter(function (record) {
    return record.source === 'manual' && record.car && record.car !== 'unassigned'
      && record.kWh === null && !record.teslaKey;
  });
}

function syncWindow_(allowInitialWindow) {
  var props = PropertiesService.getScriptProperties();
  return withScriptLock_(function () {
    var records = readLog_();
    var manualRows = manualSyncRows_(records);
    var cursor = props.getProperty('SYNC_CURSOR');
    var syncFrom = props.getProperty('SYNC_FROM');
    var now = new Date();
    var lookback = new Date(now.getTime() - TESLA_MAX_LOOKBACK_DAYS_ * 86400000);

    var lower = null;
    if (cursor && validIso_(cursor)) {
      lower = new Date(Math.max(Date.parse(cursor) - 2 * 86400000, lookback.getTime()));
    } else if (syncFrom && validIso_(syncFrom)) {
      lower = new Date(Math.max(Date.parse(syncFrom), lookback.getTime()));
    } else if (manualRows.length) {
      var earliest = manualRows.reduce(function (min, row) {
        return Math.min(min, Date.parse(row.startAt));
      }, Infinity);
      lower = new Date(Math.max(earliest - 2 * 86400000, lookback.getTime()));
    }
    if (!lower && allowInitialWindow) {
      lower = new Date(now.getTime() - TESLA_INIT_LOOKBACK_DAYS_ * 86400000);
    }
    return {
      lowerIso: lower ? lower.toISOString() : null,
      nowIso: now.toISOString(),
      pendingManual: manualRows.length,
    };
  });
}

function syncApply_(sessions, nowIso) {
  var props = PropertiesService.getScriptProperties();
  return withScriptLock_(function () {
    var records = readLog_();
    var manualRows = manualSyncRows_(records);
    var liveRows = records.filter(function (record) {
      return record.source === 'live' && record.car && record.car !== 'unassigned'
        && record.kWh === null && !record.teslaKey;
    });
    var carFactors = carPeakFactorMap_(readCars_());
    var rates = readRates_();
    var snapshots = readSnapshots_();
    var snapshotWindowMs = Number(props.getProperty('SNAPSHOT_WINDOW_MINUTES') || 10) * 60 * 1000;
    var windowMs = Number(props.getProperty('MATCH_WINDOW_MINUTES') || 30) * 60 * 1000;

    var reconciled = 0;
    var unassignedRows = records.filter(function (record) {
      return record.source === 'tesla' && record.car === 'unassigned' && record.teslaKey && record.kWh != null;
    });
    for (var u = 0; u < unassignedRows.length; u += 1) {
      var unassignedRow = unassignedRows[u];
      var candidate = closestManualCandidate_(
        unassignedRow.teslaStartAt || unassignedRow.startAt,
        manualRows,
        windowMs,
      );
      if (!candidate) continue;
      var reconcileRate = selectRateRow_(hkMonth_(unassignedRow.teslaStartAt || unassignedRow.startAt), rates);
      var reconcileSplit = splitPeakKwh_(
        unassignedRow.teslaStartAt || unassignedRow.startAt,
        unassignedRow.durationSec,
        unassignedRow.kWh,
        reconcileRate ? reconcileRate.peakStart : DEFAULT_PEAK_START_,
        reconcileRate ? reconcileRate.peakEnd : DEFAULT_PEAK_END_,
        peakFactorFor_(carFactors, candidate.car),
      );
      var updated = updateLog_(candidate.id, {
        kWh: unassignedRow.kWh,
        durationSec: unassignedRow.durationSec,
        teslaStartAt: unassignedRow.teslaStartAt,
        teslaEndAt: unassignedRow.teslaEndAt,
        peakKWh: reconcileSplit.peakKWh,
        offPeakKWh: reconcileSplit.offPeakKWh,
        teslaKey: unassignedRow.teslaKey,
        source: 'tesla+manual',
        evidenceUrl: unassignedRow.evidenceUrl || '',
      });
      if (!updated) continue;
      deleteLog_(unassignedRow.id);
      candidate.kWh = updated.kWh;
      candidate.durationSec = updated.durationSec;
      candidate.teslaStartAt = updated.teslaStartAt;
      candidate.teslaEndAt = updated.teslaEndAt;
      candidate.peakKWh = updated.peakKWh;
      candidate.offPeakKWh = updated.offPeakKWh;
      candidate.teslaKey = updated.teslaKey;
      candidate.source = updated.source;
      var candidateIndex = manualRows.indexOf(candidate);
      if (candidateIndex >= 0) manualRows.splice(candidateIndex, 1);
      var unassignedIndex = records.indexOf(unassignedRow);
      if (unassignedIndex >= 0) records.splice(unassignedIndex, 1);
      reconciled += 1;
    }

    var knownKeys = {};
    for (var k = 0; k < records.length; k += 1) {
      if (records[k].teslaKey) knownKeys[records[k].teslaKey] = true;
    }
    // Ignored sessions have no Log row to carry their dedupe key, so the
    // persisted Ignored keys must also suppress re-import.
    var ignoredKeys = readIgnoredTeslaKeys_();
    for (var ignoredKey in ignoredKeys) {
      if (Object.prototype.hasOwnProperty.call(ignoredKeys, ignoredKey)) knownKeys[ignoredKey] = true;
    }

    var matched = 0;
    var unassigned = 0;
    var skippedExisting = 0;

    for (var i = 0; i < sessions.length; i += 1) {
      var session = sessions[i];
      if (knownKeys[session.teslaKey]) {
        skippedExisting += 1;
        continue;
      }
      var rate = selectRateRow_(hkMonth_(session.startAt), rates);
      var peakStart = rate ? rate.peakStart : DEFAULT_PEAK_START_;
      var peakEnd = rate ? rate.peakEnd : DEFAULT_PEAK_END_;
      // A live claim is evidence-backed at the charger and may predate the
      // session start; match it when the claim time falls inside the session.
      var liveClaim = null;
      var sessionStartMs = Date.parse(session.startAt);
      var sessionEndMs = Date.parse(session.endAt);
      for (var l = 0; l < liveRows.length; l += 1) {
        var claimAt = Date.parse(liveRows[l].startAt);
        if (isNaN(claimAt) || isNaN(sessionStartMs) || isNaN(sessionEndMs)) continue;
        if (claimAt >= sessionStartMs && claimAt <= sessionEndMs) {
          liveClaim = liveRows[l];
          break;
        }
      }
      if (liveClaim) {
        var claimStartMs = Date.parse(liveClaim.startAt);
        var effectiveStartMs = claimStartMs - sessionStartMs > LIVE_CLAIM_PLUGIN_GAP_MS_
          ? claimStartMs
          : sessionStartMs;
        var effectiveStartIso = new Date(effectiveStartMs).toISOString();
        var effectiveEndIso = new Date(effectiveStartMs + session.durationSec * 1000).toISOString();
        var liveSplit = splitPeakKwh_(
          effectiveStartIso,
          session.durationSec,
          session.kWh,
          peakStart,
          peakEnd,
          peakFactorFor_(carFactors, liveClaim.car),
        );
        var liveFilled = updateLog_(liveClaim.id, {
          startAt: effectiveStartIso,
          date: hkDateString_(effectiveStartIso),
          time: hkTimeString_(effectiveStartIso),
          kWh: session.kWh,
          durationSec: session.durationSec,
          teslaStartAt: session.startAt,
          teslaEndAt: effectiveEndIso,
          peakKWh: liveSplit.peakKWh,
          offPeakKWh: liveSplit.offPeakKWh,
          teslaKey: session.teslaKey,
          source: 'tesla+live',
        });
        if (liveFilled) {
          // The Log row already carries the Tesla key, so a notification failure
          // must not abort the sync: a throw here would leave the session
          // unmatched and skip its end notification on every later sync.
          try {
            enqueueEndNotification_(liveFilled);
          } catch (notificationError) {
            cleanupWarn_('end notification enqueue failed for ' + liveFilled.id + ': ' + String((notificationError && notificationError.message) || notificationError));
          }
          knownKeys[session.teslaKey] = true;
          var liveIndex = liveRows.indexOf(liveClaim);
          if (liveIndex >= 0) liveRows.splice(liveIndex, 1);
          var recordIndex = records.indexOf(liveClaim);
          if (recordIndex >= 0) records.splice(recordIndex, 1);
          matched += 1;
          continue;
        }
      }
      var manual = closestManualCandidate_(session.startAt, manualRows, windowMs);
      if (manual) {
        var manualSplit = splitPeakKwh_(
          session.startAt,
          session.durationSec,
          session.kWh,
          peakStart,
          peakEnd,
          peakFactorFor_(carFactors, manual.car),
        );
        var filled = updateLog_(manual.id, {
          car: manual.car,
          startAt: manual.startAt,
          date: manual.date,
          time: manual.time,
          kWh: session.kWh,
          durationSec: session.durationSec,
          teslaStartAt: session.startAt,
          teslaEndAt: session.endAt,
          peakKWh: manualSplit.peakKWh,
          offPeakKWh: manualSplit.offPeakKWh,
          teslaKey: session.teslaKey,
          source: 'tesla+manual',
        });
        if (filled) {
          knownKeys[session.teslaKey] = true;
          var index = manualRows.indexOf(manual);
          if (index >= 0) manualRows.splice(index, 1);
          matched += 1;
          continue;
        }
      }
      var unassignedSplit = splitPeakKwh_(
        session.startAt,
        session.durationSec,
        session.kWh,
        peakStart,
        peakEnd,
      );
      var snapshot = nearestSnapshot_(session.startAt, snapshots, snapshotWindowMs);
      appendLog_({
        id: teslaRecordId_(session),
        car: 'unassigned',
        startAt: session.startAt,
        date: hkDateString_(session.startAt),
        time: hkTimeString_(session.startAt),
        kWh: session.kWh,
        durationSec: session.durationSec,
        teslaStartAt: session.startAt,
        teslaEndAt: session.endAt,
        peakKWh: unassignedSplit.peakKWh,
        offPeakKWh: unassignedSplit.offPeakKWh,
        teslaKey: session.teslaKey,
        source: 'tesla',
        evidenceUrl: snapshot ? snapshot.driveUrl : '',
      });
      knownKeys[session.teslaKey] = true;
      unassigned += 1;
    }

    // Runs after the merge loop: a session that matched still fills its
    // pending start; anything older than the configured age is dropped.
    var pendingPruned = prunePendingStarts_(Date.parse(nowIso), '');

    // A concurrent, later-started sync must not move the cursor backwards.
    var previousCursor = props.getProperty('SYNC_CURSOR');
    if (!previousCursor || !validIso_(previousCursor) || Date.parse(nowIso) > Date.parse(previousCursor)) {
      props.setProperty('SYNC_CURSOR', nowIso);
    }
    return {
      matched: matched,
      unassigned: unassigned,
      fetched: sessions.length,
      skipped: false,
      reconciled: reconciled,
      skippedExisting: skippedExisting,
      pendingManual: manualRows.length,
      pendingPruned: pendingPruned,
    };
  });
}

function syncTesla_(allowInitialWindow) {
  var window = syncWindow_(allowInitialWindow);
  if (!window.lowerIso) {
    return {
      matched: 0,
      unassigned: 0,
      fetched: 0,
      skipped: true,
      reconciled: 0,
      skippedExisting: 0,
      pendingManual: window.pendingManual,
    };
  }
  // The fetch must succeed before any Sheet write; a failure surfaces with Log intact.
  var siteId = discoverSiteId_();
  var sessions = fetchSessions_(siteId, window.lowerIso, window.nowIso);
  return syncApply_(sessions, window.nowIso);
}
