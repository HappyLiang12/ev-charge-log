function hkTime(iso) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

export function formatStart(notification) {
  return `🚗 ${notification.carName} 開始充電（${hkTime(notification.startAt)}）`;
}

export function formatEnd(notification) {
  const kwh = Number(notification.kWh).toFixed(1);
  const cost = Number(notification.cost || 0).toFixed(2);
  return `✅ ${notification.carName} 完成：${kwh} kWh，HK$${cost}`;
}
