import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
let vlcExecutablePromise: Promise<string> | undefined;

export function clearVlcExecutableCache(): void {
  vlcExecutablePromise = undefined;
}

export function resolveVlcExecutable(): Promise<string> {
  // Share discovery across requests and retain the result until a launch fails.
  if (!vlcExecutablePromise) {
    vlcExecutablePromise = discoverVlcExecutable().catch(error => {
      clearVlcExecutableCache();
      throw error;
    });
  }
  return vlcExecutablePromise;
}

async function registeredVlcPath(hive: string, view: string): Promise<string | undefined> {
  try {
    const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
    const { stdout } = await execFileAsync(reg, [
      'query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\vlc.exe`,
      '/ve', `/reg:${view}`,
    ], { windowsHide: true, timeout: 2000 });
    // Match the value type rather than the localized name of the default value.
    const match = stdout.match(/\bREG_(?:EXPAND_)?SZ\s+([^\r\n]+)/);
    return match?.[1].trim().replace(/^"(.*)"$/, '$1').replace(/%([^%]+)%/g, (value, name: string) => {
      const key = Object.keys(process.env).find(key => key.toLowerCase() === name.toLowerCase());
      return key ? process.env[key] ?? value : value;
    });
  } catch {
    // Missing keys/views are expected, including the 64-bit view on 32-bit Windows.
    return undefined;
  }
}

async function discoverVlcExecutable(): Promise<string> {
  if (process.platform !== 'win32') return 'vlc';

  const registered = await Promise.all([
    registeredVlcPath('HKCU', '64'),
    registeredVlcPath('HKCU', '32'),
    registeredVlcPath('HKLM', '64'),
    registeredVlcPath('HKLM', '32'),
  ]);
  const directories = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ];
  const candidates = [...registered, ...directories.filter(Boolean).map(directory =>
    path.join(directory as string, 'VideoLAN', 'VLC', 'vlc.exe'))];
  for (const candidate of new Set(candidates)) {
    if (!candidate) continue;
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Stale registry entries and absent default directories fall through to PATH.
    }
  }
  return 'vlc';
}
