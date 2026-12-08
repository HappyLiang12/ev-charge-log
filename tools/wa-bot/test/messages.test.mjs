import test from 'node:test';
import assert from 'node:assert/strict';
import { formatStart, formatEnd, formatBill, formatChargeStopped } from '../src/messages.mjs';

test('formatStart uses ASCII punctuation and HKT 24-hour time', () => {
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z' }), '🚗 Vigo 開始充電 (10:31)');
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T14:31:39.555Z' }), '🚗 Vigo 開始充電 (22:31)');
});

test('formatChargeStopped uses neutral stopped wording', () => {
  assert.equal(
    formatChargeStopped({ carName: 'iX3' }),
    '⚡ iX3 充電已停止\n仍插住槍 · 結算中，最終 kWh / 費用稍後補上',
  );
});

test('formatEnd uses the settlement copy with one decimal kWh, two decimal cost, and HKT time', () => {
  assert.equal(
    formatEnd({ carName: 'Vigo', endAt: '2026-12-05T07:59:00.000Z', kWh: 25.288, cost: 35.875 }),
    '✅ Vigo 結算完成（15:59 完成）\n25.3 kWh — HK$35.88',
  );
  assert.equal(
    formatEnd({ carName: 'Vigo', kWh: 25.288, cost: 35.875 }),
    '✅ Vigo 結算完成\n25.3 kWh — HK$35.88',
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
