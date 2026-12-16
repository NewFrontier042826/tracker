import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeRecord, sortLogsDesc, toCsv } from '../shared/schema.mjs';
import { TrackerCore } from '../shared/tracker-core.mjs';
import { createProbe, detectDevice } from './probes.mjs';

const MAX_RECORDS = 5000;
const MAX_SYNC_QUEUE = 500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    port: Number(process.env.TRACKER_PORT || 7420),
    pollMs: Number(process.env.TRACKER_POLL_MS || 5000),
    idleMs: Number(process.env.TRACKER_IDLE_MS || 300000),
    out: process.env.TRACKER_OUT || path.join(os.homedir(), '.tracker', 'logs.json'),
    memoryOnly: false,
    sync: process.env.TRACKER_SYNC_URL || '',
    key: process.env.TRACKER_WORKSPACE_KEY || '',
    ocr: process.env.ENABLE_OCR === '1',
    once: false,
    selfTest: false
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw.startsWith('--')) continue;
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const nextVal = () => (eqIdx >= 0 ? raw.slice(eqIdx + 1) : argv[++i]);

    switch (flag) {
      case '--port':
        opts.port = Math.max(1, Math.min(65535, Number(nextVal()) || 7420));
        break;
      case '--poll-ms':
        opts.pollMs = Math.max(500, Number(nextVal()) || 5000);
        break;
      case '--idle-ms':
        opts.idleMs = Math.max(1000, Number(nextVal()) || 300000);
        break;
      case '--out':
        opts.out = path.resolve(nextVal() || opts.out);
        break;
      case '--memory-only':
        opts.memoryOnly = true;
        break;
      case '--sync':
        opts.sync = String(nextVal() || '').trim();
        break;
      case '--key':
        opts.key = String(nextVal() || '').trim();
        break;
      case '--ocr':
        opts.ocr = true;
        break;
      case '--once':
        opts.once = true;
        break;
      case '--self-test':
        opts.selfTest = true;
        break;
      default:
        break;
    }
  }

  return opts;
}

class RecordStore {
  constructor({ outPath, memoryOnly = false } = {}) {
    this.outPath = outPath;
    this.memoryOnly = memoryOnly;
    this.map = new Map();
    this.dirty = false;
    this.persistChain = Promise.resolve();
  }

  load() {
    if (this.memoryOnly || !this.outPath || !existsSync(this.outPath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.outPath, 'utf8'));
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.logs) ? raw.logs : [];
      this.upsertMany(list, { markDirty: false });
    } catch {
      // Ignore corrupt/empty initial file
    }
  }

  upsertMany(items, { markDirty = true } = {}) {
    let changed = 0;
    for (const item of items) {
      const rec = sanitizeRecord(item);
      if (!rec) continue;
      const existing = this.map.get(rec.id);
      if (
        !existing ||
        rec.updated_at >= existing.updated_at ||
        rec.duration !== existing.duration ||
        rec.task !== existing.task
      ) {
        if (
          !existing ||
          existing.task !== rec.task ||
          existing.duration !== rec.duration ||
          existing.updated_at !== rec.updated_at ||
          existing.device !== rec.device
        ) {
          this.map.set(rec.id, rec);
          changed++;
        }
      }
    }

    if (this.map.size > MAX_RECORDS) {
      const trimmed = sortLogsDesc(this.map.values()).slice(0, MAX_RECORDS);
      this.map = new Map(trimmed.map((r) => [r.id, r]));
      changed++;
    }

    if (changed > 0 && markDirty) {
      this.dirty = true;
    }
    return changed;
  }

  deleteById(id) {
    if (!this.map.has(id)) return 0;
    this.map.delete(id);
    this.dirty = true;
    return 1;
  }

  clear() {
    const count = this.map.size;
    if (count === 0) return 0;
    this.map.clear();
    this.dirty = true;
    return count;
  }

  list({ date = '', device = '', limit = 0 } = {}) {
    let rows = sortLogsDesc(this.map.values());
    if (date) rows = rows.filter((r) => r.date === date);
    if (device) rows = rows.filter((r) => r.device === device);
    if (limit > 0) rows = rows.slice(0, limit);
    return rows;
  }

  async flushToDisk() {
    if (this.memoryOnly || !this.outPath || !this.dirty) return false;
    this.persistChain = this.persistChain.then(async () => {
      if (!this.dirty) return false;
      const snapshot = sortLogsDesc(this.map.values());
      const dir = path.dirname(this.outPath);
      const tmpPath = `${this.outPath}.${process.pid}.tmp`;
      this.dirty = false;
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
        await rename(tmpPath, this.outPath);
        return true;
      } catch (err) {
        this.dirty = true;
        throw err;
      }
    });
    return this.persistChain;
  }
}

