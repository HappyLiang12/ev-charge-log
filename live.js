import { fetchChargerStatus } from './api.js';
import { costForKwh, costForKwhWindow } from './logic.js';

// A hidden tab or a slept laptop can leave a large gap between samples; cap the
// projected segment so the estimate does not bill hours at a stale power.
const MAX_PROJECTION_MS = 6 * 60 * 1000;

export function startChargerLive({ apiUrl, getStartAt, getRates, onChange, pollMs = 300000 }) {
  let stopped = false;
  let responded = false;
  let lastSampleAt = null;
  let lastPowerW = 0;
  let lastEnergyWh = null;
  let accumulatedKwh = 0;
  let accumulatedCost = 0;
  let startedFor = null;
  let polling = false;
  let live = {
    charging: false,
    powerW: 0,
    energyWh: null,
    state: '',
    available: false,
    sampledAt: '',
  };

  function neutralSnapshot() {
    return {
      active: false,
      charging: live.charging,
      powerW: live.powerW,
      available: live.available,
      state: live.state,
      sampledAt: live.sampledAt,
      kWh: null,
      cost: null,
    };
  }

  function snapshot(now = Date.now()) {
    if (!responded) return null;
    if (!startedFor) return neutralSnapshot();
    // A failed read or a stopped charger freezes the estimate instead of
    // billing stale power between the 5-minute status polls.
    const hours = live.available && live.charging && lastSampleAt !== null
      ? Math.min(Math.max(0, now - lastSampleAt), MAX_PROJECTION_MS) / 3600000
      : 0;
    const segmentKwh = lastPowerW * hours / 1000;
    const segmentCost = hours > 0 ? costForKwh(segmentKwh, getRates(), new Date(now).toISOString()) : 0;
    const kwh = accumulatedKwh + segmentKwh;
    // Rates may arrive after the first seed; retry the accumulated window rather
    // than latching the tile to "—" for the rest of the session.
    let costBase = accumulatedCost;
    if (costBase === null && lastSampleAt !== null && accumulatedKwh > 0) {
      costBase = costForKwhWindow(
        accumulatedKwh, startedFor, new Date(lastSampleAt).toISOString(), getRates(),
      );
    }
    return {
      active: true,
      charging: live.charging,
      powerW: live.powerW,
      available: live.available,
      state: live.state,
      sampledAt: live.sampledAt,
      kWh: Math.max(0, kwh),
      // A page first opened after charging stopped has no observed energy; show
      // no estimate rather than a misleading $0.000.
      cost: kwh <= 0 || costBase === null || segmentCost === null
        ? null
        : costBase + segmentCost,
    };
  }

  function emit(now = Date.now()) {
    onChange(snapshot(now));
  }

  function resetEstimate(start) {
    startedFor = start;
    lastSampleAt = null;
    lastPowerW = 0;
    lastEnergyWh = null;
    accumulatedKwh = 0;
    accumulatedCost = 0;
  }

  async function poll() {
    if (stopped || polling) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    polling = true;
    try {
      const next = await fetchChargerStatus(apiUrl);
      const now = Date.now();
      const start = getStartAt();
      if (!start) resetEstimate(null);
      else if (start !== startedFor) resetEstimate(start);
      if (startedFor) {
        if (lastSampleAt === null) {
          const elapsedHours = Math.max(0, now - Date.parse(startedFor)) / 3600000;
          accumulatedKwh = next.energyWh !== null
            ? next.energyWh / 1000
            : next.powerW * elapsedHours / 1000;
          accumulatedCost = costForKwhWindow(
            accumulatedKwh, startedFor, new Date(now).toISOString(), getRates(),
          );
        } else {
          // Only bill time that was charging; a stop since the last poll must
          // not keep adding at the previous power. Fold at the power already
          // used for the per-second projection so the tile never steps back.
          if (live.available && live.charging) {
            const hours = Math.min(Math.max(0, now - lastSampleAt), MAX_PROJECTION_MS) / 3600000;
            const segmentKwh = lastPowerW * hours / 1000;
            const segmentCost = costForKwh(segmentKwh, getRates(), new Date(now).toISOString());
            accumulatedKwh += segmentKwh;
            if (accumulatedCost === null) {
              accumulatedCost = costForKwhWindow(
                accumulatedKwh, startedFor, new Date(now).toISOString(), getRates(),
              );
            } else if (segmentCost === null) {
              accumulatedCost = null;
            } else {
              accumulatedCost += segmentCost;
            }
          }
          // The status cache can return the same session energy for minutes;
          // only adopt a changed value, or the displayed interval is undone.
          if (next.energyWh !== null && next.energyWh !== lastEnergyWh) {
            accumulatedKwh = next.energyWh / 1000;
            accumulatedCost = costForKwhWindow(
              accumulatedKwh, startedFor, new Date(now).toISOString(), getRates(),
            );
          }
        }
        lastSampleAt = now;
        lastPowerW = next.powerW;
        lastEnergyWh = next.energyWh;
      }
      live = next;
    } catch {
      live = { ...live, available: false };
    } finally {
      polling = false;
      responded = true;
      emit();
    }
  }

  const timerApi = typeof window !== 'undefined' ? window : globalThis;
  const tick = timerApi.setInterval(() => {
    if (stopped) return;
    const start = getStartAt();
    if (!start) {
      if (startedFor) resetEstimate(null);
      emit();
      return;
    }
    if (start !== startedFor) {
      resetEstimate(start);
      void poll();
      return;
    }
    emit();
  }, 1000);

  const pollTimer = timerApi.setInterval(() => { void poll(); }, pollMs);
  const onVisible = () => {
    if (!stopped && document.visibilityState === 'visible') void poll();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  void poll();

  return {
    stop() {
      stopped = true;
      timerApi.clearInterval(tick);
      timerApi.clearInterval(pollTimer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    },
    refresh() { void poll(); },
  };
}
