var LOG_COLUMNS = [
  'id', 'startAt', '日期', '時間', 'car', 'kWh', 'durationSec',
  'teslaStartAt', 'teslaEndAt', 'peakKWh', 'offPeakKWh', 'teslaKey', 'source',
  'evidenceUrl', 'suggestedCar', 'suggestionConfidence', 'suggestionPlate',
  'suggestionStatus', 'identifiedAt', 'suggestionEngine', 'suggestionSnapshotId',
  'archivedAt',
];
var LOCAL_STAMP_COLUMN = '本地時間（HKT）';
var SNAPSHOTS_COLUMNS = [
  'id', 'capturedAt', 'driveFileId', 'driveUrl', 'width', 'height',
  'bytes', 'source', 'createdAt', 'crop', LOCAL_STAMP_COLUMN,
];
var PLATES_COLUMNS = ['plate', 'car', 'active', 'createdAt', LOCAL_STAMP_COLUMN];
var FEEDBACK_COLUMNS = [
  'id', 'recordId', 'startAt', 'engine', 'suggestedCar', 'chosenCar',
  'confidence', 'plate', 'snapshotId', 'lighting', 'actor', 'createdAt',
  LOCAL_STAMP_COLUMN,
];
var IGNORED_COLUMNS = ['teslaKey', 'createdAt', 'actor', LOCAL_STAMP_COLUMN];
var CARS_COLUMNS = ['id', 'name', 'active', 'createdAt', 'peakFactor', 'description', LOCAL_STAMP_COLUMN];
var CAR_PHOTOS_COLUMNS = ['carId', 'fileId', 'lighting', 'view', 'active', 'createdAt', LOCAL_STAMP_COLUMN];
var RATES_COLUMNS = [
  'month', 'basicOffPeak', 'basicPeak', 'fuelAdjustment', 'rebate',
  'peakStart', 'peakEnd', 'sourceUrl', 'fetchedAt', 'manualOverride',
  LOCAL_STAMP_COLUMN,
];
var NOTIFICATIONS_COLUMNS = [
  'id', 'eventKey', 'type', 'recordId', 'car', 'carName', 'startAt', 'endAt',
  'kWh', 'cost', 'status', 'attempts', 'lastError', 'createdAt', 'sentAt',
  'payload', LOCAL_STAMP_COLUMN,
];

function sheetId_() {
  var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (!id) throw new Error('Missing SHEET_ID script property (Project Settings -> Script Properties)');
  return String(id).trim();
}

function sheetUrl_() {
  return 'https://docs.google.com/spreadsheets/d/' + sheetId_() + '/edit';
}

function openSpreadsheet_() {
  return SpreadsheetApp.openById(sheetId_());
}

function headerRow_(sheet) {
  var lastColumn = sheet.getLastColumn();
  if (!lastColumn) return [];
  return sheet.getRange(1, 1, 1, lastColumn).getValues()[0]
    .map(function (value) { return String(value || '').trim(); });
}

function ensureHeader_(sheet, columns) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, columns.length).setValues([columns]);
    sheet.setFrozenRows(1);
    return;
  }
  var header = headerRow_(sheet);
  var missing = columns.filter(function (column) { return header.indexOf(column) === -1; });
  if (!missing.length) return;
  sheet.getRange(1, sheet.getLastColumn() + 1, 1, missing.length).setValues([missing]);
}

function sheetNamed_(spreadsheet, name, columns) {
  var sheet = spreadsheet.getSheetByName(name);
  if (!sheet) sheet = spreadsheet.insertSheet(name);
  ensureHeader_(sheet, columns);
  return sheet;
}

function readObjects_(sheet, columns) {
  ensureHeader_(sheet, columns);
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return [];
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var objects = [];
  for (var i = 1; i < values.length; i += 1) {
    var row = values[i];
    var empty = true;
    for (var j = 0; j < row.length; j += 1) {
      if (String(row[j] === undefined || row[j] === null ? '' : row[j]).trim() !== '') {
        empty = false;
        break;
      }
    }
    if (empty) continue;
    var object = {};
    for (var k = 0; k < header.length; k += 1) object[header[k]] = row[k];
    objects.push(object);
  }
  return objects;
}

function logValue_(record, column) {
  if (column === '日期') return record.date;
  if (column === '時間') return record.time;
  return record[column];
}

function isDateValue_(value) {
  return value && typeof value.getTime === 'function' && typeof value.getUTCFullYear === 'function'
    && !isNaN(value.getTime());
}

function isoValue_(value) {
  if (isDateValue_(value)) return value.toISOString();
  var text = String(value || '').trim();
  return validIso_(text) ? text : '';
}

function monthValue_(value) {
  if (isDateValue_(value)) {
    // Date-only Sheet cells are midnight in the spreadsheet timezone; shift
    // into the same calendar day before reading UTC parts.
    var shifted = new Date(value.getTime() + 12 * 60 * 60 * 1000);
    return shifted.getUTCFullYear() + '-' + pad2_(shifted.getUTCMonth() + 1);
  }
  return String(value || '').trim();
}

