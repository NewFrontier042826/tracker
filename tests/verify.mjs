import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  calcLateWorkLogDuration,
  formatDuration,
  normalizeTask,
  parseStartTimeFromText,
  parseTimeRangeFromText,
  sanitizeRecord,
  sortLogsDesc,
  toCsv
} from '../shared/schema.mjs';
import { TrackerCore } from '../shared/tracker-core.mjs';
import vercelHandler from '../api/logs.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function runCommand(cmd, args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timeout running ${cmd} ${args.join(' ')}`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function testSchemaAndCore() {
  // Normalization
  assert.equal(
    normalizeTask({ app: 'chrome.exe', title: '(4) Pull Requests - Google Chrome' }),
    'chrome: Pull Requests'
  );
  assert.equal(
    normalizeTask({ app: 'explorer.exe', title: 'Desktop', ocrText: 'Quarterly Budget Sheet' }),
    'explorer: Quarterly Budget Sheet'
  );
  assert.equal(formatDuration(3661), '01:01:01');

  // TrackerCore state machine: merge consecutive ticks, split on task switch, close on idle
  const upserts = [];
  const core = new TrackerCore({
    device: 'win',
    idleThresholdMs: 300_000,
    minDurationSec: 2,
    flushIntervalMs: 15_000,
    onUpsert: async (rec) => upserts.push(rec)
  });

  const t0 = new Date(2026, 11, 16, 10, 0, 0).getTime();
  await core.tick({ app: 'Code', title: 'tracker/app.js - Visual Studio Code', idle_ms: 0, nowMs: t0 });
  await core.tick({ app: 'Code', title: 'tracker/app.js - Visual Studio Code', idle_ms: 0, nowMs: t0 + 5000 });
  assert.equal(upserts.length, 0); // zero write amplification before flushInterval or switch

  await core.tick({ app: 'Code', title: 'tracker/app.js - Visual Studio Code', idle_ms: 0, nowMs: t0 + 16000 });
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].duration, 16);

  // Switch task -> finalizes previous segment immediately
  await core.tick({ app: 'chrome', title: 'Docs - Google Chrome', idle_ms: 0, nowMs: t0 + 25000 });
  assert.equal(upserts.length, 2);
  assert.equal(upserts[1].task, 'Code: tracker/app.js');
  assert.equal(upserts[1].duration, 25);

  // Idle cutoff -> closes active segment
  const closed = await core.tick({ app: 'chrome', title: 'Docs - Google Chrome', idle_ms: 305_000, nowMs: t0 + 30000 });
  assert.equal(closed, null);
  assert.equal(upserts.length, 3);
  assert.equal(upserts[2].task, 'chrome: Docs');
  assert.equal(upserts[2].duration, 5);

  // CSV serialization
  const csv = toCsv(sortLogsDesc(upserts));
  assert.ok(csv.startsWith('task,date,start_time,duration\n'));
  assert.ok(csv.includes('"chrome: Docs",2026-12-16,10:00:25,5'));
}

async function testSelfTest() {
  const res = await runCommand(process.execPath, ['desktop/daemon.mjs', '--self-test']);
  assert.equal(res.code, 0, `self-test exited ${res.code}: ${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.ok, true);
  assert.ok(['win', 'mac', 'linux', 'web'].includes(parsed.device));
  assert.ok(parsed.warmProbeMs < 200, `warmProbeMs too high: ${parsed.warmProbeMs}`);
  assert.ok(parsed.rssMb < 100, `rssMb too high: ${parsed.rssMb}`);
  return parsed;
}

async function testDaemonHttpAndCrossPlatformMerge() {
  const port = await getFreePort();
  const child = spawn(
    process.execPath,
    ['desktop/daemon.mjs', '--port', String(port), '--poll-ms', '60000', '--memory-only'],
    { cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 30; i += 1) {
      try {
        const r = await fetch(`${baseUrl}/api/health`);
        if (r.ok) {
          ready = true;
          break;
        }
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Daemon HTTP server did not become ready');

    // UI served cleanly
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('TRACKER'));
    assert.ok(html.includes('log-body'));

    // Cross-platform upsert: win + android + ios
    const payload = {
      records: [
        { task: 'Code: app.js', date: '2026-12-16', start_time: '09:00:00', duration: 120, device: 'win' },
        { task: 'Slack: Standup', date: '2026-12-16', start_time: '09:05:00', duration: 90, device: 'android' },
        { task: 'Notes: Draft', date: '2026-12-16', start_time: '09:10:00', duration: 45, device: 'ios' }
      ]
    };

    const postRes = await fetch(`${baseUrl}/api/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.ok(postJson.logs.length >= 3);

    const getRes = await fetch(`${baseUrl}/api/logs`);
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    const devices = new Set(getJson.logs.map((r) => r.device));
    assert.ok(devices.has('win') && devices.has('android') && devices.has('ios'));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('close', resolve));
  }
}

