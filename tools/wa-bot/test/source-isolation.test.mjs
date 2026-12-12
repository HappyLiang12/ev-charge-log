import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// Scan every module in src/, not a hand-picked list: a new file must not slip
// past the isolation gate.
const srcDir = new URL('../src/', import.meta.url);
const sources = Object.fromEntries(
  readdirSync(srcDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => [`src/${name}`, readFileSync(new URL(name, srcDir), 'utf8')]),
);

const index = sources['src/index.mjs'];
const poller = sources['src/poller.mjs'];
const sender = sources['src/sender.mjs'];
const service = readFileSync(new URL('../ev-wa-bot.service', import.meta.url), 'utf8');

test('the scan covers every src module', () => {
  for (const name of ['src/index.mjs', 'src/poller.mjs', 'src/sender.mjs']) {
    assert.ok(sources[name], `${name} must exist and be scanned`);
  }
});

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

test('the socket registers exactly the creds and connection events', () => {
  const names = [];
  for (const [file, source] of Object.entries(sources)) {
    for (const match of source.matchAll(/ev\.on\(\s*(['"])([^'"]+)\1/g)) {
      names.push(match[2]);
      assert.ok(
        match[2] === 'creds.update' || match[2] === 'connection.update',
        `${file} must not register ev.on('${match[2]}')`,
      );
    }
  }
  assert.deepEqual([...names].sort(), ['connection.update', 'creds.update']);
});

test('pairing code is requested only for an unregistered configured phone', () => {
  assert.match(index, /if \(config\.pairPhone && !state\.creds\.registered\)/);
  assert.match(index, /sock\.requestPairingCode\(config\.pairPhone\)/);
  assert.doesNotMatch(index, /requestPairingCode\([^)]*\+/);
});

test('the only sendMessage call site is the configured-group wrapper', () => {
  const callSites = Object.entries(sources)
    .map(([file, source]) => [file, (source.match(/sendMessage\(/g) || []).length])
    .filter(([, count]) => count > 0);
  assert.deepEqual(callSites, [['src/sender.mjs', 1]]);
});

test('sender.mjs uses no WhatsApp operation other than sendMessage', () => {
  const calls = [...new Set([...sender.matchAll(/\bsock\.(\w+)/g)].map((match) => match[1]))];
  assert.deepEqual(calls, ['sendMessage']);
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

test('index resolves the auth directory through config and keeps it owner-only', () => {
  const mkdirAt = index.search(/mkdir\(\s*config\.authDir/);
  const chmodAt = index.search(/chmod\(\s*config\.authDir,\s*0o700\s*\)/);
  const authStateAt = index.search(/useMultiFileAuthState\(\s*config\.authDir/);
  assert.ok(mkdirAt > -1, 'index must create config.authDir');
  assert.ok(chmodAt > -1, 'index must chmod config.authDir so an existing directory is hardened too');
  assert.ok(authStateAt > -1, 'index must open auth state from config.authDir');
  assert.ok(mkdirAt < chmodAt, 'auth directory must be chmod-ed after mkdir');
  assert.ok(chmodAt < authStateAt, 'auth directory must be private before useMultiFileAuthState');
  assert.match(
    index,
    /mkdir\(\s*config\.authDir,\s*\{\s*recursive:\s*true,\s*mode:\s*0o700\s*\}\)/,
    'auth directory must be created with mode 0o700',
  );
  assert.doesNotMatch(index, /\/var\/lib\/ev-wa-bot/);
});

test('the poller is created and started only after the connection opens', () => {
  const openAt = index.search(/update\.connection === 'open'/);
  const createAt = index.search(/createPoller\(\{/);
  const startAt = index.search(/poller\.start\(\)/);
  assert.ok(openAt > -1, "index must gate the poller on connection === 'open'");
  assert.ok(createAt > openAt, 'the poller must be created inside the open branch');
  assert.ok(startAt > openAt, 'the poller must be started inside the open branch');
  assert.equal((index.match(/createPoller\(\{/g) || []).length, 1, 'exactly one poller');
  assert.equal((index.match(/poller\.start\(\)/g) || []).length, 1, 'the poller must start once');
});

test('close waits for the saved creds write and logs only status and timestamp', () => {
  const closeAt = index.search(/update\.connection === 'close'/);
  const awaitAt = index.search(/await savedCreds/);
  assert.ok(closeAt > -1, 'index must handle connection close');
  assert.ok(awaitAt > closeAt, 'close must await the tracked creds write before exiting');
  assert.match(index, /savedCreds = /, 'index must track the last saveCreds promise');
  assert.match(index, /action: 'close'[\s\S]{0,80}at: new Date\(\)\.toISOString\(\)/, 'close must log a timestamp');
  assert.match(index, /update\.lastDisconnect\?\.error\?\.output\?\.statusCode/);
  assert.doesNotMatch(index, /error\.stack/);
  assert.doesNotMatch(index, /lastDisconnect[\s\S]{0,80}\.message/);
});

test('connection logs contain timestamp and numeric status only', () => {
  assert.match(index, /evt:\s*'wa'/);
  assert.match(index, /action:\s*'open'/);
  assert.match(index, /action:\s*'close'/);
  assert.match(index, /waStatus/);
});

test('the Baileys logger is silent and never logs JID-bearing warnings', () => {
  assert.equal((index.match(/\bpino\(/g) || []).length, 1, 'index must create exactly one logger');
  assert.match(index, /pino\(\{\s*level:\s*'silent'\s*\}\)/);
  assert.doesNotMatch(index, /level:\s*['"]warn['"]/);
});

test('the systemd unit keeps auth state owner-only', () => {
  assert.match(service, /^UMask=0077$/m);
});