function hmValue_(value) {
  if (isDateValue_(value)) {
    // Time-only Sheet cells are stored at the 1899 epoch, where Hong Kong's
    // historical offset was not UTC+08:00. Format in the billing timezone
    // rather than adding a fixed offset.
    var formatted = Utilities.formatDate(value, 'Asia/Hong_Kong', 'HH:mm');
    return parseHm_(formatted) === null ? '' : formatted;
  }
  var text = String(value || '').trim();
  return parseHm_(text) === null ? '' : text;
}

function normalizeLogRow_(row) {
  var car = row.car ? String(row.car).trim() : '';
  var source = row.source ? String(row.source).trim() : (car ? 'manual' : 'legacy');
  var startAt = isoValue_(row.startAt);
  return {
    id: String(row.id || '').trim(),
    car: car,
    startAt: startAt,
    date: validIso_(startAt) ? hkDateString_(startAt) : String(row['日期'] || '').trim(),
    time: validIso_(startAt) ? hkTimeString_(startAt) : String(row['時間'] || '').trim(),
    kWh: numberOrNull_(row.kWh),
    durationSec: numberOrNull_(row.durationSec),
    teslaStartAt: isoValue_(row.teslaStartAt) || null,
    teslaEndAt: isoValue_(row.teslaEndAt) || null,
    peakKWh: numberOrNull_(row.peakKWh),
    offPeakKWh: numberOrNull_(row.offPeakKWh),
    teslaKey: row.teslaKey ? String(row.teslaKey) : null,
    source: source,
    evidenceUrl: String(row.evidenceUrl || '').trim(),
    suggestedCar: String(row.suggestedCar || '').trim(),
    suggestionConfidence: numberOrNull_(row.suggestionConfidence),
    suggestionPlate: String(row.suggestionPlate || '').trim(),
    suggestionStatus: String(row.suggestionStatus || '').trim(),
    identifiedAt: isoValue_(row.identifiedAt) || null,
    suggestionEngine: String(row.suggestionEngine || '').trim(),
    suggestionSnapshotId: String(row.suggestionSnapshotId || '').trim(),
    archivedAt: isoValue_(row.archivedAt) || null,
  };
}

function readLog_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Log', LOG_COLUMNS);
  var rows = readObjects_(sheet, LOG_COLUMNS);
  var records = [];
  for (var i = 0; i < rows.length; i += 1) {
    var record = normalizeLogRow_(rows[i]);
    if (!record.id || !validIso_(record.startAt)) continue;
    records.push(record);
  }
  return records;
}

function appendLog_(record) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Log', LOG_COLUMNS);
  var row = headerRow_(sheet).map(function (column) {
    var value = logValue_(record, column);
    return value === undefined || value === null ? '' : value;
  });
  sheet.appendRow(row);
}

function updateLog_(id, patch) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Log', LOG_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return null;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  if (idCol === -1) return null;
  for (var i = 1; i < values.length; i += 1) {
    if (String(values[i][idCol] || '') !== String(id)) continue;
    var current = {};
    for (var j = 0; j < header.length; j += 1) current[header[j]] = values[i][j];
    if (!current.date && current['日期']) current.date = current['日期'];
    if (!current.time && current['時間']) current.time = current['時間'];
    for (var key in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) current[key] = patch[key];
    }
    if (!current.date && validIso_(current.startAt)) current.date = hkDateString_(current.startAt);
    if (!current.time && validIso_(current.startAt)) current.time = hkTimeString_(current.startAt);
    var row = header.map(function (column) {
      var value = logValue_(current, column);
      return value === undefined || value === null ? '' : value;
    });
    sheet.getRange(i + 1, 1, 1, row.length).setValues([row]);
    return normalizeLogRow_(current);
  }
  return null;
}

function archiveUnassignedBefore_(cutoffIso, archivedAtIso) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Log', LOG_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return 0;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var carCol = header.indexOf('car');
  var startCol = header.indexOf('startAt');
  var archivedCol = header.indexOf('archivedAt');
  var cutoffMs = Date.parse(cutoffIso);
  if (carCol === -1 || startCol === -1 || archivedCol === -1 || !isFinite(cutoffMs)) return 0;
  var archived = 0;
  for (var i = 1; i < values.length; i += 1) {
    while (values[i].length < header.length) values[i].push('');
    if (String(values[i][carCol] || '').trim() !== 'unassigned') continue;
    if (String(values[i][archivedCol] || '').trim() !== '') continue;
    var startMs = Date.parse(isoValue_(values[i][startCol]));
    if (!isFinite(startMs) || startMs >= cutoffMs) continue;
    values[i][archivedCol] = archivedAtIso;
    archived += 1;
  }
  if (archived) sheet.getRange(1, 1, values.length, header.length).setValues(values);
  return archived;
}

function deleteLog_(id) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Log', LOG_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return false;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  if (idCol === -1) return false;
  for (var i = 1; i < values.length; i += 1) {
    if (String(values[i][idCol] || '') === String(id)) {
      sheet.deleteRow(i + 1);
      return true;
    }
  }
  return false;
}

function normalizeCarRow_(row) {
  var id = String(row.id || '').trim();
  var name = String(row.name || '').trim();
  if (!validCarId_(id) || !name || id === 'unassigned') return null;
  return {
    id: id,
    name: name,
    active: String(row.active).toUpperCase() !== 'FALSE' && row.active !== false,
    peakFactor: clampedPeakFactor_(row.peakFactor),
    description: String(row.description || '').trim(),
  };
}

