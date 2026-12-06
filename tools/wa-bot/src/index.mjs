import { mkdir } from 'node:fs/promises';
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
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (update) => {
    if (update.qr) qrcode.generate(update.qr, { small: true });
    if (update.connection === 'close') {
      console.error('whatsapp connection closed');
      process.exit(1);
    }
  });
  const poller = createPoller({ client, sock, groupJid: config.groupJid });
  await poller.start();
}

main().catch((error) => {
  console.error('ev-wa-bot failed', error.message);
  process.exit(1);
});
