import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RATES_KEY,
  storageKeys,
  formatHkDate,
  formatHkTime,
  formatHkTime12,
  formatHkRange,
  sessionEndIso,
  formatHkWeekday,
  monthKey,
  isValidRecord,
  normalizeRecord,
  normalizeRecords,
  normalizeRates,
  sourceUrls,
  familyPageUrl,
  parseChargerStatus,
  costForKwh,
  costForKwhWindow,
  normalizeCars,
  normalizeSnapshotCoverage,
  withinSnapshotCoverage,
  parseServerRecords,
  parseFamilyPayload,
  parseOwnerPayload,
  mergeRecords,
  groupPendingByMonthDay,
  monthsWithRecords,
  defaultMonth,
  defaultPeriodValue,
  periodOptionValues,
  carIconPath,
  carDisplayName,
  filterByMonth,
  recentRecords,
  billPeriodValue,
  formatBillPeriodLabel,
  filterByPeriod,
  selectRate,
  computeCost,
  summarizeRecords,
  csvEscape,
  toCsv,
  readStored,
  writeStored,
} from '../logic.js';

const iso = (value) => new Date(value).toISOString();
const base = '2026-11-14T05:00:00.000Z'; // 13:00 in Hong Kong
const rate = {
  month: '2026-11',
  basicOffPeak: 94.5,
  basicPeak: 137.5,
  fuelAdjustment: 47.4,
  rebate: 0,
  peakStart: '16:00',
  peakEnd: '23:00',
  sourceUrl: 'https://www.clp.com.hk/',
  fetchedAt: '2026-11-14T00:00:00.000Z',
  manualOverride: false,
};
const record = (overrides = {}) => ({
  id: 'rec-1',
  car: 'model3',
  startAt: base,
  date: '2026-11-14',
  time: '13:00',
  kWh: 20,
  durationSec: 7200,
  teslaStartAt: base,
  teslaEndAt: '2026-11-14T07:00:00.000Z',
  peakKWh: 10,
  offPeakKWh: 10,
  teslaKey: 'din:1786968749',
  source: 'tesla+manual',
  evidenceUrl: '',
  suggestedCar: '',
  suggestionConfidence: null,
  suggestionPlate: '',
  suggestionStatus: '',
  identifiedAt: null,
  suggestionEngine: '',
  suggestionSnapshotId: '',
  archivedAt: null,
  ...overrides,
});

test('parseChargerStatus and costForKwh build the live charging estimate', () => {
  const status = parseChargerStatus({
    ok: true,
    charging: false,
    powerW: 7200,
    energyWh: null,
    available: true,
    state: '1',
  });
  assert.equal(status.charging, true);
  assert.equal(status.powerW, 7200);
  assert.equal(status.energyWh, null);
  assert.equal(costForKwh(10, [rate], '2026-11-14T13:00:00.000Z'), 18.49);
  assert.equal(costForKwh(10, [rate], '2026-11-14T04:00:00.000Z'), 14.19);
});

test('costForKwhWindow splits a live estimate at the peak boundaries', () => {
  // 06:00Z = 14:00 HKT, 10:00Z = 18:00 HKT; the 16:00 boundary splits it evenly.
  assert.equal(costForKwhWindow(10, '2026-11-14T06:00:00.000Z', '2026-11-14T10:00:00.000Z', [rate]), 16.34);
  // 23:00 HKT (15:00Z) ends peak: 10 kWh over 22:00-00:00 is half peak, half off-peak.
  assert.equal(costForKwhWindow(10, '2026-11-14T14:00:00.000Z', '2026-11-14T16:00:00.000Z', [rate]), 16.34);
  assert.equal(costForKwhWindow(10, '2026-11-14T04:00:00.000Z', '2026-11-14T06:00:00.000Z', [rate]), 14.19);
  assert.equal(costForKwhWindow(0, '2026-11-14T04:00:00.000Z', '2026-11-14T06:00:00.000Z', [rate]), 0);
  assert.equal(costForKwhWindow(10, '2026-11-14T04:00:00.000Z', '2026-11-14T06:00:00.000Z', []), null);
});

test('formatHkTime12 and formatHkRange use Hong Kong time with AM/PM', () => {
  assert.equal(formatHkTime12('2026-11-14T13:05:00.000Z'), '9:05 PM');
  assert.equal(formatHkTime12('2026-11-14T04:05:00.000Z'), '12:05 PM');
  assert.equal(formatHkTime12('2026-11-13T16:05:00.000Z'), '12:05 AM');
  assert.equal(
    formatHkRange('2026-11-14T13:10:33.000Z', '2026-11-14T18:20:18.000Z'),
    '2026-11-14 9:10 PM – 2026-11-15 2:20 AM',
  );
  assert.equal(
    sessionEndIso({ teslaStartAt: '2026-11-14T13:10:33.000Z', durationSec: 3600 }),
    '2026-11-14T14:10:33.000Z',
  );
});