function readCars_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Cars', CARS_COLUMNS);
  var rows = readObjects_(sheet, CARS_COLUMNS);
  var cars = [];
  for (var i = 0; i < rows.length; i += 1) {
    var car = normalizeCarRow_(rows[i]);
    if (car) cars.push(car);
  }
  return cars;
}

function normalizeCarPhotoLighting_(value) {
  var text = String(value || '').trim().toLowerCase();
  return text === 'day' || text === 'night' ? text : 'any';
}

function normalizeCarPhotoView_(value) {
  var text = String(value || '').trim().toLowerCase();
  return text === 'front' || text === 'rear' || text === 'side' ? text : 'any';
}

function readCarPhotos_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'CarPhotos', CAR_PHOTOS_COLUMNS);
  return readObjects_(sheet, CAR_PHOTOS_COLUMNS).map(function (row) {
    return {
      carId: String(row.carId || '').trim(),
      fileId: String(row.fileId || '').trim(),
      lighting: normalizeCarPhotoLighting_(row.lighting),
      view: normalizeCarPhotoView_(row.view),
      active: String(row.active).toUpperCase() !== 'FALSE' && row.active !== false,
      createdAt: String(row.createdAt || '').trim(),
    };
  }).filter(function (photo) {
    return photo.active && photo.fileId && validCarId_(photo.carId) && photo.carId !== 'unassigned';
  });
}

function appendCarPhoto_(photo) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'CarPhotos', CAR_PHOTOS_COLUMNS);
  photo[LOCAL_STAMP_COLUMN] = hkStamp_(photo.createdAt);
  var row = headerRow_(sheet).map(function (column) {
    var value = photo[column];
    return value === undefined || value === null ? '' : value;
  });
  sheet.appendRow(row);
}

function updateCarPeakFactor_(carId, factor) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Cars', CARS_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return false;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  var factorCol = header.indexOf('peakFactor');
  if (idCol === -1 || factorCol === -1) return false;
  var next = clampedPeakFactor_(factor);
  for (var i = 1; i < values.length; i += 1) {
    if (String(values[i][idCol] || '').trim() !== String(carId)) continue;
    if (clampedPeakFactor_(values[i][factorCol]) !== next) {
      sheet.getRange(i + 1, factorCol + 1).setValues([[next]]);
    }
    return true;
  }
  return false;
}

function cellNumberEquals_(cell, value) {
  if (cell === '' || cell === null || cell === undefined) return false;
  return Number(cell) === Number(value);
}

function updateLogSplits_(updates) {
  if (!updates) return 0;
  var sheet = sheetNamed_(openSpreadsheet_(), 'Log', LOG_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (values.length < 2) return 0;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  var peakCol = header.indexOf('peakKWh');
  var offCol = header.indexOf('offPeakKWh');
  if (idCol === -1 || peakCol === -1 || offCol === -1) return 0;
  var changed = 0;
  for (var i = 1; i < values.length; i += 1) {
    var update = updates[String(values[i][idCol] || '').trim()];
    if (!update) continue;
    var peak = update.peakKWh;
    var off = update.offPeakKWh;
    if (peak === undefined || peak === null || off === undefined || off === null) continue;
    if (!cellNumberEquals_(values[i][peakCol], peak) || !cellNumberEquals_(values[i][offCol], off)) {
      values[i][peakCol] = peak;
      values[i][offCol] = off;
      changed += 1;
    }
  }
  if (changed) {
    var peakValues = [];
    var offValues = [];
    for (var r = 1; r < values.length; r += 1) {
      peakValues.push([values[r][peakCol] === undefined || values[r][peakCol] === null ? '' : values[r][peakCol]]);
      offValues.push([values[r][offCol] === undefined || values[r][offCol] === null ? '' : values[r][offCol]]);
    }
    sheet.getRange(2, peakCol + 1, peakValues.length, 1).setValues(peakValues);
    sheet.getRange(2, offCol + 1, offValues.length, 1).setValues(offValues);
  }
  return changed;
}

function normalizeRateRow_(row) {
  var month = monthValue_(row.month);
  if (!validMonth_(month)) return null;
  var basicOffPeak = numberOrNull_(row.basicOffPeak);
  var basicPeak = numberOrNull_(row.basicPeak);
  var fuelAdjustment = numberOrNull_(row.fuelAdjustment);
  if (basicOffPeak === null || basicPeak === null || fuelAdjustment === null) return null;
  var peakStart = hmValue_(row.peakStart) || DEFAULT_PEAK_START_;
  var peakEnd = hmValue_(row.peakEnd) || DEFAULT_PEAK_END_;
  return {
    month: month,
    basicOffPeak: basicOffPeak,
    basicPeak: basicPeak,
    fuelAdjustment: fuelAdjustment,
    rebate: numberOrNull_(row.rebate) || 0,
    peakStart: peakStart,
    peakEnd: peakEnd,
    sourceUrl: String(row.sourceUrl || ''),
    fetchedAt: isoValue_(row.fetchedAt) || String(row.fetchedAt || '').trim(),
    manualOverride: String(row.manualOverride || '').toUpperCase() === 'TRUE',
  };
}

function readRates_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Rates', RATES_COLUMNS);
  var rows = readObjects_(sheet, RATES_COLUMNS);
  var byMonth = {};
  var order = [];
  for (var i = 0; i < rows.length; i += 1) {
    var rate = normalizeRateRow_(rows[i]);
    if (!rate) continue;
    if (!Object.prototype.hasOwnProperty.call(byMonth, rate.month)) {
      byMonth[rate.month] = rate;
      order.push(rate.month);
    } else {
      byMonth[rate.month] = preferRate_(byMonth[rate.month], rate);
    }
  }
  var rates = [];
  for (var j = 0; j < order.length; j += 1) rates.push(byMonth[order[j]]);
  return rates;
}

