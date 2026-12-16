import { execFile, spawn } from 'node:child_process';
import { unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function detectDevice() {
  switch (process.platform) {
    case 'win32':
      return 'win';
    case 'darwin':
      return 'mac';
    case 'linux':
      return 'linux';
    default:
      return 'web';
  }
}

function cleanOcrText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function isOcrEnabled(flag) {
  return Boolean(flag) || process.env.ENABLE_OCR === '1';
}

function createWindowsProbe(enableOcr) {
  const csSource = `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class WinProbe {
  [StructLayout(LayoutKind.Sequential)]
  public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);

  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

  [DllImport("user32.dll")]
  public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

  public static string[] Sample() {
    string app = "";
    string title = "";
    uint idle = 0;
    try {
      IntPtr h = GetForegroundWindow();
      if (h != IntPtr.Zero) {
        StringBuilder sb = new StringBuilder(512);
        GetWindowText(h, sb, sb.Capacity);
        title = sb.ToString();
        uint pid = 0;
        GetWindowThreadProcessId(h, out pid);
        if (pid != 0) {
          try { app = Process.GetProcessById((int)pid).ProcessName; } catch {}
        }
      }
      LASTINPUTINFO lii = new LASTINPUTINFO();
      lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
      if (GetLastInputInfo(ref lii)) {
        uint nowTick = unchecked((uint)Environment.TickCount);
        idle = unchecked(nowTick - lii.dwTime);
      }
    } catch {}
    return new string[] { app, title, idle.ToString() };
  }

  public static int[] ActiveRect() {
    RECT r;
    IntPtr h = GetForegroundWindow();
    if (h != IntPtr.Zero && GetWindowRect(h, out r)) {
      int w = r.Right - r.Left;
      int hgt = r.Bottom - r.Top;
      if (w > 20 && hgt > 20) {
        return new int[] { r.Left, r.Top, w, hgt };
      }
    }
    return new int[0];
  }
}
`.trim();

  const csB64 = Buffer.from(csSource, 'utf8').toString('base64');

  const initScript = [
    'try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
    '$script:WinProbeOk = $false',
    '$script:UiaOk = $false',
    `try { $code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${csB64}')); Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop; $script:WinProbeOk = $true } catch { $script:WinProbeOk = $false }`,
    'try { Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop; Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop; $script:UiaOk = $true } catch { $script:UiaOk = $false }',
    'function Get-FocusDetail {',
    '  if (-not $script:UiaOk) { return "" }',
    '  try {',
    '    $el = [System.Windows.Automation.AutomationElement]::FocusedElement',
    '    if (-not $el) { return "" }',
    '    $detail = ""',
    '    try {',
    '      $vp = $null',
    '      if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and $vp) {',
    '        $detail = [string]$vp.Current.Value',
    '      }',
    '    } catch {}',
    '    if (-not $detail) {',
    '      try { $detail = [string]$el.Current.Name } catch {}',
    '    }',
    '    $detail = ($detail -replace "\\s+", " ").Trim()',
    '    if ($detail.Length -gt 80) { $detail = $detail.Substring(0, 80) + "..." }',
    '    return $detail',
    '  } catch { return "" }',
    '}',
    'function PROBE {',
    '  try {',
    '    if ($script:WinProbeOk) {',
    '      $r = [WinProbe]::Sample()',
    '      $title = [string]$r[1]',
    '      $detail = Get-FocusDetail',
    '      if ($detail -and $title -and ($title.IndexOf($detail, [System.StringComparison]::OrdinalIgnoreCase) -lt 0)) { $title = "$title — $detail" }',
    '      Write-Output (@{ app = $r[0]; title = $title; idle_ms = [int64]$r[2] } | ConvertTo-Json -Compress)',
    '    } else {',
    '      $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object -First 1',
    '      if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }',
    '      $app = if ($p) { [string]$p.ProcessName } else { "" }',
    '      $title = if ($p) { [string]$p.MainWindowTitle } else { "" }',
    '      Write-Output (@{ app = $app; title = $title; idle_ms = 0 } | ConvertTo-Json -Compress)',
    '    }',
    '  } catch {',
    '    Write-Output \'{"app":"","title":"","idle_ms":0}\'',
    '  }',
    '}',
    '',
    'function OCR {',
    '  try {',
    '    Add-Type -AssemblyName System.Drawing -ErrorAction Stop',
    '    Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop',
    '    Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop',
    '    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]',
    '    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]',
    '    $null = [Windows.Storage.Streams.RandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]',
    '    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
    '    $x = 0; $y = 0; $w = 0; $h = 0',
    '    if ($script:WinProbeOk) {',
    '      $rect = [WinProbe]::ActiveRect()',
    '      if ($rect.Length -eq 4) { $x = $rect[0]; $y = $rect[1]; $w = $rect[2]; $h = $rect[3] }',
    '    }',
    '    if ($w -le 0 -or $h -le 0) {',
    '      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
    '      $x = $b.X; $y = $b.Y; $w = $b.Width; $h = $b.Height',
    '    }',
    '    $bmp = New-Object System.Drawing.Bitmap $w, $h',
    '    $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '    $g.CopyFromScreen($x, $y, 0, 0, $bmp.Size)',
    '    $g.Dispose()',
    '    $ms = New-Object System.IO.MemoryStream',
    '    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '    $bmp.Dispose()',
    '    $ms.Position = 0',
    '    $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)',
    '    $t1 = $asTask.MakeGenericMethod([Windows.Graphics.Imaging.BitmapDecoder]).Invoke($null, @([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras))); $t1.Wait(-1) | Out-Null',
    '    $t2 = $asTask.MakeGenericMethod([Windows.Graphics.Imaging.SoftwareBitmap]).Invoke($null, @($t1.Result.GetSoftwareBitmapAsync())); $t2.Wait(-1) | Out-Null',
    '    $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    '    $txt = ""',
    '    if ($eng) {',
    '      $t3 = $asTask.MakeGenericMethod([Windows.Media.Ocr.OcrResult]).Invoke($null, @($eng.RecognizeAsync($t2.Result))); $t3.Wait(-1) | Out-Null',
    '      $txt = [string]$t3.Result.Text',
    '    }',
    '    $t2.Result.Dispose(); $ras.Dispose(); $ms.Dispose()',
    '    Write-Output (@{ text = $txt } | ConvertTo-Json -Compress)',
    '  } catch {',
    '    Write-Output \'{"text":""}\'',
    '  }',
    '}',
    '',
    ''
  ].join('\n');

  let child = null;
  let stdoutBuf = '';
  let closed = false;
  let pending = null;
  let queue = Promise.resolve();

  function ensureChild() {
    if (closed) {
      throw new Error('Probe is closed');
    }
    if (child && child.exitCode === null && !child.killed) {
      return child;
    }

    stdoutBuf = '';
    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', '-'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (pending) {
          const item = pending;
          pending = null;
          clearTimeout(item.timer);
          item.resolve(line);
        }
      }
    });

    child.stderr.on('data', () => {});

    child.on('exit', () => {
      if (pending) {
        const item = pending;
        pending = null;
        clearTimeout(item.timer);
        item.resolve('');
      }
      child = null;
    });

    child.on('error', () => {
      if (pending) {
        const item = pending;
        pending = null;
        clearTimeout(item.timer);
        item.resolve('');
      }
      child = null;
    });

    child.stdin.write(initScript, 'utf8');
    return child;
  }

  function sendCommand(cmd, timeoutMs = 10_000) {
    const task = queue.then(() => {
      if (closed) return '';
      const proc = ensureChild();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending && pending.resolve === resolve) {
            pending = null;
          }
          resolve('');
        }, timeoutMs);
        pending = { resolve, timer };
        try {
          proc.stdin.write(`${cmd}\n`, 'utf8');
        } catch {
          clearTimeout(timer);
          if (pending && pending.resolve === resolve) {
            pending = null;
          }
          resolve('');
        }
      });
    });
    queue = task.catch(() => '');
    return task;
  }

  return {
    async sample() {
      if (closed) return { app: '', title: '', idle_ms: 0 };
      const line = await sendCommand('PROBE', 15_000);
      if (!line) return { app: '', title: '', idle_ms: 0 };
      try {
        const parsed = JSON.parse(line);
        return {
          app: String(parsed.app || ''),
          title: String(parsed.title || ''),
          idle_ms: Math.max(0, Number(parsed.idle_ms) || 0)
        };
      } catch {
        return { app: '', title: '', idle_ms: 0 };
      }
    },

    async ocr() {
      if (closed || !isOcrEnabled(enableOcr)) return '';
      const line = await sendCommand('OCR', 15_000);
      if (!line) return '';
      try {
        const parsed = JSON.parse(line);
        return cleanOcrText(parsed.text || '');
      } catch {
        return '';
      }
    },

    async close() {
      closed = true;
      if (pending) {
        const item = pending;
        pending = null;
        clearTimeout(item.timer);
        item.resolve('');
      }
      if (!child) return;
      const proc = child;
      child = null;
      try {
        proc.stdin.write('exit\n');
        proc.stdin.end();
      } catch {}
      try {
        if (proc.exitCode === null) proc.kill();
      } catch {}
    }
  };
}

