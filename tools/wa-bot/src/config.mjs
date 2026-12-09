// Pi default. WA_AUTH_DIR exists only so a local Mac run can use a temp directory.
export const DEFAULT_AUTH_DIR = '/var/lib/ev-wa-bot/auth';

export function readConfig(env = process.env) {
  const apiUrl = String(env.WA_API_URL || '').trim();
  const relaySecret = String(env.RELAY_HMAC_SECRET || '').trim();
  const groupJid = String(env.WA_GROUP_JID || '').trim();
  const authDir = String(env.WA_AUTH_DIR || '').trim() || DEFAULT_AUTH_DIR;
  const pairPhoneRaw = String(env.WA_PAIR_PHONE || '').trim();
  const pairPhone = pairPhoneRaw.replace(/\D/g, '');
  if (!apiUrl) throw new Error('Missing WA_API_URL');
  if (!relaySecret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (!groupJid.endsWith('@g.us')) throw new Error('WA_GROUP_JID must be a group JID ending in @g.us');
  if (pairPhoneRaw && (pairPhone.length < 8 || pairPhone.length > 15)) {
    throw new Error('WA_PAIR_PHONE must contain 8-15 digits');
  }
  return { apiUrl, relaySecret, groupJid, authDir, pairPhone };
}
