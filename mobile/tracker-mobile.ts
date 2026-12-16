/**
 * Lightweight TypeScript state-machine, offline queue, and batch sync client
 * for React Native, Expo, and Capacitor shells. Matches shared/schema.mjs and
 * shared/tracker-core.mjs.
 */

export type MobileDevice = 'android' | 'ios' | 'web';

export interface TrackerRecord {
  id: string;
  task: string;
  date: string;       // YYYY-MM-DD
  start_time: string; // HH:MM:SS
  duration: number;   // integer seconds
  device: MobileDevice;
  updated_at: number; // epoch ms
}

export interface SampleInput {
  app?: string;
  title?: string;
  idle_ms?: number;
  ocrText?: string;
  nowMs?: number;
}

export interface TrackerStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
}

export interface MobileTrackerOptions {
  device: MobileDevice;
  endpoint?: string;
  authToken?: string;
  idleThresholdMs?: number;
  minDurationSec?: number;
  flushIntervalMs?: number;
  queueStorageKey?: string;
  maxQueueSize?: number;
  storage?: TrackerStorage;
  fetchImpl?: typeof fetch;
}

export interface FlushResult {
  sent: number;
  remaining: number;
  error?: string;
}

const VALID_DEVICES = new Set<MobileDevice>(['android', 'ios', 'web']);

const GENERIC_TITLES = new Set([
  '',
  'desktop',
  'program manager',
  'windows shell experience host',
  'search',
  'start',
  'task switching',
  'lockapp',
  'screen',
]);

const APP_SUFFIXES = [
  / - Google Chrome$/i,
  / - Microsoft Edge$/i,
  / - Mozilla Firefox$/i,
  / - Brave$/i,
  / - Visual Studio Code$/i,
  / - Cursor$/i,
  / - Antigravity$/i,
  / \| Microsoft Teams$/i,
];

export function formatDateLocal(ts: number = Date.now()): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatTimeLocal(ts: number = Date.now()): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function isTitleGeneric(title?: string): boolean {
  return GENERIC_TITLES.has(String(title || '').trim().toLowerCase());
}

export function normalizeTask({
  app = '',
  title = '',
  ocrText = '',
}: {
  app?: string;
  title?: string;
  ocrText?: string;
} = {}): string {
  const cleanApp = String(app || '').replace(/\.exe$/i, '').replace(/\s+/g, ' ').trim();
  let cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();

  cleanTitle = cleanTitle.replace(/^\(\d+\+?\) /, '');
  for (const suffix of APP_SUFFIXES) {
    cleanTitle = cleanTitle.replace(suffix, '');
  }
  cleanTitle = cleanTitle.trim();

  if (isTitleGeneric(cleanTitle) && ocrText) {
    const cleanOcr = String(ocrText).replace(/\s+/g, ' ').trim();
    if (cleanOcr) cleanTitle = cleanOcr;
  }

  let task = '';
  if (cleanApp && cleanTitle && !cleanTitle.toLowerCase().startsWith(cleanApp.toLowerCase())) {
    task = `${cleanApp}: ${cleanTitle}`;
  } else {
    task = cleanTitle || cleanApp || 'Idle';
  }

  if (task.length > 160) {
    task = `${task.slice(0, 157)}...`;
  }
  return task;
}

export function buildRecordId(device: MobileDevice, date: string, startTime: string): string {
  const d = VALID_DEVICES.has(device) ? device : 'web';
  return `${d}_${date}_${startTime}`;
}

export function sanitizeRecord(input: Partial<TrackerRecord> | null | undefined): TrackerRecord | null {
  if (!input || typeof input !== 'object') return null;

  const task = String(input.task || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const date = String(input.date || '').trim();
  const start_time = String(input.start_time || '').trim();
  const duration = Math.max(0, Math.round(Number(input.duration) || 0));
  const device: MobileDevice = input.device && VALID_DEVICES.has(input.device) ? input.device : 'web';

  if (!task) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!/^\d{2}:\d{2}:\d{2}$/.test(start_time)) return null;

  const id = String(input.id || buildRecordId(device, date, start_time)).slice(0, 64);
  const updated_at = Number(input.updated_at) || Date.now();

  return { id, task, date, start_time, duration, device, updated_at };
}

class MemoryStorage implements TrackerStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

interface InternalSegment extends TrackerRecord {
  start_ms: number;
  last_seen_ms: number;
}

export class MobileTrackerClient {
  private readonly device: MobileDevice;
  private readonly endpoint: string;
  private readonly authToken: string;
  private readonly idleThresholdMs: number;
  private readonly minDurationSec: number;
  private readonly flushIntervalMs: number;
  private readonly queueStorageKey: string;
  private readonly maxQueueSize: number;
  private readonly storage: TrackerStorage;
  private readonly fetchImpl: typeof fetch;

  private current: InternalSegment | null = null;
  private lastFlushMs = 0;
  private queue: TrackerRecord[] | null = null;
  private flushing = false;

