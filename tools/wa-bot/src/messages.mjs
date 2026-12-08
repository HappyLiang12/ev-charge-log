function hkTime(iso) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Hong_Kong',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(iso));
}

function dateLabel(value) {
  const [year, month, day] = String(value || '').split('-').map(Number);
  if (![year, month, day].every(Number.isFinite)) return '';
  return `${year} 年 ${month} 月 ${day} 日`;
}

function periodLabel(start, end) {
  const startLabel = dateLabel(start);
  const endLabel = dateLabel(end);
  if (!startLabel || !endLabel) return `${start || ''} – ${end || ''}`;
  const startYear = Number(String(start).split('-')[0]);
  const endYear = Number(String(end).split('-')[0]);
  const endParts = String(end).split('-').map(Number);
  const shortEnd = `${endParts[1]} 月 ${endParts[2]} 日`;
  return startYear === endYear ? `${startLabel} – ${shortEnd}` : `${startLabel} – ${endLabel}`;
}

export function formatStart(notification) {
  return `🚗 ${notification.carName} 開始充電 (${hkTime(notification.startAt)})`;
}

export function formatChargeStopped(notification) {
  return `⚡ ${notification.carName} 充電已停止\n仍插住槍 · 結算中，最終 kWh / 費用稍後補上`;
}

export function formatEnd(notification) {
  const kwh = Number(notification.kWh).toFixed(1);
  const cost = Number(notification.cost || 0).toFixed(2);
  const time = notification.endAt ? `（${hkTime(notification.endAt)} 完成）` : '';
  return `✅ ${notification.carName} 結算完成${time}\n${kwh} kWh — HK$${cost}`;
}

export function formatBill(notification) {
  const payload = notification && notification.payload;
  if (!payload || !payload.periodStart || !payload.periodEnd || !Array.isArray(payload.rows)) {
    throw new Error('Invalid bill payload');
  }
  const lines = [`🧾 帳單：${periodLabel(payload.periodStart, payload.periodEnd)}`];
  for (const row of payload.rows) {
    lines.push(`${row.name} ${Number(row.kWh).toFixed(1)} kWh — HK$${Number(row.amount).toFixed(2)}`);
  }
  return lines.join('\n');
}
