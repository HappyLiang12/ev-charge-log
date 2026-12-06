export function readConfig(env = process.env) {
  const apiUrl = String(env.WA_API_URL || '').trim();
  const relaySecret = String(env.RELAY_HMAC_SECRET || '').trim();
  const groupJid = String(env.WA_GROUP_JID || '').trim();
  if (!apiUrl) throw new Error('Missing WA_API_URL');
  if (!relaySecret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (!groupJid.endsWith('@g.us')) throw new Error('WA_GROUP_JID must be a group JID ending in @g.us');
  return { apiUrl, relaySecret, groupJid };
}
