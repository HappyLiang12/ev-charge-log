import { readFile, writeFile } from 'node:fs/promises';
import makeWASocket, { useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';

const authDir = String(process.env.WA_AUTH_DIR || '/data/auth').trim();
const targetName = String(process.env.WA_GROUP_NAME || '').trim();
const envPath = String(process.env.WA_ENV_PATH || '/data/.env').trim();
const logger = pino({ level: 'silent' });

function normalizeName(value) {
  return String(value || '')
    .replace(/[“”"'']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function maskJid(jid) {
  const value = String(jid || '');
  return value.length > 12 ? `${value.slice(0, 6)}…${value.slice(-6)}` : '…';
}

async function main() {
  if (!targetName) throw new Error('Missing WA_GROUP_NAME');
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
  });
  sock.ev.on('creds.update', saveCreds);

  let done = false;
  sock.ev.on('connection.update', async (update) => {
    if (update.connection !== 'open' || done) return;
    done = true;
    try {
      const groups = await sock.groupFetchAllParticipating();
      const rows = Object.values(groups).map((group) => ({
        id: String(group.id || ''),
        subject: String(group.subject || ''),
      }));
      const wanted = normalizeName(targetName);
      const matches = rows.filter((group) => normalizeName(group.subject) === wanted);
      if (matches.length !== 1) {
        console.log(JSON.stringify({
          ok: false,
          reason: matches.length > 1 ? 'multiple' : 'not_found',
          groups: rows.map((group) => ({ subject: group.subject, jid: maskJid(group.id) })),
        }));
        process.exit(1);
      }
      const jid = matches[0].id;
      if (!jid.endsWith('@g.us')) throw new Error('Matched group id is not a group JID');
      const current = await readFile(envPath, 'utf8');
      const line = `WA_GROUP_JID=${jid}`;
      const next = /^WA_GROUP_JID=.*$/m.test(current)
        ? current.replace(/^WA_GROUP_JID=.*$/m, line)
        : `${current.trimEnd()}\n${line}\n`;
      await writeFile(envPath, next, 'utf8');
      console.log(JSON.stringify({ ok: true, subject: matches[0].subject, jid: maskJid(jid) }));
      setTimeout(() => process.exit(0), 300);
    } catch (error) {
      console.error('group lookup failed', String((error && error.message) || error));
      process.exit(1);
    }
  });
}

main().catch((error) => {
  console.error('group list failed', String((error && error.message) || error));
  process.exit(1);
});
