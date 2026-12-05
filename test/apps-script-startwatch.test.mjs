import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppsScriptEnv } from './fake-apps-script.mjs';

const plain = (value) => JSON.parse(JSON.stringify(value));

function hkRecord(hour, id) {
  return {
    id: id || `r-${hour}`,
    car: 'model3',
    startAt: `2026-12-01T${String((hour + 16) % 24).padStart(2, '0')}:00:00.000Z`,
    source: 'tesla',
  };
}

test('startWatchPlan_ finds high-probability HKT hours and caps at six', () => {
  const records = [];
  for (let i = 0; i < 10; i += 1) records.push(hkRecord(21, `h21-${i}`));
  for (let i = 0; i < 8; i += 1) records.push(hkRecord(9, `h9-${i}`));
  for (let i = 0; i < 2; i += 1) records.push(hkRecord(13, `h13-${i}`));
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  assert.deepEqual(plan.highHours, [21, 9]);
  assert.equal(plan.highMinutes, 1);
  assert.equal(plan.lowMinutes, 15);
});

test('startWatchPlan_ uses the default plan for a small sample', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', [hkRecord(9)], Date.parse('2026-12-05T02:00:00.000Z')));
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

test('startWatchPlan_ caps the derived high hours at six', () => {
  const records = [];
  for (let hour = 0; hour < 7; hour += 1) {
    for (let i = 0; i < 10; i += 1) records.push(hkRecord(hour, `h${hour}-${i}`));
  }
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  // 70 starts -> threshold max(3, 70/24*1.5) = 4.375, so all seven hours qualify.
  assert.equal(plan.sampleStarts, 70);
  assert.deepEqual(plan.highHours, [0, 1, 2, 3, 4, 5]);
});

test('startWatchPlan_ ignores starts older than the 90-day cutoff', () => {
  const now = Date.parse('2026-12-05T02:00:00.000Z');
  const cutoff = now - 90 * 86400000;
  const records = [];
  for (let i = 0; i < 30; i += 1) {
    records.push({ id: `old-${i}`, car: 'model3', startAt: '2026-09-05T13:00:00.000Z', source: 'tesla' });
  }
  records.push({ id: 'just-outside', car: 'model3', startAt: new Date(cutoff - 1).toISOString(), source: 'tesla' });
  records.push({ id: 'on-cutoff', car: 'model3', startAt: new Date(cutoff).toISOString(), source: 'tesla' });
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', records, now));
  // Only the record exactly on the cutoff counts; without the cutoff this would be 32 samples.
  assert.equal(plan.sampleStarts, 1);
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

test('startWatchPlan_ excludes legacy-sourced starts', () => {
  const records = [];
  for (let i = 0; i < 30; i += 1) {
    records.push({ ...hkRecord(21, `legacy-${i}`), source: 'legacy' });
  }
  records.push(hkRecord(9, 'tesla-1'));
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = plain(env.call('startWatchPlan_', records, Date.parse('2026-12-05T02:00:00.000Z')));
  // Without the legacy filter this would be 31 samples with hour 21 as the only high hour.
  assert.equal(plan.sampleStarts, 1);
  assert.deepEqual(plan.highHours, [9, 21, 22, 23]);
});

const tickTriggers = (env) => env.context.ScriptApp.getProjectTriggers()
  .filter((trigger) => trigger.getHandlerFunction() === 'startWatchTick');

test('installStartWatch creates exactly one one-minute trigger and writes the plan', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  assert.deepEqual(plain(env.call('installStartWatch')), { ok: true, minutes: 1, replaced: 0 });
  const triggers = env.context.ScriptApp.getProjectTriggers();
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].getHandlerFunction(), 'startWatchTick');
  assert.equal(triggers[0].minutes, 1); // fake exposes everyMinutes() on the trigger
  const stored = JSON.parse(env.props.START_WATCH_PLAN);
  assert.equal(stored.version, 1);
  assert.deepEqual(stored.highHours, [9, 21, 22, 23]);
  assert.equal(stored.highMinutes, 1);
  assert.equal(stored.lowMinutes, 15);
  assert.equal(stored.sampleStarts, 0);
  assert.equal(typeof stored.updatedAt, 'string');
});

test('installStartWatch replaces an existing startWatchTick trigger instead of adding one', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  env.call('installStartWatch');
  const first = tickTriggers(env)[0];
  assert.deepEqual(plain(env.call('installStartWatch')), { ok: true, minutes: 1, replaced: 1 });
  const triggers = env.context.ScriptApp.getProjectTriggers();
  assert.equal(triggers.length, 1);
  assert.notEqual(tickTriggers(env)[0], first);
});

test('removeStartWatch deletes only startWatchTick triggers', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  env.context.ScriptApp.newTrigger('syncTick').timeBased().everyMinutes(5).create();
  env.call('installStartWatch');
  assert.equal(env.context.ScriptApp.getProjectTriggers().length, 2);
  assert.deepEqual(plain(env.call('removeStartWatch')), { ok: true, removed: 1 });
  const remaining = env.context.ScriptApp.getProjectTriggers();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].getHandlerFunction(), 'syncTick');
  assert.equal(tickTriggers(env).length, 0);
  assert.deepEqual(plain(env.call('removeStartWatch')), { ok: true, removed: 0 });
  assert.equal(env.context.ScriptApp.getProjectTriggers().length, 1);
});

test('startWatchDue_ honors high and low intervals', () => {
  const env = createAppsScriptEnv({ props: { SHEET_ID: 'fake-sheet' } });
  const plan = { highHours: [9], highMinutes: 1, lowMinutes: 15 };
  const nine = Date.parse('2026-12-05T01:00:30.000Z'); // 09:00 HKT
  assert.equal(env.call('startWatchDue_', plan, nine, nine - 60000), true);
  assert.equal(env.call('startWatchDue_', plan, nine, nine - 30000), false);
  assert.equal(env.call('startWatchDue_', plan, nine, nine - 20000), false);
  const eleven = Date.parse('2026-12-05T03:00:30.000Z'); // 11:00 HKT
  assert.equal(env.call('startWatchDue_', plan, eleven, eleven - 14 * 60000), false);
  assert.equal(env.call('startWatchDue_', plan, eleven, eleven - 16 * 60000), true);
});
