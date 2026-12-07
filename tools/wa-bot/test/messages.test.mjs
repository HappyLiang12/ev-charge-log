import test from 'node:test';
import assert from 'node:assert/strict';
import { formatStart, formatEnd } from '../src/messages.mjs';

test('formatStart uses HKT 24-hour time', () => {
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z' }), '🚗 Vigo 開始充電（10:31）');
  assert.equal(formatStart({ carName: 'Vigo', startAt: '2026-12-05T14:31:39.555Z' }), '🚗 Vigo 開始充電（22:31）');
});

test('formatEnd uses one decimal kWh and two decimal cost', () => {
  assert.equal(formatEnd({ carName: 'Vigo', kWh: 25.288, cost: 35.875 }), '✅ Vigo 完成：25.3 kWh，HK$35.88');
});