function createCloudSync({ syncUrl, workspaceKey }) {
  const pending = new Map();
  let timer = null;
  let inFlight = false;

  async function flush() {
    timer = null;
    if (!syncUrl || inFlight || pending.size === 0) return;
    inFlight = true;
    const batch = Array.from(pending.values());
    pending.clear();

    try {
      const headers = { 'Content-Type': 'application/json' };
      if (workspaceKey) {
        headers['x-tracker-key'] = workspaceKey;
        headers['X-Workspace-Key'] = workspaceKey;
        headers.Authorization = `Bearer ${workspaceKey}`;
      }
      const res = await fetch(syncUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(
          workspaceKey ? { workspaceKey, records: batch, logs: batch } : { records: batch, logs: batch }
        )
      });
      if (!res.ok) {
        requeue(batch);
      }
    } catch {
      requeue(batch);
    } finally {
      inFlight = false;
      if (pending.size > 0 && !timer) {
        timer = setTimeout(flush, 5000);
        timer.unref?.();
      }
    }
  }

  function requeue(batch) {
    for (const rec of batch) {
      if (pending.size >= MAX_SYNC_QUEUE) break;
      if (!pending.has(rec.id)) pending.set(rec.id, rec);
    }
  }

  return {
    enqueue(record) {
      if (!syncUrl || !record) return;
      if (pending.size >= MAX_SYNC_QUEUE && !pending.has(record.id)) {
        const oldestKey = pending.keys().next().value;
        if (oldestKey !== undefined) pending.delete(oldestKey);
      }
      pending.set(record.id, record);
      if (!timer) {
        timer = setTimeout(flush, 50);
        timer.unref?.();
      }
    },
    async flushNow() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await flush();
    }
  };
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Workspace-Key, x-tracker-key');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function createServer({ store, core, device, publicDir }) {
  return http.createServer(async (req, res) => {
    setCorsHeaders(res);

    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        device,
        records: store.map.size,
        active: core.snapshot(),
        uptimeSec: Math.round(process.uptime())
      });
      return;
    }

    if (pathname === '/api/logs') {
      if (req.method === 'GET') {
        const date = url.searchParams.get('date') || '';
        const filterDevice = url.searchParams.get('device') || '';
        const limit = Math.max(0, Number(url.searchParams.get('limit')) || 0);
        const logs = store.list({ date, device: filterDevice, limit });

        if (url.searchParams.get('format') === 'csv') {
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Cache-Control': 'no-store'
          });
          res.end(toCsv(logs));
          return;
        }

        sendJson(res, 200, {
          ok: true,
          device,
          count: logs.length,
          active: core.snapshot(),
          logs
        });
        return;
      }

      if (req.method === 'POST') {
        try {
          const body = await readJsonBody(req);
          const items = Array.isArray(body)
            ? body
            : Array.isArray(body?.logs)
              ? body.logs
              : Array.isArray(body?.records)
                ? body.records
                : body && typeof body === 'object'
                  ? [body]
                  : [];

          const upserted = store.upsertMany(items);
          if (upserted > 0) {
            await store.flushToDisk().catch(() => {});
          }
          sendJson(res, 200, { ok: true, upserted, count: store.map.size, logs: store.list() });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
        }
        return;
      }

      if (req.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        const deleted = id ? store.deleteById(id) : store.clear();
        if (deleted > 0) {
          await store.flushToDisk().catch(() => {});
        }
        sendJson(res, 200, { ok: true, deleted, count: store.map.size });
        return;
      }

      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.resolve(publicDir, relPath);
    if (!safePath.startsWith(publicDir + path.sep) && safePath !== publicDir) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (!existsSync(safePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    try {
      const data = readFileSync(safePath);
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
}

async function runSelfTest(opts) {
  const device = detectDevice();
  const probe = createProbe({ enableOcr: opts.ocr });
  try {
    const sample1 = await probe.sample();
    const t0 = performance.now();
    const sample2 = await probe.sample();
    const warmProbeMs = Number((performance.now() - t0).toFixed(2));
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    const cpu = process.cpuUsage();
    const cpuMs = Number(((cpu.user + cpu.system) / 1000).toFixed(2));

    console.log(
      JSON.stringify({
        ok: true,
        device,
        sample1,
        sample2,
        warmProbeMs,
        rssMb,
        cpuMs
      })
    );
  } finally {
    await probe.close();
  }
}

async function runDaemon(opts) {
  const device = detectDevice();
  const probe = createProbe({ enableOcr: opts.ocr });
  const store = new RecordStore({ outPath: opts.out, memoryOnly: opts.memoryOnly });
  store.load();

  const cloudSync = createCloudSync({ syncUrl: opts.sync, workspaceKey: opts.key });

  const core = new TrackerCore({
    device,
    idleThresholdMs: opts.idleMs,
    enableOcr: opts.ocr,
    onUpsert: async (record) => {
      const changed = store.upsertMany([record]);
      if (changed > 0) {
        await store.flushToDisk().catch(() => {});
      }
      cloudSync.enqueue(record);
    }
  });

  if (opts.once) {
    try {
      const s = await probe.sample();
      const active = await core.tick({
        ...s,
        ocrProbe: () => probe.ocr()
      });
      await core.closeCurrent();
      await store.flushToDisk().catch(() => {});
      await cloudSync.flushNow().catch(() => {});
      console.log(JSON.stringify({ ok: true, device, sample: s, active }));
    } finally {
      await probe.close();
    }
    return;
  }

  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  const server = createServer({ store, core, device, publicDir });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', resolve);
  });

  let polling = false;
  async function pollOnce() {
    if (polling) return;
    polling = true;
    try {
      const s = await probe.sample();
      await core.tick({
        ...s,
        ocrProbe: () => probe.ocr()
      });
    } catch {
      // Keep daemon resilient across transient probe errors
    } finally {
      polling = false;
    }
  }

  await pollOnce();
  const timer = setInterval(pollOnce, opts.pollMs);

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(timer);
    await core.closeCurrent().catch(() => {});
    await store.flushToDisk().catch(() => {});
    await cloudSync.flushNow().catch(() => {});
    await probe.close().catch(() => {});
    await new Promise((resolve) => server.close(() => resolve()));
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  console.log(
    JSON.stringify({
      ok: true,
      device,
      url: `http://127.0.0.1:${opts.port}`,
      pollMs: opts.pollMs,
      idleMs: opts.idleMs,
      out: opts.memoryOnly ? null : opts.out
    })
  );
}

const opts = parseArgs();
if (opts.selfTest) {
  await runSelfTest(opts);
  process.exit(0);
} else {
  await runDaemon(opts);
}