function createMacProbe(enableOcr) {
  let closed = false;
  const jxaScript = [
    'const se = Application("System Events");',
    'const front = se.applicationProcesses.whose({ frontmost: true })[0];',
    'let app = ""; let title = "";',
    'try { app = front.name(); } catch (e) {}',
    'try { if (front.windows.length > 0) title = front.windows[0].name(); } catch (e) {}',
    'JSON.stringify({ app: String(app || ""), title: String(title || "") });'
  ].join(' ');

  return {
    async sample() {
      if (closed) return { app: '', title: '', idle_ms: 0 };
      let app = '';
      let title = '';
      let idle_ms = 0;

      const [winRes, idleRes] = await Promise.allSettled([
        execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxaScript], { timeout: 3000 }),
        execFileAsync('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeout: 3000 })
      ]);

      if (winRes.status === 'fulfilled') {
        try {
          const parsed = JSON.parse(winRes.value.stdout.trim());
          app = String(parsed.app || '');
          title = String(parsed.title || '');
        } catch {}
      }

      if (idleRes.status === 'fulfilled') {
        const match = idleRes.value.stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
        if (match) {
          idle_ms = Math.max(0, Math.floor(Number(match[1]) / 1_000_000));
        }
      }

      return { app, title, idle_ms };
    },

    async ocr() {
      if (closed || !isOcrEnabled(enableOcr)) return '';
      const tmpImg = path.join(os.tmpdir(), `tracker-ocr-${process.pid}-${Date.now()}.png`);
      const swiftCode = `
import Foundation
import Vision
import AppKit
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let img = NSImage(contentsOf: url),
      let tiff = img.tiffRepresentation,
      let rep = NSBitmapImageRep(data: tiff),
      let cg = rep.cgImage else { exit(0) }
let req = VNRecognizeTextRequest()
req.recognitionLevel = .fast
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
try? handler.perform([req])
let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
print(lines.joined(separator: " "))
`.trim();
      try {
        await execFileAsync('screencapture', ['-x', '-t', 'png', tmpImg], { timeout: 5000 });
        const { stdout } = await execFileAsync('swift', ['-e', swiftCode, tmpImg], { timeout: 10_000 });
        return cleanOcrText(stdout);
      } catch {
        return '';
      } finally {
        await unlink(tmpImg).catch(() => {});
      }
    },

    async close() {
      closed = true;
    }
  };
}

