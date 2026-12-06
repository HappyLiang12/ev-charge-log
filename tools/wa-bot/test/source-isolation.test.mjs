import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../src/${name}.mjs`, import.meta.url), 'utf8');

const index = read('index');
const poller = read('poller');
const sender = read('sender');
const sources = { index, poller, sender };
const service = readFileSync(new URL('../ev-wa-bot.service', import.meta.url), 'utf8');

test('Baileys disables history sync and online presence', () => {
  assert.match(index, /syncFullHistory:\s*false/);
  assert.match(index, /shouldSyncHistoryMessage:\s*\(\)\s*=>\s*false/);
  assert.match(index, /markOnlineOnConnect:\s*false/);
});

test('no inbound message handler is registered in any module', () => {
  for (const [file, source] of Object.entries(sources)) {
    assert.doesNotMatch(source, /messages\.upsert/, `${file} must not listen for messages.upsert`);
    assert.doesNotMatch(source, /messages\.update/, `${file} must not listen for messages.update`);
    assert.doesNotMatch(source, /ev\.on\(['"]messages/, `${file} must not subscribe to messages.* events`);
  }
});

test('no non-send WhatsApp operations are used in any module', () => {
  for (const name of [
    'sendPresenceUpdate', 'readMessages', 'groupMetadata', 'profilePictureUrl',
    'fetchStatus', 'updateProfileStatus', 'sendReceipt', 'groupParticipantsUpdate',
    'sendReaction', 'chatModify', 'updateProfilePicture', 'logout',
  ]) {
    for (const [file, source] of Object.entries(sources)) {
      assert.doesNotMatch(source, new RegExp(name), `${file} must not use ${name}`);
    }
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

test('index resolves the auth directory through config and creates it owner-only', () => {
  const mkdirAt = index.search(/mkdir\(\s*config\.authDir/);
  const authStateAt = index.search(/useMultiFileAuthState\(\s*config\.authDir/);
  assert.ok(mkdirAt > -1, 'index must create config.authDir');
  assert.ok(authStateAt > -1, 'index must open auth state from config.authDir');
  assert.ok(mkdirAt < authStateAt, 'auth directory must be created before useMultiFileAuthState');
  assert.match(
    index,
    /mkdir\(\s*config\.authDir,\s*\{\s*recursive:\s*true,\s*mode:\s*0o700\s*\}\)/,
    'auth directory must be created with mode 0o700',
  );
  assert.doesNotMatch(index, /\/var\/lib\/ev-wa-bot/);
});

test('the Baileys logger is silent and never logs JID-bearing warnings', () => {
  assert.equal((index.match(/\bpino\(/g) || []).length, 1, 'index must create exactly one logger');
  assert.match(index, /pino\(\{\s*level:\s*'silent'\s*\}\)/);
  assert.doesNotMatch(index, /level:\s*['"]warn['"]/);
});

test('the systemd unit keeps auth state owner-only', () => {
  assert.match(service, /^UMask=0077$/m);
});