  constructor(options: MobileTrackerOptions) {
    this.device = VALID_DEVICES.has(options.device) ? options.device : 'web';
    this.endpoint = (options.endpoint || '').trim();
    this.authToken = (options.authToken || '').trim();
    this.idleThresholdMs = options.idleThresholdMs ?? 300_000;
    this.minDurationSec = options.minDurationSec ?? 2;
    this.flushIntervalMs = options.flushIntervalMs ?? 15_000;
    this.queueStorageKey = options.queueStorageKey ?? 'tracker.mobile.queue.v1';
    this.maxQueueSize = options.maxQueueSize ?? 500;
    this.storage = options.storage ?? new MemoryStorage();
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async tick(sample: SampleInput = {}): Promise<TrackerRecord | null> {
    const nowMs = sample.nowMs ?? Date.now();
    const idleMs = sample.idle_ms ?? 0;

    if (idleMs >= this.idleThresholdMs) {
      await this.closeCurrent(nowMs);
      return null;
    }

    const task = normalizeTask({
      app: sample.app,
      title: sample.title,
      ocrText: sample.ocrText,
    });
    const today = formatDateLocal(nowMs);

    if (this.current) {
      const sameTask = this.current.task === task;
      const sameDate = this.current.date === today;

      if (sameTask && sameDate) {
        this.current.last_seen_ms = nowMs;
        this.current.duration = Math.max(0, Math.round((nowMs - this.current.start_ms) / 1000));
        this.current.updated_at = nowMs;

        if (nowMs - this.lastFlushMs >= this.flushIntervalMs && this.current.duration >= this.minDurationSec) {
          await this.emitCurrent(nowMs);
        }
        return this.snapshot();
      }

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
      updated_at: nowMs,
    };
    this.lastFlushMs = nowMs;
    return this.snapshot();
  }

  async onAppStateChange(
    state: 'active' | 'background' | 'inactive',
    nowMs: number = Date.now(),
  ): Promise<FlushResult | null> {
    if (state === 'background' || state === 'inactive') {
      await this.closeCurrent(nowMs);
      if (this.endpoint) {
        return this.flush();
      }
    }
    return null;
  }

  async closeCurrent(nowMs: number = Date.now()): Promise<TrackerRecord | null> {
    if (!this.current) return null;
    this.current.duration = Math.max(0, Math.round((nowMs - this.current.start_ms) / 1000));
    this.current.updated_at = nowMs;

    const finalized = this.snapshot();
    this.current = null;

    if (finalized && finalized.duration >= this.minDurationSec) {
      await this.enqueue(finalized);
    }
    return finalized;
  }

  async emitCurrent(nowMs: number = Date.now()): Promise<TrackerRecord | null> {
    if (!this.current) return null;
    const record = this.snapshot();
    if (!record) return null;
    this.lastFlushMs = nowMs;
    await this.enqueue(record);
    return record;
  }

  snapshot(): TrackerRecord | null {
    if (!this.current) return null;
    return sanitizeRecord(this.current);
  }

  async getQueue(): Promise<TrackerRecord[]> {
    if (this.queue !== null) return [...this.queue];
    try {
      const raw = await this.storage.getItem(this.queueStorageKey);
      if (!raw) {
        this.queue = [];
        return [];
      }
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        this.queue = [];
        return [];
      }
      this.queue = parsed.map((item) => sanitizeRecord(item)).filter((r): r is TrackerRecord => r !== null);
      return [...this.queue];
    } catch {
      this.queue = [];
      return [];
    }
  }

  async clearQueue(): Promise<void> {
    this.queue = [];
    await this.storage.setItem(this.queueStorageKey, '[]');
  }

  async flush(batchSize: number = 50): Promise<FlushResult> {
    const currentQueue = await this.getQueue();
    if (!this.endpoint) {
      return { sent: 0, remaining: currentQueue.length, error: 'No sync endpoint configured' };
    }
    if (currentQueue.length === 0) {
      return { sent: 0, remaining: 0 };
    }
    if (this.flushing) {
      return { sent: 0, remaining: currentQueue.length, error: 'Flush already in progress' };
    }

    this.flushing = true;
    try {
      const batch = currentQueue.slice(0, Math.max(1, batchSize));
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.authToken) {
        headers.Authorization = `Bearer ${this.authToken}`;
      }

      const response = await this.fetchImpl(this.resolveLogsUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({ records: batch }),
      });

      if (!response.ok) {
        return {
          sent: 0,
          remaining: currentQueue.length,
          error: `HTTP ${response.status}`,
        };
      }

      const sentVersions = new Map(batch.map((r) => [r.id, r.updated_at]));
      const latestQueue = await this.getQueue();
      const remaining = latestQueue.filter((r) => {
        const sentUpdatedAt = sentVersions.get(r.id);
        return sentUpdatedAt === undefined || r.updated_at > sentUpdatedAt;
      });
      await this.saveQueue(remaining);

      return { sent: batch.length, remaining: remaining.length };
    } catch (err) {
      const latestQueue = await this.getQueue();
      return {
        sent: 0,
        remaining: latestQueue.length,
        error: err instanceof Error ? err.message : 'Network error',
      };
    } finally {
      this.flushing = false;
    }
  }

  private async enqueue(record: TrackerRecord): Promise<void> {
    const queue = await this.getQueue();
    const idx = queue.findIndex((item) => item.id === record.id);
    if (idx >= 0) {
      queue[idx] = record;
    } else {
      queue.push(record);
    }
    while (queue.length > this.maxQueueSize) {
      queue.shift();
    }
    await this.saveQueue(queue);
  }

  private async saveQueue(records: TrackerRecord[]): Promise<void> {
    this.queue = records;
    await this.storage.setItem(this.queueStorageKey, JSON.stringify(records));
  }

  private resolveLogsUrl(): string {
    const clean = this.endpoint.replace(/\/+$/, '');
    return clean.endsWith('/api/logs') ? clean : `${clean}/api/logs`;
  }
}
