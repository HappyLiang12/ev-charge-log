import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.mjs';

const valid = {
  WA_API_URL: 'https://example.test/exec',
  RELAY_HMAC_SECRET: 'secret',
  WA_GROUP_JID: '120363000000000000@g.us',
};

test('readConfig accepts one group JID', () => {
  assert.deepEqual(readConfig(valid), {
    apiUrl: 'https://example.test/exec',
    relaySecret: 'secret',
    groupJid: '120363000000000000@g.us',
  });
});

test('readConfig rejects non-group JIDs', () => {
  assert.throws(() => readConfig({ ...valid, WA_GROUP_JID: '85291234567@s.whatsapp.net' }), /@g\.us/);
});
