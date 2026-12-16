import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function parseCli(argv = process.argv.slice(2)) {
  let install = false;
  const passThrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--install') {
      install = true;
    } else if (arg === '--print') {
      install = false;
    } else {
      passThrough.push(arg);
    }
  }

  return { install, passThrough };
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function quoteShell(arg) {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function buildWindowsConfig(nodePath, daemonPath, passThrough) {
  const taskName = 'TrackerDaemon';
  const argList = [daemonPath, ...passThrough]
    .map((a) => `"${a.replace(/"/g, '')}"`)
    .join(' ');
  const psCommand = `Start-Process -WindowStyle Hidden -FilePath '${nodePath.replace(/'/g, "''")}' -ArgumentList '${argList.replace(/'/g, "''")}'`;
  const taskRun = `powershell.exe -NoProfile -WindowStyle Hidden -Command "${psCommand.replace(/"/g, '\\"')}"`;

  const schtasksArgs = ['/Create', '/F', '/SC', 'ONLOGON', '/TN', taskName, '/TR', taskRun];
  const printableCmd = `schtasks ${schtasksArgs.map(quoteShell).join(' ')}`;

  const vbsCommand = [nodePath, daemonPath, ...passThrough].map(quoteShell).join(' ');
  const startupVbs = `CreateObject("WScript.Shell").Run "${vbsCommand.replace(/"/g, '""')}", 0, False`;

  return {
    platform: 'win32',
    taskName,
    printable: [
      '# Windows Scheduled Task (hidden logon startup):',
      printableCmd,
      '',
      '# Or save as %APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\tracker-daemon.vbs:',
      startupVbs
    ].join('\n'),
    async install() {
      await execFileAsync('schtasks', schtasksArgs);
      return { installed: true, target: `Scheduled Task "${taskName}"` };
    }
  };
}

function buildMacConfig(nodePath, daemonPath, passThrough) {
  const label = 'com.tracker.daemon';
  const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const logPath = path.join(os.homedir(), 'Library', 'Logs', 'tracker-daemon.log');
  const programArgs = [nodePath, daemonPath, ...passThrough]
    .map((a) => `      <string>${escapeXml(a)}</string>`)
    .join('\n');

  const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`;

  return {
    platform: 'darwin',
    printable: [
      `# macOS LaunchAgent (${plistPath}):`,
      plistContent,
      `# Load command:`,
      `launchctl load -w ${quoteShell(plistPath)}`
    ].join('\n'),
    async install() {
      await mkdir(path.dirname(plistPath), { recursive: true });
      await mkdir(path.dirname(logPath), { recursive: true });
      await writeFile(plistPath, plistContent, 'utf8');
      await execFileAsync('launchctl', ['unload', plistPath]).catch(() => {});
      await execFileAsync('launchctl', ['load', '-w', plistPath]);
      return { installed: true, target: plistPath };
    }
  };
}

function buildLinuxConfig(nodePath, daemonPath, passThrough) {
  const serviceName = 'tracker-daemon.service';
  const unitPath = path.join(os.homedir(), '.config', 'systemd', 'user', serviceName);
  const execStart = [nodePath, daemonPath, ...passThrough].map(quoteShell).join(' ');

  const unitContent = `[Unit]
Description=Screen Activity Tracker Daemon
After=graphical-session.target

[Service]
Type=simple
ExecStart=${execStart}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;

  return {
    platform: 'linux',
    printable: [
      `# Linux systemd --user unit (${unitPath}):`,
      unitContent,
      '# Enable command:',
      `systemctl --user daemon-reload && systemctl --user enable --now ${serviceName}`
    ].join('\n'),
    async install() {
      await mkdir(path.dirname(unitPath), { recursive: true });
      await writeFile(unitPath, unitContent, 'utf8');
      await execFileAsync('systemctl', ['--user', 'daemon-reload']);
      await execFileAsync('systemctl', ['--user', 'enable', '--now', serviceName]);
      return { installed: true, target: unitPath };
    }
  };
}

const { install, passThrough } = parseCli();
const nodePath = process.execPath;
const daemonPath = fileURLToPath(new URL('./daemon.mjs', import.meta.url));

let config;
if (process.platform === 'win32') {
  config = buildWindowsConfig(nodePath, daemonPath, passThrough);
} else if (process.platform === 'darwin') {
  config = buildMacConfig(nodePath, daemonPath, passThrough);
} else {
  config = buildLinuxConfig(nodePath, daemonPath, passThrough);
}

if (!install) {
  console.log(config.printable);
} else {
  const res = await config.install();
  console.log(JSON.stringify(res));
}
