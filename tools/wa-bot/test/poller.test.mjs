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

test('poller sends nothing and acks nothing when waBot is disabled', async () => {
  const events = [{ id: 'n-1', type: 'start', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending', attempts: 0 }];
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: false, notifications: events }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async () => { sent.push('bad'); } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us', formatStart: () => 'start' });
  const result = await poller.pollOnce();
  assert.deepEqual(sent, []);
  assert.deepEqual(acks, []);
  assert.deepEqual(result, { sent: 0, unacked: 0, disabled: true });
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

test('poller skips the failed ack when only the sent ack fails', async () => {
  let clock = 0;
  let sends = 0;
  const acks = [];
  const event = { id: 'n-1', type: 'start', carName: 'Vigo', startAt: '2026-12-05T02:31:39.555Z', status: 'pending', attempts: 0 };
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (row) => {
      acks.push(row);
      if (row.status === 'sent') throw new Error('ack timeout');
    },
  };
  const sock = { sendMessage: async () => { sends += 1; } };
  const poller = createPoller({ client, sock, groupJid: '120363000000000000@g.us', now: () => clock, formatStart: () => 'start' });

  const first = await poller.pollOnce();
  assert.equal(sends, 1);
  assert.deepEqual(acks, [{ id: 'n-1', status: 'sent', error: '' }]);
  assert.equal(first.sent, 0);
  assert.equal(first.unacked, 1);

  await poller.pollOnce();
  assert.equal(sends, 1);
  assert.deepEqual(acks, [{ id: 'n-1', status: 'sent', error: '' }]);

  clock += 31000;
  await poller.pollOnce();
  assert.equal(sends, 1);

  clock += 30000;
  await poller.pollOnce();
  assert.equal(sends, 2);
  assert.equal(acks.filter((row) => row.status === 'failed').length, 0);
});

test('poller dispatches bill notifications through the registry', async () => {
  const events = [{
    id: 'n-bill', type: 'bill', status: 'pending',
    payload: { periodStart: '2026-10-03', periodEnd: '2026-11-04', rows: [] },
  }];
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: events }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
  const poller = createPoller({
    client, sock, groupJid: '120363000000000000@g.us',
    formatBill: (notification) => `bill:${notification.id}`,
  });
  await poller.pollOnce();
  assert.deepEqual(sent, [{ jid: '120363000000000000@g.us', text: 'bill:n-bill' }]);
  assert.deepEqual(acks, [{ id: 'n-bill', status: 'sent', error: '' }]);
});

test('poller never sends an unknown notification type as raw text', async () => {
  const event = { id: 'n-x', type: 'mystery', status: 'pending' };
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (row) => { acks.push(row); },
  };
  const sock = { sendMessage: async () => { sent.push('bad'); } };
  const poller = createPoller({
    client, sock, groupJid: '120363000000000000@g.us',
    now: () => 0,
    formatStart: () => 'start',
    formatEnd: () => 'end',
    formatBill: () => 'bill',
  });
  await poller.pollOnce();
  assert.deepEqual(sent, []);
  assert.equal(acks[0].status, 'failed');
  assert.match(acks[0].error, /Unknown notification type: mystery/);
});

test('poller dispatches charge_stopped through the registry', async () => {
  const event = { id: 'n-stopped', type: 'charge_stopped', status: 'pending' };
  const sent = [];
  const acks = [];
  const client = {
    fetchPending: async () => ({ enabled: true, notifications: [event] }),
    ack: async (payload) => { acks.push(payload); },
  };
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
  const poller = createPoller({
    client,
    sock,
    groupJid: '120363000000000000@g.us',
    formatChargeStopped: (notification) => `stopped:${notification.id}`,
  });
  await poller.pollOnce();
  assert.deepEqual(sent, [{ jid: '120363000000000000@g.us', text: 'stopped:n-stopped' }]);
  assert.deepEqual(acks, [{ id: 'n-stopped', status: 'sent', error: '' }]);
});

test('poller rejects prototype-key notification types instead of formatting them', async () => {
  for (const type of ['toString', 'constructor']) {
    const event = { id: `n-${type}`, type, status: 'pending' };
    const sent = [];
    const acks = [];
    const client = {
      fetchPending: async () => ({ enabled: true, notifications: [event] }),
      ack: async (row) => { acks.push(row); },
    };
    const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, text: payload.text }); } };
    const poller = createPoller({
      client, sock, groupJid: '120363000000000000@g.us',
      now: () => 0,
      formatStart: () => 'start',
      formatEnd: () => 'end',
      formatBill: () => 'bill',
    });
    await poller.pollOnce();
    assert.deepEqual(sent, [], `type ${type} must not be sent`);
    assert.equal(acks.length, 1, `type ${type} must be acked once`);
    assert.equal(acks[0].id, `n-${type}`);
    assert.equal(acks[0].status, 'failed');
    assert.match(acks[0].error, new RegExp(`Unknown notification type: ${type}`));
  }
});