function preferRate_(current, next) {
  if (next.manualOverride !== current.manualOverride) return next.manualOverride ? next : current;
  var currentAt = Date.parse(current.fetchedAt) || 0;
  var nextAt = Date.parse(next.fetchedAt) || 0;
  return nextAt >= currentAt ? next : current;
}

function rateValue_(rate, column) {
  if (column === 'manualOverride') return rate.manualOverride ? 'TRUE' : 'FALSE';
  if (column === LOCAL_STAMP_COLUMN) return hkStamp_(rate.fetchedAt);
  var value = rate[column];
  return value === undefined || value === null ? '' : value;
}

function upsertRates_(rates) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Rates', RATES_COLUMNS);
  var values = sheet.getDataRange().getValues();
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var monthCol = header.indexOf('month');
  var manualCol = header.indexOf('manualOverride');
  var groups = {};
  for (var rowIndex = 1; rowIndex < values.length; rowIndex += 1) {
    var rowMonth = monthValue_(values[rowIndex][monthCol]);
    if (!validMonth_(rowMonth)) continue;
    if (!groups[rowMonth]) groups[rowMonth] = [];
    groups[rowMonth].push(rowIndex);
  }
  var toDelete = {};
  var updated = 0;
  for (var r = 0; r < rates.length; r += 1) {
    var rate = rates[r];
    if (!rate || !validMonth_(rate.month)) continue;
    var indices = groups[rate.month] || [];
    var manualIndices = indices.filter(function (index) {
      return String(values[index][manualCol] || '').toUpperCase() === 'TRUE';
    });
    var target = -1;
    if (manualIndices.length) {
      target = manualIndices[manualIndices.length - 1];
      for (var m = 0; m < indices.length; m += 1) {
        if (indices[m] !== target) toDelete[indices[m]] = true;
      }
    } else if (indices.length) {
      target = indices[0];
      for (var n = 1; n < indices.length; n += 1) toDelete[indices[n]] = true;
    }
    if (target < 0) {
      var appended = header.map(function (column) {
        return RATES_COLUMNS.indexOf(column) !== -1 ? rateValue_(rate, column) : '';
      });
      sheet.appendRow(appended);
      values = sheet.getDataRange().getValues();
      groups[rate.month] = [values.length - 1];
      updated += 1;
      continue;
    }
    if (manualIndices.length) continue;
    var row = header.map(function (column, index) {
      if (RATES_COLUMNS.indexOf(column) !== -1) return rateValue_(rate, column);
      var existing = values[target][index];
      return existing === undefined || existing === null ? '' : existing;
    });
    sheet.getRange(target + 1, 1, 1, row.length).setValues([row]);
    updated += 1;
  }
  var deleteRows = Object.keys(toDelete).map(Number).sort(function (a, b) { return b - a; });
  for (var d = 0; d < deleteRows.length; d += 1) sheet.deleteRow(deleteRows[d] + 1);
  return updated;
}

var BILLS_COLUMNS = [
  'periodStart', 'periodEnd', 'cutoff', 'units', 'peakKWh', 'offPeakKWh',
  'energyCharge', 'fuelCharge', 'others', 'total', 'fileName', 'savedAt', 'publishedAt',
  LOCAL_STAMP_COLUMN,
];

function validDateOnly_(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  var parsed = Date.parse(value + 'T00:00:00+08:00');
  return isFinite(parsed) && new Date(parsed + HK_OFFSET_MS_).toISOString().slice(0, 10) === value;
}

function dateOnlyValue_(value) {
  if (isDateValue_(value)) {
    var shifted = new Date(value.getTime() + 12 * 60 * 60 * 1000);
    var iso = shifted.getUTCFullYear() + '-' + pad2_(shifted.getUTCMonth() + 1) + '-' + pad2_(shifted.getUTCDate());
    return validDateOnly_(iso) ? iso : '';
  }
  var text = String(value === undefined || value === null ? '' : value).trim().slice(0, 10);
  return validDateOnly_(text) ? text : '';
}

function chargeOrNull_(value) {
  var number = numberOrNull_(value);
  if (number === null) return null;
  return Math.abs(number) <= 10000000 ? number : null;
}

