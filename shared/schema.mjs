/**
 * Unified schema and normalization helpers for cross-platform screen activity logs.
 * Core fields: task, date (YYYY-MM-DD), start_time (HH:MM:SS), duration (seconds).
 */

export const VALID_DEVICES = new Set(['win', 'mac', 'linux', 'android', 'ios', 'web']);

const GENERIC_TITLES = new Set([
  '',
  'desktop',
  'program manager',
  'windows shell experience host',
  'search',
  'start',
  'task switching',
  'lockapp',
  'screen'
]);

const APP_SUFFIXES = [
  / - Google Chrome$/i,
  / - Microsoft Edge$/i,
  / - Mozilla Firefox$/i,
  / - Brave$/i,
  / - Visual Studio Code$/i,
  / - Cursor$/i,
  / - Antigravity$/i,
  / \| Microsoft Teams$/i
];

export function formatDateLocal(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatTimeLocal(ts = Date.now()) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function isTitleGeneric(title) {
  const clean = String(title || '').trim().toLowerCase();
  return GENERIC_TITLES.has(clean);
}

/**
 * Normalize (app, title, ocrText) into a concise, deterministic task label (<= 160 chars).
 */
export function normalizeTask({ app = '', title = '', ocrText = '' } = {}) {
  let cleanApp = String(app || '').replace(/\.exe$/i, '').replace(/\s+/g, ' ').trim();
  let cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();

  // Strip leading unread badge counts such as "(3) Inbox"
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

export function buildRecordId(device, date, startTime) {
  const d = VALID_DEVICES.has(device) ? device : 'web';
  return `${d}_${date}_${startTime}`;
}

export function sanitizeRecord(input) {
  if (!input || typeof input !== 'object') return null;

  const task = String(input.task || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const date = String(input.date || '').trim();
  const start_time = String(input.start_time || '').trim();
  const duration = Math.max(0, Math.round(Number(input.duration) || 0));
  const device = VALID_DEVICES.has(input.device) ? input.device : 'web';

  if (!task) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  if (!/^\d{2}:\d{2}:\d{2}$/.test(start_time)) return null;

  const id = String(input.id || buildRecordId(device, date, start_time)).slice(0, 64);
  const updated_at = Number(input.updated_at) || Date.now();

  return { id, task, date, start_time, duration, device, updated_at };
}

export function sortLogsDesc(records) {
  return [...records].sort((a, b) => {
    const ka = `${a.date}T${a.start_time}`;
    const kb = `${b.date}T${b.start_time}`;
    if (kb !== ka) return kb.localeCompare(ka);
    return (b.updated_at || 0) - (a.updated_at || 0);
  });
}

export function toCsv(records) {
  const header = 'task,date,start_time,duration';
  const rows = records.map((r) => {
    const safeTask = `"${String(r.task || '').replace(/"/g, '""')}"`;
    return `${safeTask},${r.date},${r.start_time},${Math.max(0, Math.round(Number(r.duration) || 0))}`;
  });
  return [header, ...rows].join('\n');
}
