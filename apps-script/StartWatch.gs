// Signed notification outbox API used by the Phase 2 WhatsApp sender. The sender
// polls pending rows and acknowledges delivery; both calls are HMAC signed with
// RELAY_HMAC_SECRET and bounded by SNAPSHOT_MAX_AGE_MS_ like the other relay calls.

function outboxAction_(data) {
  var at = String(data.at || '');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Outbox timestamp outside window');
  var expected = hmacHex_('outbox\n' + at, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var config = readConfigMap_().values;
  return {
    enabled: String(config['waBot.enabled'] || 'false') === 'true',
    notifications: readNotifications_().filter(function (row) { return row.status === 'pending'; }),
  };
}

function ackNotificationAction_(data) {
  var id = String(data.id || '');
  var status = String(data.status || '');
  var at = String(data.at || '');
  var error = String(data.error || '').slice(0, 200);
  if (status !== 'sent' && status !== 'failed') throw new Error('Invalid notification status');
  var secret = scriptProperty_('RELAY_HMAC_SECRET');
  if (!secret) throw new Error('Missing RELAY_HMAC_SECRET');
  if (Math.abs(Date.now() - Date.parse(at)) > SNAPSHOT_MAX_AGE_MS_) throw new Error('Ack timestamp outside window');
  var expected = hmacHex_('ackNotification\n' + id + '\n' + status + '\n' + at + '\n' + error, secret);
  if (String(data.signature || '') !== expected) throw new Error('Invalid signature');
  var current = findNotificationById_(id);
  if (!current) throw new Error('Unknown notification');
  if (status === 'sent') {
    return { notification: updateNotification_(id, { status: 'sent', attempts: current.attempts + 1, sentAt: at, lastError: '' }) };
  }
  var attempts = current.attempts + 1;
  return {
    notification: updateNotification_(id, {
      status: attempts >= 3 ? 'failed' : 'pending',
      attempts: attempts,
      lastError: error,
    }),
  };
}
