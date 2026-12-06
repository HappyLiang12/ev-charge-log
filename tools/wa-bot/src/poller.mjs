import { sendToConfiguredGroup } from './sender.mjs';
import { formatStart as defaultFormatStart, formatEnd as defaultFormatEnd } from './messages.mjs';

export function createPoller({
  client,
  sock,
  groupJid,
  intervalMs = 45000,
  formatStart = defaultFormatStart,
  formatEnd = defaultFormatEnd,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  let stopped = false;
  const retryAfter = new Map();

  async function pollOnce() {
    const outbox = await client.fetchPending();
    if (!outbox.enabled) return { sent: 0, disabled: true };
    let sent = 0;
    for (const notification of outbox.notifications) {
      if ((retryAfter.get(notification.id) || 0) > now()) continue;
      try {
        const text = notification.type === 'start' ? formatStart(notification) : formatEnd(notification);
        await sendToConfiguredGroup(sock, groupJid, text);
        await client.ack({ id: notification.id, status: 'sent', error: '' });
        retryAfter.delete(notification.id);
        sent += 1;
      } catch (error) {
        const message = String(error.message || error).slice(0, 200);
        await client.ack({ id: notification.id, status: 'failed', error: message });
        const attempts = Number(notification.attempts || 0) + 1;
        retryAfter.set(notification.id, now() + Math.min(300000, 15000 * (2 ** attempts)));
      }
    }
    return { sent, disabled: false };
  }

  async function start() {
    while (!stopped) {
      try { await pollOnce(); } catch (error) { console.error('outbox poll failed', error.message); }
      await sleep(intervalMs);
    }
  }

  return { pollOnce, start, stop() { stopped = true; } };
}
