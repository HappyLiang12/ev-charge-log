import test from 'node:test';
import assert from 'node:assert/strict';
import { sendToConfiguredGroup } from '../src/sender.mjs';

test('sendToConfiguredGroup sends only to the configured group', async () => {
  const sent = [];
  const sock = { sendMessage: async (jid, payload) => { sent.push({ jid, payload }); } };
  await sendToConfiguredGroup(sock, '120363000000000000@g.us', 'hello');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '120363000000000000@g.us');
});

test('sendToConfiguredGroup rejects any other JID', async () => {
  const sock = { sendMessage: async () => { throw new Error('must not send'); } };
  await assert.rejects(
    () => sendToConfiguredGroup(sock, '120363000000000000@g.us', 'hello', '85291234567@s.whatsapp.net'),
    /group/i,
  );
});
