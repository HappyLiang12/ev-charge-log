import { sendToConfiguredGroup } from './sender.mjs';
import {
  formatStart as defaultFormatStart,
  formatEnd as defaultFormatEnd,
  formatBill as defaultFormatBill,
  formatChargeStopped as defaultFormatChargeStopped,
} from './messages.mjs';

export function createPoller({
  client,
  sock,
  groupJid,
  intervalMs = 45000,
  formatStart = defaultFormatStart,
  formatEnd = defaultFormatEnd,
  formatBill = defaultFormatBill,
  formatChargeStopped = defaultFormatChargeStopped,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
}) {
  let stopped = false;
  const retryAfter = new Map();
  const ackStrikes = new Map();

  async function pollOnce() {
    const outbox = await client.fetchPending();
    if (!outbox.enabled) return { sent: 0, unacked: 0, disabled: true };
    let sent = 0;
    let unacked = 0;
    for (const notification of outbox.notifications) {
      if ((retryAfter.get(notification.id) || 0) > now()) continue;
      let delivered = false;
      try {
        const formatters = {
          start: formatStart,
          end: formatEnd,
          bill: formatBill,
          charge_stopped: formatChargeStopped,
        };
        if (!Object.hasOwn(formatters, notification.type)) {
          throw new Error(`Unknown notification type: ${notification.type}`);
        }
        const text = formatters[notification.type](notification);
        await sendToConfiguredGroup(sock, groupJid, text);
        delivered = true;
        await client.ack({ id: notification.id, status: 'sent', error: '' });
        retryAfter.delete(notification.id);
        ackStrikes.delete(notification.id);
        sent += 1;
      } catch (error) {
        const message = String(error.message || error).slice(0, 200);
        const attempts = Number(notification.attempts || 0) + 1;
        if (delivered) {
          // The message is already out. A `failed` ack here would push a delivered row
          // back to pending and resend it, so back off instead and let a later poll resend.
          const strikes = (ackStrikes.get(notification.id) || 0) + 1;
          ackStrikes.set(notification.id, strikes);
          retryAfter.set(notification.id, now() + Math.min(300000, 15000 * (2 ** (attempts + strikes))));
          unacked += 1;
          continue;
        }
        await client.ack({ id: notification.id, status: 'failed', error: message });
        retryAfter.set(notification.id, now() + Math.min(300000, 15000 * (2 ** attempts)));
      }
    }
    return { sent, unacked, disabled: false };
  }

  async function start() {
    while (!stopped) {
      try {
        const result = await pollOnce();
        if (result.unacked) console.error('outbox sent-ack failed for', result.unacked, 'delivered notification(s)');
      } catch (error) { console.error('outbox poll failed', error.message); }
      await sleep(intervalMs);
    }
  }

  return { pollOnce, start, stop() { stopped = true; } };
}
