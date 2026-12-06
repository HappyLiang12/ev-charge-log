import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createOutboxClient } from '../src/outbox-client.mjs';

test('fetchPending signs the canonical outbox payload', async () => {
  const calls = [];
  const client = createOutboxClient({
    apiUrl: 'https://example.test/exec',
    secret: 'secret',
    now: () => '2026-12-05T02:40:00.000Z',
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true, enabled: true, notifications: [] }) };
    },
  });
  await client.fetchPending();
  const expected = crypto.createHmac('sha256', 'secret').update('outbox\n2026-12-05T02:40:00.000Z').digest('hex');
  assert.equal(calls[0].action, 'outbox');
  assert.equal(calls[0].signature, expected);
});

test('ack signs id, status, time, and error', async () => {
  const calls = [];
  const client = createOutboxClient({
    apiUrl: 'https://example.test/exec',
    secret: 'secret',
    now: () => '2026-12-05T02:40:00.000Z',
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ ok: true, notification: { id: 'n-1', status: 'sent' } }) };
    },
  });
  await client.ack({ id: 'n-1', status: 'sent', error: '' });
  const expected = crypto.createHmac('sha256', 'secret').update('ackNotification\nn-1\nsent\n2026-12-05T02:40:00.000Z\n').digest('hex');
  assert.equal(calls[0].signature, expected);
});
