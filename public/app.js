(() => {
  'use strict';

  const STORAGE_KEY = 'tracker_logs_v1';
  const COLS_STORAGE_KEY = 'tracker_cols_v1';
  const DRINK_STORAGE_KEY = 'tracker_drink_v1';
  const DRINK_COUNT = 18;
  const MAX_LOCAL_RECORDS = 2000;
  const MAX_TASK_COLS = 6;
  const VALID_DEVICES = new Set(['win', 'mac', 'linux', 'android', 'ios', 'web']);

  const manualFormEl = document.getElementById('manual-form');
  const taskInputsEl = document.getElementById('task-inputs');
  const drinkTrackerEl = document.getElementById('drink-tracker');
  const btnCsv = document.getElementById('btn-csv');
  const btnClear = document.getElementById('btn-clear');
  const btnAddCol = document.getElementById('btn-add-col');
  const btnRemCol = document.getElementById('btn-rem-col');
  const dateFilterEl = document.getElementById('date-filter');
  const totalTextEl = document.getElementById('total-text');
  const logColgroupEl = document.getElementById('log-colgroup');
  const logBodyEl = document.getElementById('log-body');

  /** @type {Map<string, object>} */
  let logMap = new Map();
  let selectedDate = 'ALL';
  let taskCols = loadTaskCols();
  let lastRenderKey = '';
  let lastDatesKey = '';
  let clearEpoch = 0;

  function loadTaskCols() {
    try {
      const n = Number(localStorage.getItem(COLS_STORAGE_KEY));
      if (Number.isInteger(n) && n >= 1 && n <= MAX_TASK_COLS) return n;
    } catch {
      // Ignore storage errors
    }
    return 1;
  }

  function saveTaskCols() {
    try {
      localStorage.setItem(COLS_STORAGE_KEY, String(taskCols));
    } catch {
      // Ignore storage errors
    }
  }

  function getWorkspaceKey() {
    try {
      const params = new URLSearchParams(window.location.search);
      const raw = params.get('key') || '';
      const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      return clean || 'default';
    } catch {
      return 'default';
    }
  }

  function getApiUrl(base) {
    const key = getWorkspaceKey();
    return key === 'default' ? base : `${base}?key=${encodeURIComponent(key)}`;
  }

  function formatDateLocal(ts = Date.now()) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatDateMmDdYy(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
    if (!m) return isoDate;
    return `${m[2]}${m[3]}${m[1].slice(2)}`;
  }

  function formatDateWithDay(isoDate) {
    const mmddyy = formatDateMmDdYy(isoDate);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || '').trim());
    if (!m) return mmddyy;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(d.getTime())) return mmddyy;
    const day = d.toLocaleDateString('en-US', { weekday: 'long' });
    return `${mmddyy} - ${day}`;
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

  function parseTimeRangeFromText(text, refMs = Date.now()) {
    const re = /(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?\s*(?:-|to|–|—)\s*(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)?(?=\b|$)/i;
    const m = re.exec(String(text || ''));
    if (!m) return null;
    if (!m[2] && !m[4] && !m[6] && !m[8]) return null;

    const sTime = to24h(Number(m[1]), Number(m[2] || 0), Number(m[3] || 0), m[4] || '');
    const eTime = to24h(Number(m[5]), Number(m[6] || 0), Number(m[7] || 0), m[8] || '');
    if (!sTime || !eTime) return null;

    const sDate = new Date(refMs);
    sDate.setHours(sTime[0], sTime[1], sTime[2], 0);
    const eDate = new Date(refMs);
    eDate.setHours(eTime[0], eTime[1], eTime[2], 0);

    const startMs = sDate.getTime();
    let endMs = eDate.getTime();
    if (endMs <= startMs) endMs += 24 * 3600 * 1000;
    return { startMs, endMs, durationSec: Math.round((endMs - startMs) / 1000) };
  }

  function parseExplicitDurationSec(text) {
    const str = String(text || '');
    const re = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?=\b|\d)/gi;
    let totalSeconds = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      const value = Number(match[1]);
      if (!Number.isFinite(value) || value <= 0) continue;
      const unit = match[2].toLowerCase();
      if (unit.startsWith('h')) totalSeconds += value * 3600;
      else if (unit.startsWith('m')) totalSeconds += value * 60;
      else if (unit.startsWith('s')) totalSeconds += value;
    }
    return totalSeconds > 0 ? Math.max(0, Math.round(totalSeconds)) : 0;
  }

  function parseStartTimeFromText(text, refMs = Date.now()) {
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

  function parseDurationFromText(text, now = Date.now()) {
    const range = parseTimeRangeFromText(text, now);
    if (range) return range.durationSec;

    const explicitSec = parseExplicitDurationSec(text);
    if (explicitSec > 0) return explicitSec;

    const startMs = parseStartTimeFromText(text, now);
    if (startMs === null) return 0;
    return Math.max(0, Math.round((now - startMs) / 1000));
  }

  function resolveWorkLogTiming(text, logTs = Date.now(), fallbackStartMs = NaN, excludeId = '') {
    const explicitSec = parseExplicitDurationSec(text);
    const range = parseTimeRangeFromText(text, logTs);
    const parsedStart = !range ? parseStartTimeFromText(text, logTs) : null;
    let startMs = Number.isFinite(fallbackStartMs) ? fallbackStartMs : logTs;
    let endMs = logTs;
    let duration = 0;
    let duration_source = 'none';

    if (explicitSec > 0) {
      duration = explicitSec;
      duration_source = 'rem_dur';
      if (range) {
        startMs = range.startMs;
        endMs = startMs + duration * 1000;
      } else if (parsedStart !== null) {
        startMs = parsedStart;
        endMs = startMs + duration * 1000;
      } else if (Number.isFinite(fallbackStartMs)) {
        startMs = fallbackStartMs;
        endMs = startMs + duration * 1000;
      } else {
        endMs = logTs;
        startMs = logTs - duration * 1000;
      }
    } else if (range) {
      startMs = range.startMs;
      endMs = range.endMs;
      duration = range.durationSec;
      duration_source = 'start_end';
    } else if (parsedStart !== null) {
      startMs = parsedStart;
      endMs = logTs;
      duration = Math.max(0, Math.round((endMs - startMs) / 1000));
      duration_source = 'log_ts_elapsed';
    } else if (Number.isFinite(fallbackStartMs) && logTs > fallbackStartMs) {
      duration = Math.max(0, Math.round((logTs - fallbackStartMs) / 1000));
      startMs = fallbackStartMs;
      endMs = logTs;
      duration_source = 'log_ts_elapsed';
    }

    const lateMs = duration > 0 ? logTs - endMs : 0;
    const is_late = lateMs > 60_000;
    const late_min = is_late ? Math.round((lateMs / 60000) * 100) / 100 : 0;
    let has_overlap = false;
    if (duration > 0) {
      for (const rec of logMap.values()) {
        if (!rec || rec.id === excludeId || rec.duration <= 0) continue;
        const rs = Date.parse(`${rec.date}T${rec.start_time}`);
        if (!Number.isFinite(rs)) continue;
        const re = rs + rec.duration * 1000;
        if (startMs < re && endMs > rs) {
          has_overlap = true;
          break;
        }
      }
    }

    return { startMs, endMs, duration, duration_source, is_late, late_min, has_overlap };
  }

  function formatTimeLocal(ts = Date.now()) {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }

  function formatTime12h(timeStr) {
    const parts = String(timeStr || '').split(':');
    if (parts.length < 2) return timeStr;
    const h24 = Number(parts[0]);
    if (Number.isNaN(h24)) return timeStr;
    const period = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 || 12;
    const ss = parts[2] !== undefined ? `:${parts[2]}` : '';
    return `${h12}:${parts[1]}${ss} ${period}`;
  }

  function formatDuration(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function sanitizeRecord(input) {
    if (!input || typeof input !== 'object') return null;

    const rawTasks = Array.isArray(input.tasks)
      ? input.tasks.map((t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 160))
      : null;
    const joinedFromTasks = rawTasks ? rawTasks.filter(Boolean).join(' | ').slice(0, 160) : '';
    const task = String(input.task || joinedFromTasks || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const date = String(input.date || '').trim();
    const start_time = String(input.start_time || '').trim();
    const duration = Math.max(0, Math.round(Number(input.duration) || 0));
    const taskDurations = Array.isArray(input.taskDurations)
      ? input.taskDurations.map((d) => Math.max(0, Math.round(Number(d) || 0)))
      : undefined;
    const taskDone = Array.isArray(input.taskDone)
      ? input.taskDone.map(Boolean)
      : undefined;
    const device = VALID_DEVICES.has(input.device) ? input.device : 'web';
    const merged = Boolean(input.merged);
    const isBlank = Boolean(input.isBlank);

    if (!task && !isBlank && !merged) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    if (!/^\d{2}:\d{2}:\d{2}$/.test(start_time)) return null;

    const id = String(input.id || `${device}_${date}_${start_time}`).slice(0, 64);
    const updated_at = Number(input.updated_at) || Date.now();
    const tasks = rawTasks && rawTasks.length > 0 ? rawTasks : [task];

    const record = { id, task, tasks, date, start_time, duration, taskDurations, taskDone, merged, isBlank, device, updated_at };
    if (input.is_late !== undefined) record.is_late = Boolean(input.is_late);
    if (Number.isFinite(Number(input.late_min))) record.late_min = Math.max(0, Number(input.late_min));
    if (typeof input.duration_source === 'string' && input.duration_source) record.duration_source = input.duration_source;
    if (Number.isFinite(Number(input.logged_at))) record.logged_at = Number(input.logged_at);
    if (input.has_overlap !== undefined) record.has_overlap = Boolean(input.has_overlap);
    return record;
  }

  function sortLogsDesc(records) {
    return [...records].sort((a, b) => {
      const ka = `${a.date}T${a.start_time}`;
      const kb = `${b.date}T${b.start_time}`;
      if (kb !== ka) return kb.localeCompare(ka);
      return (b.updated_at || 0) - (a.updated_at || 0);
    });
  }

  function mergeIntoMap(targetMap, records) {
    if (!Array.isArray(records)) return;
    for (const raw of records) {
      const clean = sanitizeRecord(raw);
      if (!clean) continue;
      const existing = targetMap.get(clean.id);
      if (!existing) {
        targetMap.set(clean.id, clean);
        continue;
      }
      const nextUpdated = Number(clean.updated_at) || 0;
      const prevUpdated = Number(existing.updated_at) || 0;
      const useNextTask = nextUpdated >= prevUpdated || clean.duration >= existing.duration;
      targetMap.set(clean.id, {
        ...existing,
        ...clean,
        task: useNextTask ? clean.task : existing.task,
        duration: Math.max(existing.duration, clean.duration),
        updated_at: Math.max(prevUpdated, nextUpdated)
      });
    }
  }

  function getSortedLogs() {
    return sortLogsDesc([...logMap.values()]).slice(0, MAX_LOCAL_RECORDS);
  }

  function saveToLocalStorage() {
    try {
      const sorted = getSortedLogs();
      logMap = new Map(sorted.map((r) => [r.id, r]));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(sorted));
    } catch {
      // Ignore storage quota errors
    }
  }

  function loadFromLocalStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        mergeIntoMap(logMap, parsed);
      }
    } catch {
      // Ignore malformed storage
    }
  }

  async function fetchJson(url, options = {}) {
    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function loadFromServer() {
    const startEpoch = clearEpoch;
    try {
      const data = await fetchJson(getApiUrl('/api/logs'));
      if (clearEpoch !== startEpoch) return;
      const records = Array.isArray(data) ? data : (data && Array.isArray(data.records) ? data.records : []);
      mergeIntoMap(logMap, records);
      saveToLocalStorage();
      render();
    } catch {
      // Ignore network errors
    }
  }

  async function pushRecordToServer(record) {
    try {
      await fetchJson(getApiUrl('/api/logs'), {
        method: 'POST',
        body: JSON.stringify({ records: [record] })
      });
    } catch {
      // Ignore network errors; record is saved locally
    }
  }

  function addManualEntry(taskList) {
    const rawList = Array.isArray(taskList) ? taskList : [taskList];
    const tasks = rawList.map((t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 160));
    const cleanText = tasks.filter(Boolean).join(' | ').trim();
    if (!cleanText) return;

    const now = Date.now();
    const timing = resolveWorkLogTiming(cleanText, now);
    const date = formatDateLocal(timing.startMs);
    const start_time = formatTimeLocal(timing.startMs);
    const record = sanitizeRecord({
      id: `web_${date}_${start_time}_${Math.random().toString(36).slice(2, 6)}`,
      task: cleanText,
      tasks,
      date,
      start_time,
      duration: timing.duration,
      duration_source: timing.duration_source,
      is_late: timing.is_late,
      late_min: timing.late_min,
      has_overlap: timing.has_overlap,
      logged_at: now,
      device: 'web',
      updated_at: now
    });

    if (!record) return;
    mergeIntoMap(logMap, [record]);
    saveToLocalStorage();
    render();
    pushRecordToServer(record);
  }

  function addParallelRow(sourceRecord) {
    if (!sourceRecord) return;
    const now = Date.now();
    const record = sanitizeRecord({
      id: `web_${sourceRecord.date}_${sourceRecord.start_time}_${Math.random().toString(36).slice(2, 6)}`,
      task: '',
      tasks: [''],
      date: sourceRecord.date,
      start_time: sourceRecord.start_time,
      duration: 0,
      merged: true,
      isBlank: true,
      device: 'web',
      updated_at: now
    });
    if (!record) return;
    mergeIntoMap(logMap, [record]);
    saveToLocalStorage();
    render();
    pushRecordToServer(record);
  }

  function sliceRowToParallel(id) {
    const existing = logMap.get(id);
    if (!existing) return;
    if (taskCols < 2) {
      taskCols = 2;
      saveTaskCols();
    }
    if (existing.merged) {
      const updated = sanitizeRecord({
        ...existing,
        merged: false,
        isBlank: true,
        updated_at: Date.now()
      });
      if (!updated) return;
      logMap.set(id, updated);
      saveToLocalStorage();
      render();
      pushRecordToServer(updated);
    } else {
      addTaskColumn();
    }
  }

  function toggleMergeRow(id) {
    const existing = logMap.get(id);
    if (!existing) return;
    const updated = sanitizeRecord({
      ...existing,
      merged: !existing.merged,
      isBlank: true,
      updated_at: Date.now()
    });
    if (!updated) return;
    logMap.set(id, updated);
    saveToLocalStorage();
    render();
    pushRecordToServer(updated);
  }

  function completeTask(id, colIdx) {
    const existing = logMap.get(id);
    if (!existing) return;
    const startMs = Date.parse(`${existing.date}T${existing.start_time}`);
    if (Number.isNaN(startMs)) return;
    const now = Date.now();
    const cellText = (Array.isArray(existing.tasks) ? existing.tasks[colIdx] : existing.task) || '';
    const timing = resolveWorkLogTiming(cellText, now, startMs, id);
    const existingColDur = getTaskDuration(existing, colIdx);
    const useDecoupled = timing.duration_source === 'rem_dur' || timing.duration_source === 'start_end';
    const colDur = useDecoupled
      ? timing.duration
      : (existingColDur > 0 && existing.duration_source && existing.duration_source !== 'none'
          ? existingColDur
          : Math.max(0, Math.round((now - startMs) / 1000)));
    const taskDurations = Array.isArray(existing.taskDurations) ? [...existing.taskDurations] : [];
    while (taskDurations.length <= colIdx) taskDurations.push(0);
    taskDurations[colIdx] = colDur;
    const taskDone = Array.isArray(existing.taskDone) ? [...existing.taskDone] : [];
    while (taskDone.length <= colIdx) taskDone.push(false);
    taskDone[colIdx] = true;
    const duration = Math.max(useDecoupled ? colDur : (existing.duration || 0), ...taskDurations);
    const nextDate = useDecoupled && colIdx === 0 ? formatDateLocal(timing.startMs) : existing.date;
    const nextStart = useDecoupled && colIdx === 0 ? formatTimeLocal(timing.startMs) : existing.start_time;
    const updated = {
      ...existing,
      date: nextDate,
      start_time: nextStart,
      duration,
      taskDurations,
      taskDone,
      duration_source: useDecoupled ? timing.duration_source : (existing.duration_source || 'log_ts_elapsed'),
      is_late: useDecoupled ? timing.is_late : Boolean(existing.is_late),
      late_min: useDecoupled ? timing.late_min : (existing.late_min || 0),
      has_overlap: useDecoupled ? timing.has_overlap : Boolean(existing.has_overlap),
      logged_at: existing.logged_at || now,
      updated_at: now
    };
    logMap.set(id, updated);
    saveToLocalStorage();
    render();
    pushRecordToServer(updated);
  }

  function getTaskDuration(record, colIdx) {
    if (Array.isArray(record.taskDurations) && colIdx < record.taskDurations.length) {
      return Math.max(0, Number(record.taskDurations[colIdx]) || 0);
    }
    return colIdx === 0 ? (Number(record.duration) || 0) : 0;
  }

  function updateRecordTaskCell(id, colIdx, value) {
    const existing = logMap.get(id);
    if (!existing) return;
    const tasks = Array.isArray(existing.tasks) ? [...existing.tasks] : [existing.task];
    while (tasks.length <= colIdx) tasks.push('');
    tasks[colIdx] = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const joined = tasks.filter(Boolean).join(' | ').slice(0, 160);
    if (!joined) return;
    const now = Date.now();
    const baseStartMs = Date.parse(`${existing.date}T${existing.start_time}`);
    const timing = resolveWorkLogTiming(tasks[colIdx], now, baseStartMs, id);
    const useDecoupled = timing.duration_source === 'rem_dur' || timing.duration_source === 'start_end';
    const updated = {
      ...existing,
      tasks,
      task: joined,
      updated_at: now
    };
    if (useDecoupled) {
      const taskDurations = Array.isArray(existing.taskDurations) ? [...existing.taskDurations] : [];
      while (taskDurations.length <= colIdx) taskDurations.push(0);
      taskDurations[colIdx] = timing.duration;
      updated.taskDurations = taskDurations;
      updated.duration = Math.max(...taskDurations);
      updated.duration_source = timing.duration_source;
      updated.is_late = timing.is_late;
      updated.late_min = timing.late_min;
      updated.has_overlap = timing.has_overlap;
      updated.logged_at = existing.logged_at || now;
      if (colIdx === 0) {
        updated.date = formatDateLocal(timing.startMs);
        updated.start_time = formatTimeLocal(timing.startMs);
      }
    }
    logMap.set(id, updated);
    saveToLocalStorage();
    if (useDecoupled) render();
    pushRecordToServer(updated);
  }

  function getEndTime(date, startTime, durationSec) {
    const baseMs = Date.parse(`${date}T${startTime}`);
    if (Number.isNaN(baseMs)) return startTime;
    return formatTimeLocal(baseMs + Math.max(0, durationSec) * 1000);
  }

  function formatHoursMinutes(durationSec) {
    const sec = Math.max(0, Math.floor(Number(durationSec) || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return {
      hours: h > 0 ? String(h) : '',
      minut: String(m)
    };
  }

  function updateDateFilterOptions(records) {
    const dates = [...new Set(records.map((r) => r.date))].sort((a, b) => b.localeCompare(a));
    const datesKey = dates.join(',');
    if (datesKey === lastDatesKey) return;
    lastDatesKey = datesKey;

    const current = selectedDate;
    dateFilterEl.innerHTML = '';

    const allOpt = document.createElement('option');
    allOpt.value = 'ALL';
    allOpt.textContent = 'ALL';
    dateFilterEl.appendChild(allOpt);

    for (const d of dates) {
      const opt = document.createElement('option');
      opt.value = d;
      opt.textContent = formatDateMmDdYy(d);
      dateFilterEl.appendChild(opt);
    }

    selectedDate = dates.includes(current) ? current : 'ALL';
    dateFilterEl.value = selectedDate;
  }

  function renderTaskInputs() {
    if (!taskInputsEl) return;
    const currentValues = [...taskInputsEl.querySelectorAll('input')].map((el) => el.value);
    if (taskInputsEl.childElementCount === taskCols) return;
    taskInputsEl.innerHTML = '';
    for (let i = 0; i < taskCols; i++) {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'task-input';
      input.placeholder = i === 0 ? 'Task...' : `Parallel ${i + 1}...`;
      input.autocomplete = 'off';
      input.maxLength = 160;
      input.setAttribute('aria-label', i === 0 ? 'Task' : `Parallel task ${i + 1}`);
      if (i === 0) {
        input.id = 'task-input';
        input.required = true;
      }
      if (currentValues[i]) input.value = currentValues[i];
      taskInputsEl.appendChild(input);
    }
  }

  function renderColgroup() {
    if (!logColgroupEl) return;
    const cols = ['col-action', 'col-date'];
    for (let i = 0; i < taskCols; i++) {
      cols.push('col-task');
    }
    logColgroupEl.innerHTML = '';
    for (const cls of cols) {
      const col = document.createElement('col');
      col.className = cls;
      logColgroupEl.appendChild(col);
    }
  }

  function render() {
    renderTaskInputs();
    renderColgroup();
    if (btnRemCol) btnRemCol.hidden = taskCols <= 1;

    const allRecords = getSortedLogs();
    updateDateFilterOptions(allRecords);

    const visible = selectedDate === 'ALL'
      ? allRecords
      : allRecords.filter((r) => r.date === selectedDate);

    const totalSec = visible.reduce((sum, r) => sum + (Number(r.duration) || 0), 0);
    totalTextEl.textContent = `TOTAL ${formatDuration(totalSec)}`;
    const renderKey = JSON.stringify({
      selectedDate,
      taskCols,
      rows: visible.map((r) => [r.id, r.date, r.start_time, r.duration, r.task, r.tasks, r.taskDurations, r.taskDone, Boolean(r.merged)])
    });
    if (renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;

    logBodyEl.innerHTML = '';

    if (visible.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 2 + taskCols;
      td.textContent = 'No activity logged.';
      tr.appendChild(td);
      logBodyEl.appendChild(tr);
      return;
    }

    const dayTotals = new Map();
    for (const r of visible) {
      dayTotals.set(r.date, (dayTotals.get(r.date) || 0) + (Number(r.duration) || 0));
    }

    let currentDate = '';
    for (const r of visible) {
      if (r.date !== currentDate) {
        currentDate = r.date;
        const dayTr = document.createElement('tr');
        dayTr.className = 'day-divider-row';
        const dayTh = document.createElement('th');
        dayTh.scope = 'colgroup';
        dayTh.colSpan = 2 + taskCols;
        const dayWrap = document.createElement('div');
        dayWrap.className = 'day-divider-content';
        const dayTitle = document.createElement('span');
        dayTitle.className = 'day-divider-title';
        dayTitle.textContent = formatDateWithDay(currentDate);
        const dayTotal = document.createElement('span');
        dayTotal.className = 'day-divider-total';
        dayTotal.textContent = `TOTAL ${formatDuration(dayTotals.get(currentDate) || 0)}`;
        dayWrap.appendChild(dayTitle);
        dayWrap.appendChild(dayTotal);
        dayTh.appendChild(dayWrap);
        dayTr.appendChild(dayTh);
        logBodyEl.appendChild(dayTr);

        const groupTr = document.createElement('tr');
        groupTr.className = 'date-group-row';
        const headers = ['', ''];
        for (let i = 0; i < taskCols; i++) {
          headers.push(i === 0 ? 'task' : `task ${i + 1}`);
        }
        for (const text of headers) {
          const th = document.createElement('th');
          th.scope = 'col';
          th.textContent = text;
          groupTr.appendChild(th);
        }
        logBodyEl.appendChild(groupTr);
      }

      const start = formatTime12h(r.start_time);

      const tr = document.createElement('tr');
      const actionTd = document.createElement('td');
      actionTd.className = 'col-action';
      if (!r.isLive && r.id) {
        const wrap = document.createElement('div');
        wrap.className = 'action-cell-wrap';

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-delete-entry';
        delBtn.textContent = 'delete';
        delBtn.setAttribute('aria-label', `Delete ${r.task || 'entry'}`);
        delBtn.addEventListener('click', () => deleteEntry(r.id));
        wrap.appendChild(delBtn);

        const parBtn = document.createElement('button');
        parBtn.type = 'button';
        parBtn.className = 'btn-parallel-row';
        parBtn.textContent = '+v';
        parBtn.title = 'Add vertical parallel task';
        parBtn.setAttribute('aria-label', 'Add vertical parallel task');
        parBtn.addEventListener('click', () => addParallelRow(r));
        wrap.appendChild(parBtn);

        const mergeBtn = document.createElement('button');
        mergeBtn.type = 'button';
        mergeBtn.className = r.merged ? 'btn-merge-row is-merged' : 'btn-merge-row';
        mergeBtn.textContent = r.merged ? 'single' : 'merge';
        mergeBtn.title = r.merged ? 'Split into single cells' : 'Merge cells horizontally';
        mergeBtn.setAttribute('aria-label', r.merged ? 'Split into single cells' : 'Merge cells horizontally');
        mergeBtn.addEventListener('click', () => toggleMergeRow(r.id));
        wrap.appendChild(mergeBtn);

        const addParBtn = document.createElement('button');
        addParBtn.type = 'button';
        addParBtn.className = 'btn-parallel-row';
        addParBtn.textContent = 'add parallel';
        addParBtn.title = 'Add parallel task';
        addParBtn.setAttribute('aria-label', 'Add parallel task');
        addParBtn.addEventListener('click', () => sliceRowToParallel(r.id));
        wrap.appendChild(addParBtn);

        actionTd.appendChild(wrap);
      }
      tr.appendChild(actionTd);

      const dateTd = document.createElement('td');
      dateTd.className = 'col-date';
      dateTd.textContent = '';
      tr.appendChild(dateTd);

      const rowTasks = Array.isArray(r.tasks) && r.tasks.length > 0 ? r.tasks : [r.task];
      const rowTaskDone = Array.isArray(r.taskDone) ? r.taskDone : [];
      const colLimit = r.merged ? 1 : taskCols;
      for (let colIdx = 0; colIdx < colLimit; colIdx++) {
        const colDur = getTaskDuration(r, colIdx);
        const isDone = Boolean(rowTaskDone[colIdx]);
        const hasEnded = !r.isLive && (isDone || colDur > 0);
        const { hours, minut } = hasEnded ? formatHoursMinutes(colDur) : { hours: '', minut: '' };
        const end = hasEnded ? formatTime12h(getEndTime(r.date, r.start_time, colDur)) : '';

        const td = document.createElement('td');
        td.className = 'col-task';
        if (r.merged && taskCols > 1) {
          td.colSpan = taskCols;
        }
        const cellWrap = document.createElement('div');
        cellWrap.className = 'task-cell-wrap';

        const mainRow = document.createElement('div');
        mainRow.className = 'task-cell-main';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = isDone ? 'task-cell-input is-done' : 'task-cell-input';
        input.value = rowTasks[colIdx] || '';
        input.maxLength = 160;
        input.setAttribute('aria-label', `Task column ${colIdx + 1}`);
        input.addEventListener('change', () => updateRecordTaskCell(r.id, colIdx, input.value));
        mainRow.appendChild(input);

        if (!r.isLive && r.id) {
          const doneBtn = document.createElement('button');
          doneBtn.type = 'button';
          doneBtn.className = isDone ? 'btn-done-entry is-done' : 'btn-done-entry';
          doneBtn.textContent = 'done';
          doneBtn.title = 'Compute duration up to now';
          doneBtn.setAttribute('aria-label', `Mark ${rowTasks[colIdx] || `task ${colIdx + 1}`} done`);
          doneBtn.addEventListener('click', () => completeTask(r.id, colIdx));
          mainRow.appendChild(doneBtn);
        }

        cellWrap.appendChild(mainRow);

        const metaRow = document.createElement('div');
        metaRow.className = 'task-cell-meta';

        const timeMeta = document.createElement('span');
        timeMeta.className = 'task-cell-time';
        timeMeta.textContent = end ? `${start} - ${end}` : start;
        metaRow.appendChild(timeMeta);

        if (hasEnded) {
          const durMeta = document.createElement('span');
          durMeta.className = 'task-cell-duration';
          durMeta.textContent = hours ? `${hours}h ${minut}m` : `${minut}m`;
          metaRow.appendChild(durMeta);
        }

        cellWrap.appendChild(metaRow);

        td.appendChild(cellWrap);
        tr.appendChild(td);
      }
      logBodyEl.appendChild(tr);
    }
  }

  function exportCsv() {
    const records = selectedDate === 'ALL'
      ? getSortedLogs()
      : getSortedLogs().filter((r) => r.date === selectedDate);

    const colHeaders = [];
    for (let i = 0; i < taskCols; i++) {
      const label = i === 0 ? 'task' : `task ${i + 1}`;
      colHeaders.push(`start,end,${label},hours,minut`);
    }
    const lines = [`date,${colHeaders.join(',')}`];
    for (const r of records) {
      const start = formatTime12h(r.start_time);
      const rowTasks = Array.isArray(r.tasks) && r.tasks.length > 0 ? r.tasks : [r.task];
      const rowTaskDone = Array.isArray(r.taskDone) ? r.taskDone : [];
      const cols = [];
      for (let i = 0; i < taskCols; i++) {
        const colDur = getTaskDuration(r, i);
        const isDone = Boolean(rowTaskDone[i]);
        const hasEnded = !r.isLive && (isDone || colDur > 0);
        const { hours, minut } = hasEnded ? formatHoursMinutes(colDur) : { hours: '', minut: '' };
        const end = hasEnded ? formatTime12h(getEndTime(r.date, r.start_time, colDur)) : '';
        const safeTask = `"${String(rowTasks[i] || '').replace(/"/g, '""')}"`;
        cols.push(`${start},${end},${safeTask},${hours},${minut}`);
      }
      lines.push(`${formatDateMmDdYy(r.date)},${cols.join(',')}`);
    }

    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tracker-${selectedDate.toLowerCase()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function deleteEntry(id) {
    if (!id) return;
    logMap.delete(id);
    saveToLocalStorage();
    render();
    try {
      await fetch(getApiUrl(`/api/logs?id=${encodeURIComponent(id)}`), { method: 'DELETE' });
    } catch {
      // Ignore network errors
    }
  }

  async function clearAllLogs() {
    clearEpoch++;
    logMap.clear();
    saveToLocalStorage();
    render();
    try {
      await fetch(getApiUrl('/api/logs'), { method: 'DELETE' });
    } catch {
      // Ignore network errors
    }
  }

  manualFormEl.addEventListener('submit', (e) => {
    e.preventDefault();
    const inputs = [...taskInputsEl.querySelectorAll('input')];
    const values = inputs.map((el) => el.value.trim());
    if (!values.some(Boolean)) return;
    addManualEntry(values);
    for (const el of inputs) el.value = '';
    if (inputs[0]) inputs[0].focus();
  });
  if (btnAddCol) {
    btnAddCol.addEventListener('click', () => {
      if (taskCols >= MAX_TASK_COLS) return;
      taskCols++;
      saveTaskCols();
      render();
    });
  }
  if (btnRemCol) {
    btnRemCol.addEventListener('click', () => {
      if (taskCols <= 1) return;
      taskCols--;
      saveTaskCols();
      render();
    });
  }
  btnCsv.addEventListener('click', exportCsv);
  btnClear.addEventListener('click', clearAllLogs);
  dateFilterEl.addEventListener('change', (e) => {
    selectedDate = e.target.value || 'ALL';
    render();
  });

  function loadDrinkState() {
    const today = formatDateLocal();
    try {
      const raw = JSON.parse(localStorage.getItem(DRINK_STORAGE_KEY) || 'null');
      if (raw && raw.date === today && Array.isArray(raw.dots) && raw.dots.length === DRINK_COUNT) {
        return raw.dots.map(Boolean);
      }
    } catch {
      // Ignore storage errors
    }
    return new Array(DRINK_COUNT).fill(false);
  }

  function saveDrinkState(dots) {
    try {
      localStorage.setItem(DRINK_STORAGE_KEY, JSON.stringify({ date: formatDateLocal(), dots }));
    } catch {
      // Ignore storage errors
    }
  }

  function initDrinkTracker() {
    if (!drinkTrackerEl) return;
    const dots = loadDrinkState();
    drinkTrackerEl.innerHTML = '';
    for (let i = 0; i < DRINK_COUNT; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'drink-dot';
      btn.setAttribute('aria-label', `Drink ${i + 1}`);
      btn.setAttribute('aria-pressed', String(dots[i]));
      btn.addEventListener('click', () => {
        dots[i] = !dots[i];
        btn.setAttribute('aria-pressed', String(dots[i]));
        saveDrinkState(dots);
      });
      drinkTrackerEl.appendChild(btn);
    }
  }

  initDrinkTracker();
  loadFromLocalStorage();
  render();
  loadFromServer();
})();