test('Hong Kong formatting and month keys ignore the device timezone', () => {
  assert.equal(formatHkDate('2026-11-14T13:05:00.000Z'), '2026-11-14');
  assert.equal(formatHkTime('2026-11-14T13:05:00.000Z'), '21:05');
  assert.equal(formatHkWeekday('2026-11-14T13:05:00.000Z'), '週六');
  assert.equal(formatHkDate('2026-11-14T16:30:00.000Z'), '2026-11-15');
  assert.equal(formatHkTime('2026-11-14T16:30:00.000Z'), '00:30');
  assert.equal(formatHkWeekday('2026-11-14T16:30:00.000Z'), '週日');
  assert.equal(monthKey('2026-11-14T16:30:00.000Z'), '2026-11');
});

test('storageKeys are per car and the rates key is shared', () => {
  assert.deepEqual(storageKeys('model3'), {
    cache: 'ev-charge-log.cache.v2.model3',
  });
  assert.equal(RATES_KEY, 'ev-charge-log.rates.v1');
});

test('normalizeRecord preserves the full billing record and marks old rows legacy', () => {
  const normalized = normalizeRecord(record());
  assert.deepEqual(normalized, record());

  const old = normalizeRecord({ id: 'old-1', startAt: base });
  assert.equal(old.car, '');
  assert.equal(old.source, 'legacy');
  assert.equal(old.date, '2026-11-14');
  assert.equal(old.time, '13:00');
  assert.equal(old.kWh, null);
  assert.equal(old.teslaKey, null);

  assert.equal(normalizeRecord({ ...record(), car: 'Bad Car' }), null);
  assert.equal(normalizeRecord({ id: 'bad id', startAt: base }), null);
  assert.equal(normalizeRecord({ id: 'x', startAt: 'nope' }), null);
});

test('normalizeRecords drops malformed entries', () => {
  assert.deepEqual(normalizeRecords([record(), { id: 'bad id', startAt: base }, null]), [record()]);
});

test('normalizeRates and normalizeCars validate server rows', () => {
  assert.deepEqual(normalizeRates([{ ...rate, manualOverride: 'TRUE' }]), [{ ...rate, manualOverride: true }]);
  assert.deepEqual(normalizeRates([{ ...rate, basicPeak: null }]), []);
  assert.deepEqual(normalizeCars([{ id: 'model3', name: 'Model 3', active: 'FALSE' }]), [
    { id: 'model3', name: 'Model 3', active: false, peakFactor: 1 },
  ]);
  assert.deepEqual(normalizeCars([{ id: 'model3', name: 'Model 3', active: true, peakFactor: '0.25' }]), [
    { id: 'model3', name: 'Model 3', active: true, peakFactor: 0.25 },
  ]);
  const fallback = normalizeRates([{ ...rate, peakStart: 'bad', peakEnd: '25:00' }]);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].peakStart, '16:00');
  assert.equal(fallback[0].peakEnd, '23:00');
});

test('parse payloads validate the family and owner envelopes', () => {
  const unassigned = record({ id: 'u1', car: 'unassigned', source: 'tesla' });
  const family = parseFamilyPayload({
    ok: true,
    car: { id: 'model3', name: 'Model 3', active: true },
    records: [record()],
    unassigned: [unassigned],
    rates: [rate],
  });
  assert.equal(family.car.name, 'Model 3');
  assert.deepEqual(family.records, [record()]);
  assert.deepEqual(family.unassigned, [unassigned]);
  assert.deepEqual(family.rates, [rate]);
  assert.deepEqual(parseFamilyPayload({
    ok: true,
    car: { id: 'model3', name: 'Model 3', active: true },
    records: [],
  }).unassigned, []);

  const owner = parseOwnerPayload({
    ok: true,
    cars: [{ id: 'model3', name: 'Model 3', active: true }],
    records: [record()],
    rates: [rate],
    sheetUrl: 'https://docs.google.com/spreadsheets/d/abc/edit',
  });
  assert.equal(owner.cars.length, 1);
  assert.equal(owner.sheetUrl, 'https://docs.google.com/spreadsheets/d/abc/edit');
  assert.deepEqual(owner.records, [record()]);
  assert.throws(() => parseServerRecords({ ok: false }), /Invalid API response/);
  assert.throws(() => parseFamilyPayload({ ok: true, car: null, records: [] }), /Invalid car payload/);
});

