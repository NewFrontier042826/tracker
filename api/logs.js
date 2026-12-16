import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeRecord, sortLogsDesc } from '../shared/schema.mjs';

const MAX_RECORDS_PER_KEY = 2000;
const STORE_FILE =
  process.platform === 'win32'
    ? path.join(os.tmpdir(), 'tracker-store.json')
    : '/tmp/tracker-store.json';

/** @type {Map<string, Map<string, object>>} */
const memoryStore = new Map();
let storeLoaded = false;

function sanitizeWorkspaceKey(raw) {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  return cleaned || 'default';
}

function getWorkspaceKey(req) {
  let queryKey = req?.query?.key;
  if (Array.isArray(queryKey)) queryKey = queryKey[0];

  if (!queryKey && req?.url) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      queryKey = parsed.searchParams.get('key');
    } catch {
      // Ignore malformed URL
    }
  }

  const headerKey = req?.headers?.['x-tracker-key'];
  const rawHeader = Array.isArray(headerKey) ? headerKey[0] : headerKey;
  return sanitizeWorkspaceKey(queryKey || rawHeader || 'default');
}

function loadStoreFromDisk() {
  if (storeLoaded) return;
  storeLoaded = true;
  try {
    if (!fs.existsSync(STORE_FILE)) return;
    const raw = fs.readFileSync(STORE_FILE, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;

    for (const [rawKey, items] of Object.entries(parsed)) {
      if (!Array.isArray(items)) continue;
      const key = sanitizeWorkspaceKey(rawKey);
      const bucket = new Map();
      for (const item of items) {
        const clean = sanitizeRecord(item);
        if (clean) bucket.set(clean.id, clean);
      }
      const capped = sortLogsDesc([...bucket.values()]).slice(0, MAX_RECORDS_PER_KEY);
      memoryStore.set(key, new Map(capped.map((r) => [r.id, r])));
    }
  } catch {
    // Best-effort cold-start recovery
  }
}

function persistStoreToDisk() {
  try {
    const out = {};
    for (const [key, bucket] of memoryStore.entries()) {
      out[key] = sortLogsDesc([...bucket.values()]).slice(0, MAX_RECORDS_PER_KEY);
    }
    const tmpPath = `${STORE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(out), 'utf8');
    fs.renameSync(tmpPath, STORE_FILE);
  } catch {
    // Best-effort persistence in serverless /tmp
  }
}

function getBucket(key) {
  let bucket = memoryStore.get(key);
  if (!bucket) {
    bucket = new Map();
    memoryStore.set(key, bucket);
  }
  return bucket;
}

function getSortedLogs(key) {
  const bucket = getBucket(key);
  return sortLogsDesc([...bucket.values()]).slice(0, MAX_RECORDS_PER_KEY);
}

function capBucket(key) {
  const sorted = getSortedLogs(key);
  memoryStore.set(key, new Map(sorted.map((r) => [r.id, r])));
  return sorted;
}

function upsertRecord(bucket, incoming) {
  const existing = bucket.get(incoming.id);
  if (!existing) {
    bucket.set(incoming.id, incoming);
    return;
  }

  const incomingUpdated = Number(incoming.updated_at) || 0;
  const existingUpdated = Number(existing.updated_at) || 0;
  const useIncomingTask = incomingUpdated >= existingUpdated || incoming.duration >= existing.duration;

  bucket.set(incoming.id, {
    ...existing,
    ...incoming,
    task: useIncomingTask ? incoming.task : existing.task,
    duration: Math.max(existing.duration, incoming.duration),
    updated_at: Math.max(existingUpdated, incomingUpdated)
  });
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      return req.body.trim() ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      const text = req.body.toString('utf8').trim();
      return text ? JSON.parse(text) : {};
    }
    return req.body;
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > 1024 * 1024) {
      throw new Error('Payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-tracker-key');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  loadStoreFromDisk();
  const key = getWorkspaceKey(req);

  if (req.method === 'GET') {
    const logs = getSortedLogs(key);
    sendJson(res, 200, { ok: true, key, logs });
    return;
  }

  if (req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }

    let rawItems = [];
    if (Array.isArray(body)) {
      rawItems = body;
    } else if (body && Array.isArray(body.records)) {
      rawItems = body.records;
    } else if (body && typeof body === 'object') {
      rawItems = [body];
    }

    const bucket = getBucket(key);
    let count = 0;
    for (const item of rawItems) {
      const clean = sanitizeRecord(item);
      if (!clean) continue;
      upsertRecord(bucket, clean);
      count += 1;
    }

    const logs = capBucket(key);
    persistStoreToDisk();
    sendJson(res, 200, { ok: true, count, logs });
    return;
  }

  if (req.method === 'DELETE') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const deleteId = String(reqUrl.searchParams.get('id') || '').trim();
    if (deleteId) {
      const bucket = getBucket(key);
      bucket.delete(deleteId);
      persistStoreToDisk();
      sendJson(res, 200, { ok: true, deletedId: deleteId, logs: Array.from(bucket.values()) });
      return;
    }
    memoryStore.set(key, new Map());
    persistStoreToDisk();
    sendJson(res, 200, { ok: true, logs: [] });
    return;
  }

  sendJson(res, 405, { ok: false, error: 'Method not allowed' });
}
