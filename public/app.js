(() => {
  'use strict';

  const STORAGE_KEY = 'tracker_logs_v1';
  const MAX_LOCAL_RECORDS = 2000;
  const VALID_DEVICES = new Set(['win', 'mac', 'linux', 'android', 'ios', 'web']);

  const manualFormEl = document.getElementById('manual-form');
  const taskInputEl = document.getElementById('task-input');
  const btnCsv = document.getElementById('btn-csv');
  const btnClear = document.getElementById('btn-clear');
  const dateFilterEl = document.getElementById('date-filter');
  const totalTextEl = document.getElementById('total-text');
  const logBodyEl = document.getElementById('log-body');

  /** @type {Map<string, object>} */
  let logMap = new Map();
  let selectedDate = 'ALL';
  let lastRenderKey = '';
  let lastDatesKey = '';
  let clearEpoch = 0;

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

  function parseDurationFromText(text) {
    const re = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?=\b|\d)/gi;
    let totalSeconds = 0;
    let match;
    while ((match = re.exec(String(text || ''))) !== null) {
      const value = Number(match[1]);
      if (!Number.isFinite(value) || value <= 0) continue;
      const unit = match[2].toLowerCase();
      if (unit.startsWith('h')) totalSeconds += value * 3600;
      else if (unit.startsWith('m')) totalSeconds += value * 60;
      else if (unit.startsWith('s')) totalSeconds += value;
    }
    return Math.max(0, Math.round(totalSeconds));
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

    const task = String(input.task || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    const date = String(input.date || '').trim();
    const start_time = String(input.start_time || '').trim();
    const duration = Math.max(0, Math.round(Number(input.duration) || 0));
    const device = VALID_DEVICES.has(input.device) ? input.device : 'web';

    if (!task) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    if (!/^\d{2}:\d{2}:\d{2}$/.test(start_time)) return null;

    const id = String(input.id || `${device}_${date}_${start_time}`).slice(0, 64);
    const updated_at = Number(input.updated_at) || Date.now();

    return { id, task, date, start_time, duration, device, updated_at };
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

  function addManualEntry(text) {
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleanText) return;

    const now = Date.now();
    const duration = parseDurationFromText(cleanText);
    const startMs = duration > 0 ? now - duration * 1000 : now;
    const date = formatDateLocal(startMs);
    const start_time = formatTimeLocal(startMs);
    const record = sanitizeRecord({
      id: `web_${date}_${start_time}_${Math.random().toString(36).slice(2, 6)}`,
      task: cleanText,
      date,
      start_time,
      duration,
      device: 'web',
      updated_at: now
    });

    if (!record) return;
    mergeIntoMap(logMap, [record]);
    saveToLocalStorage();
    render();
    pushRecordToServer(record);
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

  function render() {
    const allRecords = getSortedLogs();
    updateDateFilterOptions(allRecords);

    const visible = selectedDate === 'ALL'
      ? allRecords
      : allRecords.filter((r) => r.date === selectedDate);

    const totalSec = visible.reduce((sum, r) => sum + (Number(r.duration) || 0), 0);
    totalTextEl.textContent = `TOTAL ${formatDuration(totalSec)}`;

    const renderKey = JSON.stringify({
      selectedDate,
      rows: visible.map((r) => [r.id, r.date, r.start_time, r.duration, r.task])
    });
    if (renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;

    logBodyEl.innerHTML = '';

    if (visible.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 7;
      td.textContent = 'No activity logged.';
      tr.appendChild(td);
      logBodyEl.appendChild(tr);
      return;
    }

    let currentDate = '';
    for (const r of visible) {
      if (r.date !== currentDate) {
        currentDate = r.date;
        const groupTr = document.createElement('tr');
        groupTr.className = 'date-group-row';
        const headers = [formatDateMmDdYy(r.date), 'hours', 'minut', 'start', 'end', 'task', ''];
        for (const text of headers) {
          const th = document.createElement('th');
          th.scope = 'col';
          th.textContent = text;
          groupTr.appendChild(th);
        }
        logBodyEl.appendChild(groupTr);
      }

      const { hours, minut } = r.isLive ? { hours: '', minut: '' } : formatHoursMinutes(r.duration);
      const start = formatTime12h(r.start_time);
      const end = r.isLive ? '' : formatTime12h(getEndTime(r.date, r.start_time, r.duration));

      const tr = document.createElement('tr');
      const cells = [
        { text: '', cls: 'col-date' },
        { text: hours, cls: 'col-hours num' },
        { text: minut, cls: 'col-minut num' },
        { text: start, cls: 'col-start num' },
        { text: end, cls: 'col-end num' },
        { text: r.task, cls: 'col-task' }
      ];

      for (const cell of cells) {
        const td = document.createElement('td');
        td.className = cell.cls;
        td.textContent = cell.text;
        tr.appendChild(td);
      }

      const actionTd = document.createElement('td');
      actionTd.className = 'col-action';
      if (!r.isLive && r.id) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-delete-entry';
        delBtn.textContent = 'delete';
        delBtn.setAttribute('aria-label', `Delete ${r.task || 'entry'}`);
        delBtn.addEventListener('click', () => deleteEntry(r.id));
        actionTd.appendChild(delBtn);
      }
      tr.appendChild(actionTd);
      logBodyEl.appendChild(tr);
    }
  }

  function exportCsv() {
    const records = selectedDate === 'ALL'
      ? getSortedLogs()
      : getSortedLogs().filter((r) => r.date === selectedDate);

    const lines = ['date,hours,minut,start,end,task'];
    for (const r of records) {
      const { hours, minut } = r.isLive ? { hours: '', minut: '' } : formatHoursMinutes(r.duration);
      const start = formatTime12h(r.start_time);
      const end = r.isLive ? '' : formatTime12h(getEndTime(r.date, r.start_time, r.duration));
      const safeTask = `"${String(r.task || '').replace(/"/g, '""')}"`;
      lines.push(`${formatDateMmDdYy(r.date)},${hours},${minut},${start},${end},${safeTask}`);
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
    const text = taskInputEl.value.trim();
    if (!text) return;
    addManualEntry(text);
    taskInputEl.value = '';
    taskInputEl.focus();
  });
  btnCsv.addEventListener('click', exportCsv);
  btnClear.addEventListener('click', clearAllLogs);
  dateFilterEl.addEventListener('change', (e) => {
    selectedDate = e.target.value || 'ALL';
    render();
  });

  loadFromLocalStorage();
  render();
  loadFromServer();
})();
