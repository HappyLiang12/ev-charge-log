import crypto from 'node:crypto';

function hmac(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('hex');
}

export function createOutboxClient({
  apiUrl,
  secret,
  now = () => new Date().toISOString(),
  fetchImpl = fetch,
}) {
  async function post(body) {
    const response = await fetchImpl(apiUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    if (!payload || payload.ok !== true) throw new Error((payload && payload.error) || 'Outbox API error');
    return payload;
  }

  return {
    async fetchPending() {
      const at = now();
      const payload = await post({ action: 'outbox', at, signature: hmac(secret, `outbox\n${at}`) });
      return { enabled: payload.enabled === true, notifications: payload.notifications || [] };
    },
    async ack({ id, status, error = '' }) {
      const at = now();
      const text = `ackNotification\n${id}\n${status}\n${at}\n${error}`;
      return post({ action: 'ackNotification', id, status, at, error, signature: hmac(secret, text) });
    },
  };
}
