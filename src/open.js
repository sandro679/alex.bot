// Opens the dashboard. On Windows it uses Microsoft Edge's "app window" (its own window,
// no tabs or address bar) when Edge is installed, otherwise the normal browser.
// Nothing hidden and no script tricks: it just starts the browser like a double-click would.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function findEdge(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  for (const root of roots) {
    const exe = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

export function openInBrowser(url) {
  const opts = { detached: true, stdio: 'ignore' };
  let child;
  if (process.platform === 'win32') child = spawn('cmd.exe', ['/c', 'start', '""', url], { ...opts, windowsVerbatimArguments: true });
  else if (process.platform === 'darwin') child = spawn('open', [url], opts);
  else child = spawn('xdg-open', [url], opts);
  child.on('error', () => {});
  child.unref();
}

/** The app window: Edge in app mode if possible, the default browser otherwise. */
export function openAppWindow(url) {
  const edge = process.platform === 'win32' ? findEdge() : null;
  if (!edge) return openInBrowser(url);
  const child = spawn(edge, [`--app=${url}`, '--window-size=1320,900'], { detached: true, stdio: 'ignore' });
  child.on('error', () => openInBrowser(url));
  child.unref();
}
