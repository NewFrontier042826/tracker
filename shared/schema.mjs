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

  const record = { id, task, date, start_time, duration, device, updated_at };
  if (input.is_late !== undefined) record.is_late = Boolean(input.is_late);
  if (Number.isFinite(Number(input.late_min))) record.late_min = Math.max(0, Number(input.late_min));
  if (typeof input.duration_source === 'string' && input.duration_source) {
    record.duration_source = input.duration_source.slice(0, 32);
  }
  if (Number.isFinite(Number(input.logged_at))) record.logged_at = Number(input.logged_at);
  if (input.has_overlap !== undefined) record.has_overlap = Boolean(input.has_overlap);
  return record;
}

function toEpochMs(ts) {
  if (ts === null || ts === undefined || ts === '') return NaN;
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : NaN;
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function to24h(h, m, s, ampm) {
  if (m > 59 || s > 59) return null;
  if (ampm) {
    if (h < 1 || h > 12) return null;
    const p = ampm.toLowerCase();
    if (p === 'am' && h === 12) return [0, m, s];
    if (p === 'pm' && h < 12) return [h + 12, m, s];
    return [h, m, s];
  }
  if (h > 23) return null;
  return [h, m, s];
}

/**
 * Parse explicit time range (e.g. "10:52am - 2:45pm" or "10:52 - 14:45") relative to refMs.
 */
export function parseTimeRangeFromText(text, refMs = Date.now()) {
  const re = /(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?\s*(?:-|to|–|—)\s*(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?(?=\b|$)/i;
  const m = re.exec(String(text || ''));
  if (!m) return null;
  const hasColonOrAmPm = Boolean(m[2] || m[4] || m[6] || m[8]);
  if (!hasColonOrAmPm) return null;

  const sTime = to24h(Number(m[1]), Number(m[2] || 0), Number(m[3] || 0), m[4] || '');
  const eTime = to24h(Number(m[5]), Number(m[6] || 0), Number(m[7] || 0), m[8] || '');
  if (!sTime || !eTime) return null;

  const sDate = new Date(refMs);
  sDate.setHours(sTime[0], sTime[1], sTime[2], 0);
  const eDate = new Date(refMs);
  eDate.setHours(eTime[0], eTime[1], eTime[2], 0);

  let startMs = sDate.getTime();
  let endMs = eDate.getTime();
  if (endMs <= startMs) endMs += 24 * 3600 * 1000;

  return { startMs, endMs, durationSec: Math.round((endMs - startMs) / 1000) };
}

/**
 * Parse a single start time (e.g. "around 4pm", "started at 4:00pm", "4pm ako nagsimula").
 */
export function parseStartTimeFromText(text, refMs = Date.now()) {
  const str = String(text || '');
  const prefixRe = /(?:^|[\s,(])(?:started|starting|start|since|from|around|at|bandang|mga|simula|nagsimula|@)\s*(?:at|ng|noong)?\s*(\d{1,2})(?::(\d{2})(?::(\d{2}))?\s*(am|pm)?|\s*(am|pm))\b/i;
  const suffixRe = /\b(\d{1,2})(?::(\d{2})(?::(\d{2}))?\s*(am|pm)?|\s*(am|pm))\s+(?:ako|kami|siya|sila)?\s*(?:nagsimula|nag-?start|started)\b/i;
  const m = prefixRe.exec(str) || suffixRe.exec(str);
  if (!m) return null;

  const ampm = m[4] || m[5] || '';
  const t = to24h(Number(m[1]), Number(m[2] || 0), Number(m[3] || 0), ampm);
  if (!t) return null;

  const d = new Date(refMs);
  d.setHours(t[0], t[1], t[2], 0);
  let startMs = d.getTime();

  if (!ampm && t[0] >= 1 && t[0] < 12) {
    const pmDate = new Date(refMs);
    pmDate.setHours(t[0] + 12, t[1], t[2], 0);
    const pmMs = pmDate.getTime();
    if (pmMs <= refMs && (startMs > refMs || (refMs - pmMs) < (refMs - startMs))) {
      startMs = pmMs;
    }
  }
  if (startMs > refMs) startMs -= 24 * 3600 * 1000;
  return startMs;
}

/**
 * Calculate work log duration decoupled from late encode timestamp ($LOG_TS).
 * Uses $DUR_MIN first, then $START_TS/$END_TS fallback, then $LOG_TS elapsed.
 */
export function calcLateWorkLogDuration({
  durMin = null,
  logTs = Date.now(),
  startTs = null,
  endTs = null,
  existingLogs = []
} = {}) {
  const encRaw = toEpochMs(logTs);
  const encMs = Number.isFinite(encRaw) ? encRaw : Date.now();
  let sMs = toEpochMs(startTs);
  let eMs = toEpochMs(endTs);

  const hasDurInput = durMin !== null && durMin !== undefined && durMin !== '';
  const parsedDur = hasDurInput ? Number(durMin) : NaN;
  const validDur = Number.isFinite(parsedDur) && parsedDur > 0;

  let durationMin = 0;
  let durationSec = 0;
  let source = 'none';
  let status = 'ok';

  if (validDur) {
    durationMin = Math.round(parsedDur * 100) / 100;
    durationSec = Math.round(parsedDur * 60);
    source = 'rem_dur';
    if (Number.isFinite(sMs) && !Number.isFinite(eMs)) {
      eMs = sMs + durationSec * 1000;
    } else if (Number.isFinite(eMs) && !Number.isFinite(sMs)) {
      sMs = eMs - durationSec * 1000;
    } else if (!Number.isFinite(sMs) && !Number.isFinite(eMs)) {
      eMs = encMs;
      sMs = encMs - durationSec * 1000;
    }
  } else if (Number.isFinite(sMs) && Number.isFinite(eMs)) {
    const diffMs = eMs - sMs;
    if (diffMs > 0) {
      durationSec = Math.round(diffMs / 1000);
      durationMin = Math.round((diffMs / 60000) * 100) / 100;
      source = 'start_end';
      if (hasDurInput && parsedDur <= 0) status = 'fallback_non_positive_dur';
    } else {
      status = 'invalid_range';
      source = 'start_end';
    }
  } else if (hasDurInput && (!Number.isFinite(parsedDur) || parsedDur <= 0)) {
    status = 'invalid_duration';
    source = 'rem_dur';
  } else if (Number.isFinite(sMs)) {
    if (encMs > sMs) {
      const diffMs = encMs - sMs;
      durationSec = Math.round(diffMs / 1000);
      durationMin = Math.round((diffMs / 60000) * 100) / 100;
      eMs = encMs;
      source = 'log_ts_elapsed';
    } else {
      status = 'invalid_range';
      source = 'log_ts_elapsed';
    }
  }

  const lateMs = Number.isFinite(eMs) ? encMs - eMs : 0;
  const isLate = lateMs > 60_000;
  const lateMin = isLate ? Math.round((lateMs / 60000) * 100) / 100 : 0;
  const futureEnd = Number.isFinite(eMs) && eMs > encMs + 60_000;

  let hasOverlap = false;
  if (Array.isArray(existingLogs) && Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) {
    for (const item of existingLogs) {
      if (!item || typeof item !== 'object') continue;
      let os = toEpochMs(item.startTs ?? item.start_ts);
      let oe = toEpochMs(item.endTs ?? item.end_ts);
      if (!Number.isFinite(os) && item.date && item.start_time) {
        os = Date.parse(`${item.date}T${item.start_time}`);
      }
      if (!Number.isFinite(oe) && Number.isFinite(os) && Number.isFinite(Number(item.duration))) {
        oe = os + Math.max(0, Number(item.duration)) * 1000;
      }
      if (Number.isFinite(os) && Number.isFinite(oe) && oe > os && sMs < oe && eMs > os) {
        hasOverlap = true;
        break;
      }
    }
  }

  return {
    durationMin,
    durationSec,
    source,
    status,
    isLate,
    lateMin,
    hasOverlap,
    futureEnd,
    startTs: Number.isFinite(sMs) ? new Date(sMs).toISOString() : null,
    endTs: Number.isFinite(eMs) ? new Date(eMs).toISOString() : null,
    logTs: new Date(encMs).toISOString(),
    tzOffsetMin: -new Date(encMs).getTimezoneOffset()
  };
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
