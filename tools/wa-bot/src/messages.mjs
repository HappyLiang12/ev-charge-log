function hkTime(iso) {
  const d = new Date(Date.parse(iso) + 8 * 3600000);
  const hour = d.getUTCHours();
  const display = hour % 12 || 12;
  const suffix = hour < 12 ? 'AM' : 'PM';
  return `${display}:${String(d.getUTCMinutes()).padStart(2, '0')} ${suffix}`;
}

export function formatStart(notification) {
  return `🚗 ${notification.carName} 開始充電（${hkTime(notification.startAt).replace(/ (AM|PM)$/, '')}）`;
}

export function formatEnd(notification) {
  const kwh = Number(notification.kWh).toFixed(1);
  const cost = Number(notification.cost || 0).toFixed(2);
  return `✅ ${notification.carName} 完成：${kwh} kWh，HK$${cost}`;
}