async function testVercelApiHandler() {
  const testKey = `verify_${Date.now()}`;
  const invoke = (method, body = null) =>
    new Promise((resolve) => {
      const req = {
        method,
        query: { key: testKey },
        headers: {},
        url: `/api/logs?key=${testKey}`,
        body
      };
      const headers = {};
      const res = {
        statusCode: 200,
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
        status(code) { this.statusCode = code; return this; },
        json(data) { resolve({ statusCode: this.statusCode, headers, body: data }); },
        end(chunk) {
          let parsed = null;
          if (chunk) {
            try { parsed = JSON.parse(String(chunk)); } catch { parsed = String(chunk); }
          }
          resolve({ statusCode: this.statusCode, headers, body: parsed });
        }
      };
      vercelHandler(req, res);
    });

  const post = await invoke('POST', {
    records: [
      sanitizeRecord({ task: 'Terminal: verify', date: '2026-12-16', start_time: '11:00:00', duration: 30, device: 'linux' }),
      sanitizeRecord({ task: 'Safari: Spec', date: '2026-12-16', start_time: '11:02:00', duration: 60, device: 'mac' })
    ]
  });
  assert.equal(post.statusCode, 200);
  assert.equal(post.body.logs.length, 2);

  const del = await invoke('DELETE');
  assert.equal(del.statusCode, 200);
  assert.deepEqual(del.body.logs, []);
}

async function testLateWorkLogDuration() {
  // 1. Late encode using $DUR_MIN decoupled from $LOG_TS
  const remRes = calcLateWorkLogDuration({
    durMin: 233,
    logTs: '2026-12-17T19:41:19+08:00',
    startTs: '2026-12-17T10:52:00+08:00',
    endTs: '2026-12-17T14:45:00+08:00'
  });
  assert.equal(remRes.durationMin, 233);
  assert.equal(remRes.durationSec, 13980);
  assert.equal(remRes.source, 'rem_dur');
  assert.equal(remRes.status, 'ok');
  assert.equal(remRes.isLate, true);
  assert.ok(remRes.lateMin > 296);

  // 2. Fallback to $START_TS / $END_TS when $DUR_MIN is omitted (cross-TZ ISO)
  const rangeRes = calcLateWorkLogDuration({
    logTs: '2026-12-17T11:41:19Z',
    startTs: '2026-12-17T10:52:00+08:00',
    endTs: '2026-12-17T14:45:00+08:00'
  });
  assert.equal(rangeRes.durationMin, 233);
  assert.equal(rangeRes.source, 'start_end');
  assert.equal(rangeRes.isLate, true);

  // 3. Edge case: $DUR_MIN <= 0 with no fallback -> invalid_duration
  const badDur = calcLateWorkLogDuration({ durMin: 0, logTs: '2026-12-17T19:41:00+08:00' });
  assert.equal(badDur.durationMin, 0);
  assert.equal(badDur.status, 'invalid_duration');

  // 4. Edge case: $DUR_MIN <= 0 with valid $START_TS / $END_TS -> falls back cleanly
  const fallbackDur = calcLateWorkLogDuration({
    durMin: -5,
    logTs: '2026-12-17T19:41:00+08:00',
    startTs: '2026-12-17T10:00:00+08:00',
    endTs: '2026-12-17T11:30:00+08:00'
  });
  assert.equal(fallbackDur.durationMin, 90);
  assert.equal(fallbackDur.source, 'start_end');
  assert.equal(fallbackDur.status, 'fallback_non_positive_dur');

  // 5. Edge case: overlap detection
  const overlapRes = calcLateWorkLogDuration({
    logTs: '2026-12-17T19:41:00+08:00',
    startTs: '2026-12-17T10:52:00+08:00',
    endTs: '2026-12-17T14:45:00+08:00',
    existingLogs: [
      { startTs: '2026-12-17T13:00:00+08:00', endTs: '2026-12-17T13:30:00+08:00' }
    ]
  });
  assert.equal(overlapRes.hasOverlap, true);

  // 6. Text range parsing ("10:52am - 2:45pm" logged late at 7:41pm)
  const logRef = new Date(2026, 11, 17, 19, 41, 19).getTime();
  const parsedRange = parseTimeRangeFromText(
    'me, not delegated - configuring viber ai voice call automation 10:52am - 2:45pm',
    logRef
  );
  assert.ok(parsedRange);
  assert.equal(parsedRange.durationSec, 233 * 60);

  // 7. Single start time + explicit duration ("me - 15 minutes akong naligo siguro around 4pm ako nagsimula" at 7:55:27pm)
  const lateRef = new Date(2026, 11, 17, 19, 55, 27).getTime();
  const parsedStart = parseStartTimeFromText(
    'me - 15 minutes akong naligo siguro around 4pm ako nagsimula',
    lateRef
  );
  assert.equal(parsedStart, new Date(2026, 11, 17, 16, 0, 0).getTime());
  const startPlusDur = calcLateWorkLogDuration({
    durMin: 15,
    logTs: lateRef,
    startTs: parsedStart
  });
  assert.equal(startPlusDur.durationMin, 15);
  assert.equal(startPlusDur.startTs, new Date(2026, 11, 17, 16, 0, 0).toISOString());
  assert.equal(startPlusDur.endTs, new Date(2026, 11, 17, 16, 15, 0).toISOString());
  assert.equal(startPlusDur.isLate, true);
}

async function main() {
  await testSchemaAndCore();
  await testLateWorkLogDuration();
  const selfTestStats = await testSelfTest();
  await testDaemonHttpAndCrossPlatformMerge();
  await testVercelApiHandler();

  // Verify zero emojis across repo text files
  const filesToScan = [
    'public/index.html',
    'public/app.js',
    'public/style.css',
    'api/logs.js',
    'shared/schema.mjs',
    'shared/tracker-core.mjs'
  ];
  const emojiRegex = /\p{Extended_Pictographic}/u;
  for (const rel of filesToScan) {
    const content = await fs.readFile(path.join(ROOT_DIR, rel), 'utf8');
    assert.equal(emojiRegex.test(content), false, `Emoji found in ${rel}`);
  }

  console.log(JSON.stringify({ ok: true, selfTest: selfTestStats }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