function normalizedBillInput_(raw) {
  var bill = raw || {};
  var periodStart = dateOnlyValue_(bill.periodStart);
  var periodEnd = dateOnlyValue_(bill.periodEnd);
  if (!periodStart || !periodEnd || periodStart >= periodEnd) throw new Error('Invalid bill period');
  var startMs = Date.parse(periodStart + 'T00:00:00+08:00');
  var endMs = Date.parse(periodEnd + 'T00:00:00+08:00') + 86400000;
  var cutoffIso = String(bill.cutoff || '').trim();
  if (!validIso_(cutoffIso)) throw new Error('Invalid cutoff');
  var cutoffMs = Date.parse(cutoffIso);
  if (cutoffMs < startMs || cutoffMs > endMs) throw new Error('Cutoff outside bill period');
  var units = numberOrNull_(bill.units);
  if (units === null || units <= 0 || units > 1000000) throw new Error('Invalid bill units');
  var peakKWh = numberOrNull_(bill.peakKWh);
  var offPeakKWh = numberOrNull_(bill.offPeakKWh);
  if (peakKWh !== null && offPeakKWh !== null && Math.abs(peakKWh + offPeakKWh - units) > 1.5) {
    throw new Error('Peak and off-peak units do not add up');
  }
  if (peakKWh === null || offPeakKWh === null) {
    peakKWh = null;
    offPeakKWh = null;
  }
  var total = numberOrNull_(bill.total);
  if (total === null || total <= 0 || total > 10000000) throw new Error('Invalid bill total');
  return {
    periodStart: periodStart,
    periodEnd: periodEnd,
    cutoff: new Date(cutoffMs).toISOString(),
    units: units,
    peakKWh: peakKWh,
    offPeakKWh: offPeakKWh,
    energyCharge: chargeOrNull_(bill.energyCharge),
    fuelCharge: chargeOrNull_(bill.fuelCharge),
    others: chargeOrNull_(bill.others),
    total: total,
    fileName: String(bill.fileName || '').trim().slice(0, 200),
    savedAt: new Date().toISOString(),
  };
}

function normalizeStoredBill_(row) {
  var periodStart = dateOnlyValue_(row.periodStart);
  var periodEnd = dateOnlyValue_(row.periodEnd);
  var units = numberOrNull_(row.units);
  var total = numberOrNull_(row.total);
  if (!periodStart || !periodEnd || !(units > 0) || !(total > 0)) return null;
  var peakKWh = numberOrNull_(row.peakKWh);
  var offPeakKWh = numberOrNull_(row.offPeakKWh);
  if (peakKWh === null || offPeakKWh === null) {
    peakKWh = null;
    offPeakKWh = null;
  }
  var cutoff = isoValue_(row.cutoff);
  return {
    periodStart: periodStart,
    periodEnd: periodEnd,
    cutoff: cutoff || '',
    units: units,
    peakKWh: peakKWh,
    offPeakKWh: offPeakKWh,
    energyCharge: numberOrNull_(row.energyCharge),
    fuelCharge: numberOrNull_(row.fuelCharge),
    others: numberOrNull_(row.others),
    total: total,
    fileName: String(row.fileName || '').trim().slice(0, 200),
    savedAt: isoValue_(row.savedAt) || String(row.savedAt || '').trim(),
    publishedAt: isoValue_(row.publishedAt),
  };
}

function readBills_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Bills', BILLS_COLUMNS);
  var rows = readObjects_(sheet, BILLS_COLUMNS);
  var bills = [];
  for (var i = 0; i < rows.length; i += 1) {
    var bill = normalizeStoredBill_(rows[i]);
    if (bill) bills.push(bill);
  }
  bills.sort(function (a, b) { return b.periodEnd.localeCompare(a.periodEnd); });
  return bills;
}

function upsertBill_(bill) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Bills', BILLS_COLUMNS);
  var values = sheet.getDataRange().getValues();
  var header = values.length
    ? values[0].map(function (value) { return String(value || '').trim(); })
    : BILLS_COLUMNS.slice();
  var startCol = header.indexOf('periodStart');
  var endCol = header.indexOf('periodEnd');
  if (startCol === -1 || endCol === -1) throw new Error('Bills header is missing dates');
  var target = -1;
  for (var i = 1; i < values.length; i += 1) {
    if (dateOnlyValue_(values[i][startCol]) !== bill.periodStart) continue;
    if (dateOnlyValue_(values[i][endCol]) !== bill.periodEnd) continue;
    target = i;
  }
  var row = header.map(function (column) {
    if (column === LOCAL_STAMP_COLUMN) return hkStamp_(bill.savedAt);
    var value = bill[column];
    return value === undefined || value === null ? '' : value;
  });
  if (target === -1) sheet.appendRow(row);
  else sheet.getRange(target + 1, 1, 1, row.length).setValues([row]);
  return normalizeStoredBill_(row.reduce(function (object, value, index) {
    object[header[index]] = value;
    return object;
  }, {}));
}

function updateBillPublished_(periodStart, periodEnd, publishedAt) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Bills', BILLS_COLUMNS);
  var values = sheet.getDataRange().getValues();
  var header = values.length
    ? values[0].map(function (value) { return String(value || '').trim(); })
    : BILLS_COLUMNS.slice();
  var startCol = header.indexOf('periodStart');
  var endCol = header.indexOf('periodEnd');
  var publishedCol = header.indexOf('publishedAt');
  if (startCol === -1 || endCol === -1 || publishedCol === -1) {
    throw new Error('Bills header is missing columns');
  }
  for (var i = 1; i < values.length; i += 1) {
    if (dateOnlyValue_(values[i][startCol]) !== periodStart) continue;
    if (dateOnlyValue_(values[i][endCol]) !== periodEnd) continue;
    var rowValues = values[i].slice();
    while (rowValues.length < header.length) rowValues.push('');
    rowValues[publishedCol] = publishedAt || '';
    sheet.getRange(i + 1, 1, 1, header.length).setValues([rowValues]);
    var object = {};
    for (var k = 0; k < header.length; k += 1) object[header[k]] = rowValues[k];
    return normalizeStoredBill_(object);
  }
  throw new Error('Unknown bill period');
}