test('sourceUrls splits valid URLs and drops duplicates', () => {
  assert.deepEqual(sourceUrls('https://a.example/x, https://b.example/y ,not-a-url,https://a.example/x'), [
    'https://a.example/x',
    'https://b.example/y',
  ]);
  assert.deepEqual(sourceUrls(''), []);
});

test('familyPageUrl builds a plain car URL', () => {
  assert.equal(
    familyPageUrl('https://example.test/ev-charge-log/?owner=1', 'model3'),
    'https://example.test/ev-charge-log/?car=model3',
  );
});

test('groupPendingByMonthDay keeps 24 hours open and nests older days under months', () => {
  const now = Date.parse('2026-11-15T10:00:00.000Z');
  const grouped = groupPendingByMonthDay([
    record({ id: 'old-a', startAt: '2026-11-13T09:00:00.000Z' }),
    record({ id: 'recent', startAt: '2026-11-15T09:00:00.000Z' }),
    record({ id: 'old-b', startAt: '2026-11-12T09:00:00.000Z' }),
    record({ id: 'old-c', startAt: '2026-11-13T08:00:00.000Z' }),
    record({ id: 'old-d', startAt: '2026-10-31T09:00:00.000Z' }),
  ], now);
  assert.deepEqual(grouped.recent.map((row) => row.id), ['recent']);
  assert.deepEqual(grouped.months.map((month) => month.month), ['2026-11', '2026-10']);
  assert.deepEqual(grouped.months[0].days.map((day) => day.day), ['2026-11-13', '2026-11-12']);
  assert.deepEqual(grouped.months[0].days[0].records.map((row) => row.id), ['old-a', 'old-c']);
  assert.deepEqual(grouped.months[1].days[0].records.map((row) => row.id), ['old-d']);
});

test('merge, month filtering, and default month use startAt', () => {
  const older = record({ id: 'a', startAt: '2026-10-31T16:00:00.000Z' }); // 2026-11-01 00:00 HK
  const newer = record({ id: 'b', startAt: '2026-11-02T00:00:00.000Z' });
  const merged = mergeRecords([older], [newer, older]);
  assert.deepEqual(merged.map((r) => r.id), ['b', 'a']);
  assert.deepEqual(monthsWithRecords([older, newer]), ['2026-11']);
  assert.equal(filterByMonth([older, newer], '2026-11').length, 2);
  assert.equal(filterByMonth([older, newer], 'all').length, 2);
  assert.equal(defaultMonth([older, newer], new Date('2026-11-14T00:00:00.000Z')), '2026-11');
  assert.equal(defaultMonth([older], new Date('2026-12-14T00:00:00.000Z')), '2026-11');
  assert.equal(defaultMonth([], new Date('2026-12-14T00:00:00.000Z')), '2026-12');
});

test('selectRate prefers the exact month then the latest earlier month', () => {
  const october = { ...rate, month: '2026-10', fuelAdjustment: 46.2 };
  assert.deepEqual(selectRate('2026-11', [october, rate]), { rate, fallback: false });
  assert.deepEqual(selectRate('2026-12', [october, rate]), { rate, fallback: true });
  assert.deepEqual(selectRate('2026-09', [october, rate]), { rate: null, fallback: false });
});

test('computeCost applies peak, off-peak, and rebate', () => {
  assert.equal(computeCost(record(), rate), 32.68);
  assert.equal(computeCost(record(), { ...rate, rebate: 5 }), 31.68);
  assert.equal(computeCost(record({ peakKWh: null }), rate), null);
});

test('summarizeRecords totals kWh, split, cost, and missing-rate state', () => {
  assert.deepEqual(summarizeRecords([record()], [rate], '2026-11'), {
    count: 1,
    matched: 1,
    pending: 0,
    kWh: 20,
    peakKWh: 10,
    offPeakKWh: 10,
    cost: 32.68,
    missingRate: 0,
    fallback: false,
  });
  assert.deepEqual(summarizeRecords([record({ kWh: null })], [rate], '2026-11'), {
    count: 1,
    matched: 0,
    pending: 1,
    kWh: 0,
    peakKWh: 0,
    offPeakKWh: 0,
    cost: null,
    missingRate: 0,
    fallback: false,
  });
  assert.equal(summarizeRecords([record()], [], '2026-11').cost, null);
  assert.equal(summarizeRecords([record()], [], '2026-11').missingRate, 1);
});

