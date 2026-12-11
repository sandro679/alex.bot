// Makes a backup of the repository OUTSIDE the project folder, then scans it for secrets.
// If the scan finds anything, the backup files are deleted and the exit code is 1.
//
//   node tools/security/make-backup.mjs [outDir] [ref]
//   default outDir: /mnt/user-data/outputs/backups   default ref: HEAD
// Makes  alex-bot-<ref>-<time>.zip     (git archive: tracked files only, never .env or keys)
//  and   alex-bot-<ref>-<time>.bundle  (the whole git history, all branches and tags)

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanZip, scanBundle } from './secret-scan.mjs';

export function makeBackup({ repo, outDir = '/mnt/user-data/outputs/backups', ref = 'HEAD', stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) } = {}) {
  const root = fs.realpathSync(repo);
  fs.mkdirSync(outDir, { recursive: true });
  const out = fs.realpathSync(outDir);
  if (out === root || out.startsWith(root + path.sep)) throw new Error(`refusing to write backups inside the project folder (${out})`);
  const label = ref.replace(/[^A-Za-z0-9._-]/g, '_');
  const zip = path.join(out, `alex-bot-${label}-${stamp}.zip`);
  const bundle = path.join(out, `alex-bot-${label}-${stamp}.bundle`);
  // core.autocrlf=false: the zip holds the exact committed bytes (Git for Windows turns autocrlf on system-wide).
  execFileSync('git', ['-c', 'core.autocrlf=false', '-C', root, 'archive', '--format=zip', '--prefix=alex-bot/', '-o', zip, ref]);
  execFileSync('git', ['-C', root, 'bundle', 'create', '-q', bundle, '--all']);
  const z = scanZip(zip);
  const b = scanBundle(bundle);
  const hits = [...z.hits.map((h) => `zip: ${h}`), ...b.hits.map((h) => `bundle: ${h}`)];
  if (hits.length) {
    fs.rmSync(zip, { force: true });
    fs.rmSync(bundle, { force: true });
  }
  return { zip, bundle, zipFiles: z.scanned, bundleFiles: b.scanned, hits, ok: hits.length === 0 };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const [outDir, ref] = process.argv.slice(2);
  try {
    const r = makeBackup({ repo, outDir: outDir || undefined, ref: ref || undefined });
    if (!r.ok) {
      console.log('backup REJECTED, files deleted:');
      for (const h of r.hits) console.log(`  HIT ${h}`);
      process.exit(1);
    }
    console.log(`backup ok\n  ${r.zip} (${r.zipFiles} files scanned)\n  ${r.bundle} (${r.bundleFiles} history files scanned)`);
  } catch (e) {
    console.error(`backup failed: ${e.message}`);
    process.exit(2);
  }
}
