import {
  buildRecordId,
  formatDateLocal,
  formatTimeLocal,
  isTitleGeneric,
  normalizeTask,
  sanitizeRecord
} from './schema.mjs';

/**
 * Lightweight event/poll state machine for zero-write-amplification tracking.
 * Keeps active segment in RAM and flushes upserts only on task switch, idle cutoff,
 * midnight rollover, periodic flush interval, or explicit stop.
 */
export class TrackerCore {
  constructor({
    device = 'win',
    idleThresholdMs = 300_000,
    minDurationSec = 2,
    flushIntervalMs = 15_000,
    enableOcr = false,
    onUpsert = async () => {}
  } = {}) {
    this.device = device;
    this.idleThresholdMs = idleThresholdMs;
    this.minDurationSec = minDurationSec;
    this.flushIntervalMs = flushIntervalMs;
    this.enableOcr = enableOcr;
    this.onUpsert = onUpsert;

    this.current = null;
    this.lastFlushMs = 0;
  }

  /**
   * Process one lightweight sample: { app, title, idle_ms, ocrText?, nowMs? }.
   * Returns current active segment (or null if idle).
   */
  async tick({ app = '', title = '', idle_ms = 0, ocrText = '', nowMs = Date.now(), ocrProbe = null } = {}) {
    if (idle_ms >= this.idleThresholdMs) {
      await this.closeCurrent(nowMs);
      return null;
    }

    let resolvedOcr = ocrText;
    if (!resolvedOcr && this.enableOcr && isTitleGeneric(title) && typeof ocrProbe === 'function') {
      resolvedOcr = await ocrProbe();
    }

    const task = normalizeTask({ app, title, ocrText: resolvedOcr });
    const today = formatDateLocal(nowMs);

    if (this.current) {
      const sameTask = this.current.task === task;
      const sameDate = this.current.date === today;

      if (sameTask && sameDate) {
        this.current.last_seen_ms = nowMs;
        this.current.duration = Math.max(0, Math.round((nowMs - this.current.start_ms) / 1000));
        this.current.updated_at = nowMs;

        if (nowMs - this.lastFlushMs >= this.flushIntervalMs && this.current.duration >= this.minDurationSec) {
          await this.emitCurrent();
        }
        return this.snapshot();
      }

      // Task changed or midnight rolled over: finalize previous segment first
      await this.closeCurrent(nowMs);
    }

    const start_time = formatTimeLocal(nowMs);
    this.current = {
      id: buildRecordId(this.device, today, start_time),
      task,
      date: today,
      start_time,
      start_ms: nowMs,
      last_seen_ms: nowMs,
      duration: 0,
      device: this.device,
      updated_at: nowMs
    };
    this.lastFlushMs = nowMs;
    return this.snapshot();
  }

  async closeCurrent(nowMs = Date.now()) {
    if (!this.current) return null;
    this.current.duration = Math.max(0, Math.round((nowMs - this.current.start_ms) / 1000));
    this.current.updated_at = nowMs;

    const finalized = this.snapshot();
    this.current = null;

    if (finalized && finalized.duration >= this.minDurationSec) {
      await this.onUpsert(finalized);
    }
    return finalized;
  }

  async emitCurrent() {
    if (!this.current) return null;
    const record = this.snapshot();
    if (!record) return null;
    this.lastFlushMs = Date.now();
    await this.onUpsert(record);
    return record;
  }

  snapshot() {
    if (!this.current) return null;
    return sanitizeRecord(this.current);
  }
}