function snapshotFromRow_(row) {
  return {
    id: String(row.id || '').trim(),
    capturedAt: isoValue_(row.capturedAt) || String(row.capturedAt || '').trim(),
    driveFileId: String(row.driveFileId || '').trim(),
    driveUrl: String(row.driveUrl || '').trim(),
    width: numberOrNull_(row.width),
    height: numberOrNull_(row.height),
    bytes: numberOrNull_(row.bytes),
    source: String(row.source || '').trim(),
    createdAt: isoValue_(row.createdAt) || String(row.createdAt || '').trim(),
    crop: String(row.crop || '').trim(),
  };
}

function backfillLocalTimeStamps() {
  var plan = [
    ['Snapshots', SNAPSHOTS_COLUMNS, 'capturedAt'],
    ['Feedback', FEEDBACK_COLUMNS, 'createdAt'],
    ['Ignored', IGNORED_COLUMNS, 'createdAt'],
    ['Rates', RATES_COLUMNS, 'fetchedAt'],
    ['Bills', BILLS_COLUMNS, 'savedAt'],
    ['Cars', CARS_COLUMNS, 'createdAt'],
    ['CarPhotos', CAR_PHOTOS_COLUMNS, 'createdAt'],
    ['Plates', PLATES_COLUMNS, 'createdAt'],
  ];
  var filled = 0;
  for (var p = 0; p < plan.length; p += 1) {
    var sheet = sheetNamed_(openSpreadsheet_(), plan[p][0], plan[p][1]);
    var values = sheet.getDataRange().getValues();
    if (values.length < 2) continue;
    var header = values[0].map(function (value) { return String(value || '').trim(); });
    var stampCol = header.indexOf(LOCAL_STAMP_COLUMN);
    var sourceCol = header.indexOf(plan[p][2]);
    if (stampCol === -1 || sourceCol === -1) continue;
    for (var i = 1; i < values.length; i += 1) {
      if (String(values[i][stampCol] || '').trim()) continue;
      var source = isoValue_(values[i][sourceCol]) || values[i][sourceCol];
      var stamp = hkStamp_(source);
      if (!stamp) continue;
      sheet.getRange(i + 1, stampCol + 1).setValues([[stamp]]);
      filled += 1;
    }
  }
  return { ok: true, filled: filled };
}

function readSnapshots_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Snapshots', SNAPSHOTS_COLUMNS);
  return readObjects_(sheet, SNAPSHOTS_COLUMNS).map(snapshotFromRow_)
    .filter(function (row) { return row.id && validIso_(row.capturedAt); });
}

function readLatestSnapshot_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Snapshots', SNAPSHOTS_COLUMNS);
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  var start = Math.max(2, lastRow - 2);
  var headers = headerRow_(sheet);
  var values = sheet.getRange(start, 1, lastRow - start + 1, headers.length).getValues();
  var latest = null;
  for (var i = 0; i < values.length; i += 1) {
    var row = {};
    for (var k = 0; k < headers.length; k += 1) row[headers[k]] = values[i][k];
    var snapshot = snapshotFromRow_(row);
    if (!snapshot.id || !validIso_(snapshot.capturedAt)) continue;
    if (!latest || Date.parse(snapshot.capturedAt) > Date.parse(latest.capturedAt)) latest = snapshot;
  }
  return latest;
}

// Identification may only use a snapshot captured within the camera window.
// Serving an old image to the viewer is fine; claiming from it is not.
function snapshotIsFresh_(snapshot, nowMs) {
  if (!snapshot || !snapshot.id || !validIso_(snapshot.capturedAt)) return false;
  return Math.abs(nowMs - Date.parse(snapshot.capturedAt)) <= SNAPSHOT_MAX_AGE_MS_;
}

function appendSnapshot_(snapshot) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Snapshots', SNAPSHOTS_COLUMNS);
  snapshot[LOCAL_STAMP_COLUMN] = hkStamp_(snapshot.capturedAt);
  var row = headerRow_(sheet).map(function (column) {
    var value = snapshot[column];
    return value === undefined || value === null ? '' : value;
  });
  sheet.appendRow(row);
}

function deleteSnapshots_(ids) {
  if (!ids || !ids.length) return 0;
  var sheet = sheetNamed_(openSpreadsheet_(), 'Snapshots', SNAPSHOTS_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return 0;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  if (idCol === -1) return 0;
  var wanted = {};
  for (var i = 0; i < ids.length; i += 1) wanted[String(ids[i])] = true;
  var rows = [];
  for (var r = 1; r < values.length; r += 1) {
    if (wanted[String(values[r][idCol] || '')]) rows.push(r + 1);
  }
  rows.sort(function (a, b) { return b - a; });
  for (var d = 0; d < rows.length; d += 1) sheet.deleteRow(rows[d]);
  return rows.length;
}

function readPlates_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Plates', PLATES_COLUMNS);
  return readObjects_(sheet, PLATES_COLUMNS).map(function (row) {
    return {
      plate: normalizePlate_(row.plate),
      car: String(row.car || '').trim(),
      active: String(row.active).toUpperCase() !== 'FALSE' && row.active !== false,
    };
  }).filter(function (row) { return row.plate && validCarId_(row.car) && row.active; });
}

