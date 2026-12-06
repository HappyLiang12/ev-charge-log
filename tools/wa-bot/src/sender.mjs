export async function sendToConfiguredGroup(sock, groupJid, text, targetJid = groupJid) {
  if (targetJid !== groupJid || !String(groupJid).endsWith('@g.us')) {
    throw new Error('Refusing to send outside the configured group');
  }
  return sock.sendMessage(groupJid, { text });
}
