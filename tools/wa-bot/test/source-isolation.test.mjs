import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const index = readFileSync(new URL('../src/index.mjs', import.meta.url), 'utf8');
const poller = readFileSync(new URL('../src/poller.mjs', import.meta.url), 'utf8');
const sender = readFileSync(new URL('../src/sender.mjs', import.meta.url), 'utf8');

test('Baileys disables history sync and online presence', () => {
  assert.match(index, /syncFullHistory:\s*false/);
  assert.match(index, /shouldSyncHistoryMessage:\s*\(\)\s*=>\s*false/);
  assert.match(index, /markOnlineOnConnect:\s*false/);
});

test('no inbound message handler is registered', () => {
  assert.doesNotMatch(index, /messages\.upsert/);
  assert.doesNotMatch(index, /messages\.update/);
  assert.doesNotMatch(index, /ev\.on\(['"]messages/);
});

test('no non-send WhatsApp operations are used', () => {
  for (const name of [
    'sendPresenceUpdate', 'readMessages', 'groupMetadata', 'profilePictureUrl',
    'fetchStatus', 'updateProfileStatus', 'sendReceipt', 'groupParticipantsUpdate',
  ]) {
    assert.doesNotMatch(index, new RegExp(name));
  }
});

test('the only sendMessage call site is the configured-group wrapper', () => {
  assert.equal((index.match(/sendMessage\(/g) || []).length, 0);
  assert.equal((poller.match(/sendMessage\(/g) || []).length, 0);
  assert.equal((sender.match(/sendMessage\(/g) || []).length, 1);
});

test('the poller routes every send through the configured-group wrapper', () => {
  assert.match(poller, /sendToConfiguredGroup/);
  assert.doesNotMatch(poller, /sock\.sendMessage/);
});

test('history and presence are never enabled', () => {
  assert.doesNotMatch(index, /syncFullHistory:\s*true/);
  assert.doesNotMatch(index, /markOnlineOnConnect:\s*true/);
});

test('index passes the configured group JID unchanged to the poller', () => {
  assert.match(index, /groupJid:\s*config\.groupJid/);
  assert.doesNotMatch(index, /WA_GROUP_JID/);
  assert.doesNotMatch(index, /[0-9]{5,}@g\.us/);
});

test('index resolves the auth directory through config and creates it first', () => {
  const mkdirAt = index.search(/mkdir\(\s*config\.authDir/);
  const authStateAt = index.search(/useMultiFileAuthState\(\s*config\.authDir/);
  assert.ok(mkdirAt > -1, 'index must create config.authDir');
  assert.ok(authStateAt > -1, 'index must open auth state from config.authDir');
  assert.ok(mkdirAt < authStateAt, 'auth directory must be created before useMultiFileAuthState');
  assert.doesNotMatch(index, /\/var\/lib\/ev-wa-bot/);
});