function upsertPlate_(plate, carId) {
  var normalized = normalizePlate_(plate);
  var target = String(carId || '').trim();
  // A plate maps to a household car only; guest/ignore choices must not
  // pollute the OCR mapping.
  if (!normalized || !validCarId_(target) || target === 'unassigned' || target === 'guest') return false;
  var sheet = sheetNamed_(openSpreadsheet_(), 'Plates', PLATES_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return false;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var plateCol = header.indexOf('plate');
  var carCol = header.indexOf('car');
  var activeCol = header.indexOf('active');
  if (plateCol === -1 || carCol === -1) return false;
  for (var i = 1; i < values.length; i += 1) {
    if (normalizePlate_(values[i][plateCol]) !== normalized) continue;
    var row = values[i].slice();
    while (row.length < header.length) row.push('');
    row[carCol] = target;
    if (activeCol !== -1) row[activeCol] = 'TRUE';
    sheet.getRange(i + 1, 1, 1, header.length).setValues([row]);
    return true;
  }
  var nowIso = new Date().toISOString();
  var appended = header.map(function (column) {
    if (column === 'plate') return normalized;
    if (column === 'car') return target;
    if (column === 'active') return 'TRUE';
    if (column === 'createdAt') return nowIso;
    if (column === LOCAL_STAMP_COLUMN) return hkStamp_(nowIso);
    return '';
  });
  sheet.appendRow(appended);
  return true;
}

function readFeedback_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Feedback', FEEDBACK_COLUMNS);
  return readObjects_(sheet, FEEDBACK_COLUMNS).map(function (row) {
    return {
      id: String(row.id || '').trim(),
      recordId: String(row.recordId || '').trim(),
      startAt: isoValue_(row.startAt) || '',
      engine: String(row.engine || '').trim(),
      suggestedCar: String(row.suggestedCar || '').trim(),
      chosenCar: String(row.chosenCar || '').trim(),
      confidence: numberOrNull_(row.confidence),
      plate: normalizePlate_(row.plate),
      snapshotId: String(row.snapshotId || '').trim(),
      lighting: String(row.lighting || '').trim(),
      actor: String(row.actor || '').trim(),
      createdAt: isoValue_(row.createdAt) || '',
    };
  }).filter(function (row) {
    return row.recordId && (row.chosenCar === 'guest' || validCarId_(row.chosenCar));
  });
}

function appendFeedback_(feedback) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Feedback', FEEDBACK_COLUMNS);
  feedback[LOCAL_STAMP_COLUMN] = hkStamp_(feedback.createdAt);
  var row = headerRow_(sheet).map(function (column) {
    var value = feedback[column];
    return value === undefined || value === null ? '' : value;
  });
  sheet.appendRow(row);
}

function readIgnoredTeslaKeys_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Ignored', IGNORED_COLUMNS);
  var rows = readObjects_(sheet, IGNORED_COLUMNS);
  var keys = {};
  for (var i = 0; i < rows.length; i += 1) {
    var key = String(rows[i].teslaKey || '').trim();
    if (key) keys[key] = true;
  }
  return keys;
}

function appendIgnoredTeslaKey_(teslaKey, actor) {
  var key = String(teslaKey || '').trim();
  if (!key) return false;
  if (readIgnoredTeslaKeys_()[key]) return false;
  var sheet = sheetNamed_(openSpreadsheet_(), 'Ignored', IGNORED_COLUMNS);
  var createdAt = new Date().toISOString();
  var entry = { teslaKey: key, createdAt: createdAt, actor: String(actor || '').trim() };
  entry[LOCAL_STAMP_COLUMN] = hkStamp_(createdAt);
  sheet.appendRow(headerRow_(sheet).map(function (column) {
    return Object.prototype.hasOwnProperty.call(entry, column) ? entry[column] : '';
  }));
  return true;
}

function normalizeNotificationRow_(row) {
  return {
    id: String(row.id || '').trim(),
    eventKey: String(row.eventKey || '').trim(),
    type: String(row.type || '').trim(),
    recordId: String(row.recordId || '').trim(),
    car: String(row.car || '').trim(),
    carName: String(row.carName || '').trim(),
    startAt: isoValue_(row.startAt) || '',
    endAt: isoValue_(row.endAt) || '',
    kWh: numberOrNull_(row.kWh),
    cost: numberOrNull_(row.cost),
    status: String(row.status || 'pending').trim(),
    attempts: Number(row.attempts) || 0,
    lastError: String(row.lastError || '').trim(),
    createdAt: isoValue_(row.createdAt) || '',
    sentAt: isoValue_(row.sentAt) || '',
    payload: (function () {
      if (!row.payload) return null;
      try {
        return JSON.parse(row.payload);
      } catch (error) {
        return null;
      }
    })(),
  };
}

function readNotifications_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Notifications', NOTIFICATIONS_COLUMNS);
  return readObjects_(sheet, NOTIFICATIONS_COLUMNS).map(normalizeNotificationRow_);
}

function findNotificationByEventKey_(eventKey) {
  var rows = readNotifications_();
  for (var i = 0; i < rows.length; i += 1) {
    if (rows[i].eventKey === String(eventKey)) return rows[i];
  }
  return null;
}

