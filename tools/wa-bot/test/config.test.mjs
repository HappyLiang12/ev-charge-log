import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, DEFAULT_AUTH_DIR } from '../src/config.mjs';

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
    authDir: DEFAULT_AUTH_DIR,
  });
});

test('readConfig defaults the auth dir to the Pi path', () => {
  assert.equal(readConfig(valid).authDir, '/var/lib/ev-wa-bot/auth');
  assert.equal(readConfig({ ...valid, WA_AUTH_DIR: '   ' }).authDir, '/var/lib/ev-wa-bot/auth');
});

test('readConfig honors WA_AUTH_DIR for a local run', () => {
  assert.equal(readConfig({ ...valid, WA_AUTH_DIR: '/tmp/wa-auth' }).authDir, '/tmp/wa-auth');
});

test('readConfig rejects non-group JIDs', () => {
  assert.throws(() => readConfig({ ...valid, WA_GROUP_JID: '85291234567@s.whatsapp.net' }), /@g\.us/);
});