const billFixture = {
  periodStart: '2026-10-03',
  periodEnd: '2026-11-04',
  cutoff: '2026-11-04T14:59:00.000Z',
};

test('billPeriodValue and filterByPeriod select by month, all, and bill cutoff', () => {
  const rows = [
    record({ id: 'before', startAt: '2026-10-02T15:59:00.000Z' }),
    record({ id: 'start', startAt: '2026-10-02T16:00:00.000Z' }),
    record({ id: 'inside', startAt: '2026-11-04T14:58:00.000Z' }),
    record({ id: 'cutoff', startAt: '2026-11-04T14:59:00.000Z' }),
  ];
  assert.equal(billPeriodValue(billFixture), 'bill:2026-10-03:2026-11-04');
  assert.deepEqual(filterByPeriod(rows, '2026-10', [billFixture]).map((row) => row.id), ['before', 'start']);
  assert.deepEqual(
    filterByPeriod(rows, 'all', [billFixture]).map((row) => row.id).sort(),
    ['before', 'cutoff', 'inside', 'start'],
  );
  assert.deepEqual(
    filterByPeriod(rows, billPeriodValue(billFixture), [billFixture]).map((row) => row.id),
    ['start', 'inside'],
  );
  assert.deepEqual(filterByPeriod(rows, 'bill:2026-01-01:2026-01-02', [billFixture]), []);
});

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

test('parseFamilyPayload keeps published bill shares', () => {
  const bill = {
    ...billFixture,
    units: 886,
    total: 1280,
    loggedKWh: 856,
    myKWh: 684.675,
    myShare: 0.8,
    myAmount: 1023.87,
    publishedAt: '2026-11-19T15:40:00.000Z',
  };
  const parsed = parseFamilyPayload({
    ok: true,
    car: { id: 'ix3', name: 'iX3', active: true },
    records: [],
    unassigned: [],
    rates: [rate],
    bills: [bill],
  });
  assert.deepEqual(parsed.bills, [bill]);
  assert.deepEqual(parseFamilyPayload({
    ok: true,
    car: { id: 'ix3', name: 'iX3', active: true },
    records: [],
    unassigned: [],
    rates: [],
  }).bills, []);
});

test('toCsv emits the billing header, Hong Kong time, split, cost, and source', () => {
  const csv = toCsv([record()], { carNames: { model3: 'Model 3' }, rates: [rate] });
  assert.equal(
    csv,
    '\uFEFF日期,時間,車,kWh,非高峰 kWh,高峰 kWh,估算電費 (HKD),來源\r\n'
    + '2026-11-14,13:00,Model 3,20.00,10.00,10.00,32.68,tesla+manual\r\n',
  );
});

test('csvEscape quotes commas, quotes, and newlines and neutralizes formulas', () => {
  assert.equal(csvEscape('plain'), 'plain');
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('a"b'), '"a""b"');
  assert.equal(csvEscape('a\nb'), '"a\nb"');
  assert.equal(csvEscape('=1+1'), "'=1+1");
  assert.equal(csvEscape('+1'), "'+1");
  assert.equal(csvEscape('-1'), "'-1");
  assert.equal(csvEscape('@cmd'), "'@cmd");
});

test('readStored and writeStored handle storage failures and corruption', () => {
  const map = new Map();
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  assert.deepEqual(readStored(storage, 'missing'), { value: null, corrupt: false });
  storage.setItem('bad', '{oops');
  assert.deepEqual(readStored(storage, 'bad'), { value: null, corrupt: true });
  assert.equal(writeStored(storage, 'good', [1, 2]), true);
  assert.deepEqual(readStored(storage, 'good'), { value: [1, 2], corrupt: false });
  assert.equal(writeStored({ setItem() { throw new Error('quota'); } }, 'x', 1), false);
  assert.equal(writeStored(null, 'x', 1), false);
});

test('isValidRecord accepts the new record shape and old records', () => {
  assert.equal(isValidRecord(record()), true);
  assert.equal(isValidRecord({ id: 'old', startAt: base }), true);
  assert.equal(isValidRecord({ id: 'bad id', startAt: base }), false);
});

