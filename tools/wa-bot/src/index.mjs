import { chmod, mkdir } from 'node:fs/promises';
import makeWASocket, { useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { readConfig } from './config.mjs';
import { createOutboxClient } from './outbox-client.mjs';
import { createPoller } from './poller.mjs';

const config = readConfig();
const client = createOutboxClient({ apiUrl: config.apiUrl, secret: config.relaySecret });
// Silent Baileys logger: only our own sanitized console lines may reach the journal.
const logger = pino({ level: 'silent' });

async function main() {
  await mkdir(config.authDir, { recursive: true, mode: 0o700 });
  // mkdir's mode only applies on create; harden an existing Mac/Pi directory too.
  await chmod(config.authDir, 0o700);
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });

  // The creds write triggered by pairing (close status 515) must finish before
  // exit, or the encrypted auth state can be truncated. Track the latest write.
  let savedCreds = Promise.resolve();
  let poller = null;
  let pairingCodeRequested = false;

  sock.ev.on('creds.update', () => {
    savedCreds = Promise.resolve()
      .then(() => saveCreds())
      .catch((error) => {
        console.error('creds save failed', error.message);
      });
    return savedCreds;
  });

  sock.ev.on('connection.update', async (update) => {
    if (update.qr) {
      if (config.pairPhone && !state.creds.registered) {
        if (!pairingCodeRequested) {
          pairingCodeRequested = true;
          try {
            const code = await sock.requestPairingCode(config.pairPhone);
            console.log('pairing code', code);
          } catch (error) {
            console.error('pairing code failed', error.message);
            qrcode.generate(update.qr, { small: true });
          }
        }
      } else {
        qrcode.generate(update.qr, { small: true });
      }
    }
    if (update.connection === 'open') {
      console.error(JSON.stringify({ evt: 'wa', action: 'open', at: new Date().toISOString() }));
      // Sends before the socket is open throw and would ack rows failed,
      // burning the server's attempts. Start polling only once, after open.
      if (!poller) {
        poller = createPoller({ client, sock, groupJid: config.groupJid });
        poller.start().catch((error) => {
          console.error('outbox poller stopped', error.message);
          process.exit(1);
        });
      }
      return;
    }
    if (update.connection === 'close') {
      if (poller) poller.stop();
      console.error(JSON.stringify({
        evt: 'wa',
        action: 'close',
        at: new Date().toISOString(),
        waStatus: update.lastDisconnect?.error?.output?.statusCode ?? 'unknown',
      }));
      await savedCreds;
      process.exit(1);
    }
  });
}

main().catch((error) => {
  console.error('ev-wa-bot failed', error.message);
  process.exit(1);
});
