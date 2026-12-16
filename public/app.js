(() => {
  'use strict';

  const STORAGE_KEY = 'tracker_logs_v1';
  const LOCAL_DAEMON_URL = 'http://127.0.0.1:7420/api/logs';
  const LOCAL_TIMEOUT_MS = 800;
  const POLL_INTERVAL_MS = 5000;
  const SYNC_FLUSH_MS = 15000;
  const MAX_LOCAL_RECORDS = 2000;
  const VALID_DEVICES = new Set(['win', 'mac', 'linux', 'android', 'ios', 'web']);

  const statusTextEl = document.getElementById('status-text');
  const btnVoice = document.getElementById('btn-voice');
  const btnTrack = document.getElementById('btn-track');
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
  let isSyncing = false;
  let clearEpoch = 0;

  // Browser auto-capture state
  let isTracking = false;
  let isListening = false;
  let recognition = null;
  let activeSession = null;
  let tickTimer = null;
  let flushTimer = null;
  let displayStream = null;
  let sampleVideo = null;
  let sampleCanvas = null;
  let sampleCtx = null;
  let prevFrameLuma = null;
  let lastLabel = '';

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

  function formatTimeLocal(ts = Date.now()) {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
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

  async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
        cache: 'no-store'
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function postRecordsToApi(records) {
    if (!records.length) return;
    await fetchJsonWithTimeout(
      getApiUrl('/api/logs'),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ records })
      },
      5000
    );
  }

  async function syncLogs() {
    if (isSyncing) return;
    isSyncing = true;
    const epochAtStart = clearEpoch;
    try {
      const [localData, remoteData] = await Promise.all([
        fetchJsonWithTimeout(getApiUrl(LOCAL_DAEMON_URL), {}, LOCAL_TIMEOUT_MS),
        fetchJsonWithTimeout(getApiUrl('/api/logs'), {}, 5000)
      ]);

      if (epochAtStart !== clearEpoch) return;

      const localLogs = Array.isArray(localData?.logs) ? localData.logs : [];
      const remoteLogs = Array.isArray(remoteData?.logs) ? remoteData.logs : [];

      if (localLogs.length > 0) {
        mergeIntoMap(logMap, localLogs);
        // Mirror local daemon logs that are newer or missing on same-origin API
        const remoteById = new Map(
          remoteLogs.map((r) => [r.id, r])
        );
        const toPush = [];
        for (const raw of localLogs) {
          const clean = sanitizeRecord(raw);
          if (!clean) continue;
          const rem = remoteById.get(clean.id);
          if (!rem || clean.duration > (Number(rem.duration) || 0) || clean.task !== rem.task) {
            toPush.push(clean);
          }
        }
        if (toPush.length > 0) {
          void postRecordsToApi(toPush.slice(0, 200));
        }
      }

      if (remoteLogs.length > 0) {
        mergeIntoMap(logMap, remoteLogs);
      }

      if (activeSession && isTracking) {
        mergeIntoMap(logMap, [activeSession]);
      }

      saveToLocalStorage();
      render();
    } finally {
      isSyncing = false;
    }
  }

  function updateDateOptions(allLogs) {
    const dates = [...new Set(allLogs.map((r) => r.date))].sort((a, b) => b.localeCompare(a));
    const datesKey = dates.join(',');
    if (datesKey === lastDatesKey) return;
    lastDatesKey = datesKey;

    if (selectedDate !== 'ALL' && !dates.includes(selectedDate)) {
      selectedDate = 'ALL';
    }

    const fragment = document.createDocumentFragment();
    const allOpt = document.createElement('option');
    allOpt.value = 'ALL';
    allOpt.textContent = 'ALL';
    fragment.appendChild(allOpt);

    for (const d of dates) {
      const opt = document.createElement('option');
      opt.value = d;
      opt.textContent = d;
      fragment.appendChild(opt);
    }

    dateFilterEl.replaceChildren(fragment);
    dateFilterEl.value = selectedDate;
  }

  function formatDisplayDate(isoDate) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || ''));
    if (!m) return String(isoDate || '');
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthName = months[Number(m[2]) - 1] || m[2];
    return `${monthName} ${Number(m[3])}`;
  }

  function formatCompactTime(time24) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(time24 || ''));
    if (!m) return String(time24 || '');
    const rawH = Number(m[1]);
    const period = rawH >= 12 ? 'PM' : 'AM';
    const h = rawH % 12 || 12;
    return `${h}${m[2]} ${period}`;
  }

  function formatCompactEndTime(time24, durationSec) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(time24 || ''));
    if (!m) return '';
    const startSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0);
    const endTotalSec = (startSec + (Number(durationSec) || 0)) % 86400;
    const endRawH = Math.floor(endTotalSec / 3600);
    const period = endRawH >= 12 ? 'PM' : 'AM';
    const endH = endRawH % 12 || 12;
    const endM = Math.floor((endTotalSec % 3600) / 60);
    return `${endH}${String(endM).padStart(2, '0')} ${period}`;
  }

  function render() {
    const allLogs = getSortedLogs();
    updateDateOptions(allLogs);

    const visibleLogs =
      selectedDate === 'ALL'
        ? allLogs
        : allLogs.filter((r) => r.date === selectedDate);

    const totalSec = visibleLogs.reduce((sum, r) => sum + (Number(r.duration) || 0), 0);
    totalTextEl.textContent = `TOTAL ${formatDuration(totalSec)}`;

    const renderKey = visibleLogs
      .map((r) => `${r.id}\t${r.task}\t${r.date}\t${r.start_time}\t${r.duration}`)
      .join('\n');

    if (renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;

    if (visibleLogs.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 6;
      td.textContent = 'No activity logged.';
      tr.appendChild(td);
      logBodyEl.replaceChildren(tr);
      return;
    }

    const fragment = document.createDocumentFragment();
    let lastDate = '';
    for (const row of visibleLogs) {
      if (row.date !== lastDate) {
        lastDate = row.date;
        const headerTr = document.createElement('tr');
        headerTr.className = 'group-row';

        const hDate = document.createElement('td');
        hDate.className = 'cell-date';
        hDate.textContent = formatDisplayDate(row.date);

        const hHours = document.createElement('td');
        hHours.textContent = 'hours';

        const hMinut = document.createElement('td');
        hMinut.textContent = 'minut';

        const hEmpty1 = document.createElement('td');
        const hEmpty2 = document.createElement('td');
        const hEmpty3 = document.createElement('td');

        headerTr.append(hDate, hHours, hMinut, hEmpty1, hEmpty2, hEmpty3);
        fragment.appendChild(headerTr);
      }

      const tr = document.createElement('tr');
      tr.dataset.id = row.id;

      const totalMins = Math.floor((Number(row.duration) || 0) / 60);
      const hrs = Math.floor(totalMins / 60);
      const mins = totalMins % 60;

      const tdDate = document.createElement('td');
      tdDate.className = 'cell-date';

      const tdHours = document.createElement('td');
      tdHours.className = 'cell-hours';
      tdHours.textContent = hrs > 0 ? String(hrs) : '';

      const tdMinut = document.createElement('td');
      tdMinut.className = 'cell-minut';
      tdMinut.textContent = String(mins);

      const tdStart = document.createElement('td');
      tdStart.className = 'cell-start';
      tdStart.textContent = formatCompactTime(row.start_time);

      const tdEnd = document.createElement('td');
      tdEnd.className = 'cell-end';
      tdEnd.textContent = formatCompactEndTime(row.start_time, row.duration);

      const tdTask = document.createElement('td');
      tdTask.className = 'cell-task';
      tdTask.textContent = row.task;

      tr.append(tdDate, tdHours, tdMinut, tdStart, tdEnd, tdTask);
      fragment.appendChild(tr);
    }

    logBodyEl.replaceChildren(fragment);
  }

  function buildBrowserTaskLabel() {
    if (displayStream) {
      const videoTrack = displayStream.getVideoTracks()[0];
      const rawLabel = String(videoTrack?.label || '').replace(/\s+/g, ' ').trim();
      if (rawLabel) {
        const clean = rawLabel.replace(/^(screen|window|tab):\s*/i, '').trim();
        return `Screen: ${clean || rawLabel}`.slice(0, 160);
      }
      return 'Screen: Capture';
    }
    const title = String(document.title || '').replace(/\s+/g, ' ').trim();
    const host = String(window.location.hostname || 'browser').trim();
    if (title && title.toUpperCase() !== 'TRACKER') {
      return `Web: ${title}`.slice(0, 160);
    }
    return `Web: ${host} (${document.visibilityState === 'visible' ? 'Active' : 'Background'})`.slice(0, 160);
  }

  function sampleDisplayFrameChange() {
    if (!sampleVideo || !sampleCtx || sampleVideo.readyState < 2) return false;
    try {
      sampleCtx.drawImage(sampleVideo, 0, 0, sampleCanvas.width, sampleCanvas.height);
      const data = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 16) {
        sum += data[i] + data[i + 1] + data[i + 2];
      }
      const changed = prevFrameLuma !== null && Math.abs(sum - prevFrameLuma) > 1500;
      prevFrameLuma = sum;
      return changed;
    } catch {
      return false;
    }
  }

  function updateStatusUi() {
    if (isTracking && activeSession) {
      statusTextEl.textContent = `ACTIVE ${formatDuration(activeSession.duration)}`;
      statusTextEl.dataset.active = 'true';
      btnTrack.setAttribute('aria-pressed', 'true');
    } else {
      statusTextEl.textContent = 'IDLE';
      statusTextEl.dataset.active = 'false';
      btnTrack.setAttribute('aria-pressed', 'false');
    }
  }

  function startNewSegment() {
    const now = Date.now();
    const date = formatDateLocal(now);
    const start_time = formatTimeLocal(now);
    const task = buildBrowserTaskLabel();
    lastLabel = task;
    activeSession = {
      id: `web_${date}_${start_time}`,
      task,
      date,
      start_time,
      duration: 0,
      device: 'web',
      startedAtMs: now,
      updated_at: now
    };
    mergeIntoMap(logMap, [activeSession]);
    saveToLocalStorage();
    updateStatusUi();
    render();
  }

  async function flushActiveSession() {
    if (!activeSession) return;
    const clean = sanitizeRecord(activeSession);
    if (!clean || clean.duration <= 0) return;
    await postRecordsToApi([clean]);
  }

  function cleanupDisplayCapture() {
    if (displayStream) {
      for (const track of displayStream.getTracks()) {
        track.stop();
      }
      displayStream = null;
    }
    if (sampleVideo) {
      sampleVideo.srcObject = null;
      sampleVideo = null;
    }
    sampleCanvas = null;
    sampleCtx = null;
    prevFrameLuma = null;
  }

  async function startTracking() {
    if (isTracking) return;
    isTracking = true;

    if (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function') {
      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: 1 },
          audio: false
        });
        const videoTrack = displayStream.getVideoTracks()[0];
        if (videoTrack) {
          videoTrack.addEventListener('ended', () => {
            cleanupDisplayCapture();
            if (isTracking) {
              void stopTracking();
            }
          });
          sampleVideo = document.createElement('video');
          sampleVideo.muted = true;
          sampleVideo.playsInline = true;
          sampleVideo.srcObject = displayStream;
          await sampleVideo.play().catch(() => {});
          sampleCanvas = document.createElement('canvas');
          sampleCanvas.width = 64;
          sampleCanvas.height = 36;
          sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
        }
      } catch {
        // User cancelled or permission unavailable; fall back silently to page session tracking
        cleanupDisplayCapture();
      }
    }

    if (!isTracking) return;
    startNewSegment();

    tickTimer = setInterval(() => {
      if (!isTracking || !activeSession) return;
      const now = Date.now();
      const nextTask = buildBrowserTaskLabel();

      if (displayStream) {
        sampleDisplayFrameChange();
      }

      if (nextTask !== lastLabel && activeSession.duration >= 1) {
        void flushActiveSession();
        startNewSegment();
        return;
      }

      activeSession.task = nextTask;
      activeSession.duration = Math.max(0, Math.floor((now - activeSession.startedAtMs) / 1000));
      activeSession.updated_at = now;
      mergeIntoMap(logMap, [activeSession]);
      saveToLocalStorage();
      updateStatusUi();
      render();
    }, 1000);

    flushTimer = setInterval(() => {
      if (isTracking && activeSession) {
        void flushActiveSession();
      }
    }, SYNC_FLUSH_MS);
  }

  async function stopTracking() {
    if (!isTracking) return;
    isTracking = false;

    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (flushTimer) {
      clearInterval(flushTimer);
      flushTimer = null;
    }

    cleanupDisplayCapture();

    if (activeSession) {
      const now = Date.now();
      activeSession.duration = Math.max(0, Math.floor((now - activeSession.startedAtMs) / 1000));
      activeSession.updated_at = now;
      if (activeSession.duration > 0) {
        mergeIntoMap(logMap, [activeSession]);
        saveToLocalStorage();
        await flushActiveSession();
      } else {
        logMap.delete(activeSession.id);
        saveToLocalStorage();
      }
      activeSession = null;
    }

    updateStatusUi();
    render();
  }

  function exportCsv() {
    const allLogs = getSortedLogs();
    const rowsToExport =
      selectedDate === 'ALL'
        ? allLogs
        : allLogs.filter((r) => r.date === selectedDate);

    const header = 'task,date,start_time,duration';
    const lines = rowsToExport.map((r) => {
      const safeTask = `"${String(r.task || '').replace(/"/g, '""')}"`;
      return `${safeTask},${r.date},${r.start_time},${Math.max(0, Math.round(Number(r.duration) || 0))}`;
    });
    const csvContent = [header, ...lines].join('\n');

    const fileDate = selectedDate !== 'ALL' ? selectedDate : formatDateLocal();
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `tracker-${fileDate}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function clearAllLogs() {
    clearEpoch += 1;
    if (isTracking) {
      await stopTracking();
    }
    logMap.clear();
    selectedDate = 'ALL';
    lastRenderKey = '';
    lastDatesKey = '';
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
    render();

    await Promise.allSettled([
      fetchJsonWithTimeout(getApiUrl('/api/logs'), { method: 'DELETE' }, 5000),
      fetchJsonWithTimeout(getApiUrl(LOCAL_DAEMON_URL), { method: 'DELETE' }, LOCAL_TIMEOUT_MS)
    ]);
  }

  function insertDictatedTask(rawText) {
    const task = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!task) return;

    const now = Date.now();
    const date = formatDateLocal(now);
    const start_time = formatTimeLocal(now);
    const record = sanitizeRecord({
      id: `web_${date}_${start_time}_${now % 1000}`,
      task,
      date,
      start_time,
      duration: 0,
      device: 'web',
      updated_at: now
    });
    if (!record) return;

    mergeIntoMap(logMap, [record]);
    saveToLocalStorage();
    render();

    const body = JSON.stringify({ records: [record] });
    void Promise.allSettled([
      fetchJsonWithTimeout(getApiUrl('/api/logs'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      }, 5000),
      fetchJsonWithTimeout(getApiUrl(LOCAL_DAEMON_URL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      }, LOCAL_TIMEOUT_MS)
    ]);
  }

  function toggleVoiceDictation() {
    if (isListening && recognition) {
      recognition.stop();
      return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      statusTextEl.textContent = 'VOICE UNSUPPORTED';
      statusTextEl.dataset.active = 'false';
      setTimeout(updateStatusUi, 2000);
      return;
    }

    recognition = new SpeechRecognition();
    recognition.lang = navigator.language || 'en-US';
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    isListening = true;
    btnVoice.setAttribute('aria-pressed', 'true');
    statusTextEl.textContent = 'LISTENING...';
    statusTextEl.dataset.active = 'true';

    recognition.onresult = (event) => {
      const transcript = event?.results?.[0]?.[0]?.transcript || '';
      insertDictatedTask(transcript);
    };

    recognition.onerror = () => {
      isListening = false;
      btnVoice.setAttribute('aria-pressed', 'false');
      updateStatusUi();
    };

    recognition.onend = () => {
      isListening = false;
      recognition = null;
      btnVoice.setAttribute('aria-pressed', 'false');
      updateStatusUi();
    };

    try {
      recognition.start();
    } catch {
      isListening = false;
      recognition = null;
      btnVoice.setAttribute('aria-pressed', 'false');
      updateStatusUi();
    }
  }

  btnVoice.addEventListener('click', () => {
    toggleVoiceDictation();
  });

  btnTrack.addEventListener('click', () => {
    if (isTracking) {
      void stopTracking();
    } else {
      void startTracking();
    }
  });

  btnCsv.addEventListener('click', () => {
    exportCsv();
  });

  btnClear.addEventListener('click', () => {
    void clearAllLogs();
  });

  dateFilterEl.addEventListener('change', () => {
    selectedDate = dateFilterEl.value || 'ALL';
    lastRenderKey = '';
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void syncLogs();
    } else if (isTracking && activeSession) {
      void flushActiveSession();
    }
  });

  window.addEventListener('pagehide', () => {
    if (isTracking && activeSession) {
      const clean = sanitizeRecord(activeSession);
      if (clean && clean.duration > 0 && navigator.sendBeacon) {
        const blob = new Blob([JSON.stringify({ records: [clean] })], {
          type: 'application/json'
        });
        navigator.sendBeacon(getApiUrl('/api/logs'), blob);
      }
    }
  });

  // Initial hydration + 5s live poll
  loadFromLocalStorage();
  updateStatusUi();
  render();
  void syncLogs();

  setInterval(() => {
    if (document.visibilityState === 'visible') {
      void syncLogs();
    }
  }, POLL_INTERVAL_MS);
})();

(() => {
  ['task-input-1', 'task-input-2'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    try { el.value = localStorage.getItem(`tracker:${id}`) || ''; } catch {}
    el.addEventListener('input', () => {
      try { localStorage.setItem(`tracker:${id}`, el.value); } catch {}
    });
  });
})();
