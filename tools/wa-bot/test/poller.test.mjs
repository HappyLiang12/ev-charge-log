import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller } from '../src/poller.mjs';

test('poller sends a pending event and acks it', async () => {
  const events = [{ id: 'n-1', type: 'start', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending' }];
  const acks = [];
  const sent = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: events }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us', formatStart: () => 'start', formatEnd: () => 'end' });
  await poller.pollOnce();
  assert.deepEqual(sent, [{ jid: '120363000000000000@g.us', text: 'start' }]);
  assert.deepEqual(acks, [{ id: 'n-1', status: 'sent', error: '' }]);
});

test('poller does nothing when waBot is disabled', async () => {
  const sent = [];
  const client = { fetchPending: async () => ({ enabled: false, notifications: [] }), ack: async () => {} };
  const sock = { sendMessage: async () => { sent.push('bad'); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us' });
  await poller.pollOnce();
  assert.deepEqual(sent, []);
});

test('poller backs off after a failed send', async () => {
  let clock = 0;
  let attempts = 0;
  const acks = [];
  const event = { id: 'n-1', type: 'start', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending', attempts: 0 };
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async () => { attempts += 1; throw new Error('network'); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us', now: () => clock, formatStart: () => 'start' });
  await poller.pollOnce();
  assert.equal(attempts, 1);
  await poller.pollOnce();
  assert.equal(attempts, 1);
  clock += 31000;
  await poller.pollOnce();
  assert.equal(attempts, 2);
  assert.deepEqual(acks, [
    { id: 'n-1', status: 'failed', error: 'network' },
    { id: 'n-1', status: 'failed', error: 'network' },
  ]);
});