function findSwayFocused(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.focused) return node;
  for (const child of [...(node.nodes || []), ...(node.floating_nodes || [])]) {
    const found = findSwayFocused(child);
    if (found) return found;
  }
  return null;
}

function createLinuxProbe(enableOcr) {
  let closed = false;

  async function sampleWaylandHyprland() {
    const { stdout } = await execFileAsync('hyprctl', ['activewindow', '-j'], { timeout: 2000 });
    const data = JSON.parse(stdout || '{}');
    return {
      app: String(data.class || data.initialClass || ''),
      title: String(data.title || data.initialTitle || '')
    };
  }

  async function sampleWaylandSway() {
    const { stdout } = await execFileAsync('swaymsg', ['-t', 'get_tree'], { timeout: 2000 });
    const focused = findSwayFocused(JSON.parse(stdout || '{}'));
    if (!focused) return { app: '', title: '' };
    return {
      app: String(focused.app_id || focused.window_properties?.class || ''),
      title: String(focused.name || '')
    };
  }

  async function sampleX11() {
    const { stdout: idOut } = await execFileAsync('xdotool', ['getactivewindow'], { timeout: 2000 });
    const winId = idOut.trim();
    if (!winId) return { app: '', title: '' };

    const [titleRes, propRes] = await Promise.allSettled([
      execFileAsync('xdotool', ['getwindowname', winId], { timeout: 2000 }),
      execFileAsync('xprop', ['-id', winId, 'WM_CLASS'], { timeout: 2000 })
    ]);

    let title = titleRes.status === 'fulfilled' ? titleRes.value.stdout.trim() : '';
    let app = '';
    if (propRes.status === 'fulfilled') {
      const m = propRes.value.stdout.match(/WM_CLASS\([^)]+\)\s*=\s*"([^"]*)"(?:,\s*"([^"]*)")?/);
      if (m) app = m[2] || m[1] || '';
    }
    return { app, title };
  }

  async function readLinuxIdleMs() {
    try {
      const { stdout } = await execFileAsync('xprintidle', [], { timeout: 1500 });
      return Math.max(0, Number(stdout.trim()) || 0);
    } catch {
      return 0;
    }
  }

  return {
    async sample() {
      if (closed) return { app: '', title: '', idle_ms: 0 };
      let win = { app: '', title: '' };
      try {
        if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
          win = await sampleWaylandHyprland();
        } else if (process.env.SWAYSOCK) {
          win = await sampleWaylandSway();
        } else {
          win = await sampleX11();
        }
      } catch {}

      const idle_ms = await readLinuxIdleMs();
      return { app: win.app, title: win.title, idle_ms };
    },

    async ocr() {
      if (closed || !isOcrEnabled(enableOcr)) return '';
      const tmpImg = path.join(os.tmpdir(), `tracker-ocr-${process.pid}-${Date.now()}.png`);
      try {
        if (process.env.WAYLAND_DISPLAY) {
          await execFileAsync('grim', [tmpImg], { timeout: 5000 });
        } else {
          await execFileAsync('import', ['-window', 'root', tmpImg], { timeout: 5000 });
        }
        const { stdout } = await execFileAsync('tesseract', [tmpImg, 'stdout', '--psm', '6'], { timeout: 10_000 });
        return cleanOcrText(stdout);
      } catch {
        return '';
      } finally {
        await unlink(tmpImg).catch(() => {});
      }
    },

    async close() {
      closed = true;
    }
  };
}

export function createProbe({ enableOcr = false } = {}) {
  switch (process.platform) {
    case 'win32':
      return createWindowsProbe(enableOcr);
    case 'darwin':
      return createMacProbe(enableOcr);
    case 'linux':
      return createLinuxProbe(enableOcr);
    default:
      return {
        async sample() {
          return { app: '', title: '', idle_ms: 0 };
        },
        async ocr() {
          return '';
        },
        async close() {}
      };
  }
}