test('normalizeRecord keeps evidence and suggestion fields', () => {
  const record = normalizeRecord({
    id: 'rec-1', car: 'unassigned', startAt: '2026-11-15T04:00:00.000Z',
    evidenceUrl: 'https://drive.google.com/file/d/file-1/view',
    suggestedCar: 'model3', suggestionConfidence: 0.99,
    suggestionPlate: 'AB1234', suggestionStatus: 'matched',
    identifiedAt: '2026-11-15T04:01:00.000Z',
    suggestionEngine: 'vlm', suggestionSnapshotId: 'snap-1',
  });
  assert.equal(record.evidenceUrl, 'https://drive.google.com/file/d/file-1/view');
  assert.equal(record.suggestedCar, 'model3');
  assert.equal(record.suggestionConfidence, 0.99);
  assert.equal(record.suggestionPlate, 'AB1234');
  assert.equal(record.suggestionStatus, 'matched');
  assert.equal(record.identifiedAt, '2026-11-15T04:01:00.000Z');
  assert.equal(record.suggestionEngine, 'vlm');
  assert.equal(record.suggestionSnapshotId, 'snap-1');
});

test('recentRecords keeps only records inside the day window', () => {
  const now = Date.parse('2026-11-22T00:00:00.000Z');
  const records = [
    { id: 'old', startAt: '2026-10-01T00:00:00.000Z' },
    { id: 'edge', startAt: '2026-10-23T00:00:00.000Z' },
    { id: 'new', startAt: '2026-11-20T00:00:00.000Z' },
    { id: 'bad', startAt: '' },
  ];
  assert.deepEqual(recentRecords(records, 30, now).map((record) => record.id), ['edge', 'new']);
});


test('snapshot coverage gates record photo requests', () => {
  const coverage = normalizeSnapshotCoverage({
    from: '2026-11-22T04:00:00.000Z',
    to: '2026-11-22T05:00:00.000Z',
    windowMinutes: 10,
  });
  assert.deepEqual(coverage, {
    from: '2026-11-22T04:00:00.000Z',
    to: '2026-11-22T05:00:00.000Z',
    windowMinutes: 10,
  });
  assert.equal(withinSnapshotCoverage({ startAt: '2026-11-22T04:08:00.000Z' }, coverage), true);
  assert.equal(withinSnapshotCoverage({ startAt: '2026-11-22T03:40:00.000Z' }, coverage), false);
  assert.equal(withinSnapshotCoverage({ startAt: '2026-11-22T04:08:00.000Z' }, null), false);
  assert.equal(withinSnapshotCoverage({ startAt: '2026-11-22T04:08:00.000Z' }, undefined), true);
  const parsed = parseFamilyPayload({
    ok: true,
    car: { id: 'model3', name: 'Model 3', active: true },
    records: [],
    snapshotCoverage: coverage,
  });
  assert.deepEqual(parsed.coverage, coverage);
});

test('period default prefers the latest month over a bill, unless the user chose', () => {
  assert.equal(
    defaultPeriodValue({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11'],
    }),
    '2026-12',
  );
  assert.equal(
    defaultPeriodValue({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11'],
      monthTouched: true,
      selectedMonth: 'bill:2026-10-03:2026-11-04',
    }),
    'bill:2026-10-03:2026-11-04',
  );
  assert.equal(
    defaultPeriodValue({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11'],
      monthTouched: true,
      selectedMonth: 'missing',
    }),
    '2026-12',
  );
});

test('periodOptionValues keeps the latest month first and bill periods immediately after it', () => {
  assert.deepEqual(
    periodOptionValues({
      billOptions: ['bill:2026-10-03:2026-11-04'],
      monthOptions: ['2026-12', '2026-11', '2026-10'],
    }),
    ['2026-12', 'bill:2026-10-03:2026-11-04', '2026-11', '2026-10'],
  );
  assert.deepEqual(periodOptionValues({ monthOptions: ['2026-12'] }), ['2026-12']);
  assert.deepEqual(periodOptionValues({ billOptions: ['bill:2026-10-03:2026-11-04'] }), ['bill:2026-10-03:2026-11-04']);
});

test('carIconPath maps the three family cars and leaves unknown cars unstyled', () => {
  assert.equal(carIconPath('model3'), 'assets/cars/model3.jpg');
  assert.equal(carIconPath('ix3'), 'assets/cars/ix3.jpg');
  assert.equal(carIconPath('vigo'), 'assets/cars/vigo.jpg');
  assert.equal(carIconPath('MODEL3'), 'assets/cars/model3.jpg');
  assert.equal(carIconPath('leaf'), '');
  assert.equal(carIconPath('unassigned'), '');
  assert.equal(carIconPath(null), '');
});

test('carDisplayName gives Vigo its display capitalization', () => {
  assert.equal(carDisplayName('vigo'), 'Vigo');
  assert.equal(carDisplayName('VIGO'), 'Vigo');
  assert.equal(carDisplayName('model3'), 'Model3');
  assert.equal(carDisplayName('ix3'), 'iX3');
  assert.equal(carDisplayName('leaf'), 'leaf');
});
