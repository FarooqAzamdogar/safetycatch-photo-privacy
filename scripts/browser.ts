// Starts a headless Chrome or Edge for the smoke test and makes sure it goes
// away again. The whole browser process tree is closed and its temporary
// profile folder deleted (with retries for Windows file locks) when the test
// passes, fails, throws, or is stopped with Ctrl+C. Browsers and folders left
// behind by an earlier run that was killed outright are removed at the next
// start. (Earlier versions could leave a headless browser running for hours.)
// Never run two smoke tests of the same project at the same time.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';

function findBrowser(): string {
  const candidates = [
    process.env['CHROME_PATH'],
    process.env['BROWSER'],
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error('No Chrome or Edge found. Set CHROME_PATH.');
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Browser processes whose command line contains `marker` (every process of a
 * Chrome/Edge run carries its profile folder on its command line). Only browser
 * executables are matched, never a shell or editor that mentions the folder. */
function browserProcessesWith(marker: string, exeNames: readonly string[]): number[] {
  if (!/^[A-Za-z0-9-]+$/.test(marker)) throw new Error(`unsafe marker ${marker}`);
  if (process.platform === 'win32') {
    const names = [...new Set(exeNames)].filter((n) => /^[A-Za-z0-9._-]+$/.test(n));
    const byName = names.map((n) => `Name='${n}'`).join(' OR ');
    const query = `Get-CimInstance Win32_Process -Filter "(${byName}) AND CommandLine LIKE '%${marker}%'" | ForEach-Object { $_.ProcessId }`;
    const out = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true, timeout: 60_000 }).stdout ?? '';
    return out.split(/\s+/).filter((s) => /^\d+$/.test(s)).map(Number);
  }
  const out = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout ?? '';
  const pids: number[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)(.*)$/.exec(line);
    if (m && /chrom|edge/i.test(path.basename(m[2]!)) && line.includes(marker)) pids.push(Number(m[1]));
  }
  return pids.filter((pid) => pid !== process.pid);
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Kills every browser process that mentions `marker` and deletes `dirs`. Returns what is left. */
function removeAll(marker: string, exeNames: readonly string[], dirs: readonly string[]): string[] {
  let left = browserProcessesWith(marker, exeNames);
  for (let i = 0; i < 3 && left.length > 0; i++) {
    for (const pid of left) killTree(pid);
    sleepSync(500);
    left = browserProcessesWith(marker, exeNames);
  }
  const problems = left.length > 0 ? [`browser processes still running: ${left.join(', ')}`] : [];
  for (const dir of dirs) {
    for (let i = 0; i < 5 && existsSync(dir); i++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        sleepSync(1000);
      }
    }
    if (existsSync(dir)) problems.push(`could not delete ${dir}`);
  }
  return problems;
}

export interface HeadlessBrowser {
  /** Browser-level DevTools WebSocket URL. */
  readonly wsUrl: string;
  /** Temporary folder of this run; the profile lives inside, test files may too. */
  readonly work: string;
  /** File name of the browser executable. */
  readonly name: string;
  /** Closes the browser and every process it started, then deletes `work`.
   * Returns a description of anything left behind (empty when clean). */
  close(): Promise<string[]>;
}

/** `prefix` names this project's temporary folders, for example "safetycatch-photo-smoke-". */
export async function launchBrowser(prefix: string, extraArgs: readonly string[] = []): Promise<HeadlessBrowser> {
  const browserPath = findBrowser();
  const exeNames = [path.basename(browserPath), 'chrome.exe', 'msedge.exe'];
  // Leftovers of an earlier run that was killed before it could clean up.
  const stale = readdirSync(tmpdir()).filter((n) => n.startsWith(prefix));
  const staleProblems = removeAll(prefix, exeNames, stale.map((n) => path.join(tmpdir(), n)));
  if (stale.length > 0) console.log(`Removed ${stale.length} leftover smoke-test folder(s) from an earlier run.`);
  if (staleProblems.length > 0) throw new Error(`Leftovers of an earlier run could not be removed: ${staleProblems.join('; ')}`);

  const work = mkdtempSync(path.join(tmpdir(), prefix));
  const marker = path.basename(work);
  let proc: ChildProcess | null = null;
  let done = false;
  const cleanUp = (): string[] => {
    if (done) return [];
    done = true;
    if (proc?.pid !== undefined && proc.exitCode === null && proc.signalCode === null) killTree(proc.pid);
    return removeAll(marker, exeNames, [work]);
  };
  // Ctrl+C, closing the terminal, or any other way out of the process.
  const onSignal = (signal: NodeJS.Signals): void => {
    console.error(`\n${signal}: closing the browser and deleting its temporary profile...`);
    const problems = cleanUp();
    if (problems.length > 0) console.error(problems.join('\n'));
    process.exit(130);
  };
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) if (s in constants.signals) process.once(s, onSignal);
  process.once('exit', () => {
    cleanUp();
  });

  const child = spawn(
    browserPath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${path.join(work, 'profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      ...extraArgs,
      'about:blank',
    ],
    // On Linux and macOS the browser gets its own process group, so the whole tree can be killed at once.
    { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' },
  );
  proc = child;
  let wsUrl: string;
  try {
    wsUrl = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('browser did not start')), 30_000);
      child.stderr?.on('data', (d: Buffer) => {
        buf = (buf + d.toString()).slice(-4000); // keep reading so the pipe never fills up
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`browser exited early: ${buf.slice(-500)}`)));
    });
  } catch (e) {
    cleanUp();
    throw e;
  }

  return {
    wsUrl,
    work,
    name: path.basename(browserPath),
    async close(): Promise<string[]> {
      // Ask the browser to quit first, so it releases its profile files; then make sure.
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        try {
          const ws = new WebSocket(wsUrl);
          await new Promise<void>((r, j) => {
            ws.addEventListener('open', () => r());
            ws.addEventListener('error', () => j(new Error('no connection')));
          });
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        } catch {
          /* killed below */
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
      }
      return cleanUp();
    },
  };
}
