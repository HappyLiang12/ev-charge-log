export const HK_OFFSET_MS = 8 * 60 * 60 * 1000;
export const RATES_KEY = 'ev-charge-log.rates.v1';

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const CAR_RE = /^[a-z0-9-]{1,32}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAYS = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
const SOURCES = new Set(['manual', 'live', 'tesla', 'tesla+manual', 'tesla+live', 'legacy']);

const pad2 = (n) => String(n).padStart(2, '0');
const text = (value) => (typeof value === 'string' ? value : '');
const numberOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const numberOrZero = (value) => numberOrNull(value) ?? 0;

function hkDate(iso) {
  return new Date(Date.parse(iso) + HK_OFFSET_MS);
}

export function formatHkDate(iso) {
  const d = hkDate(iso);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function formatHkTime(iso) {
  const d = hkDate(iso);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

export function formatHkWeekday(iso) {
  return WEEKDAYS[hkDate(iso).getUTCDay()];
}

export function monthKey(iso) {
  return formatHkDate(iso).slice(0, 7);
}

export function storageKeys(car) {
  const suffix = car || 'owner';
  return {
    cache: `ev-charge-log.cache.v2.${suffix}`,
  };
}

export function isValidRecord(value) {
  return Boolean(value)
    && typeof value.id === 'string'
    && ID_RE.test(value.id)
    && typeof value.startAt === 'string'
    && !Number.isNaN(Date.parse(value.startAt));
}

function nullableDate(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

export function normalizeRecord(value) {
  if (!isValidRecord(value)) return null;
  const car = typeof value.car === 'string' ? value.car : '';
  if (car && car !== 'unassigned' && !CAR_RE.test(car)) return null;
  const source = SOURCES.has(value.source)
    ? value.source
    : (car ? 'manual' : 'legacy');
  return {
    id: value.id,
    car,
    startAt: value.startAt,
    date: DATE_RE.test(text(value.date)) ? value.date : formatHkDate(value.startAt),
    time: TIME_RE.test(text(value.time)) ? value.time : formatHkTime(value.startAt),
    kWh: numberOrNull(value.kWh),
    durationSec: numberOrNull(value.durationSec),
    teslaStartAt: nullableDate(value.teslaStartAt),
    teslaEndAt: nullableDate(value.teslaEndAt),
    peakKWh: numberOrNull(value.peakKWh),
    offPeakKWh: numberOrNull(value.offPeakKWh),
    teslaKey: typeof value.teslaKey === 'string' && value.teslaKey ? value.teslaKey : null,
    source,
    evidenceUrl: text(value.evidenceUrl),
    suggestedCar: CAR_RE.test(text(value.suggestedCar)) ? value.suggestedCar : '',
    suggestionConfidence: numberOrNull(value.suggestionConfidence),
    suggestionPlate: text(value.suggestionPlate),
    suggestionStatus: text(value.suggestionStatus),
    identifiedAt: nullableDate(value.identifiedAt),
    suggestionEngine: text(value.suggestionEngine),
    suggestionSnapshotId: text(value.suggestionSnapshotId),
    archivedAt: nullableDate(value.archivedAt),
  };
}

export function normalizeRecords(list) {
  return Array.isArray(list) ? list.map(normalizeRecord).filter(Boolean) : [];
}

export function normalizeRate(value) {
  if (!value || !MONTH_RE.test(text(value.month))) return null;
  const rawPeakStart = text(value.peakStart) || '16:00';
  const rawPeakEnd = text(value.peakEnd) || '23:00';
  const peakStart = TIME_RE.test(rawPeakStart) ? rawPeakStart : '16:00';
  const peakEnd = TIME_RE.test(rawPeakEnd) ? rawPeakEnd : '23:00';
  const basicOffPeak = numberOrNull(value.basicOffPeak);
  const basicPeak = numberOrNull(value.basicPeak);
  const fuelAdjustment = numberOrNull(value.fuelAdjustment);
  if (basicOffPeak === null || basicPeak === null || fuelAdjustment === null) return null;
  return {
    month: value.month,
    basicOffPeak,
    basicPeak,
    fuelAdjustment,
    rebate: numberOrZero(value.rebate),
    peakStart,
    peakEnd,
    sourceUrl: text(value.sourceUrl),
    fetchedAt: text(value.fetchedAt),
    manualOverride: value.manualOverride === true
      || String(value.manualOverride).toUpperCase() === 'TRUE',
  };
}

export function sourceUrls(value) {
  const seen = new Set();
  return String(value || '')
    .split(',')
    .map((url) => url.trim())
    .filter((url) => /^https?:\/\//i.test(url))
    .filter((url) => {
      if (seen.has(url)) return false;
      seen.add(url);
      return true;
    });
}

export function normalizeRates(list) {
  return Array.isArray(list) ? list.map(normalizeRate).filter(Boolean) : [];
}

export function normalizeCar(value) {
  if (!value || !CAR_RE.test(text(value.id)) || !text(value.name).trim()) return null;
  const peakFactor = Number(value.peakFactor);
  return {
    id: value.id,
    name: text(value.name).trim(),
    active: value.active !== false && String(value.active).toUpperCase() !== 'FALSE',
    peakFactor: Number.isFinite(peakFactor) ? Math.max(0, Math.min(1, peakFactor)) : 1,
  };
}

export function parseChargerStatus(payload) {
  if (!payload || payload.ok !== true) throw new Error('Invalid API response');
  const powerW = numberOrNull(payload.powerW);
  const energyWh = numberOrNull(payload.energyWh);
  return {
    charging: payload.charging === true || (powerW !== null && powerW > 50),
    powerW: powerW === null ? 0 : Math.max(0, powerW),
    energyWh: energyWh === null ? null : Math.max(0, energyWh),
    state: text(payload.state),
    available: payload.available !== false,
    sampledAt: text(payload.sampledAt),
  };
}

function timeMinutes(value) {
  const match = String(value || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function costForKwh(kWh, rates, nowIso = new Date().toISOString()) {
  const picked = selectRate(monthKey(nowIso), rates);
  if (!picked.rate) return null;
  const rate = picked.rate;
  const hk = new Date(Date.parse(nowIso) + HK_OFFSET_MS);
  const minutes = hk.getUTCHours() * 60 + hk.getUTCMinutes();
  const start = timeMinutes(rate.peakStart);
  const end = timeMinutes(rate.peakEnd);
  const peak = start !== null && end !== null
    ? (start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end)
    : false;
  const cents = (peak ? rate.basicPeak : rate.basicOffPeak)
    + Number(rate.fuelAdjustment)
    - (Number(rate.rebate) || 0);
  return kWh * cents / 100;
}

// Splits a fixed-power estimate across peak boundaries so a session that
// started before 16:00 is not repriced at the peak rate as a whole.
export function costForKwhWindow(kWh, fromIso, toIso, rates) {
  const start = Date.parse(fromIso);
  const end = Date.parse(toIso);
  if (!(kWh > 0) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
  const picked = selectRate(monthKey(fromIso), rates);
  if (!picked.rate) return null;
  const peakStart = timeMinutes(picked.rate.peakStart);
  const peakEnd = timeMinutes(picked.rate.peakEnd);
  if (peakStart === null || peakEnd === null) return costForKwh(kWh, rates, toIso);
  const bounds = [start, end];
  const firstDay = Date.UTC(
    new Date(start + HK_OFFSET_MS).getUTCFullYear(),
    new Date(start + HK_OFFSET_MS).getUTCMonth(),
    new Date(start + HK_OFFSET_MS).getUTCDate(),
  ) - HK_OFFSET_MS;
  for (let day = firstDay - 86400000; day <= end + 86400000; day += 86400000) {
    for (const boundary of [day + peakStart * 60000, day + peakEnd * 60000]) {
      if (boundary > start && boundary < end) bounds.push(boundary);
    }
  }
  bounds.sort((a, b) => a - b);
  const totalMs = end - start;
  let cost = 0;
  for (let i = 1; i < bounds.length; i += 1) {
    const sliceMs = bounds[i] - bounds[i - 1];
    if (sliceMs <= 0) continue;
    const sliceKwh = kWh * sliceMs / totalMs;
    const sliceCost = costForKwh(sliceKwh, rates, new Date(bounds[i - 1] + sliceMs / 2).toISOString());
    if (sliceCost === null) return null;
    cost += sliceCost;
  }
  return cost;
}

export function familyPageUrl(href, carId) {
  const url = new URL(href);
  url.search = '';
  url.searchParams.set('car', carId);
  url.hash = '';
  return url.toString();
}

export function formatHkTime12(iso) {
  const d = new Date(Date.parse(iso) + HK_OFFSET_MS);
  const hour = d.getUTCHours();
  const display = hour % 12 || 12;
  const suffix = hour < 12 ? 'AM' : 'PM';
  return `${display}:${pad2(d.getUTCMinutes())} ${suffix}`;
}

export function formatHkRange(startIso, endIso) {
  const start = `${formatHkDate(startIso)} ${formatHkTime12(startIso)}`;
  if (!endIso) return start;
  const end = `${formatHkDate(endIso)} ${formatHkTime12(endIso)}`;
  return `${start} – ${end}`;
}

export function sessionEndIso(record) {
  if (record && record.teslaEndAt) return record.teslaEndAt;
  const start = record && (record.teslaStartAt || record.startAt);
  if (!start || !record.durationSec) return null;
  return new Date(Date.parse(start) + Number(record.durationSec) * 1000).toISOString();
}

export function normalizeCars(list) {
  return Array.isArray(list) ? list.map(normalizeCar).filter(Boolean) : [];
}

const CAR_ICON_PATHS = Object.freeze({
  model3: 'assets/cars/model3.jpg',
  ix3: 'assets/cars/ix3.jpg',
  vigo: 'assets/cars/vigo.jpg',
});

const CAR_DISPLAY_NAMES = Object.freeze({
  model3: 'Model3',
  ix3: 'iX3',
  vigo: 'Vigo',
});

export function carIconPath(carId) {
  const key = String(carId || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(CAR_ICON_PATHS, key) ? CAR_ICON_PATHS[key] : '';
}

export function carDisplayName(carId) {
  const key = String(carId || '').toLowerCase();
  return CAR_DISPLAY_NAMES[key] || String(carId || '');
}

export function normalizeSnapshotCoverage(value) {
  if (!value || typeof value !== 'object') return null;
  const from = typeof value.from === 'string' && !Number.isNaN(Date.parse(value.from)) ? value.from : '';
  const to = typeof value.to === 'string' && !Number.isNaN(Date.parse(value.to)) ? value.to : '';
  const windowMinutes = Number(value.windowMinutes);
  return {
    from,
    to,
    windowMinutes: Number.isFinite(windowMinutes) && windowMinutes > 0 ? windowMinutes : 10,
  };
}

export function withinSnapshotCoverage(record, coverage) {
  if (coverage === undefined) return true;
  if (!coverage || !coverage.from || !coverage.to) return false;
  const at = Date.parse(record && (record.teslaStartAt || record.startAt));
  const from = Date.parse(coverage.from);
  const to = Date.parse(coverage.to);
  if (!Number.isFinite(at) || !Number.isFinite(from) || !Number.isFinite(to)) return false;
  const windowMs = (Number(coverage.windowMinutes) || 10) * 60000;
  return at >= from - windowMs && at <= to + windowMs;
}

export function parseServerRecords(payload) {
  if (!payload || payload.ok !== true || !Array.isArray(payload.records)) {
    throw new Error('Invalid API response');
  }
  return normalizeRecords(payload.records);
}

export function parseFamilyPayload(payload) {
  if (!payload || payload.ok !== true || !Array.isArray(payload.records)) {
    throw new Error('Invalid API response');
  }
  const car = normalizeCar(payload.car);
  if (!car) throw new Error('Invalid car payload');
  return {
    car,
    cars: normalizeCars(payload.cars),
    coverage: normalizeSnapshotCoverage(payload.snapshotCoverage),
    records: normalizeRecords(payload.records),
    unassigned: normalizeRecords(payload.unassigned),
    rates: normalizeRates(payload.rates),
    bills: Array.isArray(payload.bills) ? payload.bills : [],
  };
}

export function parseOwnerPayload(payload) {
  if (!payload || payload.ok !== true || !Array.isArray(payload.records)) {
    throw new Error('Invalid API response');
  }
  return {
    cars: normalizeCars(payload.cars),
    coverage: normalizeSnapshotCoverage(payload.snapshotCoverage),
    records: normalizeRecords(payload.records),
    rates: normalizeRates(payload.rates),
    bills: Array.isArray(payload.bills) ? payload.bills : [],
    sheetUrl: typeof payload.sheetUrl === 'string' ? payload.sheetUrl.trim() : '',
  };
}

function sortNewestFirst(records) {
  return [...records].sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt));
}

export function mergeRecords(serverRecords, pending) {
  const byId = new Map();
  for (const record of normalizeRecords(serverRecords)) byId.set(record.id, record);
  for (const record of normalizeRecords(pending)) byId.set(record.id, record);
  return sortNewestFirst([...byId.values()]);
}

export function groupPendingByMonthDay(records, now = Date.now()) {
  const cutoff = now - 24 * 60 * 60 * 1000;
  const sorted = normalizeRecords(records).sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt));
  const recent = [];
  const days = new Map();
  for (const record of sorted) {
    const at = Date.parse(record.startAt);
    if (Number.isFinite(at) && at >= cutoff) {
      recent.push(record);
      continue;
    }
    const day = formatHkDate(record.startAt);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(record);
  }
  const months = new Map();
  for (const [day, rows] of days.entries()) {
    const month = day.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push({ day, records: rows });
  }
  return {
    recent,
    months: [...months.entries()].map(([month, groupedDays]) => ({ month, days: groupedDays })),
  };
}

export function monthsWithRecords(records) {
  return [...new Set(normalizeRecords(records).map((record) => monthKey(record.startAt)))]
    .sort()
    .reverse();
}

export function defaultMonth(records, now = new Date()) {
  const months = monthsWithRecords(records);
  const current = monthKey(now.toISOString());
  if (months.includes(current)) return current;
  return months[0] || current;
}

export function defaultPeriodValue({
  billOptions = [],
  monthOptions = [],
  monthTouched = false,
  selectedMonth = '',
} = {}) {
  const all = [...billOptions, ...monthOptions];
  if (monthTouched && all.includes(selectedMonth)) return selectedMonth;
  return monthOptions[0] || billOptions[0] || '';
}

export function periodOptionValues({ billOptions = [], monthOptions = [] } = {}) {
  const [latestMonth, ...olderMonths] = monthOptions;
  return [
    ...(latestMonth ? [latestMonth] : []),
    ...billOptions,
    ...olderMonths,
  ];
}

export function filterByMonth(records, month) {
  const normalized = normalizeRecords(records);
  if (month === 'all') return normalized;
  return normalized.filter((record) => monthKey(record.startAt) === month);
}

export function recentRecords(records, days, now = Date.now()) {
  const cutoff = Number(now) - Number(days) * 86400000;
  return (records || []).filter((record) => {
    const at = Date.parse(record && record.startAt);
    return !Number.isNaN(at) && at >= cutoff;
  });
}

export function billPeriodValue(bill) {
  return `bill:${bill.periodStart}:${bill.periodEnd}`;
}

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

export function filterByPeriod(records, value, bills = []) {
  const normalized = normalizeRecords(records);
  if (value === 'all') return normalized;
  if (String(value || '').startsWith('bill:')) {
    const bill = (bills || []).find((row) => billPeriodValue(row) === value);
    if (!bill) return [];
    const startMs = Date.parse(`${bill.periodStart}T00:00:00+08:00`);
    const cutoffMs = Date.parse(bill.cutoff);
    const endMs = Number.isFinite(cutoffMs)
      ? cutoffMs
      : Date.parse(`${bill.periodEnd}T00:00:00+08:00`) + 24 * 60 * 60 * 1000;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return [];
    return normalized.filter((record) => {
      const at = Date.parse(record.startAt);
      return Number.isFinite(at) && at >= startMs && at < endMs;
    });
  }
  return normalized.filter((record) => monthKey(record.startAt) === value);
}

export function csvEscape(value) {
  let s = String(value);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

export function selectRate(month, rates) {
  const rows = normalizeRates(rates).slice().sort((a, b) => a.month.localeCompare(b.month));
  const exact = rows.find((row) => row.month === month);
  if (exact) return { rate: exact, fallback: false };
  const earlier = rows.filter((row) => row.month < month).at(-1);
  return earlier ? { rate: earlier, fallback: true } : { rate: null, fallback: false };
}

export function computeCost(record, rate) {
  if (!record || !rate || record.peakKWh === null || record.offPeakKWh === null) return null;
  const rebate = Number(rate.rebate) || 0;
  const offPeakRate = Number(rate.basicOffPeak) + Number(rate.fuelAdjustment) - rebate;
  const peakRate = Number(rate.basicPeak) + Number(rate.fuelAdjustment) - rebate;
  if (![offPeakRate, peakRate].every(Number.isFinite)) return null;
  return (record.offPeakKWh * offPeakRate + record.peakKWh * peakRate) / 100;
}

export function summarizeRecords(records, rates, month = 'all') {
  const filtered = filterByMonth(records, month);
  let kWh = 0;
  let peakKWh = 0;
  let offPeakKWh = 0;
  let cost = 0;
  let matched = 0;
  let pending = 0;
  let missingRate = 0;
  let fallback = false;

  for (const record of filtered) {
    if (record.kWh === null) {
      pending += 1;
      continue;
    }
    matched += 1;
    kWh += record.kWh;
    peakKWh += record.peakKWh || 0;
    offPeakKWh += record.offPeakKWh || 0;
    const picked = selectRate(monthKey(record.teslaStartAt || record.startAt), rates);
    if (!picked.rate) {
      missingRate += 1;
      continue;
    }
    fallback = fallback || picked.fallback;
    const value = computeCost(record, picked.rate);
    if (value === null) {
      missingRate += 1;
      continue;
    }
    cost += value;
  }

  return {
    count: filtered.length,
    matched,
    pending,
    kWh,
    peakKWh,
    offPeakKWh,
    cost: matched > 0 && missingRate === 0 ? cost : null,
    missingRate,
    fallback,
  };
}

export function toCsv(records, { carNames = {}, rates = [] } = {}) {
  const rows = normalizeRecords(records)
    .slice()
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  const lines = ['日期,時間,車,kWh,非高峰 kWh,高峰 kWh,估算電費 (HKD),來源'];
  for (const record of rows) {
    const picked = selectRate(monthKey(record.teslaStartAt || record.startAt), rates);
    const cost = picked.rate ? computeCost(record, picked.rate) : null;
    const cells = [
      formatHkDate(record.startAt),
      formatHkTime(record.startAt),
      carNames[record.car] || record.car || '',
      record.kWh === null ? '' : record.kWh.toFixed(2),
      record.offPeakKWh === null ? '' : record.offPeakKWh.toFixed(2),
      record.peakKWh === null ? '' : record.peakKWh.toFixed(2),
      cost === null ? '' : cost.toFixed(2),
      record.source,
    ];
    lines.push(cells.map(csvEscape).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function readStored(storage, key) {
  if (!storage) return { value: null, corrupt: false };
  let raw = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return { value: null, corrupt: false };
  }
  if (raw === null || raw === '') return { value: null, corrupt: false };
  try {
    return { value: JSON.parse(raw), corrupt: false };
  } catch {
    return { value: null, corrupt: true };
  }
}

export function writeStored(storage, key, value) {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