function findNotificationById_(id) {
  var rows = readNotifications_();
  for (var i = 0; i < rows.length; i += 1) {
    if (rows[i].id === String(id)) return rows[i];
  }
  return null;
}

function appendNotification_(event) {
  var existing = findNotificationByEventKey_(event.eventKey);
  if (existing) return existing;
  var sheet = sheetNamed_(openSpreadsheet_(), 'Notifications', NOTIFICATIONS_COLUMNS);
  var createdAt = event.createdAt || new Date().toISOString();
  var row = {
    id: event.id || 'n-' + Date.now() + '-' + Math.floor(Math.random() * 100000),
    eventKey: event.eventKey,
    type: event.type,
    recordId: event.recordId,
    car: event.car,
    carName: event.carName || event.car,
    startAt: event.startAt,
    endAt: event.endAt || '',
    kWh: event.kWh,
    cost: event.cost,
    status: event.status || 'pending',
    attempts: event.attempts || 0,
    lastError: event.lastError || '',
    createdAt: createdAt,
    sentAt: event.sentAt || '',
    payload: event.payload === undefined || event.payload === null
      ? ''
      : JSON.stringify(event.payload),
  };
  row[LOCAL_STAMP_COLUMN] = hkStamp_(createdAt);
  sheet.appendRow(headerRow_(sheet).map(function (column) {
    var value = row[column];
    return value === undefined || value === null ? '' : value;
  }));
  return normalizeNotificationRow_(row);
}

function enqueueNotification_(event) {
  var existing = event.eventKey ? findNotificationByEventKey_(event.eventKey) : null;
  if (existing) {
    if (event.requeueFailed && (existing.status === 'failed' || existing.status === 'skipped')) {
      var patch = {
        status: 'pending',
        attempts: 0,
        lastError: '',
        sentAt: '',
        // outboxAction_ skips pending rows whose createdAt is over 24h old, so a
        // retry must look fresh or the outbox would re-skip it immediately.
        createdAt: new Date().toISOString(),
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

function updateNotification_(id, patch) {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Notifications', NOTIFICATIONS_COLUMNS);
  var values = sheet.getDataRange().getValues();
  if (!values.length) return null;
  var header = values[0].map(function (value) { return String(value || '').trim(); });
  var idCol = header.indexOf('id');
  if (idCol === -1) return null;
  for (var i = 1; i < values.length; i += 1) {
    if (String(values[i][idCol] || '') !== String(id)) continue;
    var current = {};
    for (var j = 0; j < header.length; j += 1) current[header[j]] = values[i][j];
    for (var key in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) current[key] = patch[key];
    }
    sheet.getRange(i + 1, 1, 1, header.length).setValues([
      header.map(function (column) { return current[column] === undefined || current[column] === null ? '' : current[column]; }),
    ]);
    return normalizeNotificationRow_(current);
  }
  return null;
}

var CONFIG_COLUMNS = ['key', 'value', 'updatedAt', 'notes'];
var CONFIG_DEFAULTS = {
  'relay.enabled': 'true',
  'relay.intervalSeconds': '300',
  'relay.imageWidth': '1920',
  'relay.jpegQuality': '3',
  'relay.crop': '',
  'relay.captureTimeoutSeconds': '30',
  'relay.maxQueue': '1000',
  'relay.cleanupIntervalSeconds': '3600',
  'relay.cleanupBatch': '500',
  'snapshot.retentionDays': '30',
  'snapshot.windowMinutes': '10',
  'snapshot.candidateCount': '3',
  'manual.pendingMaxAgeHours': '24',
  'vision.engine': 'plate',
  'vision.minConfidence': '0.8',
  'vision.maxPerSync': '5',
  'vision.vlmModel': '',
  'policy.minSamples': '5',
  'policy.minPrecision': '0.9',
  'waBot.enabled': 'false',
};

function readConfigMap_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Config', CONFIG_COLUMNS);
  var map = {};
  var latest = '';
  var rows = readObjects_(sheet, CONFIG_COLUMNS);
  for (var i = 0; i < rows.length; i += 1) {
    var key = String(rows[i].key || '').trim();
    if (!key) continue;
    map[key] = String(rows[i].value === undefined || rows[i].value === null ? '' : rows[i].value).trim();
    var at = isoValue_(rows[i].updatedAt);
    if (at && at > latest) latest = at;
  }
  return { values: map, updatedAt: latest || new Date().toISOString() };
}

function configValue_(key) {
  var map = readConfigMap_().values;
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : CONFIG_DEFAULTS[key];
}

function ensureConfigDefaults_() {
  var sheet = sheetNamed_(openSpreadsheet_(), 'Config', CONFIG_COLUMNS);
  var rows = readObjects_(sheet, CONFIG_COLUMNS);
  var existing = {};
  for (var i = 0; i < rows.length; i += 1) existing[String(rows[i].key || '').trim()] = true;
  var now = new Date().toISOString();
  for (var key in CONFIG_DEFAULTS) {
    if (!Object.prototype.hasOwnProperty.call(CONFIG_DEFAULTS, key) || existing[key]) continue;
    sheet.appendRow([key, CONFIG_DEFAULTS[key], now, 'default']);
  }
}
